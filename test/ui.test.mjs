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
async function openUI(initial = state(), handlePost, options = {}) {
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
  const menu = { hidden: true },
    trigger = {
      attributes: {},
      setAttribute(k, v) {
        this.attributes[k] = v;
      },
    };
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
      if (selector === '#project-menu') return menu;
      if (selector === '#project-trigger') return trigger;
      if (selector === '#notice') return notice;
      if (selector === '#add-dialog') return dialog;
      if (selector === '#product-market') return market;
      if (selector === 'dialog[open]') return dialog.open ? dialog : null;
      return null;
    },
    addEventListener(name, callback) {
      const previous = events.get(name);
      events.set(name, async (event) => {
        await previous?.(event);
        await callback(event);
      });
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
  const { onStateRead } = options;
  const context = vm.createContext({
    document,
    URL: BrowserURL,
    AbortSignal: options.abortSignal ?? AbortSignal,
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
      assert.match(
        url,
        /^\/api\/(state|engine|create|confirm|run|edit|cancel|schedule|mail)$/,
        'only standalone API routes',
      );
      if (url === '/api/state' && onStateRead) {
        const snapshot = copy(server);
        await onStateRead(snapshot, options.signal);
        return {
          ok: true,
          async json() {
            return snapshot;
          },
        };
      }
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
        if (selector === '[data-inbox-filter]' && dataset.inboxFilter) return this;
        if (selector === '[data-message-select]' && dataset.messageSelect) return this;
        if (selector === '.project-switcher-wrap' && dataset.action === 'project-menu') return this;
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
  if (initial.products.length && !options.inbox) await click({ view: 'schedules' });
  return {
    async dirty(formId = 'mail-settings-form') {
      await events.get('input')({ target: { closest: () => ({ id: formId }) } });
    },
    async key(key) {
      await events.get('keydown')?.({ key });
    },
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
    menu,
    trigger,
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
  assert.match(ui.html, /默认使用本地模拟/);
  assert.equal(ui.requests.length, 0);
  for (const [view, text] of [
    ['tasks', '添加第一个产品'],
    ['schedules', '每日计划'],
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
  assert.match(ui.html, /Antigravity ⌄/);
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
  assert.match(ui.html, /发现媒体/);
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
    '稿件记录，请以工作台投递状态为准',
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
  await ui.click({ inboxFilter: 'runs' });
  await ui.click({ messageSelect: 'job:discover-failed' });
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

const simulatedMail = (overrides) => ({
  mode: 'simulation',
  connected: true,
  account: 'local@example.test',
  enabled: false,
  dailyLimit: 5,
  used: 0,
  polling: false,
  items: [],
  blocked: [],
  ...overrides,
});
test('schedule saves local time and timezone, toggles and explicitly retries missed runs', async () => {
  const saved = {
    id: 's1',
    productId: 'p1',
    kind: 'promote',
    time: '10:20',
    zone: 'UTC',
    enabled: true,
    nextAt: stamp,
    version: 1,
  };
  const initial = state({
    products: [product()],
    schedules: [saved],
    runs: [
      {
        id: 'r1',
        scheduleId: 's1',
        productId: 'p1',
        scheduleVersion: 1,
        kind: 'promote',
        at: stamp,
        status: 'missed',
        retried: false,
      },
    ],
  });
  const ui = await openUI(initial, ({ action, body }, current) => {
    assert.equal(action, 'schedule');
    return current;
  });
  await ui.click({ view: 'schedules' });
  assert.match(ui.html, /推广准备/);
  assert.match(ui.html, /补跑一次/);
  await ui.submit('schedule-form', { productId: 'p1', kind: 'promote', time: '10:20', enabled: 'on' });
  assert.equal(ui.requests[0].body.kind, 'promote');
  assert.equal(ui.requests[0].body.enabled, true);
  assert.ok(ui.requests[0].body.zone);
  await ui.click({ action: 'schedule-toggle', id: 's1' });
  assert.equal(ui.requests[1].body.enabled, false);
  await ui.click({ action: 'schedule-retry', id: 'r1' });
  assert.deepEqual(ui.requests[2].body, { op: 'retry', id: 'r1' });
});
test('mail settings require explicit enabling and expose simulation status, quotas and stop', async () => {
  const ui = await openUI(state({ mail: simulatedMail() }), (_r, current) => current);
  await ui.click({ view: 'settings' });
  assert.match(ui.html, /本地模拟/);
  assert.match(ui.html, /投递已停止/);
  await ui.submit('mail-enable-form', {});
  assert.equal(ui.requests.length, 0);
  await ui.submit(
    'mail-enable-form',
    { confirmed: 'on' },
    { account: 'local@example.test', mode: 'simulation' },
  );
  assert.deepEqual(ui.requests[0].body, {
    op: 'enable',
    confirmed: true,
    account: 'local@example.test',
    mode: 'simulation',
  });
  await ui.submit('mail-settings-form', { dailyLimit: '12', polling: 'on' });
  assert.deepEqual(ui.requests[1].body, { op: 'settings', dailyLimit: 12, polling: true });
  await ui.click({ action: 'mail-stop' });
  assert.deepEqual(ui.requests[2].body, { op: 'stop' });
  await ui.submit('mail-block-form', { address: 'declined@example.com' });
  assert.deepEqual(ui.requests[3].body, { op: 'block', address: 'declined@example.com' });
});
test('draft approval binds recipient, reviewed version, account, mode and explicit approval', async () => {
  const d = { ...draft(), review: { summary: 'Checked', issues: [] } },
    m = simulatedMail({ enabled: true });
  const ui = await openUI(
    state({ products: [product({ drafts: [d] })], mail: m }),
    (_r, current) => current,
  );
  assert.match(ui.html, /逐封批准投递/);
  const attrs = { product: 'p1', draft: 'd1', account: m.account, mode: m.mode };
  await ui.submit('mail-approve-form', { to: 'editor@example.com', sendAt: '' }, attrs);
  assert.equal(ui.requests.length, 0);
  await ui.submit('mail-approve-form', { to: 'editor@example.com', sendAt: '', confirmed: 'on' }, attrs);
  assert.deepEqual(ui.requests[0].body, {
    op: 'approve',
    productId: 'p1',
    draftId: 'd1',
    to: 'editor@example.com',
    sendAt: '',
    confirmed: true,
    account: m.account,
    mode: 'simulation',
  });
});
test('inbox reports actual records and supports reconciliation, reply simulation and approved followup', async () => {
  const item = {
    id: 'm1',
    subject: 'Approved subject',
    body: 'Approved body',
    to: 'editor@example.com',
    media: 'Media',
    productId: 'p1',
    status: 'sent',
    account: 'local@example.test',
    mode: 'simulation',
    reply: 'none',
    at: stamp,
    canFollow: true,
    events: [],
  };
  const initial = state({
    products: [product()],
    mail: simulatedMail({ enabled: true, items: [item] }),
    report: { day: '2026-12-30', prepared: 2, sent: 1, replies: 0, missed: 1, failed: 0 },
  });
  const ui = await openUI(initial, (_r, current) => current);
  await ui.click({ view: 'tasks' });
  await ui.click({ inboxFilter: 'submitted' });
  assert.match(ui.html, /今日日报/);
  assert.match(ui.html, /Approved subject/);
  assert.match(ui.html, /人工接管/);
  await ui.click({ action: 'mail-reconcile', id: 'm1' });
  assert.deepEqual(ui.requests[0].body, { op: 'reconcile', id: 'm1' });
  await ui.submit('simulate-m1', { kind: 'reply' }, { mailForm: 'simulate', id: 'm1' });
  assert.deepEqual(ui.requests[1].body, { op: 'simulate', id: 'm1', kind: 'reply' });
  await ui.submit(
    'follow-m1',
    { body: 'A followup', sendAt: '', confirmed: 'on' },
    { mailForm: 'follow', id: 'm1', account: 'local@example.test', mode: 'simulation' },
  );
  assert.equal(ui.requests[2].body.op, 'follow');
  assert.equal(ui.requests[2].body.confirmed, true);
  await ui.click({ action: 'mail-optout', id: 'm1' });
  assert.deepEqual(ui.requests[3].body, { op: 'optout', id: 'm1' });
});

test('Gmail authorization is a manual link and demo drafts cannot be approved in real mode', async () => {
  const mail = simulatedMail({ mode: 'gmail', connected: false, account: '', enabled: false });
  const ui = await openUI(state({ mail }), ({ action, body }, current) => {
    assert.equal(action, 'mail');
    assert.equal(body.op, 'connect');
    return {
      ...current,
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?test=1',
      mail: { ...mail, authorizing: true },
    };
  });
  await ui.click({ view: 'settings' });
  assert.match(ui.html, /唯一发信端/);
  await ui.click({ action: 'mail-connect' });
  assert.match(ui.html, /点击前往 Google 授权/);
  assert.match(ui.html, /等待用户授权/);
  assert.equal(ui.downloads.length, 0);
  const d = { ...draft(), review: { summary: 'Checked', issues: [] } };
  const gmail = simulatedMail({
    mode: 'gmail',
    connected: true,
    enabled: true,
    account: 'sender@example.com',
  });
  await ui.poll(state({ products: [product({ drafts: [d] })], mail: gmail }));
  await ui.click({ view: 'schedules' });
  assert.match(ui.html, /虚构示例仅支持模拟投递/);
  await ui.submit(
    'mail-approve-form',
    { to: 'editor@example.com', sendAt: '', confirmed: 'on' },
    { product: 'p1', draft: 'd1', account: gmail.account, mode: 'gmail' },
  );
  assert.equal(ui.requests.length, 1);
  assert.match(ui.message, /已复核的当前稿件/);
});
test('ineligible thread cannot submit a followup even when a stale form is dispatched', async () => {
  const ui = await openUI(
    state({
      mail: simulatedMail({
        items: [
          { id: 'm1', canFollow: false, status: 'sent', reply: 'reply', subject: 'Subject', events: [] },
        ],
      }),
    }),
  );
  await ui.submit(
    'follow-m1',
    { body: 'Follow', confirmed: 'on', sendAt: '' },
    { mailForm: 'follow', id: 'm1', account: 'local@example.test', mode: 'simulation' },
  );
  assert.equal(ui.requests.length, 0);
  assert.match(ui.message, /不满足跟进条件/);
});

test('a stalled initial state request times out and the next poll opens the workbench', async () => {
  let reads = 0;
  const timeouts = [];
  const ui = await openUI(state(), undefined, {
    abortSignal: {
      timeout(ms) {
        timeouts.push(ms);
        return AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
      },
    },
    onStateRead: async (_, signal) => {
      if (++reads === 1) signal.throwIfAborted();
    },
  });
  assert.deepEqual(timeouts, [8000]);
  assert.match(ui.html, /正在自动重试/);
  await ui.poll();
  assert.match(ui.html, /收件与待办/);
  assert.equal(ui.requests.length, 0);
});

test('a late pre-stop state poll cannot re-enable the displayed mailbox', async () => {
  const held = Promise.withResolvers();
  let reads = 0;
  const ui = await openUI(
    state({ mail: simulatedMail({ enabled: true }) }),
    ({ body }, current) => {
      assert.equal(body.op, 'stop');
      return { ...current, mail: { ...current.mail, enabled: false } };
    },
    {
      onStateRead: async () => {
        if (++reads === 2) await held.promise;
      },
    },
  );
  await ui.click({ view: 'settings' });
  const pending = ui.poll();
  await ui.click({ action: 'mail-stop' });
  held.resolve();
  await pending;
  assert.match(ui.html, /投递已停止/);
  assert.doesNotMatch(ui.html, /投递已开启/);
});

test('urgent stop bypasses a pending sync request', async () => {
  let finish;
  const waiting = new Promise((resolve) => {
    finish = resolve;
  });
  const ui = await openUI(
    state({ mail: simulatedMail({ enabled: true }) }),
    async ({ body }, current) => {
      if (body.op === 'sync') {
        await waiting;
        return current;
      }
      assert.equal(body.op, 'stop');
      return { ...current, mail: { ...current.mail, enabled: false } };
    },
  );
  const syncing = ui.click({ action: 'mail-sync' });
  await Promise.resolve();
  await Promise.resolve();
  await ui.click({ action: 'mail-stop' });
  assert.equal(ui.requests.length, 2);
  assert.equal(ui.requests[1].body.op, 'stop');
  assert.match(ui.message, /紧急停止/);
  finish();
  await syncing;
});
test('only current enabled schedule versions offer retry and only sent mail offers simulated replies', async () => {
  const schedule = {
    id: 's1',
    version: 2,
    enabled: true,
    kind: 'discover',
    productId: 'p1',
    time: '09:00',
    zone: 'UTC',
  };
  const runs = [
    { id: 'old', scheduleId: 's1', scheduleVersion: 1, status: 'missed', kind: 'discover', at: stamp },
    {
      id: 'cancelled',
      scheduleId: 's1',
      scheduleVersion: 2,
      status: 'cancelled',
      kind: 'discover',
      at: stamp,
    },
  ];
  const ui = await openUI(
    state({
      schedules: [schedule],
      runs,
      mail: simulatedMail({
        items: [{ id: 'queued', status: 'queued', subject: 'Queued', events: [], reply: 'none' }],
      }),
    }),
  );
  await ui.click({ view: 'schedules' });
  assert.ok(!ui.html.includes('补跑一次'));
  await ui.click({ view: 'tasks' });
  assert.ok(!ui.html.includes('simulate-queued'));
  assert.ok(!ui.html.includes('data-action="mail-takeover"'));
  assert.ok(!ui.html.includes('data-action="mail-optout"'));
});
test('authorization URL must use Google accounts and clears after authorization ends', async () => {
  let bad = true;
  const initial = state({ mail: simulatedMail({ mode: 'gmail', connected: false }) });
  const ui = await openUI(initial, (_r, current) => ({
    ...current,
    mail: { ...current.mail, authorizing: true },
    authUrl: bad ? 'https://attacker.example/oauth' : 'https://accounts.google.com/o/oauth2/auth',
  }));
  await ui.click({ view: 'settings' });
  await ui.click({ action: 'mail-connect' });
  assert.ok(!ui.html.includes('href="https://attacker.example'));
  bad = false;
  await ui.click({ action: 'mail-connect' });
  assert.match(ui.html, /href="https:\/\/accounts.google.com/);
  await ui.poll({ ...initial, mail: { ...initial.mail, authorizing: false } });
  assert.ok(!ui.html.includes('href="https://accounts.google.com'));
});

test('default opens original topbar and inbox; project menu closes on Escape and outside click', async () => {
  const ui = await openUI(state({ products: [product()] }), undefined, { inbox: true });
  assert.match(ui.html, /class="topbar-inner"/);
  assert.match(ui.html, /class="segmented-nav"/);
  assert.match(ui.html, /class="nav-tab active"[^>]*aria-selected="true"[^>]*data-view="tasks"/);
  assert.match(ui.html, /class="inbox-split"/);
  assert.match(ui.html, /class="inbox-detail-pane"/);
  assert.ok(!ui.html.includes('class="sidebar"'));
  assert.ok(!ui.html.includes('class="stats"'));
  await ui.click({ action: 'project-menu' });
  assert.equal(ui.menu.hidden, false);
  await ui.key('Escape');
  assert.equal(ui.menu.hidden, true);
  await ui.click({ action: 'project-menu' });
  assert.equal(ui.menu.hidden, false);
  await ui.click({});
  assert.equal(ui.menu.hidden, true);
  assert.equal(ui.trigger.attributes['aria-expanded'], 'false');
});
test('product switch scopes inbox counters, selected detail and schedule records', async () => {
  const p1 = product(),
    p2 = product({ id: 'p2', name: 'Second product' });
  const records = [
    {
      id: 'm1',
      productId: 'p1',
      subject: 'First private notice',
      media: 'First outlet',
      status: 'sent',
      reply: 'reply',
      events: [],
      at: stamp,
    },
    {
      id: 'm2',
      productId: 'p2',
      subject: 'Second private notice',
      media: 'Second outlet',
      status: 'sent',
      reply: 'reply',
      events: [],
      at: stamp,
    },
  ];
  const schedules = [
    { id: 's1', productId: 'p1', kind: 'discover', time: '10:01', zone: 'UTC', enabled: true },
    { id: 's2', productId: 'p2', kind: 'discover', time: '11:02', zone: 'UTC', enabled: true },
  ];
  const ui = await openUI(
    state({ products: [p1, p2], mail: simulatedMail({ items: records }), schedules }),
    undefined,
    { inbox: true },
  );
  assert.match(ui.html, /First private notice/);
  assert.ok(!ui.html.includes('Second private notice'));
  await ui.click({ productSelect: 'p2' });
  assert.match(ui.html, /Second private notice/);
  assert.ok(!ui.html.includes('First private notice'));
  await ui.click({ view: 'schedules' });
  assert.match(ui.html, /11:02/);
  assert.ok(!ui.html.includes('10:01'));
});
test('inbox category buttons select matching records and detail follows the clicked message', async () => {
  const items = [
    {
      id: 'm1',
      productId: 'p1',
      subject: 'Reply one',
      media: 'First outlet',
      status: 'sent',
      reply: 'reply',
      events: [],
    },
    {
      id: 'm2',
      productId: 'p1',
      subject: 'Reply two',
      media: 'Second outlet',
      status: 'sent',
      reply: 'reply',
      events: [],
    },
    {
      id: 'm3',
      productId: 'p1',
      subject: 'Submitted only',
      media: 'Third outlet',
      status: 'sent',
      reply: 'none',
      events: [],
    },
  ];
  const ui = await openUI(state({ products: [product()], mail: simulatedMail({ items }) }), undefined, {
    inbox: true,
  });
  assert.match(ui.html, /filter-num">2/);
  assert.ok(!ui.html.includes('Submitted only'));
  await ui.click({ messageSelect: 'mail:m2' });
  assert.match(ui.html, /detail-head"><h1>Second outlet/);
  await ui.click({ inboxFilter: 'submitted' });
  assert.match(ui.html, /Submitted only/);
  assert.ok(!ui.html.includes('Reply one'));
});
test('polling and navigation preserve unsaved approval, followup, settings and schedule forms', async () => {
  for (const formId of ['mail-approve-form', 'follow-m1', 'mail-settings-form', 'schedule-form']) {
    const ui = await openUI(state({ products: [product({ drafts: [draft()] })] }));
    await ui.dirty(formId);
    const before = ui.html;
    await ui.poll(state({ products: [product({ name: 'Background updated', drafts: [draft()] })] }));
    assert.equal(ui.html, before, formId);
    await ui.click({ view: 'settings' });
    assert.equal(ui.html, before, formId);
    await ui.click({ productSelect: 'other' });
    assert.equal(ui.html, before, formId);
    await ui.click({ action: 'discard-input' });
    assert.match(ui.html, /Background updated/);
  }
});

test('add dialog edits do not lock closing, selected market or virtual example creation', async () => {
  const ui = await openUI(state(), (_r, current) => ({
    ...current,
    products: [product({ market: 'JP' })],
  }));
  await ui.click({ action: 'add' });
  await ui.dirty('add-form');
  await ui.click({ action: 'close-dialog' });
  assert.equal(ui.dialog.open, false);
  await ui.click({ action: 'add' });
  await ui.dirty('add-form');
  ui.market.value = 'JP';
  await ui.click({ action: 'demo' });
  assert.equal(ui.requests[0].body.market, 'JP');
  assert.equal(ui.dialog.open, false);
  assert.match(ui.html, /id="view-products"/);
});
test('one dirty form blocks another submit and cancelling draft edit clears its lock', async () => {
  const ui = await openUI(
    state({ products: [product({ drafts: [draft()] })] }),
    (_r, current) => current,
  );
  await ui.dirty('schedule-form');
  await ui.submit('mail-settings-form', { dailyLimit: '10' });
  assert.equal(ui.requests.length, 0);
  assert.match(ui.message, /正在编辑的表单/);
  await ui.click({ action: 'discard-input' });
  await ui.click({ action: 'edit' });
  await ui.dirty('edit-form');
  await ui.click({ action: 'discard' });
  await ui.click({ view: 'settings' });
  assert.match(ui.html, /id="view-settings"/);
});
test('switching products prevents a late draft result returning to the previous product', async () => {
  const first = product(),
    second = product({ id: 'p2', name: 'Second selected' });
  const ui = await openUI(state({ products: [first, second] }), (_r, current) => current);
  await ui.click({ action: 'draft', channel: 'a' });
  await ui.click({ productSelect: 'p2' });
  await ui.poll(state({ products: [{ ...first, drafts: [draft()] }, second] }));
  assert.match(ui.html, /project-name">Second selected/);
});
test('historical draft from inbox opens distribution and retains the selected version', async () => {
  const old = draft('old', 'a', 1),
    latest = draft('new', 'a', 2);
  const ui = await openUI(state({ products: [product({ drafts: [latest, old] })] }), undefined, {
    inbox: true,
  });
  await ui.click({ inboxFilter: 'pending' });
  assert.match(ui.html, /Subject new/);
  await ui.click({ action: 'history', id: 'old' });
  assert.match(ui.html, /id="view-schedules"/);
  assert.match(ui.html, /class="mail-subject">Subject old/);
});
test('schedule editor restores saved time, timezone and enabled state and sends selected timezone', async () => {
  const schedule = {
    id: 's1',
    productId: 'p1',
    kind: 'promote',
    time: '16:35',
    zone: 'Asia/Tokyo',
    enabled: true,
    version: 1,
  };
  const ui = await openUI(
    state({
      products: [product()],
      schedules: [schedule],
      scheduleError: 'Schedule temporarily unavailable',
      runs: [
        {
          id: 'r',
          productId: 'p1',
          kind: 'promote',
          status: 'done',
          note: 'No new media candidates',
          at: stamp,
        },
      ],
    }),
    (_r, current) => current,
  );
  await ui.click({ action: 'schedule-edit', id: 's1' });
  assert.match(ui.html, /value="16:35"/);
  assert.match(ui.html, /value="Asia\/Tokyo" selected/);
  assert.match(ui.html, /name="enabled" type="checkbox" checked/);
  assert.match(ui.html, /Schedule temporarily unavailable/);
  assert.match(ui.html, /No new media candidates/);
  assert.match(ui.html, /<details class="schedule-plans" open/);
  await ui.submit('schedule-form', {
    productId: 'p1',
    kind: 'promote',
    time: '16:35',
    zone: 'Europe/Berlin',
    enabled: 'on',
  });
  assert.equal(ui.requests[0].body.zone, 'Europe/Berlin');
});
test('cancelled mail is a notification with a recheck entry, clear mode and sender account', async () => {
  const item = {
    id: 'm1',
    productId: 'p1',
    draftId: 'd1',
    subject: 'Cancelled subject',
    media: 'Outlet',
    status: 'cancelled',
    reply: 'none',
    mode: 'simulation',
    account: 'local@example.test',
    events: [],
  };
  const ui = await openUI(
    state({ products: [product({ drafts: [draft()] })], mail: simulatedMail({ items: [item] }) }),
    undefined,
    { inbox: true },
  );
  assert.match(ui.html, /Cancelled subject/);
  assert.match(ui.html, /发件账号 local@example.test/);
  assert.match(ui.html, /重新核对稿件/);
  assert.match(ui.html, /class="tab-count">1/);
  assert.match(ui.html, /同步回复/);
  await ui.click({ inboxFilter: 'pending' });
  assert.ok(!ui.html.includes('Cancelled subject'));
  await ui.click({ inboxFilter: 'replies' });
  await ui.click({ action: 'mail-redraft', id: 'm1' });
  assert.match(ui.html, /id="view-schedules"/);
  assert.match(ui.html, /Subject d1/);
});
test('unavailable approval cannot be confirmed using its disabled confirmation input', async () => {
  const ui = await openUI(
    state({ products: [product({ drafts: [draft()] })], mail: simulatedMail({ enabled: false }) }),
  );
  assert.match(ui.html, /name="confirmed" required disabled/);
});
