import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { Gmail } from '../src/gmail.mjs';
import { MailService } from '../src/mail.mjs';

// All URLs below are interpreted solely by the injected transport. This suite
// rejects the global fetch entry point, so no account or address is contacted.
const sender = 'author@reachbot-connector-fixture.com';
const recipient = 'editor@reachbot-news-fixture.com';
const scope =
  'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';
const client = { id: 'connector.apps.googleusercontent.com', secret: 'offline-client' };
function setup(t, { lost = false } = {}) {
  const globalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Real network access is forbidden in connector tests');
  };
  t.after(() => {
    globalThis.fetch = globalFetch;
  });
  const dir = mkdtempSync(join(tmpdir(), 'reachbot-connector-'));
  const store = new Store(dir);
  let stamp = Date.parse('2026-04-10T10:00:00Z'),
    sent = 0,
    incoming = false,
    rawHeaders;
  const clock = () => stamp;
  const calls = [];
  let mail;
  const metadata = () => ({
    id: 'provider1',
    threadId: 'thread1',
    labelIds: ['SENT'],
    internalDate: String(stamp),
    payload: {
      headers: [
        { name: 'From', value: sender },
        { name: 'To', value: recipient },
        { name: 'Message-ID', value: rawHeaders.messageId },
      ],
    },
  });
  const fakeFetch = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? 'GET' });
    const target = new URL(url);
    assert.ok(
      ['oauth2.googleapis.com', 'gmail.googleapis.com'].includes(target.hostname),
      'only known mocked routes',
    );
    let value;
    if (url === 'https://oauth2.googleapis.com/token')
      value = { access_token: 'offline-access', expires_in: 3600, scope };
    else if (target.pathname.endsWith('/profile')) value = { emailAddress: sender };
    else if (target.pathname.endsWith('/messages/send')) {
      assert.equal(options.method, 'POST');
      const intent = mail.items()[0];
      assert.equal(intent.status, 'sending', 'durable intent must precede the transport call');
      assert.ok(intent.attemptAt, 'attempt time is durable before transport');
      const raw = Buffer.from(JSON.parse(options.body).raw, 'base64url').toString();
      assert.match(raw, new RegExp('To: ' + recipient.replaceAll('.', '\\.')));
      rawHeaders = { messageId: raw.match(/^Message-ID: (.+)$/m)[1].trim() };
      assert.equal(rawHeaders.messageId, intent.messageId);
      sent++;
      if (lost) throw new Error('offline response lost after accepting the message');
      value = { id: 'provider1', threadId: 'thread1' };
    } else if (target.pathname.endsWith('/messages')) {
      assert.equal(target.searchParams.get('labelIds'), 'SENT');
      assert.ok(target.searchParams.get('q').includes(rawHeaders.messageId.slice(1, -1)));
      value = { messages: [{ id: 'provider1', threadId: 'thread1' }] };
    } else if (target.pathname.endsWith('/messages/provider1')) value = metadata();
    else if (target.pathname.endsWith('/threads/thread1')) {
      assert.equal(target.searchParams.get('format'), 'metadata');
      value = {
        id: 'thread1',
        messages: [
          metadata(),
          ...(incoming
            ? [
                {
                  id: 'reply1',
                  internalDate: String(stamp),
                  labelIds: ['INBOX'],
                  payload: {
                    headers: [
                      { name: 'Message-ID', value: '<offline-reply@reachbot-news-fixture.com>' },
                      { name: 'From', value: recipient },
                    ],
                  },
                },
              ]
            : []),
        ],
      };
    } else throw new Error('Unexpected mocked Gmail route');
    return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  };
  const vault = {
    async read() {
      return { clientId: client.id, account: sender, refreshToken: 'offline-refresh' };
    },
    async write() {},
    async remove() {},
  };
  const gmail = new Gmail({
    workspace: store.workspace,
    clock,
    fetch: fakeFetch,
    vault,
    loadClient: async () => client,
  });
  mail = new MailService({ store, mode: 'gmail', clock, transport: gmail });
  store.saveProduct({
    id: 'p',
    name: 'Connector fixture',
    url: 'https://reachbot-product-fixture.com/',
    demo: false,
    market: 'US',
    version: 1,
    confirmed: [0],
    drafts: [
      {
        id: 'd',
        channelId: 'c',
        channel: { id: 'c', name: 'Fixture Journal', url: 'https://reachbot-news-fixture.com/' },
        version: 1,
        productVersion: 1,
        subject: 'An offline fixture',
        body: 'This content is handled only by the local fake transport.',
        review: { summary: 'Reviewed fixture', issues: [] },
      },
    ],
  });
  t.after(async () => {
    await mail.close();
    if (store.db.isOpen) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const identity = { mode: 'gmail', account: sender, confirmed: true };
  const enable = () => mail.dispatch({ op: 'enable', ...identity });
  const approve = (extra = {}) =>
    mail.dispatch({ op: 'approve', ...identity, productId: 'p', draftId: 'd', to: recipient, ...extra });
  return {
    mail,
    gmail,
    store,
    clock,
    calls,
    identity,
    enable,
    approve,
    get sent() {
      return sent;
    },
    advance() {
      stamp += 15 * 86400000;
    },
    reply() {
      incoming = true;
    },
  };
}

test('real MailService and Gmail require explicit approval and persist the intent before fake delivery', async (t) => {
  const f = setup(t);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.enable());
  await f.gmail.connect();
  await assert.rejects(f.approve());
  await f.enable();
  await assert.rejects(f.approve({ confirmed: false }));
  assert.equal(f.sent, 0);
  await f.approve();
  await f.mail.tick();
  assert.equal(f.mail.items()[0].status, 'sent');
  assert.equal(f.sent, 1);
  await assert.rejects(f.approve());
  await f.mail.tick();
  assert.equal(f.sent, 1);
  const publicRecord = f.mail.state().items[0];
  assert.equal(publicRecord.messageId, undefined);
  assert.equal(publicRecord.providerId, undefined);
});

