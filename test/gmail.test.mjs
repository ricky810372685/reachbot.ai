import test from 'node:test';
import assert from 'node:assert/strict';
import { Gmail, mime } from '../src/gmail.mjs';
import { setTimeout as wait } from 'node:timers/promises';

const scope =
  'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';
const client = { id: 'fictional.apps.googleusercontent.com', secret: 'fictional-client' };
const owner = 'maker@example.com',
  recipient = 'editor@example.org',
  msg = '<mail-1@reachbot.example>';
function fixture(options = {}) {
  let stored = options.prior ?? null,
    reads = 0,
    writes = 0,
    removes = 0;
  const calls = [];
  const routes = options.routes ?? (() => ({}));
  const fetcher = async (url, init = {}) => {
    calls.push({ url, init });
    let value;
    if (url === 'https://oauth2.googleapis.com/token')
      value = {
        access_token: 'fictional-access',
        refresh_token: 'fictional-refresh',
        expires_in: 3600,
        scope,
      };
    else if (url.endsWith('/profile')) value = { emailAddress: owner };
    else value = await routes(url, init);
    if (value instanceof Response) return value;
    return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  };
  const vault = {
    async read() {
      reads++;
      return stored;
    },
    async write(v) {
      writes++;
      stored = structuredClone(v);
    },
    async remove() {
      removes++;
      stored = null;
    },
  };
  const gmail = new Gmail({
    workspace: 'unit-workspace',
    fetch: fetcher,
    vault,
    loadClient: async () => client,
    ...options,
  });
  return {
    gmail,
    calls,
    vault,
    get stored() {
      return stored;
    },
    get reads() {
      return reads;
    },
    get writes() {
      return writes;
    },
    get removes() {
      return removes;
    },
  };
}
async function authorize(f) {
  const link = new URL(await f.gmail.connect());
  const callback = new URL(link.searchParams.get('redirect_uri'));
  callback.searchParams.set('state', link.searchParams.get('state'));
  callback.searchParams.set('code', 'fictional-code');
  const result = await fetch(callback);
  assert.equal(result.status, 200);
  assert.equal(f.gmail.state().account, owner);
  return link;
}
const known = { clientId: client.id, account: owner, refreshToken: 'fictional-old-refresh' };
const input = {
  account: owner,
  to: recipient,
  subject: '日本語の紹介',
  body: 'A fictional product.\nNo external delivery.',
  messageId: msg,
  beforeSend() {},
};

