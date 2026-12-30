import { randomUUID, createHash } from 'node:crypto';
import { EngineError, execute, validEngine } from './engine.mjs';
import { collectWebsite, searchNews, normalizeUrl } from './sources.mjs';
import { prepare, demoSite, demoNews } from './workflow.mjs';

export class PublicError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
function requireThat(condition, message = '请检查输入内容。', status) {
  if (!condition) throw new PublicError(message, status);
}
const markets = new Set(['US', 'JP', 'DE', 'GB', 'FR', 'CN']);
const kinds = new Set(['test', 'brief', 'discover', 'draft', 'review', 'translate']);

const active = (j) => j && ['queued', 'running'].includes(j.status);
const currentDraft = (p, channelId) => p.drafts.find((d) => d.channelId === channelId);
const engineErrors = {
  missing: '没有找到所选引擎，请安装后重新启动工作台。',
  auth: '登录已失效，请在终端登录所选引擎，再测试连接。',
  quota: '引擎额度不足或请求过于频繁，请稍后重试。',
  network: '暂时无法连接模型服务，请检查网络后重试。',
  denied: '引擎请求了未授权的操作，本次结果已舍弃。',
  invalid: '引擎未返回完整的结构化结果，请重试。',
  oversize: '引擎输出过长，请精简资料后重试。',
  timeout: '引擎响应超时，任务已停止，请稍后重试。',
  incompatible: '引擎版本与当前调用方式不兼容，请检查命令行工具版本。',
  unavailable: '引擎未完成请求，请检查登录状态并在设置里测试连接。',
};

function freshDraft(p, channel, engine, writing, at) {
  const prev = currentDraft(p, channel.id);
  p.drafts.unshift({
    ...writing,
    id: randomUUID(),
    channelId: channel.id,
    channel,
    version: (prev?.version ?? 0) + 1,
    productVersion: p.version,
    engine,
    at,
    review: null,
  });
}
function target(p, kind, args) {
  if (kind === 'test' || kind === 'brief') return {};
  requireThat(p?.confirmed?.length, '请先确认产品事实。');
  if (kind === 'discover') return {};
  if (kind === 'draft') {
    const channel = p.channels?.find((c) => c.id === args.channelId);
    requireThat(channel, '请从当前媒体列表选择渠道。');
    return { channel };
  }
  const draft = p.drafts.find((d) => d.id === args.draftId);
  requireThat(
    draft && draft.productVersion === p.version && currentDraft(p, draft.channelId).id === draft.id,
    '稿件或产品事实已更新，请使用最新稿件。',
    409,
  );
  return { draft, channel: draft.channel };
}

