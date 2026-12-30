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
let state = null,
  view = 'tasks',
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
  syncAuth();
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
    const response = await fetch('/api/state', {
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error();
    const next = await response.json();
    if (revision !== start || postBusy) return;
    if (
      editing ||
      formDirty ||
      document.querySelector('dialog[open]') ||
      document.activeElement?.matches('input,textarea,select')
    ) {
      if (JSON.stringify(next) !== JSON.stringify(state)) {
        state = next;
        syncAuth();
        pendingRefresh = true;
      }
      return;
    }
    if (disconnected || JSON.stringify(next) !== JSON.stringify(state)) apply(next);
    disconnected = false;
  } catch {
    if (revision !== start || postBusy) return;
    if (!state || !app.querySelector('.topbar')) {
      state = null;
      app.innerHTML =
        '<div class="boot"><span class="brand-mark">r</span><p>暂时无法连接本机服务，正在自动重试。</p><button class="button" type="button" data-action="reload">重新连接</button></div>';
    } else if (!disconnected) notify('工作台暂时断开连接。已保留当前内容，正在重连。', true);
    disconnected = true;
  } finally {
    polling = false;
  }
}
async function post(action, payload) {
  const requestEpoch = mailStopEpoch;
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
    if (next.authUrl) authLink = validAuth(next.authUrl);
    if (next.mail?.connected) authLink = '';
    if (!response.ok) {
      notify(next.error || '操作暂时未完成，请重试。', true);
      return false;
    }
    if (requestEpoch !== mailStopEpoch) {
      await refresh();
      return true;
    }
    formDirty = false;
    dirtyFormId = '';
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
  const p = product();
  const inboxCount = inboxEntries().filter((e) => ['replies', 'pending'].includes(e.category)).length;
  return `<header class="topbar"><div class="topbar-inner"><div class="project-switcher-wrap"><button id="project-trigger" class="project-trigger project-switcher" type="button" data-action="project-menu" aria-haspopup="menu" aria-expanded="${projectMenuOpen}"><span class="project-avatar">${esc((p?.name || 'R').slice(0, 1))}</span><span class="project-name">${esc(p?.name || 'ReachBot')}</span><span aria-hidden="true">⌄</span></button><div id="project-menu" class="popover-menu" role="menu" ${projectMenuOpen ? '' : 'hidden'}>${state.products.map((x) => `<button class="popover-item" type="button" role="menuitem" data-product-select="${esc(x.id)}">${esc(x.name)}${x.id === p?.id ? ' ✓' : ''}</button>`).join('')}<button class="popover-item" role="menuitem" type="button" data-action="add">＋ 新增产品</button></div></div><nav class="segmented-nav" role="tablist" aria-label="工作台">${[
    ['tasks', '收件与待办'],
    ['schedules', '分发任务'],
    ['products', '产品与素材'],
    ['settings', '设置'],
  ]
    .map(
      ([id, label]) =>
        `<button class="nav-tab ${view === id ? 'active' : ''}" type="button" role="tab" aria-selected="${view === id}" aria-controls="view-${id}" data-view="${id}">${label}${id === 'tasks' && inboxCount ? `<span class="tab-count">${inboxCount}</span>` : ''}</button>`,
    )
    .join(
      '',
    )}</nav><div class="topbar-right"><span class="tag ${mailState().mode === 'gmail' ? 'amber' : 'gray'}">${mailMode()}</span><button class="engine-pill" type="button" data-view="settings">${esc(names[state.engine])} ⌄</button>${button('紧急停止', 'mail-stop')}</div></div></header>`;
}
function heading(title, subtitle, action = '') {
  return `<div class="page-heading"><div><h1>${title}</h1><p class="muted">${subtitle}</p></div>${action}</div>`;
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
    )}</div></section><div class="disclaimer"><span aria-hidden="true">⌑</span>AI 分析时，必要的公开资料会发送给你选择的引擎。邮件需逐封核对并批准，默认使用本地模拟。</div><div class="bottom-grid"><div class="hint-card"><h3>使用建议</h3><p>先核对官网事实和媒体报道，再使用生成的草稿。投稿入口需要单独确认。</p></div><div class="card connection"><h3>AI 引擎</h3><p class="muted">随时在设置中选择合适的引擎。</p>${Object.entries(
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
  return (
    `<section class="section-gap"><div class="page-heading"><div><h2>投稿草稿</h2><p class="muted">${esc(c?.name || '投稿草稿')} · ${esc(names[d.engine] || d.engine)} · 版本 ${d.version}</p></div><span class="tag ${current ? 'gray' : 'amber'}">${outdated ? '产品资料已更新 · 过期稿件' : current ? '最新稿件 · ' + draftDelivery(d) : '历史版本 · 只读'}</span></div><div class="draft-selectors" aria-label="切换媒体稿件">${[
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
      .join('')}</div></aside></div></section>` + draftApproval(p)
  );
}
function jobRow(j) {
  const running = ['queued', 'running'].includes(j.status);
  const p = state.products.find((p) => p.id === j.productId);
  return `<div class="job-row"><span class="job-symbol">${running ? '<span class="loader"></span>' : j.status === 'done' ? '✓' : j.status === 'failed' ? '!' : '·'}</span><div class="job-info"><div class="job-title">${esc(kinds[j.kind] || '任务')}${p ? ` · ${esc(p.name || '新产品')}` : ''}</div><div class="job-meta">${esc(names[j.engine] || j.engine)} · ${esc(time(j.at))}${j.model ? ` · ${esc(j.model)}` : ''}</div>${running && ['draft', 'review', 'translate'].includes(j.kind) ? `<p class="job-meta">所选资料与稿件正发送给 ${esc(names[j.engine])} 处理。</p>` : ''}${j.error ? `<div class="job-error">${esc(j.error)}</div>` : ''}</div><span class="tag ${['failed', 'unknown'].includes(j.status) ? 'amber' : j.status === 'done' ? '' : 'gray'}">${esc(statuses[j.status] || j.status)}</span>${running ? button('取消', 'cancel', `data-id="${esc(j.id)}"`) : ''}</div>`;
}
function productView() {
  const p = product();
  return `<div class="content-sheet">${heading('产品与素材', '核对官网事实，保存用于分发的产品资料。', button('＋ 添加产品', 'add', '', true))}${
    p
      ? `<section class="sheet-section">${productHeader(p)}${latestJobs(p)
          .filter((j) => j.kind === 'brief')
          .map(jobRow)
          .join(
            '',
          )}${p.brief ? facts(p) : `<div class="simple-empty">${busy(p, 'brief') ? '正在读取官网，整理产品事实…' : button('开始分析', 'brief', '', true)}</div>`}<p class="section-sub">${p.demo ? '当前为虚构示例资料。' : link(p.url, '查看官网来源')} · 官网重新分析后，请重新核对事实。</p></section>`
      : empty()
  }</div>`;
}
function tasksView() {
  return inbox();
}
function settingsView() {
  return (
    '<div class="prefs-sheet"><section class="prefs-group">' +
    (heading('设置', '选择当前引擎，并分别测试真实连接。') +
      `<div class="settings-grid">${Object.entries(state.engines)
        .map(
          ([id, e]) =>
            `<section class="prefs-card card engine-card ${state.engine === id ? 'selected' : ''}"><div class="engine-logo" aria-hidden="true">${id === 'codex' ? '⌘' : '✧'}</div><h2>${esc(names[id])}</h2><p>使用本机已安装的命令行工具运行分析与写作。</p><span class="tag ${connectionStatus(id).cls}">${connectionStatus(id).text}</span> ${e.version ? `<span class="muted">${esc(e.version)}</span>` : ''}<div class="engine-actions">${button(state.engine === id ? '当前引擎' : '设为当前', 'engine', `data-engine="${id}" ${!e.installed || state.engine === id ? 'disabled' : ''}`, state.engine !== id)}${button('测试连接', 'test', `data-engine="${id}" ${!e.installed || state.jobs.some((j) => j.kind === 'test' && j.engine === id && ['queued', 'running'].includes(j.status)) ? 'disabled' : ''}`)}</div></section>`,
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
      }</div>` +
      mailSettings()) +
    '</section></div>'
  );
}
function render() {
  if (!state) return;
  const openPlans = document.querySelector('.schedule-plans')?.open;
  const preserveDetails = document.querySelector('.mail-item details')?.open;
  const previous = document.querySelector('.mail-item')?.dataset?.item;
  if (!editing && !formDirty) followRequestedDraft();
  app.innerHTML = `${nav()}<main class="shell"><section class="view ${view === 'tasks' ? 'view-inbox' : ''}" id="view-${view}" role="tabpanel">${({ products: productView, tasks: tasksView, schedules: scheduleView, settings: settingsView }[view] ?? tasksView)()}${button('放弃未保存输入', 'discard-input', `id="discard-input" ${editing || formDirty ? '' : 'hidden'}`)}</section></main>`;
  const plans = document.querySelector('.schedule-plans');
  if (plans && openPlans) plans.open = true;
  const detail = document.querySelector('.mail-item');
  if (detail && previous && detail.dataset.item === previous && preserveDetails)
    detail.querySelector('details').open = true;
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
    `\n产品 ${p.name}\n媒体 ${channel?.name || ''}\n版本 ${d.version}\n来源 ${p.url}\n${channel?.sourceUrl || ''}\n稿件记录，请以工作台投递状态为准`,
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
  if ((editing || formDirty) && event.target.closest('a.brand')) {
    event.preventDefault();
    notify('请先保存或取消编辑。');
    return;
  }
  const tab = event.target.closest('[data-view]');
  if (tab) {
    if (editing || formDirty) {
      notify('请先保存或取消编辑。');
      return;
    }
    view = tab.dataset.view;
    render();
    return;
  }
  const selection = event.target.closest('[data-product-select]');
  if (selection) {
    if (editing || formDirty) {
      notify('请先保存或取消编辑。');
      return;
    }
    projectMenuOpen = false;
    activeMessage = '';
    pendingDraft = null;
    selectedScheduleId = '';
    activeProduct = selection.dataset.productSelect;
    activeDraft = '';
    render();
    return;
  }
  const target = event.target.closest('[data-action]');
  if (!target || target.disabled) return;
  const a = target.dataset.action;
  if ((editing || formDirty) && !['discard', 'discard-input', 'mail-stop'].includes(a)) {
    notify('请先保存或取消编辑。');
    return;
  }
  const p = state && product(),
    d = p?.drafts.find((d) => d.id === activeDraft) ?? p?.drafts[0];
  if (a === 'reload') {
    refresh();
    return;
  }
  if (a === 'project-menu') {
    projectMenuOpen = !projectMenuOpen;
    const menu = document.querySelector('#project-menu');
    if (menu) menu.hidden = !projectMenuOpen;
    document.querySelector('#project-trigger')?.setAttribute?.('aria-expanded', String(projectMenuOpen));
    return;
  }
  if (a === 'discard-input') {
    formDirty = false;
    dirtyFormId = '';
    editing = false;
    render();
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
    if (view === 'tasks') {
      view = 'schedules';
      activeMessage = '';
    }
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
    formDirty = false;
    dirtyFormId = '';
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
  if (dirtyFormId && dirtyFormId !== form.id) {
    notify('请先保存或放弃正在编辑的表单。');
    return;
  }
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
    const confirmedOK = await post('confirm', {
      productId: form.dataset.product,
      version: Number(form.dataset.version),
      indices,
    });
    if (confirmedOK) {
      view = 'schedules';
      render();
    }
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
      !formDirty &&
      !document.querySelector('dialog[open]') &&
      !document.activeElement?.matches('input,textarea,select')
    )
      render();
  }, 0),
);
document.querySelector('#add-dialog').addEventListener('close', () => {
  formDirty = false;
  dirtyFormId = '';
  if (pendingRefresh && !editing && !formDirty) render();
});
let dirtyFormId = '',
  selectedScheduleId = '';
