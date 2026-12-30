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

async function connect(run, productId = 'default') {
  const home = await fetch(run.url + '?productId=' + productId);
  assert.equal(home.status, 200);
  assert.equal(home.redirected, true);
  const {origin, searchParams} = new URL(home.url);
  assert.equal(searchParams.get('projectId'), run.projectId);
  assert.equal(searchParams.get('productId'), productId);
  assert.deepEqual(await home.text(), readFileSync('public/index.html', 'utf8'));
  const adapter = createWorkbenchAdapter({
    location: {href:home.url, hash:'#settings'},
    storage: {getItem:()=>null, setItem(){}}, history:{replaceState(){}},
    fetch: (path, options={}) => fetch(origin+path, {...options, headers:{...options.headers, origin}}),
  });
  return {adapter, project:await adapter.refresh()};
}

test('除启动、驱动设置与资料编辑外，其余 17 个前端文件与原版逐字节一致', () => {
  // components/app a774b4f54253779053015d3e82aaf131bfa2bf04, public tree dea9dc93
  const paths = readdirSync('public', {recursive:true, withFileTypes:true})
    .filter(item => item.isFile()).map(item => item.parentPath+'/'+item.name).sort();
  assert.equal(paths.length, 24);
  const allowed = ['public/app.js','public/components/modal.js','public/core/adapter.js','public/index.html','public/startup.js','public/views/assets-view.js','public/views/settings-view.js'];
  assert.deepEqual(paths.filter(name=>allowed.includes(name)),allowed);
  const fingerprint = createHash('sha256');
  for (const name of paths.filter(name=>!allowed.includes(name))) fingerprint.update(name).update('\0').update(readFileSync(name));
  assert.equal(fingerprint.digest('hex'), '9a84a48562c5f8978f09f8ad26a8050574737a6f8d49360e2fa537f4b56ff2ff');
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

test('设置切换只影响新提交的任务，所有产品共享，正常重启保留选择', async t => {
  const parent = workspace(t);
  const calls = [];
  const first = Promise.withResolvers();
  const factory = options => createApp({
    ...options,
    gmailOptions:{fetch:async()=>assert.fail('Unexpected Gmail request')},
    mahOptions:{
      ...options.mahOptions,
      detect:async id=>({[id]:{installed:true}}),
      execute:async id=>{
        calls.push(id);
        if(calls.length===1)await first.promise;
        return {value:{text:id}};
      },
    },
  });
  const boot = engine => startWorkbench(factory,{parent,port:0,engine});
  let run = await boot();
  const schema = {type:'object',required:['text'],properties:{text:{type:'string'}},additionalProperties:false};
  const generate = key => run.app.dispatch.generate('fixture',{key},schema,{kind:'market'});
  try {
    const {adapter,project} = await connect(run);
    assert.deepEqual(project.engine,{id:'codex',version:1});
    const nextProduct = async name=>{
      const response=await fetch(run.url+'api/products/create',{
        method:'POST',headers:{origin:new URL(run.url).origin,'content-type':'application/json','x-csrf-token':adapter.state.raw.csrf},
        body:JSON.stringify({name,siteUrl:'https://example.test/',audience:'',signature:'',domain:'',expectedVersion:adapter.currentProject().metadata.version}),
      });
      assert.equal(response.status,200);
      const {product}=await response.json();
      return (await connect(run,product.id)).adapter;
    };
    const second = await nextProduct('Second');
    const pending = generate('first');
    assert.deepEqual(calls,['codex']);
    await second.updateEngine({id:'antigravity',expectedVersion:1});
    assert.deepEqual(second.currentProject().engine,{id:'antigravity',version:2});
    await assert.rejects(adapter.updateEngine({id:'codex',expectedVersion:1}),{code:'ENGINE_CONFLICT'});
    const current = await adapter.refresh();
    assert.deepEqual(current.engine,second.currentProject().engine);
    assert.deepEqual(current.automation,project.automation);
    assert.deepEqual(current.gmail,project.gmail);
    assert.equal(current.mail.enabled,project.mail.enabled);
    assert.deepEqual(current.config,project.config);
    assert.equal((await nextProduct('Third')).currentProject().engine.id,'antigravity');
    assert.equal((await generate('second')).content.text,'antigravity');
    first.resolve();
    assert.equal((await pending).content.text,'codex');
    assert.deepEqual(calls,['codex','antigravity']);
    assert.deepEqual(run.app.store.db.prepare('SELECT engine FROM agent_tasks ORDER BY rowid').all().map(r=>r.engine),calls);
    await run.close();
    run = await boot();
    const restarted = await connect(run);
    assert.deepEqual(restarted.project.engine,{id:'antigravity',version:2});
    assert.equal(run.app.dispatch.engine,'antigravity');
    await restarted.adapter.updateEngine({id:'codex',expectedVersion:2});
    assert.equal((await generate('third')).content.text,'codex');
    assert.deepEqual(restarted.adapter.currentProject().engine,{id:'codex',version:3});
    await run.close();
    run = await boot('antigravity');
    assert.equal(run.app.dispatch.engine,'antigravity');
    await run.close();
    run = await boot();
    assert.equal(run.app.dispatch.engine,'codex');
  } finally {
    first.resolve();
    await run.close();
  }
});

test('驱动拒绝非法输入、无凭据请求和不可运行的 CLI，不改变已有配置', async t => {
  const probes=[];
  const factory = options => isolated({...options,mahOptions:{...options.mahOptions,
    detect:async id=>{probes.push(id);return {[id]:{installed:false}};}}});
  const run = await startWorkbench(factory,{parent:workspace(t),port:0});
  try {
    const {adapter,project} = await connect(run);
    const body={id:'antigravity',expectedVersion:1};
    const post = headers=>fetch(run.url+'api/engine',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)});
    assert.equal((await post({origin:new URL(run.url).origin})).status,403);
    assert.equal((await post({origin:'https://other.example','x-csrf-token':adapter.state.raw.csrf})).status,403);
    for(const invalid of [{...body,id:'custom'}, {...body,path:'agy'}, {...body,expectedVersion:0}, {id:'codex'}]){
      await assert.rejects(adapter.updateEngine(invalid),{code:'BODY_INVALID'});
    }
    assert.deepEqual(probes,[]);
    await assert.rejects(adapter.updateEngine(body),{code:'ENGINE_UNAVAILABLE'});
    assert.deepEqual(probes,['antigravity']);
    assert.deepEqual(adapter.currentProject().engine,project.engine);
    assert.equal(run.app.dispatch.engine,'codex');
    assert.equal(run.app.store.db.prepare('SELECT COUNT(*) n FROM workbench_engine').get().n,0);
    assert.deepEqual(run.app.dispatch.list(),[]);
  } finally { await run.close(); }
});


