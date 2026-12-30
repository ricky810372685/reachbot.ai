import {randomUUID} from 'node:crypto';
import {fail} from './config.mjs';

const kinds=new Set(['website','discovery']);
const invalid=()=>fail('BODY_INVALID','请核对定时任务设置。');
const iso=at=>new Date(at).toISOString();
const formats=new Map();
function parts(at,zone){
 let format=formats.get(zone);
 if(!format){format=new Intl.DateTimeFormat('en-CA',{timeZone:zone,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});formats.set(zone,format);}
 return Object.fromEntries(format.formatToParts(at).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
}
function day(at,zone){const p=parts(at,zone);return `${p.year}-${p.month}-${p.day}`;}
function shift(date,n){const d=new Date(date+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);}
// Select the first occurrence of a repeated local time and skip nonexistent times.
function instant(date,time,zone){
 const target=Date.parse(date+'T'+time+':00Z'),offsets=new Set();
 for(let n=-36;n<=36;n+=6){const at=target+n*3600000,p=parts(at,zone);offsets.add(Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`)-at);}
 const values=[...offsets].map(offset=>target-offset).filter(at=>{const p=parts(at,zone);return `${p.year}-${p.month}-${p.day}`===date&&`${p.hour}:${p.minute}`===time;});
 return values.length?Math.min(...values):null;
}
function next(after,time,zone){
 const start=day(after,zone);
 for(let n=0;n<8;n++){const at=instant(shift(start,n),time,zone);if(at!==null&&at>after)return iso(at);}
 invalid();
}
function latest(at,time,zone){
 const start=day(at,zone);
 for(let n=0;n<8;n++){const due=instant(shift(start,-n),time,zone);if(due!==null&&due<=at)return due;}
 return null;
}

// Local receipts replace scheduler-agent invocations. The original business
// controller still claims each receipt and owns every action and safety check.
export class LocalDaily{
 constructor({store,dispatch,productId,dailyClock,clock}){
  Object.assign(this,{store,dispatch,productId});
  this.clock=dailyClock??clock??dispatch?.now??Date.now;
  this.cache=new Map();this.busy=false;this.refreshing=false;this.pendingKinds=new Set();
  store.db.exec(`CREATE TABLE IF NOT EXISTS local_daily_receipts(
   id TEXT PRIMARY KEY,kind TEXT NOT NULL,binding_id TEXT NOT NULL,revision INTEGER NOT NULL,
   scheduled_for TEXT NOT NULL,UNIQUE(kind,binding_id,revision,scheduled_for))`);
 }
 now(){const at=Number(this.clock());if(!Number.isFinite(at))invalid();return at;}
 binding(kind){if(!kinds.has(kind))invalid();const row=this.store.db.prepare('SELECT body FROM mah_daily WHERE kind=?').get(kind);return row?JSON.parse(row.body):null;}
 save(kind,binding){this.store.assertProject();this.store.db.prepare('INSERT OR REPLACE INTO mah_daily VALUES(?,?)').run(kind,JSON.stringify(binding));}
 snapshot(binding){return binding?{status:binding.enabled?'active':'paused',nextAt:binding.enabled?binding.nextAt:null,lastAt:binding.lastRun?.scheduledFor??null,lastStatus:binding.lastRun?'completed':null}:{status:'off',nextAt:null,lastAt:null,lastStatus:null};}
 view(kind){if(this.pendingKinds.has(kind))return {...this.snapshot(this.binding(kind)),status:'syncing'};return this.cache.get(kind)??this.snapshot(this.binding(kind));}
 // An explicit stop must also invalidate a due receipt. Unlike a retime,
 // it never admits a missed occurrence before disabling the binding.
 pauseInTransaction(kind){
  const current=this.binding(kind);
  if(current?.enabled&&current.local===true){
   this.save(kind,{...current,enabled:false,revision:current.revision+1,nextAt:null,lastRun:null});
  }
  this.cache.delete(kind);
 }
 async configure(kind,{enabled,time,zone,automatic=false}){
  if(!kinds.has(kind)||typeof enabled!=='boolean'||typeof time!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)||typeof zone!=='string'||!zone)invalid();
  try{zone=new Intl.DateTimeFormat('en',{timeZone:zone}).resolvedOptions().timeZone;}catch{invalid();}
  if(this.busy)fail('ACTION_BUSY','正在更新定时任务，请稍候。',409);
  this.busy=true;this.pendingKinds.add(kind);
  try{
   const saved=this.binding(kind);
   if(!saved&&(!enabled||automatic))return this.snapshot(saved);
   if(saved&&saved.local!==true)fail('MAH_SCHEDULE_UNAVAILABLE','此日程不属于独立版，请重新核对。',503);
   if(automatic&&(!saved?.enabled))return this.snapshot(saved);
   const at=this.now();
   // Before changing an active definition, persist its latest due occurrence.
   if(saved?.enabled)this.materialize(kind,saved,at);
   const current=this.binding(kind)??saved;
   const changed=!current||current.enabled!==enabled||(enabled&&(current.time!==time||current.zone!==zone));
   const binding=changed?{
    ...(current??{}),id:current?.id??randomUUID(),local:true,created:true,enabled,
    time:enabled?time:current.time,zone:enabled?zone:current.zone,
    revision:(current?.revision??0)+1,activatedAt:iso(at),
    nextAt:enabled?next(at,time,zone):null,
    lastRun:automatic?current?.lastRun??null:null,
   }:current;
   this.save(kind,binding);this.cache.set(kind,this.snapshot(binding));
   return this.snapshot(binding);
  }finally{this.pendingKinds.delete(kind);this.busy=false;}
 }
 materialize(kind,binding,at){
  if(!binding.enabled||!binding.nextAt||Date.parse(binding.nextAt)>at)return binding;
  const due=latest(at,binding.time,binding.zone);
  if(due===null||due<Date.parse(binding.nextAt))return binding;
  // Sleeping or stopped services admit only the most recent occurrence.
  return this.store.transaction(()=>{
   this.store.assertProject();
   const current=this.binding(kind);
   if(!current||current.id!==binding.id||current.revision!==binding.revision||!current.enabled)return current;
   const stamp=iso(due);
   this.store.db.prepare('INSERT OR IGNORE INTO local_daily_receipts VALUES(?,?,?,?,?)').run(randomUUID(),kind,current.id,current.revision,stamp);
   const receipt=this.store.db.prepare('SELECT id FROM local_daily_receipts WHERE kind=? AND binding_id=? AND revision=? AND scheduled_for=?').get(kind,current.id,current.revision,stamp);
   const updated={...current,nextAt:next(at,current.time,current.zone),lastRun:{id:receipt.id,scheduledFor:stamp}};
   this.save(kind,updated);return updated;
  });
 }
 async read(kind){
  let binding=this.binding(kind);if(!binding)return null;
  if(binding.local!==true)fail('MAH_SCHEDULE_UNAVAILABLE','此日程不属于独立版，请重新核对。',503);
  binding=this.materialize(kind,binding,this.now());
  this.cache.set(kind,this.snapshot(binding));
  const [hour,minute]=binding.time.split(':').map(Number);
  return {scheduled_task_id:binding.id,registration_state:'registered',status:binding.enabled?'waiting':'paused',
   schedule:{kind:'cron',expression:`${minute} ${hour} * * *`,timezone:binding.zone},next_fire_at:binding.nextAt,
   last_run:binding.lastRun?{status:'completed',started_at:binding.lastRun.scheduledFor,finished_at:binding.lastRun.scheduledFor}:null};
 }
 async refresh(){if(this.refreshing)return;this.refreshing=true;try{for(const kind of kinds)if(this.binding(kind))await this.read(kind);}finally{this.refreshing=false;}}
 async verify(kind,id,since){
  const before=this.binding(kind);if(!before||before.id!==id||!before.enabled)return null;
  await this.read(kind);
  const binding=this.binding(kind),run=binding?.lastRun;
  if(!binding?.enabled||binding.id!==id||!run||since&&Date.parse(run.scheduledFor)<Date.parse(since))return null;
  const receipt=this.store.db.prepare('SELECT id FROM local_daily_receipts WHERE id=? AND kind=? AND binding_id=? AND scheduled_for=?').get(run.id,kind,id,run.scheduledFor);
  return receipt?.id??null;
 }
}
