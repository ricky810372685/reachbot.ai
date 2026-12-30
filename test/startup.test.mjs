import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {startPage} from '../public/startup.js';

const settle=()=>new Promise(resolve=>setImmediate(resolve));
function page(storage=new Map()){
 const nodes=Object.fromEntries(['startup','startup-message','startup-retry','workbench'].map(id=>[id,{hidden:id==='workbench',textContent:id==='startup-message'?'Loading':'',attributes:{},setAttribute(name,value){this.attributes[name]=value;}}]));
 const links=[],timers=new Map();let now=0,sequence=0,reloads=0;
 const location={href:'http://127.0.0.1:4319/?projectId=qa&productId=one#settings',reload(){reloads++;}};
 const win={
  location,
  document:{getElementById:id=>nodes[id],createElement:tag=>{assert.equal(tag,'link');return {};},head:{append:link=>links.push(link)}},
  sessionStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
  setTimeout(callback,delay){const id=++sequence;timers.set(id,{at:now+delay,callback});return id;},
  clearTimeout:id=>timers.delete(id)
 };
 return {win,nodes,links,storage,get reloads(){return reloads;},get timerCount(){return timers.size;},advance(ms){now+=ms;for(const [id,timer]of timers)if(timer.at<=now){timers.delete(id);timer.callback();}},clickRetry(){let prevented=false;nodes['startup-retry'].onclick({preventDefault(){prevented=true;}});assert.equal(prevented,true);}};
}
function begin(p){
 const module=Promise.withResolvers(),read=Promise.withResolvers();let loads=0;
 const done=startPage(p.win,()=>{loads++;return module.promise;});
 return {module,read,done,get loads(){return loads;},app(){module.resolve({initialRead:read.promise});}};
}
const hidden=p=>{assert.equal(p.nodes.workbench.hidden,true);assert.equal(p.nodes.startup.hidden,false);};
const ready=p=>{assert.equal(p.nodes.workbench.hidden,false);assert.equal(p.nodes.startup.hidden,true);assert.equal(p.timerCount,0);};

test('the static document shows startup recovery before opening the workbench',()=>{
 const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
 assert.match(html,/<[^>]+id="startup"[^>]*role="status"/);
 assert.match(html,/<[^>]+id="startup-message"[^>]*>[^<\s][^<]*</);
 assert.match(html,/<button\b[^>]+id="startup-retry"[^>]+hidden/);
 assert.ok(html.indexOf('src="/startup.js"')<html.indexOf('src="/app.js"'));
 assert.match(html,/<[^>]+id="workbench"[^>]*\bhidden\b/);
 assert.match(html,/<script\b[^>]+type="module"[^>]+src="\/startup\.js"/);
 assert.doesNotMatch(html,/<link\b[^>]+rel="stylesheet"/);
});

for(const order of ['styles-first','read-first'])test(`workbench waits for both styles and initial state (${order})`,async()=>{
 const p=page(),b=begin(p);hidden(p);assert.equal(b.loads,1);
 assert.equal(p.links.length,1);assert.equal(p.links[0].rel,'stylesheet');assert.equal(p.links[0].href,'/styles.css');
 b.app();await settle();hidden(p);
 if(order==='styles-first')p.links[0].onload();else b.read.resolve();
 await settle();hidden(p);
 if(order==='styles-first')b.read.resolve();else p.links[0].onload();
 await b.done;ready(p);assert.equal(p.links.length,1);
 p.clickRetry();assert.equal(p.reloads,0);
 // Duplicate and out-of-order resource events cannot undo a completed startup.
 p.links[0].onerror();p.links[0].onload();p.advance(60000);await settle();ready(p);
});

test('slow startup remains visible and offers recovery while work is pending',async()=>{
 const p=page(),b=begin(p),initial=p.nodes['startup-message'].textContent;
 p.advance(7999);assert.equal(p.nodes['startup-message'].textContent,initial);
 p.advance(1);hidden(p);assert.notEqual(p.nodes['startup-message'].textContent,initial);
 assert.equal(typeof p.nodes['startup-retry'].onclick,'function');
 b.app();p.links[0].onload();await settle();hidden(p);
 b.read.resolve();await b.done;ready(p);
});

for(const failure of ['module','styles','initial-read'])test(`${failure} failure reloads once, then leaves a manual recovery link`,async()=>{
 const storage=new Map();
 for(const expectedReloads of [1,0]){
  const p=page(storage),b=begin(p),url=p.win.location.href;
  if(failure==='module')b.module.reject(Error('module unavailable'));
  else if(failure==='styles')p.links[0].onerror();
  else{b.app();p.links[0].onload();b.read.reject(Error('initial state unavailable'));}
  await b.done;hidden(p);assert.equal(p.reloads,expectedReloads);assert.equal(p.win.location.href,url);assert.equal(p.timerCount,0);
  const message=p.nodes['startup-message'].textContent;
  if(!expectedReloads)assert.equal(p.nodes.startup.attributes.role,'alert');
  // The other branch can complete after failure. It must not reveal the page.
  b.app();b.read.resolve();p.links[0].onload();p.advance(60000);await settle();hidden(p);
  assert.equal(p.nodes['startup-message'].textContent,message);assert.equal(p.reloads,expectedReloads);
  if(!expectedReloads){p.clickRetry();assert.equal(p.reloads,1);}
 }
});

test('successful recovery clears the reload guard for a future navigation',async()=>{
 const storage=new Map(),failed=page(storage),b=begin(failed);
 b.module.reject(Error('offline'));await b.done;assert.equal(failed.reloads,1);assert.equal(storage.size,1);
 const recovered=page(storage),r=begin(recovered);r.app();recovered.links[0].onload();r.read.resolve();await r.done;ready(recovered);assert.equal(storage.size,0);
 const next=page(storage),n=begin(next);n.module.reject(Error('another navigation failed'));await n.done;assert.equal(next.reloads,1);
});

for(const denial of ['getter','read','write'])test(`sessionStorage ${denial} denial keeps manual recovery without automatic reload loops`,async()=>{
 const p=page();
 const denied=()=>{throw new DOMException('storage unavailable','SecurityError');};
 if(denial==='getter')Object.defineProperty(p.win,'sessionStorage',{get:denied});
 else p.win.sessionStorage[denial==='read'?'getItem':'setItem']=denied;
 const b=begin(p);b.module.reject(Error('module unavailable'));await b.done;
 hidden(p);assert.equal(p.reloads,0);assert.equal(p.nodes.startup.attributes.role,'alert');
 p.advance(60000);await settle();assert.equal(p.reloads,0);p.clickRetry();assert.equal(p.reloads,1);
});

test('successful startup tolerates unavailable optional session storage',async()=>{
 const p=page();Object.defineProperty(p.win,'sessionStorage',{get(){throw new DOMException('denied','SecurityError');}});
 const b=begin(p);b.app();p.links[0].onload();b.read.resolve();await b.done;ready(p);assert.equal(p.reloads,0);
});
