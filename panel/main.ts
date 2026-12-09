import { connectHost } from '@openchamber/sdk';
import { applyHostReady, mountSearchField, mountTextField } from '@openchamber/sdk/ui';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

type Template = {
  id: string;
  name: string;
  description: string;
  mode: string;
  scenario: string;
  platform: string;
  tags: string[];
  exampleRel: string | null;
  coverRel: string | null;
};

type Brand = {
  id: string;
  name: string;
  category: string;
  description: string;
  font: string;
  colors: string[];
  hasTokens: boolean;
  custom: boolean;
};

type Info = {
  templates: number;
  brands: number;
  previewBase: string;
  previewKey: string;
};

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

const host = connectHost();

const bodyEl = document.getElementById('ds-body') as HTMLElement;
const stepsEl = document.getElementById('ds-steps') as HTMLElement;
const footEl = document.getElementById('ds-foot') as HTMLElement;

let booted = false;
let info: Info | null = null;
let templates: Template[] = [];
let brands: Brand[] = [];
let step = 1;
let template: Template | null = null;
let brand: Brand | null = null;
let brief = '';
let error = '';
let busy = false;
let brandFormOpen = false;
let brandFormError = '';
let savingBrand = false;
let brandDetail: Brand | null = null;
let docFontSize = 14;
const queries = { templates: '', brands: '' };
const filters = { type: '', category: '', brandType: '' };
const brandDraft = { name: '', category: '', colors: '', font: '', notes: '' };

const PAGE_SIZE = 24;
let templateLimit = PAGE_SIZE;
let brandLimit = PAGE_SIZE;
let templateGrid: HTMLElement | null = null;
let brandGrid: HTMLElement | null = null;
let templateTimer: number | undefined;
let brandTimer: number | undefined;
const coverCache = new Map<string, string>();
const coverWaiters = new Map<string, HTMLElement[]>();
const coverQueue: Array<() => void> = [];
let coverActive = 0;
const COVER_CONCURRENCY = 3;

type Mount = { dispose(): void };

function makeRegion(el: HTMLElement) {
  let mounts: Mount[] = [];
  return {
    el,
    clear() {
      for (const mount of mounts) mount.dispose();
      mounts = [];
      el.replaceChildren();
    },
    add<T extends Mount>(mount: T): T {
      mounts.push(mount);
      return mount;
    },
  };
}

