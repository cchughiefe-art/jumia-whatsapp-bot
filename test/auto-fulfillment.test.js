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
  let now=Date.now();const replies=[],calls=[],documents=[],adminMessages=[];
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
  const tools=new SellerTools({store,owner,config:{country:'NG',businessClient:'jumia-ng',ownerPhone:'2348098765432'},ownerApi:{async *pages(){yield [];}},getApi:()=>api,
    reply:async(chat,text,buttons)=>replies.push({chat,text,buttons}),telegram:async()=>({username:'TestJumiaBot'}),
    wa:{online:true,send:async(text,to)=>{if(state.failAdminSend)throw Error('offline');adminMessages.push({text,to});},sendDocument:async(bytes,name,caption,to)=>{if(state.failSend)throw Error('offline');documents.push({bytes,name,caption,to});}},begin:()=>{},dashboard:()=>{}});
  tools.autoFulfillment=new AutoFulfillment(tools,()=>now);
  function connect(){store.set('sellerShop:'+shopId,shop);store.set('sellerMembership:'+user,['sellerShop:'+shopId]);store.set('credential:'+user,{oauth:{}});store.set('sellerAlert:'+shopId,{jid});store.set('sellerAlert:account:'+user,{jid});store.set('dropoff:'+shopId,{id:hubId,name:'Alaba'});}
  function enable(){connect();store.set('autoFulfillment:'+shopId,{owner:user,credentialKey:shop.credentialKey,jid,hub:{id:hubId,name:'Alaba'},enabled:true,enabledAt:now,revision:'revision-1'});}
  function queued(withPhotos=true){tools.autoFulfillment.observe(shop,order,items);tools.autoFulfillment.alertSent(shopId,order.id,jid,withPhotos?[{photo}]:[]);}
  const autoPhoto={shopId,orderId:order.id,jid,owner:user,photo};
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,tools,auto:tools.autoFulfillment,shop,order,state,replies,calls,documents,adminMessages,api,connect,enable,queued,autoPhoto,advance:ms=>{now+=ms;},items:()=>items,setItems:value=>{items=value;},job:()=>store.get('autoJob:'+shopId+':'+order.id)};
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

test('processing errors go to the platform owner WhatsApp and Telegram, never the vendor',async t=>{
  const f=fixture(t);f.enable();f.state.hubAvailable=false;f.queued(false);await f.auto.tick();
  assert.equal(f.job().phase,'review');assert.equal(f.adminMessages.length,1);assert.equal(f.adminMessages[0].to,'2348098765432@s.whatsapp.net');assert.notEqual(f.adminMessages[0].to,jid);
  assert.match(f.adminMessages[0].text,/Pilot shop[\s\S]*Vendor Telegram ID: 200[\s\S]*Order: 12345[\s\S]*saved hub/);
  const notice=f.store.get('supportNotice:auto:'+shopId+':'+f.order.id);assert.equal(notice.user,owner);assert.equal(notice.sourceOwner,user);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM notifications WHERE id LIKE 'autoReview:%'").get().n,0);
  await f.auto.tick();assert.equal(f.adminMessages.length,1);
});

test('administrator WhatsApp failures survive restart and use the verified owner number',async t=>{
  const f=fixture(t);f.enable();f.state.failAdminSend=true;f.state.hubAvailable=false;f.queued(false);
  f.store.set('sellerAlert:account:'+owner,{jid:'2348077777777@s.whatsapp.net'});await f.auto.tick();assert.equal(f.adminMessages.length,0);
  const queued=f.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'autoAdminNotice:%'").get().k;assert.equal(f.store.get(queued).state,'pending');
  f.advance(61000);f.state.failAdminSend=false;await new AutoFulfillment(f.tools,f.auto.now).tick();assert.equal(f.adminMessages.length,1);assert.equal(f.adminMessages[0].to,'2348077777777@s.whatsapp.net');assert.equal(f.store.get(queued).state,'sent');
});

test('sustained processing retries notify the owner without sending the error to the vendor',async t=>{
  const f=fixture(t);f.enable();f.state.label='bad';f.queued(false);
  for(let n=0;n<5;n++){await f.auto.tick();f.advance(301000);}
  assert.equal(f.adminMessages.length,1);assert.match(f.adminMessages[0].text,/waiting for recovery[\s\S]*Step: labels/);
  assert.equal(f.store.get('supportNotice:auto-retry:'+shopId+':'+f.order.id).user,owner);assert.equal(f.documents.length,0);assert.equal(count(f,'/orders/pack'),1);
});

