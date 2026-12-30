import test from 'node:test';
import assert from 'node:assert/strict';
import { invocation, readResult, execute } from '../src/engine.mjs';

const stream = (...events) => ({
  code: 0,
  out: events.map((v) => JSON.stringify(v)).join('\n') + '\n',
  err: '',
});
const answer = {
  type: 'item.completed',
  item: { type: 'agent_message', text: '{"product":"QuietDesk"}' },
};
const done = { type: 'turn.completed' };
const finish = {
  event: 'result',
  result: { status: 'SUCCESS', structured_output: { product: 'QuietDesk' } },
};
test('CLI input only goes through stdin; sessions have restricted tools', () => {
  const prompt = 'external content "with spaces"';
  const code = invocation('codex', prompt, '/schema.json');
  assert.equal(code.input, prompt);
  assert.ok(
    code.args.includes('read-only') &&
      code.args.includes('shell_tool') &&
      code.args.includes('--ephemeral'),
  );
  const agy = invocation('antigravity', prompt, '/schema.json');
  assert.equal(JSON.parse(agy.input).message.content, prompt);
  const cfg = JSON.parse(agy.args[agy.args.indexOf('--settings') + 1]);
  assert.ok(
    ['command(*)', 'read_file(*)', 'write_file(*)', 'mcp(*)', 'read_url(*)'].every((x) =>
      cfg.permissions.deny.includes(x),
    ),
  );
  for (const { args } of [code, agy]) {
    assert.ok(!args.some((a) => a.includes(prompt) || a.includes('dangerously')));
  }
  assert.throws(() => invocation('unlisted', prompt, '/schema.json'));
});
test('Codex requires a final, structured assistant answer and completed turn', () => {
  assert.deepEqual(readResult('codex', stream(answer, done)).value, { product: 'QuietDesk' });
  for (const response of [
    stream(answer),
    stream({ type: 'turn.failed' }),
    stream(done),
    stream({ type: 'error' }, answer, done),
    stream({ type: 'item.completed', item: { type: 'command_execution' } }, answer, done),
    stream({ ...answer, item: { type: 'agent_message', text: 'not json' } }, done),
  ])
    assert.throws(() => readResult('codex', response));
});
test('Antigravity validates completion, permissions and structured_output even on exit 0', () => {
  assert.equal(
    readResult('antigravity', stream({ event: 'init', init: { model: 'Test 1' } }, finish)).model,
    'Test 1',
  );
  for (const response of [
    stream({ event: 'result', result: { status: 'SUCCESS', response: '{}' } }),
    stream({ event: 'result', result: { status: 'ERROR', structured_output: {} } }),
    stream(finish, finish),
    stream({ event: 'step_update', step_update: { step_type: 'tool' } }, finish),
    stream({ event: 'init', init: { permission_mode: 'always-proceed' } }, finish),
    { ...stream(finish), err: 'Permission denied' },
  ])
    assert.throws(() => readResult('antigravity', response));
});
test('diagnostics are classified without exposing raw input', () => {
  for (const [err, code] of [
    ['not logged in', 'auth'],
    ['quota exceeded', 'quota'],
    ['network unreachable', 'network'],
    ['unknown flag', 'incompatible'],
  ]) {
    assert.throws(
      () => readResult('codex', { err: err + ' raw-private-field', out: '', code: 1 }),
      (e) => e.code === code && !e.message.includes('raw-private-field'),
    );
  }
});
test('already cancelled requests spawn no CLI process', async () => {
  await assert.rejects(
    execute('codex', { schema: {}, prompt: 'unused' }, { signal: AbortSignal.abort() }),
    { code: 'cancelled' },
  );
});

test(
  'CLI children stop on timeout or active cancellation and cannot leak inherited application data',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'reachbot-cli-test-'));
    const orig = process.env.PATH;
    const originalSetting = process.env.REACHBOT_TEST_SENTINEL;
    process.env.REACHBOT_TEST_SENTINEL = 'must-not-be-forwarded';
    process.env.PATH = dir;
    t.after(() => {
      process.env.PATH = orig;
      if (originalSetting === undefined) delete process.env.REACHBOT_TEST_SENTINEL;
      else process.env.REACHBOT_TEST_SENTINEL = originalSetting;
      rmSync(dir, { recursive: true, force: true });
    });
    const spec = { prompt: 'local-fixture', schema: {} };
    for (const [engine, cli] of [
      ['codex', 'codex'],
      ['antigravity', 'agy'],
    ]) {
      await assert.rejects(execute(engine, spec), { code: 'missing' });
      writeFileSync(
        join(dir, cli),
        '#!' +
          process.execPath +
          '\nif(process.env.REACHBOT_TEST_SENTINEL)process.exit(1);\nprocess.stdin.resume();setInterval(()=>{},10000);',
        { mode: 0o700 },
      );
      await assert.rejects(execute(engine, spec, { timeoutMs: 250 }), { code: 'timeout' });
      const ctl = new AbortController();
      const running = execute(engine, spec, { signal: ctl.signal, timeoutMs: 2000 });
      setTimeout(() => ctl.abort(), 100);
      await assert.rejects(running, { code: 'cancelled' });
    }
  },
);