const bodyRegion = makeRegion(bodyEl);
const footRegion = makeRegion(footEl);

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function esc(value: string | undefined | null): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function api<T = unknown>(method: string, path: string, payload?: unknown): Promise<T> {
  const result = await host.serviceRequest({
    method: method as 'GET' | 'POST',
    path,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const raw = result.body;
  let parsed: any = {};
  try {
    parsed = typeof raw === 'string' ? (raw ? JSON.parse(raw) : {}) : raw;
  } catch {
    parsed = {};
  }
  if (result.status >= 400) {
    throw new Error(parsed?.error || parsed?.message || `Request failed (${result.status})`);
  }
  return parsed as T;
}

function emptyNode(title: string, text: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'ds-empty';
  el.innerHTML = `<b>${esc(title)}</b>${esc(text)}`;
  return el;
}

type ActionVariant = 'primary' | 'secondary' | 'ghost';

function actionButton(
  label: string,
  variant: ActionVariant,
  onClick: () => void,
  disabled = false,
): HTMLButtonElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = `ds-btn ${variant}`;
  el.textContent = label;
  el.disabled = disabled;
  el.onclick = onClick;
  return el;
}

function previewUrl(forTemplate: Template): string | null {
  if (!info || !forTemplate.exampleRel) return null;
  const rel = forTemplate.exampleRel.split('/').map(encodeURIComponent).join('/');
  return `${info.previewBase}/t/${encodeURIComponent(forTemplate.id)}/${rel}?k=${encodeURIComponent(info.previewKey)}`;
}

function reportError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const MODE_ICONS: Record<string, string> = {
  prototype:
    '<rect x="2.5" y="3.5" width="15" height="13" rx="2"/><path d="M2.5 7h15"/>',
  deck:
    '<rect x="2.5" y="4" width="12" height="9" rx="1.5"/><path d="M17.5 6.5v7a2 2 0 0 1-2 2H6"/><path d="M6.5 16.5h5"/>',
  template:
    '<rect x="3" y="3" width="5.5" height="5.5" rx="1"/><rect x="11.5" y="3" width="5.5" height="5.5" rx="1"/><rect x="3" y="11.5" width="5.5" height="5.5" rx="1"/><rect x="11.5" y="11.5" width="5.5" height="5.5" rx="1"/>',
  image:
    '<rect x="2.5" y="4" width="15" height="12" rx="2"/><circle cx="7" cy="8.5" r="1.4"/><path d="M4 15l4.5-4.5 3 3 2-2L17.5 15"/>',
  video:
    '<rect x="2.5" y="4.5" width="15" height="11" rx="2"/><path d="M8.5 8l4 2.5-4 2.5z" fill="currentColor" stroke="none"/>',
  audio:
    '<path d="M3.5 10h.01M6.5 7v6M9.5 4.5v11M12.5 7v6M15.5 8.5v3M18 10h.01"/>',
  utility:
    '<path d="M3.5 6.5h7M14 6.5h2.5M3.5 13.5h2.5M9 13.5h7.5"/><circle cx="12" cy="6.5" r="2"/><circle cx="7" cy="13.5" r="2"/>',
  'live-artifact': '<path d="M3 16.5V9M7.5 16.5V4.5M12 16.5v-5M16.5 16.5V7"/>',
};

function modeClass(mode: string): string {
  return `mode-${(mode || 'template').toLowerCase().replace(/[^a-z-]/g, '')}`;
}

function modeIcon(mode: string): string {
  const paths = MODE_ICONS[(mode || '').toLowerCase()] ?? MODE_ICONS.template;
  return `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

const CATEGORY_COLORS: Record<string, string> = {
  design: '#06b6d4',
  marketing: '#f97316',
  product: '#84cc16',
  finance: '#eab308',
  operation: '#a855f7',
  engineering: '#64748b',
  research: '#14b8a6',
  policy: '#ef4444',
  education: '#0ea5e9',
  strategy: '#d946ef',
  'live-artifacts': '#f43f5e',
  hr: '#fb7185',
  sale: '#22c55e',
  personal: '#8b5cf6',
};

function categoryColor(name: string): string {
  const key = name.trim().toLowerCase();
  if (CATEGORY_COLORS[key]) return CATEGORY_COLORS[key];
  let hash = 0;
  for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${hash} 60% 55%)`;
}

function titleCase(value: string): string {
  return value.replace(/(^|[\s-])([a-z])/g, (_match, sep: string, ch: string) => sep + ch.toUpperCase());
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

const TYPE_ORDER = ['prototype', 'deck', 'template', 'image', 'video', 'audio', 'live-artifact', 'utility'];

function templateTypeOptions(): string[] {
  const present = new Set(templates.map((entry) => entry.mode || 'template'));
  const ordered = TYPE_ORDER.filter((type) => present.has(type));
  for (const type of [...present].sort()) {
    if (!ordered.includes(type)) ordered.push(type);
  }
  return ordered;
}

function chipRow(
  labelText: string,
  values: Array<{ value: string; label: string }>,
  current: string,
  onPick: (value: string) => void,
): HTMLElement {
  const row = document.createElement('div');
  row.className = 'ds-filter-row';
  const label = document.createElement('span');
  label.className = 'ds-filter-label';
  label.textContent = labelText;
  row.append(label);

  const chips = new Map<string, HTMLButtonElement>();
  function paint(value: string): void {
    for (const [key, chip] of chips) chip.classList.toggle('on', key === value);
  }
  function add(value: string, text: string): void {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `ds-chip${current === value ? ' on' : ''}`;
    chip.textContent = text;
    chip.onclick = () => {
      onPick(value);
      paint(value);
    };
    chips.set(value, chip);
    row.append(chip);
  }

  add('', 'All');
  for (const item of values) add(item.value, item.label);
  return row;
}

function brandFont(font: string): string {
  return font.replace(/[^a-zA-Z0-9 \-_,.]/g, '');
}

let coverObserver: IntersectionObserver | null = null;

function ensureCoverObserver(): IntersectionObserver {
  if (!coverObserver) {
    coverObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          coverObserver?.unobserve(entry.target);
          enqueueCover(entry.target as HTMLElement);
        }
      },
      { root: bodyEl, rootMargin: '120px 0px' },
    );
  }
  return coverObserver;
}