// Browser privacy policy can reject the Storage getter before any method is called.
// Preferences are optional. A direct product/view link must still start from HTTP.
for(const unavailable of ['getter','getItem','setItem']){
 test(`cold startup tolerates localStorage ${unavailable} denial and preserves the linked view`,async t=>{
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  const denied=()=>{throw new DOMException('Storage unavailable','SecurityError')};
  let accesses=0,reads=0,writes=0;
  const storage={
   getItem(){reads++;if(unavailable==='getItem')return denied();return null;},
   setItem(){writes++;if(unavailable==='setItem')return denied();}
  };
  Object.defineProperty(globalThis,'localStorage',{configurable:true,get(){accesses++;return unavailable==='getter'?denied():storage;}});
  t.after(()=>{if(descriptor)Object.defineProperty(globalThis,'localStorage',descriptor);else delete globalThis.localStorage;});
  const run=await startWorkbench(isolated,{parent:workspace(t),port:0});
  t.after(()=>run.close());
  const home=await fetch(run.url);
  const location=new URL(home.url);location.hash='#settings';
  const requests=[];
  const adapter=createWorkbenchAdapter({
   location,history:{replaceState(_state,_title,hash){location.hash=hash;}},
   fetch:(path,options={})=>{requests.push([path,options.method??'GET']);return fetch(new URL(path,location),options);}
  });
  assert.equal(accesses,1);
  assert.doesNotThrow(()=>adapter.restoreUiState());
  assert.equal(adapter.state.currentView,'settings');
  const project=await adapter.refresh();
  assert.equal(project.id,run.projectId);
  assert.equal(adapter.state.trusted,true);
  assert.equal(project.mail.enabled,false);
  assert.deepEqual(requests,[['/api/channel-state','GET']]);
  assert.doesNotThrow(()=>adapter.setView('assets'));
  assert.equal(adapter.state.currentView,'assets');
  assert.equal(location.hash,'#assets');
  assert.equal(reads,unavailable==='getter'?0:1);
  assert.equal(writes,unavailable==='getter'?0:1);
  assert.equal(run.app.gmail.state().connected,false);
  assert.equal(run.app.queue.list().length,0);
 });
}

test('an explicit storage choice bypasses an unavailable browser Storage getter',()=>{
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 let accesses=0,reads=0,writes=0;
 Object.defineProperty(globalThis,'localStorage',{configurable:true,get(){accesses++;throw new DOMException('Storage unavailable','SecurityError');}});
 try{
  const location=new URL('http://127.0.0.1/?projectId=isolated-storage#tasks');
  const disabled=createWorkbenchAdapter({location,storage:null});
  disabled.restoreUiState();disabled.persistUiState();
  assert.equal(disabled.state.currentView,'tasks');
  const injected=createWorkbenchAdapter({location,storage:{getItem(){reads++;return JSON.stringify({currentView:'assets'});},setItem(){writes++;}}});
  injected.restoreUiState();injected.persistUiState();
  assert.equal(injected.state.currentView,'tasks');
  assert.equal(accesses,0);assert.equal(reads,1);assert.equal(writes,1);
 }finally{if(descriptor)Object.defineProperty(globalThis,'localStorage',descriptor);else delete globalThis.localStorage;}
});