test('Gmail metadata reply reaches MailService and invalidates an already approved follow-up', async (t) => {
  const f = setup(t);
  await f.gmail.connect();
  await f.enable();
  await f.approve();
  await f.mail.tick();
  const root = f.mail.items()[0];
  f.advance();
  assert.equal(f.mail.state().items[0].canFollow, true);
  await f.mail.dispatch({
    op: 'follow',
    ...f.identity,
    id: root.id,
    body: 'One offline follow-up',
    sendAt: new Date(f.clock() + 60000).toISOString(),
  });
  assert.equal(f.mail.items()[0].status, 'queued');
  f.reply();
  await f.mail.dispatch({ op: 'sync' });
  assert.equal(f.mail.get(root.id).reply, 'reply');
  assert.equal(f.mail.items()[0].status, 'blocked');
  await assert.rejects(
    f.mail.dispatch({ op: 'follow', ...f.identity, id: root.id, body: 'Must not be sent' }),
  );
  await f.mail.tick();
  assert.equal(f.sent, 1);
  assert.ok(f.calls.some((c) => c.url.includes('threads/thread1?format=metadata')));
});

test('a lost Gmail acknowledgement remains unknown until exact sent-message reconciliation with no retry', async (t) => {
  const f = setup(t, { lost: true });
  await f.gmail.connect();
  await f.enable();
  await f.approve();
  await f.mail.tick();
  const item = f.mail.items()[0];
  assert.equal(item.status, 'unknown');
  assert.equal(f.sent, 1);
  await f.mail.tick();
  assert.equal(f.sent, 1);
  await assert.rejects(f.approve());
  await f.mail.dispatch({ op: 'reconcile', id: item.id });
  assert.equal(f.mail.get(item.id).status, 'sent');
  assert.equal(f.mail.get(item.id).providerId, 'provider1');
  assert.equal(f.sent, 1);
  assert.ok(f.calls.some((c) => c.url.includes('/messages?')));
});