function showCover(box: HTMLElement, dataUrl: string): void {
  const img = document.createElement('img');
  img.alt = '';
  img.decoding = 'async';
  img.loading = 'lazy';
  img.src = dataUrl;
  box.replaceChildren(img);
}

function enqueueCover(box: HTMLElement): void {
  const id = box.dataset.coverId;
  if (!id) return;
  const cached = coverCache.get(id);
  if (cached) {
    showCover(box, cached);
    return;
  }
  const waiters = coverWaiters.get(id);
  if (waiters) {
    waiters.push(box);
    return;
  }
  coverWaiters.set(id, [box]);
  coverQueue.push(() => {
    void loadCover(id);
  });
  pumpCovers();
}

function pumpCovers(): void {
  while (coverActive < COVER_CONCURRENCY && coverQueue.length) {
    const job = coverQueue.shift();
    if (!job) break;
    coverActive += 1;
    job();
  }
}

async function loadCover(id: string): Promise<void> {
  try {
    const { dataUrl } = await api<{ dataUrl: string }>(
      'GET',
      `/cover?kind=t&id=${encodeURIComponent(id)}`,
    );
    coverCache.set(id, dataUrl);
    for (const box of coverWaiters.get(id) ?? []) showCover(box, dataUrl);
  } catch {
    /* keep the fallback */
  } finally {
    coverWaiters.delete(id);
    coverActive -= 1;
    pumpCovers();
  }
}

function coverNode(entry: Template): HTMLElement {
  const cover = document.createElement('span');
  cover.className = `ds-cover ${modeClass(entry.mode)}`;
  cover.innerHTML = `<span class="cover-fallback">${modeIcon(entry.mode)}</span>`;
  if (entry.coverRel) {
    cover.dataset.coverId = entry.id;
    ensureCoverObserver().observe(cover);
  }
  return cover;
}

/* ------------------------------------------------------------------ */
/* Data                                                                */
/* ------------------------------------------------------------------ */

async function load(): Promise<void> {
  error = '';
  try {
    info = await api<Info>('GET', '/info');
    const [templateList, brandList] = await Promise.all([
      api<{ items: Template[] }>('GET', '/entries?kind=template'),
      api<{ items: Brand[] }>('GET', '/entries?kind=brand'),
    ]);
    templates = templateList.items ?? [];
    brands = brandList.items ?? [];
  } catch (cause) {
    error = reportError(cause);
  }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function renderAll(): void {
  renderSteps();
  renderBody();
  renderFoot();
}

function renderSteps(): void {
  stepsEl.replaceChildren();
  stepsEl.style.display = 'flex';
  const labels = ['Template', 'Brand', 'Brief'];
  for (let n = 1; n <= 3; n += 1) {
    if (n > 1) {
      const line = document.createElement('span');
      line.className = 'ds-line';
      stepsEl.append(line);
    }
    const el = document.createElement('div');
    el.className = `ds-step${step === n ? ' on' : ''}${step > n ? ' done' : ''}`;
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-current', step === n ? 'step' : 'false');
    const num = document.createElement('span');
    num.className = 'num';
    if (step > n) {
      num.innerHTML =
        '<svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.2 5 8.7l4.5-5"/></svg>';
    } else {
      num.textContent = String(n);
    }
    el.append(num, document.createTextNode(labels[n - 1]));
    const go = () => {
      step = n;
      renderAll();
    };
    el.onclick = go;
    el.onkeydown = (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        go();
      }
    };
    stepsEl.append(el);
  }
}

function renderBody(): void {
  bodyRegion.clear();
  templateGrid = null;
  brandGrid = null;
  bodyEl.classList.remove('center');

  if (error) {
    const banner = document.createElement('div');
    banner.className = 'ds-banner error';
    banner.setAttribute('role', 'alert');
    banner.textContent = error;
    bodyEl.append(banner);
    const retry = document.createElement('div');
    retry.className = 'ds-btn-row';
    retry.append(
      actionButton('Retry', 'secondary', () => {
        void load().then(renderAll);
      }),
    );
    bodyEl.append(retry);
    return;
  }

  if (!info) {
    bodyEl.classList.add('center');
    bodyEl.textContent = 'Loading the design library…';
    return;
  }

  if (step === 1) renderTemplateStep();
  else if (step === 2) {
    if (brandFormOpen) renderBrandForm();
    else if (brandDetail) renderBrandDetail();
    else renderBrandStep();
  } else renderBriefStep();
}

