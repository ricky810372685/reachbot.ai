import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, linkSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server.mjs';
import { startWorkbench } from '../src/standalone.mjs';
import { createWorkbenchAdapter } from '../public/core/adapter.js';

function workspace(t) {
  const parent = mkdtempSync(join(tmpdir(), 'reachbot-workbench-'));
  t.after(() => rmSync(parent, {recursive:true, force:true}));
  return parent;
}

function isolated(options) {
  const blocked = () => assert.fail('Unexpected external request');
  return createApp({...options, gmailOptions:{fetch:blocked}, mahOptions:{...options.mahOptions,execute:blocked}});
}

async function connect(run) {
  const home = await fetch(run.url + '?productId=default');
  assert.equal(home.status, 200);
  assert.equal(home.redirected, true);
  const {origin, searchParams} = new URL(home.url);
  assert.equal(searchParams.get('projectId'), run.projectId);
  assert.equal(searchParams.get('productId'), 'default');
  assert.deepEqual(await home.text(), readFileSync('public/index.html', 'utf8'));
  const adapter = createWorkbenchAdapter({
    location: {href:home.url, hash:'#settings'},
    storage: {getItem:()=>null, setItem(){}}, history:{replaceState(){}},
    fetch: (path, options={}) => fetch(origin+path, {...options, headers:{...options.headers, origin}}),
  });
  return {adapter, project:await adapter.refresh()};
}

test('原版工作台的 23 个前端文件、文件名和内容逐字节一致', () => {
  // components/app a774b4f54253779053015d3e82aaf131bfa2bf04, public tree dea9dc93
  const paths = readdirSync('public', {recursive:true, withFileTypes:true})
    .filter(item => item.isFile()).map(item => item.parentPath+'/'+item.name).sort();
  assert.equal(paths.length, 23);
  const fingerprint = createHash('sha256');
  for (const name of paths) fingerprint.update(name).update('\0').update(readFileSync(name));
  assert.equal(fingerprint.digest('hex'), '8b33f41a3f33a7efaac58cde03e06d8334e678c40ef21b010ceba6aa737b6421');
});

test('原版设置适配器能读写全自动推广，切换引擎并重启后保留同一日程', async t => {
  const parent = workspace(t);
  const boot = engine => startWorkbench(isolated, {parent, engine, port:0});
  let run = await boot('codex');
  try {
    assert.equal(run.app.dispatch.engine,'codex');
    assert.equal(run.app.dispatch.run,undefined);
    const {adapter,project} = await connect(run);
    assert.equal(project.name,'DoMore');
    assert.equal(project.automation.enabled,false);
    assert.equal(project.automation.activeStageCount,5);
    assert.deepEqual(Object.keys(project.automation.stages).sort(),['discovery','drafting','replies','sending','website']);
    assert.equal(project.gmail.connected,false);
    assert.equal(project.mail.enabled,false);
    await assert.rejects(adapter.updateAutomation({expectedVersion:1,enabled:true}),{code:'AUTOMATION_PREREQ_PROFILE'});
    const stages = {discovery:{enabled:false},drafting:{enabled:false},sending:{enabled:false},replies:{enabled:false},website:{enabled:true,time:'17:08'}};
    await adapter.updateAutomation({expectedVersion:1,enabled:true,stages});
    const updated = await adapter.refresh();
    assert.equal(updated.automation.enabled,true);
    assert.equal(updated.automation.activeStageCount,1);
    assert.equal(updated.automation.scheduleError,null);
    assert.equal(updated.library.monitor.automation.status,'active');
    const schedule = run.app.daily.mah.binding('website');
    assert.equal(schedule.time,'17:08');
    assert.ok(schedule.local && schedule.enabled);
    const id = run.projectId;
    await assert.rejects(boot('antigravity'),/已在运行/);
    await run.close();
    run = await boot('antigravity');
    assert.equal(run.projectId,id);
    assert.equal(run.app.dispatch.engine,'antigravity');
    assert.equal(run.app.daily.mah.binding('website').id,schedule.id);
    const second = await connect(run);
    assert.equal(second.project.automation.enabled,true);
    await second.adapter.updateAutomation({expectedVersion:second.project.automation.version,enabled:false});
    const final = await second.adapter.refresh();
    assert.equal(final.automation.enabled,false);
    assert.equal(final.library.monitor.automation.status,'paused');
    assert.equal(final.gmail.connected,false);
    assert.equal(final.mail.enabled,false);
    assert.equal(run.app.dispatch.list().length,0);
  } finally {
    await run.close();
  }
});

test('独立入口允许外部链接导航到首页，阻止外站读取接口及无凭据修改设置', async t => {
  const run = await startWorkbench(isolated,{parent:workspace(t),port:0});
  try {
    const nav = await new Promise((resolve,reject)=>get(run.url,{headers:{'sec-fetch-site':'cross-site','sec-fetch-dest':'document','sec-fetch-mode':'navigate'}},r=>{r.resume();resolve(r.statusCode)}).on('error',reject));
    assert.equal(nav,302);
    assert.equal((await fetch(run.url+'api/channel-state',{headers:{origin:'https://other.example'}})).status,403);
    assert.equal((await fetch(run.url+'api/automation',{method:'POST',headers:{origin:new URL(run.url).origin,'content-type':'application/json'},body:'{}'})).status,403);
  } finally { await run.close(); }
});

test('不打开未绑定目录、仓内路径或硬链接到其他数据的文件', async t => {
  const parent = workspace(t);
  const dir = join(parent,'workbench');
  const file = join(dir,'state.sqlite');
  const boot = () => startWorkbench(isolated,{parent,port:0});
  mkdirSync(dir,{mode:0o700});
  writeFileSync(file,'foreign',{mode:0o600});
  await assert.rejects(boot(),/独立私有数据/);
  assert.equal(readFileSync(file,'utf8'),'foreign');
  writeFileSync(join(dir,'workspace.id'),'reachbot-ai-4787c637-c133-4b20-9cb1-9e4e63443fbb');
  linkSync(file,join(parent,'other.sqlite'));
  await assert.rejects(boot(),/独立私有数据/);
  assert.equal(readFileSync(file,'utf8'),'foreign');
  await assert.rejects(startWorkbench(isolated,{parent:process.cwd(),port:0}),/独立私有数据/);
});
