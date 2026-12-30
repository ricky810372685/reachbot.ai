import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { Scheduler } from '../src/scheduler.mjs';

function fixture(t, initial = '2026-12-30T08:00:00Z') {
  const dir = mkdtempSync(join(tmpdir(), 'reachbot-schedule-'));
  const store = new Store(dir);
  let at = Date.parse(initial);
  const cancelled = [],
    submitted = [];
  const p = { id: 'p', version: 1, brief: { facts: [] }, confirmed: [0], channels: [], drafts: [] };
  store.saveProduct(p);
  const app = {
    store,
    dispatch(action, args, callback) {
      if (action === 'cancel') {
        const job = store.job(args.id);
        if (!job) throw Error();
        store.saveJob({ ...job, status: 'cancelled' });
        cancelled.push(args.id);
        return;
      }
      if (app.reject) throw Error('busy');
      const job = {
        id: randomUUID(),
        kind: args.kind,
        status: 'queued',
        engine: args.engine,
        productId: args.productId,
      };
      store.transaction(() => {
        store.saveJob(job);
        callback(job);
      });
      submitted.push({ ...args, id: job.id });
      return job.id;
    },
  };
  const scheduler = new Scheduler({ app, clock: () => at });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    app,
    store,
    scheduler,
    submitted,
    cancelled,
    set: (v) => (at = Date.parse(v)),
    save: (extra = {}) =>
      scheduler.dispatch({
        op: 'save',
        productId: 'p',
        kind: 'discover',
        time: '09:00',
        zone: 'UTC',
        enabled: true,
        ...extra,
      }),
    done: () => {
      const j = submitted.at(-1);
      store.saveJob({ ...store.job(j.id), status: 'done' });
    },
  };
}