test('unsent legacy vendor error notices are rerouted before normal notification delivery',async t=>{
  const f=fixture(t);f.enable();f.queued(false);const id='autoReview:'+shopId+':'+f.order.id;
  f.store.queueNotification(id,shopId,{owner:user,jid,text:'Old processing failure',orderNumber:'12345'});
  f.store.set('supportNotice:auto-retry:'+shopId+':'+f.order.id,{user,text:'Old retry failure'});
  const restarted=new AutoFulfillment(f.tools,f.auto.now);assert.equal(f.store.db.prepare('SELECT state FROM notifications WHERE id=?').get(id).state,'cancelled');
  assert.equal(f.store.get('supportNotice:auto-retry:'+shopId+':'+f.order.id).user,owner);
  await restarted.deliverAdminAlerts();assert.equal(f.adminMessages.length,2);assert.ok(f.adminMessages.every(m=>m.to==='2348098765432@s.whatsapp.net'));
});

test('deleting a vendor removes pending administrator escalations about that vendor',t=>{
  const f=fixture(t);f.enable();f.queued(false);f.auto.review(f.job(),'Test issue');
  assert.ok(f.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'autoAdminNotice:%'").get());eraseSeller(f.store,user);
  assert.equal(f.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'autoAdminNotice:%'").get(),undefined);
  assert.equal(f.store.get('supportNotice:auto:'+shopId+':'+f.order.id),undefined);
});

test('a waiting order cannot starve later orders for the same vendor',async t=>{
  const f=fixture(t);f.enable();f.auto.observe(f.shop,f.order,f.items());
  const second={...f.order,id:oid(2),number:'SECOND'};f.auto.observe(f.shop,second,f.items());f.auto.alertSent(shopId,second.id,jid,[]);
  await f.auto.tick();assert.equal(f.documents.length,1);assert.match(f.documents[0].caption,/SECOND/);
  await f.auto.tick();assert.equal(f.documents.length,1);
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

function workerJobs(f,count=12) {
  f.enable();f.queued(false);const first=f.job();
  for(let n=1;n<count;n++)f.auto.save({...first,shopId:oid(100+n%4),orderId:oid(500+n),number:'WORK-'+n,
    owner:n===count-1?other:user,phase:'waiting'});
  return f.auto.jobs();
}

test('concurrent workers bound active workflows, serialize each shop, share tick locks and give other sellers a turn', {timeout:5000},async t=>{
  const f=fixture(t),jobs=workerJobs(f),started=[],activeShops=new Set();let active=0,peak=0,release,entered;
  const gate=new Promise(resolve=>{release=resolve;}),ready=new Promise(resolve=>{entered=resolve;});
  f.auto.step=async job=>{
    assert.ok(!activeShops.has(job.shopId),'shop must not have concurrent workflows');
    activeShops.add(job.shopId);started.push(job);peak=Math.max(peak,++active);
    if(started.length===4)entered();
    try{await gate;job.phase='done';}finally{active--;activeShops.delete(job.shopId);}
  };
  const running=f.auto.tick();await ready;
  assert.equal(peak,4);assert.equal(started.length,4);assert.ok(started.some(job=>job.owner===other),'large seller must not monopolize every slot');
  await f.auto.tick();await new AutoFulfillment(f.tools,f.auto.now).tick();assert.equal(started.length,4);
  release();await running;
  assert.equal(started.length,jobs.length);assert.equal(new Set(started.map(j=>j.shopId+':'+j.orderId)).size,jobs.length);
  assert.equal(peak,4);assert.ok(f.auto.jobs().every(job=>job.phase==='done'));
});

test('worker failures back off once per pass without blocking later orders or replaying them',async t=>{
  const f=fixture(t),jobs=workerJobs(f,8),attempts=new Map();
  f.auto.step=async job=>{
    const count=(attempts.get(job.orderId)||0)+1;attempts.set(job.orderId,count);
    if(job.orderId===jobs[0].orderId&&count===1)throw Error('temporary network failure');
    job.phase='done';
  };
  await f.auto.tick();assert.equal(attempts.size,8);assert.equal(f.auto.jobs().filter(j=>j.phase==='done').length,7);
  const failed=f.store.get(f.auto.key(jobs[0].shopId,jobs[0].orderId));
  assert.equal(failed.failures,1);assert.ok(failed.retryAt>f.auto.now());
  await f.auto.tick();assert.equal(attempts.get(jobs[0].orderId),1);
  f.advance(61000);await f.auto.tick();assert.equal(attempts.get(jobs[0].orderId),2);assert.ok(f.auto.jobs().every(j=>j.phase==='done'));
});

test('queued jobs are reloaded and deleted jobs cannot be resurrected by an active worker',async t=>{
  const f=fixture(t),jobs=workerJobs(f,4),started=[];
  f.auto=new AutoFulfillment({...f.tools,config:{...f.tools.config,autoFulfillmentWorkers:1}},f.auto.now);
  f.auto.step=async job=>{
    started.push(job.orderId);
    f.store.remove(f.auto.key(jobs[1].shopId,jobs[1].orderId));
    f.store.remove(f.auto.key(job.shopId,job.orderId));
    throw Error('access was deleted while awaiting a response');
  };
  await f.auto.tick();assert.ok(!started.includes(jobs[1].orderId));assert.equal(f.auto.jobs().length,0);
});

test('shutdown stops dispatch and leaves the remaining jobs durable for restart',async t=>{
  const f=fixture(t),jobs=workerJobs(f,6),started=[];
  f.tools.config.autoFulfillmentWorkers=1;f.auto=new AutoFulfillment(f.tools,f.auto.now);
  f.auto.step=async job=>{started.push(job.orderId);job.phase='done';f.tools.config.closing=true;};
  await f.auto.tick();assert.equal(started.length,1);assert.equal(f.auto.jobs().filter(j=>j.phase==='waiting').length,5);
  f.tools.config.closing=false;const restarted=new AutoFulfillment(f.tools,f.auto.now);
  restarted.step=async job=>{started.push(job.orderId);job.phase='done';};await restarted.tick();
  assert.equal(started.length,jobs.length);assert.ok(restarted.jobs().every(j=>j.phase==='done'));
});

test('a queued order paused while an earlier order finishes is stopped before any fulfilment request',async t=>{
  const f=fixture(t);f.enable();f.queued(false);
  const second={...f.order,id:oid(2),number:'SECOND'};f.auto.observe(f.shop,second,f.items());f.auto.alertSent(shopId,second.id,jid,[]);
  const send=f.tools.wa.sendDocument;
  f.tools.wa.sendDocument=async(...args)=>{await send(...args);f.store.set('autoFulfillment:'+shopId,{...f.store.get('autoFulfillment:'+shopId),enabled:false});};
  await f.auto.tick();assert.equal(f.documents.length,1);assert.equal(count(f,'/orders/pack'),1);
  assert.equal(f.store.get(f.auto.key(shopId,second.id)).phase,'cancelled');
});

test('admin WhatsApp errors can deliver during a busy worker pass without overlapping duplicate sends',{timeout:5000},async t=>{
  const f=fixture(t);f.enable();f.queued(false);f.auto.review(f.job(),'Hub unavailable');
  const second={...f.order,id:oid(2)};f.auto.observe(f.shop,second,f.items());
  let releaseWorker,workerEntered,releaseAdmin,adminEntered;
  const workerGate=new Promise(resolve=>{releaseWorker=resolve;}),workerReady=new Promise(resolve=>{workerEntered=resolve;});
  const adminGate=new Promise(resolve=>{releaseAdmin=resolve;}),adminReady=new Promise(resolve=>{adminEntered=resolve;});
  f.auto.step=async job=>{workerEntered();await workerGate;job.phase='done';};
  f.tools.wa.send=async(text,to)=>{f.adminMessages.push({text,to});adminEntered();await adminGate;};
  const tick=f.auto.tick();await workerReady;
  const delivery=f.auto.deliverAdminAlerts();await adminReady;
  await new AutoFulfillment(f.tools,f.auto.now).deliverAdminAlerts();assert.equal(f.adminMessages.length,1);
  releaseAdmin();await delivery;assert.equal(f.auto.running,true);assert.equal(f.adminMessages[0].to,'2348098765432@s.whatsapp.net');
  releaseWorker();await tick;assert.equal(f.adminMessages.length,1);
});

test('deletion during an API read or accepted document cannot recreate workflows or cached PDFs',async t=>{
  for(const stage of ['read','label']){
    const f=fixture(t);f.enable();f.queued(false);
    if(stage==='read'){
      const items=f.api.items;
      f.api.items=async()=>{const result=await items();eraseSeller(f.store,user);return result;};
    }else{
      const send=f.tools.wa.sendDocument;
      f.tools.wa.sendDocument=async(...args)=>{await send(...args);eraseSeller(f.store,user);};
    }
    await f.auto.tick();assert.equal(f.job(),undefined);assert.equal(f.store.get('sellerShop:'+shopId),undefined);
    assert.equal(f.store.get('autoLabels:'+shopId+':'+f.order.id),undefined);
    assert.equal(f.documents.length,stage==='read'?0:1);assert.equal(count(f,'/orders/pack'),stage==='read'?0:1);
  }
});
