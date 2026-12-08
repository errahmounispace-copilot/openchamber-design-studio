import { connectHost } from '@openchamber/sdk';
import { applyHostReady, mountButton, mountSearchField, mountTextField } from '@openchamber/sdk/ui';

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
};

type Brand = {
  id: string;
  name: string;
  category: string;
  description: string;
  colors: string[];
  hasTokens: boolean;
};

type Info = {
  libraryPath: string | null;
  configured: boolean;
  templates: number;
  brands: number;
  previewBase: string;
  previewKey: string;
  configFile: string;
};

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

const host = connectHost();

const bodyEl = document.getElementById('ds-body') as HTMLElement;
const stepsEl = document.getElementById('ds-steps') as HTMLElement;
const footEl = document.getElementById('ds-foot') as HTMLElement;
const titleEl = document.getElementById('ds-title') as HTMLElement;
const subEl = document.getElementById('ds-sub') as HTMLElement;
const closeBtn = document.getElementById('ds-close') as HTMLButtonElement;
const settingsBtn = document.getElementById('ds-settings') as HTMLButtonElement;

let booted = false;
let info: Info | null = null;
let templates: Template[] = [];
let brands: Brand[] = [];
let step = 1;
let template: Template | null = null;
let brand: Brand | null = null;
let brief = '';
let settingsOpen = false;
let settingsError = '';
let libraryDraft = '';
let error = '';
let busy = false;
const queries = { templates: '', brands: '' };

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

function previewUrl(forTemplate: Template): string | null {
  if (!info || !forTemplate.exampleRel) return null;
  const rel = forTemplate.exampleRel.split('/').map(encodeURIComponent).join('/');
  return `${info.previewBase}/t/${encodeURIComponent(forTemplate.id)}/${rel}?k=${encodeURIComponent(info.previewKey)}`;
}

function reportError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/* ------------------------------------------------------------------ */
/* Data                                                                */
/* ------------------------------------------------------------------ */

async function load(): Promise<void> {
  error = '';
  try {
    info = await api<Info>('GET', '/info');
    libraryDraft = info.libraryPath ?? '';
    const [templateList, brandList] = await Promise.all([
      api<{ items: Template[] }>('GET', '/entries?kind=template'),
      api<{ items: Brand[] }>('GET', '/entries?kind=brand'),
    ]);
    templates = templateList.items ?? [];
    brands = brandList.items ?? [];
    if (!info.configured) settingsOpen = true;
  } catch (cause) {
    error = reportError(cause);
  }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function renderAll(): void {
  titleEl.textContent = settingsOpen ? 'Design Studio settings' : 'New design';
  subEl.textContent = info
    ? `${templates.length} templates · ${brands.length} brands`
    : 'Compose a brief for the agent';
  renderSteps();
  renderBody();
  renderFoot();
}

function renderSteps(): void {
  stepsEl.replaceChildren();
  if (settingsOpen) {
    stepsEl.style.display = 'none';
    return;
  }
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
    num.textContent = step > n ? '✓' : String(n);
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
  bodyEl.classList.remove('center');

  if (error) {
    const banner = document.createElement('div');
    banner.className = 'ds-banner error';
    banner.setAttribute('role', 'alert');
    banner.textContent = error;
    bodyEl.append(banner);
    const retry = document.createElement('div');
    bodyEl.append(retry);
    bodyRegion.add(
      mountButton(retry, {
        label: 'Retry',
        variant: 'secondary',
        onClick: () => {
          void load().then(renderAll);
        },
      }),
    );
    return;
  }

  if (settingsOpen || !info) {
    renderSettings();
    return;
  }

  if (step === 1) renderTemplateStep();
  else if (step === 2) renderBrandStep();
  else renderBriefStep();
}

function renderSettings(): void {
  if (!info) {
    bodyEl.classList.add('center');
    bodyEl.textContent = 'Loading the design library…';
    return;
  }

  if (!info.configured) {
    const banner = document.createElement('div');
    banner.className = 'ds-banner';
    banner.textContent =
      'Point Design Studio at your Open Design checkout (the folder with design-templates/ and design-systems/).';
    bodyEl.append(banner);
  }

  if (settingsError) {
    const banner = document.createElement('div');
    banner.className = 'ds-banner error';
    banner.setAttribute('role', 'alert');
    banner.textContent = settingsError;
    bodyEl.append(banner);
  }

  const field = document.createElement('div');
  field.className = 'ds-field';
  const label = document.createElement('span');
  label.className = 'ds-label';
  label.textContent = 'Library folder';
  const control = document.createElement('div');
  field.append(label, control);
  bodyEl.append(field);
  bodyRegion.add(
    mountTextField(control, {
      value: libraryDraft,
      placeholder: '/home/you/open-design',
      mono: true,
      onChange: (value: string) => {
        libraryDraft = value;
      },
    }),
  );

  const hint = document.createElement('div');
  hint.className = 'ds-hint';
  hint.textContent = `Bundled presets ship with the extension. Point this at an Open Design checkout for the full library. Config: ${info.configFile}.`;
  bodyEl.append(hint);

  if (info.libraryPath) {
    const stats = document.createElement('div');
    stats.className = 'ds-hint';
    stats.textContent = `${info.templates} templates and ${info.brands} brands indexed from ${info.libraryPath}.`;
    bodyEl.append(stats);
  }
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
        fillTemplateGrid(grid);
      },
    }),
  );

  const grid = document.createElement('div');
  grid.className = 'ds-grid';
  bodyEl.append(grid);

  if (!templates.length) {
    bodyEl.append(
      emptyNode('No templates found', 'Check the library folder in settings, then refresh.'),
    );
    const action = document.createElement('div');
    bodyEl.append(action);
    bodyRegion.add(
      mountButton(action, {
        label: 'Open settings',
        variant: 'secondary',
        onClick: () => {
          settingsOpen = true;
          renderAll();
        },
      }),
    );
    return;
  }
  fillTemplateGrid(grid);
}

