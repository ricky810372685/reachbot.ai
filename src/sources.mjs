// Website extraction and news parsing adapted from ReachBot. Copyright (c) 2026 JessicJ, MIT.
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

const LIMIT = 2 * 1024 * 1024;
const markets = {
  US: { hl: 'en-US', gl: 'US', ceid: 'US:en' },
  GB: { hl: 'en-GB', gl: 'GB', ceid: 'GB:en' },
  JP: { hl: 'ja', gl: 'JP', ceid: 'JP:ja' },
  CN: { hl: 'zh-CN', gl: 'CN', ceid: 'CN:zh-Hans' },
  FR: { hl: 'fr', gl: 'FR', ceid: 'FR:fr' },
  DE: { hl: 'de', gl: 'DE', ceid: 'DE:de' },
};
const failure = (message, code = 'SOURCE_UNAVAILABLE') => Object.assign(new Error(message), { code });
function check(signal) {
  if (signal?.aborted) throw signal.reason ?? failure('操作已取消。', 'CANCELLED');
}
export function outlet(channel) {
  return new URL(channel.url).hostname.replace(/^www\./, '');
}
export function normalizeUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw failure('请填写完整的公开网页地址。', 'SOURCE_INVALID');
  }
  const host = url.hostname;
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    !host.includes('.') ||
    host.endsWith('.') ||
    isIP(host.replace(/^\[|\]$/g, '')) ||
    /\.(localhost|local|internal|test|invalid|onion)$/i.test(host)
  )
    throw failure('请填写可访问的公开网页地址。', 'SOURCE_INVALID');
  url.hash = '';
  return url.href;
}
export function publicAddress(address) {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 2 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (isIP(address) === 6) {
    if (address.includes('.') || address.includes('%')) return false;
    const parts = address.toLowerCase().split('::'),
      left = parts[0] ? parts[0].split(':') : [],
      right = parts[1] ? parts[1].split(':') : [];
    const groups =
      parts.length === 1
        ? left
        : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
    const value = groups.reduce((n, g) => (n << 16n) + BigInt(parseInt(g, 16)), 0n),
      prefix = (start, bits) => value >> BigInt(128 - bits) === start >> BigInt(128 - bits);
    return (
      prefix(0x20000000000000000000000000000000n, 3) &&
      !prefix(0x20010000000000000000000000000000n, 23) &&
      !prefix(0x20010db8000000000000000000000000n, 32) &&
      !prefix(0x20020000000000000000000000000000n, 16) &&
      !prefix(0x3fff0000000000000000000000000000n, 20)
    );
  }
  return false;
}
function decode(value) {
  return value
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_, key) => {
      const names = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
      if (key[0] !== '#') return names[key.toLowerCase()];
      const n = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}