/* --- step 1: template ------------------------------------------------ */

function renderTemplateStep(): void {
  const searchHost = document.createElement('div');
  bodyEl.append(searchHost);
  bodyRegion.add(
    mountSearchField(searchHost, {
      value: queries.templates,
      placeholder: `Search ${templates.length} templates…`,
      autofocus: true,
      onChange: (value: string) => {
        queries.templates = value;
        templateLimit = PAGE_SIZE;
        window.clearTimeout(templateTimer);
        templateTimer = window.setTimeout(() => {
          if (templateGrid) fillTemplateGrid(templateGrid);
        }, 120);
      },
    }),
  );

  const grid = document.createElement('div');
  grid.className = 'ds-grid';
  templateGrid = grid;

  const filterHost = document.createElement('div');
  filterHost.className = 'ds-filters';
  bodyEl.append(filterHost);

  const types = templateTypeOptions();
  if (types.length) {
    filterHost.append(
      chipRow(
        'Type',
        types.map((value) => ({ value, label: titleCase(value) })),
        filters.type,
        (value) => {
          filters.type = value;
          templateLimit = PAGE_SIZE;
          fillTemplateGrid(grid);
        },
      ),
    );
  }
  const categories = uniqueSorted(templates.map((entry) => entry.scenario));
  if (categories.length) {
    filterHost.append(
      chipRow(
        'Category',
        categories.map((value) => ({ value, label: titleCase(value) })),
        filters.category,
        (value) => {
          filters.category = value;
          templateLimit = PAGE_SIZE;
          fillTemplateGrid(grid);
        },
      ),
    );
  }

  bodyEl.append(grid);

  if (!templates.length) {
    bodyEl.append(
      emptyNode('No templates found', 'The bundled library looks empty. Reinstall the extension to restore it.'),
    );
    return;
  }
  fillTemplateGrid(grid);
}

function fillTemplateGrid(grid: HTMLElement): void {
  grid.replaceChildren();
  const q = queries.templates.trim().toLowerCase();
  const items = templates.filter((entry) => {
    if (filters.type && (entry.mode || 'template') !== filters.type) return false;
    if (filters.category && entry.scenario !== filters.category) return false;
    if (!q) return true;
    return [entry.name, entry.description, entry.mode, entry.scenario, ...entry.tags]
      .join(' ')
      .toLowerCase()
      .includes(q);
  });

  if (!items.length) {
    grid.append(emptyNode('No match', 'Try another word or filter.'));
    return;
  }

  for (const entry of items.slice(0, templateLimit)) {
    const card = document.createElement('div');
    card.className = `ds-card${template?.id === entry.id ? ' on' : ''}`;
    const url = previewUrl(entry);
    card.innerHTML = `
      <div class="cname">${esc(entry.name)}</div>
      <div class="cdesc">${esc(entry.description)}</div>
      <div class="crow">
        <span class="ds-mode ${modeClass(entry.mode)}">${esc(entry.mode || 'template')}</span>
        ${entry.scenario ? `<span class="ds-cat"><i style="background:${esc(categoryColor(entry.scenario))}"></i>${esc(entry.scenario)}</span>` : ''}
      </div>
      <div class="ds-card-actions">
        <button type="button" class="ds-act" data-act="preview" ${url ? '' : 'disabled title="No preview for this template"'}>Preview</button>
        <button type="button" class="ds-act primary" data-act="select">Select</button>
      </div>`;
    card.prepend(coverNode(entry));
    card.querySelector<HTMLButtonElement>('[data-act="preview"]')?.addEventListener('click', () => {
      if (url) void host.openUrl(url);
    });
    card.querySelector<HTMLButtonElement>('[data-act="select"]')?.addEventListener('click', () => {
      template = entry;
      step = 2;
      renderAll();
    });
    grid.append(card);
  }

  if (items.length > templateLimit) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'ds-more';
    more.textContent = `Show more · ${items.length - templateLimit} left`;
    more.onclick = () => {
      templateLimit += PAGE_SIZE;
      fillTemplateGrid(grid);
    };
    grid.append(more);
  }
}

