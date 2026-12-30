import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, lstat, realpath, open, mkdir, mkdtemp, chmod, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const scopes = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
];
const api = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const tokenUrl = 'https://oauth2.googleapis.com/token';
const messages = {
  auth: '请连接或重新授权 Gmail。',
  client: '请配置独立的 Google 桌面应用客户端文件。',
  unavailable: '暂时无法访问 Gmail，请稍后核实。',
  keychain: '无法访问新版 Gmail 钥匙串，请检查本机权限。',
  invalid: '请核对邮箱、邮件和线程信息。',
  busy: 'Gmail 授权正在进行。',
  expired: 'Gmail 授权已过期，请重新连接。',
  cancelled: 'Gmail 授权已取消。',
};
function fail(code) {
  throw Object.assign(new Error(messages[code] ?? messages.unavailable), {
    code: 'GMAIL_' + code.toUpperCase(),
    status: 409,
  });
}
const digest = (s) => createHash('sha256').update(s).digest('hex');
const email = (value) =>
  typeof value === 'string' &&
  value.length < 255 &&
  /^[a-zA-Z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\.[a-zA-Z]{2,63}$/.test(
    value,
  ) &&
  !/[\s<>\r\n]/.test(value);
const address = (value) => {
  if (!email(value)) fail('invalid');
  return value.toLowerCase();
};
const identifier = (value) => {
  if (typeof value !== 'string' || !/^[-a-zA-Z0-9_]{1,200}$/.test(value)) fail('invalid');
  return value;
};
const message = (value) => {
  if (typeof value !== 'string' || value.length > 300 || !/^<[^<>\s@]+@[^<>\s@]+>$/.test(value))
    fail('invalid');
  return value;
};
const oneLine = (value) =>
  typeof value === 'string' && value.trim() && !/[\r\n\x00-\x1f\x7f]/.test(value);
function headers(m) {
  const result = {};
  for (const h of m?.payload?.headers ?? []) {
    if (typeof h.name === 'string' && typeof h.value === 'string') {
      const k = h.name.toLowerCase();
      if (result[k] !== undefined) result[k] += ', ' + h.value;
      else result[k] = h.value;
    }
  }
  return result;
}
function from(value) {
  // Do not reconcile a multi-recipient header with a single approved address.
  const match = value?.match(/^[^<>,@\r\n]*<([^<>]+)>$/);
  try {
    return address(match?.[1] ?? value);
  } catch {
    return '';
  }
}
function clientConfig(value) {
  const c = value?.installed;
  if (
    !c ||
    typeof c.client_id !== 'string' ||
    !c.client_id.endsWith('.apps.googleusercontent.com') ||
    c.client_id.length > 500 ||
    typeof c.client_secret !== 'string' ||
    !c.client_secret ||
    c.client_secret.length > 500 ||
    c.auth_uri !== 'https://accounts.google.com/o/oauth2/auth' ||
    c.token_uri !== tokenUrl
  )
    fail('client');
  return { id: c.client_id, secret: c.client_secret };
}
async function loadClient() {
  const file = process.env.REACHBOT_GOOGLE_CLIENT_FILE;
  if (!file || !file.startsWith('/')) fail('client');
  const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
  if (resolve(file).startsWith(root + sep)) fail('client');
  try {
    const path = await realpath(file);
    if (path.startsWith(root + sep)) fail('client');
    const info = await lstat(file);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size > 16384 ||
      (process.platform !== 'win32' && (info.uid !== process.getuid() || info.mode & 0o077))
    )
      fail('client');
    const handle = await open(file, 'r');
    try {
      const actual = await handle.stat();
      if (actual.ino !== info.ino || actual.dev !== info.dev) fail('client');
      return clientConfig(JSON.parse(await handle.readFile('utf8')));
    } finally {
      await handle.close();
    }
  } catch {
    fail('client');
  }
}
async function processJson(command, args, input, allowEmpty = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], shell: false });
    let text = '',
      bad = false;
    const timer = setTimeout(() => {
      bad = true;
      child.kill('SIGKILL');
    }, 120000);
    child.stdout.setEncoding('utf8').on('data', (s) => {
      text += s;
      if (text.length > 131072) {
        bad = true;
        child.kill('SIGKILL');
      }
    });
    child.stdin.on('error', () => {});
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('keychain'));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (bad || code !== 0) return reject(new Error('keychain'));
      try {
        resolve(allowEmpty && !text.trim() ? {} : JSON.parse(text));
      } catch {
        reject(new Error('keychain'));
      }
    });
    child.stdin.end(input);
  });
}
let helperPromise;
async function helper() {
  if (process.platform !== 'darwin') fail('keychain');
  const source = fileURLToPath(new URL('./keychain.swift', import.meta.url));
  const root = join(homedir(), 'Library', 'Caches', 'ReachBotAI-Gmail');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const safe = async (path, dir) => {
    const s = await lstat(path);
    if ((dir ? !s.isDirectory() : !s.isFile()) || s.uid !== process.getuid() || s.mode & 0o077)
      fail('keychain');
  };
  await safe(root, true);
  const hash = digest(await readFile(source)),
    target = join(root, process.arch + '-' + hash);
  try {
    await safe(target, true);
  } catch {
    const tmp = await mkdtemp(join(root, 'build-'));
    try {
      await processJson(
        '/usr/bin/xcrun',
        ['swiftc', source, '-module-cache-path', join(tmp, 'modules'), '-o', join(tmp, 'keychain')],
        '',
        true,
      );
      await chmod(join(tmp, 'keychain'), 0o700);
      await rename(tmp, target).catch(async () => {
        await safe(target, true);
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
  await safe(target, true);
  const binary = join(target, 'keychain');
  await safe(binary, false);
  return binary;
}
function keychain(workspace) {
  return {
    async action(operation, value) {
      try {
        const binary = await (helperPromise ??= helper());
        const result = await processJson(
          binary,
          [],
          JSON.stringify({
            operation,
            account: workspace,
            ...(value === undefined ? {} : { value: JSON.stringify(value) }),
          }),
        );
        if (!result.ok) fail('keychain');
        return result.missing ? null : result.value ? JSON.parse(result.value) : null;
      } catch {
        helperPromise = null;
        fail('keychain');
      }
    },
    read() {
      return this.action('read');
    },
    write(v) {
      return this.action('write', v);
    },
    remove() {
      return this.action('remove');
    },
  };
}
function encodedSubject(value) {
  const parts = [];
  let chunk = '';
  for (const c of value) {
    if (Buffer.byteLength(chunk + c) > 36) {
      parts.push(chunk);
      chunk = '';
    }
    chunk += c;
  }
  if (chunk) parts.push(chunk);
  return parts.map((s) => '=?UTF-8?B?' + Buffer.from(s).toString('base64') + '?=').join('\r\n ');
}
export function mime({ account, to, subject, body, messageId, inReplyTo }) {
  address(account);
  address(to);
  message(messageId);
  if (
    !oneLine(subject) ||
    subject.length > 300 ||
    typeof body !== 'string' ||
    !body.trim() ||
    body.length > 10000
  )
    fail('invalid');
  if (inReplyTo) message(inReplyTo);
  const text = [
    'From: ' + account,
    'To: ' + to,
    'Subject: ' + encodedSubject(subject),
    'Message-ID: ' + messageId,
    ...(inReplyTo ? ['In-Reply-To: ' + inReplyTo, 'References: ' + inReplyTo] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(body.replace(/\r?\n/g, '\r\n'))
      .toString('base64')
      .match(/.{1,76}/g)
      .join('\r\n'),
    '',
  ].join('\r\n');
  return Buffer.from(text).toString('base64url');
}

export class Gmail {
  constructor({
    workspace,
    fetch: fetcher = globalThis.fetch,
    vault,
    loadClient: loader = loadClient,
    clock = Date.now,
    timeoutMs = 180000,
  } = {}) {
    if (typeof workspace !== 'string' || !/^[-a-zA-Z0-9_]{1,200}$/.test(workspace)) fail('invalid');
    this.fetch = fetcher;
    this.vault = vault ?? keychain(workspace);
    this.loadClient = loader;
    this.clock = clock;
    this.timeoutMs = timeoutMs;
    this.account = '';
    this.error = '';
    this.pending = null;
    this.starting = false;
    this.exchanging = false;
    this.access = null;
    this.client = null;
    this.generation = 0;
    this.secretWrite = Promise.resolve();
  }
  state() {
    return {
      connected: Boolean(this.account),
      account: this.account,
      authorizing: Boolean(this.pending || this.starting || this.exchanging),
      error: this.error,
    };
  }
  async response(url, options = {}) {
    const generation = this.generation;
    let res;
    try {
      res = await this.fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20000) });
    } catch {
      fail('unavailable');
    }
    if (!res.ok) {
      if ([400, 401, 403].includes(res.status)) {
        if (generation === this.generation) {
          this.account = '';
          this.access = null;
          this.error = messages.auth;
        }
        fail('auth');
      }
      fail('unavailable');
    }
    try {
      const value = await res.text();
      if (value.length > 2_000_000) fail('unavailable');
      return JSON.parse(value);
    } catch {
      fail('unavailable');
    }
  }
  async token(grant) {
    const value = await this.response(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.client.id,
        client_secret: this.client.secret,
        ...grant,
      }),
    });
    if (
      typeof value.access_token !== 'string' ||
      !value.access_token ||
      value.access_token.length > 16384 ||
      !Number.isFinite(value.expires_in) ||
      value.expires_in < 1
    )
      fail('auth');
    if (
      (value.scope !== undefined &&
        (typeof value.scope !== 'string' || !scopes.every((s) => value.scope.split(' ').includes(s)))) ||
      (grant.grant_type === 'authorization_code' && value.scope === undefined)
    )
      fail('auth');
    return value;
  }
  async profile(token) {
    const p = await this.response(api + 'profile', { headers: { authorization: 'Bearer ' + token } });
    return address(p.emailAddress);
  }
  check(g) {
    if (g !== this.generation) fail('auth');
  }
  async save(value, g) {
    const task = this.secretWrite
      .catch(() => {})
      .then(async () => {
        this.check(g);
        await this.vault.write(value);
        this.check(g);
      });
    this.secretWrite = task.catch(() => {});
    return task;
  }
  cache(token, account) {
    this.account = account;
    this.access = { token: token.access_token, expires: this.clock() + token.expires_in * 1000 };
    this.error = '';
  }
  async connect() {
    if (this.state().authorizing) fail('busy');
    const g = ++this.generation;
    this.starting = true;
    this.error = '';
    try {
      this.client = await this.loadClient();
      this.check(g);
      await this.secretWrite;
      const prior = await this.vault.read();
      this.check(g);
      if (prior?.clientId === this.client.id && prior.refreshToken && email(prior.account)) {
        let token;
        try {
          token = await this.token({
            refresh_token: prior.refreshToken,
            grant_type: 'refresh_token',
          });
        } catch (e) {
          this.check(g);
          if (e.code !== 'GMAIL_AUTH') throw e;
          // An explicit Connect can recover a revoked grant. Retain the saved
          // credential until a new grant has successfully replaced it.
          return await this.authorize(g);
        }
        this.check(g);
        const account = await this.profile(token.access_token);
        this.check(g);
        if (account !== address(prior.account)) fail('auth');
        if (token.refresh_token) await this.save({ ...prior, refreshToken: token.refresh_token }, g);
        this.check(g);
        this.cache(token, account);
        return '';
      }
      return await this.authorize(g);
    } catch (e) {
      if (g === this.generation) {
        this.error = e.code?.startsWith('GMAIL_') ? e.message : messages.keychain;
        this.account = '';
        this.access = null;
      }
      throw e.code?.startsWith('GMAIL_')
        ? e
        : Object.assign(new Error(messages.keychain), { code: 'GMAIL_KEYCHAIN', status: 409 });
    } finally {
      if (g === this.generation) this.starting = false;
    }
  }
  async authorize(g) {
    const state = randomBytes(32).toString('base64url'),
      verifier = randomBytes(32).toString('base64url');
    const listener = createServer(async (req, res) => {
      const reply = (code, text) => {
        res.writeHead(code, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
        });
        res.end(text);
      };
      if (
        this.pending?.server !== listener ||
        req.method !== 'GET' ||
        req.headers.host !== `127.0.0.1:${listener.address()?.port}` ||
        req.headers.origin ||
        req.url.length > 4096
      ) {
        reply(403, '授权请求无效。');
        return;
      }
      let params;
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname !== '/oauth/callback') throw Error();
        params = u.searchParams;
      } catch {
        reply(404, '未找到页面。');
        return;
      }
      if (params.get('state') !== state || params.getAll('state').length !== 1) {
        reply(403, '授权请求已失效。');
        return;
      }
      const redirect = this.pending.redirect;
      this.finishPending();
      if (params.has('error') || !params.get('code') || params.getAll('code').length !== 1) {
        this.error = messages.cancelled;
        reply(400, messages.cancelled);
        return;
      }
      this.exchanging = true;
      try {
        const token = await this.token({
          code: params.get('code'),
          code_verifier: verifier,
          redirect_uri: redirect,
          grant_type: 'authorization_code',
        });
        this.check(g);
        const account = await this.profile(token.access_token);
        this.check(g);
        if (typeof token.refresh_token !== 'string' || !token.refresh_token) fail('auth');
        await this.save({ clientId: this.client.id, account, refreshToken: token.refresh_token }, g);
        this.check(g);
        this.cache(token, account);
        reply(200, 'Gmail 已连接，请返回工作台。投递前仍需逐封确认。');
      } catch (e) {
        if (g === this.generation) {
          this.error = e.code?.startsWith('GMAIL_') ? e.message : messages.keychain;
          this.account = '';
          this.access = null;
        }
        reply(400, '授权未完成，请返回工作台重新连接。');
      } finally {
        if (g === this.generation) this.exchanging = false;
      }
    });
    try {
      await new Promise((yes, no) => {
        listener.once('error', no);
        listener.listen(0, '127.0.0.1', yes);
      });
      this.check(g);
    } catch {
      listener.close();
      fail('auth');
    }
    const redirect = `http://127.0.0.1:${listener.address().port}/oauth/callback`;
    const timer = setTimeout(() => {
      if (this.pending?.server === listener) {
        this.finishPending();
        this.error = messages.expired;
      }
    }, this.timeoutMs);
    timer.unref();
    this.pending = { server: listener, timer, redirect };
    return (
      'https://accounts.google.com/o/oauth2/v2/auth?' +
      new URLSearchParams({
        client_id: this.client.id,
        redirect_uri: redirect,
        response_type: 'code',
        scope: scopes.join(' '),
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        access_type: 'offline',
        prompt: 'consent select_account',
      })
    );
  }
  finishPending() {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.server.close();
      this.pending = null;
    }
  }
  async authorized(expected) {
    const account = address(expected),
      g = this.generation;
    if (!this.account || this.account !== account) fail('auth');
    if (!this.access || this.access.expires <= this.clock() + 30000) {
      await this.secretWrite;
      const prior = await this.vault.read();
      this.check(g);
      if (
        prior?.clientId !== this.client?.id ||
        address(prior.account) !== account ||
        !prior.refreshToken
      )
        fail('auth');
      const token = await this.token({ refresh_token: prior.refreshToken, grant_type: 'refresh_token' });
      this.check(g);
      if (token.refresh_token) await this.save({ ...prior, refreshToken: token.refresh_token }, g);
      this.cache(token, account);
    }
    const access = this.access;
    const actual = await this.profile(access.token);
    this.check(g);
    if (actual !== account) {
      this.account = '';
      this.access = null;
      this.error = messages.auth;
      fail('auth');
    }
    if (this.account !== account) fail('auth');
    return { token: access.token, g };
  }
  async request(path, account, options = {}) {
    const { token, g } = await this.authorized(account);
    const result = await this.response(api + path, {
      ...options,
      headers: { authorization: 'Bearer ' + token, ...options.headers },
    });
    this.check(g);
    return result;
  }
  async send(input) {
    const { account, to, subject, body, messageId, threadId, inReplyTo, beforeSend } = input;
    if (Boolean(threadId) !== Boolean(inReplyTo) || typeof beforeSend !== 'function') fail('invalid');
    if (threadId) identifier(threadId);
    const raw = mime(input);
    const { token, g } = await this.authorized(account);
    this.check(g);
    const request = {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ raw, ...(threadId ? { threadId } : {}) }),
    };
    const approval = beforeSend();
    if (approval && typeof approval.then === 'function') {
      approval.catch(() => {});
      fail('invalid');
    }
    const result = await this.response(api + 'messages/send', request);
    this.check(g);
    identifier(result.id);
    identifier(result.threadId);
    return { id: result.id, threadId: result.threadId };
  }
  async lookup({ account, messageId, to, threadId }) {
    message(messageId);
    address(to);
    if (threadId) identifier(threadId);
    const query = {
      q: 'in:sent rfc822msgid:' + messageId.slice(1, -1),
      labelIds: 'SENT',
      maxResults: '100',
    };
    let page = '',
      found = null;
    for (let n = 0; n < 20; n++) {
      const result = await this.request(
        'messages?' + new URLSearchParams({ ...query, ...(page ? { pageToken: page } : {}) }),
        account,
      );
      if (result.messages !== undefined && !Array.isArray(result.messages)) fail('unavailable');
      for (const candidate of result.messages ?? []) {
        const id = identifier(candidate.id),
          metadata = await this.request(
            'messages/' +
              id +
              '?format=metadata&metadataHeaders=Message-ID&metadataHeaders=To&metadataHeaders=From',
            account,
          ),
          h = headers(metadata);
        if (
          metadata.id === id &&
          metadata.labelIds?.includes('SENT') &&
          h['message-id'] === messageId &&
          from(h.to) === address(to) &&
          from(h.from) === address(account) &&
          (!threadId || metadata.threadId === threadId)
        ) {
          const value = { id: identifier(metadata.id), threadId: identifier(metadata.threadId) };
          if (found && found.id !== value.id) fail('unavailable');
          found = value;
        }
      }
      if (!result.nextPageToken) return found;
      if (
        typeof result.nextPageToken !== 'string' ||
        result.nextPageToken.length > 1000 ||
        result.nextPageToken === page
      )
        fail('unavailable');
      page = result.nextPageToken;
    }
    fail('unavailable');
  }
  async thread({ account, threadId }) {
    identifier(threadId);
    const wanted = [
      'Message-ID',
      'From',
      'Auto-Submitted',
      'X-Autoreply',
      'X-Autorespond',
      'Precedence',
      'Content-Type',
    ];
    const result = await this.request(
      'threads/' +
        threadId +
        '?format=metadata&' +
        wanted.map((v) => 'metadataHeaders=' + encodeURIComponent(v)).join('&'),
      account,
    );
    if (result.id !== threadId || !Array.isArray(result.messages) || result.messages.length > 1000)
      fail('unavailable');
    return result.messages.map((m) => {
      const h = headers(m),
        own = m.labelIds?.includes('SENT') && from(h.from) === address(account);
      let kind = 'unknown';
      if (own) kind = 'own';
      else if (/multipart\/report/i.test(h['content-type'] ?? '')) kind = 'bounce';
      else if (
        (h['auto-submitted'] && h['auto-submitted'].toLowerCase() !== 'no') ||
        h['x-autoreply'] ||
        h['x-autorespond']
      )
        kind = 'auto';
      else if (from(h.from) && h['message-id']) kind = 'reply';
      const ms = Number(m.internalDate);
      if (!Number.isFinite(ms) || ms < 0) fail('unavailable');
      return {
        id: identifier(m.id),
        messageId:
          typeof h['message-id'] === 'string' && h['message-id'].length <= 300 ? h['message-id'] : '',
        kind,
        at: new Date(ms).toISOString(),
      };
    });
  }
  async disconnect() {
    this.close();
    const g = this.generation;
    const task = this.secretWrite
      .catch(() => {})
      .then(async () => {
        this.check(g);
        await this.vault.remove();
      });
    this.secretWrite = task.catch(() => {});
    await task;
    this.error = '';
  }
  close() {
    this.generation++;
    this.finishPending();
    this.account = '';
    this.access = null;
    this.starting = false;
    this.exchanging = false;
  }
}
