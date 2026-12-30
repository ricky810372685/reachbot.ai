import test from 'node:test';
import assert from 'node:assert/strict';
import { prepare, demoSite, demoNews } from '../src/workflow.mjs';
const product = {
  url: demoSite.url,
  name: 'QuietDesk',
  market: 'JP',
  demo: true,
  brief: {
    name: 'QuietDesk',
    facts: [{ text: '免费版支持三个项目。', quote: 'The free plan supports up to 3 projects.' }],
  },
  confirmed: [0],
};
const discovery = () => prepare('discover', { product, news: demoNews });
const channel = () =>
  discovery().parse({
    channels: [{ sourceIndex: 1, reason: '面向个人开发者。', angle: '浏览器中的项目笔记。' }],
    note: '投稿入口待核实。',
  }).channels[0];

test('connection probe verifies supplied business facts', () => {
  const job = prepare('test');
  assert.deepEqual(job.parse({ product: 'QuietDesk', freeProjects: 3, hasMobileApp: false }), {
    ok: true,
  });
  assert.throws(() => job.parse({ product: 'QuietDesk', freeProjects: 4, hasMobileApp: false }));
});
test('brief only accepts quotations from a single supplied source field', () => {
  const job = prepare('brief', { product, site: demoSite });
  const data = {
    name: 'QuietDesk',
    facts: product.brief.facts,
    missing: ['付费计划定价。'],
    query: '個人開発 プロジェクト ノート',
  };
  assert.deepEqual(job.parse(data), data);
  assert.throws(() =>
    job.parse({
      ...data,
      facts: [{ text: '虚假功能', quote: 'QuietDesk uses AI to automate your work.' }],
    }),
  );
  assert.throws(() =>
    job.parse({
      ...data,
      facts: [{ text: '拼接引文', quote: demoSite.title + ' ' + demoSite.description }],
    }),
  );
  assert.deepEqual(job.parse({ ...data, facts: [] }).facts, []);
});
test('brief tolerates harmless whitespace differences in source quotations', () => {
  const site = { ...demoSite, text: 'Free plan supports\n\n3 projects.' };
  const job = prepare('brief', { product, site });
  assert.equal(
    job.parse({
      name: 'QuietDesk',
      facts: [{ text: '三个项目', quote: 'Free plan supports 3 projects.' }],
      missing: [],
      query: 'project notes',
    }).facts.length,
    1,
  );
});
test('discovery maps source index to actual immutable source metadata', () => {
  const parsed = discovery().parse({
    channels: [{ sourceIndex: 0, reason: '写作工具', angle: '项目笔记' }],
    note: '',
  });
  assert.equal(parsed.channels[0].url, demoNews[0].url);
  assert.equal(parsed.channels[0].sourceUrl, demoNews[0].sourceUrl);
  assert.match(parsed.channels[0].id, /^[a-f0-9]{20}$/);
  assert.equal(
    parsed.channels[0].id,
    discovery().parse({
      channels: [{ sourceIndex: 0, reason: '其他理由', angle: '其他角度' }],
      note: '',
    }).channels[0].id,
  );
  assert.deepEqual(discovery().parse({ channels: [], note: '没有合适候选。' }).channels, []);
});
test('discovery rejects nonexistent, duplicate and injected sources', () => {
  for (const channels of [
    [{ sourceIndex: 4, reason: 'a', angle: 'b' }],
    [
      { sourceIndex: 0, reason: 'a', angle: 'b' },
      { sourceIndex: 0, reason: 'c', angle: 'd' },
    ],
    [{ sourceIndex: 0, reason: 'a', angle: 'b', url: 'https://invented.example/' }],
  ])
    assert.throws(() => discovery().parse({ channels, note: '' }));
});
test('only user-confirmed facts are included in downstream prompts', () => {
  const job = prepare('discover', {
    product: {
      ...product,
      brief: {
        ...product.brief,
        facts: [...product.brief.facts, { text: 'UNCONFIRMED_CLAIM', quote: 'not confirmed' }],
      },
    },
    news: demoNews,
  });
  assert.ok(!job.prompt.includes('UNCONFIRMED_CLAIM'));
  assert.throws(() => prepare('discover', { product: { ...product, confirmed: [] }, news: demoNews }));
  assert.throws(() => prepare('discover', { product: { ...product, confirmed: [8] }, news: demoNews }));
});
test('draft, review and translation preserve text with bounded output', () => {
  const data = {
    subject: 'QuietDesk for makers',
    body: 'A project notes workspace. ' + demoSite.url,
    translation: '面向独立开发者的项目笔记工作区。',
  };
  const write = prepare('draft', { product, channel: channel() });
  assert.deepEqual(write.parse(data), data);
  assert.match(write.prompt, /Japanese/);
  assert.throws(() => write.parse({ ...data, body: '' }));
  const review = prepare('review', { product, channel: channel(), draft: data });
  assert.deepEqual(review.parse({ summary: '需要核实投稿政策。', issues: [] }), {
    summary: '需要核实投稿政策。',
    issues: [],
  });
  const translation = prepare('translate', { product, channel: channel(), draft: data });
  assert.deepEqual(translation.parse({ translation: '中文对照。' }), { translation: '中文对照。' });
});
test('all output object schemas are closed and require every declared field', () => {
  const visit = (s) => {
    if (s.type === 'object') {
      assert.equal(s.additionalProperties, false);
      assert.deepEqual(s.required, Object.keys(s.properties));
      Object.values(s.properties).forEach(visit);
    }
    if (s.type === 'array') visit(s.items);
  };
  for (const kind of ['test', 'brief', 'discover', 'draft', 'review', 'translate'])
    visit(
      prepare(kind, {
        product,
        site: demoSite,
        news: demoNews,
        channel: channel(),
        draft: { subject: 'Subject', body: 'Body' },
      }).schema,
    );
});