test('constructor has no side effects and OAuth uses PKCE with one-time loopback state', async (t) => {
  const f = fixture();
  t.after(() => f.gmail.close());
  assert.equal(f.reads, 0);
  assert.equal(f.calls.length, 0);
  const url = new URL(await f.gmail.connect()),
    redirect = new URL(url.searchParams.get('redirect_uri'));
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(redirect.hostname, '127.0.0.1');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('code_challenge').length > 40);
  const wrong = new URL(redirect);
  wrong.search = 'state=wrong&code=fictional';
  assert.equal((await fetch(wrong)).status, 403);
  assert.equal(f.calls.length, 0);
  assert.equal(f.gmail.state().authorizing, true);
  const good = new URL(redirect);
  good.search = new URLSearchParams({ state: url.searchParams.get('state'), code: 'fictional' });
  assert.equal((await fetch(good)).status, 200);
  assert.equal(f.gmail.state().connected, true);
  assert.equal(f.writes, 1);
  assert.equal(f.stored.account, owner);
  assert.ok(!JSON.stringify(f.gmail.state()).includes('fictional-access'));
  const exchange = f.calls[0].init.body;
  assert.equal(exchange.get('grant_type'), 'authorization_code');
  assert.equal(exchange.get('redirect_uri'), redirect.href);
  assert.ok(exchange.get('code_verifier'));
  await assert.rejects(fetch(good));
});
test('OAuth cancellation, expiry, missing scopes and account mismatch remain disconnected', async (t) => {
  const f = fixture({ timeoutMs: 25 });
  t.after(() => f.gmail.close());
  let link = new URL(await f.gmail.connect()),
    redirect = new URL(link.searchParams.get('redirect_uri'));
  redirect.search = new URLSearchParams({
    state: link.searchParams.get('state'),
    error: 'access_denied',
  });
  assert.equal((await fetch(redirect)).status, 400);
  assert.equal(f.gmail.state().connected, false);
  assert.equal(f.writes, 0);
  await f.gmail.connect();
  await wait(40);
  assert.equal(f.gmail.state().authorizing, false);
  assert.match(f.gmail.state().error, /过期/);
  const denied = fixture({
    fetch: async () =>
      new Response(
        JSON.stringify({
          access_token: 'x',
          refresh_token: 'y',
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/gmail.send',
        }),
      ),
  });
  t.after(() => denied.gmail.close());
  link = new URL(await denied.gmail.connect());
  redirect = new URL(link.searchParams.get('redirect_uri'));
  redirect.search = new URLSearchParams({ state: link.searchParams.get('state'), code: 'fake' });
  assert.equal((await fetch(redirect)).status, 400);
  assert.equal(denied.writes, 0);
  const mismatch = fixture({
    prior: known,
    fetch: async (url) =>
      new Response(
        JSON.stringify(
          url.endsWith('/profile')
            ? { emailAddress: 'different@example.net' }
            : { access_token: 'x', expires_in: 3600, scope },
        ),
      ),
  });
  t.after(() => mismatch.gmail.close());
  await assert.rejects(mismatch.gmail.connect(), { code: 'GMAIL_AUTH' });
  assert.equal(mismatch.gmail.state().connected, false);
});
test('an explicit reconnect can replace a revoked refresh grant without any background authorization', async (t) => {
  const f = fixture({
    prior: known,
    fetch: async (url, init) => {
      if (url.endsWith('/profile')) return Response.json({ emailAddress: owner });
      if (init.body.get('grant_type') === 'refresh_token') return new Response('', { status: 400 });
      return Response.json({
        access_token: 'fresh',
        refresh_token: 'replacement',
        scope,
        expires_in: 3600,
      });
    },
  });
  t.after(() => f.gmail.close());
  assert.equal(f.gmail.state().authorizing, false);
  await authorize(f);
  assert.equal(f.stored.refreshToken, 'replacement');
  assert.equal(f.removes, 0);
});

