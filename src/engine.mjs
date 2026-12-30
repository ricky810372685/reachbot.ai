import { fail } from './config.mjs';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const commands = new Map([
  ['codex', 'codex'],
  ['antigravity', 'agy'],
]);
export const validEngine = (id) => commands.has(id);
export class EngineError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const problem = (code) => new EngineError(code);
const settings = {
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  permissions: {
    deny: [
      'read_file(*)',
      'write_file(*)',
      'command(*)',
      'mcp(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)',
    ],
  },
};

// Only the CLI's own login and network settings belong in the child environment.
function environment() {
  const env = { HOME: homedir(), PATH: process.env.PATH, NO_COLOR: '1' };
  for (const key of [
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'SystemRoot',
    'APPDATA',
    'LOCALAPPDATA',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'https_proxy',
    'http_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function runChild(command, args, input, { cwd, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(problem('cancelled'));
    const group = process.platform !== 'win32';
    const child = spawn(command, args, {
      cwd,
      env: environment(),
      shell: false,
      detached: group,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '',
      err = '',
      failure,
      hardStop;
    const kill = (name) => {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, name);
        else child.kill(name);
      } catch {}
    };
    const stop = (code) => {
      if (failure) return;
      failure = problem(code);
      kill('SIGTERM');
      hardStop = setTimeout(() => kill('SIGKILL'), 1200);
      hardStop.unref();
    };
    const cancel = () => stop('cancelled');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    child.once('error', (e) => {
      failure = problem(e.code === 'ENOENT' ? 'missing' : 'unavailable');
    });
    child.stdin.on('error', () => {}); // Exit status describes an early close.
    child.stdout.setEncoding('utf8').on('data', (data) => {
      if (!failure) out += data;
      if (out.length > 2_000_000) stop('oversize');
    });
    child.stderr.setEncoding('utf8').on('data', (data) => {
      if (!failure) err += data;
      if (err.length > 512_000) stop('oversize');
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(hardStop);
      signal?.removeEventListener('abort', cancel);
      if (failure) reject(failure);
      else resolve({ code, out, err });
    });
    child.stdin.end(input);
  });
}

function classify(text) {
  if (
    /quota|rate.limit|usage.limit|too many requests|resource.exhausted|insufficient.credits|429\b/i.test(
      text,
    )
  )
    return 'quota';
  if (
    /unauthenticated|unauthorized|not logged in|authenticati\w+ (?:is )?(?:failed|required)|please (?:sign|log) in|login required|run .?agy login|401\b|invalid.grant/i.test(
      text,
    )
  )
    return 'auth';
  if (
    /(?:permission|access) (?:to .{0,128})?(?:denied|required)|not allowed|soft.denied|tool.{0,80}denied/i.test(
      text,
    )
  )
    return 'denied';
  if (
    /network|timed out|unreachable|failed to connect|fetch failed|connection (?:refused|reset)|ENOTFOUND|EAI_AGAIN|stream disconnected/i.test(
      text,
    )
  )
    return 'network';
  if (
    /unknown flag|unexpected argument|unknown option|unknown feature|invalid value|failed to parse settings/i.test(
      text,
    )
  )
    return 'incompatible';
  return 'unavailable';
}
function json(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw problem('invalid');
  }
}
function modelName(v) {
  return typeof v === 'string' && /^[a-z0-9 ._:/+-]{1,80}$/i.test(v) ? v : '';
}

export function readResult(id, { code, out, err }) {
  if (code !== 0) throw problem(classify(err + '\n' + out));
  if (classify(err) === 'denied') throw problem('denied');
  const events = out
    .split(/\r?\n/)
    .filter((s) => s.trim())
    .map(json);
  if (id === 'codex') {
    if (
      events.some((e) =>
        ['command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call'].includes(
          e.item?.type,
        ),
      )
    )
      throw problem('denied');
    if (
      events.at(-1)?.type !== 'turn.completed' ||
      events.some((e) => e.type === 'turn.failed' || e.type === 'error')
    )
      throw problem(classify(err + '\n' + out));
    const answer = events.findLast(
      (e) => e.type === 'item.completed' && e.item?.type === 'agent_message',
    );
    if (!answer) throw problem('invalid');
    return { value: json(answer.item.text), model: modelName(events.find((e) => e.model)?.model) };
  }
  const init = events.find((e) => e.event === 'init')?.init;
  if (
    init?.permission_mode === 'always-proceed' ||
    events.some((e) => e.step_update?.step_type === 'tool' || e.step_update?.tool_info)
  )
    throw problem('denied');
  const results = events.filter((e) => e.event === 'result');
  if (results.length !== 1 || results[0] !== events.at(-1)) throw problem('invalid');
  const reply = results[0].result;
  if (reply?.status !== 'SUCCESS' || reply.error) throw problem(classify(err + '\n' + out));
  if (!reply.structured_output) throw problem('invalid');
  return { value: reply.structured_output, model: modelName(reply.model ?? init?.model) };
}

