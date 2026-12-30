import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const appSource = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const copy = (value) => structuredClone(value);
const stamp = '2026-12-30T03:00:00.000Z';

function channel(id = 'a') {
  return {
    id,
    name: `Media ${id}`,
    url: `https://${id}.example`,
    title: `Report ${id}`,
    sourceUrl: `https://${id}.example/report`,
    reason: 'Relevant reporting',
    angle: 'A useful product introduction',
  };
}
function draft(id = 'd1', channelId = 'a', version = 1) {
  return {
    id,
    channelId,
    channel: channel(channelId),
    version,
    productVersion: 1,
    subject: `Subject ${id}`,
    body: `Body ${id}`,
    translation: '',
    review: null,
    engine: 'codex',
    at: stamp,
  };
}
function product(overrides = {}) {
  return {
    id: 'p1',
    name: 'Demo product',
    url: 'https://product.example',
    market: 'US',
    demo: true,
    version: 1,
    brief: {
      name: 'Demo product',
      facts: [{ text: 'A verified fact', quote: 'The original source quote' }],
      missing: [],
      query: 'productivity',
    },
    confirmed: [0],
    channels: [channel()],
    drafts: [],
    note: '',
    ...overrides,
  };
}
function state(overrides = {}) {
  return {
    token: 'csrf-test-token',
    engine: 'codex',
    engines: {
      codex: { installed: true, version: 'test' },
      antigravity: { installed: true, version: 'test' },
    },
    products: [],
    jobs: [],
    ...overrides,
  };
}
function job(kind, status, overrides = {}) {
  return {
    id: `${kind}-${status}`,
    kind,
    status,
    engine: 'codex',
    productId: 'p1',
    at: stamp,
    error: '',
    ...overrides,
  };
}

// The production script runs unchanged. This DOM mock supplies only the browser
// boundaries used by the app and records requests, downloads and event handlers.
async function openUI(initial = state(), handlePost) {
  let server = copy(initial);
  const requests = [],
    events = new Map(),
    intervals = [],
    timeouts = [],
    downloads = [],
    blobs = new Map();
  const container = { innerHTML: '' };
  const notice = { textContent: '', hidden: true, classList: { toggle() {} } };
  const market = { value: 'US', focus() {} };
  const dialogEvents = new Map();
  const dialog = {
    open: false,
    addEventListener(name, callback) {
      dialogEvents.set(name, callback);
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
      dialogEvents.get('close')?.();
    },
  };
  const document = {
    activeElement: null,
    querySelector(selector) {
      if (selector === '#app') return container;
      if (selector === '#notice') return notice;
      if (selector === '#add-dialog') return dialog;
      if (selector === '#product-market') return market;
      if (selector === 'dialog[open]') return dialog.open ? dialog : null;
      return null;
    },
    addEventListener(name, callback) {
      events.set(name, callback);
    },
    createElement(tag) {
      assert.equal(tag, 'a');
      return {
        href: '',
        download: '',
        click() {
          downloads.push({ href: this.href, filename: this.download });
        },
      };
    },
  };
  class BrowserURL extends URL {
    static createObjectURL(blob) {
      const id = `blob:ui-test-${blobs.size}`;
      blobs.set(id, blob);
      return id;
    }
    static revokeObjectURL() {}
  }
  const context = vm.createContext({
    document,
    URL: BrowserURL,
    Blob,
    navigator: {
      clipboard: {
        async writeText(value) {
          context.copied = value;
        },
      },
    },
    FormData: class {
      constructor(form) {
        this.values = form.values;
      }
      get(name) {
        return this.values[name];
      }
    },
    setTimeout(callback) {
      timeouts.push(callback);
      return timeouts.length;
    },
    clearTimeout() {},
    setInterval(callback) {
      intervals.push(callback);
      return intervals.length;
    },
    async fetch(url, options = {}) {
      if (url === '/api/state')
        return {
          ok: true,
          async json() {
            return copy(server);
          },
        };
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['Content-Type'], 'application/json');
      assert.equal(options.headers['X-Reachbot-Token'], initial.token);
      const request = { action: url.slice('/api/'.length), body: JSON.parse(options.body) };
      requests.push(request);
      assert.ok(handlePost, `Unexpected POST ${url}`);
      const result = await handlePost(request, server);
      if (result?.error)
        return {
          ok: false,
          async json() {
            return { error: result.error };
          },
        };
      if (result) server = copy(result);
      return {
        ok: true,
        async json() {
          return copy(server);
        },
      };
    },
    console,
  });
  await vm.runInContext(`(async () => {\n${appSource}\n})()`, context, { filename: 'public/app.js' });
  async function click(dataset = {}, extra = {}) {
    const target = {
      dataset,
      disabled: false,
      closest(selector) {
        if (selector === '[data-view]' && dataset.view) return this;
        if (selector === '[data-product-select]' && dataset.productSelect) return this;
        if (selector === '[data-action]' && dataset.action) return this;
        if (selector === 'a.brand' && extra.brand) return this;
        return null;
      },
      ...extra,
    };
    await events.get('click')({ target, preventDefault() {} });
  }
  async function submit(id, values = {}, dataset = {}, checked = []) {
    const form = {
      id,
      values,
      dataset,
      wasReset: false,
      reset() {
        this.wasReset = true;
      },
      querySelectorAll() {
        return checked.map((value) => ({ value: String(value) }));
      },
    };
    await events.get('submit')({ target: form, preventDefault() {} });
    return form;
  }
  return {
    get html() {
      return container.innerHTML;
    },
    get message() {
      return notice.textContent;
    },
    get copied() {
      return context.copied;
    },
    dialog,
    market,
    requests,
    downloads,
    blobs,
    click,
    submit,
    async poll(next) {
      if (next) server = copy(next);
      assert.equal(intervals.length, 1);
      await intervals[0]();
    },
    setFocused(focused) {
      document.activeElement = focused
        ? {
            matches() {
              return true;
            },
          }
        : null;
    },
    flushTimeouts() {
      for (const callback of timeouts.splice(0)) callback();
    },
    async blur() {
      events.get('focusout')?.();
      this.flushTimeouts();
    },
  };
}

