const app = document.querySelector('#app');
const names = { codex: 'Codex', antigravity: 'Antigravity', manual: '手动编辑' };
const markets = { US: '美国', JP: '日本', GB: '英国', DE: '德国', FR: '法国', CN: '中国' };
const kinds = {
  brief: '整理官网资料',
  discover: '发现媒体渠道',
  draft: '撰写投稿草稿',
  review: '复核投稿内容',
  translate: '生成中文对照',
  test: '测试引擎连接',
};
const statuses = {
  queued: '排队中',
  running: '处理中',
  done: '已完成',
  failed: '未完成',
  cancelled: '已取消',
  unknown: '待核实',
  stale: '资料已更新',
};
const icons = {
  products:
    '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
  tasks: '<path d="M4 5h16v13H4zM4 12h5l2 3h2l2-3h5"/>',
  schedules:
    '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M8 3v4m8-4v4M4 10h16m-11 4h2m3 0h2m-7 3h2"/>',
  settings:
    '<path d="M12 3l2 3 3-1 2 3-2 3 2 3-2 3-3-1-2 3-2-3-3 1-2-3 2-3-2-3 2-3 3 1z"/><circle cx="12" cy="11" r="3"/>',
};
let state = null,
  view = 'products',
  activeProduct = '',
  activeDraft = '',
  editing = false,
  postBusy = false,
  pendingRefresh = false,
  noticeTimer,
  pendingDraft = null;
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name] ?? ''}</svg>`;
const href = (value) => {
  try {
    const u = new URL(value);
    return ['http:', 'https:'].includes(u.protocol) ? esc(u.href) : '#';
  } catch {
    return '#';
  }
};
const link = (url, text, cls = '') => {
  let demo = false;
  try {
    demo = new URL(url).hostname.endsWith('.example');
  } catch {}
  return demo || href(url) === '#'
    ? `<span class="${cls}">${esc(text)}</span>`
    : `<a href="${href(url)}" class="${cls}" target="_blank" rel="noopener noreferrer">${esc(text)} ↗</a>`;
};
const time = (value) => {
  const d = new Date(value);
  return Number.isFinite(d.valueOf())
    ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '';
};
const product = () => state.products.find((p) => p.id === activeProduct) ?? state.products[0];
const busy = (p, kind) =>
  state.jobs.some(
    (j) =>
      j.productId === p?.id && (!kind || j.kind === kind) && ['queued', 'running'].includes(j.status),
  );
const button = (text, action, attrs = '', primary = false) =>
  `<button type="button" class="button ${primary ? 'primary' : ''}" data-action="${action}" ${attrs}>${text}</button>`;
function notify(message, error = false) {
  const n = document.querySelector('#notice');
  n.textContent = message;
  n.classList.toggle('error', error);
  n.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (n.hidden = true), error ? 9000 : 4000);
}
function followRequestedDraft() {
  if (!pendingDraft) return;
  const p = state.products.find((p) => p.id === pendingDraft.productId),
    d = p?.drafts.find(
      (d) => d.channelId === pendingDraft.channelId && !pendingDraft.ids.includes(d.id),
    );
  if (d) {
    activeProduct = p.id;
    activeDraft = d.id;
    pendingDraft = null;
  }
}
function apply(next) {
  state = next;
  followRequestedDraft();
  if (!state.products.some((p) => p.id === activeProduct)) {
    activeProduct = state.products[0]?.id ?? '';
    activeDraft = '';
  }
  render();
}
const currentDraft = (p, d) =>
  d && d.productVersion === p.version && p.drafts.find((x) => x.channelId === d.channelId)?.id === d.id;
function latestJobs(p) {
  const seen = new Set();
  return state.jobs.filter((j) => {
    if (j.productId !== p.id || seen.has(j.kind)) return false;
    seen.add(j.kind);
    return ['queued', 'running', 'failed', 'unknown', 'stale', 'cancelled'].includes(j.status);
  });
}
function connectionStatus(id) {
  const e = state.engines[id],
    j = state.jobs.find((j) => j.kind === 'test' && j.engine === id);
  if (!e?.installed) return { text: '未检测到', cls: 'gray' };
  if (!j) return { text: '已安装 · 尚未测试', cls: 'gray' };
  return {
    text:
      j.status === 'done'
        ? '连接测试通过'
        : ['running', 'queued'].includes(j.status)
          ? '正在测试连接'
          : '连接测试未通过',
    cls: j.status === 'done' ? '' : ['running', 'queued'].includes(j.status) ? 'gray' : 'amber',
  };
}

let polling = false,
  revision = 0,
  disconnected = false;
async function refresh() {
  if (polling || postBusy) return;
  const start = revision;
  polling = true;
  try {
    const response = await fetch('/api/state', { cache: 'no-store' });
    if (!response.ok) throw Error();
    const next = await response.json();
    if (revision !== start || postBusy) return;
    if (
      editing ||
      document.querySelector('dialog[open]') ||
      document.activeElement?.matches('input,textarea,select')
    ) {
      if (JSON.stringify(next) !== JSON.stringify(state)) {
        state = next;
        pendingRefresh = true;
      }
      return;
    }
    if (disconnected || JSON.stringify(next) !== JSON.stringify(state)) apply(next);
    disconnected = false;
  } catch {
    if (!state || !app.querySelector('.layout')) {
      state = null;
      app.innerHTML =
        '<div class="boot"><span class="brand-mark">r</span><p>暂时无法打开工作台，请检查本地服务。</p><button class="button" type="button" data-action="reload">重新连接</button></div>';
    } else if (!disconnected) notify('工作台暂时断开连接。已保留当前内容，正在重连。', true);
    disconnected = true;
  } finally {
    polling = false;
  }
}
async function post(action, payload) {
  if (postBusy) return;
  postBusy = true;
  revision++;
  try {
    const response = await fetch(`/api/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Reachbot-Token': state.token },
      body: JSON.stringify(payload),
    });
    const next = await response.json();
    if (!response.ok) {
      notify(next.error || '操作暂时未完成，请重试。', true);
      return false;
    }
    apply(next);
    return true;
  } catch (error) {
    notify('暂时无法保存操作，请检查本地服务并重试。', true);
    return false;
  } finally {
    postBusy = false;
  }
}
function nav() {
  const running = state.jobs.filter((j) => ['running', 'queued'].includes(j.status)).length;
  return `<aside class="sidebar"><a class="brand" href="/" aria-label="ReachBot 首页"><span class="brand-mark">r</span><span>reachbot<span class="brand-dot">.</span></span></a><div class="brand-sub">本地推广工作台</div><nav class="nav" aria-label="主导航">${[
    ['products', '产品与素材'],
    ['tasks', '收件箱与任务'],
    ['schedules', '日程'],
    ['settings', '设置'],
  ]
    .map(
      ([id, label]) =>
        `<button type="button" data-view="${id}" class="${view === id ? 'active' : ''}" ${view === id ? 'aria-current="page"' : ''}>${icon(id)}<span>${label}</span>${id === 'tasks' && running ? `<span class="count">${running}</span>` : ''}</button>`,
    )
    .join(
      '',
    )}</nav><div class="sidebar-bottom"><div class="local-status"><span class="status-dot"></span>本地工作台 <span class="tag gray">预览版</span></div><div class="footnote">产品与草稿保存在这台电脑上</div></div></aside>`;
}
function heading(title, subtitle, action = '') {
  return `<div class="page-heading"><div><h1>${title}</h1><p class="muted">${subtitle}</p></div>${action}</div>`;
}
function stats() {
  return `<div class="stats">${[
    ['我的产品', state.products.length, '个产品'],
    ['发现媒体', state.products.reduce((n, p) => n + (p.channels?.length ?? 0), 0), '个推广机会'],
    [
      '投稿草稿',
      state.products.reduce(
        (n, p) =>
          n +
          new Set(p.drafts.filter((d) => d.productVersion === p.version).map((d) => d.channelId)).size,
        0,
      ),
      '份可编辑草稿',
    ],
  ]
    .map(
      ([label, n, unit]) =>
        `<div class="stat"><div class="stat-label">${label}<span aria-hidden="true">↗</span></div><div class="stat-value">${n}<small>${unit}</small></div></div>`,
    )
    .join('')}</div>`;
}
function empty() {
  return `<section class="card"><div class="empty-hero"><h2>添加产品，开始准备投稿</h2><p>整理产品事实、查找相关报道，再生成适合目标媒体的草稿。</p><div class="empty-actions">${button('＋ 添加第一个产品', 'add', '', true)}${button('试用虚构示例', 'add-demo')}</div></div><div class="workflow">${[
    ['了解你的产品', '整理官网事实与素材，确认你想分享的价值。'],
    ['找到合适的媒体', '按目标市场发现相关报道，核对每一条来源。'],
    ['写好第一次介绍', '生成贴合媒体的草稿，修改后由你决定下一步。'],
  ]
    .map(
      ([title, text], i) =>
        `<div class="workflow-step"><span class="step-number">0${i + 1}</span><div><h3>${title}</h3><p>${text}</p></div></div>`,
    )
    .join(
      '',
    )}</div></section><div class="disclaimer"><span aria-hidden="true">⌑</span>AI 分析时，必要的公开资料会发送给你选择的引擎。此预览版仅生成草稿，不发送邮件。</div><div class="bottom-grid"><div class="hint-card"><h3>使用建议</h3><p>先核对官网事实和媒体报道，再使用生成的草稿。投稿入口需要单独确认。</p></div><div class="card connection"><h3>AI 引擎</h3><p class="muted">随时在设置中选择合适的引擎。</p>${Object.entries(
    state.engines,
  )
    .map(
      ([id, e]) =>
        `<div class="connection-row">${esc(names[id])}<span class="tag ${connectionStatus(id).cls}">${connectionStatus(id).text}</span></div>`,
    )
    .join('')}</div></div>`;
}
function productHeader(p) {
  return `<div class="card product-details"><div class="product-top"><div class="product-title"><span class="product-icon">${esc((p.name || 'P').slice(0, 1))}</span><div><h2>${esc(p.name || '正在整理产品')}</h2>${p.demo ? '<span class="small-link muted">虚构产品 · 演示资料</span>' : link(p.url, p.url, 'small-link')}</div></div><div><span class="tag">${esc(markets[p.market] || p.market)}</span> ${p.demo ? '<span class="tag amber">虚构示例</span>' : ''}</div></div><div class="steps"><span class="${p.brief ? 'done' : ''}">01 产品事实</span><span class="${p.confirmed ? 'done' : ''}">02 媒体发现</span><span class="${p.drafts.length ? 'done' : ''}">03 投稿草稿</span></div>${p.note ? `<p class="muted section-gap">${esc(p.note)}</p>` : ''}</div>`;
}
function facts(p) {
  const confirmed = p.confirmed !== null;
  return `<section class="card section-gap"><div class="card-head"><h2>核对产品事实</h2><span class="tag ${confirmed ? '' : 'amber'}">${confirmed ? '已确认' : '等待确认'}</span></div><form id="facts-form" data-product="${esc(p.id)}" data-version="${p.version}"><div class="facts">${p.brief.missing?.length ? `<div class="missing">待补充 ${p.brief.missing.map(esc).join('、')}</div>` : ''}${p.brief.facts.map((f, i) => `<label class="fact"><input type="checkbox" name="fact" value="${i}" ${!confirmed || p.confirmed.includes(i) ? 'checked' : ''}><span class="fact-text">${esc(f.text)}<span class="quote">${esc(f.quote)}</span></span></label>`).join('')}${!p.brief.facts.length ? '<p class="muted">当前资料不足以核实产品事实。请检查官网文字后重新分析。</p>' : ''}</div><div class="card-foot"><span class="muted">仅选择与官网一致的事实，用于后续写作。</span><div class="draft-actions">${button('重新分析', 'brief', `data-product="${esc(p.id)}" ${busy(p) ? 'disabled' : ''}`)}<button class="button primary" type="submit" ${!p.brief.facts.length || busy(p) ? 'disabled' : ''}>${confirmed ? '确认并重新发现' : '确认事实，发现媒体'} ↗</button></div></div></form></section>`;
}
function channels(p) {
  return `<section class="section-gap"><div class="page-heading"><div><h2>媒体候选</h2><p class="muted">基于相关报道发现媒体，投稿入口仍需你核对。</p></div>${button('重新发现', 'discover', `data-product="${esc(p.id)}" ${busy(p) ? 'disabled' : ''}`)}</div>${p.channels.length ? `<div class="channels">${p.channels.map((c) => `<article class="card channel"><h3>${link(c.url, c.name)}</h3><p>${esc(c.reason)}</p><div class="channel-evidence">${link(c.sourceUrl, c.title || '查看相关报道')}</div><div class="quote">推荐切入点 ${esc(c.angle)}</div><div class="channel-bottom"><span class="tag amber">投稿入口待核实</span><div class="draft-actions">${p.drafts.some((d) => d.channelId === c.id) ? button('查看草稿', 'history', `data-id="${esc(p.drafts.find((d) => d.channelId === c.id).id)}" ${editing ? 'disabled' : ''}`) : ''}${button(p.drafts.some((d) => d.channelId === c.id) ? '重新撰写' : '撰写草稿', 'draft', `data-channel="${esc(c.id)}" ${busy(p) || editing ? 'disabled' : ''}`, true)}</div></div></article>`).join('')}</div>` : '<div class="card simple-empty">这次没有找到可以核实的媒体候选。可以更换市场，或补充更明确的产品资料。</div>'}</section>`;
}
function draftPanel(p) {
  const d = p.drafts.find((x) => x.id === activeDraft) ?? p.drafts[0];
  if (!d) return '';
  activeDraft = d.id;
  const c = d.channel ?? p.channels?.find((x) => x.id === d.channelId),
    current = currentDraft(p, d),
    outdated = d.productVersion !== p.version;
  return `<section class="section-gap"><div class="page-heading"><div><h2>投稿草稿</h2><p class="muted">${esc(c?.name || '投稿草稿')} · ${esc(names[d.engine] || d.engine)} · 版本 ${d.version}</p></div><span class="tag ${current ? 'gray' : 'amber'}">${outdated ? '产品资料已更新 · 过期稿件' : current ? '最新稿件 · 未投递' : '历史版本 · 只读'}</span></div><div class="draft-selectors" aria-label="切换媒体稿件">${[
    ...new Set(p.drafts.map((x) => x.channelId)),
  ]
    .map((id) => {
      const latest = p.drafts.find((x) => x.channelId === id),
        channel = latest.channel ?? p.channels?.find((x) => x.id === id);
      return `<button class="button ${id === d.channelId ? 'selected' : ''}" type="button" data-action="history" data-id="${esc(latest.id)}" ${editing ? 'disabled' : ''}>${esc(channel?.name ?? '媒体草稿')}</button>`;
    })
    .join(
      '',
    )}</div>${!current ? '<p class="muted">此版本仅供查阅和导出。请在媒体列表生成新稿，或切换到该媒体最新版本。</p>' : ''}<div class="draft-layout"><div class="card"><div class="card-head"><h2>${editing ? '编辑草稿' : '投稿草稿'}</h2><div class="draft-actions">${editing ? button('取消编辑', 'discard') : button('编辑', 'edit', `${!current ? 'disabled' : ''}`)}${button('复制', 'copy', `${editing ? 'disabled' : ''}`)}${button('导出', 'export', `${editing ? 'disabled' : ''}`)}</div></div><div class="draft-body">${editing ? `<form class="edit-form" id="edit-form"><label for="draft-subject">标题</label><input id="draft-subject" name="subject" maxlength="300" required value="${esc(d.subject)}"><label for="draft-body">正文</label><textarea id="draft-body" name="body" required maxlength="6500">${esc(d.body)}</textarea><button class="button primary" type="submit">保存为新版本</button><p class="privacy-copy">保存后复核和中文对照失效。请按需点击复核或生成中文对照。</p></form>` : `<span class="draft-label">标题</span><div class="mail-subject">${esc(d.subject)}</div><div class="mail-body">${esc(d.body)}</div>`}</div>${d.translation && !editing ? `<div class="translation"><h3>中文对照</h3><p>${esc(d.translation)}</p></div>` : ''}</div><aside class="draft-side"><div class="card side-card"><h3>内容复核</h3><p>核对事实、语气和收件要求，再决定如何使用这份草稿。</p>${d.review ? `<div class="review">${esc(d.review.summary)}${d.review.issues.length ? `<ul>${d.review.issues.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}</div>` : '<span class="tag amber">尚未复核</span>'}<div class="draft-actions section-gap">${button('复核草稿', 'review', `${busy(p) || editing || !current ? 'disabled' : ''}`)}${button('中文对照', 'translate', `${busy(p) || editing || !current ? 'disabled' : ''}`)}</div></div><div class="card side-card"><h3>稿件历史</h3>${p.drafts
    .filter((x) => x.channelId === d.channelId)
    .map(
      (x) =>
        `<button class="history-item ${x.id === d.id ? 'active' : ''}" type="button" data-action="history" data-id="${esc(x.id)}" ${editing ? 'disabled' : ''}>版本 ${x.version} · ${esc(time(x.at))}<br>${esc(names[x.engine] || x.engine)}</button>`,
    )
    .join('')}</div></aside></div></section>`;
}
function jobRow(j) {
  const running = ['queued', 'running'].includes(j.status);
  const p = state.products.find((p) => p.id === j.productId);
  return `<div class="job-row"><span class="job-symbol">${running ? '<span class="loader"></span>' : j.status === 'done' ? '✓' : j.status === 'failed' ? '!' : '·'}</span><div class="job-info"><div class="job-title">${esc(kinds[j.kind] || '任务')}${p ? ` · ${esc(p.name || '新产品')}` : ''}</div><div class="job-meta">${esc(names[j.engine] || j.engine)} · ${esc(time(j.at))}${j.model ? ` · ${esc(j.model)}` : ''}</div>${running && ['draft', 'review', 'translate'].includes(j.kind) ? `<p class="job-meta">所选资料与稿件正发送给 ${esc(names[j.engine])} 处理。</p>` : ''}${j.error ? `<div class="job-error">${esc(j.error)}</div>` : ''}</div><span class="tag ${['failed', 'unknown'].includes(j.status) ? 'amber' : j.status === 'done' ? '' : 'gray'}">${esc(statuses[j.status] || j.status)}</span>${running ? button('取消', 'cancel', `data-id="${esc(j.id)}"`) : ''}</div>`;
}
function productView() {
  const p = product();
  return (
    heading(
      '产品与素材',
      '核对产品资料，寻找媒体并准备投稿草稿。',
      button('＋ 添加产品', 'add', '', true),
    ) +
    stats() +
    (p
      ? `<div class="product-tabs" aria-label="产品切换">${state.products.map((x) => `<button type="button" data-product-select="${esc(x.id)}" class="${x.id === p.id ? 'selected' : ''}">${esc(x.name || '新产品')}${x.demo ? ' · 示例' : ''}</button>`).join('')}</div>${productHeader(p)}${latestJobs(p).length ? `<div class="card section-gap job-list">${latestJobs(p).slice(0, 2).map(jobRow).join('')}</div>` : ''}${p.brief ? facts(p) : `<div class="card section-gap simple-empty">${busy(p) ? '<span class="loader"></span> 正在读取官网，整理产品事实…' : `产品事实还没有准备好。${button('开始分析', 'brief', `data-product="${esc(p.id)}"`, true)}`}</div>`}${p.channels ? channels(p) : p.confirmed ? `<div class="card section-gap simple-empty">${busy(p, 'discover') ? '<span class="loader"></span> 正在整理媒体候选…' : `媒体发现尚未完成。${button('重试媒体发现', 'discover', `data-product="${esc(p.id)}"`, true)}`}</div>` : ''}${draftPanel(p)}<div class="disclaimer">分析、发现、写作、复核和翻译时，所选资料与稿件会发送给当前引擎 ${esc(names[state.engine])}。此预览版不发送邮件。</div>`
      : empty())
  );
}
function tasksView() {
  return (
    heading('收件箱与任务', '每一步都有记录，进度与结果都在这里。') +
    `<div class="card"><div class="card-head"><h2>任务记录</h2><span class="tag gray">${state.jobs.length} 条记录</span></div>${state.jobs.length ? `<div class="job-list">${state.jobs.map(jobRow).join('')}</div>` : '<div class="simple-empty">还没有任务。添加产品，开始第一次探索。</div>'}</div><div class="hint-card section-gap"><h3>邮件收件箱将在后续版本开放</h3><p>当前版本专注于资料、媒体发现和投稿草稿，你可以复制或导出内容使用。</p></div>`
  );
}
function scheduleView() {
  return (
    heading('日程', '查看计划中的定期任务功能。') +
    `<section class="card empty-hero"><span class="tag gray">后续阶段</span><h2 class="section-gap">定期发现与官网同步</h2><p>后续可在这里设置官网同步、媒体发现和日报。<br>当前版本请在产品页手动发起任务。</p>${button('回到产品', 'products', '', true)}</section><div class="hint-card section-gap"><h3>日程运行条件</h3><p>日程运行需要本地服务保持开启。当前版本没有安装常驻服务，也不会自动补跑任务。</p></div>`
  );
}
function settingsView() {
  return (
    heading('设置', '选择当前引擎，并分别测试真实连接。') +
    `<div class="settings-grid">${Object.entries(state.engines)
      .map(
        ([id, e]) =>
          `<section class="card engine-card ${state.engine === id ? 'selected' : ''}"><div class="engine-logo" aria-hidden="true">${id === 'codex' ? '⌘' : '✧'}</div><h2>${esc(names[id])}</h2><p>使用本机已安装的命令行工具运行分析与写作。</p><span class="tag ${connectionStatus(id).cls}">${connectionStatus(id).text}</span> ${e.version ? `<span class="muted">${esc(e.version)}</span>` : ''}<div class="engine-actions">${button(state.engine === id ? '当前引擎' : '设为当前', 'engine', `data-engine="${id}" ${!e.installed || state.engine === id ? 'disabled' : ''}`, state.engine !== id)}${button('测试连接', 'test', `data-engine="${id}" ${!e.installed || state.jobs.some((j) => j.kind === 'test' && j.engine === id && ['queued', 'running'].includes(j.status)) ? 'disabled' : ''}`)}</div></section>`,
      )
      .join(
        '',
      )}</div><div class="card info-block section-gap"><h3>关于资料与隐私</h3><p>产品与稿件保存在这台电脑。分析、撰写、复核及翻译时，所选材料和稿件会交给当前引擎处理。请勿填写私人或保密信息。媒体检索会将关键词交给 Google 新闻。连接测试只使用虚构资料。页面打开时不会发起模型任务。</p></div><div class="card section-gap"><div class="card-head"><h2>连接测试记录</h2></div>${
      state.jobs.some((j) => j.kind === 'test')
        ? `<div class="job-list">${state.jobs
            .filter((j) => j.kind === 'test')
            .slice(0, 5)
            .map(jobRow)
            .join('')}</div>`
        : '<div class="simple-empty">安装状态已检测。点击测试连接，验证实际分析能力。</div>'
    }</div>`
  );
}
function render() {
  if (!state) return;
  if (!editing) followRequestedDraft();
  const titles = { products: '产品与素材', tasks: '收件箱与任务', schedules: '日程', settings: '设置' };
  app.innerHTML = `<div class="layout">${nav()}<main class="main"><header class="topbar"><span class="breadcrumb">工作台 <span aria-hidden="true">／</span> <strong>${titles[view]}</strong></span><div class="top-actions"><button class="engine-pill" type="button" data-view="settings"><span class="status-dot ${connectionStatus(state.engine).cls}"></span>当前 ${esc(names[state.engine] || state.engine)} <span aria-hidden="true">⌄</span></button><span class="avatar" aria-label="本地工作区">RB</span></div></header><div class="content">${({ products: productView, tasks: tasksView, schedules: scheduleView, settings: settingsView }[view] ?? productView)()}</div></main></div>`;
  pendingRefresh = false;
}
function exportDraft(d, p) {
  const channel = d.channel ?? p.channels?.find((c) => c.id === d.channelId);
  const text = [
    `# ${d.subject}`,
    '',
    d.body,
    '',
    d.translation ? '## 中文对照\n\n' + d.translation : '',
    `\n产品 ${p.name}\n媒体 ${channel?.name || ''}\n版本 ${d.version}\n来源 ${p.url}\n${channel?.sourceUrl || ''}\n仅为草稿，未投递`,
  ]
    .filter(Boolean)
    .join('\n');
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' }),
    url = URL.createObjectURL(blob),
    a = document.createElement('a');
  a.href = url;
  a.download = `reachbot-draft-v${d.version}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
document.addEventListener('click', async (event) => {
  if (editing && event.target.closest('a.brand')) {
    event.preventDefault();
    notify('请先保存或取消编辑。');
    return;
  }
  const tab = event.target.closest('[data-view]');
  if (tab) {
    if (editing) {
      notify('请先保存或取消编辑。');
      return;
    }
    view = tab.dataset.view;
    render();
    return;
  }
  const selection = event.target.closest('[data-product-select]');
  if (selection) {
    if (editing) {
      notify('请先保存或取消编辑。');
      return;
    }
    activeProduct = selection.dataset.productSelect;
    activeDraft = '';
    render();
    return;
  }
  const target = event.target.closest('[data-action]');
  if (!target || target.disabled) return;
  const a = target.dataset.action;
  if (editing && a !== 'discard') {
    notify('请先保存或取消编辑。');
    return;
  }
  const p = state && product(),
    d = p?.drafts.find((d) => d.id === activeDraft) ?? p?.drafts[0];
  if (a === 'reload') {
    refresh();
    return;
  }
  if (a === 'add' || a === 'add-demo') {
    document.querySelector('#add-dialog').showModal();
    if (a === 'add-demo') document.querySelector('#product-market').focus();
    return;
  }
  if (a === 'close-dialog') {
    document.querySelector('#add-dialog').close();
    return;
  }
  if (a === 'demo') {
    const market = document.querySelector('#product-market').value,
      ok = await post('create', { url: '', market, demo: true });
    if (ok) {
      document.querySelector('#add-dialog').close();
      view = 'products';
      activeProduct = state.products[0]?.id;
      activeDraft = '';
      render();
    }
    return;
  }
  if (a === 'products') {
    view = 'products';
    render();
    return;
  }
  if (a === 'engine') {
    await post('engine', { engine: target.dataset.engine });
    return;
  }
  if (a === 'test') {
    await post('run', { kind: 'test', engine: target.dataset.engine });
    return;
  }
  if (a === 'cancel') {
    await post('cancel', { id: target.dataset.id });
    return;
  }
  if (a === 'history') {
    activeDraft = target.dataset.id;
    render();
    return;
  }
  if (a === 'edit') {
    if (!currentDraft(p, d)) {
      notify('请使用当前产品资料对应的最新稿件。');
      return;
    }
    editing = true;
    render();
    return;
  }
  if (a === 'discard') {
    editing = false;
    render();
    return;
  }
  if (a === 'export' && d) {
    exportDraft(d, p);
    return;
  }
  if (a === 'copy' && d) {
    try {
      await navigator.clipboard.writeText(d.subject + '\n\n' + d.body);
      notify('草稿已复制。');
    } catch {
      notify('复制未完成，可以使用导出保存。', true);
    }
    return;
  }
  if (['brief', 'discover', 'draft', 'review', 'translate'].includes(a)) {
    if (['review', 'translate'].includes(a) && !currentDraft(p, d)) {
      notify('请使用当前产品资料对应的最新稿件。');
      return;
    }
    if (a === 'draft')
      pendingDraft = {
        productId: p.id,
        channelId: target.dataset.channel,
        ids: p.drafts.map((x) => x.id),
      };
    const ok = await post('run', {
      kind: a,
      productId: p.id,
      ...(a === 'draft' ? { channelId: target.dataset.channel } : {}),
      ...(['review', 'translate'].includes(a) ? { draftId: d.id } : {}),
    });
    if (!ok && a === 'draft') pendingDraft = null;
    return;
  }
});
document.addEventListener('submit', async (event) => {
  const form = event.target;
  event.preventDefault();
  if (postBusy) return;
  if (form.id === 'add-form') {
    const data = new FormData(form),
      ok = await post('create', { url: data.get('url'), market: data.get('market'), demo: false });
    if (ok) {
      document.querySelector('#add-dialog').close();
      activeProduct = state.products[0]?.id;
      activeDraft = '';
      view = 'products';
      form.reset();
      render();
    }
    return;
  }
  if (form.id === 'facts-form') {
    if (editing) {
      notify('请先保存或取消编辑。');
      return;
    }
    const indices = [...form.querySelectorAll('input[name="fact"]:checked')].map((x) => Number(x.value));
    if (!indices.length) {
      notify('请至少选择一条可以确认的产品事实。');
      return;
    }
    await post('confirm', {
      productId: form.dataset.product,
      version: Number(form.dataset.version),
      indices,
    });
    return;
  }
  if (form.id === 'edit-form') {
    const p = product(),
      d = p.drafts.find((x) => x.id === activeDraft) ?? p.drafts[0],
      data = new FormData(form);
    const ok = await post('edit', {
      productId: p.id,
      draftId: d.id,
      subject: data.get('subject'),
      body: data.get('body'),
    });
    if (ok) {
      editing = false;
      activeDraft = product().drafts[0]?.id;
      render();
      notify('已保存新版本，可以重新复核。');
    }
    return;
  }
});
document.addEventListener('focusout', () =>
  setTimeout(() => {
    if (
      pendingRefresh &&
      !editing &&
      !document.querySelector('dialog[open]') &&
      !document.activeElement?.matches('input,textarea,select')
    )
      render();
  }, 0),
);
document.querySelector('#add-dialog').addEventListener('close', () => {
  if (pendingRefresh && !editing) render();
});
await refresh();
setInterval(refresh, 1800);