const plain = (html) =>
  decode(html.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
export function extractPage(html) {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  const title = plain(cleaned.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] ?? '').slice(0, 300);
  let description = '';
  for (const tag of cleaned.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = {};
    for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))
      attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4];
    if (
      (attrs.name ?? attrs.property ?? '').toLowerCase() === 'description' ||
      attrs.property === 'og:description'
    ) {
      description = decode(attrs.content ?? '').slice(0, 2000);
      if (attrs.name === 'description') break;
    }
  }
  const text = plain(cleaned.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i)?.[1] ?? cleaned).slice(
    0,
    20000,
  );
  if (!text) throw failure('网页没有可提取的文字，请检查网址或稍后重试。');
  return { title, description, text };
}
async function timedLookup(host, { signal, deadline, resolver }) {
  check(signal);
  let timer, onAbort;
  try {
    return await Promise.race([
      resolver(host, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(failure('网页读取超时。')), Math.max(1, deadline - Date.now()));
        onAbort = () => reject(signal.reason ?? failure('操作已取消。', 'CANCELLED'));
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
function requestText(url, addresses, { signal, deadline, request, types, maxBytes = LIMIT }) {
  check(signal);
  const address = addresses.find((a) => a.family === 4) ?? addresses[0];
  return new Promise((resolve, reject) => {
    const client = request ?? (url.protocol === 'https:' ? httpsRequest : httpRequest);
    const req = client(
      url,
      {
        method: 'GET',
        agent: false,
        headers: {
          accept: types.join(', '),
          'accept-encoding': 'identity',
          'user-agent': 'ReachBot.ai/0.1 public-source-reader',
        },
        lookup: (_host, opts, cb) =>
          opts?.all ? cb(null, [address]) : cb(null, address.address, address.family),
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.destroy();
          resolve({ redirect: res.headers.location });
          return;
        }
        const type = (res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (
          res.statusCode !== 200 ||
          !types.includes(type) ||
          (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') ||
          Number(res.headers['content-length']) > maxBytes
        ) {
          res.destroy();
          reject(failure('网页暂时无法读取，请稍后重试。'));
          return;
        }
        let size = 0,
          ended = false;
        const chunks = [];
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) res.destroy(failure('网页内容过大。'));
          else chunks.push(chunk);
        });
        res.on('aborted', () => reject(failure('网页读取中断。')));
        res.on('error', reject);
        res.on('close', () => {
          if (!ended) reject(failure('网页读取中断。'));
        });
        res.on('end', () => {
          ended = true;
          resolve({ text: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    const timer = setTimeout(
      () => req.destroy(failure('网页读取超时。')),
      Math.max(1, deadline - Date.now()),
    );
    const onAbort = () => req.destroy(signal.reason ?? failure('操作已取消。', 'CANCELLED'));
    signal?.addEventListener('abort', onAbort, { once: true });
    req.once('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    });
    req.once('error', reject);
    req.end();
  });
}
async function addressesFor(host, opts) {
  let addresses = await timedLookup(host, opts);
  // A system proxy may synthesize only benchmark-range DNS addresses. Resolve that
  // case using one fixed public resolver and still pin and validate the answer.
  if (addresses.length && addresses.every(({ address }) => /^198\.(18|19)\./.test(address))) {
    const resolverUrl = new URL('https://cloudflare-dns.com/dns-query');
    resolverUrl.search = new URLSearchParams({ name: host, type: 'A' }).toString();
    const response = await requestText(resolverUrl, [{ address: '1.1.1.1', family: 4 }], {
      ...opts,
      request: opts.dohRequest,
      types: ['application/dns-json'],
      maxBytes: 16384,
    });
    const body = JSON.parse(response.text ?? '{}');
    addresses =
      body.Status === 0
        ? (body.Answer ?? []).filter((a) => a.type === 1).map((a) => ({ address: a.data, family: 4 }))
        : [];
  }
  if (!addresses.length || addresses.length > 32 || addresses.some((a) => !publicAddress(a.address)))
    throw failure('网页地址无法安全访问，请使用公开官网。', 'SOURCE_INVALID');
  return addresses;
}
// Retry one failed read only for transient network errors. Every attempt
// resolves and pins the destination again within one time budget.
async function readPublic(value, options) {
  const timeoutMs = Math.min(30000, options.timeoutMs ?? 20000);
  const deadline = Date.now() + timeoutMs;
  try {
    return await readAttempt(value, options);
  } catch (error) {
    const remaining = deadline - Date.now();
    if (
      options.signal?.aborted ||
      remaining < 500 ||
      !['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE'].includes(
        error.code,
      )
    )
      throw error;
    return readAttempt(value, { ...options, timeoutMs: remaining });
  }
}
async function readAttempt(
  value,
  {
    signal,
    lookup: resolver = lookup,
    request,
    dohRequest,
    timeoutMs = 20000,
    types,
    redirectAllowed,
  } = {},
) {
  const initial = new URL(normalizeUrl(value)),
    deadline = Date.now() + Math.min(30000, timeoutMs);
  let current = initial;
  for (let hop = 0; hop < 4; hop++) {
    check(signal);
    const opts = { signal, deadline, resolver, request, dohRequest, types };
    const addresses = await addressesFor(current.hostname, opts);
    check(signal);
    const response = await requestText(current, addresses, opts);
    if (response.text !== undefined) return { url: current.href, text: response.text };
    if (!response.redirect) throw failure('网页跳转无效。');
    const next = new URL(normalizeUrl(new URL(response.redirect, current).href));
    if ((current.protocol === 'https:' && next.protocol !== 'https:') || !redirectAllowed(initial, next))
      throw failure('网页跳转到其他站点，请直接使用目标官网地址。', 'SOURCE_INVALID');
    current = next;
  }
  throw failure('网页跳转次数过多。');
}
export async function collectWebsite(url, options = {}) {
  const result = await readPublic(url, {
    ...options,
    types: ['text/html', 'application/xhtml+xml'],
    redirectAllowed: (initial, next) =>
      initial.hostname.replace(/^www\./, '') === next.hostname.replace(/^www\./, ''),
  });
  return { url: result.url, ...extractPage(result.text) };
}
export function readNews(xml) {
  if (!xml.includes('<rss') || !xml.includes('</rss>'))
    throw failure('新闻检索暂时不可用，请稍后重试。');
  const sources = new Map();
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const source = item.match(/<source\s+url="([^"]+)">([^<]+)<\/source>/),
      title = decode(item.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? '').trim();
    try {
      const site = new URL(normalizeUrl(decode(source?.[1] ?? ''))),
        article = new URL(normalizeUrl(decode(item.match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? '')));
      if (
        site.protocol !== 'https:' ||
        article.protocol !== 'https:' ||
        article.hostname !== 'news.google.com' ||
        !title
      )
        continue;
      const host = site.hostname.replace(/^www\./, '');
      if (!sources.has(host))
        sources.set(host, {
          name: decode(source[2]).trim().slice(0, 160),
          url: site.origin,
          title: title.slice(0, 500),
          sourceUrl: article.href,
        });
    } catch {}
  }
  return [...sources.values()].slice(0, 10);
}
export async function searchNews(query, market, options = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 300 || !markets[market])
    throw failure('请检查检索词和目标市场。', 'SOURCE_INVALID');
  const url =
    'https://news.google.com/rss/search?' + new URLSearchParams({ q: query, ...markets[market] });
  const result = await readPublic(url, {
    ...options,
    types: ['application/rss+xml', 'application/xml', 'text/xml'],
    redirectAllowed: (_initial, next) =>
      next.origin === 'https://news.google.com' && next.pathname.startsWith('/rss/'),
  });
  return readNews(result.text);
}
