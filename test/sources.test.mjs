import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  normalizeUrl,
  publicAddress,
  extractPage,
  readNews,
  collectWebsite,
  searchNews,
} from '../src/sources.mjs';
const dns = async () => [{ address: '93.184.216.34', family: 4 }];
function transport(responses, observe = () => {}) {
  return (url, opts, cb) => {
    observe(url, opts);
    const req = new EventEmitter();
    let closed = false;
    req.end = () =>
      queueMicrotask(() => {
        if (closed) return;
        const row = responses.shift();
        const res = new PassThrough();
        res.statusCode = row.status ?? 200;
        res.headers = row.headers ?? { 'content-type': 'text/html' };
        cb(res);
        if (!res.destroyed) res.end(row.text ?? '');
        res.once('close', () => {
          closed = true;
          req.emit('close');
        });
      });
    req.destroy = (error) => {
      if (closed) return;
      closed = true;
      req.emit('error', error);
      req.emit('close');
    };
    return req;
  };
}
test('normalizes public links and rejects private, credential and port inputs', () => {
  assert.equal(normalizeUrl('https://example.com/a#fragment'), 'https://example.com/a');
  for (const url of [
    'http://localhost/',
    'http://127.0.0.1',
    'https://[::1]',
    'https://foo.local',
    'https://u:p@example.com',
    'file:///etc/passwd',
    'https://example.com:8080',
    'https://example.com.',
  ])
    assert.throws(() => normalizeUrl(url));
});
test('public IP policy excludes local, metadata, mapped, documentation and benchmark ranges', () => {
  for (const value of [
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '100.100.100.100',
    '192.168.1.1',
    '198.18.0.1',
    '203.0.113.1',
    '::1',
    '::ffff:7f00:1',
    '2002:7f00:1::',
    '2001:db8::1',
    'fe80::1',
  ])
    assert.equal(publicAddress(value), false, value);
  assert.equal(publicAddress('1.1.1.1'), true);
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
});
test('extracts facts as text while removing active markup', () => {
  const page = extractPage(
    '<html><title>A &amp; B</title><meta name="description" content="A browser"><body><script>evil()</script><h1>Browser</h1><p>Privacy &#x26; speed</p></body></html>',
  );
  assert.deepEqual(page, { title: 'A & B', description: 'A browser', text: 'Browser Privacy & speed' });
});
test('pins resolved public DNS for each request and allows same site redirects', async () => {
  const seen = [];
  const request = transport(
    [
      { status: 301, headers: { location: 'https://www.example.com/new' } },
      { text: '<title>Done</title><body>Public evidence</body>' },
    ],
    (url, opts) => {
      opts.lookup(url.hostname, {}, (error, address) => {
        assert.ifError(error);
        assert.equal(address, '93.184.216.34');
      });
      seen.push(url.href);
    },
  );
  const page = await collectWebsite('https://example.com', { lookup: dns, request });
  assert.equal(page.text, 'Public evidence');
  assert.equal(page.url, 'https://www.example.com/new');
  assert.equal(seen.length, 2);
});
test('rejects mixed public/private DNS answers before opening a request', async () => {
  let called = false;
  await assert.rejects(
    collectWebsite('https://example.com', {
      lookup: async () => [...(await dns()), { address: '10.0.0.1', family: 4 }],
      request: () => {
        called = true;
      },
    }),
  );
  assert.equal(called, false);
});
test('rejects external redirects, HTTPS downgrade and oversized bodies', async () => {
  for (const location of ['https://other.com/', 'http://example.com/', 'http://127.0.0.1/'])
    await assert.rejects(
      collectWebsite('https://example.com', {
        lookup: dns,
        request: transport([{ status: 302, headers: { location } }]),
      }),
    );
  await assert.rejects(
    collectWebsite('https://example.com', {
      lookup: dns,
      request: transport([{ headers: { 'content-type': 'text/html', 'content-length': '3000000' } }]),
    }),
  );
  await assert.rejects(
    collectWebsite('https://example.com', {
      lookup: dns,
      request: transport([{ text: 'x'.repeat(2 * 1024 * 1024 + 1) }]),
    }),
  );
});
test('supports cancellation before DNS and while waiting for DNS', async () => {
  await assert.rejects(
    collectWebsite('https://example.com', { signal: AbortSignal.abort(), lookup: dns }),
  );
  const controller = new AbortController();
  const result = collectWebsite('https://example.com', {
    signal: controller.signal,
    lookup: () => new Promise(() => {}),
  });
  controller.abort();
  await assert.rejects(result);
});
test('enforces DNS and response deadlines', async () => {
  await assert.rejects(
    collectWebsite('https://example.com', { timeoutMs: 10, lookup: () => new Promise(() => {}) }),
    /超时/,
  );
  await assert.rejects(
    collectWebsite('https://example.com', {
      timeoutMs: 10,
      lookup: dns,
      request: () => {
        const req = new EventEmitter();
        req.end = () => {};
        req.destroy = (e) => {
          req.emit('error', e);
          req.emit('close');
        };
        return req;
      },
    }),
    /超时/,
  );
});
const news = (source = 'https://news.example.com', link = 'https://news.google.com/rss/articles/one') =>
  `<rss version="2.0"><channel><item><title>Privacy &amp; browsers</title><link>${link}</link><source url="${source}">Example</source></item><item><title>Another</title><link>https://news.google.com/rss/articles/two</link><source url="${source}">Example</source></item></channel></rss>`;
