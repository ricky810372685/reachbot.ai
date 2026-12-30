import test from 'node:test';
import assert from 'node:assert/strict';
import {bindAssetsEvents,hasProfileDraft} from '../public/views/assets-view.js';
import {installModalGlobals,openModal,closeModal,resetTransientUi,setModalFocusContext,hasModalDraft} from '../public/components/modal.js';
import {setLang} from '../public/core/i18n.js';

// Run the actual handlers with a small DOM and a simulated product writer.
function fixture(t){
 const prior=globalThis.document,all=root=>[root,...root.children.flatMap(all)];
 let doc;
 class Element{
  constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this.attributes=new Map();this.listeners={};this.className='';this.value='';this.disabled=false;this.hidden=false;this.dataset={};this._text='';}
  set textContent(value){this._text=String(value);this.replaceChildren();}get textContent(){return this._text+this.children.map(n=>n.textContent).join('');}
  append(...nodes){for(const node of nodes){node.parentElement=this;this.children.push(node);}}
  replaceChildren(...nodes){for(const node of this.children)node.parentElement=null;this.children=[];this.append(...nodes);}
  setAttribute(key,value){this.attributes.set(key,String(value));}getAttribute(key){return this.attributes.get(key)??null;}
  contains(node){return node===this||this.children.some(child=>child.contains(node));}
  get isConnected(){return doc.body.contains(this);}
  closest(selector){return selector==='[hidden]'?(this.hidden?this:this.parentElement?.closest(selector)??null):null;}
  querySelectorAll(selector){return all(this).slice(1).filter(node=>selector.split(',').some(part=>node.tagName===part.trim().split(/[:\[]/)[0].toUpperCase()&&(!part.includes(':disabled')||!node.disabled)));}
  getClientRects(){return this.closest('[hidden]')?[]:[{}];}
  focus(){doc.activeElement=this;}
  addEventListener(type,fn){(this.listeners[type]??=[]).push(fn);}
  async emit(type,props={}){
   const event={target:this,defaultPrevented:false,preventDefault(){this.defaultPrevented=true;},stopPropagation(){this.stopped=true;},...props};
   let target=this;
   while(target){await target['on'+type]?.(event);for(const fn of target.listeners?.[type]??[])await fn(event);if(event.stopped)break;target=target.parentElement??(target===doc?null:doc);}
   return event;
  }
  click(){if(this.disabled)return;this.focus();return this.emit('click');}
 }
 doc={body:new Element('body'),activeElement:null,listeners:{},createElement:tag=>new Element(tag),getElementById:id=>all(doc.body).find(n=>n.id===id),querySelector:selector=>selector==='main'?doc.getElementById('main'):selector==='.topbar'?doc.getElementById('topbar'):null,querySelectorAll:()=>[],addEventListener(type,fn){(this.listeners[type]??=[]).push(fn);}};
 const add=(id,parent=doc.body,tag='div')=>{const node=new Element(tag);node.id=id;parent.append(node);return node;};
 add('main');add('topbar');add('read-status');add('toast');
 const backdrop=add('modal-backdrop');backdrop.hidden=true;
 const dialog=add('modal-dialog',backdrop);add('modal-title',dialog);add('modal-close',dialog,'button');add('modal-body',dialog);
 const assets=add('view-assets',doc.getElementById('main'));
 for(const id of ['btn-edit-profile','btn-open-upload','btn-nudge-upload','btn-assets-go-tasks','btn-version-history'])add(id,assets,'button');
 const project={productId:'default',metadata:{id:'default',name:'Original',siteUrl:'https://example.test/',signature:'Example Team',domain:'Domain',audience:'Audience',version:3},library:{}};
 const calls=[];let update=async()=>{};
 const adapter={state:{currentProjectId:'workspace',projectEpoch:1,currentView:'assets'},currentProject:()=>project,canWrite:()=>true,errorText:()=> '保存未完成，请重试。',updateProduct:async value=>{calls.push(value);return update(value);}};
 const ctx={adapter,onRenderAll(){},onNavigate(){}};
 globalThis.document=doc;setLang('zh-CN');setModalFocusContext(adapter);installModalGlobals();bindAssetsEvents(ctx);
 t.after(()=>{resetTransientUi();setModalFocusContext(null);if(prior===undefined)delete globalThis.document;else globalThis.document=prior;});
 const body=doc.getElementById('modal-body');
 return {doc,adapter,project,calls,backdrop,body,open:()=>doc.getElementById('btn-edit-profile').click(),inputs:()=>all(body).filter(n=>n.tagName==='INPUT'),form:()=>all(body).find(n=>n.tagName==='FORM'),button:text=>all(body).find(n=>n.tagName==='BUTTON'&&n.textContent===text),setUpdate:fn=>{update=fn;},key:(key,extras={})=>doc.activeElement.emit('keydown',{key,...extras}),async type(value){const input=this.inputs()[0];input.value=value;await input.emit('input');return input;}};
}

