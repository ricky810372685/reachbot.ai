import { randomUUID } from 'node:crypto';
import { PublicError } from './workbench.mjs';
import { outlet } from './sources.mjs';

const kinds = new Set(['brief', 'discover', 'promote']);
const inflight = new Set(['queued', 'running']);
const formats = new Map();
const check = (value, message = '请核对日程设置。') => {
  if (!value) throw new PublicError(message, 409);
};
const iso = (value) => new Date(value).toISOString();
function localParts(at, zone) {
  let formatter = formats.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formats.set(zone, formatter);
  }
  return Object.fromEntries(
    formatter
      .formatToParts(at)
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, p.value]),
  );
}
const localDay = (at, zone) => {
  const p = localParts(at, zone);
  return `${p.year}-${p.month}-${p.day}`;
};
function dateAfter(day, count) {
  const d = new Date(day + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + count);
  return d.toISOString().slice(0, 10);
}
// There can be two matching instants at a daylight-saving transition. Pick the
// first one. A local time that does not exist is skipped for that calendar day.
function instant(day, time, zone) {
  const target = Date.parse(day + 'T' + time + ':00Z');
  const offsets = new Set();
  for (let n = -36; n <= 36; n += 6) {
    const at = target + n * 3600000;
    const p = localParts(at, zone);
    offsets.add(Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`) - at);
  }
  const found = [...offsets]
    .map((offset) => target - offset)
    .filter((at) => {
      const p = localParts(at, zone);
      return `${p.year}-${p.month}-${p.day}` === day && `${p.hour}:${p.minute}` === time;
    });
  return found.length ? Math.min(...found) : null;
}
function nextAt(after, time, zone, exists = () => false) {
  const start = localDay(after, zone);
  for (let n = 0; n < 8; n++) {
    const day = dateAfter(start, n),
      at = instant(day, time, zone);
    if (at !== null && at > after && !exists(day)) return iso(at);
  }
  throw new PublicError('暂时无法计算下次运行时间，请核对时区。', 409);
}
const parse = (row) => row && JSON.parse(row.body);

export class Scheduler {
  constructor({ app, clock = Date.now, skipChannel = () => false }) {
    this.app = app;
    this.store = app.store;
    this.clock = clock;
    this.startedAt = clock();
    this.skipChannel = skipChannel;
    this.db = app.store.db;
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY,product_id TEXT NOT NULL,kind TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(product_id,kind));
      CREATE TABLE IF NOT EXISTS schedule_runs(id TEXT PRIMARY KEY,schedule_id TEXT NOT NULL,day TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(schedule_id,day));`);
    for (const run of this.runs())
      if (run.status === 'running')
        this.saveRun({
          ...run,
          status: 'unknown',
          error: '上次执行中断，请核实任务记录。没有自动重跑。',
        });
  }
  schedules() {
    return this.db.prepare('SELECT body FROM schedules ORDER BY rowid DESC').all().map(parse);
  }
  runs() {
    return this.db.prepare('SELECT body FROM schedule_runs ORDER BY rowid DESC').all().map(parse);
  }
  schedule(id) {
    return parse(this.db.prepare('SELECT body FROM schedules WHERE id=?').get(id));
  }
  run(id) {
    return parse(this.db.prepare('SELECT body FROM schedule_runs WHERE id=?').get(id));
  }
  exists(id, day) {
    return !!this.db.prepare('SELECT 1 FROM schedule_runs WHERE schedule_id=? AND day=?').get(id, day);
  }
  saveSchedule(s) {
    this.db
      .prepare('INSERT INTO schedules VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
      .run(s.id, s.productId, s.kind, JSON.stringify(s));
  }
  saveRun(run) {
    this.db
      .prepare(
        'INSERT INTO schedule_runs VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
      )
      .run(run.id, run.scheduleId, run.day, JSON.stringify(run));
  }
  state() {
    return { schedules: this.schedules(), runs: this.runs().slice(0, 100) };
  }
  dispatch(args) {
    check(args && typeof args === 'object');
    if (args.op === 'retry') {
      check(typeof args.id === 'string');
      const run = this.run(args.id),
        s = run && this.schedule(run.scheduleId);
      check(
        run && ['missed', 'failed'].includes(run.status) && !run.retried,
        '此记录无法补跑，或已经补跑过。',
      );
      check(s?.enabled && s.version === run.scheduleVersion, '日程已经暂停或修改，请重新核对。');
      const attempt = {
        ...run,
        retried: true,
        status: 'running',
        phase: run.kind === 'brief' ? 'brief' : 'discover',
        error: '',
        jobIds: [],
        at: iso(this.clock()),
      };
      this.launch(attempt, s);
      return;
    }
    check(args.op === 'save' && kinds.has(args.kind) && typeof args.productId === 'string');
    const p = this.store.product(args.productId);
    check(p, '请选择已有产品。');
    check(
      typeof args.enabled === 'boolean' &&
        typeof args.time === 'string' &&
        /^([01]\d|2[0-3]):[0-5]\d$/.test(args.time ?? '') &&
        typeof args.zone === 'string',
    );
    let zone;
    try {
      zone = new Intl.DateTimeFormat('en', { timeZone: args.zone }).resolvedOptions().timeZone;
    } catch {
      check(false, '请选择有效时区。');
    }
    if (args.enabled && args.kind !== 'brief')
      check(p.confirmed?.length, '请先确认产品事实，再启用此日程。');
    let s = this.schedules().find((s) => s.productId === p.id && s.kind === args.kind);
    if (s && s.time === args.time && s.zone === zone && s.enabled === args.enabled) return;
    const id = s?.id ?? randomUUID();
    const next = {
      id,
      productId: p.id,
      kind: args.kind,
      time: args.time,
      zone,
      enabled: args.enabled,
      version: (s?.version ?? 0) + 1,
      nextAt: args.enabled ? nextAt(this.clock(), args.time, zone, (day) => this.exists(id, day)) : null,
    };
    this.saveSchedule(next);
    if (s)
      for (const run of this.runs())
        if (run.scheduleId === id && run.status === 'running') {
          this.cancelRun(run, '日程已暂停或修改，本次准备已停止。');
        }
  }
  cancelRun(run, error) {
    const id = run.jobIds.at(-1),
      job = id && this.store.job(id);
    if (inflight.has(job?.status)) {
      try {
        this.app.dispatch('cancel', { id });
      } catch {}
    }
    this.saveRun({ ...run, status: 'cancelled', error });
  }
  launch(run, s, args = {}) {
    const engine = run.engine ?? this.store.engine;
    try {
      this.app.dispatch('run', { kind: run.phase, productId: run.productId, engine, ...args }, (job) => {
        const current = this.schedule(s.id);
        check(current?.enabled && current.version === run.scheduleVersion, '日程已变化。');
        this.saveRun({ ...run, engine, status: 'running', jobIds: [...run.jobIds, job.id], error: '' });
      });
    } catch {
      this.saveRun({
        ...run,
        engine,
        status: 'failed',
        error: '本次任务未能启动，请检查产品资料、引擎或正在运行的任务。',
      });
    }
  }
  advance(run) {
    const s = this.schedule(run.scheduleId);
    if (!s?.enabled || s.version !== run.scheduleVersion)
      return this.cancelRun(run, '日程已暂停或修改，本次准备已停止。');
    const job = this.store.job(run.jobIds.at(-1));
    if (inflight.has(job?.status)) return;
    if (job?.status !== 'done') {
      const status =
        job?.status === 'cancelled' ? 'cancelled' : job?.status === 'unknown' ? 'unknown' : 'failed';
      this.saveRun({ ...run, status, error: job?.error || '本次任务没有完成，请查看任务记录。' });
      return;
    }
    if (run.kind !== 'promote' || run.phase === 'review') {
      this.saveRun({ ...run, status: 'done', error: '', finishedAt: iso(this.clock()) });
      return;
    }
    const p = this.store.product(run.productId);
    if (run.phase === 'discover') {
      const channel = p?.channels?.find(
        (c) =>
          !p.drafts.some(
            (d) =>
              d.productVersion === p.version &&
              (d.channelId === c.id || (d.channel?.url && c.url && outlet(d.channel) === outlet(c))),
          ) && !this.skipChannel(p.id, c),
      );
      if (!channel) {
        this.saveRun({
          ...run,
          status: 'done',
          note: '没有尚待撰写的新媒体候选。',
          finishedAt: iso(this.clock()),
        });
        return;
      }
      this.launch({ ...run, phase: 'draft', channelId: channel.id }, s, { channelId: channel.id });
    } else {
      const draft = p?.drafts.find(
        (d) => d.channelId === run.channelId && d.productVersion === p.version,
      );
      if (!draft) {
        this.saveRun({ ...run, status: 'failed', error: '稿件或产品资料已变化，请核实后重新安排。' });
        return;
      }
      this.launch({ ...run, phase: 'review', draftId: draft.id }, s, { draftId: draft.id });
    }
  }
  tick() {
    const at = this.clock();
    for (const run of this.runs()) if (run.status === 'running') this.advance(run);
    for (let s of this.schedules()) {
      if (!s.enabled || !s.nextAt) continue;
      let due = Date.parse(s.nextAt),
        count = 0;
      while (due <= at && count++ < 366) {
        const day = localDay(due, s.zone);
        if (!this.exists(s.id, day)) {
          const onTime = due >= this.startedAt && at - due <= 90000;
          const run = {
            id: randomUUID(),
            scheduleId: s.id,
            scheduleVersion: s.version,
            day,
            productId: s.productId,
            kind: s.kind,
            at: iso(due),
            status: onTime ? 'running' : 'missed',
            error: onTime ? '' : '服务未在计划时间运行，可以手动补跑一次。',
            jobIds: [],
            retried: false,
            phase: s.kind === 'brief' ? 'brief' : 'discover',
            engine: this.store.engine,
          };
          if (run.status === 'running') this.launch(run, s);
          else this.saveRun(run);
        }
        const next = nextAt(due, s.time, s.zone, (day) => this.exists(s.id, day));
        s = { ...s, nextAt: next };
        this.saveSchedule(s);
        due = Date.parse(next);
      }
      if (due <= at)
        this.saveSchedule({ ...s, nextAt: nextAt(at, s.time, s.zone, (day) => this.exists(s.id, day)) });
    }
  }
}