test('empty workbench loads without starting a model and all navigation views render', async () => {
  const ui = await openUI();
  assert.match(ui.html, /添加第一个产品/);
  assert.match(ui.html, /不发送邮件/);
  assert.equal(ui.requests.length, 0);
  for (const [view, text] of [
    ['tasks', '还没有任务'],
    ['schedules', '后续阶段'],
    ['settings', '尚未测试'],
  ]) {
    await ui.click({ view });
    assert.ok(ui.html.includes(text), `${view} renders its empty state`);
  }
  assert.equal(ui.requests.length, 0);
});

test('engine selection and connection tests use authenticated API requests and display progress', async () => {
  const ui = await openUI(state(), ({ action, body }, current) => {
    if (action === 'engine') return { ...current, engine: body.engine };
    assert.equal(action, 'run');
    assert.deepEqual(body, { kind: 'test', engine: 'antigravity' });
    return {
      ...current,
      jobs: [job('test', 'running', { engine: 'antigravity', productId: undefined })],
    };
  });
  await ui.click({ view: 'settings' });
  await ui.click({ action: 'engine', engine: 'antigravity' });
  assert.match(ui.html, /当前 Antigravity/);
  await ui.click({ action: 'test', engine: 'antigravity' });
  assert.match(ui.html, /正在测试连接/);
  await ui.poll(
    state({
      engine: 'antigravity',
      jobs: [job('test', 'done', { engine: 'antigravity', productId: undefined })],
    }),
  );
  assert.match(ui.html, /连接测试通过/);
  assert.deepEqual(ui.requests[0], { action: 'engine', body: { engine: 'antigravity' } });
});

test('missing engine stays unavailable even when an old successful test exists', async () => {
  const ui = await openUI(
    state({
      engines: { codex: { installed: true }, antigravity: { installed: false } },
      jobs: [job('test', 'done', { engine: 'antigravity' })],
    }),
  );
  await ui.click({ view: 'settings' });
  assert.match(ui.html, /class="tag gray">未检测到/);
  assert.match(ui.html, /data-action="engine" data-engine="antigravity" disabled/);
  assert.match(ui.html, /data-action="test" data-engine="antigravity" disabled/);
});

test('real product form submits website and market, then progresses to source confirmation', async () => {
  const p = product({
    demo: false,
    url: 'https://www.example.com',
    market: 'JP',
    brief: null,
    confirmed: null,
    channels: null,
  });
  const ui = await openUI(state(), ({ action, body }) => {
    assert.equal(action, 'create');
    assert.deepEqual(body, { url: p.url, market: 'JP', demo: false });
    return state({ products: [p], jobs: [job('brief', 'running')] });
  });
  await ui.click({ action: 'add' });
  assert.equal(ui.dialog.open, true);
  const form = await ui.submit('add-form', { url: p.url, market: 'JP' });
  assert.equal(ui.dialog.open, false);
  assert.equal(form.wasReset, true);
  assert.match(ui.html, /正在读取官网/);
  await ui.poll(
    state({ products: [product({ ...p, brief: product().brief })], jobs: [job('brief', 'done')] }),
  );
  assert.match(ui.html, /核对产品事实/);
  assert.match(ui.html, /The original source quote/);
  assert.match(ui.html, /等待确认/);
});