test('retains actual news sources, decodes entities and deduplicates publishers', () => {
  assert.deepEqual(readNews(news()), [
    {
      name: 'Example',
      url: 'https://news.example.com',
      title: 'Privacy & browsers',
      sourceUrl: 'https://news.google.com/rss/articles/one',
    },
  ]);
  assert.deepEqual(readNews(news('https://127.0.0.1')), []);
  assert.equal(
    readNews(news('https://news.example.com', 'https://evil.example.com'))[0].sourceUrl,
    'https://news.google.com/rss/articles/two',
  );
  assert.throws(() => readNews('<html>Bad feed</html>'));
});
test('search uses fixed Google News endpoint and correct market edition', async () => {
  let observed;
  const result = await searchNews('privacy', 'JP', {
    lookup: dns,
    request: transport([{ headers: { 'content-type': 'application/rss+xml' }, text: news() }], (url) => {
      observed = url;
    }),
  });
  assert.equal(observed.hostname, 'news.google.com');
  assert.equal(observed.searchParams.get('ceid'), 'JP:ja');
  assert.equal(result.length, 1);
  await assert.rejects(searchNews('privacy', 'ZZ'));
  await assert.rejects(searchNews('', 'US'));
});
const fakeDns = async () => [{ address: '198.18.0.27', family: 4 }];
test('fallback DNS uses a fixed resolver, exact Accept and pins the returned public A record', async () => {
  let resolved = false,
    target = false;
  const dohRequest = transport(
    [
      {
        headers: { 'content-type': 'application/dns-json' },
        text: JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }),
      },
    ],
    (url, opts) => {
      assert.equal(url.origin, 'https://cloudflare-dns.com');
      assert.equal(url.pathname, '/dns-query');
      assert.equal(url.searchParams.get('name'), 'example.com');
      assert.equal(url.searchParams.get('type'), 'A');
      assert.equal(opts.headers.accept, 'application/dns-json');
      opts.lookup(url.hostname, { all: true }, (error, addresses) => {
        assert.ifError(error);
        assert.deepEqual(addresses, [{ address: '1.1.1.1', family: 4 }]);
      });
      resolved = true;
    },
  );
  const request = transport([{ text: '<body>Public evidence</body>' }], (url, opts) => {
    assert.equal(resolved, true);
    opts.lookup(url.hostname, {}, (error, address) => {
      assert.ifError(error);
      assert.equal(address, '93.184.216.34');
    });
    target = true;
  });
  assert.equal(
    (await collectWebsite('https://example.com', { lookup: fakeDns, dohRequest, request })).text,
    'Public evidence',
  );
  assert.equal(target, true);
});
test('fallback DNS failures and unsafe answers never open the target connection', async () => {
  for (const row of [
    {
      headers: { 'content-type': 'application/dns-json' },
      text: JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '10.0.0.1' }] }),
    },
    {
      headers: { 'content-type': 'application/dns-json' },
      text: JSON.stringify({ Status: 0, Answer: [] }),
    },
    { status: 400 },
  ]) {
    let target = false;
    await assert.rejects(
      collectWebsite('https://example.com', {
        lookup: fakeDns,
        dohRequest: transport([row]),
        request: () => {
          target = true;
        },
      }),
    );
    assert.equal(target, false);
  }
});

test('one transient public GET failure retries with fresh DNS, cancellation and policy failures do not', async () => {
  let attempts = 0,
    checks = 0;
  const request = (url, options, cb) => {
    if (++attempts === 2) return transport([{ text: '<body>Works</body>' }])(url, options, cb);
    const req = new EventEmitter();
    req.end = () =>
      queueMicrotask(() => {
        req.emit('error', Object.assign(new Error('connection closed'), { code: 'ECONNRESET' }));
        req.emit('close');
      });
    return req;
  };
  const page = await collectWebsite('https://example.org', {
    request,
    lookup: async () => {
      checks++;
      return dns();
    },
  });
  assert.equal(page.text, 'Works');
  assert.equal(checks, 2);
  assert.equal(attempts, 2);
});
