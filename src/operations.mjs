import { Gmail } from './gmail.mjs';
import { MailService, localDay } from './mail.mjs';
import { Scheduler } from './scheduler.mjs';
import { PublicError } from './workbench.mjs';

// All triggers go through the same task and mail queues. Rendering state is read-only.
export class Operations {
  constructor({ app, clock = Date.now, mailMode = 'simulation', transport }) {
    this.app = app;
    this.clock = clock;
    this.mail = new MailService({
      store: app.store,
      clock,
      mode: mailMode,
      transport:
        transport ?? (mailMode === 'gmail' ? new Gmail({ workspace: app.store.workspace }) : undefined),
    });
    this.scheduler = new Scheduler({ app, clock, skipChannel: (id, c) => this.mail.skipChannel(id, c) });
  }
  start() {
    const tick = () => this.tick();
    tick();
    this.interval = setInterval(tick, 15_000);
    this.interval.unref();
  }
  tick() {
    if (this.closed) return;
    try {
      this.scheduler.tick();
      this.failure = '';
    } catch {
      this.failure = '日程未能执行，请检查本机存储和任务记录。';
    }
    return this.mail.tick();
  }
  async dispatch(action, body) {
    if (this.closed) throw new PublicError('服务正在关闭。', 503);
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new PublicError('请检查输入内容。');
    if (action === 'mail') return this.mail.dispatch(body);
    if (action === 'schedule') return this.scheduler.dispatch(body);
    this.app.dispatch(action, body);
    if (action === 'edit' || action === 'confirm') this.mail.invalidate();
  }
  state() {
    const base = this.app.state(),
      mail = this.mail.state(),
      schedule = this.scheduler.state();
    const day = localDay(this.clock());
    const today = (stamp) => stamp && localDay(stamp) === day;
    const runs = this.scheduler.runs();
    const report = {
      day,
      prepared: base.products.reduce(
        (sum, p) => sum + p.drafts.filter((d) => d.engine !== 'manual' && today(d.at)).length,
        0,
      ),
      sent: mail.items.filter((m) => m.status === 'sent' && today(m.sentAt)).length,
      replies: mail.items
        .filter((m) => !m.followupOf)
        .reduce((n, m) => n + m.events.filter((e) => e.kind === 'reply' && today(e.at)).length, 0),
      missed:
        runs.filter((r) => r.status === 'missed' && today(r.at)).length +
        mail.items.filter((m) => m.status === 'missed' && today(m.sendAt)).length,
      failed:
        runs.filter((r) => ['failed', 'unknown'].includes(r.status) && today(r.at)).length +
        mail.items.filter(
          (m) => ['blocked', 'failed', 'unknown'].includes(m.status) && today(m.attemptAt || m.sendAt),
        ).length,
    };
    return { ...base, mail, ...schedule, report, scheduleError: this.failure || '' };
  }
  async close() {
    this.closed = true;
    clearInterval(this.interval);
    await this.mail.close();
  }
}