let projectMenuOpen = false,
  inboxFilter = 'replies',
  activeMessage = '',
  formDirty = false;
let authLink = '';
let mailStopEpoch = 0;
function canRetryRun(r) {
  const s = state.schedules?.find((s) => s.id === r.scheduleId);
  return (
    ['missed', 'failed'].includes(r.status) &&
    !r.retried &&
    s?.enabled &&
    s.version === r.scheduleVersion
  );
}
function followAllowed(i, m = mailState()) {
  return (
    i.canFollow &&
    i.status === 'sent' &&
    m.enabled &&
    m.connected &&
    i.account === m.account &&
    i.mode === m.mode
  );
}
function validAuth(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.hostname === 'accounts.google.com' && !u.username && !u.password
      ? u.href
      : '';
  } catch {
    return '';
  }
}
function syncAuth() {
  if (!state.mail?.authorizing) authLink = '';
}
const eventNames = {
  approved: '已批准',
  queued: '进入队列',
  sending: '开始提交',
  sent: '投递完成',
  cancelled: '已取消',
  missed: '错过投递',
  blocked: '投递被阻止',
  unknown: '结果待核实',
  failed: '投递未完成',
  reply: '收到入站消息',
  auto: '收到自动回复',
  bounce: '收到退信',
  takeover: '人工接管',
  optout: '已拒联',
  reconciled: '完成核实',
  followup: '跟进记录',
};
function draftDelivery(d) {
  const items = mailState().items.filter((i) => i.draftId === d.id);
  return items.length ? items.map((i) => mailStatuses[i.status] ?? '已记录').join('、') : '尚无投递记录';
}