/* --- step 2: brand --------------------------------------------------- */

function renderBrandForm(): void {
  if (brandFormError) {
    const banner = document.createElement('div');
    banner.className = 'ds-banner error';
    banner.setAttribute('role', 'alert');
    banner.textContent = brandFormError;
    bodyEl.append(banner);
  }

  const intro = document.createElement('div');
  intro.className = 'ds-hint';
  intro.textContent =
    'A brand is a palette, a typeface and a point of view. It is saved on this machine and shows up in your brand list.';
  bodyEl.append(intro);

  const fields: Array<{
    key: keyof typeof brandDraft;
    label: string;
    placeholder: string;
    multiline?: boolean;
    rows?: number;
    mono?: boolean;
    hint?: string;
  }> = [
    { key: 'name', label: 'Name', placeholder: 'Acme' },
    { key: 'category', label: 'Category', placeholder: 'SaaS, fintech, editorial…' },
    {
      key: 'colors',
      label: 'Colors',
      placeholder: '#635bff, #0a2540, #ffffff',
      mono: true,
      hint: 'Comma-separated hex colors. The first one is the primary.',
    },
    { key: 'font', label: 'Typeface', placeholder: 'Inter' },
    { key: 'notes', label: 'Notes', placeholder: 'Warm, precise, high contrast…', multiline: true, rows: 3 },
  ];

  for (const item of fields) {
    const field = document.createElement('div');
    field.className = 'ds-field';
    const label = document.createElement('span');
    label.className = 'ds-label';
    label.textContent = item.label;
    const control = document.createElement('div');
    field.append(label, control);
    if (item.hint) {
      const hint = document.createElement('span');
      hint.className = 'ds-hint';
      hint.textContent = item.hint;
      field.append(hint);
    }
    bodyEl.append(field);
    bodyRegion.add(
      mountTextField(control, {
        value: brandDraft[item.key],
        placeholder: item.placeholder,
        multiline: item.multiline,
        rows: item.rows,
        mono: item.mono,
        onChange: (value: string) => {
          brandDraft[item.key] = value;
        },
      }),
    );
  }
}

function renderBrandDetail(): void {
  if (!brandDetail) return;
  const entry = brandDetail;

  const bar = document.createElement('div');
  bar.className = 'ds-preview-bar';
  bar.innerHTML = `
    <div class="ds-size" role="group" aria-label="Preview text size">
      <button type="button" data-size="-1" aria-label="Decrease text size">−</button>
      <span class="val" data-size-label>${docFontSize}px</span>
      <button type="button" data-size="1" aria-label="Increase text size">+</button>
    </div>
    <button type="button" class="ds-quiet" data-close-preview>Close preview</button>`;

  const head = document.createElement('div');
  head.className = 'ds-summary';
  const swatches = entry.colors
    .map((color) => `<span class="ds-sw" style="background:${esc(color)}" title="${esc(color)}"></span>`)
    .join('');
  head.innerHTML = `
    <div class="ds-summary-row"><span class="k">Brand</span><span class="v" style="font-weight:500">${esc(entry.name)}</span></div>
    <div class="ds-summary-row"><span class="k">Category</span><span class="v">${esc(entry.category || 'Custom')}</span></div>
    <div class="ds-summary-row"><span class="k">Palette</span><span class="v ds-swatches" style="margin-left:0">${swatches}</span></div>
    ${entry.font ? `<div class="ds-summary-row"><span class="k">Type</span><span class="v" style="font-family:'${esc(brandFont(entry.font))}',serif">Aa · ${esc(entry.font)}</span></div>` : ''}`;

  const doc = document.createElement('div');
  doc.className = 'ds-doc';
  doc.style.fontSize = `${docFontSize}px`;
  doc.textContent = 'Loading DESIGN.md…';

  bodyEl.append(bar, head, doc);

  const label = bar.querySelector<HTMLElement>('[data-size-label]');
  bar.querySelectorAll<HTMLButtonElement>('[data-size]').forEach((button) => {
    button.addEventListener('click', () => {
      docFontSize = Math.min(24, Math.max(10, docFontSize + Number(button.dataset.size)));
      if (label) label.textContent = `${docFontSize}px`;
      doc.style.fontSize = `${docFontSize}px`;
      void host.storage.set('docFontSize', docFontSize);
    });
  });
  bar.querySelector<HTMLButtonElement>('[data-close-preview]')?.addEventListener('click', () => {
    brandDetail = null;
    renderAll();
  });

  void api<{ design: string }>('GET', `/entry?kind=brand&id=${encodeURIComponent(entry.id)}`)
    .then((data) => {
      doc.textContent = data.design;
    })
    .catch((cause) => {
      doc.textContent = reportError(cause);
    });
}

