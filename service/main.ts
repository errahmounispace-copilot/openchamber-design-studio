import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createServiceHost,
  MENTIONS_SEARCH_PATH,
  MENTIONS_RESOLVE_PATH,
} from '@openchamber/sdk';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

type TemplateEntry = {
  id: string;
  name: string;
  description: string;
  mode: string;
  scenario: string;
  platform: string;
  tags: string[];
  dir: string;
  skillPath: string;
  exampleRel: string | null;
  coverRel: string | null;
};

type BrandEntry = {
  id: string;
  name: string;
  category: string;
  description: string;
  font: string;
  colors: string[];
  dir: string;
  designPath: string;
  hasTokens: boolean;
  custom: boolean;
};

type LibraryIndex = {
  root: string;
  templates: TemplateEntry[];
  brands: BrandEntry[];
  scannedAt: number;
};

type Config = { libraryPath: string | null };

/* ------------------------------------------------------------------ */
/* Paths and config                                                    */
/* ------------------------------------------------------------------ */

const CONFIG_DIR = path.join(os.homedir(), '.config', 'openchamber-design-studio');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const CUSTOM_BRANDS_DIR = path.join(CONFIG_DIR, 'brands');
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLED_LIBRARY = path.join(PACKAGE_ROOT, 'presets');
const PORT = Number(process.env.OPENCHAMBER_SERVICE_PORT ?? 0);
const TOKEN = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
const PREVIEW_KEY = crypto.randomBytes(18).toString('hex');

const serviceHost = createServiceHost({ env: process.env });

let libraryPath: string | null = null;
let index: LibraryIndex | null = null;
let scanPromise: Promise<LibraryIndex> | null = null;

function expandHome(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return path.resolve(value);
}

