import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { Store } from '../src/store.mjs';
import { Workbench } from '../src/workbench.mjs';
import { start } from '../src/server.mjs';
import { EngineError } from '../src/engine.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reachbot-ai-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const tools = { codex: { installed: true }, antigravity: { installed: true } };
const brief = {
  name: 'QuietDesk',
  facts: [{ text: '免费版三个项目', quote: 'The free plan supports up to 3 projects.' }],
  missing: [],
  query: 'project notes',
};
const news = {
  channels: [{ sourceIndex: 0, reason: '效率工具', angle: '整理笔记' }],
  note: '投稿需核实',
};
const draft = { subject: 'Product notes', body: 'Draft one', translation: '草稿' };
const testAnswer = { product: 'QuietDesk', freeProjects: 3, hasMobileApp: false };
function work(t, io) {
  const dir = temp(t);
  const app = new Workbench(new Store(dir), tools, io);
  t.after(async () => {
    if (!app.closed) await app.close();
  });
  return app;
}
const create = { demo: true, market: 'US' };
async function settle(app) {
  while (app.running) await app.running;
  return app.state();
}
function replies(...values) {
  return async () => ({ value: values.shift(), model: 'unit' });
}

test('store refuses foreign data, shared symlinks and concurrent owners', (t) => {
  const dir = temp(t),
    db = new Store(dir);
  try {
    assert.throws(() => new Store(dir));
  } finally {
    db.close();
  }
  const foreign = temp(t),
    file = join(foreign, 'reachbot-ai.sqlite');
  writeFileSync(file, 'unrelated', { mode: 0o600 });
  assert.throws(() => new Store(foreign), /UNSAFE_STORAGE/);
  assert.equal(readFileSync(file, 'utf8'), 'unrelated');
  const link = temp(t);
  symlinkSync(join(dir, 'reachbot-ai.sqlite'), join(link, 'reachbot-ai.sqlite'));
  assert.throws(() => new Store(link), /UNSAFE_STORAGE/);
});
test('restart retains the local workspace and does not resubmit unknown tasks', (t) => {
  const dir = temp(t),
    first = new Store(dir);
  const identity = first.workspace;
  first.saveJob({ id: 'old', kind: 'draft', status: 'running' });
  first.saveJob({ id: 'waiting', kind: 'test', status: 'queued' });
  first.close();
  const next = new Store(dir);
  assert.equal(next.workspace, identity);
  assert.deepEqual(
    next.jobs().map((j) => j.status),
    ['unknown', 'unknown'],
  );
  next.close();
});
test('engine selection is frozen at enqueue and products stay isolated', async (t) => {
  const engines = [];
  const app = work(t, {
    execute: async (id) => {
      engines.push(id);
      return { value: brief };
    },
  });
  app.dispatch('create', create);
  app.dispatch('engine', { engine: 'antigravity' });
  app.dispatch('create', { ...create, market: 'JP' });
  const state = await settle(app);
  assert.deepEqual(engines, ['codex', 'antigravity']);
  assert.deepEqual(
    state.products.map((p) => p.market),
    ['JP', 'US'],
  );
  assert.notEqual(state.products[0].id, state.products[1].id);
  assert.ok(state.jobs.every((j) => j.status === 'done'));
});
test('cannot commit late results after cancellation or enqueue duplicates', async (t) => {
  const pending = Promise.withResolvers();
  const app = work(t, { execute: () => pending.promise });
  app.dispatch('create', create);
  const [j] = app.state().jobs;
  assert.throws(() => app.dispatch('run', { kind: 'brief', productId: j.productId }), { status: 409 });
  app.dispatch('run', { kind: 'test', engine: 'antigravity' });
  const [queued] = app.state().jobs;
  app.dispatch('cancel', { id: queued.id });
  app.dispatch('cancel', { id: j.id });
  pending.resolve({ value: brief });
  const state = await settle(app);
  assert.equal(state.products[0].brief, null);
  assert.deepEqual(
    state.jobs.map((j) => j.status),
    ['cancelled', 'cancelled'],
  );
});
test('task errors preserve data and never automatically switch engine', async (t) => {
  const tried = [];
  const app = work(t, {
    execute: async (id) => {
      tried.push(id);
      throw new EngineError('auth');
    },
  });
  app.dispatch('run', { kind: 'test', engine: 'antigravity' });
  const [j] = (await settle(app)).jobs;
  assert.deepEqual(tried, ['antigravity']);
  assert.match(j.error, /登录/);
  assert.equal(j.status, 'failed');
});
test('edits invalidate older in-flight reviews; historical drafts stay intact', async (t) => {
  const pending = Promise.withResolvers();
  const app = work(t, { execute: replies(brief, news, draft) });
  app.dispatch('create', create);
  const [p] = (await settle(app)).products;
  const productId = p.id;
  assert.throws(() => app.dispatch('confirm', { productId, version: 99, indices: [0] }), {
    status: 409,
  });
  assert.throws(() => app.dispatch('confirm', { productId, version: p.version, indices: [-1] }));
  app.dispatch('confirm', { productId, version: p.version, indices: [0] });
  const channelId = (await settle(app)).products[0].channels[0].id;
  app.dispatch('run', { kind: 'draft', productId, channelId });
  const draftId = (await settle(app)).products[0].drafts[0].id;
  app.io.execute = () => pending.promise;
  app.dispatch('run', { kind: 'review', productId, draftId });
  app.dispatch('edit', { productId, draftId, subject: 'Edited', body: 'Corrected' });
  pending.resolve({ value: { summary: 'Looks good', issues: [] } });
  const state = await settle(app);
  assert.equal(state.jobs[0].status, 'stale');
  const [edited, original] = state.products[0].drafts;
  assert.equal(edited.review, null);
  assert.equal(edited.translation, '');
  assert.equal(original.body, draft.body);
  assert.equal(edited.version, 2);
  assert.throws(() => app.dispatch('run', { kind: 'review', productId, draftId }), { status: 409 });
  app.io.execute = replies(brief);
  app.dispatch('run', { kind: 'brief', productId });
  await settle(app);
  assert.throws(() =>
    app.dispatch('edit', { productId, draftId: edited.id, subject: 'Edited', body: 'again' }),
  );
  assert.equal(app.state().products[0].drafts.length, 2);
});
test('an empty search never asks the model to invent sources', async (t) => {
  const app = work(t, {
    collectWebsite: async () => ({
      url: 'https://example.org/',
      title: 'QuietDesk',
      text: brief.facts[0].quote,
    }),
    searchNews: async () => [],
    execute: replies(brief),
  });
  app.dispatch('create', { url: 'https://example.org/', market: 'US', demo: false });
  const [p] = (await settle(app)).products;
  app.dispatch('confirm', { productId: p.id, version: p.version, indices: [0] });
  const state = await settle(app);
  assert.deepEqual(state.products[0].channels, []);
  assert.match(state.products[0].note, /没有/);
});
test('local HTTP boundary serves a blank workbench, protects writes and has no send route', async (t) => {
  let calls = 0;
  const instance = await start({
    dir: temp(t),
    port: 0,
    engines: tools,
    io: {
      execute: async () => {
        calls++;
        return { value: testAnswer };
      },
    },
  });
  try {
    const { origin } = instance;
    const get = (path) => fetch(origin + path);
    const initial = await (await get('/api/state')).json();
    assert.deepEqual(initial.products, []);
    for (const path of ['/', '/app.js', '/style.css']) {
      const res = await get(path);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
      await res.text();
    }
    assert.equal(calls, 0);
    assert.equal((await get('/src/store.mjs')).status, 404);
    const post = (name, overrides = {}) =>
      fetch(origin + '/api/' + name, {
        method: 'POST',
        headers: {
          origin,
          'x-reachbot-token': initial.token,
          'content-type': 'application/json',
          ...overrides,
        },
        body: JSON.stringify({ kind: 'test' }),
      });
    assert.equal((await post('run', { origin: 'https://unrelated.example' })).status, 403);
    assert.equal((await post('run', { 'x-reachbot-token': 'wrong' })).status, 403);
    assert.equal((await post('send')).status, 404);
    assert.equal(calls, 0);
    assert.equal((await post('run')).status, 200);
    assert.equal((await settle(instance.app)).jobs[0].status, 'done');
    assert.equal(calls, 1);
  } finally {
    await instance.close();
  }
});