function renderBrandStep(): void {
  const searchHost = document.createElement('div');
  bodyEl.append(searchHost);
  bodyRegion.add(
    mountSearchField(searchHost, {
      value: queries.brands,
      placeholder: `Search ${brands.length} brands…`,
      autofocus: true,
      onChange: (value: string) => {
        queries.brands = value;
        brandLimit = PAGE_SIZE;
        window.clearTimeout(brandTimer);
        brandTimer = window.setTimeout(() => {
          if (brandGrid) fillBrandGrid(brandGrid);
        }, 120);
      },
    }),
  );

  const grid = document.createElement('div');
  grid.className = 'ds-grid';
  brandGrid = grid;

  const filterHost = document.createElement('div');
  filterHost.className = 'ds-filters';
  bodyEl.append(filterHost);

  const categories = uniqueSorted(brands.map((entry) => entry.category));
  if (categories.length) {
    filterHost.append(
      chipRow(
        'Type',
        categories.map((value) => ({ value, label: titleCase(value) })),
        filters.brandType,
        (value) => {
          filters.brandType = value;
          brandLimit = PAGE_SIZE;
          fillBrandGrid(grid);
        },
      ),
    );
  }

  bodyEl.append(grid);
  fillBrandGrid(grid);
}

function fillBrandGrid(grid: HTMLElement): void {
  grid.replaceChildren();

  const create = document.createElement('div');
  create.className = 'ds-card ds-card-create';
  create.innerHTML = `
    <div class="cname">New brand</div>
    <div class="cdesc">Name it, pick a palette and a typeface.</div>
    <div class="crow"><span class="ds-tag">custom</span></div>
    <div class="ds-card-actions"><button type="button" class="ds-act" data-act="create">Create</button></div>`;
  create.querySelector<HTMLButtonElement>('[data-act="create"]')?.addEventListener('click', () => {
    brandFormOpen = true;
    brandFormError = '';
    renderAll();
  });
  grid.append(create);

  const none = document.createElement('div');
  none.className = `ds-card${brand === null ? ' on' : ''}`;
  none.innerHTML = `
    <div class="cname">No brand</div>
    <div class="cdesc">Let the template's own visual language lead.</div>
    <div class="crow"><span class="ds-tag">neutral</span></div>
    <div class="ds-card-actions"><button type="button" class="ds-act primary" data-act="select">Select</button></div>`;
  none.querySelector<HTMLButtonElement>('[data-act="select"]')?.addEventListener('click', () => {
    brand = null;
    step = 3;
    renderAll();
  });
  grid.append(none);

  const q = queries.brands.trim().toLowerCase();
  const items = brands.filter((entry) => {
    if (filters.brandType && entry.category !== filters.brandType) return false;
    if (!q) return true;
    return [entry.name, entry.category, entry.description].join(' ').toLowerCase().includes(q);
  });

  for (const entry of items.slice(0, brandLimit)) {
    const card = document.createElement('div');
    card.className = `ds-card${brand?.id === entry.id ? ' on' : ''}`;
    const swatches = entry.colors
      .slice(0, 6)
      .map((color) => `<span class="ds-sw" style="background:${esc(color)}"></span>`)
      .join('');
    const specimen = entry.font
      ? `<span class="ds-type" style="font-family:'${esc(brandFont(entry.font))}',serif" title="${esc(entry.font)}">Aa</span>`
      : '';
    card.innerHTML = `
      <div class="brand-name-row"><span class="cname">${esc(entry.name)}</span>${specimen}</div>
      <div class="cdesc">${esc(entry.description || entry.category || 'Design system')}</div>
      <div class="crow">
        ${entry.custom ? '<span class="ds-tag custom">custom</span>' : ''}
        ${entry.category ? `<span class="ds-tag">${esc(entry.category)}</span>` : ''}
        <span class="ds-swatches">${swatches}</span>
      </div>
      <div class="ds-card-actions">
        <button type="button" class="ds-act" data-act="preview">Preview</button>
        <button type="button" class="ds-act primary" data-act="select">Select</button>
      </div>`;
    card.querySelector<HTMLButtonElement>('[data-act="preview"]')?.addEventListener('click', () => {
      brandDetail = entry;
      renderAll();
    });
    card.querySelector<HTMLButtonElement>('[data-act="select"]')?.addEventListener('click', () => {
      brand = entry;
      step = 3;
      renderAll();
    });
    grid.append(card);
  }

  if (!items.length && q) {
    grid.append(emptyNode('No match', 'Try another word or filter, or use No brand.'));
  }

  if (items.length > brandLimit) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'ds-more';
    more.textContent = `Show more · ${items.length - brandLimit} left`;
    more.onclick = () => {
      brandLimit += PAGE_SIZE;
      fillBrandGrid(grid);
    };
    grid.append(more);
  }
}

