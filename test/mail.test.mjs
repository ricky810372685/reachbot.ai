import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { MailService } from '../src/mail.mjs';
import { SimulatedMailbox } from '../src/simulation.mjs';

const day = 86400000;
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reachbot-mail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const product = (id = 'p', site = 'https://quietdesk.example/') => ({
  id,
  name: 'QuietDesk',
  url: site,
  demo: true,
  market: 'US',
  confirmed: [0],
  version: 1,
  drafts: [
    {
      id: 'd',
      channelId: 'c',
      channel: { name: 'Example Journal', url: 'https://news.example/', id: 'c' },
      version: 1,
      productVersion: 1,
      subject: 'An introduction',
      body: 'This is only a simulated message.',
      review: { issues: [], summary: 'Review complete' },
    },
  ],
});
const address = 'author@journal.example';
function setup(t, options = {}) {
  const dir = temporary(t),
    store = new Store(dir);
  let now = Date.parse('2026-04-10T10:00:00Z');
  const clock = () => now;
  const advance = (delta) => {
    now += delta;
  };
  const transport = new SimulatedMailbox({ store, clock });
  const mail = new MailService({ store, clock, transport, ...options });
  const identity = { mode: mail.mode, account: transport.state().account, confirmed: true };
  const enable = () => mail.dispatch({ op: 'enable', ...identity });
  const approve = (extra = {}) =>
    mail.dispatch({ op: 'approve', ...identity, to: address, productId: 'p', draftId: 'd', ...extra });
  const follow = (id, extra = {}) =>
    mail.dispatch({ op: 'follow', ...identity, id, body: 'One short update', ...extra });
  const first = () => mail.state().items[0];
  const sent = async () => {
    await enable();
    await approve();
    await mail.tick();
    assert.equal(first().status, 'sent');
    return first();
  };
  store.saveProduct(product());
  t.after(async () => {
    if (!mail.closed) await mail.close();
    if (store.db.isOpen) store.close();
  });
  return { dir, store, clock, advance, transport, mail, identity, enable, approve, follow, first, sent };
}

test('approval binds mode, authenticated account and an eligible reviewed draft; default is disabled', async (t) => {
  const { mail, approve, enable, store, first } = setup(t);
  await assert.rejects(approve());
  await enable();
  for (const extra of [
    { mode: 'gmail' },
    { confirmed: false },
    { account: 'different@sample.example' },
    { to: 'a@b.example\nBcc: x@c.example' },
    { to: 'one@example.com,two@example.com' },
    { sendAt: 'yesterday' },
    { sendAt: null },
    { sendAt: 0 },
    { sendAt: false },
    { sendAt: '2029-02-31T08:00:00.000Z' },
    { sendAt: '2029-01-01' },
    { draftId: 'outdated' },
  ])
    await assert.rejects(approve(extra));
  const bad = product();
  bad.drafts[0].review = { issues: ['Missing evidence'] };
  store.saveProduct(bad);
  await assert.rejects(approve());
  assert.equal(first(), undefined);
  assert.equal(mail.state().used, 0);
});
test('queued approvals are bound to the draft, stop cancels the rest and restart never drains them', async (t) => {
  const { mail, approve, enable, store, clock, advance, first, transport } = setup(t);
  await enable();
  const scheduled = { sendAt: new Date(clock() + 60000).toISOString() };
  await approve(scheduled);
  const edited = product();
  edited.drafts[0].body = 'changed after approval';
  store.saveProduct(edited);
  await mail.tick();
  assert.equal(first().status, 'blocked');
  await approve(scheduled);
  await mail.dispatch({ op: 'stop' });
  assert.equal(first().status, 'cancelled');
  await enable();
  await approve(scheduled);
  await mail.close();
  advance(120000);
  const restarted = new MailService({ store, clock, transport });
  assert.equal(restarted.enabled, false);
  assert.equal(restarted.state().items[0].status, 'missed');
  assert.equal(restarted.used(), 0);
  await restarted.close();
});
test('unique recipient and outlet survive new article IDs and alternate email spellings', async (t) => {
  const { approve, enable, store, mail } = setup(t);
  await enable();
  await approve({ to: 'F.irst+one@gmail.com' });
  await mail.tick();
  await assert.rejects(approve({ to: 'different@elsewhere.example' }));
  const p = product();
  p.drafts[0].channel.url = 'https://another.example/';
  p.drafts[0].channelId = 'other';
  store.saveProduct(p);
  await assert.rejects(approve({ to: 'first@googlemail.com' }));
  assert.equal(mail.items().length, 1);
});
test('product URL aliases share a campaign while distinct product paths stay independent', async (t) => {
  const { mail, store, sent, approve } = setup(t);
  await sent();
  store.saveProduct(product('alias', 'http://www.quietdesk.example/'));
  await assert.rejects(approve({ productId: 'alias' }), /同一产品/);
  store.saveProduct(product('other', 'https://quietdesk.example/other'));
  await approve({ productId: 'other' });
  await mail.tick();
  assert.equal(mail.used(), 2);
});

