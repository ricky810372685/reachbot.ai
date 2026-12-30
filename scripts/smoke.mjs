// Real CLI acceptance. Each engine gets an empty database and its own loopback server.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { start } from '../src/server.mjs';
import { validEngine, detectEngines } from '../src/engine.mjs';

const [choice, site] = process.argv.slice(2);
if (!validEngine(choice) && choice !== 'both') {
  console.error('npm run smoke -- codex|antigravity|both [public-website-url]');
  process.exit(2);
}

async function exercise(engine) {
  const dir = await mkdtemp(join(tmpdir(), 'reachbot-ai-check-'));
  const engines = await detectEngines(engine);
  let app;
  try {
    assert.ok(engines[engine].installed, 'CLI missing');
    app = await start({ port: 0, dir, engines });
    const { origin } = app;
    const state = async () => (await fetch(origin + '/api/state')).json();
    const first = await state();
    assert.equal(first.products.length, 0);
    assert.equal(first.engine, engine);
    async function post(action, args) {
      const res = await fetch(origin + '/api/' + action, {
        method: 'POST',
        headers: { origin, 'x-reachbot-token': first.token, 'content-type': 'application/json' },
        body: JSON.stringify(args),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(action + ' ' + result.error);
      return result;
    }
    async function job(action, args) {
      const submitted = await post(action, args);
      const id = submitted.jobs[0].id;
      const end = Date.now() + 240_000;
      while (Date.now() < end) {
        const current = await state();
        const j = current.jobs.find((j) => j.id === id);
        assert.equal(j.engine, engine);
        if (j.status === 'done') {
          console.log(engine, j.kind, 'OK', Math.ceil((Date.now() - Date.parse(j.at)) / 1000) + 's');
          return current.products[0];
        }
        if (!['running', 'queued'].includes(j.status))
          throw new Error(j.kind + ' ' + j.status + ' ' + j.error);
        await wait(750);
      }
      throw new Error('Timed out');
    }
    if (!site) await job('run', { kind: 'test', engine });
    const brief = await job('create', { demo: !site, url: site ?? '', market: 'US' });
    const productId = brief.id;
    assert.ok(brief.brief.facts.length > 0, 'No sourced facts');
    const found = await job('confirm', {
      productId,
      version: brief.version,
      indices: brief.brief.facts.map((_, i) => i),
    });
    assert.ok(found.channels.length, 'No relevant news results');
    const channelId = found.channels[0].id;
    const drafted = await job('run', { kind: 'draft', productId, channelId });
    const draft = drafted.drafts[0];
    assert.ok(draft.subject && draft.body && draft.translation);
    const reviewed = await job('run', { kind: 'review', productId, draftId: draft.id });
    assert.ok(reviewed.drafts[0].review.summary);
    const edited = (
      await post('edit', {
        productId,
        draftId: draft.id,
        subject: draft.subject,
        body: draft.body + '\n\nThanks.',
      })
    ).products[0];
    assert.equal(edited.drafts[0].version, 2);
    assert.equal(edited.drafts[0].review, null);
    assert.equal(edited.drafts[1].id, draft.id);
    if (!site) {
      const translated = await job('run', {
        kind: 'translate',
        productId,
        draftId: edited.drafts[0].id,
      });
      assert.ok(translated.drafts[0].translation);
    }
    console.log(
      engine,
      site ? 'PUBLIC' : 'DEMO',
      'PASS',
      brief.brief.facts.length,
      'facts,',
      found.channels.length,
      'sources,',
      edited.drafts.length,
      'versions',
    );
  } finally {
    if (app) await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}
const ids = choice === 'both' ? ['codex', 'antigravity'] : [choice];
const results = await Promise.allSettled(ids.map(exercise));
results.forEach((result, i) => {
  if (result.status === 'rejected') {
    process.exitCode = 1;
    console.error(ids[i], result.reason instanceof Error ? result.reason.message : 'Failed');
  }
});