test('storage cannot initialize a second workspace inside a foreign directory', (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, 'another-app.sqlite'), 'unrelated');
  assert.throws(() => new Store(dir), /UNSAFE_STORAGE/);
});
test('an installation with just one engine selects it and never invokes an absent CLI', async (t) => {
  for (const id of ['codex', 'antigravity']) {
    const other = id === 'codex' ? 'antigravity' : 'codex';
    const app = new Workbench(
      new Store(temp(t)),
      { [id]: { installed: true }, [other]: { installed: false } },
      { execute: replies(testAnswer) },
    );
    try {
      assert.equal(app.state().engine, id);
      assert.throws(() => app.dispatch('run', { kind: 'test', engine: other }), { status: 409 });
      app.dispatch('run', { kind: 'test' });
      const state = await settle(app);
      assert.equal(state.jobs.length, 1);
      assert.equal(state.jobs[0].engine, id);
      assert.equal(state.jobs[0].status, 'done');
    } finally {
      await app.close();
    }
  }
});

test('scheduled web sync retains confirmed facts for unchanged public data and invalidates them on change', async (t) => {
  let changed = false,
    calls = 0;
  const app = work(t, {
    collectWebsite: async () => ({
      title: 'QuietDesk',
      description: '',
      text: brief.facts[0].quote + (changed ? ' New version' : ''),
      url: 'https://example.org/',
    }),
    execute: async () => {
      calls++;
      return { value: brief };
    },
  });
  app.dispatch('create', { demo: false, market: 'US', url: 'https://example.org/' });
  const p = (await settle(app)).products[0];
  p.confirmed = [0];
  app.store.saveProduct(p);
  app.dispatch('run', { kind: 'brief', productId: p.id }, () => {});
  const same = await settle(app);
  assert.equal(calls, 1);
  assert.deepEqual(same.products[0].confirmed, [0]);
  assert.equal(same.products[0].version, p.version);
  changed = true;
  app.dispatch('run', { kind: 'brief', productId: p.id }, () => {});
  const updated = await settle(app);
  assert.equal(calls, 2);
  assert.equal(updated.products[0].confirmed, null);
  assert.equal(updated.products[0].version, p.version + 1);
});