test('a pending reconnect or authorization never grants permission via a stale enable action', async (t) => {
  const { mail, transport, enable, approve } = setup(t);
  await enable();
  const gate = Promise.withResolvers();
  transport.connect = async () => gate.promise;
  const active = mail.dispatch({ op: 'connect' });
  await assert.rejects(enable());
  await assert.rejects(approve());
  gate.resolve('');
  await active;
  assert.equal(mail.enabled, false);
  assert.equal(mail.items().length, 0);
});

test('quota counts unknown as attempted and resets only on a new local day', async (t) => {
  const { mail, transport, approve, enable, store, advance, first } = setup(t);
  await enable();
  await mail.dispatch({ op: 'settings', dailyLimit: 1, polling: false });
  const send = transport.send.bind(transport);
  transport.send = async (x) => {
    x.beforeSend();
    throw Error('lost response');
  };
  await approve();
  await mail.tick();
  assert.equal(first().status, 'unknown');
  const unknown = first().id;
  await assert.rejects(mail.dispatch({ op: 'reconcile', id: unknown }));
  await assert.rejects(approve());
  transport.send = send;
  store.saveProduct(product('p2', 'https://two.example/'));
  await approve({ productId: 'p2' });
  await mail.tick();
  assert.equal(first().status, 'blocked');
  advance(day);
  await approve({ productId: 'p2' });
  await mail.tick();
  assert.equal(first().status, 'sent');
  assert.equal(mail.get(unknown).status, 'unknown');
});
test('a lost response is reconciled against the original message without resubmission', async (t) => {
  const { mail, transport, approve, enable, first } = setup(t);
  await enable();
  const send = transport.send.bind(transport);
  let count = 0;
  transport.send = async (x) => {
    count++;
    await send(x);
    throw Error('lost response');
  };
  await approve();
  await mail.tick();
  const id = first().id;
  assert.equal(first().status, 'unknown');
  await mail.tick();
  await assert.rejects(approve());
  await mail.dispatch({ op: 'reconcile', id });
  assert.equal(first().status, 'sent');
  assert.equal(count, 1);
  assert.equal(first().providerId, undefined);
  assert.equal(first().messageId, undefined);
});
test('durable intent survives termination after the point of no return', async (t) => {
  const { mail, store, clock, enable, approve, first } = setup(t);
  await enable();
  await approve({ sendAt: new Date(clock() + 60000).toISOString() });
  await mail.tick();
  const intent = mail.get(first().id);
  mail.save({ ...intent, status: 'sending', attemptAt: new Date(clock()).toISOString() });
  await mail.close();
  const restarted = new MailService({ store, clock });
  assert.equal(restarted.get(intent.id).status, 'unknown');
  await restarted.tick();
  assert.equal(restarted.used(), 1);
  await restarted.close();
});
test('a stop or revocation during async authorization prevents handoff to the provider', async (t) => {
  for (const op of ['stop', 'block', 'disconnect']) {
    const { mail, transport, enable, approve, first } = setup(t),
      ready = Promise.withResolvers(),
      proceed = Promise.withResolvers();
    let requested = 0;
    transport.send = async (x) => {
      ready.resolve();
      await proceed.promise;
      x.beforeSend();
      requested++;
    };
    await enable();
    await approve();
    await ready.promise;
    await mail.dispatch({ op, address });
    proceed.resolve();
    await mail.tick();
    assert.equal(requested, 0);
    assert.ok(['blocked', 'cancelled'].includes(first().status));
  }
});
test('only one approved follow-up after 14 days, same subject, thread and RFC reference', async (t) => {
  const { mail, sent, follow, advance, first, transport } = setup(t);
  const root = await sent();
  await assert.rejects(follow(root.id));
  advance(14 * day);
  assert.equal(first().canFollow, true);
  let followup;
  const send = transport.send.bind(transport);
  transport.send = async (x) => {
    followup = x;
    return send(x);
  };
  await follow(root.id);
  await mail.tick();
  assert.equal(first().status, 'sent');
  assert.equal(followup.subject, root.subject);
  assert.equal(followup.threadId, mail.get(root.id).threadId);
  assert.equal(followup.inReplyTo, mail.get(root.id).messageId);
  await mail.dispatch({ op: 'sync' });
  assert.equal(first().reply, 'none');
  await assert.rejects(follow(root.id));
  await assert.rejects(follow(first().id));
  assert.equal(mail.items().length, 2);
});
for (const kind of ['reply', 'auto', 'bounce', 'own', 'unknown', 'optout']) {
  test('new thread event blocks scheduled follow-up and is idempotent: ' + kind, async (t) => {
    const { mail, sent, follow, advance, clock, first, transport } = setup(t);
    const root = await sent();
    advance(14 * day);
    await follow(root.id, { sendAt: new Date(clock() + 60000).toISOString() });
    await mail.tick();
    transport.record(mail.get(root.id).threadId, kind);
    advance(60000);
    await mail.tick();
    assert.equal(first().status, 'blocked');
    assert.equal(first().reply, kind === 'own' ? 'takeover' : kind);
    await mail.dispatch({ op: 'sync' });
    await mail.dispatch({ op: 'sync' });
    assert.equal(mail.get(root.id).events.length, 1);
    await assert.rejects(follow(root.id));
    assert.equal(mail.used(), 0);
  });
}
test('manual opt-out applies across products; mock history never becomes a Gmail intent', async (t) => {
  const { mail, store, sent, approve, clock } = setup(t);
  const root = await sent();
  await mail.dispatch({ op: 'optout', id: root.id });
  store.saveProduct(product('another', 'https://other.example/'));
  await assert.rejects(approve({ productId: 'another' }));
  const isolated = new MailService({
    store,
    clock,
    mode: 'gmail',
    transport: new SimulatedMailbox({ store, clock }),
  });
  assert.deepEqual(isolated.items(), []);
  assert.equal(isolated.state().blocked.length, 0);
  const auth = { mode: 'gmail', account: isolated.state().account, confirmed: true };
  await isolated.dispatch({ ...auth, op: 'enable' });
  await assert.rejects(
    isolated.dispatch({ ...auth, op: 'approve', productId: 'another', draftId: 'd', to: address }),
  );
  await assert.rejects(isolated.dispatch({ op: 'simulate', id: root.id, kind: 'reply' }));
  const actual = product('real', 'https://outreach.example/');
  actual.demo = false;
  store.saveProduct(actual);
  for (const to of ['news@example.com', 'writer@sub.example.net', 'hello@example.org']) {
    await assert.rejects(
      isolated.dispatch({ ...auth, op: 'approve', productId: actual.id, draftId: 'd', to }),
      /测试邮箱/,
    );
  }
  assert.deepEqual(isolated.items(), []);
  await isolated.close();
});
test('failed sync stays visible, never permits an unchecked follow-up and never discloses diagnostics', async (t) => {
  const { mail, transport, sent, advance, follow, first } = setup(t);
  const root = await sent();
  advance(14 * day);
  transport.thread = async () => {
    throw Error('private data');
  };
  await mail.dispatch({ op: 'sync' });
  assert.ok(mail.state().error);
  assert.equal(mail.state().lastSync, null);
  await follow(root.id);
  await mail.tick();
  assert.equal(first().status, 'failed');
  assert.ok(!JSON.stringify(mail.state()).includes('private data'));
  assert.equal(mail.used(), 0);
});
test('polling only runs after opt-in and limits automatic checks to five-minute intervals', async (t) => {
  const { mail, sent, transport, advance } = setup(t);
  await sent();
  let count = 0;
  const thread = transport.thread.bind(transport);
  transport.thread = async (x) => {
    count++;
    return thread(x);
  };
  await mail.tick();
  assert.equal(count, 0);
  await mail.dispatch({ op: 'settings', dailyLimit: 5, polling: true });
  await mail.tick();
  await mail.tick();
  assert.equal(count, 1);
  advance(300000);
  await mail.tick();
  assert.equal(count, 2);
});
function createLegacy(t, collision = false) {
  const dir = temporary(t),
    file = join(dir, 'reachbot-ai.sqlite');
  const db = new DatabaseSync(file);
  db.exec(
    'PRAGMA application_id=0x52424149; PRAGMA user_version=1; CREATE TABLE config(workspace TEXT PRIMARY KEY,engine TEXT);CREATE TABLE products(id TEXT PRIMARY KEY,body TEXT);CREATE TABLE jobs(id TEXT PRIMARY KEY,body TEXT);',
  );
  db.prepare('INSERT INTO config VALUES(?,?)').run('test-workspace', 'antigravity');
  db.prepare('INSERT INTO products VALUES(?,?)').run('p', JSON.stringify(product()));
  db.prepare('INSERT INTO jobs VALUES(?,?)').run(
    'first',
    JSON.stringify({ id: 'first', status: 'done' }),
  );
  if (collision) db.exec('CREATE TABLE simulation_messages(id TEXT PRIMARY KEY)');
  db.close();
  chmodSync(file, 0o600);
  return { dir, file };
}
test('v1 to v2 migration retains workspace, jobs, products and draft history', (t) => {
  const { dir } = createLegacy(t);
  const db = new Store(dir);
  try {
    assert.equal(db.workspace, 'test-workspace');
    assert.equal(db.engine, 'antigravity');
    assert.deepEqual(db.product('p'), product());
    assert.equal(db.job('first').status, 'done');
    assert.equal(db.db.prepare('PRAGMA user_version').get().user_version, 2);
  } finally {
    db.close();
  }
});
test('failed v1 migration rolls back schema and leaves all existing rows intact', (t) => {
  const { dir, file } = createLegacy(t, true);
  assert.throws(() => new Store(dir));
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(
      db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name='mail_items'").get().count,
      0,
    );
    assert.equal(JSON.parse(db.prepare('SELECT body FROM products').get().body).id, 'p');
  } finally {
    db.close();
  }
});