test('daily trigger persists one run and one job across repeated ticks and config changes', (t) => {
  const f = fixture(t);
  f.save();
  f.set('2026-12-30T09:00:10Z');
  f.scheduler.tick();
  f.scheduler.tick();
  assert.equal(f.submitted.length, 1);
  assert.equal(f.scheduler.state().runs[0].status, 'running');
  f.done();
  f.scheduler.tick();
  assert.equal(f.scheduler.state().runs[0].status, 'done');
  f.save({ time: '10:00' });
  assert.equal(f.scheduler.state().schedules[0].nextAt, '2026-12-31T10:00:00.000Z');
});
test('missed days are recorded without model work and can be retried once', (t) => {
  const f = fixture(t);
  f.save();
  f.set('2027-01-01T10:00:00Z');
  f.scheduler.tick();
  assert.equal(f.submitted.length, 0);
  assert.equal(f.scheduler.state().runs.length, 3);
  const run = f.scheduler.state().runs[0];
  assert.equal(run.status, 'missed');
  f.scheduler.dispatch({ op: 'retry', id: run.id });
  assert.equal(f.submitted.length, 1);
  f.done();
  f.scheduler.tick();
  assert.equal(f.scheduler.run(run.id).status, 'done');
  assert.throws(() => f.scheduler.dispatch({ op: 'retry', id: run.id }));
});
test('pausing cancels active work, disables retries and never starts another stage', (t) => {
  const f = fixture(t);
  f.save({ kind: 'promote' });
  f.set('2026-12-30T09:00:10Z');
  f.scheduler.tick();
  f.save({ kind: 'promote', enabled: false });
  assert.equal(f.cancelled.length, 1);
  assert.equal(f.scheduler.state().runs[0].status, 'cancelled');
  f.scheduler.tick();
  assert.equal(f.submitted.length, 1);
  assert.equal(f.scheduler.state().schedules[0].nextAt, null);
});
test('new run and task insertion roll back together when enqueue callback is rejected', (t) => {
  const f = fixture(t);
  f.save();
  f.set('2026-12-30T09:00:00Z');
  const original = f.scheduler.saveRun.bind(f.scheduler);
  let first = true;
  f.scheduler.saveRun = (run) => {
    if (first) {
      first = false;
      throw Error('write failed');
    }
    return original(run);
  };
  f.scheduler.tick();
  assert.equal(f.store.jobs().length, 0);
  assert.equal(f.submitted.length, 0);
  assert.equal(f.scheduler.state().runs[0].status, 'failed');
});
test('promotion discovers then writes one eligible channel and reviews using the original engine', (t) => {
  const f = fixture(t);
  f.save({ kind: 'promote' });
  f.set('2026-12-30T09:00:00Z');
  f.scheduler.tick();
  f.store.engine = 'antigravity';
  const p = f.store.product('p');
  p.channels = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  p.drafts = [{ id: 'existing', channelId: 'a', productVersion: 1 }];
  f.store.saveProduct(p);
  f.scheduler.skipChannel = (_pid, c) => c.id === 'b';
  f.done();
  f.scheduler.tick();
  assert.equal(f.submitted.at(-1).channelId, 'c');
  const updated = f.store.product('p');
  updated.drafts.unshift({ id: 'new', channelId: 'c', productVersion: 1 });
  f.store.saveProduct(updated);
  f.done();
  f.scheduler.tick();
  assert.equal(f.submitted.at(-1).draftId, 'new');
  assert.deepEqual(
    f.submitted.map((j) => j.kind),
    ['discover', 'draft', 'review'],
  );
  assert.ok(f.submitted.every((j) => j.engine === 'codex'));
  f.done();
  f.scheduler.tick();
  assert.equal(f.scheduler.state().runs[0].status, 'done');
  assert.equal(f.scheduler.state().runs[0].jobIds.length, 3);
});
test('promotion skips other articles at an outlet already drafted for this version only', (t) => {
  const f = fixture(t);
  f.save({ kind: 'promote' });
  f.set('2026-12-30T09:00:00Z');
  f.scheduler.tick();
  const p = f.store.product('p');
  p.channels = [
    { id: 'a', url: 'https://news.example/new' },
    { id: 'b', url: 'https://other.example/news' },
  ];
  p.drafts = [
    { channelId: 'old-a', channel: { url: 'https://www.news.example/old' }, productVersion: 1 },
    { channelId: 'b', channel: p.channels[1], productVersion: 0 },
  ];
  f.store.saveProduct(p);
  f.done();
  f.scheduler.tick();
  assert.equal(f.submitted.at(-1).channelId, 'b');
});
test('promotion with no eligible channel completes without sending or making additional jobs', (t) => {
  const f = fixture(t);
  f.save({ kind: 'promote' });
  f.set('2026-12-30T09:00:00Z');
  f.scheduler.tick();
  f.done();
  f.scheduler.tick();
  assert.equal(f.scheduler.state().runs[0].status, 'done');
  assert.equal(f.submitted.length, 1);
  assert.match(f.scheduler.state().runs[0].note, /没有/);
});
test('failures remain visible, and a manual retry is limited to one attempt', (t) => {
  const f = fixture(t);
  f.save();
  f.app.reject = true;
  f.set('2026-12-30T09:00:00Z');
  f.scheduler.tick();
  const run = f.scheduler.state().runs[0];
  assert.equal(run.status, 'failed');
  f.scheduler.dispatch({ op: 'retry', id: run.id });
  assert.equal(f.scheduler.run(run.id).retried, true);
  assert.throws(() => f.scheduler.dispatch({ op: 'retry', id: run.id }));
});
test('restarting marks unfinished chains unknown without submitting more tasks', (t) => {
  const f = fixture(t);
  f.save();
  f.set('2026-12-30T09:00:00Z');
  f.scheduler.tick();
  const next = new Scheduler({ app: f.app, clock: () => Date.parse('2026-12-30T09:01:00Z') });
  next.tick();
  assert.equal(next.state().runs[0].status, 'unknown');
  assert.equal(f.submitted.length, 1);
});
test('spring daylight saving skips a nonexistent local time', (t) => {
  const f = fixture(t, '2027-03-13T08:00:00Z');
  f.save({ time: '02:30', zone: 'America/New_York' });
  assert.equal(f.scheduler.state().schedules[0].nextAt, '2027-03-15T06:30:00.000Z');
});
test('autumn daylight saving only runs the first occurrence of a repeated local time', (t) => {
  const f = fixture(t, '2027-11-07T04:00:00Z');
  f.save({ time: '01:30', zone: 'America/New_York' });
  assert.equal(f.scheduler.state().schedules[0].nextAt, '2027-11-07T05:30:00.000Z');
  f.set('2027-11-07T05:30:10Z');
  f.scheduler.tick();
  f.done();
  f.scheduler.tick();
  f.set('2027-11-07T06:30:10Z');
  f.scheduler.tick();
  assert.equal(f.submitted.length, 1);
  assert.equal(f.scheduler.state().schedules[0].nextAt, '2027-11-08T06:30:00.000Z');
});
test('discovery requires confirmed facts while website sync leaves confirmation to the user', (t) => {
  const f = fixture(t);
  f.store.saveProduct({ ...f.store.product('p'), confirmed: null });
  assert.throws(() => f.save());
  f.save({ kind: 'brief' });
  f.set('2026-12-30T09:00:00Z');
  f.scheduler.tick();
  assert.equal(f.submitted[0].kind, 'brief');
  assert.equal(f.store.product('p').confirmed, null);
});
test('invalid input cannot persist a schedule', (t) => {
  const f = fixture(t);
  for (const patch of [
    { time: '25:00' },
    { zone: 'Bad/Zone' },
    { kind: 'send' },
    { productId: 'missing' },
    { enabled: 'true' },
  ])
    assert.throws(() => f.save(patch));
  assert.equal(f.scheduler.state().schedules.length, 0);
});