test('product editing retains Chinese composition and input through accidental dismissal',async t=>{
 const x=fixture(t);await x.open();assert.equal(x.doc.activeElement,x.inputs()[0]);
 const input=await x.type('待保存的中文资料');assert.equal(hasModalDraft(),true);
 for(const properties of [{isComposing:true},{keyCode:229}]){await x.key('Escape',properties);assert.equal(x.backdrop.hidden,false);assert.equal(input.value,'待保存的中文资料');}
 await x.backdrop.click();assert.equal(x.backdrop.hidden,false);
 input.focus();await x.key('Escape');assert.equal(x.backdrop.hidden,false);
 assert.equal(x.inputs()[0],input);assert.equal(input.value,'待保存的中文资料');assert.equal(x.calls.length,0);
});

test('Enter and implicit submit do not save; explicit Save preserves the original version',async t=>{
 const x=fixture(t);await x.open();await x.type('Explicit save');await x.key('Enter');
 const event=await x.form().emit('submit');assert.equal(event.defaultPrevented,true);assert.equal(x.calls.length,0);assert.equal(x.backdrop.hidden,false);
 const save=x.button('保存');assert.equal(save.type,'button');await save.click();
 assert.deepEqual(x.calls,[{name:'Explicit save',siteUrl:'https://example.test/',signature:'Example Team',domain:'Domain',audience:'Audience',expectedVersion:3}]);
 assert.equal(x.backdrop.hidden,true);assert.equal(x.body.children.length,0);assert.equal(hasModalDraft(),false);
});

test('pending save prevents dismissal and a failed save retains inputs for retry',async t=>{
 const x=fixture(t);await x.open();await x.type('Keep this draft');
 const pending=Promise.withResolvers();x.setUpdate(()=>pending.promise);
 const save=x.button('保存'),cancel=x.button('取消'),submitting=save.click();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(save.disabled,true);assert.equal(cancel.disabled,true);
 await x.doc.getElementById('modal-close').click();await x.backdrop.click();await x.key('Escape');assert.equal(x.backdrop.hidden,false);assert.equal(x.inputs()[0].value,'Keep this draft');
 pending.reject(Error('offline'));await submitting;
 assert.equal(x.backdrop.hidden,false);assert.equal(x.inputs()[0].value,'Keep this draft');assert.match(x.body.textContent,/保存未完成/);assert.equal(save.disabled,false);assert.equal(cancel.disabled,false);
 x.setUpdate(async()=>{});await save.click();assert.equal(x.backdrop.hidden,true);assert.equal(x.calls.length,2);
});

test('unchanged Cancel closes while modified Cancel and close require explicit discard',async t=>{
 const x=fixture(t);await x.open();await x.button('取消').click();assert.equal(x.backdrop.hidden,true);
 for(const closeWithX of [false,true]){
  await x.open();await x.type('Pending changes');
  if(closeWithX)await x.doc.getElementById('modal-close').click();else await x.button('取消').click();
  assert.equal(x.backdrop.hidden,false);assert.equal(x.inputs()[0].value,'Pending changes');
  const discard=x.button('放弃修改');assert.ok(discard);await discard.click();assert.equal(x.backdrop.hidden,true);
 }
 assert.equal(x.calls.length,0);
});

test('teardown clears protected product text and ordinary dialogs keep their dismissal behavior',async t=>{
 const x=fixture(t);await x.open();await x.type('Old product only');x.adapter.state.projectEpoch++;
 resetTransientUi();assert.equal(x.backdrop.hidden,true);assert.equal(x.body.children.length,0);assert.equal(hasModalDraft(),false);
 openModal('Ordinary',body=>body.append(x.doc.createElement('p')));await x.backdrop.click();assert.equal(x.backdrop.hidden,true);
 openModal('Ordinary',body=>body.append(x.doc.createElement('p')));await x.key('Escape');assert.equal(x.backdrop.hidden,true);
});


test('unexpected close restores edits only for the same product, project epoch and source version',async t=>{
 const x=fixture(t);await x.open();await x.type('Recover this text');closeModal();assert.equal(hasProfileDraft(x.adapter),true);
 await x.open();assert.equal(x.inputs()[0].value,'Recover this text');assert.match(x.body.textContent,/已恢复未保存的修改/);
 await x.button('取消').click();await x.button('放弃修改').click();assert.equal(hasProfileDraft(x.adapter),false);
 await x.open();assert.equal(x.inputs()[0].value,'Original');await x.type('Saved text');await x.button('保存').click();assert.equal(hasProfileDraft(x.adapter),false);
 await x.open();assert.equal(x.inputs()[0].value,'Original');closeModal();
 for(const change of [()=>x.project.metadata.version++,()=>x.adapter.state.projectEpoch++,()=>{x.project.productId='second-product';},()=>{x.adapter.state.currentProjectId='other-workspace';}]){
  await x.open();await x.type('Do not apply across ownership');closeModal();change();assert.equal(hasProfileDraft(x.adapter),false);
  await x.open();assert.equal(x.inputs()[0].value,'Original');closeModal();
 }
});