test('virtual example uses selected market and never exposes its .example links as anchors', async () => {
  const ui = await openUI(state(), ({ action, body }) => {
    assert.equal(action, 'create');
    assert.deepEqual(body, { url: '', market: 'DE', demo: true });
    return state({ products: [product({ market: 'DE' })] });
  });
  await ui.click({ action: 'add-demo' });
  ui.market.value = 'DE';
  await ui.click({ action: 'demo' });
  assert.match(ui.html, /德国/);
  assert.match(ui.html, /虚构示例/);
  assert.ok(!ui.html.includes('href="https://a.example'));
  assert.ok(!ui.html.includes('href="https://product.example'));
});

test('fact confirmation sends selected indices and discovery failure provides retry', async () => {
  const p = product({ confirmed: null, channels: null });
  const ui = await openUI(state({ products: [p] }), ({ action, body }, current) => {
    assert.equal(action, 'confirm');
    assert.deepEqual(body, { productId: 'p1', version: 1, indices: [0] });
    return { ...current, products: [{ ...p, confirmed: [0] }], jobs: [job('discover', 'running')] };
  });
  await ui.submit('facts-form', {}, { product: 'p1', version: '1' }, []);
  assert.equal(ui.requests.length, 0);
  assert.match(ui.message, /至少选择一条/);
  await ui.submit('facts-form', {}, { product: 'p1', version: '1' }, [0]);
  assert.match(ui.html, /正在整理媒体候选/);
  await ui.poll(state({ products: [{ ...p, confirmed: [0] }], jobs: [job('discover', 'cancelled')] }));
  assert.match(ui.html, /重试媒体发现/);
  assert.ok(!ui.html.includes('正在整理媒体候选'));
});

test('a requested second media draft becomes visible and both media histories remain selectable', async () => {
  const first = draft('a1', 'a'),
    p = product({ channels: [channel('a'), channel('b')], drafts: [first] });
  const ui = await openUI(state({ products: [p] }), ({ action, body }, current) => {
    assert.equal(action, 'run');
    assert.deepEqual(body, { kind: 'draft', productId: 'p1', channelId: 'b' });
    return { ...current, jobs: [job('draft', 'running')] };
  });
  await ui.click({ action: 'draft', channel: 'b' });
  assert.match(ui.html, /所选资料与稿件正发送给 Codex/);
  const second = draft('b1', 'b');
  await ui.poll(state({ products: [{ ...p, drafts: [second, first] }], jobs: [job('draft', 'done')] }));
  assert.match(ui.html, /class="mail-subject">Subject b1/);
  assert.match(ui.html, /切换媒体稿件/);
  await ui.click({ action: 'history', id: 'a1' });
  assert.match(ui.html, /class="mail-subject">Subject a1/);
  await ui.click({ action: 'history', id: 'b1' });
  assert.match(ui.html, /class="mail-subject">Subject b1/);
});

test('editing guards against navigation and actions, saves a new version, and leaves translation manual', async () => {
  const original = draft(),
    p = product({ drafts: [original] });
  const edited = {
    ...draft('d2', 'a', 2),
    subject: 'Edited title',
    body: 'Edited body',
    engine: 'manual',
  };
  const ui = await openUI(state({ products: [p] }), ({ action, body }) => {
    assert.equal(action, 'edit');
    assert.deepEqual(body, {
      productId: 'p1',
      draftId: 'd1',
      subject: 'Edited title',
      body: 'Edited body',
    });
    return state({ products: [{ ...p, drafts: [edited, original] }] });
  });
  await ui.click({ action: 'edit' });
  assert.match(ui.html, /maxlength="300"/);
  assert.match(ui.html, /maxlength="6500"/);
  for (const dataset of [
    { action: 'add' },
    { action: 'brief' },
    { view: 'settings' },
    { action: 'history', id: 'd1' },
  ]) {
    await ui.click(dataset);
    assert.match(ui.html, /id="edit-form"/);
  }
  assert.equal(ui.requests.length, 0);
  assert.equal(ui.dialog.open, false);
  await ui.submit('edit-form', { subject: 'Edited title', body: 'Edited body' });
  assert.match(ui.html, /手动编辑/);
  assert.match(ui.html, /class="mail-subject">Edited title/);
  assert.equal(ui.requests.length, 1);
  assert.equal(ui.requests[0].action, 'edit');
  await ui.click({ action: 'history', id: 'd1' });
  assert.match(ui.html, /历史版本 · 只读/);
  assert.match(ui.html, /data-action="edit" disabled/);
  await ui.click({ action: 'edit' });
  await ui.click({ action: 'review' });
  await ui.click({ action: 'translate' });
  assert.equal(ui.requests.length, 1);
});

