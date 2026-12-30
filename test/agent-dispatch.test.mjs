import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { MahDispatch } from '../src/mah-dispatch.mjs';
import { EngineError } from '../src/engine.mjs';

const schema = {
  type: 'object', properties: { n: { type: 'integer', minimum: 0, maximum: 5 } },
  required: ['n'], additionalProperties: false,
};
function fixture(t, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reachbot-agent-dispatch-')));
  const path = join(root, 'private.sqlite');
  const calls = [];
  let store;
  const fixture = { root, path, calls };
  fixture.open = (extra = {}) => {
    store?.close();
    store = fixture.store = new Store(path, { projectId: 'independent' });
    fixture.dispatch = new MahDispatch({
      store, projectRoot: root, projectId: 'independent',
      execute: async (engine, request, timing) => {
        calls.push({ engine, request, timing });
        return { value: { n: 1 }, model: 'fixture' };
      }, ...options, ...extra,
    });
    return fixture.dispatch;
  };
  fixture.generate = (extra = {}) => fixture.dispatch.generate('Convert only supplied input.', { text: 'source evidence' }, schema, {
    kind: 'market', maxOutput: 80, timeoutMs: 5000, ...extra,
  });
  fixture.open();
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return fixture;
}

for (const engine of ['codex', 'antigravity']) {
  test(engine + ' executes all original task kinds without a project binding or MAH', async t => {
    const f = fixture(t, { engine });
    assert.equal(f.dispatch.run, undefined);
    assert.equal(existsSync(join(f.root, '.mah-project')), false);
    for (const kind of ['brief', 'market', 'score', 'outreach', 'check', 'translate']) {
      const result = await f.generate({ kind });
      assert.deepEqual(result.content, { n: 1 });
      assert.equal(result.model, (engine === 'codex' ? 'Codex' : 'Antigravity') + ' · fixture');
    }
    assert.equal(f.calls.length, 6);
    assert.ok(f.calls.every(c => c.engine === engine && c.timing.timeoutMs === 5000));
    assert.ok(f.calls.every(c => c.request.prompt.includes('source evidence')));
    assert.ok(f.calls.every(c => c.request.schema.properties.n.type === 'integer'));
    assert.ok(f.dispatch.list().every(task => task.status === 'completed'));
    const saved = f.store.db.prepare('SELECT engine,content FROM agent_tasks').all();
    assert.ok(saved.every(row => row.engine === engine && row.content === '{"n":1}'));
    assert.ok(!JSON.stringify(f.store.db.prepare('SELECT * FROM mah_tasks').all()).includes('source evidence'));
  });
}

test('task and business binding are durable before execution and concurrent requests share one task', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const f = fixture(t, { execute: async engine => {
    assert.equal(engine, 'codex');
    const [row] = f.store.db.prepare('SELECT t.id,t.status,a.engine FROM mah_tasks t JOIN agent_tasks a ON a.task_id=t.id').all();
    assert.equal(row.status, 'running');
    assert.equal(row.engine, 'codex');
    assert.equal(row.id, f.bound);
    started.resolve();
    return finish.promise;
  } });
  let count = 0;
  const bindTask = id => { f.bound = id; count++; };
  const first = f.generate({ kind: 'outreach', candidateId: 'candidate', bindTask });
  await started.promise;
  f.dispatch.engine = 'antigravity';
  const second = f.generate({ kind: 'outreach', candidateId: 'candidate', bindTask });
  finish.resolve({ value: { n: 1 }, model: 'pinned' });
  assert.deepEqual(await first, await second);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM mah_tasks').get().n, 1);
  assert.equal(count, 2);
  assert.equal(f.dispatch.active.size, 0);
});

test('an interrupted task remains bound through restart and cannot silently use the new engine', async t => {
  let executions = 0;
  const f = fixture(t, { execute: async () => { executions++; throw Error('unconfirmed result'); } });
  await assert.rejects(f.generate(), { code: 'MAH_PENDING' });
  const id = f.store.db.prepare('SELECT id FROM mah_tasks').get().id;
  f.open({ engine: 'antigravity' });
  await f.dispatch.observe();
  await assert.rejects(f.generate(), { code: 'MAH_PENDING' });
  assert.equal(executions, 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.db.prepare('SELECT id FROM mah_tasks').get().id, id);
  assert.equal(f.store.db.prepare('SELECT engine FROM agent_tasks').get().engine, 'codex');
  assert.equal(f.dispatch.list()[0].status, 'waiting');
});

test('saved brief output is recovered after restart without another engine call', async t => {
  const f = fixture(t);
  await f.generate({ kind: 'brief' });
  const row = f.store.db.prepare('SELECT id FROM mah_tasks').get();
  f.store.db.prepare("UPDATE mah_tasks SET status='running' WHERE id=?").run(row.id);
  f.open({ execute: async () => assert.fail('recovery must not call a model') });
  const result = await f.dispatch.readBrief(row.id, schema);
  assert.deepEqual(result.content, { n: 1 });
  assert.equal(f.dispatch.list()[0].status, 'completed');
});

test('a ready outreach result resumes its exact candidate and original engine', async t => {
  const f = fixture(t);
  await f.generate({ kind: 'outreach', candidateId: 'one' });
  const { id } = f.store.db.prepare('SELECT id FROM mah_tasks').get();
  f.store.db.prepare("UPDATE mah_tasks SET status='waiting' WHERE id=?").run(id);
  f.open({ engine: 'antigravity', execute: async () => assert.fail('persisted result must be used') });
  await f.dispatch.observe();
  assert.equal(f.dispatch.list()[0].status, 'ready');
  const result = await f.generate({ kind: 'outreach', candidateId: 'one', resumeId: id });
  assert.equal(result.model, 'Codex · fixture');
  await assert.rejects(f.generate({ kind: 'outreach', candidateId: 'two', resumeId: id }), { code: 'MAH_UNAVAILABLE' });
});

test('schema errors and known CLI failures cannot be persisted as successful outputs', async t => {
  const f = fixture(t);
  for (const value of [{ n: 9 }, { n: 1, hidden: true }, { n: '1' }, null]) {
    f.dispatch.execute = async () => ({ value, model: 'fixture' });
    await assert.rejects(f.generate(), { code: 'MAH_UNAVAILABLE' });
  }
  f.dispatch.execute = async () => { throw new EngineError('denied'); };
  await assert.rejects(f.generate(), { code: 'MAH_UNAVAILABLE' });
  assert.ok(f.dispatch.list().every(row => row.status === 'failed'));
  assert.ok(f.store.db.prepare('SELECT content FROM agent_tasks').all().every(row => row.content === null));
});

test('unknown engine and changed project ownership fail before model execution', async t => {
  const f = fixture(t);
  f.dispatch.engine = 'other';
  await assert.rejects(f.generate(), { code: 'MAH_UNAVAILABLE' });
  f.dispatch.engine = 'codex';
  f.dispatch.projectId = 'another';
  await assert.rejects(f.generate(), { code: 'MAH_UNAVAILABLE' });
  assert.equal(f.calls.length, 0);
  assert.equal(f.dispatch.list().length, 0);
});
