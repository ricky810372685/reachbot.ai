import { randomUUID } from 'node:crypto';
import { PublicError } from './workbench.mjs';
import { SimulatedMailbox } from './simulation.mjs';
import { outlet } from './sources.mjs';

const dayMs = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
export const localDay = (ms) => {
  const date = new Date(ms);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
};
function check(test, message = '请检查邮件设置。') {
  if (!test) throw new PublicError(message, 409);
}
function address(input) {
  const value = typeof input === 'string' ? input.trim().toLowerCase() : '';
  const [local, domain] = value.split('@');
  check(
    value.length <= 254 &&
      local.length <= 64 &&
      !local.includes('..') &&
      !local.startsWith('.') &&
      !local.endsWith('.') &&
      /^[\w.!#$%&'*+/=?^_~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value) &&
      domain,
    '请填写单个有效的收件邮箱。',
  );
  return value;
}
function canonical(email) {
  const [name, host] = address(email).split('@');
  if (host === 'gmail.com' || host === 'googlemail.com')
    return name.split('+')[0].replaceAll('.', '') + '@gmail.com';
  return name + '@' + host;
}
function campaign(p) {
  // Keep product-specific paths but coalesce common homepage aliases.
  return outlet(p) + new URL(p.url).pathname.replace(/\/+$/, '');
}
const reserved = new Set(['queued', 'sending', 'unknown', 'sent']);
const replyKinds = new Set(['reply', 'auto', 'bounce', 'takeover', 'optout', 'unknown']);
const rowValue = (r) => r && JSON.parse(r.body);
const deliverTime = (args, now) => {
  if (args.sendAt === undefined || args.sendAt === '') return now;
  const time = typeof args.sendAt === 'string' ? Date.parse(args.sendAt) : NaN;
  check(
    Number.isFinite(time) && time > now && iso(time) === args.sendAt,
    '定时投递请选择未来的日期和时间。',
  );
  return time;
};
function validReceipt(result, threadId) {
  return (
    result &&
    typeof result.id === 'string' &&
    result.id.length > 0 &&
    typeof result.threadId === 'string' &&
    result.threadId.length > 0 &&
    (!threadId || threadId === result.threadId)
  );
}

export class MailService {
  constructor({ store, mode = 'simulation', transport, clock = Date.now }) {
    check(['simulation', 'gmail'].includes(mode) && (mode === 'simulation' || transport));
    this.store = store;
    this.db = store.db;
    this.clock = clock;
    this.mode = mode;
    this.transport = transport ?? new SimulatedMailbox({ store, clock });
    this.boundAccount = '';
    this.lastSync = null;
    this.error = '';
    this.generation = 0;
    this.db.prepare('INSERT OR IGNORE INTO mail_preferences VALUES (?,5,0)').run(mode);
    store.transaction(() => {
      for (const m of this.items()) {
        if (m.status === 'sending') this.finish(m, 'unknown', '发送时服务中断，请先核对已发记录。');
        if (m.status === 'queued')
          this.finish(
            m,
            Date.parse(m.sendAt) <= clock() ? 'missed' : 'cancelled',
            '服务重启后须重新批准。',
          );
      }
    });
  }
  items() {
    return this.db
      .prepare('SELECT body FROM mail_items WHERE mode=? ORDER BY rowid DESC')
      .all(this.mode)
      .map(rowValue);
  }
  get(id) {
    const m =
      typeof id === 'string' &&
      rowValue(this.db.prepare('SELECT body FROM mail_items WHERE mode=? AND id=?').get(this.mode, id));
    check(m, '找不到这条投递记录。');
    return m;
  }
  save(m) {
    this.db
      .prepare('UPDATE mail_items SET status=?,body=? WHERE id=? AND mode=?')
      .run(m.status, JSON.stringify(m), m.id, this.mode);
  }
  finish(m, status, reason = '') {
    this.save({ ...m, status, reason });
  }
  blocked(email) {
    return !!this.db
      .prepare('SELECT 1 FROM mail_blocked WHERE mode=? AND address=?')
      .get(this.mode, canonical(email));
  }
  prefs() {
    return this.db
      .prepare('SELECT daily_limit AS dailyLimit, polling FROM mail_preferences WHERE mode=?')
      .get(this.mode);
  }
  used(all = this.items()) {
    const day = localDay(this.clock());
    return all.filter(
      (m) =>
        ['sending', 'sent', 'unknown'].includes(m.status) &&
        m.attemptAt &&
        localDay(m.attemptAt) === day,
    ).length;
  }
  get enabled() {
    const { connected, account } = this.transport.state();
    return !!(connected && this.boundAccount && this.boundAccount === account && !this.closed);
  }
  skipChannel(productId, channel) {
    const p = this.store.product(productId);
    return (
      !!p &&
      this.items().some(
        (m) => m.campaign === campaign(p) && m.outlet === outlet(channel) && reserved.has(m.status),
      )
    );
  }
  current(m) {
    const p = this.store.product(m.productId);
    const d = p?.drafts.find((v) => v.channelId === m.channelId);
    return !!(
      p?.confirmed?.length &&
      p.version === m.productVersion &&
      d?.id === m.draftId &&
      d.productVersion === p.version &&
      d.version === m.draftVersion &&
      d.review &&
      !d.review.issues.length &&
      d.subject === m.subject &&
      (m.followupOf || d.body === m.body)
    );
  }
  canFollow(m, all = this.items(), ignoreId = null) {
    return (
      !m.followupOf &&
      m.status === 'sent' &&
      m.reply === 'none' &&
      this.current(m) &&
      !this.blocked(m.to) &&
      this.clock() >= Date.parse(m.sentAt) + 14 * dayMs &&
      m.account === this.transport.state().account &&
      !all.some((x) => x.id !== ignoreId && x.followupOf === m.id && reserved.has(x.status))
    );
  }
  state() {
    const { connected, account, authorizing, error } = this.transport.state();
    const all = this.items();
    const { dailyLimit, polling } = this.prefs();
    return {
      mode: this.mode,
      connected,
      account,
      authorizing,
      error: error || this.error,
      enabled: this.enabled,
      dailyLimit,
      polling: !!polling,
      used: this.used(all),
      lastSync: this.lastSync,
      blocked: this.db
        .prepare('SELECT address,at FROM mail_blocked WHERE mode=? ORDER BY at DESC')
        .all(this.mode),
      items: all.map((m) => {
        const { messageId, providerId, threadId, events, ...data } = m;
        return {
          ...data,
          events: events.map(({ kind, at }) => ({ kind, at })),
          canFollow: this.canFollow(m, all),
        };
      }),
    };
  }
  stop(reason = '投递已停止，请重新批准。') {
    this.boundAccount = '';
    this.generation++;
    for (const m of this.items()) if (m.status === 'queued') this.finish(m, 'cancelled', reason);
  }
  block(email) {
    const key = canonical(email);
    this.db
      .prepare('INSERT OR IGNORE INTO mail_blocked VALUES (?,?,?)')
      .run(this.mode, key, iso(this.clock()));
    for (const m of this.items())
      if (canonical(m.to) === key && m.status === 'queued')
        this.finish(m, 'blocked', '收件人已加入拒联名单。');
  }
  approve(args) {
    const { account } = this.transport.state();
    check(
      this.enabled && account === args.account && args.mode === this.mode && args.confirmed === true,
      '请核实邮箱、当前投递模式、内容和收件人，并逐封批准。',
    );
    const parent = args.op === 'follow' ? this.get(args.id) : null;
    if (parent) check(this.canFollow(parent), '当前会话不符合跟进条件。');
    const p = this.store.product(
      parent?.productId ?? (typeof args.productId === 'string' ? args.productId : ''),
    );
    const d = p?.drafts.find((v) => v.id === (parent?.draftId ?? args.draftId));
    check(
      p?.confirmed?.length &&
        d?.review &&
        !d.review.issues.length &&
        d.productVersion === p.version &&
        p.drafts.find((x) => x.channelId === d.channelId).id === d.id,
      '请确认产品事实并复核最新版本的草稿。',
    );
    const to = address(parent?.to ?? args.to);
    check(!this.blocked(to), '收件人已加入拒联名单。');
    if (this.mode === 'gmail') {
      check(
        !p.demo &&
          !/(?:^|\.)(?:example|test|invalid|localhost|example\.(?:com|net|org))$/.test(to.split('@')[1]),
        '示例产品或测试邮箱不能用于真实投递。',
      );
      check(canonical(to) !== canonical(account), '请核实收件人，不能投向当前邮箱。');
    }
    const body = parent ? (typeof args.body === 'string' ? args.body.trim() : '') : d.body;
    check(body && body.length <= 6500 && !/[\r\n\0]/.test(d.subject), '请检查邮件标题和正文。');
    const now = this.clock(),
      due = deliverTime(args, now);
    const item = {
      id: randomUUID(),
      mode: this.mode,
      account,
      to,
      productId: p.id,
      productVersion: p.version,
      campaign: campaign(p),
      channelId: d.channelId,
      media: d.channel.name,
      outlet: outlet(d.channel),
      draftId: d.id,
      draftVersion: d.version,
      subject: d.subject,
      body,
      followupOf: parent?.id ?? null,
      at: iso(now),
      sendAt: iso(due),
      sentAt: null,
      attemptAt: null,
      status: 'queued',
      reason: '',
      reply: 'none',
      replyAt: null,
      events: [],
      messageId: '<' + randomUUID() + '@reachbot.invalid>',
    };
    try {
      this.db
        .prepare('INSERT INTO mail_items VALUES(?,?,?,?,?,?,?,?)')
        .run(
          item.id,
          this.mode,
          item.campaign,
          canonical(to),
          item.outlet,
          item.followupOf,
          item.status,
          JSON.stringify(item),
        );
    } catch (e) {
      if (e.errcode === 2067 || e.message?.includes('UNIQUE constraint'))
        throw new PublicError('同一产品已经联系过该媒体或收件人，或有尚未核实的投递。', 409);
      throw e;
    }
    return item.id;
  }

  // A stop, opt-out or incoming message invalidates queued follow-ups immediately.
  record(rootId, kind, eventId = randomUUID(), at = iso(this.clock())) {
    const root = this.get(rootId);
    if (root.events.some((e) => e.id === eventId)) return;
    if (!replyKinds.has(kind)) kind = 'unknown';
    if (!Number.isFinite(Date.parse(at))) at = iso(this.clock());
    const rank = ['none', 'auto', 'unknown', 'reply', 'bounce', 'takeover', 'optout'];
    const next = rank.indexOf(kind) >= rank.indexOf(root.reply) ? kind : root.reply;
    const event = { id: eventId, kind, at };
    for (const m of this.items().filter((x) => x.id === rootId || x.followupOf === rootId)) {
      const copy = {
        ...m,
        events: [...m.events, event],
        reply: next,
        replyAt: kind === next ? at : m.replyAt,
      };
      if (copy.status === 'queued') this.finish(copy, 'blocked', '会话已有新动态，已停止跟进。');
      else this.save(copy);
    }
    if (kind === 'optout' || kind === 'bounce') this.block(root.to);
  }
  async readThread(root) {
    const { account, threadId, id } = root;
    const generation = this.generation;
    const messages = await this.transport.thread({ account, threadId });
    check(
      generation === this.generation && account === this.transport.state().account,
      '账号或连接已变化，请重新同步。',
    );
    check(
      Array.isArray(messages) && messages.every((m) => m && typeof m.id === 'string' && m.id),
      '无法完整读取会话。',
    );
    const anchor = messages.find((m) => m.id === root.providerId && m.kind === 'own');
    check(anchor, '找不到原始已发邮件，已停止跟进。');
    const ours = new Set(
      this.items()
        .filter((m) => m.id === id || m.followupOf === id)
        .map((m) => m.providerId)
        .filter(Boolean),
    );
    this.store.transaction(() => {
      for (const msg of messages) {
        if (ours.has(msg.id)) continue;
        const kind = msg.kind === 'own' ? 'takeover' : msg.kind;
        this.record(id, kind, msg.id, msg.at);
      }
    });
    return anchor;
  }
  async sync() {
    const { connected, account } = this.transport.state();
    check(connected, '请先连接邮箱。');
    const generation = this.generation;
    let failures = 0;
    for (const root of this.items()) {
      if (this.closed || this.generation !== generation) return;
      if (
        root.followupOf ||
        root.status !== 'sent' ||
        root.account !== account ||
        ['takeover', 'optout', 'bounce'].includes(root.reply)
      )
        continue;
      try {
        await this.readThread(root);
      } catch {
        failures++;
      }
    }
    if (this.generation !== generation) return;
    this.error = failures ? '部分会话未能核实，请稍后再次同步。' : '';
    if (!failures) this.lastSync = iso(this.clock());
  }
  async reconcile(m) {
    check(m.status === 'unknown', '只允许核实结果未知的投递。');
    check(
      this.transport.state().connected && m.account === this.transport.state().account,
      '请连接原发信邮箱。',
    );
    const threadId = m.followupOf ? this.get(m.followupOf).threadId : undefined;
    const result = await this.transport.lookup({
      account: m.account,
      messageId: m.messageId,
      to: m.to,
      threadId,
    });
    check(validReceipt(result, threadId), '未找到完全匹配的已发记录。请保留待核实状态，不要重复投递。');
    const current = this.get(m.id);
    check(
      current.status === 'unknown' && current.account === this.transport.state().account,
      '投递或连接已更新。',
    );
    this.save({
      ...current,
      providerId: result.id,
      threadId: result.threadId,
      status: 'sent',
      sentAt: current.attemptAt,
      reason: '',
    });
  }
  verify(m, generation) {
    check(
      this.enabled &&
        generation === this.generation &&
        m.account === this.boundAccount &&
        m.status === 'queued',
      '当前批准已失效。',
    );
    check(this.current(m), '产品资料或稿件版本已更新，请重新复核并批准。');
    check(!this.blocked(m.to), '收件人已拒联或地址已退信。');
    check(this.used() < this.prefs().dailyLimit, '当天投递额度已用完，请改期并重新批准。');
    if (m.followupOf)
      check(this.canFollow(this.get(m.followupOf), this.items(), m.id), '该会话不可继续跟进。');
  }
  async deliver(id) {
    const m = this.get(id),
      generation = this.generation;
    if (m.status !== 'queued') return;
    let attempted = false;
    try {
      this.verify(m, generation);
      const parent = m.followupOf ? this.get(m.followupOf) : null;
      let reference;
      if (parent) {
        const anchor = await this.readThread(parent);
        this.verify(this.get(id), generation);
        reference = anchor.messageId;
        check(/^<[^<>\s]+@[^<>\s]+>$/.test(reference), '原邮件缺少有效的会话标识。');
      }
      const beforeSend = () => {
        check(!attempted, '重复投递请求已拒绝。');
        this.store.transaction(() => {
          const current = this.get(id);
          this.verify(current, generation);
          const delay = this.clock() - Date.parse(current.sendAt);
          check(delay >= 0 && delay <= 90_000, '投递窗口已过，请重新批准。');
          this.save({ ...current, status: 'sending', attemptAt: iso(this.clock()) });
        });
        attempted = true;
      };
      const result = await this.transport.send({
        account: m.account,
        to: m.to,
        subject: m.subject,
        body: m.body,
        messageId: m.messageId,
        threadId: parent?.threadId,
        inReplyTo: reference,
        beforeSend,
      });
      check(attempted && validReceipt(result, parent?.threadId), '无法核实发送结果。');
      this.save({
        ...this.get(id),
        status: 'sent',
        providerId: result.id,
        threadId: result.threadId,
        sentAt: iso(this.clock()),
      });
    } catch (error) {
      const current = this.get(id);
      if (attempted)
        this.finish(current, 'unknown', '邮箱未返回可核实的回执。仅可核对已发邮件，不会自动重试。');
      else if (current.status === 'queued') {
        if (error instanceof PublicError) this.finish(current, 'blocked', error.message);
        else this.finish(current, 'failed', '投递前未能核实账号或会话，请检查邮箱并重新批准。');
      }
    }
  }
  invalidate() {
    for (const m of this.items())
      if (m.status === 'queued' && !this.current(m))
        this.finish(m, 'blocked', '稿件或产品资料已变化，请重新复核并批准。');
  }
  async drain() {
    this.invalidate();
    const rows = this.items()
      .filter((m) => m.status === 'queued')
      .sort((a, b) => a.sendAt.localeCompare(b.sendAt));
    for (const item of rows) {
      if (this.closed || !this.enabled) break;
      const late = this.clock() - Date.parse(item.sendAt);
      if (late < 0) break;
      const current = this.get(item.id);
      if (current.status !== 'queued') continue;
      if (late > 90_000) this.finish(current, 'missed', '已错过投递时间，请重新批准。');
      else await this.deliver(item.id);
    }
  }
  tick() {
    if (this.closed) return Promise.resolve();
    if (this.active) {
      // Coalesce concurrent ticks but always inspect any approvals or edits
      // arriving after the active pass took its snapshot.
      this.again ??= this.active.then(() => {
        this.again = null;
        return this.tick();
      });
      return this.again;
    }
    this.active = (async () => {
      try {
        await this.drain();
        if (
          this.prefs().polling &&
          this.transport.state().connected &&
          (!this.nextPoll || this.clock() >= this.nextPoll)
        ) {
          this.nextPoll = this.clock() + 300_000;
          await this.runSync();
        }
      } catch {
        this.error = '邮件任务中断，请检查邮箱及本机存储。';
      }
    })().finally(() => {
      this.active = null;
    });
    return this.active;
  }
  runSync() {
    if (!this.syncing)
      this.syncing = this.sync().finally(() => {
        this.syncing = null;
      });
    return this.syncing;
  }
  async dispatch(args) {
    check(args && !this.closed, '邮件服务已关闭。');
    const { op, id } = args;
    try {
      if (op === 'connect') {
        check(!this.connecting, '正在连接邮箱。');
        this.stop();
        this.connecting = true;
        this.lastSync = null;
        this.error = '';
        this.nextPoll = 0;
        try {
          return { authUrl: await this.transport.connect() };
        } finally {
          this.connecting = false;
        }
      }
      if (op === 'disconnect') {
        this.stop('已断开邮箱，请重新批准。');
        this.db.prepare('UPDATE mail_preferences SET polling=0 WHERE mode=?').run(this.mode);
        await this.transport.disconnect();
        this.lastSync = null;
        return;
      }
      if (op === 'stop') {
        this.stop();
        return;
      }
      if (op === 'enable') {
        const { connected, account } = this.transport.state();
        check(
          args.confirmed === true &&
            !this.connecting &&
            !this.transport.state().authorizing &&
            connected &&
            account &&
            args.account === account &&
            args.mode === this.mode,
          '请先连接邮箱并确认投递权限。',
        );
        this.boundAccount = account;
        return;
      }
      if (op === 'settings') {
        check(
          Number.isInteger(args.dailyLimit) &&
            args.dailyLimit >= 1 &&
            args.dailyLimit <= 50 &&
            typeof args.polling === 'boolean',
          '每日额度须为 1 至 50 的整数。',
        );
        this.db
          .prepare('UPDATE mail_preferences SET daily_limit=?,polling=? WHERE mode=?')
          .run(args.dailyLimit, Number(args.polling), this.mode);
        this.nextPoll = 0;
        return;
      }
      if (op === 'block') {
        this.block(args.address);
        return;
      }
      if (op === 'sync') {
        await this.runSync();
        return;
      }
      if (op === 'approve' || op === 'follow') {
        this.approve(args);
        void this.tick();
        return;
      }
      const m = this.get(id);
      if (op === 'cancel') {
        check(m.status === 'queued', '只有待投递邮件可取消。');
        this.finish(m, 'cancelled', '已取消。');
        return;
      }
      if (op === 'reconcile') {
        await this.reconcile(m);
        return;
      }
      const root = m.followupOf ? this.get(m.followupOf) : m;
      check(root.status === 'sent', '请先核实已发送状态。');
      if (op === 'takeover' || op === 'optout') {
        this.store.transaction(() => this.record(root.id, op));
        return;
      }
      if (op === 'simulate') {
        check(
          this.mode === 'simulation' && replyKinds.has(args.kind),
          '只允许在模拟邮箱中添加示例回信。',
        );
        const msg = this.transport.record(root.threadId, args.kind);
        this.store.transaction(() => this.record(root.id, msg.kind, msg.id, msg.at));
        return;
      }
      throw new PublicError('不支持此操作。');
    } catch (err) {
      if (err instanceof PublicError) throw err;
      throw new PublicError('邮箱操作未完成，请检查连接和授权设置。', 502);
    }
  }
  async close() {
    this.closed = true;
    this.generation++;
    await Promise.allSettled([this.active, this.syncing]);
    await this.transport.close();
  }
}