const mailState = () =>
  state.mail ?? {
    mode: 'simulation',
    connected: true,
    account: '',
    enabled: false,
    dailyLimit: 5,
    used: 0,
    items: [],
    blocked: [],
  };
const mailMode = () => (mailState().mode === 'gmail' ? '真实 Gmail' : '本地模拟');
const confirmation = (text, name = 'confirmed', disabled = false) =>
  `<label class="check-line"><input type="checkbox" name="${name}" required ${disabled ? 'disabled' : ''}> <span>${text}</span></label>`;
const scheduleNames = { brief: '官网同步', discover: '媒体发现', promote: '推广准备' };
const mailStatuses = {
  queued: '等待投递',
  sending: '提交中',
  sent: '已投递',
  cancelled: '已取消',
  missed: '已错过',
  blocked: '已阻止',
  unknown: '待核实',
  failed: '未完成',
};
function mailSettings() {
  const m = mailState();
  return `<section class="card info-block section-gap"><div class="page-heading"><div><h2>邮箱与投递 · 全部产品</h2><span class="tag ${m.mode === 'gmail' ? 'amber' : 'gray'}">${mailMode()}</span></div>${button('紧急停止', 'mail-stop')}</div><p>${m.mode === 'gmail' ? '逐封批准后可能发送真实邮件。请确认旧版及其他工具不会向同一批联系人发信。' : '所有投递和回复均保存在本地模拟邮箱，不会发送真实邮件。'}</p><p>上次成功同步 ${m.lastSync ? esc(time(m.lastSync)) : '尚无记录'} · 自动同步间隔约 5 分钟</p><p>账号 ${esc(m.account || '尚未连接')} · ${m.authorizing ? '等待用户授权' : m.connected ? '已连接' : '未连接'} · ${m.enabled ? '投递已开启' : '投递已停止'}</p>${m.error ? `<div class="missing">${esc(m.error)}</div>` : ''}<div class="draft-actions section-gap">${button(m.authorizing ? '取消授权' : m.connected ? '断开邮箱' : '连接邮箱', m.connected || m.authorizing ? 'mail-disconnect' : 'mail-connect')}${button('同步关联回复', 'mail-sync', `${!m.connected ? 'disabled' : ''}`)}</div>${authLink ? `<p>${link(authLink, '点击前往 Google 授权')}</p>` : ''}${!m.enabled ? `<form id="mail-enable-form" data-account="${esc(m.account)}" data-mode="${esc(m.mode)}">${confirmation(m.mode === 'gmail' ? '我已核对唯一发信端，确认使用当前账号逐封批准真实投递。' : '我确认开启本地模拟投递。', 'confirmed', !m.connected)}<button class="button primary" ${!m.connected ? 'disabled' : ''}>开启${mailMode()}投递</button></form>` : ''}<form id="mail-settings-form"><label>每日投递上限（已使用 ${Number(m.used) || 0}）</label><input type="number" name="dailyLimit" min="1" max="50" value="${Number(m.dailyLimit) || 5}" required><label class="check-line"><input type="checkbox" name="polling" ${m.polling ? 'checked' : ''}>自动同步已关联线程</label><button class="button">保存邮箱设置</button></form><form id="mail-block-form"><label>永久拒联地址 · 对全部产品生效</label><input name="address" type="email" required placeholder="editor@example.com"><button class="button section-gap">加入永久拒联</button></form><p>已拒联 ${m.blocked?.length ?? 0} 个地址</p>${(m.blocked ?? []).map((x) => `<div class="quote">${esc(x.address)} · ${esc(time(x.at))}</div>`).join('')}</section>`;
}
function draftApproval(p) {
  const d = p.drafts.find((x) => x.id === activeDraft) ?? p.drafts[0],
    m = mailState();
  if (!d) return '';
  const ready =
    currentDraft(p, d) &&
    d.review &&
    !d.review.issues?.length &&
    !editing &&
    !formDirty &&
    m.connected &&
    m.enabled &&
    !(p.demo && m.mode === 'gmail');
  return `<section class="card info-block section-gap"><h3>逐封批准投递 · ${mailMode()}</h3><p>使用账号 ${esc(m.account || '未连接')}。请核对当前稿件、媒体投稿入口、收件人和投递时间。</p>${!ready ? '<p class="missing">需要当前版本通过复核、连接邮箱并开启投递。虚构示例仅支持模拟投递。</p>' : ''}<form id="mail-approve-form" data-product="${esc(p.id)}" data-draft="${esc(d.id)}" data-account="${esc(m.account)}" data-mode="${esc(m.mode)}"><label>收件人（手动填写）</label><input type="email" name="to" required ${!ready ? 'disabled' : ''}><label>投递时间（留空立即执行）</label><input type="datetime-local" name="sendAt" ${!ready ? 'disabled' : ''}>${confirmation('我已核对投稿入口、当前稿件、收件人、时间和上述账号，明确批准这一封。', 'confirmed', !ready)}<button class="button primary" ${!ready ? 'disabled' : ''}>批准这一封${m.mode === 'gmail' ? '真实投递' : '模拟投递'}</button></form></section>`;
}
function scheduleView() {
  const schedules = (state.schedules ?? []).filter((s) => s.productId === product()?.id),
    chosen = schedules.find((s) => s.id === selectedScheduleId) ?? schedules[0],
    localZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
    zone = chosen?.zone ?? localZone,
    zones = [
      ...new Set([
        zone,
        localZone,
        'UTC',
        'Asia/Shanghai',
        'Asia/Tokyo',
        'Asia/Hong_Kong',
        'Asia/Singapore',
        'America/New_York',
        'America/Los_Angeles',
        'Europe/London',
        'Europe/Berlin',
        'Europe/Paris',
        'Australia/Sydney',
      ]),
    ];
  return (
    '<div class="tasks-sheet">' +
    heading(
      '分发任务',
      '本地服务运行时执行。错过的任务由你选择补跑。',
      !product() ? button('＋ 添加产品', 'add', '', true) : '',
    ) +
    (state.scheduleError ? `<p class="missing" role="alert">${esc(state.scheduleError)}</p>` : '') +
    ('<details class="schedule-plans" ' +
      (selectedScheduleId ? 'open' : '') +
      '><summary>设置每日计划</summary>' +
      `<section class="task-card card info-block"><h2>每日计划</h2><p class="muted">推广准备会发现媒体、生成一篇新稿并复核。投递仍需逐封批准。</p>${
        state.products.length
          ? `<form id="schedule-form"><label>产品</label><select name="productId">${state.products
              .filter((p) => p.id === product()?.id)
              .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
              .join('')}</select><label>工作内容</label><select name="kind">${Object.entries(
              scheduleNames,
            )
              .map(
                ([id, name]) =>
                  `<option value="${id}" ${chosen?.kind === id ? 'selected' : ''}>${name}</option>`,
              )
              .join(
                '',
              )}</select><label>每天当地时间</label><input name="time" type="time" value="${esc(chosen?.time ?? '09:00')}" required><label>时区</label><select name="zone">${zones.map((z) => `<option value="${esc(z)}" ${z === zone ? 'selected' : ''}>${esc(z)}</option>`).join('')}</select><label class="check-line"><input name="enabled" type="checkbox" ${chosen?.enabled ? 'checked' : ''}>启用日程</label><button class="button primary">保存每日计划</button></form>`
          : '<p class="muted">先添加一个产品，再设置日程。</p>'
      }</section><section class="card section-gap"><div class="card-head"><h2>已保存日程</h2></div><div class="job-list">${
        (state.schedules ?? [])
          .filter((x) => x.productId === product()?.id)
          .map(
            (s) =>
              `<div class="job-row"><div class="job-info"><h3>${esc(state.products.find((p) => p.id === s.productId)?.name)} · ${scheduleNames[s.kind]}</h3><p class="muted">${esc(s.time)} · ${esc(s.zone)} · ${s.enabled ? '已启用' : '已暂停'}${s.nextAt ? ' · 下次 ' + esc(time(s.nextAt)) : ''}</p></div>${button('编辑计划', 'schedule-edit', `data-id="${esc(s.id)}"`)}${button(s.enabled ? '暂停' : '启用', 'schedule-toggle', `data-id="${esc(s.id)}"`)}</div>`,
          )
          .join('') || '<p class="simple-empty">尚无日程</p>'
      }</div></section><section class="card section-gap"><div class="card-head"><h2>执行记录</h2></div><div class="job-list">${
        (state.runs ?? [])
          .filter((x) => x.productId === product()?.id)
          .map(
            (r) =>
              `<div class="job-row"><div class="job-info"><h3>${esc(scheduleNames[r.kind])} · ${esc(time(r.at))}</h3><p class="muted">${esc({ missed: '已错过', done: '已完成', running: '运行中', failed: '未完成', cancelled: '已取消', unknown: '待核实' }[r.status] ?? r.status)}</p>${r.note ? `<p class="section-sub">${esc(r.note)}</p>` : ''}${r.error ? `<p class="job-error">${esc(r.error)}</p>` : ''}</div>${canRetryRun(r) ? button('补跑一次', 'schedule-retry', `data-id="${esc(r.id)}"`) : ''}</div>`,
          )
          .join('') || '<p class="simple-empty">尚无执行记录</p>'
      }</div></section></details>`) +
    (product()
      ? `<section class="task-card">${productHeader(product())}${latestJobs(product()).map(jobRow).join('')}${product().channels ? channels(product()) : product().confirmed ? `<div class="simple-empty">${busy(product(), 'discover') ? '正在整理媒体候选…' : button('发现媒体', 'discover', '', true)}</div>` : '<p class="section-sub">请先在产品与素材中确认官网事实。</p>'}${draftPanel(product())}</section>`
      : '') +
    '</div>'
  );
}
function mailDetail(i) {
  const m = mailState();
  return `<article class="mail-item" data-item="${esc(i.id)}"><h3>${esc(i.subject)}</h3><p class="section-sub">${i.mode === 'gmail' ? '真实 Gmail' : '本地模拟'} · 发件账号 ${esc(i.account || '未记录')}</p><p class="muted">${esc(i.media)} · ${esc(i.to)} · ${esc(mailStatuses[i.status])} · ${esc(time(i.sentAt || i.sendAt || i.at))}</p><p class="muted">回复状态 ${esc({ none: '未收到回复', reply: '收到入站消息', auto: '自动回复', bounce: '退信', takeover: '人工接管', optout: '拒联', unknown: '待核实' }[i.reply])}</p>${i.reason ? `<div class="missing">${esc(i.reason)}</div>` : ''}<details><summary>查看已批准正文与记录</summary><p class="mail-body">${esc(i.body)}</p>${(i.events ?? []).map((e) => `<p class="quote">${esc(eventNames[e.kind] ?? '线程状态更新')} · ${esc(time(e.at))}</p>`).join('')}</details><div class="draft-actions section-gap">${['cancelled', 'failed', 'missed', 'blocked'].includes(i.status) ? button('重新核对稿件', 'mail-redraft', `data-id="${esc(i.id)}"`) : ''}${i.status === 'queued' ? button('取消投递', 'mail-cancel', `data-id="${esc(i.id)}"`) : ''}${i.status === 'unknown' ? button('核实已发记录', 'mail-reconcile', `data-id="${esc(i.id)}"`) : ''}${i.status === 'sent' ? button('人工接管', 'mail-takeover', `data-id="${esc(i.id)}"`) + button('永久拒联', 'mail-optout', `data-id="${esc(i.id)}"`) : ''}</div>${
    m.mode === 'simulation' && i.status === 'sent'
      ? `<form id="simulate-${esc(i.id)}" data-mail-form="simulate" data-id="${esc(i.id)}"><label>模拟线程事件</label><select name="kind">${[
          ['reply', '入站消息'],
          ['auto', '自动回复'],
          ['bounce', '退信'],
          ['takeover', '人工接管'],
          ['optout', '拒联'],
        ]
          .map(([v, t]) => `<option value="${v}">${t}</option>`)
          .join('')}</select><button class="button section-gap">加入模拟事件</button></form>`
      : ''
  }${followAllowed(i, m) ? `<form id="follow-${esc(i.id)}" data-mail-form="follow" data-id="${esc(i.id)}" data-account="${esc(m.account)}" data-mode="${esc(m.mode)}"><label>同线程跟进（满 14 天且未回复，最多一次）</label><textarea name="body" required maxlength="6500"></textarea><label>时间（留空立即执行）</label><input type="datetime-local" name="sendAt">${confirmation('我已核对线程、正文、时间与当前账号，批准这一次跟进。')}<button class="button primary">批准一次跟进</button></form>` : ''}</article>`;
}
function inboxEntries() {
  const p = product();
  if (!p)
    return state.jobs
      .filter((j) => !j.productId)
      .map((j) => ({
        id: 'job:' + j.id,
        category: 'runs',
        title: kinds[j.kind],
        preview: statuses[j.status],
        at: j.at,
        job: j,
      }));
  const entries = [];
  for (const i of mailState().items.filter((i) => i.productId === p.id)) {
    entries.push({
      id: 'mail:' + i.id,
      category:
        (i.reply && i.reply !== 'none') ||
        ['blocked', 'failed', 'unknown', 'missed', 'cancelled'].includes(i.status)
          ? 'replies'
          : i.status === 'sent'
            ? 'submitted'
            : 'pending',
      title: i.media || i.subject,
      preview: i.subject,
      at: i.replyAt || i.sentAt || i.at,
      mail: i,
    });
  }
  if (p.brief && !p.confirmed)
    entries.push({
      id: 'brief:' + p.id,
      category: 'pending',
      title: '确认产品事实',
      preview: '核对官网资料后开始媒体发现',
      brief: true,
    });
  const seen = new Set();
  for (const d of p.drafts) {
    if (seen.has(d.channelId) || d.productVersion !== p.version) continue;
    seen.add(d.channelId);
    if (mailState().items.some((i) => i.productId === p.id && i.draftId === d.id)) continue;
    entries.push({
      id: 'draft:' + d.id,
      category: 'pending',
      title: d.channel?.name || '投稿草稿',
      preview: d.subject,
      at: d.at,
      draft: d,
    });
  }
  for (const j of state.jobs.filter((j) => j.productId === p.id))
    entries.push({
      id: 'job:' + j.id,
      category: 'runs',
      title: kinds[j.kind] || '任务',
      preview: statuses[j.status] || j.status,
      at: j.at,
      job: j,
    });
  return entries;
}
function inbox() {
  const entries = inboxEntries(),
    filtered = entries.filter((e) => e.category === inboxFilter);
  const selected = filtered.find((e) => e.id === activeMessage) ?? filtered[0];
  if (selected) activeMessage = selected.id;
  let detail = '';
  if (selected?.mail) detail = mailDetail(selected.mail);
  else if (selected?.draft) {
    activeDraft = selected.draft.id;
    detail = draftPanel(product());
  } else if (selected?.brief) detail = facts(product());
  else if (selected?.job) detail = jobRow(selected.job);
  const report = state.report;
  return `<div class="inbox-toolbar"><div class="filter-tabs" role="tablist" aria-label="收件分类">${[
    ['replies', '回复与通知'],
    ['pending', '待我处理'],
    ['submitted', '已提交'],
    ['runs', '运行记录'],
  ]
    .map(
      ([id, label]) =>
        `<button type="button" class="filter-tab ${inboxFilter === id ? 'active' : ''}" role="tab" aria-selected="${inboxFilter === id}" data-inbox-filter="${id}">${label}<span class="filter-num">${entries.filter((e) => e.category === id).length}</span></button>`,
    )
    .join(
      '',
    )}</div><div class="inbox-toolbar-right">${button('同步回复', 'mail-sync', `${!mailState().connected ? 'disabled' : ''}`)}${button('＋ 新增产品', 'add', '', true)}</div></div>${report ? `<div class="daily-snapshot"><strong>今日日报 · 全部产品 · ${mailMode()}</strong><span>准备 ${report.prepared} · 投递 ${report.sent} · 入站 ${report.replies} · 错过 ${report.missed} · 未完成 ${report.failed}</span></div>` : ''}${!state.products.length ? `<div class="content-sheet">${empty()}</div>` : `<div class="inbox-split"><aside class="inbox-list-pane" aria-label="消息列表"><div class="message-list">${filtered.map((e) => `<button type="button" class="message-item msg-row ${selected?.id === e.id ? 'is-selected' : ''}" aria-current="${selected?.id === e.id}" data-message-select="${esc(e.id)}"><span class="msg-row-top"><strong class="msg-sender">${esc(e.title)}</strong><span class="msg-time">${esc(time(e.at))}</span></span><span class="msg-preview">${esc(e.preview)}</span><span class="msg-meta-line">${esc(product()?.name)}</span></button>`).join('') || '<div class="simple-empty">这个分类暂无记录。</div>'}</div></aside><section class="inbox-detail-pane" aria-live="polite">${selected ? `<div class="detail-head"><h1>${esc(selected.title)}</h1><p class="detail-meta">${esc(product()?.name)} · ${esc(time(selected.at))}</p></div>${detail}` : '<div class="simple-empty">选择一条记录查看详情。还没有任务时，可以在分发任务中开始。</div>'}</section></div>`}`;
}
async function mailClick(event) {
  const el = event.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const a = el.dataset.action;
  if (!a?.startsWith('mail-') && !a?.startsWith('schedule-')) return;
  if ((editing || formDirty) && a !== 'mail-stop') {
    notify('请先保存或取消编辑。');
    return;
  }
  if (a === 'schedule-edit') {
    selectedScheduleId = el.dataset.id;
    render();
    return;
  }
  if (a === 'schedule-retry') return post('schedule', { op: 'retry', id: el.dataset.id });
  if (a === 'schedule-toggle') {
    const s = state.schedules.find((s) => s.id === el.dataset.id);
    return post('schedule', {
      op: 'save',
      productId: s.productId,
      kind: s.kind,
      time: s.time,
      zone: s.zone,
      enabled: !s.enabled,
    });
  }
  if (a === 'mail-redraft') {
    const i = mailState().items.find((i) => i.id === el.dataset.id);
    if (!i || i.productId !== product()?.id) return;
    activeDraft = i.draftId;
    activeMessage = '';
    inboxFilter = 'pending';
    view = 'schedules';
    render();
    return;
  }
  const op = a.slice(5);
  if (op === 'stop') {
    mailStopEpoch++;
    // Ignore a state poll that captured the previous permission before this stop.
    revision++;
    try {
      const response = await fetch('/api/mail', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Reachbot-Token': state.token },
        body: JSON.stringify({ op: 'stop' }),
      });
      const next = await response.json();
      if (!response.ok) throw Error(next.error || '停止未完成，请重试。');
      if (editing || formDirty) {
        state = next;
        pendingRefresh = true;
      } else apply(next);
      await refresh();
      notify('投递已紧急停止。');
    } catch (error) {
      notify(error.message, true);
    }
    return;
  }
  if (op === 'disconnect') authLink = '';
  await post('mail', { op, ...(el.dataset.id ? { id: el.dataset.id } : {}) });
}
async function mailSubmit(event) {
  const f = event.target;
  if (
    ![
      'schedule-form',
      'mail-enable-form',
      'mail-settings-form',
      'mail-block-form',
      'mail-approve-form',
    ].includes(f.id) &&
    !f.dataset.mailForm
  )
    return;
  if (editing || postBusy) return;
  if (dirtyFormId && dirtyFormId !== f.id) {
    notify('请先保存或放弃正在编辑的表单。');
    return;
  }
  const d = new FormData(f),
    yes = d.get('confirmed') === 'on';
  let payload,
    endpoint = 'mail';
  const instant = () => {
    const raw = d.get('sendAt');
    if (!raw) return '';
    const date = new Date(raw);
    if (!Number.isFinite(date.valueOf())) throw Error('请填写有效投递时间。');
    return date.toISOString();
  };
  try {
    if (f.id === 'schedule-form') {
      endpoint = 'schedule';
      payload = {
        op: 'save',
        productId: d.get('productId'),
        kind: d.get('kind'),
        time: d.get('time'),
        zone: d.get('zone') || Intl.DateTimeFormat().resolvedOptions().timeZone,
        enabled: d.get('enabled') === 'on',
      };
    } else if (f.id === 'mail-enable-form')
      payload = { op: 'enable', confirmed: yes, account: f.dataset.account, mode: f.dataset.mode };
    else if (f.id === 'mail-settings-form')
      payload = {
        op: 'settings',
        dailyLimit: Number(d.get('dailyLimit')),
        polling: d.get('polling') === 'on',
      };
    else if (f.id === 'mail-block-form') payload = { op: 'block', address: d.get('address') };
    else if (f.id === 'mail-approve-form')
      payload = {
        op: 'approve',
        productId: f.dataset.product,
        draftId: f.dataset.draft,
        to: d.get('to'),
        sendAt: instant(),
        confirmed: yes,
        account: f.dataset.account,
        mode: f.dataset.mode,
      };
    else if (f.dataset.mailForm === 'simulate')
      payload = { op: 'simulate', id: f.dataset.id, kind: d.get('kind') };
    else
      payload = {
        op: 'follow',
        id: f.dataset.id,
        body: d.get('body'),
        sendAt: instant(),
        confirmed: yes,
        account: f.dataset.account,
        mode: f.dataset.mode,
      };
    if (payload.op === 'approve') {
      const p = state.products.find((p) => p.id === payload.productId),
        draft = p?.drafts.find((d) => d.id === payload.draftId),
        m = mailState();
      if (
        !draft ||
        !currentDraft(p, draft) ||
        !draft.review ||
        draft.review.issues?.length ||
        !m.enabled ||
        !m.connected ||
        (p.demo && m.mode === 'gmail')
      )
        throw Error('请使用已复核的当前稿件，并先开启可用邮箱。');
    }
    if (
      payload.op === 'follow' &&
      !followAllowed(mailState().items.find((i) => i.id === payload.id) ?? {})
    )
      throw Error('此线程当前不满足跟进条件。');
    if (['enable', 'approve', 'follow'].includes(payload.op) && !yes) {
      notify('请勾选并明确批准本次操作。');
      return;
    }
    await post(endpoint, payload);
  } catch (error) {
    notify(error.message, true);
  }
}
document.addEventListener('click', mailClick);
document.addEventListener('submit', mailSubmit);