function fillTemplateGrid(grid: HTMLElement): void {
  grid.replaceChildren();
  const q = queries.templates.trim().toLowerCase();
  const items = templates.filter((entry) => {
    if (!q) return true;
    return [entry.name, entry.description, entry.mode, entry.scenario, ...entry.tags]
      .join(' ')
      .toLowerCase()
      .includes(q);
  });

  if (!items.length) {
    grid.append(emptyNode('No match', 'Try another word.'));
    return;
  }

  for (const entry of items) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `ds-card${template?.id === entry.id ? ' on' : ''}`;
    card.innerHTML = `
      <div class="cname">${esc(entry.name)}</div>
      <div class="cdesc">${esc(entry.description)}</div>
      <div class="crow">
        <span class="ds-tag mode">${esc(entry.mode || 'template')}</span>
        ${entry.scenario ? `<span class="ds-tag">${esc(entry.scenario)}</span>` : ''}
      </div>`;
    card.onclick = () => {
      template = entry;
      step = 2;
      renderAll();
    };
    grid.append(card);
  }
}

/* --- step 2: brand --------------------------------------------------- */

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
        fillBrandGrid(grid);
      },
    }),
  );

  const grid = document.createElement('div');
  grid.className = 'ds-grid';
  bodyEl.append(grid);
  fillBrandGrid(grid);
}

function fillBrandGrid(grid: HTMLElement): void {
  grid.replaceChildren();

  const none = document.createElement('button');
  none.type = 'button';
  none.className = `ds-card${brand === null ? ' on' : ''}`;
  none.innerHTML = `
    <div class="cname">No brand</div>
    <div class="cdesc">Let the template's own visual language lead.</div>
    <div class="crow"><span class="ds-tag">neutral</span></div>`;
  none.onclick = () => {
    brand = null;
    step = 3;
    renderAll();
  };
  grid.append(none);

  const q = queries.brands.trim().toLowerCase();
  const items = brands.filter((entry) => {
    if (!q) return true;
    return [entry.name, entry.category, entry.description].join(' ').toLowerCase().includes(q);
  });

  for (const entry of items) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `ds-card${brand?.id === entry.id ? ' on' : ''}`;
    const swatches = entry.colors
      .slice(0, 6)
      .map((color) => `<span class="ds-sw" style="background:${esc(color)}"></span>`)
      .join('');
    card.innerHTML = `
      <div class="cname">${esc(entry.name)}</div>
      <div class="cdesc">${esc(entry.description || entry.category || 'Design system')}</div>
      <div class="crow">
        ${entry.category ? `<span class="ds-tag">${esc(entry.category)}</span>` : ''}
        <span class="ds-swatches">${swatches}</span>
      </div>`;
    card.onclick = () => {
      brand = entry;
      step = 3;
      renderAll();
    };
    grid.append(card);
  }

  if (!items.length && q) {
    grid.append(emptyNode('No match', 'Try another word, or use No brand.'));
  }
}

/* --- step 3: brief --------------------------------------------------- */

