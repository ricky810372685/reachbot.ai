import test from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../src/server.mjs';

const engines = {
  codex: { installed: true, version: 'offline' },
  antigravity: { installed: true, version: 'offline' },
};
const initialTime = Date.parse('2031-01-10T08:00:00Z');
const responses = {
  facts: {
    name: 'QuietDesk',
    facts: [{ text: '免费版支持三个项目。', quote: 'The free plan supports up to 3 projects.' }],
    missing: [],
    query: 'project notes',
  },
  channels: {
    channels: [{ sourceIndex: 0, reason: '与项目笔记相关的示例报道。', angle: '在浏览器里组织项目。' }],
    note: '投稿入口仍需人工核实。',
  },
  subject: {
    subject: 'A workspace for makers',
    body: 'QuietDesk combines project notes with a daily checklist. https://quietdesk.example/',
    translation: '项目笔记与每日清单。',
  },
  summary: { summary: '事实与确认的资料一致，投稿入口需要核实。', issues: [] },
  translation: { translation: '项目笔记与每日清单。' },
  product: { product: 'QuietDesk', freeProjects: 3, hasMobileApp: false },
};

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reachbot-operations-http-'));
  let at = initialTime,
    instance;
  const calls = [];
  const io = {
    execute: async (engine, spec) => {
      calls.push({ engine, keys: Object.keys(spec.schema.properties) });
      const key = Object.keys(responses).find((k) => Object.hasOwn(spec.schema.properties, k));
      assert.ok(key, 'Unexpected model request');
      return { value: structuredClone(responses[key]), model: 'offline' };
    },
    collectWebsite: async () => {
      throw Error('External website collection is prohibited in this test');
    },
    searchNews: async () => {
      throw Error('External news search is prohibited in this test');
    },
  };
  async function launch() {
    instance = await start({ port: 0, dir, engines, io, clock: () => at, automatic: false });
    return instance;
  }
  await launch();
  t.after(async () => {
    if (instance) await instance.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const get = async () => {
    const res = await fetch(instance.origin + '/api/state');
    assert.equal(res.status, 200);
    return res.json();
  };
  let token = (await get()).token;
  async function request(action, args, headers = {}) {
    const res = await fetch(instance.origin + '/api/' + action, {
      method: 'POST',
      headers: {
        origin: instance.origin,
        'content-type': 'application/json',
        'x-reachbot-token': token,
        ...headers,
      },
      body: JSON.stringify(args),
    });
    return { status: res.status, body: await res.json() };
  }
  async function post(action, args) {
    const res = await request(action, args);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  }
  async function settle() {
    while (instance.app.running) await instance.app.running;
    return get();
  }
  async function tick() {
    await instance.operations.tick();
    return settle();
  }
  async function prepared() {
    await post('create', { demo: true, market: 'US' });
    const p = (await settle()).products[0];
    await post('confirm', { productId: p.id, version: p.version, indices: [0] });
    return (await settle()).products[0];
  }
  async function promote(p) {
    await post('schedule', {
      op: 'save',
      productId: p.id,
      kind: 'promote',
      time: '09:00',
      zone: 'UTC',
      enabled: true,
    });
    at = Date.parse('2031-01-11T09:00:10Z');
    let state;
    for (let n = 0; n < 4; n++) state = await tick();
    assert.equal(state.runs[0].status, 'done');
    assert.equal(state.runs[0].jobIds.length, 3);
    assert.ok(state.products[0].drafts[0].review);
    return state;
  }
  const enable = async () => {
    const s = await get();
    return post('mail', { op: 'enable', confirmed: true, account: s.mail.account, mode: s.mail.mode });
  };
  const approve = async (p, extra = {}) => {
    const s = await get();
    return post('mail', {
      op: 'approve',
      confirmed: true,
      account: s.mail.account,
      mode: s.mail.mode,
      productId: p.id,
      draftId: p.drafts[0].id,
      to: 'editor@maker-journal.example',
      ...extra,
    });
  };
  return {
    dir,
    calls,
    get,
    post,
    request,
    settle,
    tick,
    prepared,
    promote,
    enable,
    approve,
    instance: () => instance,
    set: (value) => {
      at = typeof value === 'number' ? value : Date.parse(value);
    },
    now: () => at,
    restart: async () => {
      await instance.close();
      instance = null;
      await launch();
      token = (await get()).token;
      return get();
    },
  };
}

test('HTTP workflow prepares a scheduled campaign, simulates delivery and stops follow-up on a reply', async (t) => {
  const f = await fixture(t);
  const first = await f.get();
  assert.equal(first.mail.mode, 'simulation');
  assert.equal(first.mail.enabled, false);
  assert.deepEqual(first.products, []);
  assert.equal(f.calls.length, 0);
  const prepared = await f.prepared();
  const generated = await f.promote(prepared);
  assert.ok(generated.jobs.every((j) => j.status === 'done'));
  assert.equal(generated.mail.items.length, 0);
  await f.enable();
  const p = generated.products[0];
  const due = f.now() + 60_000;
  await f.approve(p, { sendAt: new Date(due).toISOString() });
  let state = await f.tick();
  assert.equal(state.mail.items[0].status, 'queued');
  assert.equal(state.report.sent, 0);
  f.set(due + 1000);
  state = await f.tick();
  const sent = state.mail.items[0];
  assert.equal(sent.status, 'sent');
  assert.equal(sent.mode, 'simulation');
  assert.equal(state.report.sent, 1);
  assert.equal(state.report.prepared, 1);
  assert.equal(state.mail.used, 1);
  await f.post('mail', { op: 'simulate', id: sent.id, kind: 'reply' });
  state = await f.post('mail', { op: 'sync' });
  assert.equal(state.mail.items[0].reply, 'reply');
  assert.equal(state.mail.items[0].events.length, 1);
  assert.equal(state.mail.items[0].canFollow, false);
  assert.equal(state.report.replies, 1);
  const events = state.mail.items[0].events;
  state = await f.post('mail', { op: 'sync' });
  assert.deepEqual(state.mail.items[0].events, events);
  f.set(due + 15 * 86_400_000);
  const attempt = await f.request('mail', {
    op: 'follow',
    id: sent.id,
    confirmed: true,
    account: state.mail.account,
    mode: 'simulation',
    body: 'A single follow-up.',
  });
  assert.equal(attempt.status, 409);
  assert.equal((await f.get()).mail.items.length, 1);
});

test('a scheduling error is visible and does not interrupt the independent mailbox queue', async (t) => {
  const f = await fixture(t);
  const p = (await f.promote(await f.prepared())).products[0];
  await f.enable();
  await f.approve(p, { sendAt: new Date(f.now() + 60000).toISOString() });
  f.set(f.now() + 60000);
  const scheduler = f.instance().operations.scheduler;
  const tick = scheduler.tick;
  scheduler.tick = () => {
    throw Error('private diagnostic');
  };
  const result = await f.tick();
  assert.match(result.scheduleError, /日程未能执行/);
  assert.equal(result.mail.items[0].status, 'sent');
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
  scheduler.tick = tick;
  assert.equal((await f.tick()).scheduleError, '');
});

test('links open only the public home document, never cross-site data, subresources or actions', async (t) => {
  const f = await fixture(t);
  const { origin } = f.instance();
  // Use node:http to preserve navigation metadata as sent by a browser.
  function open(path, changes = {}, method = 'GET') {
    return new Promise((resolve, reject) => {
      const req = request(
        origin + path,
        {
          method,
          headers: {
            'sec-fetch-site': 'cross-site',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-dest': 'document',
            'sec-fetch-user': '?1',
            ...changes,
          },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (part) => {
            text += part;
          });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        },
      );
      req.on('error', reject);
      req.end();
    });
  }
  const state = await f.get();
  const link = await open('/');
  assert.equal(link.status, 200);
  assert.match(link.headers['content-type'], /^text\/html/);
  assert.match(link.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(link.text, /src="\/app.js"/);
  assert.ok(!link.text.includes(state.token));
  for (const path of ['/api/state', '/app.js', '/style.css', '/icon.svg']) {
    assert.equal((await open(path)).status, 403);
  }
  for (const changes of [
    { host: 'foreign.example' },
    { origin: 'https://unrelated.example' },
    { 'sec-fetch-mode': 'no-cors' },
    { 'sec-fetch-dest': 'iframe' },
    { 'sec-fetch-dest': 'empty' },
  ])
    assert.equal((await open('/', changes)).status, 403);
  assert.equal(
    (
      await open(
        '/api/mail',
        { origin, 'x-reachbot-token': state.token, 'content-type': 'application/json' },
        'POST',
      )
    ).status,
    403,
  );
  assert.deepEqual(f.calls, []);
  assert.equal((await f.get()).mail.enabled, false);
});

test('HTTP boundaries reject cross-origin calls, wrong mode and obsolete actions without dispatching delivery', async (t) => {
  const f = await fixture(t);
  const initial = await f.get();
  assert.equal(
    (
      await f.request(
        'mail',
        { op: 'enable', confirmed: true, account: initial.mail.account, mode: 'simulation' },
        { origin: 'https://unrelated.example' },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request(
        'mail',
        { op: 'enable', confirmed: true, account: initial.mail.account, mode: 'simulation' },
        { 'x-reachbot-token': 'invalid' },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await f.request('mail', {
        op: 'enable',
        confirmed: true,
        account: initial.mail.account,
        mode: 'gmail',
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await f.request('mail', {
        op: 'enable',
        confirmed: false,
        account: initial.mail.account,
        mode: 'simulation',
      })
    ).status,
    409,
  );
  assert.equal((await f.request('send', {})).status, 404);
  assert.equal((await fetch(f.instance().origin + '/src/mail.mjs')).status, 404);
  const state = await f.get();
  assert.equal(state.mail.enabled, false);
  assert.equal(state.mail.items.length, 0);
  assert.equal(f.calls.length, 0);
});

test('HTTP cancellation and emergency stop prevent scheduled messages reaching the simulated mailbox', async (t) => {
  const f = await fixture(t),
    p = (await f.promote(await f.prepared())).products[0];
  await f.enable();
  let state = await f.approve(p, { sendAt: new Date(f.now() + 60_000).toISOString() });
  const first = state.mail.items[0];
  state = await f.post('mail', { op: 'cancel', id: first.id });
  assert.equal(state.mail.items[0].status, 'cancelled');
  state = await f.approve(p, { sendAt: new Date(f.now() + 60_000).toISOString() });
  assert.equal(state.mail.items[0].status, 'queued');
  await f.post('mail', { op: 'stop' });
  f.set(f.now() + 61_000);
  state = await f.tick();
  assert.equal(state.mail.enabled, false);
  assert.ok(state.mail.items.every((m) => m.status === 'cancelled'));
  assert.equal(state.report.sent, 0);
});

test('late schedule and mailbox windows are recorded as missed without catching up automatically', async (t) => {
  const f = await fixture(t),
    p = (await f.promote(await f.prepared())).products[0];
  await f.enable();
  await f.approve(p, { sendAt: new Date(f.now() + 60_000).toISOString() });
  f.set('2031-01-12T10:00:00Z');
  let state = await f.tick();
  assert.equal(state.mail.items[0].status, 'missed');
  assert.equal(state.runs[0].status, 'missed');
  assert.equal(state.report.sent, 0);
  assert.equal(state.report.missed, 1);
  const before = f.calls.length;
  state = await f.tick();
  assert.equal(f.calls.length, before);
  assert.equal(state.mail.used, 0);
});

test('restart retains schedules and drafts while resetting delivery permission and queued approvals', async (t) => {
  const f = await fixture(t),
    p = (await f.promote(await f.prepared())).products[0];
  await f.enable();
  await f.approve(p, { sendAt: new Date(f.now() + 3_600_000).toISOString() });
  const original = await f.get();
  await assert.rejects(start({ port: 0, dir: f.dir, engines, automatic: false }));
  const state = await f.restart();
  assert.equal(state.products[0].id, p.id);
  assert.equal(state.products[0].drafts[0].id, p.drafts[0].id);
  assert.equal(state.schedules[0].id, original.schedules[0].id);
  assert.equal(state.mail.enabled, false);
  assert.equal(state.mail.items[0].status, 'cancelled');
  f.set(f.now() + 3_601_000);
  assert.equal((await f.tick()).report.sent, 0);
});

test('a missed campaign can be retried once through HTTP and pausing persists its disabled state', async (t) => {
  const f = await fixture(t);
  const p = await f.prepared();
  await f.post('schedule', {
    op: 'save',
    productId: p.id,
    kind: 'promote',
    time: '09:00',
    zone: 'UTC',
    enabled: true,
  });
  f.set('2031-01-11T10:00:00Z');
  let state = await f.tick();
  const missed = state.runs[0];
  const runCount = state.runs.length;
  assert.equal(missed.status, 'missed');
  const before = f.calls.length;
  await f.post('schedule', { op: 'retry', id: missed.id });
  await f.settle();
  for (let n = 0; n < 3; n++) state = await f.tick();
  assert.equal(state.runs[0].id, missed.id);
  assert.equal(state.runs[0].status, 'done');
  assert.equal(state.runs[0].retried, true);
  assert.equal(f.calls.length, before + 3);
  assert.equal((await f.request('schedule', { op: 'retry', id: missed.id })).status, 409);
  state = await f.post('schedule', {
    op: 'save',
    productId: p.id,
    kind: 'promote',
    time: '09:00',
    zone: 'UTC',
    enabled: false,
  });
  assert.equal(state.schedules[0].nextAt, null);
  const count = f.calls.length;
  f.set('2031-01-12T09:00:01Z');
  state = await f.tick();
  assert.equal(f.calls.length, count);
  assert.equal(state.runs.length, runCount);
});
