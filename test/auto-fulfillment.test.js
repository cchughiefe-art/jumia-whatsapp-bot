import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Store} from '../src/store.js';
import {SellerTools} from '../src/seller-tools.js';
import {AutoFulfillment} from '../src/auto-fulfillment.js';
import {eraseSeller} from '../src/privacy.js';
import {WhatsApp} from '../src/whatsapp.js';

const owner='100',user='200',other='300';
const shopId='11111111-1111-1111-1111-111111111111',hubId='22222222-2222-2222-2222-222222222222';
const oid=n=>String(n).padStart(8,'0')+'-3333-3333-3333-333333333333';
const jid='2348012345678@s.whatsapp.net',photo='https://ng.jumia.is/item.jpg';
const pdf=Buffer.from('%PDF-1.4\nfixture').toString('base64');
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'auto-fulfilment-')),store=new Store(dir,randomBytes(32).toString('base64'));
  let now=Date.now();const replies=[],calls=[],documents=[];
  const shop={id:shopId,name:'Pilot shop',owner:user,credentialKey:'credential:'+user};
  const order={id:oid(1),number:'12345',shopIds:[shopId],createdAt:new Date(now+100).toISOString()};
  let items=[{id:oid(10),shopId,status:'PENDING',shipmentType:'Dropshipping',product:{name:'Phone glass'}}];
  const state={hubAvailable:true,manualTracking:false,pack:'success',ready:'success',label:'success',failSend:false,pausePack:false};
  const api={
    async *orders(){yield [order];},items:async()=>({items:structuredClone(items)}),
    request:async(path,options)=>{
      calls.push({path,...structuredClone(options)});
      if(path==='/orders/shipment-providers')return {orderItems:options.query.orderItemId.map(id=>({id,shipmentProviders:state.hubAvailable?[{id:hubId,name:'Alaba',requireTrackingCode:state.manualTracking}]:[]}))};
      if(path==='/orders/pack'){
        if(state.pack!=='no-effect')items.forEach((i,n)=>{i.trackingNumber='TRACK-'+n;i.shipmentProviderId=hubId;});
        if(state.pausePack)store.set('autoFulfillment:'+shopId,{...store.get('autoFulfillment:'+shopId),enabled:false});
        if(state.pack!=='success')throw new TypeError('response lost');return {success:{}};
      }
      if(path==='/orders/ready-to-ship'){
        if(state.ready!=='no-effect')items.forEach(i=>{i.status='READY_TO_SHIP';});
        if(state.ready!=='success')throw new TypeError('response lost');return {success:{}};
      }
      if(path==='/orders/print-labels')return {success:{labels:items.map(i=>({trackingNumber:i.trackingNumber,orderItemIds:[i.id],label:state.label==='bad'?'foreign':pdf}))}};
      throw Error('Unexpected endpoint');
    }
  };
  const tools=new SellerTools({store,owner,config:{country:'NG',businessClient:'jumia-ng'},ownerApi:{async *pages(){yield [];}},getApi:()=>api,
    reply:async(chat,text,buttons)=>replies.push({chat,text,buttons}),telegram:async()=>({username:'TestJumiaBot'}),
    wa:{online:true,sendDocument:async(bytes,name,caption,to)=>{if(state.failSend)throw Error('offline');documents.push({bytes,name,caption,to});}},begin:()=>{},dashboard:()=>{}});
  tools.autoFulfillment=new AutoFulfillment(tools,()=>now);
  function connect(){store.set('sellerShop:'+shopId,shop);store.set('sellerMembership:'+user,['sellerShop:'+shopId]);store.set('credential:'+user,{oauth:{}});store.set('sellerAlert:'+shopId,{jid});store.set('sellerAlert:account:'+user,{jid});store.set('dropoff:'+shopId,{id:hubId,name:'Alaba'});}
  function enable(){connect();store.set('autoFulfillment:'+shopId,{owner:user,credentialKey:shop.credentialKey,jid,hub:{id:hubId,name:'Alaba'},enabled:true,enabledAt:now,revision:'revision-1'});}
  function queued(withPhotos=true){tools.autoFulfillment.observe(shop,order,items);tools.autoFulfillment.alertSent(shopId,order.id,jid,withPhotos?[{photo}]:[]);}
  const autoPhoto={shopId,orderId:order.id,jid,owner:user,photo};
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,tools,auto:tools.autoFulfillment,shop,order,state,replies,calls,documents,api,connect,enable,queued,autoPhoto,advance:ms=>{now+=ms;},items:()=>items,setItems:value=>{items=value;},job:()=>store.get('autoJob:'+shopId+':'+order.id)};
}
function action(f,text){return f.replies.at(-1).buttons.flat().find(b=>b.text.includes(text)).callback_data;}
const count=(f,path)=>f.calls.filter(c=>c.path===path).length;