test('restores only matching client credentials and disconnect removes only its vault', async (t) => {
  const f = fixture({ prior: known });
  t.after(() => f.gmail.close());
  assert.equal(await f.gmail.connect(), '');
  assert.equal(f.gmail.state().account, owner);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].init.body.get('refresh_token'), 'fictional-old-refresh');
  await f.gmail.disconnect();
  assert.equal(f.removes, 1);
  assert.equal(f.gmail.state().connected, false);
  assert.equal(
    f.calls.some((c) => c.url.includes('revoke')),
    false,
  );
});
test('send validates approval after asynchronous authorization and creates bounded threaded MIME', async (t) => {
  let approved = false;
  const f = fixture({
    prior: known,
    routes: async (url, init) => {
      assert.ok(approved);
      assert.equal(url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
      const packet = JSON.parse(init.body),
        raw = Buffer.from(packet.raw, 'base64url').toString();
      assert.match(raw, /Message-ID: <mail-1@reachbot.example>/);
      assert.match(raw, /In-Reply-To: <prior@reachbot.example>/);
      assert.match(raw, /References: <prior@reachbot.example>/);
      assert.equal(packet.threadId, 'thread1');
      assert.match(raw, /Content-Transfer-Encoding: base64/);
      return { id: 'sent1', threadId: 'thread1' };
    },
  });
  t.after(() => f.gmail.close());
  await f.gmail.connect();
  const result = await f.gmail.send({
    ...input,
    threadId: 'thread1',
    inReplyTo: '<prior@reachbot.example>',
    beforeSend() {
      approved = true;
      assert.ok(f.calls.at(-1).url.endsWith('/profile'));
    },
  });
  assert.deepEqual(result, { id: 'sent1', threadId: 'thread1' });
  const count = f.calls.length;
  await assert.rejects(
    f.gmail.send({
      ...input,
      beforeSend() {
        throw Error('stopped');
      },
    }),
    /stopped/,
  );
  assert.equal(f.calls.length, count + 1);
  await assert.rejects(f.gmail.send({ ...input, account: 'other@example.org' }), { code: 'GMAIL_AUTH' });
  await assert.rejects(f.gmail.send({ ...input, subject: 'Header\r\nBcc: bad@example.org' }), {
    code: 'GMAIL_INVALID',
  });
  await assert.rejects(f.gmail.send({ ...input, threadId: 'thread1' }), { code: 'GMAIL_INVALID' });
  await assert.rejects(f.gmail.send({ ...input, beforeSend: undefined }), { code: 'GMAIL_INVALID' });
});
test('send never retries a lost acknowledgement and sanitized failures hide provider data', async (t) => {
  let sent = 0;
  const f = fixture({
    prior: known,
    routes: () => {
      sent++;
      throw Error('provider secret payload');
    },
  });
  t.after(() => f.gmail.close());
  await f.gmail.connect();
  await assert.rejects(
    f.gmail.send(input),
    (e) => e.code === 'GMAIL_UNAVAILABLE' && !e.message.includes('payload'),
  );
  assert.equal(sent, 1);
});
function metadata(id = 'sent1', changes = {}) {
  return {
    id,
    threadId: 'thread1',
    labelIds: ['SENT'],
    payload: {
      headers: [
        { name: 'Message-ID', value: msg },
        { name: 'From', value: owner },
        { name: 'To', value: recipient },
      ],
    },
    ...changes,
  };
}
test('lookup scans all pages and only accepts exact sent-account recipient and message identity', async (t) => {
  const f = fixture({
    prior: known,
    routes: (url) => {
      if (url.includes('/messages?'))
        return url.includes('pageToken=next')
          ? { messages: [{ id: 'sent1' }] }
          : { messages: [{ id: 'foreign' }], nextPageToken: 'next' };
      if (url.includes('/messages/foreign?')) return metadata('foreign', { labelIds: ['INBOX'] });
      if (url.includes('/messages/sent1?')) return metadata();
      throw Error('unexpected');
    },
  });
  t.after(() => f.gmail.close());
  await f.gmail.connect();
  assert.deepEqual(await f.gmail.lookup({ account: owner, to: recipient, messageId: msg }), {
    id: 'sent1',
    threadId: 'thread1',
  });
  assert.ok(f.calls.some((c) => c.url.includes('pageToken=next')));
  assert.equal(await f.gmail.lookup({ account: owner, to: 'other@example.org', messageId: msg }), null);
  assert.equal(
    await f.gmail.lookup({ account: owner, to: recipient, messageId: msg, threadId: 'other' }),
    null,
  );
});
test('lookup rejects an ambiguous To header containing another mailbox', async (t) => {
  const f = fixture({
    prior: known,
    routes: (url) => {
      if (url.includes('/messages?')) return { messages: [{ id: 'sent1' }] };
      const value = metadata();
      value.payload.headers.find((h) => h.name === 'To').value =
        'other@example.org, Editor <' + recipient + '>';
      return value;
    },
  });
  t.after(() => f.gmail.close());
  await f.gmail.connect();
  assert.equal(await f.gmail.lookup({ account: owner, to: recipient, messageId: msg }), null);
});

test('lookup fails closed on incomplete pagination and duplicates', async (t) => {
  for (const routes of [
    () => ({ messages: [], nextPageToken: 'same' }),
    (url) =>
      url.includes('/messages?')
        ? { messages: [{ id: 'sent1' }, { id: 'sent2' }] }
        : metadata(url.includes('sent2') ? 'sent2' : 'sent1'),
  ]) {
    const f = fixture({ prior: known, routes });
    t.after(() => f.gmail.close());
    await f.gmail.connect();
    await assert.rejects(f.gmail.lookup({ account: owner, to: recipient, messageId: msg }), {
      code: 'GMAIL_UNAVAILABLE',
    });
  }
});
test('thread metadata returns only identity, classification and date, preserving unknown events', async (t) => {
  const event = (id, head, labelIds = []) => ({
    id,
    internalDate: '1700000000000',
    labelIds,
    payload: {
      body: { data: 'PRIVATE_BODY' },
      headers: Object.entries(head).map(([name, value]) => ({ name, value })),
    },
  });
  const f = fixture({
    prior: known,
    routes: () => ({
      id: 'thread1',
      messages: [
        event('own', { 'Message-ID': msg, From: owner }, ['SENT']),
        event('reply', { 'Message-ID': '<reply@example.org>', From: recipient }),
        event('auto', { 'Auto-Submitted': 'auto-replied', From: recipient }),
        event('bounce', { 'Content-Type': 'multipart/report; report-type=delivery-status' }),
        event('unknown', {}),
      ],
    }),
  });
  t.after(() => f.gmail.close());
  await f.gmail.connect();
  const events = await f.gmail.thread({ account: owner, threadId: 'thread1' });
  assert.deepEqual(
    events.map((e) => e.kind),
    ['own', 'reply', 'auto', 'bounce', 'unknown'],
  );
  assert.ok(!JSON.stringify(events).includes('PRIVATE_BODY'));
  assert.equal(events[0].at, '2023-11-14T22:13:20.000Z');
});
test('refresh preserves existing refresh token when provider does not rotate it', async (t) => {
  let stamp = 1700000000000;
  const f = fixture({
    prior: known,
    clock: () => stamp,
    fetch: async (url) =>
      new Response(
        JSON.stringify(
          url.endsWith('/profile')
            ? { emailAddress: owner }
            : url === 'https://oauth2.googleapis.com/token'
              ? { access_token: 'refreshed', expires_in: 60 }
              : { id: 'sent1', threadId: 'thread1' },
        ),
      ),
  });
  t.after(() => f.gmail.close());
  await f.gmail.connect();
  stamp += 31000;
  await f.gmail.send(input);
  assert.equal(f.stored.refreshToken, known.refreshToken);
  assert.equal(f.writes, 0);
});
test('disconnect during OAuth exchange prevents late credential or connection commits', async (t) => {
  const pending = Promise.withResolvers();
  const f = fixture({
    fetch: async (url) =>
      url === 'https://oauth2.googleapis.com/token'
        ? pending.promise
        : new Response(JSON.stringify({ emailAddress: owner })),
  });
  t.after(() => f.gmail.close());
  const link = new URL(await f.gmail.connect()),
    callback = new URL(link.searchParams.get('redirect_uri'));
  callback.search = new URLSearchParams({ state: link.searchParams.get('state'), code: 'fake' });
  const request = fetch(callback);
  await wait(10);
  await f.gmail.disconnect();
  pending.resolve(
    new Response(
      JSON.stringify({ access_token: 'late', refresh_token: 'late', expires_in: 3600, scope }),
    ),
  );
  assert.equal((await request).status, 400);
  assert.equal(f.writes, 0);
  assert.equal(f.gmail.state().connected, false);
});
test('MIME rejects header injection and preserves unicode body', () => {
  const raw = Buffer.from(mime(input), 'base64url').toString();
  assert.match(raw, /Subject: =\?UTF-8\?B\?/);
  assert.equal(
    Buffer.from(raw.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString(),
    'A fictional product.\r\nNo external delivery.',
  );
  assert.throws(() => mime({ ...input, to: 'x@example.org\r\nBcc: y@example.net' }));
});