function protectForm(event) {
  const form = event.target.closest?.('form');
  if (!form || form.id === 'add-form') return;
  if (dirtyFormId && dirtyFormId !== form.id) {
    event.preventDefault?.();
    notify('请先保存或放弃正在编辑的表单。');
    return;
  }
  if (!formDirty) notify('当前表单有未保存输入，其他表单暂不可编辑。保存或放弃后恢复。');
  dirtyFormId = form.id;
  formDirty = true;
  for (const other of document.querySelectorAll?.('form') ?? []) {
    if (other.id === form.id || other.id === 'add-form') continue;
    for (const control of other.querySelectorAll('input,select,textarea,button'))
      control.disabled = true;
  }
  const discard = document.querySelector('#discard-input');
  if (discard) discard.hidden = false;
}
document.addEventListener('beforeinput', (event) => {
  const form = event.target.closest?.('form');
  if (form && form.id !== 'add-form' && dirtyFormId && dirtyFormId !== form.id) {
    event.preventDefault?.();
    notify('请先保存或放弃正在编辑的表单。');
  }
});
document.addEventListener('input', protectForm);
document.addEventListener('change', protectForm);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    projectMenuOpen = false;
    const menu = document.querySelector('#project-menu');
    if (menu) menu.hidden = true;
    document.querySelector('#project-trigger')?.setAttribute?.('aria-expanded', 'false');
  }
});
document.addEventListener('click', (event) => {
  if (!event.target.closest('.project-switcher-wrap')) {
    projectMenuOpen = false;
    const menu = document.querySelector('#project-menu');
    if (menu) menu.hidden = true;
    document.querySelector('#project-trigger')?.setAttribute?.('aria-expanded', 'false');
  }
  const filter = event.target.closest('[data-inbox-filter]'),
    message = event.target.closest('[data-message-select]');
  if (!filter && !message) return;
  if (editing || formDirty) {
    notify('请先保存或放弃未保存输入。');
    return;
  }
  if (filter) {
    inboxFilter = filter.dataset.inboxFilter;
    activeMessage = '';
  }
  if (message) activeMessage = message.dataset.messageSelect;
  render();
});
await refresh();
setInterval(refresh, 1800);
