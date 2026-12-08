#!/usr/bin/env node
// Generate a cover image for every design template that has a preview.
//
// Needs a Chromium Playwright can drive:
//   npm i -D playwright && npx playwright install chromium
//
// Usage (from the extension folder):
//   node scripts/capture-covers.mjs            # only missing covers
//   node scripts/capture-covers.mjs --force    # regenerate all
//   node scripts/capture-covers.mjs --limit 10 # stop after 10
//
// Each cover is written as cover.jpg next to the template's SKILL.md, which is
// where the service looks for it. Covers are 1200x675 JPEGs.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const force = process.argv.includes('--force');
const limitAt = process.argv.indexOf('--limit');
const limit = limitAt >= 0 ? Number(process.argv[limitAt + 1]) || Infinity : Infinity;

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('Playwright is not installed. Run: npm i -D playwright && npx playwright install chromium');
  process.exit(1);
}

const port = 4800 + Math.floor(Math.random() * 100);
const token = 'covers';
const child = spawn(process.execPath, [path.join(root, 'service/main.js')], {
  cwd: root,
  env: { ...process.env, OPENCHAMBER_SERVICE_PORT: String(port), OPENCHAMBER_SERVICE_TOKEN: token },
  stdio: 'ignore',
});

const base = `http://127.0.0.1:${port}`;
const headers = { Authorization: `Bearer ${token}` };

try {
  let up = false;
  for (let attempt = 0; attempt < 60 && !up; attempt += 1) {
    try {
      const response = await fetch(`${base}/health`, { headers });
      up = response.ok;
    } catch {
      /* not listening yet */
    }
    if (!up) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!up) throw new Error('The Design Studio service did not start');

  const info = await (await fetch(`${base}/info`, { headers })).json();
  const entries = (await (await fetch(`${base}/entries?kind=template`, { headers })).json()).items;

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 675 } });
  let made = 0;

  for (const entry of entries) {
    if (made >= limit) break;
    if (!entry.exampleRel) continue;
    if (!force && entry.coverRel) continue;

    const rel = entry.exampleRel.split('/').map(encodeURIComponent).join('/');
    const url = `${info.previewBase}/t/${encodeURIComponent(entry.id)}/${rel}?k=${encodeURIComponent(info.previewKey)}`;
    const out = path.join(info.libraryPath, 'design-templates', entry.id, 'cover.jpg');

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForTimeout(700);
      await page.screenshot({ path: out, type: 'jpeg', quality: 82 });
      made += 1;
      console.log(`cover  ${entry.id}`);
    } catch (error) {
      console.warn(`skip   ${entry.id}: ${error.message}`);
    }
  }

  await browser.close();
  await fetch(`${base}/refresh`, { method: 'POST', headers }).catch(() => {});
  console.log(`\n${made} cover(s) written.`);
} finally {
  child.kill('SIGTERM');
}