test('private pilot invitation is owner-only, single use, and grants unlimited free alerts without touching another vendor',async t=>{
  const f=fixture(t);
  await assert.rejects(f.auto.invite(user,user),/Only/);
  await f.tools.handle(owner,owner,'','tools:autoInvite');
  const code=f.replies.at(-1).text.match(/freepilot_([a-f0-9]{32})/)[1];
  assert.ok(!f.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'freePilotInvite:%'").get().k.includes(code));
  assert.equal(await f.tools.handle(user,user,'/start freepilot_'+code),true);
  assert.equal(f.tools.billing.account(user).mode,'free');assert.equal(f.tools.billing.account(user).freePilot,true);
  assert.equal(f.store.get('subscription:'+user).expires,null);
  await f.auto.redeem(user,user,code);
  await assert.rejects(f.auto.redeem(other,other,code),/already/);
  assert.equal(f.tools.billing.account(other).mode,'credits');
  f.connect();
  for(let n=0;n<30;n++){
    f.store.trackAlert('pilot:'+n,shopId,user,'WhatsApp','order'+n,Date.now(),{orderId:oid(n+100),createdAt:new Date(Date.now()+1000).toISOString()});
    assert.equal(f.tools.billing.begin('pilot:'+n).allowed,true);
  }
  assert.equal(f.tools.billing.balance(user).used,0);assert.equal(f.tools.billing.balance(user).available,0);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM billing_invoices').get().n,0);
});

test('expired or fabricated pilot invitations grant nothing',async t=>{
  const f=fixture(t);await f.auto.invite(owner,owner);const code=f.replies.at(-1).text.match(/freepilot_([a-f0-9]{32})/)[1];
  f.advance(8*86400000);await assert.rejects(f.auto.redeem(user,user,code),/expired/);
  await assert.rejects(f.auto.redeem(user,user,'0'.repeat(32)),/expired/);assert.equal(f.tools.billing.account(user).mode,'credits');
});

test('setup verifies hub options, requires a verified number, scopes buttons and enables only after confirmation',async t=>{
  const f=fixture(t);f.connect();
  await f.auto.setup(user,user);assert.match(f.replies.at(-1).text,/OFF/);
  await f.tools.handle(user,user,'',action(f,'Choose / change'));
  const save=action(f,'Alaba');await f.tools.handle(other,other,'',save);assert.match(f.replies.at(-1).text,/expired|owner/);
  await f.tools.handle(user,user,'',save);assert.equal(f.store.get('dropoff:'+shopId).id,hubId);
  await f.tools.handle(user,user,'',action(f,'Review enabling'));const enable=action(f,'Enable for future');
  assert.equal(f.store.get('autoFulfillment:'+shopId),undefined);await f.tools.handle(user,user,'',enable);
  assert.equal(f.store.get('autoFulfillment:'+shopId).enabled,true);assert.equal(count(f,'/orders/pack'),0);
  await f.tools.handle(user,user,'',action(f,'Pause'));assert.equal(f.store.get('autoFulfillment:'+shopId).enabled,false);
  f.store.remove('sellerAlert:account:'+user);f.store.remove('sellerAlert:'+shopId);
  await f.auto.setup(user,user);await f.tools.handle(user,user,'',action(f,'Review enabling'));assert.match(f.replies.at(-1).text,/verify/);
});

test('old orders and disabled workflows are excluded; observations never reset an existing workflow',async t=>{
  const f=fixture(t);f.enable();const old={...f.order,id:oid(2),createdAt:new Date(Date.now()-100000).toISOString()};
  f.auto.observe(f.shop,old,f.items());assert.equal(f.auto.jobs().length,0);
  f.queued();f.auto.photoSent(f.autoPhoto);await f.auto.tick();assert.equal(f.job().phase,'done');
  f.auto.observe(f.shop,f.order,f.items());await f.auto.tick();assert.equal(count(f,'/orders/pack'),1);assert.equal(f.documents.length,1);
});

test('details and every available image must be accepted before exact-hub packing, RTS and PDF delivery',async t=>{
  const f=fixture(t);f.enable();f.auto.observe(f.shop,f.order,f.items());await f.auto.tick();assert.equal(f.calls.length,0);
  f.auto.alertSent(shopId,f.order.id,jid,[{photo}]);await f.auto.tick();assert.equal(f.calls.length,0);
  f.auto.photoSent(f.autoPhoto);await f.auto.tick();
  assert.equal(f.job().phase,'done');assert.equal(count(f,'/orders/pack'),1);assert.equal(count(f,'/orders/ready-to-ship'),1);
  assert.deepEqual(f.calls.find(c=>c.path==='/orders/pack').body,{orderItems:[{id:oid(10),shipmentProviderId:hubId}]});
  assert.equal(f.documents[0].to,jid);assert.equal(f.documents[0].bytes.toString(),Buffer.from(pdf,'base64').toString());assert.match(f.documents[0].caption,/Pilot shop[\s\S]*12345[\s\S]*Alaba/);
  assert.equal(f.job().labels,undefined);
});

test('a lost response after successful packing is reconciled without a second pack',async t=>{
  const f=fixture(t);f.enable();f.state.pack='lost';f.queued(false);await f.auto.tick();assert.equal(f.job().phase,'done');
  await new AutoFulfillment(f.tools).tick();assert.equal(count(f,'/orders/pack'),1);assert.equal(f.documents.length,1);
});

test('unconfirmed packing survives restart and stops for review without replaying writes',async t=>{
  const f=fixture(t);f.enable();f.state.pack='no-effect';f.queued(false);await f.auto.tick();assert.equal(f.job().phase,'pack-attempted');
  const restarted=new AutoFulfillment(f.tools,f.auto.now);await restarted.tick();assert.equal(count(f,'/orders/pack'),1);
  f.advance(301000);await restarted.tick();assert.equal(f.job().phase,'review');assert.equal(count(f,'/orders/ready-to-ship'),0);assert.equal(f.documents.length,0);
});

test('an uncertain Ready to Ship is checked, not repeated, and no premature labels are sent',async t=>{
  const f=fixture(t);f.enable();f.state.ready='no-effect';f.queued(false);await f.auto.tick();assert.equal(f.job().phase,'ready-attempted');
  await new AutoFulfillment(f.tools,f.auto.now).tick();assert.equal(count(f,'/orders/ready-to-ship'),1);assert.equal(f.documents.length,0);
  f.advance(301000);await f.auto.tick();assert.equal(f.job().phase,'review');
});

test('unavailable hubs and manual tracking requirements stop without falling back to another centre',async t=>{
  for(const setting of ['hubAvailable','manualTracking']){
    const f=fixture(t);f.enable();f.state[setting]=setting==='manualTracking';f.queued(false);await f.auto.tick();assert.equal(f.job().phase,'review');assert.equal(count(f,'/orders/pack'),0);assert.equal(f.documents.length,0);
  }
});

test('pausing during packing prevents the subsequent Ready to Ship request',async t=>{
  const f=fixture(t);f.enable();f.state.pausePack=true;f.queued(false);await f.auto.tick();
  assert.equal(count(f,'/orders/pack'),1);assert.equal(count(f,'/orders/ready-to-ship'),0);assert.equal(f.documents.length,0);
  f.advance(60000);await f.auto.tick();assert.equal(f.job().phase,'cancelled');
});

test('ownership, destination and credential changes prevent label delivery to a previous owner or phone',async t=>{
  for(const change of ['owner','phone','credential']){
    const f=fixture(t);f.enable();f.queued(false);
    if(change==='owner')f.store.set('sellerShop:'+shopId,{...f.shop,owner:other});
    if(change==='phone')f.store.set('sellerAlert:account:'+user,{jid:'2348099999999@s.whatsapp.net'});
    if(change==='credential')f.store.set('sellerShop:'+shopId,{...f.shop,credentialKey:'replacement'});
    await f.auto.tick();assert.equal(f.job().phase,'cancelled');assert.equal(f.calls.length,0);assert.equal(f.documents.length,0);
  }
});

test('cancelled orders and foreign-shop items never enter a write',async t=>{
  for(const change of ['status','shopId']){
    const f=fixture(t);f.enable();f.queued(false);f.items()[0][change]=change==='status'?'CANCELED':oid(999);
    await f.auto.tick();assert.equal(count(f,'/orders/pack'),0);assert.equal(f.documents.length,0);
  }
});

test('WhatsApp document failure retains PDF and retries delivery after restart without repeating fulfilment',async t=>{
  const f=fixture(t);f.enable();f.state.failSend=true;f.queued(false);await f.auto.tick();assert.equal(f.job().phase,'labels');assert.ok(f.store.get(f.auto.labelsKey(f.job()))[0].pdf);assert.equal(f.job().labels[0].pdf,undefined);
  f.state.failSend=false;f.advance(61000);await new AutoFulfillment(f.tools,f.auto.now).tick();
  assert.equal(f.job().phase,'done');assert.equal(count(f,'/orders/pack'),1);assert.equal(count(f,'/orders/ready-to-ship'),1);assert.equal(count(f,'/orders/print-labels'),1);assert.equal(f.documents.length,1);
});

test('multi-package orders send each matched label, and invalid PDFs are not forwarded',async t=>{
  const f=fixture(t);f.enable();f.setItems([...f.items(),{...f.items()[0],id:oid(11)}]);f.queued(false);await f.auto.tick();assert.equal(f.documents.length,2);assert.equal(f.job().phase,'done');
  const g=fixture(t);g.enable();g.state.label='bad';g.queued(false);await g.auto.tick();assert.equal(g.job().phase,'labels');assert.equal(g.documents.length,0);
});

test('exhausted product-image delivery stops automatic fulfilment rather than silently skipping it',async t=>{
  const f=fixture(t);f.enable();f.queued();f.auto.photoSent(f.autoPhoto,true);await f.auto.tick();assert.equal(f.job().phase,'review');assert.equal(f.calls.length,0);
});

test('a waiting order cannot starve later orders for the same vendor',async t=>{
  const f=fixture(t);f.enable();f.auto.observe(f.shop,f.order,f.items());
  const second={...f.order,id:oid(2),number:'SECOND'};f.auto.observe(f.shop,second,f.items());f.auto.alertSent(shopId,second.id,jid,[]);
  await f.auto.tick();assert.equal(f.documents.length,0);await f.auto.tick();assert.equal(f.documents.length,1);assert.match(f.documents[0].caption,/SECOND/);
});

test('label attachments naming a different order item cannot be forwarded',async t=>{
  const f=fixture(t);f.enable();const original=f.api.request;
  f.api.request=async(path,options)=>path==='/orders/print-labels'?{success:{labels:[{trackingNumber:'TRACK-0',orderItemIds:[oid(999)],label:pdf}]}}:original(path,options);
  f.queued(false);await f.auto.tick();assert.equal(f.job().phase,'labels');assert.equal(f.documents.length,0);assert.equal(count(f,'/orders/pack'),1);
});

test('deletion also removes the separate encrypted PDF cache',t=>{
  const f=fixture(t);f.enable();f.queued(false);const key=f.auto.labelsKey(f.job());f.store.set(key,[{tracking:'TRACK',pdf}]);
  assert.ok(!f.store.db.prepare('SELECT v FROM kv WHERE k=?').get(key).v.includes(pdf));
  eraseSeller(f.store,user);assert.equal(f.store.get(key),undefined);
});

test('account deletion removes saved automation settings and shipping PDFs',t=>{
  const f=fixture(t);f.enable();f.queued(false);f.auto.save({...f.job(),phase:'labels',labels:[{pdf}]});eraseSeller(f.store,user);
  assert.equal(f.store.get('autoFulfillment:'+shopId),undefined);assert.equal(f.job(),undefined);
});

test('WhatsApp sends PDFs only to an explicit verified-format destination',async()=>{
  const sent=[],wa=new WhatsApp({ownerPhone:'2348012345678'},{},()=>{});wa.online=true;wa.sock={sendMessage:async(...args)=>sent.push(args)};
  await wa.sendDocument(Buffer.from(pdf,'base64'),'label.pdf','Order 123',jid);assert.equal(sent[0][0],jid);assert.equal(sent[0][1].mimetype,'application/pdf');
  await assert.rejects(wa.sendDocument(Buffer.from(pdf,'base64'),'label.pdf','Order 123','group@g.us'),/verified/);
  await assert.rejects(wa.sendDocument(Buffer.from('wrong'),'label.pdf','Order 123',jid),/Invalid/);
});
