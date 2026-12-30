import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {MahDaily,initDaily} from '../src/mah-daily.mjs';
import {DailyControl} from '../src/daily-control.mjs';
import {Store} from '../src/store.mjs';

function fixture(t,initial='2026-12-30T08:00:00Z'){
 const db=new DatabaseSync(':memory:');initDaily(db);t.after(()=>db.close());
 const store={db,assertProject(){},transaction(work){db.exec('BEGIN IMMEDIATE');try{const result=work();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}};
 let now=Date.parse(initial);
 const dispatch={now:()=>now,boundRoot(){throw Error('Local scheduling must never inspect a project binding');}};
 let daily=new MahDaily({store,dispatch,productId:'default'});
 return {store,dispatch,get daily(){return daily;},set:value=>{now=Date.parse(value);},restart(){daily=new MahDaily({store,dispatch,productId:'default'});return daily;},save:(kind='website',extra={})=>daily.configure(kind,{enabled:true,time:'09:00',zone:'UTC',...extra}),count:()=>db.prepare('SELECT count(*) AS n FROM local_daily_receipts').get().n};
}

test('local daily persists only admitted receipts, claims one identity and resumes after restart',async t=>{
 const f=fixture(t);
 await f.save('website',{enabled:false});assert.equal(f.daily.binding('website'),null);
 await f.save();const id=f.daily.binding('website').id;
 assert.equal(f.daily.view('website').nextAt,'2026-12-30T09:00:00.000Z');
 assert.equal(await f.daily.verify('website',id),null);
 f.set('2026-12-30T09:01:00Z');const receipt=await f.daily.verify('website',id);
 assert.match(receipt,/^[a-f0-9-]{36}$/);assert.equal(f.count(),1);
 assert.equal(await f.daily.verify('website',id),receipt);
 f.restart();assert.equal(await f.daily.verify('website',id),receipt);assert.equal(f.count(),1);
 assert.equal(await f.daily.verify('website','foreign-id'),null);
 assert.equal(await f.daily.verify('website',id,'2026-12-30T09:00:00.001Z'),null);
 assert.equal(f.daily.view('website').lastStatus,'completed');
});

test('sleeping and stopped services admit only the latest due occurrence, not a burst',async t=>{
 const f=fixture(t);await f.save();const id=f.daily.binding('website').id;
 f.set('2027-01-07T10:00:00Z');f.restart();
 const receipt=await f.daily.verify('website',id);
 assert.equal(f.count(),1);assert.ok(receipt);
 assert.equal(f.daily.binding('website').lastRun.scheduledFor,'2027-01-07T09:00:00.000Z');
 assert.equal(f.daily.view('website').nextAt,'2027-01-08T09:00:00.000Z');
 await f.daily.refresh();assert.equal(f.count(),1);
});

test('pause, explicit retiming and re-enable invalidate prior work without changing identity',async t=>{
 const f=fixture(t);await f.save();const id=f.daily.binding('website').id;
 f.set('2026-12-30T09:00:10Z');const old=await f.daily.verify('website',id);
 await f.save('website',{enabled:false,time:'12:00'});
 assert.equal(f.daily.binding('website').time,'09:00');
 f.set('2026-12-31T10:00:00Z');assert.equal(await f.daily.verify('website',id),null);
 await f.save('website',{time:'11:00',automatic:true});assert.equal(f.daily.view('website').status,'paused');
 await f.save('website',{time:'11:00'});assert.equal(f.daily.binding('website').id,id);
 assert.equal(await f.daily.verify('website',id),null);
 f.set('2026-12-31T11:00:01Z');const resumed=await f.daily.verify('website',id);
 assert.notEqual(resumed,old);assert.equal(f.count(),2);
 await f.save('website',{time:'12:00'});assert.equal(await f.daily.verify('website',id),null);
});

test('automatic retiming preserves a pending receipt while admitting the next market once',async t=>{
 const f=fixture(t);await f.save('discovery');const id=f.daily.binding('discovery').id;
 f.set('2026-12-30T09:00:01Z');const first=await f.daily.verify('discovery',id);
 await f.save('discovery',{time:'10:00',automatic:true});
 assert.equal(await f.daily.verify('discovery',id),first);
 f.set('2026-12-30T10:00:01Z');assert.notEqual(await f.daily.verify('discovery',id),first);
 assert.equal(f.count(),2);
});

test('DST skips nonexistent time and runs the first repeated local time only',async t=>{
 const spring=fixture(t,'2027-03-13T08:00:00Z');await spring.save('website',{time:'02:30',zone:'America/New_York'});
 assert.equal(spring.daily.view('website').nextAt,'2027-03-15T06:30:00.000Z');
 const autumn=fixture(t,'2027-11-07T04:00:00Z');await autumn.save('website',{time:'01:30',zone:'America/New_York'});
 const id=autumn.daily.binding('website').id;
 assert.equal(autumn.daily.view('website').nextAt,'2027-11-07T05:30:00.000Z');
 autumn.set('2027-11-07T05:31:00Z');const first=await autumn.daily.verify('website',id);
 autumn.set('2027-11-07T06:31:00Z');assert.equal(await autumn.daily.verify('website',id),first);
 assert.equal(autumn.daily.view('website').nextAt,'2027-11-08T06:30:00.000Z');assert.equal(autumn.count(),1);
});

test('product databases and website/discovery definitions have independent receipts',async t=>{
 const a=fixture(t),b=fixture(t);await a.save();await a.save('discovery',{time:'10:00'});await b.save();
 a.set('2026-12-30T09:01:00Z');b.set('2026-12-30T09:01:00Z');
 const ar=await a.daily.verify('website',a.daily.binding('website').id),br=await b.daily.verify('website',b.daily.binding('website').id);
 assert.notEqual(ar,br);assert.equal(await a.daily.verify('discovery',a.daily.binding('discovery').id),null);
 assert.equal(await a.daily.verify('website',b.daily.binding('website').id),null);
 assert.equal(a.count(),1);assert.equal(b.count(),1);
});

test('invalid settings leave the schedule disabled and never create a receipt',async t=>{
 const f=fixture(t);
 for(const args of [{time:'24:00'},{zone:'Invalid/Zone'},{time:900},{enabled:'true'}])await assert.rejects(f.save('website',args));
 assert.equal(f.daily.binding('website'),null);assert.equal(f.count(),0);
});

test('original DailyControl consumes a local trigger and deduplicates the original business action',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'reachbot-local-daily-'));const store=new Store(join(dir,'state.sqlite'),{projectId:'local-daily-test'});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 let enabled=false,clock=Date.now(),captures=0;
 const nextMinute=Math.floor(clock/60000)*60000+60000,time=new Date(nextMinute).toISOString().slice(11,16);
 const library={monitorState:()=>({enabled}),getProduct:()=>({version:1}),collect:async()=>{captures++;},recordMonitor(){},importSiteMedia:async()=>{}};
 const briefs={state:()=>({revision:1,site:{version:1},approved:{sourceVersion:1}})};
 const daily=new DailyControl({store,dispatch:{now:()=>clock},productId:'default',library,briefs,live:{settings:()=>({schedule:{enabled:false}})}});
 daily.timing=()=>({time,zone:'UTC'});
 await daily.change('website',()=>{enabled=true;});const id=daily.mah.binding('website').id;
 clock=nextMinute+1000;await daily.receive();while(daily.jobs.size)await Promise.all([...daily.jobs]);
 assert.equal(captures,1);assert.equal(daily.view('website').result,'unchanged');
 await daily.receive();while(daily.jobs.size)await Promise.all([...daily.jobs]);assert.equal(captures,1);
 await daily.change('website',()=>{enabled=false;});assert.equal(await daily.mah.verify('website',id),null);
});
