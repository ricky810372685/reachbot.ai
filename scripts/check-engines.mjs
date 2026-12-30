// Real CLI acceptance through the unchanged ReachBot business validators.
// No HTTP service, scheduler or Gmail adapter is created by this script.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { MahDispatch } from '../src/mah-dispatch.mjs';
import { detectEngines } from '../src/engine.mjs';
import { generateBrief } from '../src/product-brief.mjs';
import { planMarkets } from '../src/market-plan.mjs';
import { scoreChannels } from '../src/channel-score.mjs';
import { OutreachDrafts } from '../src/outreach-drafts.mjs';
import { Campaign } from '../src/campaign.mjs';

const selection = process.argv[2];
if (process.argv.length !== 3 || !['both', 'codex', 'antigravity'].includes(selection)) {
  console.error('Usage: node scripts/check-engines.mjs both|codex|antigravity');
  process.exitCode = 2;
} else {
  // Public evidence is supplied below. Only the selected CLI subprocess may use
  // its own model connection. In-process website, mailbox and news requests fail.
  globalThis.fetch = async () => {
    throw Object.assign(new Error('In-process network is disabled for this acceptance run'), {
      code: 'ACCEPTANCE_NETWORK_DISABLED',
    });
  };
  for (const engine of selection === 'both' ? ['codex', 'antigravity'] : [selection]) {
    await exercise(engine).catch((error) => {
      const code = typeof error?.code === 'string' && /^[A-Z_\d]{1,80}$/.test(error.code)
        ? error.code
        : error?.code === 'ERR_ASSERTION'
          ? 'ACCEPTANCE_ASSERTION_FAILED'
          : 'ACCEPTANCE_FAILED';
      console.error(engine, 'FAIL', code);
      process.exitCode = 1;
    });
  }
}

async function exercise(engine) {
  const root = await mkdtemp(join(tmpdir(), 'reachbot-business-engines-'));
  let store, dispatch, campaign, stage = 'detect';
  try {
    const detected = await detectEngines(engine);
    assert.ok(detected[engine]?.installed, 'Selected CLI is unavailable');
    store = new Store(join(root, 'state.sqlite'), { projectId: 'reachbot-engine-acceptance' });
    dispatch = new MahDispatch({
      store,
      projectId: 'reachbot-engine-acceptance',
      projectRoot: root,
      engine,
    });
    assert.equal(dispatch.run, undefined, 'Acceptance must use the production CLI provider');
    const kinds = [];
    const generate = async (prompt, data, schema, options) => {
      assert.ok(['brief', 'market', 'score', 'outreach', 'check', 'translate'].includes(options.kind));
      kinds.push(options.kind);
      return dispatch.generate(prompt, data, schema, options);
    };
    const step = async (name, operation) => {
      stage = name;
      const value = await operation();
      console.log(engine, name, 'PASS');
      return value;
    };
    const site = {
      version: 1,
      url: 'https://quietdesk.example/',
      title: 'QuietDesk — a fictional research notebook',
      description: 'A fictional browser notebook for research teams.',
      text: 'QuietDesk is a fictional browser-based research notebook for small research teams. It saves research notes by topic and combines notes with a daily checklist. Researchers can attach source links to their notes. A free plan supports up to three projects. There is no mobile app. Paid pricing, customer numbers and additional interface languages have not been announced.',
    };
    const { content } = await step('brief', () => generateBrief(site, 'en', { generate }));
    assert.equal(content.copies.length, 4);
    const product = {
      id: 'fixture-product',
      name: 'QuietDesk',
      siteUrl: site.url,
      version: 1,
      signature: 'QuietDesk Team',
    };
    const plan = await step('market', () => planMarkets({
      product: { name: product.name, ...content },
      mode: 'manual',
      markets: ['US'],
      day: '2026-12-30',
    }, { generate }));
    assert.equal(plan.length, 1);
    assert.equal(plan[0].market, 'US');
    const candidate = {
      id: 'fictional-journal',
      version: 1,
      name: 'Research Journal — fictional fixture',
      market: 'US',
      markets: ['US'],
      provider: 'news',
      type: 'tech',
      kind: 'unknown',
      date: '',
      title: 'How research teams organize source notes by topic',
      text: 'Research teams organize notes by topic and keep source links for their research workflows.',
      url: 'https://journal.example/',
      sourceUrl: 'https://journal.example/research-notes',
      quality: {
        type: 'tech',
        kind: 'unknown',
        url: 'https://journal.example/',
        title: 'Research workflows',
        text: 'Our fictional publication covers research team workflows and browser-based research notebooks.',
      },
    };
    const scores = await step('score', () => scoreChannels({
      product: { name: product.name, ...content },
      channels: [candidate],
      day: '2026-12-30',
      markets: ['US'],
    }, { generate }));
    assert.equal(scores.length, 1);
    assert.equal(scores[0].id, candidate.id);
    const drafts = new OutreachDrafts({
      store,
      live: { state: () => ({ candidates: [candidate] }) },
      briefs: { state: () => ({ site, approved: { id: 1, sourceVersion: 1, content } }) },
      product: () => product,
      generate,
    });
    const draft = await step('outreach', () => drafts.prepare({
      candidateId: candidate.id,
      expectedVersion: candidate.version,
      language: 'en',
    }));
    assert.equal(draft.to, '');
    assert.equal(draft.stale, false);
    assert.ok(draft.quote);
    const reviewed = await step('check', () => drafts.recheck({
      candidateId: candidate.id,
      draftVersion: draft.version,
    }));
    assert.equal(reviewed.review.checked, true);
    assert.equal(reviewed.review.editorial.protocol, 'editorial-v1');
    assert.ok(Number.isInteger(reviewed.review.editorial.score));
    campaign = new Campaign({ store, drafts, generate });
    campaign.insert('translate', 'acceptance-draft', {
      candidateId: candidate.id,
      version: reviewed.version,
    });
    const work = campaign.rows()[0];
    const translation = await step('translate', () => campaign.execute(work));
    assert.ok(translation.subject && translation.text);
    campaign.finish(work, 'done', translation);
    assert.equal(campaign.translation({ candidateId: candidate.id, version: reviewed.version }).status, 'done');
    assert.deepEqual(kinds, ['brief', 'market', 'score', 'outreach', 'check', 'translate']);
    const tasks = dispatch.list();
    assert.equal(tasks.length, 6);
    assert.ok(tasks.every((task) => task.status === 'completed'));
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM gmail_deliveries').get().n, 0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM outreach_jobs').get().n, 0);
    assert.equal(store.db.prepare('SELECT connected FROM gmail_connection WHERE id=1').get().connected, 0);
    assert.equal(store.enabled(), false);
    console.log(engine, 'PASS', '6 original business paths', 'review score', reviewed.review.editorial.score,
      'review issues', reviewed.review.issues.length, 'deliveries 0');
  } catch (error) {
    console.error(engine, stage, 'did not complete');
    throw error;
  } finally {
    await campaign?.stop();
    await dispatch?.close?.();
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
}