export function invocation(id, prompt, schemaPath) {
  if (id === 'codex') {
    return {
      args: [
        'exec',
        '--ephemeral',
        '--ignore-user-config',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '-c',
        'approval_policy="never"',
        '-c',
        'web_search="disabled"',
        ...['apps', 'plugins', 'hooks', 'shell_tool', 'multi_agent', 'shell_snapshot'].flatMap(
          (name) => ['--disable', name],
        ),
        '--output-schema',
        schemaPath,
        '--json',
        '-',
      ],
      input: prompt,
    };
  }
  if (id !== 'antigravity') throw problem('missing');
  return {
    args: [
      '--no-server',
      '--sandbox',
      '--disable-slash-commands',
      '--settings',
      JSON.stringify(settings),
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--json-schema',
      schemaPath,
    ],
    input: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n',
  };
}

async function isolated(work) {
  const cwd = await mkdtemp(join(tmpdir(), 'reachbot-ai-'));
  try {
    return await work(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function detectEngines(only) {
  return Object.fromEntries(
    await Promise.all(
      [...commands].map(async ([id, cmd]) => {
        if (only && only !== id) return [id, { installed: false, version: '' }];
        try {
          const { code, out } = await isolated((cwd) =>
            runChild(cmd, ['--version'], '', { cwd, timeoutMs: 8000 }),
          );
          if (code === 0)
            return [id, { installed: true, version: out.match(/\d+\.\d+\.\d+/)?.[0] ?? '' }];
        } catch {}
        return [id, { installed: false, version: '' }];
      }),
    ),
  );
}

export async function execute(id, { prompt, schema }, { signal, timeoutMs = 180_000 } = {}) {
  if (!validEngine(id)) throw problem('missing');
  return isolated(async (cwd) => {
    const schemaPath = join(cwd, 'result.schema.json');
    await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600, flag: 'wx' });
    const { args, input } = invocation(id, prompt, schemaPath);
    const result = await runChild(commands.get(id), args, input, { cwd, signal, timeoutMs });
    return readResult(id, result);
  });
}

// One workbench owns all product dispatchers. A task keeps the engine recorded
// in agent_tasks when it was submitted, even if this setting changes later.
export class EnginePreference {
  constructor(store, { engine, defaultEngine = 'codex', detect = detectEngines } = {}) {
    this.store = store;
    this.detect = detect;
    this.dispatchers = new Set();
    store.db.exec(`CREATE TABLE IF NOT EXISTS workbench_engine (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      id TEXT NOT NULL CHECK(id IN ('codex', 'antigravity')),
      version INTEGER NOT NULL
    )`);
    const saved = store.db.prepare('SELECT id, version FROM workbench_engine WHERE singleton = 1').get();
    this.current = { id: engine ?? saved?.id ?? defaultEngine, version: saved?.version ?? 1 };
  }

  attach(dispatcher) {
    dispatcher.engine = this.current.id;
    this.dispatchers.add(dispatcher);
  }

  async update(body, productStore) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).sort().join(' ') !== 'expectedVersion id' || !validEngine(body.id) ||
        !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) {
      fail('BODY_INVALID', '请核对 AI 驱动。');
    }
    const { id, expectedVersion } = body;
    const check = () => {
      productStore.assertProject();
      this.store.assertProject();
      if (expectedVersion !== this.current.version) {
        fail('ENGINE_CONFLICT', '其他窗口已更改 AI 驱动，请重新核对。', 409);
      }
    };
    check();
    if (id === this.current.id) return this.current;

    // Only run the version probe. No model prompt or credentials are sent.
    const installed = await this.detect(id);
    if (!installed[id]?.installed) fail('ENGINE_UNAVAILABLE', '请先安装所选驱动，并确认本机可以运行。', 409);

    const next = { id, version: expectedVersion + 1 };
    this.store.transaction(() => {
      check();
      this.store.db.prepare('INSERT OR REPLACE INTO workbench_engine VALUES(1, ?, ?)').run(id, next.version);
    });
    this.current = next;
    for (const dispatcher of this.dispatchers) dispatcher.engine = id;
    return next;
  }
}
