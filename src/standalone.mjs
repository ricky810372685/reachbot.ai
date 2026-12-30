import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { detectEngines, validEngine } from './engine.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
class LaunchError extends Error {}
function unsafe() {
  throw new LaunchError('请选择仓库外的独立私有数据目录，不要指向已有项目。');
}

function acquire(parent) {
  if (!isAbsolute(parent)) unsafe();
  const dir = resolve(parent, 'workbench');
  for (let path = dir; ; path = dirname(path)) {
    if (existsSync(path)) {
      for (let p = realpathSync(path); ; p = dirname(p)) {
        if (existsSync(join(p, '.git')) || p === resolve(projectRoot)) unsafe();
        if (p === dirname(p)) break;
      }
      break;
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid()) unsafe();
  const names = readdirSync(dir);
  const marker = join(dir, 'workspace.id');
  if (names.length === 0) {
    writeFileSync(marker, 'reachbot-ai-' + randomUUID(), { flag: 'wx', mode: 0o600 });
  } else {
    if (!names.includes('workspace.id')) unsafe();
    for (const name of names) {
      const item = lstatSync(join(dir, name));
      if (!item.isFile() || item.uid !== process.getuid() || item.nlink !== 1) unsafe();
    }
  }
  const projectId = readFileSync(marker, 'utf8');
  if (!/^reachbot-ai-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(projectId)) unsafe();
  // The OS releases this independent SQLite lock even after an unclean exit.
  const lock = new DatabaseSync(join(dir, 'scheduler.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (error.errcode === 5) throw new LaunchError('此工作台已在运行，请在设置中切换 AI 驱动。');
    throw error;
  }
  return { projectId, dataPath: join(dir, 'state.sqlite'), release: () => lock.close() };
}

// Supply the launch identity expected by the original, unmodified web client.
function entry(app, projectId) {
  const { server, handle } = app;
  server.removeListener('request', handle);
  server.on('request', (req, res) => {
    const host = '127.0.0.1:' + server.address().port;
    const home = req.method === 'GET' && req.url.split('?')[0] === '/';
    const headers = req.headers;
    const navigation = home && headers['sec-fetch-mode'] === 'navigate' && headers['sec-fetch-dest'] === 'document';
    if (headers.host !== host || (headers.origin && headers.origin !== 'http://' + host) ||
        (headers['sec-fetch-site'] === 'cross-site' && !navigation)) {
      res.writeHead(403).end();
      return;
    }
    if (home) {
      const params = new URL(req.url, 'http://' + host).searchParams;
      if (!params.has('projectId')) {
        params.set('projectId', projectId);
        res.writeHead(302, { location: '/?' + params, 'cache-control': 'no-store' }).end();
        return;
      }
    }
    return handle(req, res);
  });
}

export async function startWorkbench(createApp, { parent = join(homedir(), '.reachbot-ai'), engine, defaultEngine = 'codex', port = 4318 } = {}) {
  if (!validEngine(engine ?? defaultEngine)) throw new LaunchError('请选择 codex 或 antigravity。');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new LaunchError('请检查 REACHBOT_PORT。');
  const { projectId, dataPath, release } = acquire(parent);
  let app, closing;
  const close = () => closing ??= (async () => {
    try { await app?.close(); } finally { release(); }
  })();
  try {
    app = createApp({ projectRoot, projectId, dataPath, port, mahOptions: { engine, defaultEngine } });
    entry(app, projectId);
    let onError;
    const failed = new Promise((_, reject) => {
      onError = reject;
      app.server.once('error', onError);
    });
    const address = await Promise.race([app.listen(), failed]);
    app.server.off('error', onError);
    return { app, projectId, url: 'http://127.0.0.1:' + address.port + '/', close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function launch(createApp) {
  try {
    const selected = process.argv[2] || process.env.REACHBOT_ENGINE;
    if (selected && !validEngine(selected)) throw new LaunchError('请选择 codex 或 antigravity。');
    const available = await detectEngines(selected);
    const defaultEngine = available.codex.installed || !available.antigravity.installed ? 'codex' : 'antigravity';
    const run = await startWorkbench(createApp, {
      parent: process.env.REACHBOT_DATA_DIR, engine: selected || undefined, defaultEngine,
      port: Number(process.env.REACHBOT_PORT ?? 4318),
    });
    const engine = run.app.dispatch.engine;
    if (!available[engine].installed) console.warn('未检测到所选引擎，请安装并登录 ' + (engine === 'codex' ? 'codex' : 'agy') + ' 后使用 AI 任务。');
    console.log('ReachBot (' + engine + ') ' + run.url);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
      run.close().then(() => process.exit(0), () => process.exit(1));
    });
  } catch (error) {
    console.error(error instanceof LaunchError ? error.message : error.code === 'EADDRINUSE'
      ? '端口已被占用，请检查正在运行的工作台或更改 REACHBOT_PORT。'
      : '暂时无法启动，请核实运行环境和私有数据目录。');
    process.exitCode = 1;
  }
}