/* --- step 3: brief --------------------------------------------------- */

function renderBriefStep(): void {
  if (!template) {
    bodyEl.append(emptyNode('Pick a template first', 'Step 1 is the design shape the agent follows.'));
    const pick = document.createElement('div');
    pick.className = 'ds-btn-row';
    pick.append(
      actionButton('Choose a template', 'secondary', () => {
        step = 1;
        renderAll();
      }),
    );
    bodyEl.append(pick);
    return;
  }

  const summary = document.createElement('div');
  summary.className = 'ds-summary';
  summary.innerHTML = `
    <div class="ds-summary-row">
      <span class="k">Template</span><span class="v">${esc(template.name)}</span>
      <span class="row-actions"><button type="button" class="change" data-go="1">Change</button></span>
    </div>
    <div class="ds-summary-row">
      <span class="k">Brand</span><span class="v">${brand ? esc(brand.name) : 'No brand'}</span>
      <span class="row-actions">
        ${brand ? '<button type="button" class="change" data-doc="1">View</button>' : ''}
        <button type="button" class="change" data-go="2">Change</button>
      </span>
    </div>`;
  summary.querySelectorAll<HTMLButtonElement>('[data-go]').forEach((el) => {
    el.onclick = () => {
      step = Number(el.dataset.go);
      renderAll();
    };
  });
  const docButton = summary.querySelector<HTMLButtonElement>('[data-doc]');
  if (docButton && brand) {
    docButton.onclick = () => {
      brandDetail = brand;
      step = 2;
      renderAll();
    };
  }
  bodyEl.append(summary);

  const field = document.createElement('div');
  field.className = 'ds-field';
  const label = document.createElement('span');
  label.className = 'ds-label';
  label.textContent = 'Brief';
  const control = document.createElement('div');
  field.append(label, control);
  bodyEl.append(field);
  bodyRegion.add(
    mountTextField(control, {
      value: brief,
      multiline: true,
      rows: 5,
      placeholder: 'What are we designing? Audience, goal, content, constraints…',
      onChange: (value: string) => {
        brief = value;
      },
    }),
  );

  const hint = document.createElement('div');
  hint.className = 'ds-hint';
  hint.textContent =
    "Your brief plus the template's SKILL.md and the brand's DESIGN.md are inserted into the message so you can edit them before sending. Leave the brief empty to insert just the template.";
  bodyEl.append(hint);
}

/* ------------------------------------------------------------------ */
/* Footer                                                              */
/* ------------------------------------------------------------------ */