export class Workbench {
  constructor(store, engines, io = {}) {
    this.store = store;
    this.engines = engines;
    this.io = { execute, collectWebsite, searchNews, ...io };
    this.now = () => new Date(this.io.clock?.() ?? Date.now()).toISOString();
    this.scheduled = new Map();
    this.running = null;
    if (!store.jobs().length && !engines[store.engine].installed) {
      const detected = Object.keys(engines).find((k) => engines[k].installed);
      if (detected) store.engine = detected;
    }
  }
  state() {
    return {
      engines: this.engines,
      engine: this.store.engine,
      products: this.store.products(),
      jobs: this.store.jobs(),
    };
  }
  dispatch(action, args, onEnqueue) {
    requireThat(!this.closed, '服务正在关闭。', 503);
    requireThat(args && typeof args === 'object' && !Array.isArray(args));
    const db = this.store;
    if (action === 'engine') {
      requireThat(validEngine(args.engine));
      db.engine = args.engine;
      return;
    }
    if (action === 'cancel') {
      const entry = this.scheduled.get(args.id);
      requireThat(entry && active(db.job(args.id)), '任务已结束。', 409);
      db.saveJob({ ...db.job(args.id), status: 'cancelled' });
      this.scheduled.delete(args.id);
      entry.controller.abort();
      return;
    }
    let p = typeof args.productId === 'string' && db.product(args.productId);
    let kind = args.kind;
    if (action === 'create') {
      requireThat(markets.has(args.market), '请选择目标市场。');
      const demo = args.demo === true;
      requireThat(
        demo || (typeof args.url === 'string' && args.url.length <= 2048),
        '请填写公开官网地址。',
      );
      let site;
      try {
        site = demo ? demoSite.url : normalizeUrl(args.url.trim());
      } catch {
        throw new PublicError('请使用完整的公开官网地址。');
      }
      requireThat(!new URL(site).search, '请移除网址中的查询参数，避免发送私人信息。');
      p = {
        id: randomUUID(),
        name: demo ? 'QuietDesk' : new URL(site).hostname,
        url: site,
        market: args.market,
        demo,
        version: 0,
        brief: null,
        confirmed: null,
        channels: null,
        drafts: [],
        note: '',
      };
      kind = 'brief';
    } else if (action === 'confirm') {
      requireThat(p?.brief && p.version === args.version, '产品信息已变化，请刷新后重试。', 409);
      const indices = args.indices;
      requireThat(
        Array.isArray(indices) &&
          indices.length &&
          indices.every((i) => Number.isSafeInteger(i) && i >= 0 && i < p.brief.facts.length),
        '请勾选至少一条有依据的事实。',
      );
      const selected = [...new Set(indices)].sort((a, b) => a - b);
      if (JSON.stringify(p.confirmed) !== JSON.stringify(selected)) {
        if (p.confirmed) p.version++;
        p.confirmed = selected;
        p.channels = null;
        p.note = '';
      }
      kind = 'discover';
    } else if (action === 'edit') {
      requireThat(p, '请选择产品。');
      const { channel } = target(p, 'review', args);
      const { subject, body } = args;
      requireThat(
        typeof subject === 'string' &&
          subject.trim() &&
          subject.length <= 300 &&
          typeof body === 'string' &&
          body.trim() &&
          body.length <= 6500,
        '标题和正文不能为空，标题最多 300 字，正文最多 6500 字。',
      );
      freshDraft(
        p,
        channel,
        'manual',
        {
          subject: subject.trim().replace(/\s+/g, ' '),
          body: body.trim(),
          translation: '',
        },
        this.now(),
      );
      db.saveProduct(p);
      return;
    } else requireThat(action === 'run', '未找到操作。', 404);
    requireThat(kinds.has(kind) && (kind === 'test' || p), '请选择有效的任务与产品。');
    if (kind === 'test') p = null;
    const engine = args.engine ?? db.engine;
    requireThat(validEngine(engine), '请选择有效的引擎。');
    requireThat(this.engines[engine]?.installed, engineErrors.missing, 409);
    requireThat(this.scheduled.size < 12, '队列已满，请等待当前任务完成。', 409);
    const key = p?.id ?? 'test:' + engine;
    for (const entry of this.scheduled.values())
      requireThat(entry.key !== key, '已有任务正在处理，请等待或取消。', 409);
    const { draft, channel } = target(p, kind, args);
    const job = {
      id: randomUUID(),
      kind,
      engine,
      productId: p?.id ?? null,
      version: p?.version ?? 0,
      channelId: channel?.id ?? null,
      draftId: draft?.id ?? null,
      status: 'queued',
      error: '',
      at: this.now(),
      scheduled: Boolean(onEnqueue),
      model: '',
    };
    db.transaction(() => {
      if (action === 'confirm' || action === 'create') db.saveProduct(p);
      db.saveJob(job);
      onEnqueue?.(job);
    });
    this.scheduled.set(job.id, {
      key,
      job,
      product: p,
      draft,
      channel,
      controller: new AbortController(),
    });
    this.pump();
    return job.id;
  }
  pump() {
    if (this.closed || this.running || !this.scheduled.size) return;
    const [id, task] = this.scheduled.entries().next().value;
    this.running = this.work(task)
      .catch(() => {
        // A failed persistence operation must never schedule a second execution.
        try {
          this.store.saveJob({
            ...task.job,
            status: 'unknown',
            error: '无法保存执行结果，请检查本机存储后再核实任务。',
          });
        } catch {}
      })
      .finally(() => {
        this.scheduled.delete(id);
        this.running = null;
        this.pump();
      });
  }
  async work({ job, product, channel, draft, controller }) {
    const { kind, engine, id } = job;
    const { signal } = controller;
    const db = this.store;
    db.saveJob({ ...job, status: 'running' });
    let stage = 'start';
    try {
      let site, news, sourceVersion;
      if (kind === 'brief') {
        stage = 'site';
        site = product.demo ? demoSite : await this.io.collectWebsite(product.url, { signal });
        signal.throwIfAborted();
        sourceVersion = createHash('sha256')
          .update(JSON.stringify([site.title, site.description, site.text]))
          .digest('hex');
        // Re-reading unchanged public content must not invalidate a confirmed campaign every day.
        if (job.scheduled && product.sourceVersion === sourceVersion) {
          if (active(db.job(id)) && !this.closed)
            db.saveJob({ ...job, status: 'done', unchanged: true, finishedAt: this.now() });
          return;
        }
      }
      if (kind === 'discover') {
        stage = 'news';
        news = product.demo
          ? demoNews
          : await this.io.searchNews(product.brief.query, product.market, { signal });
      }
      signal.throwIfAborted();
      stage = 'model';
      let value,
        model = '';
      if (news?.length === 0) {
        value = { channels: [], note: '本次检索没有找到对应的报道。请检查目标市场，或稍后重新检索。' };
      } else {
        const spec = prepare(kind, { product, channel, draft, site, news });
        const answer = await this.io.execute(engine, spec, { signal });
        signal.throwIfAborted();
        stage = 'result';
        value = spec.parse(answer.value);
        model = answer.model || '';
      }
      if (!active(db.job(id)) || this.closed) return;
      db.transaction(() => {
        const p = product && db.product(product.id);
        if (
          product &&
          (!p ||
            p.version !== job.version ||
            (draft && currentDraft(p, draft.channelId)?.id !== draft.id) ||
            (kind === 'draft' &&
              currentDraft(p, channel.id)?.id !== currentDraft(product, channel.id)?.id))
        ) {
          db.saveJob({ ...job, status: 'stale', error: '资料已更新，旧结果未应用。' });
          return;
        }
        switch (kind) {
          case 'brief':
            Object.assign(p, {
              version: p.version + 1,
              name: value.name,
              brief: value,
              sourceVersion,
              confirmed: null,
              channels: null,
              note: '',
            });
            break;
          case 'discover':
            Object.assign(p, value);
            break;
          case 'draft':
            freshDraft(p, channel, engine, value, this.now());
            break;
          case 'review':
            currentDraft(p, channel.id).review = value;
            break;
          case 'translate':
            currentDraft(p, channel.id).translation = value.translation;
            break;
        }
        if (p) db.saveProduct(p);
        db.saveJob({ ...job, status: 'done', model, finishedAt: this.now() });
      });
    } catch (error) {
      if (signal.aborted || !active(db.job(id))) return;
      let message;
      if (error instanceof EngineError) message = engineErrors[error.code] ?? engineErrors.unavailable;
      else if (stage === 'news') message = '暂时无法检索新闻，请检查网络后重试。';
      else if (stage === 'site') message = '官网暂时无法读取，请核对网址、页面内容和网络后重试。';
      else message = '结果缺少有效依据或格式有误，已保留原有内容。请重试。';
      db.saveJob({ ...job, status: 'failed', error: message });
    }
  }
  async close() {
    this.closed = true;
    for (const entry of this.scheduled.values()) entry.controller.abort();
    await this.running;
    this.store.close();
  }
}