test('real Workbench integration persists each scheduled phase in the same transaction', async (t) => {
  const { Workbench } = await import('../src/workbench.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'reachbot-scheduled-app-'));
  const store = new Store(dir);
  store.saveProduct({
    id: 'integrated',
    name: 'QuietDesk',
    url: 'https://quietdesk.example/',
    market: 'US',
    demo: true,
    version: 1,
    brief: {
      name: 'QuietDesk',
      facts: [{ text: '免费版三个项目', quote: 'The free plan supports up to 3 projects.' }],
      query: 'project notes',
    },
    confirmed: [0],
    channels: null,
    drafts: [],
    note: '',
  });
  const responses = [
    { channels: [{ sourceIndex: 0, reason: '项目笔记', angle: '整理项目' }], note: '待核实' },
    { subject: 'Notes for makers', body: 'A useful browser workspace.', translation: '浏览器工作台' },
    { summary: '需核实投稿入口', issues: [] },
  ];
  const app = new Workbench(
    store,
    { codex: { installed: true }, antigravity: { installed: false } },
    { execute: async () => ({ value: responses.shift(), model: 'offline' }) },
  );
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let at = Date.parse('2026-12-30T08:00:00Z');
  const scheduler = new Scheduler({ app, clock: () => at });
  scheduler.dispatch({
    op: 'save',
    productId: 'integrated',
    kind: 'promote',
    time: '09:00',
    zone: 'UTC',
    enabled: true,
  });
  at = Date.parse('2026-12-30T09:00:01Z');
  for (let n = 0; n < 4; n++) {
    scheduler.tick();
    while (app.running) await app.running;
  }
  const run = scheduler.state().runs[0];
  assert.equal(run.status, 'done');
  assert.equal(run.jobIds.length, 3);
  assert.ok(run.jobIds.every((id) => store.job(id)?.status === 'done'));
  assert.equal(store.product('integrated').drafts[0].review.summary, '需核实投稿入口');
});

test('a restart immediately after a due minute records the missed run and waits for explicit replay', (t) => {
  const f = fixture(t);
  f.save();
  const restart = Date.parse('2026-12-30T09:00:10Z');
  const scheduler = new Scheduler({ app: f.app, clock: () => restart });
  scheduler.tick();
  assert.equal(f.submitted.length, 0);
  assert.equal(scheduler.runs()[0].status, 'missed');
});