test('drafts from old product facts stay read-only even when they are the newest draft', async () => {
  const ui = await openUI(state({ products: [product({ version: 2, drafts: [draft()] })] }));
  assert.match(ui.html, /产品资料已更新 · 过期稿件/);
  assert.match(ui.html, /data-action="review" disabled/);
  assert.match(ui.html, /data-action="translate" disabled/);
  await ui.click({ action: 'review' });
  assert.equal(ui.requests.length, 0);
});

test('export records actual Blob content using the retained media source and clipboard copies the visible draft', async () => {
  const d = { ...draft(), translation: '中文稿件对照' };
  d.channel = { ...channel(), name: 'Original media', sourceUrl: 'https://original.example/source' };
  const ui = await openUI(state({ products: [product({ channels: [], drafts: [d] })] }));
  await ui.click({ action: 'export' });
  assert.equal(ui.downloads.length, 1);
  assert.equal(ui.downloads[0].filename, 'reachbot-draft-v1.md');
  const blob = ui.blobs.get(ui.downloads[0].href);
  assert.equal(blob.type, 'text/markdown;charset=utf-8');
  const content = await blob.text();
  for (const text of [
    'Subject d1',
    'Body d1',
    '中文稿件对照',
    'Original media',
    'https://original.example/source',
    '仅为草稿，未投递',
  ])
    assert.ok(content.includes(text), text);
  await ui.click({ action: 'copy' });
  assert.equal(ui.copied, 'Subject d1\n\nBody d1');
});

test('untrusted product, article, draft and diagnostic text are escaped and unsafe links are inert', async () => {
  const payload = '<img src=x onerror="alert(1)">';
  const c = {
    ...channel(),
    name: payload,
    reason: payload,
    sourceUrl: 'javascript:alert(1)',
    url: 'javascript:alert(1)',
  };
  const d = { ...draft(), subject: payload, body: payload, channel: c };
  const p = product({ name: payload, channels: [c], drafts: [d] });
  const ui = await openUI(state({ products: [p], jobs: [job('draft', 'failed', { error: payload })] }));
  assert.ok(!ui.html.includes('<img src=x'));
  assert.ok(!ui.html.includes('href="javascript:'));
  assert.match(ui.html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
});

test('latest successful work hides old failure from product, while task history retains it', async () => {
  const ui = await openUI(
    state({
      products: [product()],
      jobs: [job('discover', 'done'), job('discover', 'failed', { error: 'Earlier failed attempt' })],
    }),
  );
  assert.ok(!ui.html.includes('Earlier failed attempt'));
  await ui.click({ view: 'tasks' });
  assert.match(ui.html, /Earlier failed attempt/);
});

test('cancel sends the original task id and a server rejection remains actionable', async () => {
  let reject = false;
  const initial = state({ products: [product()], jobs: [job('draft', 'running')] });
  const ui = await openUI(initial, ({ action, body }, current) => {
    if (reject) return { error: '请检查登录状态后重试。' };
    assert.equal(action, 'cancel');
    assert.deepEqual(body, { id: 'draft-running' });
    return { ...current, jobs: [job('draft', 'cancelled')] };
  });
  await ui.click({ action: 'cancel', id: 'draft-running' });
  assert.match(ui.html, /已取消/);
  reject = true;
  await ui.click({ action: 'brief' });
  assert.equal(ui.message, '请检查登录状态后重试。');
  assert.match(ui.html, /已取消/);
});

test('polling preserves an active editor and renders updated data after editing ends', async () => {
  const p = product({ drafts: [draft()] });
  const ui = await openUI(state({ products: [p] }));
  await ui.click({ action: 'edit' });
  const before = ui.html;
  await ui.poll(state({ products: [{ ...p, note: 'Updated background status' }] }));
  assert.equal(ui.html, before);
  await ui.click({ action: 'discard' });
  assert.match(ui.html, /Updated background status/);
});
