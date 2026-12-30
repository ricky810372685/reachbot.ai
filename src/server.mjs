import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Store } from './store.mjs';
import { Workbench, PublicError } from './workbench.mjs';
import { detectEngines } from './engine.mjs';
import { Operations } from './operations.mjs';

const publicFiles = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
]);
async function body(req) {
  const parts = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 65536) throw new PublicError('提交的数据过长。', 413);
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new PublicError('请检查提交内容。');
  }
}

export async function start({
  port = 4318,
  dir,
  io,
  engines,
  clock = Date.now,
  mailMode = 'simulation',
  transport,
  automatic = true,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('BAD_PORT');
  const token = randomBytes(32).toString('hex');
  const tools = engines ?? (await detectEngines());
  const app = new Workbench(new Store(dir), tools, { ...io, clock });
  let operations;
  try {
    operations = new Operations({ app, clock, mailMode, transport });
  } catch (error) {
    await app.close();
    throw error;
  }
  let origin;
  const server = createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; img-src 'self' data:",
    );
    try {
      // A link from another site may open only the public HTML shell in a tab.
      // Keep the host and origin checks for all requests, including this one.
      const homeNavigation =
        req.method === 'GET' &&
        req.url === '/' &&
        req.headers['sec-fetch-mode'] === 'navigate' &&
        req.headers['sec-fetch-dest'] === 'document';
      if (
        !origin ||
        'http://' + req.headers.host !== origin ||
        (req.headers.origin && req.headers.origin !== origin) ||
        (req.headers['sec-fetch-site'] === 'cross-site' && !homeNavigation)
      )
        throw new PublicError('请使用本机工作台地址。', 403);
      if (req.method === 'GET' && publicFiles.has(req.url)) {
        const [file, type] = publicFiles.get(req.url);
        const bytes = await readFile(new URL('../public/' + file, import.meta.url));
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        return res.end(bytes);
      }
      let extra;
      if (req.method === 'POST' && /^\/api\/[a-z]+$/.test(req.url)) {
        if (
          req.headers.origin !== origin ||
          req.headers['x-reachbot-token'] !== token ||
          req.headers['content-type']?.split(';')[0].trim() !== 'application/json'
        )
          throw new PublicError('页面已失效，请刷新工作台后重试。', 403);
        extra = await operations.dispatch(req.url.slice(5), await body(req));
      } else if (req.url !== '/api/state' || req.method !== 'GET')
        throw new PublicError('未找到页面。', 404);
      send(200, { token, ...operations.state(), ...extra });
    } catch (err) {
      if (err instanceof PublicError) send(err.status, { error: err.message });
      else send(500, { error: '暂时无法完成，请刷新后重试。' });
    }
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    origin = 'http://127.0.0.1:' + server.address().port;
    if (automatic) operations.start();
    return {
      origin,
      operations,
      app,
      close: async () => {
        const closed = new Promise((resolve) => server.close(resolve));
        await operations.close();
        await closed;
        await app.close();
      },
    };
  } catch (error) {
    await operations.close();
    await app.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const instance = await start({
      port: Number(process.env.REACHBOT_PORT || '4318'),
      mailMode: process.env.REACHBOT_MAIL_MODE || 'simulation',
    });
    console.log('ReachBot.ai  ' + instance.origin);
    let closing = false;
    const stop = async () => {
      if (!closing) {
        closing = true;
        await instance.close();
      }
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (err) {
    if (err.code === 'EADDRINUSE') console.error('端口已被占用，请通过 REACHBOT_PORT 选择新版端口。');
    else if (err.message === 'BAD_PORT') console.error('请检查新版端口设置。');
    else console.error('无法启动。请确认数据目录为本应用独用的私有目录，且工作台没有重复启动。');
    process.exitCode = 1;
  }
}