async function isDir(target: string): Promise<boolean> {
  try {
    return (await fsp.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

function defaultLibraryPath(): string | null {
  const fromEnv = process.env.DESIGN_STUDIO_LIBRARY;
  if (fromEnv && fromEnv.trim()) return expandHome(fromEnv.trim());
  return BUNDLED_LIBRARY;
}

async function loadConfig(): Promise<void> {
  let saved: string | null = null;
  try {
    const raw = await fsp.readFile(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<Config>;
    if (typeof parsed.libraryPath === 'string' && parsed.libraryPath.trim()) {
      saved = expandHome(parsed.libraryPath.trim());
    }
  } catch {
    /* no config yet */
  }
  libraryPath = saved ?? defaultLibraryPath();
  if (libraryPath && !(await isDir(libraryPath))) libraryPath = null;
  index = null;
}

async function saveConfig(next: string | null): Promise<void> {
  await fsp.mkdir(CONFIG_DIR, { recursive: true });
  await fsp.writeFile(CONFIG_FILE, JSON.stringify({ libraryPath: next }, null, 2), 'utf8');
  libraryPath = next;
  index = null;
  await publishInstructions();
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

async function createCustomBrand(input: Record<string, unknown>): Promise<BrandEntry> {
  const name = String(input.name ?? '').trim().slice(0, 80);
  if (!name) throw new Error('A brand name is required');

  const category = String(input.category ?? '').trim().slice(0, 60);
  const notes = String(input.notes ?? '').trim().slice(0, 500);
  const font = String(input.font ?? '')
    .replace(/["'`\\<>;{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);

  const colors = Array.isArray(input.colors)
    ? [...new Set(input.colors.map((c) => String(c).trim()))].filter((c) => HEX_COLOR.test(c)).slice(0, 12)
    : [];
  if (!colors.length) colors.push('#111111', '#f5f5f5');

  const base =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'brand';

  let id = `custom-${base}`;
  let suffix = 2;
  while (await isDir(path.join(CUSTOM_BRANDS_DIR, id))) {
    id = `custom-${base}-${suffix}`;
    suffix += 1;
  }

  const palette = colors
    .map((color, at) => {
      const role = at === 0 ? 'Primary' : at === 1 ? 'Secondary' : `Accent ${at - 1}`;
      return `- **${role}:** \`${color}\``;
    })
    .join('\n');

  const design = [
    `# ${name}`,
    '',
    `> Category: ${category || 'Custom'}`,
    `> ${notes || 'A custom design system made in Design Studio.'}`,
    '',
    '## Color Palette & Roles',
    palette,
    '',
    '## Typography Rules',
    `- **Font:** \`${font || 'system-ui, sans-serif'}\``,
    '',
    '## Agent Prompt Guide',
    '- Stay inside this palette; do not invent new hex values.',
    '- One accent per screen, generous whitespace, clear hierarchy.',
  ].join('\n');

  const dir = path.join(CUSTOM_BRANDS_DIR, id);
  await fsp.mkdir(dir, { recursive: true });
  const designPath = path.join(dir, 'DESIGN.md');
  await fsp.writeFile(designPath, design, 'utf8');
  index = null;

  return {
    ...parseBrand(id, design),
    dir,
    designPath,
    hasTokens: false,
    custom: true,
  };
}

/* ------------------------------------------------------------------ */
/* Library scanning                                                    */
/* ------------------------------------------------------------------ */

function splitFrontmatter(text: string): { data: string; body: string } {
  if (!text.startsWith('---')) return { data: '', body: text };
  const end = text.indexOf('\n---', 3);
  if (end === -1) return { data: '', body: text };
  const data = text.slice(3, end).replace(/^\r?\n/, '');
  const body = text.slice(end + 4).replace(/^\r?\n/, '');
  return { data, body };
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

type Frontmatter = {
  name: string;
  description: string;
  triggers: string[];
  od: Record<string, string>;
};

function parseFrontmatter(data: string): Frontmatter {
  const out: Frontmatter = { name: '', description: '', triggers: [], od: {} };
  const lines = data.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const match = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!match) {
      i += 1;
      continue;
    }
    const key = match[1];
    let value = match[2];

    if (key === 'od') {
      i += 1;
      while (i < lines.length && (/^\s{2,}\S/.test(lines[i]) || lines[i].trim() === '')) {
        const nested = /^\s+([\w-]+):\s*(.*)$/.exec(lines[i]);
        if (nested) out.od[nested[1]] = unquote(nested[2]);
        i += 1;
      }
      continue;
    }

    if (value === '|' || value === '>' || value === '|-' || value === '>-') {
      const parts: string[] = [];
      i += 1;
      while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i].trim() === '')) {
        parts.push(lines[i].replace(/^\s{2}/, ''));
        i += 1;
      }
      value = parts.join('\n').trim();
    } else if (key === 'triggers') {
      i += 1;
      while (i < lines.length && /^\s+-\s/.test(lines[i])) {
        out.triggers.push(unquote(lines[i].replace(/^\s+-\s+/, '')));
        i += 1;
      }
      continue;
    } else {
      i += 1;
    }

    if (key === 'name') out.name = unquote(value);
    else if (key === 'description') out.description = unquote(value);
  }
  return out;
}

async function firstExisting(relatives: string[], dir: string): Promise<string | null> {
  for (const rel of relatives) {
    try {
      const stat = await fsp.stat(path.join(dir, rel));
      if (stat.isFile()) return rel;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function inferMode(id: string, text: string): string {
  const haystack = `${id} ${text}`.toLowerCase();
  if (/\b(ppt|deck|slide|slides|presentation|keynote)\b/.test(haystack)) return 'deck';
  if (/\b(prototype|landing|dashboard|website|web page|app ui|interface|homepage)\b/.test(haystack)) {
    return 'prototype';
  }
  return 'template';
}

function extractFont(text: string): string {
  const direct = /font-family\s*:\s*([^;\n}]+)/i.exec(text);
  const line = text.split(/\r?\n/).find((l) => /font/i.test(l) && /`[^`]+`/.test(l));
  const raw = direct?.[1] ?? (line ? /`([^`]+)`/.exec(line)?.[1] ?? '' : '');
  const first = raw.split(',')[0] ?? '';
  return first.replace(/["'`\\<>;{}]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function parseBrand(
  id: string,
  text: string,
): Omit<BrandEntry, 'dir' | 'designPath' | 'hasTokens' | 'custom'> {
  const lines = text.split(/\r?\n/);
  const heading = lines.find((line) => /^#\s+/.test(line));
  const name = heading ? heading.replace(/^#\s+/, '').trim() : id;

  let category = '';
  const quotes: string[] = [];
  for (const line of lines.slice(0, 40)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('>')) continue;
    const content = trimmed.replace(/^>\s?/, '');
    const cat = /^Category:\s*(.+)$/i.exec(content);
    if (cat) category = cat[1].trim();
    else if (content) quotes.push(content);
  }

  const colors = [...new Set((text.match(/#[0-9a-fA-F]{6}\b/g) ?? []).map((c) => c.toLowerCase()))];
  return {
    id,
    name,
    category,
    description: quotes.slice(0, 3).join(' ').trim(),
    font: extractFont(text),
    colors: colors.slice(0, 24),
  };
}

async function scanLibrary(root: string): Promise<LibraryIndex> {
  const templatesDir = path.join(root, 'design-templates');
  const brandsDir = path.join(root, 'design-systems');
  const templates: TemplateEntry[] = [];
  const brands: BrandEntry[] = [];

  if (await isDir(templatesDir)) {
    for (const entry of await fsp.readdir(templatesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const dir = path.join(templatesDir, entry.name);
      const skillPath = path.join(dir, 'SKILL.md');
      let text: string;
      try {
        text = await fsp.readFile(skillPath, 'utf8');
      } catch {
        continue;
      }
      const { data, body } = splitFrontmatter(text);
      const fm = parseFrontmatter(data);
      const heading = body
        .split(/\r?\n/)
        .find((line) => /^#\s+/.test(line))
        ?.replace(/^#\s+/, '')
        .trim();
      const displayName = (heading || fm.name || entry.name).slice(0, 90);
      const firstLine = body.split(/\r?\n/).find((line) => line.trim() && !line.startsWith('#')) ?? '';
      const description = (fm.description || firstLine).replace(/\s+/g, ' ').trim();
      templates.push({
        id: entry.name,
        name: displayName,
        description,
        mode: fm.od.mode || inferMode(entry.name, `${displayName} ${description}`),
        scenario: fm.od.scenario ?? '',
        platform: fm.od.platform ?? '',
        tags: fm.triggers,
        dir,
        skillPath,
        exampleRel: await firstExisting(['example.html', 'index.html', path.join('assets', 'template.html')], dir),
        coverRel: await firstExisting(['cover.jpg', 'cover.jpeg', 'cover.webp', 'cover.png', 'thumbnail.png', 'thumbnail.jpg'], dir),
      });
    }
  }

  if (await isDir(brandsDir)) {
    for (const entry of await fsp.readdir(brandsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === '_schema') continue;
      const dir = path.join(brandsDir, entry.name);
      const designPath = path.join(dir, 'DESIGN.md');
      let text: string;
      try {
        text = await fsp.readFile(designPath, 'utf8');
      } catch {
        continue;
      }
      brands.push({
        ...parseBrand(entry.name, text),
        dir,
        designPath,
        hasTokens: await firstExisting(['tokens.css'], dir) !== null,
        custom: false,
      });
    }
  }

  if (await isDir(CUSTOM_BRANDS_DIR)) {
    for (const entry of await fsp.readdir(CUSTOM_BRANDS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(CUSTOM_BRANDS_DIR, entry.name);
      const designPath = path.join(dir, 'DESIGN.md');
      let text: string;
      try {
        text = await fsp.readFile(designPath, 'utf8');
      } catch {
        continue;
      }
      brands.push({
        ...parseBrand(entry.name, text),
        dir,
        designPath,
        hasTokens: false,
        custom: true,
      });
    }
  }

  const modeRank = (mode: string) => {
    const order = ['prototype', 'deck', 'live-artifact', 'template', 'image', 'video', 'audio', 'utility'];
    const at = order.indexOf(mode);
    return at === -1 ? order.length : at;
  };
  templates.sort((a, b) => modeRank(a.mode) - modeRank(b.mode) || a.name.localeCompare(b.name));
  brands.sort((a, b) => Number(b.custom) - Number(a.custom) || a.name.localeCompare(b.name));

  return { root, templates, brands, scannedAt: Date.now() };
}

async function getIndex(force = false): Promise<LibraryIndex | null> {
  if (!libraryPath) return null;
  if (!force && index && index.root === libraryPath) return index;
  if (scanPromise) return scanPromise;
  scanPromise = scanLibrary(libraryPath)
    .then((next) => {
      index = next;
      return next;
    })
    .finally(() => {
      scanPromise = null;
    });
  return scanPromise;
}

/* ------------------------------------------------------------------ */
/* Search and prompt composition                                       */
/* ------------------------------------------------------------------ */

function matches(query: string, fields: Array<string | undefined>): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = fields.filter(Boolean).join(' ').toLowerCase();
  return q.split(/\s+/).every((part) => haystack.includes(part));
}

function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 24)).trimEnd()}\n\n[truncated]`;
}

async function readCapped(file: string, max: number): Promise<string> {
  try {
    return cap(await fsp.readFile(file, 'utf8'), max);
  } catch {
    return '';
  }
}

async function readSkillBody(file: string, max: number): Promise<string> {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const { body } = splitFrontmatter(raw);
    return cap(body.trim() || raw, max);
  } catch {
    return '';
  }
}

type ComposeInput = { templateId?: string | null; brandId?: string | null; brief?: string };

async function composePrompt(input: ComposeInput): Promise<{ text: string; title: string }> {
  const lib = await getIndex();
  const template = input.templateId ? lib?.templates.find((t) => t.id === input.templateId) : undefined;
  const brand = input.brandId ? lib?.brands.find((b) => b.id === input.brandId) : undefined;

  const parts: string[] = [];
  const brief = (input.brief ?? '').trim();
  if (brief) parts.push(`Brief:\n${brief}`);

  parts.push(
    'You are producing a design artifact in this project. Write real files, not only chat text.',
  );

  if (brand) {
    const design = await readCapped(brand.designPath, 6000);
    parts.push(
      `Brand / design system: ${brand.name}\nLocation: ${brand.designPath}\n\n${design}`,
    );
  }

  if (template) {
    const skill = await readSkillBody(template.skillPath, 7000);
    parts.push(
      `Design template: ${template.name}${template.mode ? ` (mode: ${template.mode})` : ''}\nLocation: ${template.dir}\n\n${skill}`,
    );
  }

  parts.push(
    [
      'Rules:',
      '- Apply the brand tokens (color, type, spacing, components) to every screen.',
      '- Produce a single self-contained HTML file (index.html unless the template says otherwise) plus any assets it needs, in this project.',
      '- After writing, reply with the file path and a one-line summary. Do not paste the whole HTML into chat.',
    ].join('\n'),
  );

  const titleBits = [template?.name ?? 'Design', brand ? `x ${brand.name}` : ''].filter(Boolean);
  return { text: cap(parts.join('\n\n---\n\n'), 15900), title: titleBits.join(' ') };
}

async function resolveMention(id: string): Promise<string | null> {
  const lib = await getIndex();
  if (!lib) return null;

  if (id.startsWith('t:')) {
    const template = lib.templates.find((t) => t.id === id.slice(2));
    if (!template) return null;
    const skill = await readSkillBody(template.skillPath, 14500);
    return cap(
      `Design template: ${template.name}${template.mode ? ` (mode: ${template.mode})` : ''}\nLocation: ${template.dir}\nRead this SKILL.md and the references/assets beside it before building.\n\n${skill}`,
      15900,
    );
  }

  if (id.startsWith('b:')) {
    const brand = lib.brands.find((b) => b.id === id.slice(2));
    if (!brand) return null;
    const design = await readCapped(brand.designPath, 14500);
    return cap(
      `Brand / design system: ${brand.name}\nLocation: ${brand.designPath}\nApply these tokens to the artifact.\n\n${design}`,
      15900,
    );
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* Instructions                                                        */
/* ------------------------------------------------------------------ */

async function publishInstructions(): Promise<void> {
  try {
    if (!libraryPath) {
      await serviceHost.setInstructions(null, '');
      return;
    }
    const text = cap(
      [
        `The Open Design library is at ${libraryPath}.`,
        'A design template is design-templates/<id>/ with a SKILL.md plus references/ and assets/; a brand is design-systems/<id>/DESIGN.md.',
        'Before building any interface, deck, poster or document, read the chosen template\'s SKILL.md and the brand\'s DESIGN.md and follow both.',
        'Design Studio can attach them: use the @Design library menu, the Design Studio panel, or /design.',
      ].join(' '),
      4000,
    );
    await serviceHost.setInstructions(null, text);
  } catch {
    /* instructions are a nicety, never fail the service for them */
  }
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

function sendJson(res: http.ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > 1_000_000) throw new Error('body too large');
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
};

async function handlePreview(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
): Promise<void> {
  if (url.searchParams.get('k') !== PREVIEW_KEY) {
    res.writeHead(401, { 'Content-Type': 'text/plain' });
    res.end('Unauthorized');
    return;
  }
  if (!libraryPath) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('No library configured');
    return;
  }

  const segments = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
  // ['preview', 't' | 'b', id, ...rest]
  const kind = segments[1];
  const id = segments[2];
  if (!id || !/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') {
    res.writeHead(400).end();
    return;
  }
  if (kind !== 't' && kind !== 'b') {
    res.writeHead(404).end();
    return;
  }

  const lib = await getIndex();
  const brandEntry = kind === 'b' ? lib?.brands.find((b) => b.id === id) : undefined;
  const root = path.resolve(
    kind === 't'
      ? path.join(libraryPath, 'design-templates')
      : brandEntry?.custom
        ? CUSTOM_BRANDS_DIR
        : path.join(libraryPath, 'design-systems'),
  );

  const base = path.join(root, id);
  let rest = segments.slice(3).join('/');
  if (!rest) {
    if (kind === 't') {
      const lib = await getIndex();
      const template = lib?.templates.find((t) => t.id === id);
      rest = template?.exampleRel ?? 'index.html';
    } else {
      rest = 'DESIGN.md';
    }
  }

  let target = path.resolve(base, rest);
  if (target !== root && !target.startsWith(root + path.sep)) {
    res.writeHead(403).end();
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(target);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  if (stat.isDirectory()) {
    target = path.join(target, 'index.html');
    try {
      stat = await fsp.stat(target);
    } catch {
      res.writeHead(404).end();
      return;
    }
  }
  if (!stat.isFile() || stat.size > 20_000_000) {
    res.writeHead(404).end();
    return;
  }

  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(await fsp.readFile(target));
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const route = url.pathname;

  if (route === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (route === '/info') {
    const lib = await getIndex();
    sendJson(res, 200, {
      libraryPath,
      configured: Boolean(libraryPath),
      templates: lib?.templates.length ?? 0,
      brands: lib?.brands.length ?? 0,
      scannedAt: lib?.scannedAt ?? null,
      previewBase: `http://127.0.0.1:${PORT}/preview`,
      previewKey: PREVIEW_KEY,
      configFile: CONFIG_FILE,
    });
    return;
  }

  if (route === '/entries') {
    const lib = await getIndex();
    const kind = url.searchParams.get('kind') ?? 'template';
    const q = url.searchParams.get('q') ?? '';
    if (!lib) {
      sendJson(res, 200, { items: [], libraryPath: null });
      return;
    }
    if (kind === 'brand') {
      sendJson(res, 200, {
        items: lib.brands
          .filter((b) => matches(q, [b.id, b.name, b.category, b.description]))
          .map(({ designPath: _d, dir: _dir, ...rest }) => rest),
      });
      return;
    }
    sendJson(res, 200, {
      items: lib.templates
        .filter((t) => matches(q, [t.id, t.name, t.description, t.mode, t.scenario, t.platform, ...t.tags]))
        .map(({ skillPath: _s, dir: _d, ...rest }) => rest),
    });
    return;
  }

  if (route === '/entry') {
    const kind = url.searchParams.get('kind') ?? 'template';
    const id = url.searchParams.get('id') ?? '';
    const lib = await getIndex();
    if (!lib) {
      sendJson(res, 404, { error: 'no library' });
      return;
    }
    if (kind === 'brand') {
      const brand = lib.brands.find((b) => b.id === id);
      if (!brand) {
        sendJson(res, 404, { error: 'not found' });
        return;
      }
      const design = await readCapped(brand.designPath, 60_000);
      sendJson(res, 200, { ...brand, design });
      return;
    }
    const template = lib.templates.find((t) => t.id === id);
    if (!template) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const skillRaw = await readCapped(template.skillPath, 60_000);
    sendJson(res, 200, {
      ...template,
      skill: splitFrontmatter(skillRaw).body.trim() || skillRaw,
    });
    return;
  }

  if (route === '/config' && req.method === 'POST') {
    const body = (await readBody(req)) as { libraryPath?: unknown };
    const raw = typeof body.libraryPath === 'string' ? body.libraryPath.trim() : '';
    if (!raw) {
      await saveConfig(null);
      sendJson(res, 200, { libraryPath: null });
      return;
    }
    const next = expandHome(raw);
    if (!(await isDir(next))) {
      sendJson(res, 400, { error: `Not a folder: ${next}` });
      return;
    }
    await saveConfig(next);
    sendJson(res, 200, { libraryPath: next });
    return;
  }

  if (route === '/brands' && req.method === 'POST') {
    try {
      const created = await createCustomBrand((await readBody(req)) as Record<string, unknown>);
      sendJson(res, 201, created);
    } catch (cause) {
      sendJson(res, 400, { error: cause instanceof Error ? cause.message : String(cause) });
    }
    return;
  }

  if (route === '/cover') {
    const kind = url.searchParams.get('kind') === 'b' ? 'b' : 't';
    const id = url.searchParams.get('id') ?? '';
    const lib = await getIndex();
    const entry =
      kind === 't' ? lib?.templates.find((t) => t.id === id) : lib?.brands.find((b) => b.id === id);
    const file = kind === 't' ? (entry as TemplateEntry | undefined)?.coverRel : null;
    if (!entry || !file) {
      sendJson(res, 404, { error: 'no cover' });
      return;
    }
    const target = path.join(entry.dir, file);
    const stat = await fsp.stat(target);
    if (stat.size > 4_000_000) {
      sendJson(res, 413, { error: 'cover too large' });
      return;
    }
    const mime = MIME[path.extname(target).toLowerCase()] ?? 'image/png';
    const bytes = await fsp.readFile(target);
    sendJson(res, 200, { dataUrl: `data:${mime};base64,${bytes.toString('base64')}` });
    return;
  }

  if (route === '/refresh' && req.method === 'POST') {
    const lib = await getIndex(true);
    sendJson(res, 200, { templates: lib?.templates.length ?? 0, brands: lib?.brands.length ?? 0 });
    return;
  }

  if (route === '/compose' && req.method === 'POST') {
    const body = (await readBody(req)) as ComposeInput;
    sendJson(res, 200, await composePrompt(body));
    return;
  }

  if (route === MENTIONS_SEARCH_PATH && req.method === 'POST') {
    const body = (await readBody(req)) as { query?: string };
    const q = (body.query ?? '').trim();
    const lib = await getIndex();
    const items: Array<{ id: string; title: string; subtitle?: string }> = [];
    if (lib) {
      for (const t of lib.templates) {
        if (!matches(q, [t.id, t.name, t.description, t.mode, ...t.tags])) continue;
        items.push({ id: `t:${t.id}`, title: t.name, subtitle: [t.mode, 'template'].filter(Boolean).join(' · ') });
        if (items.length >= 20) break;
      }
      for (const b of lib.brands) {
        if (items.length >= 20) break;
        if (!matches(q, [b.id, b.name, b.category, b.description])) continue;
        items.push({ id: `b:${b.id}`, title: b.name, subtitle: [b.category, 'brand'].filter(Boolean).join(' · ') });
      }
    }
    sendJson(res, 200, { items });
    return;
  }

  if (route === MENTIONS_RESOLVE_PATH && req.method === 'POST') {
    const body = (await readBody(req)) as { id?: string };
    const text = body.id ? await resolveMention(body.id) : null;
    if (!text) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    sendJson(res, 200, { text });
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

/* ------------------------------------------------------------------ */
/* Start                                                               */
/* ------------------------------------------------------------------ */

await loadConfig();
await publishInstructions();

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const run = url.pathname.startsWith('/preview/')
    ? handlePreview(req, res, url)
    : req.headers.authorization === `Bearer ${TOKEN}`
      ? handleApi(req, res, url)
      : Promise.resolve(sendJson(res, 401, { error: 'unauthorized' }));
  run.catch(() => {
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    else res.end();
  });
});

server.listen(PORT, '127.0.0.1');