function renderFoot(): void {
  footRegion.clear();

  if (step === 1) {
    const note = document.createElement('span');
    note.className = 'ds-note';
    note.textContent = 'Pick a template to continue';
    footEl.append(note);
    return;
  }

  if (brandFormOpen) {
    footEl.append(
      actionButton('Back', 'ghost', () => {
        brandFormOpen = false;
        renderAll();
      }),
    );
    const grow = document.createElement('div');
    grow.className = 'grow';
    footEl.append(grow);
    footEl.append(
      actionButton(
        savingBrand ? 'Saving…' : 'Save brand',
        'primary',
        () => {
          void saveBrand();
        },
        savingBrand,
      ),
    );
    return;
  }

  if (brandDetail) {
    const grow = document.createElement('div');
    grow.className = 'grow';
    footEl.append(grow);
    footEl.append(
      actionButton('Select brand', 'primary', () => {
        brand = brandDetail;
        brandDetail = null;
        step = 3;
        renderAll();
      }),
    );
    return;
  }

  if (step > 1) {
    footEl.append(
      actionButton('Back', 'ghost', () => {
        step -= 1;
        renderAll();
      }),
    );
  }

  const grow = document.createElement('div');
  grow.className = 'grow';
  footEl.append(grow);

  if (step === 2) {
    footEl.append(
      actionButton('Skip brand', 'ghost', () => {
        brand = null;
        step = 3;
        renderAll();
      }),
    );
    return;
  }

  const url = template ? previewUrl(template) : null;
  if (url) {
    footEl.append(
      actionButton('Preview', 'secondary', () => {
        void host.openUrl(url);
      }),
    );
  }
  footEl.append(
    actionButton(
      busy ? 'Inserting…' : 'Insert into message',
      'primary',
      () => {
        void insertPrompt();
      },
      busy || !template,
    ),
  );
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

async function saveBrand(): Promise<void> {
  const name = brandDraft.name.trim();
  if (!name) {
    brandFormError = 'Give the brand a name first.';
    renderAll();
    return;
  }
  savingBrand = true;
  brandFormError = '';
  renderFoot();
  try {
    const created = await api<Brand>('POST', '/brands', {
      name,
      category: brandDraft.category,
      font: brandDraft.font,
      notes: brandDraft.notes,
      colors: brandDraft.colors.split(/[\s,]+/).filter(Boolean),
    });
    await load();
    brand = brands.find((entry) => entry.id === created.id) ?? created;
    brandFormOpen = false;
    savingBrand = false;
    brandDraft.name = '';
    brandDraft.category = '';
    brandDraft.colors = '';
    brandDraft.font = '';
    brandDraft.notes = '';
    step = 3;
    renderAll();
  } catch (cause) {
    savingBrand = false;
    brandFormError = reportError(cause);
    renderAll();
  }
}

async function insertPrompt(): Promise<void> {
  if (!template || busy) return;
  busy = true;
  renderFoot();
  try {
    const composed = await api<{ text: string; title: string }>('POST', '/compose', {
      templateId: template.id,
      brandId: brand?.id ?? null,
      brief,
    });
    await host.storage.set('selection', { templateId: template.id, brandId: brand?.id ?? null });
    await host.compose({ text: composed.text, mode: 'append' });
    busy = false;
    renderFoot();
    await host.toast({ kind: 'success', message: 'Design brief inserted into the message' });
    await host.close();
  } catch (cause) {
    busy = false;
    renderFoot();
    await host.toast({ kind: 'error', message: reportError(cause) });
  }
}

/* ------------------------------------------------------------------ */
/* Host wiring                                                         */
/* ------------------------------------------------------------------ */

host.onResolve(async ({ command, args }) => {
  if (command !== 'design') return null;
  const stored = (await host.storage.get('selection')) as
    | { templateId?: string; brandId?: string }
    | undefined;
  const composed = await api<{ text: string; title: string }>('POST', '/compose', {
    templateId: stored?.templateId ?? null,
    brandId: stored?.brandId ?? null,
    brief: args,
  });
  return {
    providerId: 'design-studio',
    id: `design-${Date.now()}`,
    title: composed.title,
    url: 'https://github.com/nexu-io/open-design',
    text: composed.text,
  };
});

async function boot(): Promise<void> {
  // Draw the shell first: a slow service or a host that never answers must
  // never leave the panel blank.
  renderAll();
  try {
    await load();
    try {
      const storedSize = await host.storage.get('docFontSize');
      if (typeof storedSize === 'number' && storedSize >= 10 && storedSize <= 24) {
        docFontSize = storedSize;
      }
    } catch {
      /* storage is optional: keep the default text size */
    }
  } catch (cause) {
    error = reportError(cause);
  } finally {
    renderAll();
  }
}

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (booted) return;
  booted = true;
  void boot();
});