function renderBriefStep(): void {
  if (!template) {
    bodyEl.append(emptyNode('Pick a template first', 'Step 1 is the design shape the agent follows.'));
    const pick = document.createElement('div');
    bodyEl.append(pick);
    bodyRegion.add(
      mountButton(pick, {
        label: 'Choose a template',
        variant: 'secondary',
        onClick: () => {
          step = 1;
          renderAll();
        },
      }),
    );
    return;
  }

  const summary = document.createElement('div');
  summary.className = 'ds-summary';
  summary.innerHTML = `
    <div class="ds-summary-row"><span class="k">Template</span><span class="v">${esc(template.name)}</span><button type="button" class="change" data-go="1">Change</button></div>
    <div class="ds-summary-row"><span class="k">Brand</span><span class="v">${brand ? esc(brand.name) : 'No brand'}</span><button type="button" class="change" data-go="2">Change</button></div>`;
  summary.querySelectorAll<HTMLButtonElement>('.change').forEach((el) => {
    el.onclick = () => {
      step = Number(el.dataset.go);
      renderAll();
    };
  });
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
    "The agent receives your brief plus the template's SKILL.md and the brand's DESIGN.md. Leave the brief empty to just attach the template.";
  bodyEl.append(hint);
}

/* ------------------------------------------------------------------ */
/* Footer                                                              */
/* ------------------------------------------------------------------ */

function renderFoot(): void {
  footRegion.clear();

  if (settingsOpen) {
    footRegion.add(
      mountButton(footEl, {
        label: 'Save',
        variant: 'primary',
        onClick: () => {
          void saveSettings();
        },
      }),
    );
    if (info?.configured) {
      footRegion.add(
        mountButton(footEl, {
          label: 'Refresh library',
          variant: 'secondary',
          onClick: () => {
            void refreshLibrary();
          },
        }),
      );
      footRegion.add(
        mountButton(footEl, {
          label: 'Close settings',
          variant: 'ghost',
          onClick: () => {
            settingsOpen = false;
            renderAll();
          },
        }),
      );
    }
    return;
  }

  if (step === 1) {
    const note = document.createElement('span');
    note.className = 'ds-note';
    note.textContent = 'Pick a template to continue';
    footEl.append(note);
    return;
  }

  if (step > 1) {
    footRegion.add(
      mountButton(footEl, {
        label: 'Back',
        variant: 'ghost',
        onClick: () => {
          step -= 1;
          renderAll();
        },
      }),
    );
  }

  const grow = document.createElement('div');
  grow.className = 'grow';
  footEl.append(grow);

  if (step === 2) {
    footRegion.add(
      mountButton(footEl, {
        label: 'Skip brand',
        variant: 'ghost',
        onClick: () => {
          brand = null;
          step = 3;
          renderAll();
        },
      }),
    );
    return;
  }

  const url = template ? previewUrl(template) : null;
  if (url) {
    footRegion.add(
      mountButton(footEl, {
        label: 'Preview',
        variant: 'secondary',
        onClick: () => {
          void host.openUrl(url);
        },
      }),
    );
  }
  footRegion.add(
    mountButton(footEl, {
      label: 'Attach to message',
      variant: 'primary',
      loading: busy,
      disabled: busy || !template,
      onClick: () => {
        void attach();
      },
    }),
  );
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

async function saveSettings(): Promise<void> {
  settingsError = '';
  try {
    await api('POST', '/config', { libraryPath: libraryDraft.trim() });
    settingsOpen = false;
    await load();
    renderAll();
  } catch (cause) {
    settingsError = reportError(cause);
    renderAll();
  }
}

async function refreshLibrary(): Promise<void> {
  settingsError = '';
  try {
    await api('POST', '/refresh');
    await load();
    renderAll();
  } catch (cause) {
    settingsError = reportError(cause);
    renderAll();
  }
}

async function attach(): Promise<void> {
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
    await host.attach({
      providerId: 'design-studio',
      id: `design-${Date.now()}`,
      title: composed.title,
      url: previewUrl(template) ?? 'https://github.com/nexu-io/open-design',
      text: composed.text,
    });
    busy = false;
    renderFoot();
    await host.toast({ kind: 'success', message: 'Design attached to the message' });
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

closeBtn.onclick = () => {
  void host.close();
};

settingsBtn.onclick = () => {
  settingsOpen = !settingsOpen;
  settingsError = '';
  renderAll();
};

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

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  closeBtn.hidden = context.surface === 'panel';
  if (booted) return;
  booted = true;
  void (async () => {
    await load();
    renderAll();
  })();
});
