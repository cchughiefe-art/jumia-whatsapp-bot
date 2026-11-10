import { BulkFulfillment } from '../src/bulk-fulfillment.js';
import { CancellationAlerts } from '../src/cancellations.js';
import { TelegramPanels, editFailure } from '../src/telegram-panels.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Navigation } from '../src/navigation.js';
import { orderMightBelong, verifiedOrder, orderQueuePages } from '../src/orders.js';
import { uploadSnapshot } from '../src/backup-transport.js';
import { TenantExecutor, Supervisor } from '../src/runtime.js';
import { shipmentStatuses, observeShipment, shipmentDetails } from '../src/shipments.js';
import { Operations, failureCode, authorizeOperations, verifiedBackup } from '../src/operations.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID, randomInt, randomBytes, createHash } from 'node:crypto';
import { Store } from '../src/store.js';
import { Jumia, apiDate } from '../src/jumia.js';
import { Commands } from '../src/commands.js';
import { Monitor } from '../src/monitor.js';
import { createOnboarding } from '../src/onboarding.js';
import { VendorProgress } from '../src/vendor-progress.js';
import { SellerTools } from '../src/seller-tools.js';

const shopA = '11111111-1111-1111-1111-111111111111';
const shopB = '22222222-2222-2222-2222-222222222222';
const shopC = '33333333-3333-3333-3333-333333333333';
const itemId = '44444444-4444-4444-4444-444444444444';
const orderId = '55555555-5555-5555-5555-555555555555';
const feedId = '66666666-6666-6666-6666-666666666666';
const providerId = '77777777-7777-7777-7777-777777777777';
const user = '200';
const other = '300';
const owner = '100';

const menuCallback=(action,messageId=70,update=1,who=user)=>({update_id:update,callback_query:{id:'callback-'+update,from:{id:who},data:action,message:{message_id:messageId,text:'Existing bot menu',chat:{id:who,type:'private'}}}});

test('new-order discovery delivers WhatsApp details and image before automatic exact-hub fulfilment and PDF',async t=>{
  const h=harness(t);h.connect(shopA,'Pilot shop');const {store,sellerTools,wa}=h.app;
  const jid='2348111111111@s.whatsapp.net';let status='PENDING',tracking;
  const enabledAt=Date.now()-1000,createdAt=new Date().toISOString(),pdf=Buffer.from('%PDF-1.4\nShipping fixture').toString('base64');
  sellerTools.billing.grantFreePilot(owner,user);
  store.set('sellerAlert:account:'+user,{jid});store.set('sellerAlert:'+shopA,{jid});
  store.set('dropoff:'+shopA,{id:providerId,name:'Alaba'});
  store.set('autoFulfillment:'+shopA,{owner:user,credentialKey:'sellerCredential:'+user,jid,hub:{id:providerId,name:'Alaba'},enabled:true,enabledAt,revision:'test-revision'});
  const document=[];wa.sendDocument=async(...args)=>document.push(args);
  h.setHandler((url,options)=>{
    if(url.pathname==='/shops')return Response.json({shops:[]});
    if(url.pathname==='/orders')return Response.json({orders:[{id:orderId,number:'AUTO-1',shopIds:[shopA],status,createdAt}]});
    if(url.pathname==='/orders/items')return Response.json({orderId,items:[{...item(),product:{...item().product,imageUrl:'https://ng.jumia.is/fixture.jpg'},status,trackingNumber:tracking,shipmentProviderId:tracking?providerId:undefined}]});
    if(url.pathname==='/orders/shipment-providers')return Response.json({orderItems:[{id:itemId,shipmentProviders:[{id:providerId,name:'Alaba'}]}]});
    if(url.pathname==='/orders/pack'){assert.equal(JSON.parse(options.body).orderItems[0].shipmentProviderId,providerId);tracking='AUTO-TRACK';return Response.json({success:{}});}
    if(url.pathname==='/orders/ready-to-ship'){status='READY_TO_SHIP';return Response.json({success:{}});}
    if(url.pathname==='/orders/print-labels')return Response.json({success:{labels:[{trackingNumber:tracking,orderItemIds:[itemId],label:pdf}]}});
    throw Error('Unexpected path '+url.pathname);
  });
  await h.app.scanSellerAlerts();assert.ok(h.sent.some(m=>m.text?.includes('AUTO-1')));
  await sellerTools.autoFulfillment.tick();assert.equal(h.calls.filter(c=>c.url.pathname==='/orders/pack').length,0);
  await h.app.deliverOrderPhotos();assert.ok(h.sent.some(m=>m.photo));
  await sellerTools.autoFulfillment.tick();assert.equal(status,'READY_TO_SHIP');assert.equal(document.length,1);assert.equal(document[0][3],jid);
  assert.equal(store.get('autoJob:'+shopA+':'+orderId).phase,'done');assert.equal(sellerTools.billing.balance(user).used,0);
  await h.app.scanSellerAlerts();await sellerTools.autoFulfillment.tick();assert.equal(h.calls.filter(c=>c.url.pathname==='/orders/pack').length,1);assert.equal(document.length,1);
});

test('Telegram photo updates attach a private invoice receipt and only its owner or platform owner can view it',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const tools=h.app.sellerTools,b=tools.billing;
  b.saveBank(owner,'Test Bank | 0123456789 | Test Owner');b.enable(owner);b.account(user);
  h.app.store.set('billingAccount:'+user,{...b.account(user),trialEligible:false});
  const i=b.create(user,'bundle'),upload=tools.choice(user,'billingReport',i.id,'Upload receipt')[0].callback_data;
  await h.app.processTelegramUpdate(menuCallback(upload));
  await h.app.processTelegramUpdate({update_id:2,message:{message_id:99,from:{id:user},chat:{id:user,type:'private'},photo:[{file_id:'telegram-receipt-file-0123456789',file_size:4000}]}});
  assert.equal(b.invoice(i.id,user).state,'review');assert.equal(b.balance(user).available,0);
  assert.ok(h.replies.filter(r=>r.method==='editMessageText').at(-1).body.reply_markup.inline_keyboard.flat().some(b=>b.text==='View payment receipt image'));
  const review=tools.choice(owner,'billingReview',i.id,'Review')[0].callback_data;
  await h.app.processTelegramUpdate(menuCallback(review,80,3,owner));
  const proof=h.replies.filter(r=>r.method==='editMessageText').at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.text==='View payment receipt image').callback_data;
  await h.app.processTelegramUpdate(menuCallback(proof,90,4,other));assert.equal(h.replies.filter(r=>r.method==='sendPhoto').length,0);
  await h.app.processTelegramUpdate(menuCallback(proof,80,5,owner));
  assert.equal(h.replies.filter(r=>r.method==='sendPhoto').length,1);assert.equal(h.replies.find(r=>r.method==='sendPhoto').body.photo,'telegram-receipt-file-0123456789');assert.equal(b.balance(user).available,0);
});

test('Telegram menu buttons edit the tapped screen and Back keeps the same message',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  await h.app.processTelegramUpdate(menuCallback('tools:orderMenu'));
  let edits=h.replies.filter(row=>row.method==='editMessageText');assert.equal(edits.length,1);assert.equal(edits[0].body.message_id,70);assert.match(edits[0].body.text,/Orders/);
  const back=edits[0].body.reply_markup.inline_keyboard.flat().find(b=>b.text==='⬅️ Back').callback_data;
  await h.app.processTelegramUpdate(menuCallback(back,70,2));
  edits=h.replies.filter(row=>row.method==='editMessageText');assert.equal(edits.length,2);assert.equal(edits[1].body.message_id,70);
  assert.equal(h.replies.filter(row=>row.method==='sendMessage').length,0);
});

test('a deleted Telegram menu creates one replacement and later callbacks use its message id',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.realMessageIds();h.editError('Bad Request: message to edit not found');
  await h.app.processTelegramUpdate(menuCallback('tools:orderMenu'));
  assert.equal(h.replies.filter(row=>row.method==='sendMessage').length,1);
  h.editError(undefined);await h.app.processTelegramUpdate(menuCallback('tools:settings',70,2));
  assert.equal(h.replies.filter(row=>row.method==='sendMessage').length,1);
  assert.equal(h.replies.filter(row=>row.method==='editMessageText').at(-1).body.message_id,900);
});

test('unchanged Telegram edits succeed without a duplicate message or a retry',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.editError('Bad Request: message is not modified: specified new message content is exactly the same');
  await h.app.processTelegramUpdate(menuCallback('tools:orderMenu'));
  assert.equal(h.replies.filter(row=>row.method==='editMessageText').length,1);assert.equal(h.replies.filter(row=>row.method==='sendMessage').length,0);
  assert.equal(h.app.store.db.prepare('SELECT COUNT(*) n FROM telegram_replies').get().n,0);
});

test('transient edit failures retain the edit target in the durable queue and retry without sending a new message',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.editError('Temporary service error',500);
  await h.app.processTelegramUpdate(menuCallback('tools:orderMenu'));
  const pending=h.app.store.pendingReplies(Date.now()+60000);assert.equal(pending.length,1);assert.equal(pending[0].body.message_id,70);
  h.editError(undefined);h.app.store.db.prepare('UPDATE telegram_replies SET available=0').run();await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(row=>row.method==='editMessageText').length,2);assert.equal(h.replies.filter(row=>row.method==='sendMessage').length,0);
});

test('automatic search progress can update its newly created screen while independent order alerts stay separate',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.realMessageIds();
  await h.app.navigationContext.run({user,history:['home:menu']},async()=>{
    await h.app.telegramReply(user,'Searching…');await h.app.telegramReply(user,'Choose a verified category');
  });
  assert.equal(h.replies.filter(row=>row.method==='sendMessage').length,1);
  assert.equal(h.replies.find(row=>row.method==='editMessageText').body.message_id,900);
  h.app.store.queueOrderReply({chat_id:user,text:'New Jumia order · INDEPENDENT'},shopA,user,'INDEPENDENT');
  await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(row=>row.method==='sendMessage').length,2);assert.match(h.replies.at(-1).body.text,/INDEPENDENT/);
});

test('long callback screens page in place and original action buttons appear after the complete text',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  await h.app.navigationContext.run({user,messageId:70,history:['home:menu']},()=>h.app.telegramReply(user,'REPORT '.repeat(1000),[[{text:'Confirm action',callback_data:'example:confirm'}]]));
  let body=h.replies.filter(row=>row.method==='editMessageText').at(-1).body;
  assert.match(body.text,/Page 1\//);assert.ok(!body.reply_markup.inline_keyboard.flat().some(b=>b.text==='Confirm action'));
  let update=2;
  while(body.reply_markup.inline_keyboard.flat().some(b=>b.text==='Next text')){
    const next=body.reply_markup.inline_keyboard.flat().find(b=>b.text==='Next text').callback_data;
    await h.app.processTelegramUpdate(menuCallback(next,70,update++));body=h.replies.filter(row=>row.method==='editMessageText').at(-1).body;
    assert.equal(body.message_id,70);assert.ok(body.text.length<=4096);
  }
  assert.ok(body.reply_markup.inline_keyboard.flat().some(b=>b.text==='Confirm action'));
  assert.equal(h.replies.filter(row=>row.method==='sendMessage').length,0);
});

test('a newer menu supersedes a failed edit without dropping an independent order alert',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.editError('Temporary service issue',500);
  await h.app.processTelegramUpdate(menuCallback('tools:orderMenu'));
  h.app.store.queueOrderReply({chat_id:user,text:'New Jumia order · KEEP-ME'},shopA,user,'KEEP-ME');
  await h.app.processTelegramUpdate(menuCallback('tools:settings',70,2));
  const pending=h.app.store.db.prepare('SELECT body FROM telegram_replies ORDER BY id').all().map(r=>JSON.parse(h.app.store.unseal(r.body)));
  assert.equal(pending.length,1);assert.match(pending[0].text,/Settings/);
  assert.equal(h.replies.filter(r=>r.method==='sendMessage'&&r.body.text.includes('KEEP-ME')).length,1);
  h.editError(undefined);h.app.store.db.prepare('UPDATE telegram_replies SET available=0').run();await h.app.deliverTelegramReplies();
  assert.match(h.replies.at(-1).body.text,/Settings/);assert.equal(h.replies.at(-1).body.message_id,70);
  assert.ok(!('_menu' in h.replies.at(-1).body));assert.ok(!('_menuAccess' in h.replies.at(-1).body));
});

test('delayed progress and result delivery reuse one screen even before Telegram returns an id',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.realMessageIds();h.failTelegram();
  const context={user,history:['home:menu']};
  await h.app.navigationContext.run(context,async()=>{await h.app.telegramReply(user,'Searching…');await h.app.telegramReply(user,'Verified search results');});
  assert.equal(h.app.store.db.prepare('SELECT COUNT(*) n FROM telegram_replies').get().n,1);
  h.recoverTelegram();h.app.store.db.prepare('UPDATE telegram_replies SET available=0').run();await h.app.deliverTelegramReplies();
  await h.app.navigationContext.run(context,()=>h.app.telegramReply(user,'Updated search results'));
  assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,1);
  assert.equal(h.replies.at(-1).method,'editMessageText');assert.equal(h.replies.at(-1).body.message_id,900);
});

test('queued menus are discarded if shop access changes before delivery',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.editError('Unavailable',500);
  await h.app.processTelegramUpdate(menuCallback('tools:orderMenu'));
  h.app.store.set('sellerMembership:'+user,[]);h.editError(undefined);
  h.app.store.db.prepare('UPDATE telegram_replies SET available=0').run();await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(r=>r.method==='editMessageText').length,1);
  assert.equal(h.app.store.db.prepare('SELECT COUNT(*) n FROM telegram_replies').get().n,0);
});

test('text replies in a form edit its menu while unrelated background notices do not replace the active screen',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.realMessageIds();
  await h.app.processTelegramUpdate(menuCallback('tools:support'));
  await h.app.telegramReply(user,'Independent background notice');
  await h.app.processTelegramUpdate({update_id:2,message:{from:{id:user},message_id:99,chat:{id:user,type:'private'},text:'Please help with a sample listing issue'}});
  const last=h.replies.filter(r=>r.method==='editMessageText').at(-1);
  assert.equal(last.body.message_id,70);assert.match(last.body.text,/Request saved/);
});

test('previously notified orders receive one durable cancellation update on both channels without another credit',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');let status='PENDING';
  const b=h.app.sellerTools.billing;h.app.store.set('billingAccount:'+user,{mode:'credits',trialEligible:true,createdAt:Date.now()-60000});
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net'});
  h.setHandler(url=>url.pathname==='/shops'?Response.json({shops:[]}):url.pathname==='/orders'?Response.json({orders:[{id:orderId,number:'CANCEL-ME',shopIds:[shopA],createdAt:new Date().toISOString()}]}):Response.json({orderId,items:[item(shopA,{status})]}));
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.equal(b.balance(user).available,19);assert.equal(b.balance(user).used,1);
  status='CANCELED';await h.app.cancellationAlerts.scan();
  await h.app.deliverTelegramReplies();await h.app.deliverSellerNotifications();
  assert.equal(h.sent.filter(row=>row.text?.includes('was cancelled.')).length,1);
  assert.equal(h.replies.filter(row=>row.body?.text?.includes('was cancelled.')).length,1);
  assert.match(h.sent.at(-1).text,/Order CANCEL-ME was cancelled/);
  assert.equal(b.balance(user).available,19);assert.equal(b.balance(user).used,1);
  const restarted=new CancellationAlerts({...h.app.cancellationAlerts});await restarted.scan();
  await h.app.deliverTelegramReplies();await h.app.deliverSellerNotifications();
  assert.equal(h.sent.filter(row=>row.text?.includes('was cancelled.')).length,1);
});

test('cancellation backfill needs prior transport acceptance and still sends at zero credits',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.app.store.set('billingAccount:'+user,{mode:'credits',createdAt:Date.now()-60000});
  const id=h.app.store.queueOrderReply({chat_id:user,text:'Not yet accepted'},shopA,user,'ZERO',{orderId,createdAt:new Date().toISOString()});
  h.setHandler(()=>Response.json({orderId,items:[item(shopA,{status:'CANCELED'})]}));
  await h.app.cancellationAlerts.scan();assert.equal(h.calls.length,0);
  h.app.store.replyDone(id);
  await h.app.cancellationAlerts.scan();await h.app.deliverTelegramReplies();
  assert.ok(h.replies.some(row=>row.body?.text?.includes('Order ZERO was cancelled.')));
  assert.equal(h.app.sellerTools.billing.balance(user).used,0);
});

test('cancellation notifications retry independently and are not duplicated by another scan or shipment watch',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net'});
  h.app.store.trackAlert('telegram:original',shopA,user,'Telegram','RETRY',Date.now(),{orderId,createdAt:new Date().toISOString()});h.app.store.updateAlert('telegram:original','sent');
  const shop=h.app.store.get('sellerShop:'+shopA);
  h.app.store.set('shipmentWatches',[{shopId:shopA,orderId,owner:user,expires:Date.now()+60000}]);
  observeShipment(h.app.store,shop,orderId,'RETRY',[item()]);
  h.setHandler(()=>Response.json({orderId,items:[item(shopA,{status:'CANCELED'})]}));
  observeShipment(h.app.store,shop,orderId,'RETRY',[item(shopA,{status:'CANCELED'})]);
  await h.app.cancellationAlerts.scan();h.failTelegram();await h.app.deliverTelegramReplies();await h.app.deliverSellerNotifications();
  assert.equal(h.sent.filter(row=>row.text?.includes('was cancelled.')).length,1);
  assert.equal(h.sent.filter(row=>row.text?.startsWith('Shipment update')).length,0);
  assert.equal(h.app.store.alertHistory(user).filter(row=>row.channel==='Telegram'&&row.state==='pending').length,1);
  h.recoverTelegram();h.app.store.db.prepare('UPDATE telegram_replies SET available=0').run();
  await h.app.deliverTelegramReplies();await h.app.cancellationAlerts.scan();await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(row=>row.body?.text?.includes('was cancelled.')).length,1);
});

test('partial cancellation is labelled accurately and later cancellation of the remaining item produces one update',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');let second='PENDING';
  h.app.store.trackAlert('whatsapp:original',shopA,user,'WhatsApp','PARTIAL',Date.now(),{orderId});h.app.store.updateAlert('whatsapp:original','sent');
  h.setHandler(()=>Response.json({orderId,items:[item(shopA,{status:'CANCELED'}),item(shopA,{id:feedId,status:second})]}));
  await h.app.cancellationAlerts.scan();await h.app.deliverTelegramReplies();
  assert.match(textReplies(h),/was partially cancelled.*1 of 2 items cancelled/s);
  await h.app.cancellationAlerts.scan();await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(row=>row.body?.text?.includes('was partially cancelled')).length,1);
  second='CANCELLED';await h.app.cancellationAlerts.scan();await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(row=>row.body?.text?.includes('was cancelled.')).length,1);
});

test('cancellation scans reject foreign items and recheck ownership after the API read',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.app.store.trackAlert('telegram:original',shopA,user,'Telegram','PRIVATE',Date.now(),{orderId});h.app.store.updateAlert('telegram:original','sent');
  h.setHandler(()=>Response.json({orderId,items:[item(shopB,{status:'CANCELED'})]}));
  await assert.rejects(h.app.cancellationAlerts.scan(),/ownership|Unexpected shop/);assert.equal(h.app.store.pendingReplies().length,0);
  h.setHandler(()=>{h.app.store.set('sellerShop:'+shopA,{...h.app.store.get('sellerShop:'+shopA),owner:other});return Response.json({orderId,items:[item(shopA,{status:'CANCELED'})]});});
  await h.app.cancellationAlerts.scan();assert.equal(h.app.store.pendingReplies().length,0);
});

test('one failed cancellation lookup does not block another order and failed lookups remain retryable',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');let failing=true;
  for(const id of [orderId,feedId]){h.app.store.trackAlert('telegram:'+id,shopA,user,'Telegram',id,Date.now(),{orderId:id});h.app.store.updateAlert('telegram:'+id,'sent');}
  h.setHandler(url=>{const id=url.searchParams.get('orderId');return id===orderId&&failing?Response.json({}, {status:403}):Response.json({orderId:id,items:[item(shopA,{status:'CANCELED'})]});});
  await assert.rejects(h.app.cancellationAlerts.scan());await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(row=>row.body?.text?.includes('was cancelled.')).length,1);
  failing=false;await h.app.cancellationAlerts.scan();await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(row=>row.body?.text?.includes('was cancelled.')).length,2);
});

test('all order-status transitions are automatic, identical on both channels and use only the original order credit',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');let status='PENDING';
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net'});
  h.app.store.set('billingAccount:'+user,{mode:'credits',trialEligible:true,createdAt:Date.now()-60000});
  h.setHandler(url=>url.pathname==='/shops'?Response.json({shops:[]}):url.pathname==='/orders'?Response.json({orders:[{id:orderId,number:'AUTO',shopIds:[shopA],createdAt:new Date().toISOString()}]}):Response.json({orderId,items:[item(shopA,{status,trackingNumber:status==='PENDING'?null:'TRACK-AUTO'})]}));
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  const used=h.app.sellerTools.billing.balance(user).used;assert.equal(used,1);
  for(status of ['READY_TO_SHIP','SHIPPED','FAILED','DELIVERED','RETURNED','CANCELLED']){
    const sent=h.sent.length,tg=h.replies.filter(r=>r.method==='sendMessage').length;
    await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
    assert.equal(h.sent.length,sent+1,status);assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,tg+1,status);
    assert.equal(h.sent.at(-1).text,h.replies.filter(r=>r.method==='sendMessage').at(-1).body.text,status);
    assert.equal(h.app.sellerTools.billing.balance(user).used,used);
    await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();assert.equal(h.sent.length,sent+1,'same snapshot is not another event');
  }
  assert.equal(h.app.store.get('shipmentWatches'),undefined);
});

test('recent cancelled orders without a prior new-order alert catch up on both channels once',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net'});
  h.app.store.set('sellerOrderDiscovery:'+shopA,{cursor:Date.now(),startedAt:Date.now()-2*86400000,recoveryVersion:3,reconciledAt:Date.now()});
  const rows=[orderId,feedId,providerId].map((id,i)=>({id,number:'OLD-CANCEL-'+i,shopIds:[shopA],createdAt:new Date(Date.now()-40*86400000).toISOString()}));
  h.setHandler(url=>{
    if(url.pathname==='/shops')return Response.json({shops:[]});
    if(url.pathname==='/orders'){
      const after=url.searchParams.get('updatedAfter'),oldWindow=after&&Date.parse(after.replace(' ','T')+'+01:00')<Date.now()-40*86400000;
      return Response.json({orders:oldWindow&&!url.searchParams.has('status')?rows:[]});
    }
    return Response.json({orderId:url.searchParams.get('orderId'),items:[item(shopA,{status:'CANCELED'})]});
  });
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.equal(h.sent.length,3);assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,3);
  assert.ok(h.sent.every(r=>r.text.includes('was cancelled.')));
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();assert.equal(h.sent.length,3);
  assert.equal(h.app.sellerTools.billing.balance(user).used,0);
  assert.equal(h.app.store.get('sellerOrderDiscovery:'+shopA).recoveryVersion,4);
});

for(const status of ['CANCELED','SHIPPED'])test('upgrade recovers the missing Telegram '+status+' copy without repeating a legacy WhatsApp update',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const shop=h.app.store.get('sellerShop:'+shopA),jid='2348111111111@s.whatsapp.net';
  h.app.store.set('sellerAlert:'+shopA,{jid});
  const states=[{id:itemId,status,tracking:'LEGACY-TRACK'}],key='shipment:'+shopA+':'+orderId;
  h.app.store.set(key,{number:'LEGACY',sequence:2,fingerprint:createHash('sha256').update(JSON.stringify(states)).digest('hex'),history:[{at:Date.now(),states}]});
  const legacy=key+':2';h.app.store.queueNotification(legacy,shopA,{owner:user,jid,watchOrderId:orderId,text:'Shipment update · Shop A\nOrder LEGACY\n'+status});h.app.store.completeNotification(legacy);
  observeShipment(h.app.store,shop,orderId,'LEGACY',[item(shopA,{status,trackingNumber:'LEGACY-TRACK'})]);
  await h.app.deliverTelegramReplies();await h.app.deliverSellerNotifications();
  assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,1);assert.equal(h.sent.length,0);
  observeShipment(h.app.store,shop,orderId,'LEGACY',[item(shopA,{status,trackingNumber:'LEGACY-TRACK'})]);
  await h.app.deliverTelegramReplies();await h.app.deliverSellerNotifications();assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,1);assert.equal(h.sent.length,0);
});

test('an automatic status event retries one failed channel without repeating the successful one or charging credits',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const shop=h.app.store.get('sellerShop:'+shopA);
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net'});h.app.store.set('billingAccount:'+user,{mode:'credits',createdAt:Date.now()-60000});
  observeShipment(h.app.store,shop,orderId,'RETRY-STATUS',[item()]);
  observeShipment(h.app.store,shop,orderId,'RETRY-STATUS',[item(shopA,{status:'READY_TO_SHIP'})]);
  h.app.wa.send=async()=>{throw Error('offline');};
  await h.app.deliverTelegramReplies();await h.app.deliverSellerNotifications();
  assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,1);
  observeShipment(h.app.store,shop,orderId,'RETRY-STATUS',[item(shopA,{status:'READY_TO_SHIP'})]);
  h.app.wa.send=async(text,jid)=>{h.sent.push({text,jid});};h.app.store.db.prepare('UPDATE notifications SET available=0').run();
  await h.app.deliverSellerNotifications();await h.app.deliverTelegramReplies();
  assert.equal(h.sent.length,1);assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,1);assert.equal(h.sent[0].text,h.replies[0].body.text);assert.equal(h.app.sellerTools.billing.balance(user).used,0);
});

test('linking WhatsApp after a status update delivers the missing current copy and repairs the shop destination',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const shop=h.app.store.get('sellerShop:'+shopA);
  observeShipment(h.app.store,shop,orderId,'LATE-LINK',[item()]);observeShipment(h.app.store,shop,orderId,'LATE-LINK',[item(shopA,{status:'SHIPPED'})]);await h.app.deliverTelegramReplies();
  const jid='2348222222222@s.whatsapp.net';h.app.store.set('sellerAlert:account:'+user,{jid,cursor:Date.now()});
  observeShipment(h.app.store,shop,orderId,'LATE-LINK',[item(shopA,{status:'SHIPPED'})]);await h.app.deliverSellerNotifications();await h.app.deliverTelegramReplies();
  assert.equal(h.sent.length,1);assert.equal(h.sent[0].jid,jid);assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,1);assert.equal(h.sent[0].text,h.replies[0].body.text);
});

test('automatic tracking survives transport-history pruning and continues after an old unfollow callback',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const shop=h.app.store.get('sellerShop:'+shopA),past=Date.now()-40*86400000;
  observeShipment(h.app.store,shop,orderId,'LONG-LIVED',[item()],past);
  h.app.store.trackAlert('telegram:old',shopA,user,'Telegram','LONG-LIVED',past,{orderId});h.app.store.updateAlert('telegram:old','sent');
  h.app.store.db.prepare('UPDATE alert_deliveries SET updated=?').run(past);h.app.store.prune();assert.equal(h.app.store.alertHistory(user).length,0);
  h.setHandler(()=>Response.json({orderId,items:[item(shopA,{status:'SHIPPED'})]}));
  await h.app.scanShipmentWatches();await h.app.deliverTelegramReplies();assert.match(textReplies(h),/Order LONG-LIVED\nStatus: Shipped/);
});

test('partial cancellations keep tracking the other items, and a late WhatsApp link gets only the latest state',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const shop=h.app.store.get('sellerShop:'+shopA);
  const items=status=>[item(shopA,{status:'CANCELLED'}),item(shopA,{id:feedId,status})];
  observeShipment(h.app.store,shop,orderId,'MIXED',items('PENDING'));await h.app.deliverTelegramReplies();
  observeShipment(h.app.store,shop,orderId,'MIXED',items('SHIPPED'));await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,2);
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348222222222@s.whatsapp.net'});
  observeShipment(h.app.store,shop,orderId,'MIXED',items('SHIPPED'));await h.app.deliverSellerNotifications();await h.app.deliverTelegramReplies();
  assert.equal(h.sent.length,1);assert.match(h.sent[0].text,/Status: Cancelled, Shipped/);assert.equal(h.sent[0].text,h.replies.filter(r=>r.method==='sendMessage').at(-1).body.text);
});

test('cancellation spelling aliases do not create a second event but a genuine reversal and later cancellation do',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const shop=h.app.store.get('sellerShop:'+shopA);
  observeShipment(h.app.store,shop,orderId,'CYCLE',[item(shopA,{status:'CANCELED'})]);await h.app.deliverTelegramReplies();
  observeShipment(h.app.store,shop,orderId,'CYCLE',[item(shopA,{status:'CANCELLED'})]);await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,1);
  observeShipment(h.app.store,shop,orderId,'CYCLE',[item(shopA,{status:'PENDING'})]);
  observeShipment(h.app.store,shop,orderId,'CYCLE',[item(shopA,{status:'CANCELED'})]);await h.app.deliverTelegramReplies();
  assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,3);
});

test('WhatsApp status retries keep the same order in sequence without blocking another order',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const shop=h.app.store.get('sellerShop:'+shopA),jid='2348111111111@s.whatsapp.net';h.app.store.set('sellerAlert:'+shopA,{jid});
  observeShipment(h.app.store,shop,orderId,'FIRST',[item()]);observeShipment(h.app.store,shop,orderId,'FIRST',[item(shopA,{status:'READY_TO_SHIP'})]);
  h.app.wa.send=async()=>{throw Error('offline');};await h.app.deliverSellerNotifications();
  observeShipment(h.app.store,shop,orderId,'FIRST',[item(shopA,{status:'SHIPPED'})]);
  observeShipment(h.app.store,shop,feedId,'OTHER',[item(shopA,{status:'DELIVERED'})]);
  h.app.wa.send=async(text,jid)=>{h.sent.push({text,jid});};await h.app.deliverSellerNotifications();
  assert.equal(h.sent.length,1);assert.match(h.sent[0].text,/Order OTHER/);
  h.app.store.db.prepare('UPDATE notifications SET available=0').run();await h.app.deliverSellerNotifications();
  assert.deepEqual(h.sent.slice(1).map(r=>r.text.match(/Status: ([^\n]+)/)[1]),['Ready to ship','Shipped']);
});

test('terminal tracking periodically detects a later return without a new subscription',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const shop=h.app.store.get('sellerShop:'+shopA),key='shipment:'+shopA+':'+orderId;
  observeShipment(h.app.store,shop,orderId,'RETURN-LATER',[item(shopA,{status:'DELIVERED'})]);await h.app.deliverTelegramReplies();
  h.setHandler(()=>Response.json({orderId,items:[item(shopA,{status:'RETURNED'})]}));
  await h.app.scanShipmentWatches();assert.equal(h.calls.length,0,'terminal status has a short polling cooldown');
  h.app.store.set(key,{...h.app.store.get(key),checkedAt:Date.now()-301000});
  await h.app.scanShipmentWatches();await h.app.deliverTelegramReplies();assert.match(h.replies.filter(r=>r.method==='sendMessage').at(-1).body.text,/Status: Returned/);
});

test('a cancelled WhatsApp delivery can recover after relinking the same number without repeating Telegram',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const shop=h.app.store.get('sellerShop:'+shopA),jid='2348111111111@s.whatsapp.net';h.app.store.set('sellerAlert:'+shopA,{jid});
  observeShipment(h.app.store,shop,orderId,'RELINK',[item(shopA,{status:'SHIPPED'})]);await h.app.deliverTelegramReplies();
  h.app.store.remove('sellerAlert:'+shopA);await h.app.deliverSellerNotifications();assert.equal(h.sent.length,0);
  h.app.store.set('sellerAlert:'+shopA,{jid});observeShipment(h.app.store,shop,orderId,'RELINK',[item(shopA,{status:'SHIPPED'})]);
  await h.app.deliverSellerNotifications();await h.app.deliverTelegramReplies();assert.equal(h.sent.length,1);assert.equal(h.replies.filter(r=>r.method==='sendMessage').length,1);
});

test('manual credit approval resumes parked order alerts and bills once across Telegram and WhatsApp',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const b=h.app.sellerTools.billing;
  b.saveBank(owner,'Test Bank | 0123456789 | Courage Test');b.enable(owner);b.account(user);
  h.app.store.set('billingAccount:'+user,{mode:'credits',createdAt:Date.now()-60000});
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net'});
  h.setHandler(url=>url.pathname==='/orders'?Response.json({orders:[{id:orderId,number:'BILLED-ONCE',shopIds:[shopA],createdAt:new Date().toISOString()}]}):url.pathname==='/orders/items'?Response.json({orderId,items:[item()]}):Response.json({shops:[]}));
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.ok(!h.sent.some(row=>row.text?.includes('BILLED-ONCE')));
  assert.ok(!h.replies.some(row=>row.body?.text?.includes('BILLED-ONCE')));
  assert.ok(h.app.store.alertHistory(user).every(row=>row.state==='awaiting_credit'));
  await h.dispatch([{text:'/billing'}]);assert.match(h.replies.at(-1).body.text,/NGN 500 for 30 orders/);
  const i=b.create(user,'bundle');b.report(user,i.id,'CLAIM-123456');assert.equal(b.balance(user).available,0);
  b.approve(owner,i.id,'BANK-VERIFIED-123456',500);
  await h.app.deliverTelegramReplies();await h.app.deliverSellerNotifications();
  assert.equal(b.balance(user).used,1);assert.equal(b.balance(user).available,29);
  assert.equal(h.sent.filter(row=>row.text?.includes('BILLED-ONCE')).length,1);
  assert.equal(h.replies.filter(row=>row.body?.text?.includes('BILLED-ONCE')).length,1);
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();assert.equal(b.balance(user).used,1);
});

test('WhatsApp failure reserves no completed charge and Telegram acceptance consumes the shared order credit once',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const b=h.app.sellerTools.billing;
  b.saveBank(owner,'Test Bank | 0123456789 | Courage Test');b.enable(owner);b.account(user);
  h.app.store.set('billingAccount:'+user,{mode:'credits',createdAt:Date.now()-60000});
  const i=b.create(user,'single');b.report(user,i.id,'CLAIM-123456');b.approve(owner,i.id,'BANK-REAL-123456',20);
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net'});
  h.setHandler(url=>url.pathname==='/orders'?Response.json({orders:[{id:orderId,number:'RETRY-ONCE',shopIds:[shopA],createdAt:new Date().toISOString()}]}):url.pathname==='/orders/items'?Response.json({orderId,items:[item()]}):Response.json({shops:[]}));
  const send=h.app.wa.send.bind(h.app.wa);h.app.wa.send=async()=>{throw Error('Offline');};
  await h.app.scanSellerAlerts();assert.equal(b.balance(user).used,0);assert.equal(b.balance(user).held,1);
  await h.app.deliverTelegramReplies();assert.equal(b.balance(user).used,1);assert.equal(b.balance(user).held,0);
  h.app.wa.send=send;h.app.store.db.prepare('UPDATE notifications SET available=0').run();
  await h.app.deliverSellerNotifications();assert.equal(b.balance(user).used,1);assert.equal(b.balance(user).available,0);
});

test('Ready to Ship today fallback queues both channels and persists accepted history without duplicates',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net'});
  h.setHandler(url=>{
    if(url.pathname==='/orders')return Response.json({orders:url.searchParams.get('status')==='READY_TO_SHIP'&&!url.searchParams.has('updatedAfter')?[{id:orderId,number:'READY-FALLBACK',shopIds:[shopA]}]:[]});
    if(url.pathname==='/orders/items')return Response.json({orderId,items:[item(shopA,{status:'READY_TO_SHIP'})]});
    return Response.json({});
  });
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  const history=h.app.store.alertHistory(user);
  assert.equal(history.length,2);assert.ok(history.every(row=>row.state==='sent'&&row.orderNumber==='READY-FALLBACK'));
  assert.deepEqual(history.map(row=>row.channel).sort(),['Telegram','WhatsApp']);
  assert.equal(h.app.store.db.prepare('SELECT COUNT(*) n FROM telegram_replies').get().n,0);
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.equal(h.app.store.alertHistory(user).length,2);
  assert.equal(h.sent.filter(row=>row.text?.includes('READY-FALLBACK')).length,1);
});

test('delivery history survives Telegram retries and preserves independent WhatsApp delivery',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  const id=h.app.store.queueOrderReply({chat_id:user,text:'Order TEST'},shopA,user,'TEST');
  h.app.store.queueNotification('history-wa',shopA,{owner:user,jid:'2348111111111@s.whatsapp.net',orderNumber:'TEST',text:'Order TEST'});
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net'});
  h.failTelegram();await h.app.deliverTelegramReplies();await h.app.deliverSellerNotifications();
  let history=h.app.store.alertHistory(user);
  assert.equal(history.find(row=>row.channel==='Telegram').state,'pending');
  assert.equal(history.find(row=>row.channel==='Telegram').code,'NetworkError');
  assert.equal(history.find(row=>row.channel==='WhatsApp').state,'sent');
  h.recoverTelegram();h.app.store.db.prepare('UPDATE telegram_replies SET available=0 WHERE id=?').run(id);
  await h.app.deliverTelegramReplies();
  history=h.app.store.alertHistory(user);
  assert.equal(history.find(row=>row.channel==='Telegram').state,'sent');
  assert.equal(history.find(row=>row.channel==='Telegram').code,null);
  assert.equal(history.find(row=>row.channel==='Telegram').attempts,2);
});

test('queued Telegram order alerts are cancelled after ownership changes while ordinary replies still deliver',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  const id=h.app.store.queueOrderReply({chat_id:user,text:'PRIVATE OLD ORDER'},shopA,user,'OLD');
  h.app.store.replyQueued({chat_id:user,text:'Ordinary reply'});
  h.app.store.set('sellerShop:'+shopA,{...h.app.store.get('sellerShop:'+shopA),owner:other});
  await h.app.deliverTelegramReplies();
  assert.ok(!h.replies.some(row=>row.body?.text==='PRIVATE OLD ORDER'));
  assert.ok(h.replies.some(row=>row.body?.text==='Ordinary reply'));
  assert.equal(h.app.store.db.prepare('SELECT state FROM alert_deliveries WHERE id=?').get('telegram:'+id).state,'cancelled');
});

test('dashboard alert history is owner scoped, hides changed ownership and supports Back navigation',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.connect(shopB,'Private Shop',other);
  h.app.store.trackAlert('a',shopA,user,'Telegram','OWN-ORDER');
  h.app.store.trackAlert('b',shopB,other,'WhatsApp','PRIVATE-ORDER');
  h.app.store.set('sellerOrderScan:'+shopA,{lastSuccess:Date.now(),failures:0});
  await h.app.sellerTools.menu(user,user);
  assert.match(h.replies.at(-1).body.text,/1\/1 shops checked recently/);
  assert.ok(h.replies.at(-1).body.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='tools:alertHistory'));
  await h.dispatch([{action:'tools:alertHistory'}]);
  assert.match(h.replies.at(-1).body.text,/OWN-ORDER/);assert.doesNotMatch(h.replies.at(-1).body.text,/PRIVATE-ORDER/);
  assert.ok(h.replies.at(-1).body.reply_markup.inline_keyboard.flat().some(b=>b.text==='⬅️ Back'));
  h.app.store.set('sellerShop:'+shopA,{...h.app.store.get('sellerShop:'+shopA),owner:other,staff:{[user]:'viewer'}});
  assert.equal(h.app.store.alertHistory(user).length,0);
  await h.app.sellerTools.alertHistory(user,user);
  assert.match(h.replies.at(-1).body.text,/Only shop owners/);
  await h.app.sellerTools.menu(user,user);
  assert.ok(!h.replies.at(-1).body.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='tools:alertHistory'));
});

test('Telegram Back returns through pending orders to Orders and Dashboard without Jumia writes',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.setHandler(url=>Response.json({orders:[]}));
  let update=10000;
  const dispatch=async(action,text)=>{
    const message={from:{id:user},chat:{id:user,type:'private'},text,message_id:update};
    await h.app.processTelegramUpdate({update_id:update++,...(action?{callback_query:{from:{id:user},message,id:String(update),data:action}}:{message})});
  };
  const back=()=>h.replies.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.text==='⬅️ Back').callback_data;
  await dispatch(undefined,'/menu');
  await dispatch('tools:orderMenu');assert.match(h.replies.at(-1).body.text,/📦 Orders/);
  await dispatch('tools:pending');assert.match(h.replies.at(-1).body.text,/Pending/);
  await dispatch(back());assert.match(h.replies.at(-1).body.text,/📦 Orders/);
  await dispatch(back());assert.match(h.replies.at(-1).body.text,/Seller Dashboard/);
  assert.ok(h.calls.every(call=>!call.options.method||call.options.method==='GET'));
});

test('stock Back returns from quantity to variants then search, invalidating old buttons',async t=>{
  const h=harness(t);
  h.setHandler(url=>url.pathname==='/catalog/products'?Response.json({products:[{name:'Glass',variations:[{id:itemId,sellerSku:'GLASS',variation:'Blue',businessClients:[{code:'jumia-ng',qc:{status:'APPROVED'}}]}]}]}):Response.json({products:[{id:itemId,sellerSku:'GLASS',globalStock:3}]}));
  const message={chat:{id:owner,type:'private'}};
  const buttons=()=>h.replies.filter(r=>r.method==='sendMessage').at(-1).body.reply_markup.inline_keyboard.flat();
  await h.app.handleStock(message,'stock:start');
  await h.app.handleStock({...message,text:'Glass'});
  const select=buttons().find(b=>/^1\./.test(b.text)).callback_data;
  await h.app.handleStock(message,select);assert.equal(h.app.stockState().step,'quantity');
  await h.app.handleStock(message,buttons().find(b=>b.text==='⬅️ Back').callback_data);assert.equal(h.app.stockState().step,'variant');
  await h.app.handleStock(message,select);assert.match(textReplies(h),/earlier stock session/);
  await h.app.handleStock(message,buttons().find(b=>b.text==='⬅️ Back').callback_data);assert.equal(h.app.stockState().step,'search');
  assert.ok(h.calls.every(call=>!call.options.method||call.options.method==='GET'));
});
const source = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '').split('const heartbeat =')[0];

function harness(t, realLimiter = false) {
  const dir = mkdtempSync(join(tmpdir(), 'jumia-audit-'));
  const sent = [], replies = [], calls = [], logs = [];
  let handler = async () => Response.json({});
  let context;
  let failTelegram = false,editError,realIds=false,nextMessageId=900;
  const fetcher = async (url, options = {}) => {
    const value = String(url);
    if (value.startsWith('https://api.telegram.org/')) {
      const method = value.split('/').at(-1);
      if (failTelegram && method === 'sendMessage') throw new TypeError('network failure');
      const body = options.body instanceof FormData ? options.body : JSON.parse(options.body);
      replies.push({ method, body });
      if(method==='editMessageText'&&editError)return Response.json({ok:false,description:editError.description},{status:editError.status});
      if (method === 'getUpdates') {
        context.audit.stop.abort();
        return Response.json({ ok: true, result: [] });
      }
      return Response.json({ ok: true, result: method==='sendMessage'&&realIds?{message_id:nextMessageId++}:true });
    }
    calls.push({ url: new URL(url), options });
    return handler(new URL(url), options);
  };
  class Client extends Jumia {
    constructor(config, store) { super(config, store, fetcher); }
    limited(fn) { return realLimiter ? Jumia.prototype.limited.call(this, fn) : fn(); }
  }
  class WA {
    constructor(config, store, handle) { this.handle = handle; }
    online = true;
    async send(text, jid = '2348000000000@s.whatsapp.net') { sent.push({ text, jid }); }
    async sendPhoto(photo, caption, jid = '2348000000000@s.whatsapp.net') { sent.push({ photo, caption, jid }); }
  }
  context = vm.createContext({
    BulkFulfillment, CancellationAlerts, TelegramPanels, editFailure, AsyncLocalStorage, Navigation, orderMightBelong, verifiedOrder, orderQueuePages, uploadSnapshot, TenantExecutor, Supervisor, shipmentStatuses, observeShipment, shipmentDetails, Operations, failureCode, authorizeOperations, verifiedBackup, Store, Jumia: Client, Commands, Monitor, createOnboarding, VendorProgress, SellerTools, randomUUID, randomInt, createHash,
    resolve, apiDate, URL, Buffer, FormData, Blob, AbortSignal, AbortController,
    fetch: fetcher, delay: async () => {}, WhatsApp: WA,
    console: { error: (...args) => logs.push(args), log: () => {} },
    process: { env: { OWNER_PHONE: '2348000000000', DATA_DIR: dir,
      DATA_KEY: randomBytes(32).toString('base64'), JUMIA_CLIENT_ID: 'owner-client',
      JUMIA_REFRESH_TOKEN: 'initial', TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_OWNER_ID: owner } }
  });
  vm.runInContext(source + `\nglobalThis.audit = {
    store, api, wa, c, stop: telegramStop, pollTelegram, processTelegramUpdate, configureAccountAlerts,
    configureSellerAlerts, scanSellerAlerts, deliverSellerNotifications, deliverOrderPhotos, deliverOrderNotices,
    sellerDashboard, recoverWriteFeeds, deliverTelegramReplies, scanShipmentWatches, sellerStockDrafts, sellerOrderLinks, sellerShopApi, handleFulfillment, handleStock, stockState:()=>stockFlow,
    fulfillmentSessions, sendWhatsAppNotice, itemMoney, sellerTools, cancellationAlerts, telegramReply, navigationContext, telegramPanels
  };`, context);
  const app = context.audit;
  app.store.set('oauth', { access_token: 'owner-access', refresh_token: 'owner-refresh', expiresAt: Date.now() + 3600000 });
  t.after(() => { app.store.close(); rmSync(dir, { recursive: true, force: true }); });
  function connect(id, name, who = user) {
    const key = 'sellerShop:' + id;
    app.store.set('sellerCredential:' + who, { clientId: 'client-' + who,
      oauth: { access_token: 'access-' + who, refresh_token: 'refresh-' + who, expiresAt: Date.now() + 3600000 } });
    app.store.set(key, { id, name, owner: who, credentialKey: 'sellerCredential:' + who });
    app.store.set('sellerMembership:' + who, [...(app.store.get('sellerMembership:' + who) || []), key]);
  }
  async function dispatch(messages) {
    let update = 1;
    const updates = messages.map(entry => {
      const id = entry.user || user;
      const message = { from: { id }, chat: { id, type: 'private' }, text: entry.text, message_id: update };
      return { update_id: update++, ...(entry.action
        ? { callback_query: { from: { id }, id: String(update), data: entry.action, message } }
        : { message }) };
    });
    const actual = context.fetch;
    let delivered = false;
    context.fetch = async (url, options) => {
      if (String(url).endsWith('/getUpdates') && !delivered) {
        delivered = true;
        return Response.json({ ok: true, result: updates });
      }
      return actual(url, options);
    };
    await app.pollTelegram();
  }
  return { app, connect, sent, replies, calls, logs, dispatch, dir, realMessageIds:()=>{realIds=true;},editError:(description,status=400)=>{editError=description?{description,status}:undefined;},failTelegram: () => { failTelegram = true; }, recoverTelegram: () => { failTelegram = false; }, setHandler: fn => { handler = fn; } };
}

function item(shop = shopA, extra = {}) {
  return { id: itemId, shopId: shop, status: 'PENDING', shipmentType: 'Dropshipping',
    product: { name: 'Glass', sellerSku: 'GLASS', variation: 'Blue' },
    paidPriceLocal: 6050, country: { currencyCode: 'NGN' }, ...extra };
}

function textReplies(h) { return h.replies.filter(entry => entry.method === 'sendMessage').map(entry => entry.body.text).join('\n'); }

// Ten-shop simulations run the actual discovery, billing, durable queues and
// fulfilment code. All external services are replaced; no live credentials,
// messages or store mutations are used. Fast scenarios disable request sleeps;
// the pacing scenario below deliberately retains the production limiter.
function tenShopSimulation(t, { perShop = 1, realLimiter = false, automatic = false, credits = false } = {}) {
  const h = harness(t, realLimiter), { store, sellerTools, wa } = h.app;
  const jid = '2348111111111@s.whatsapp.net', shops = [], orders = [], documents = [], events = [];
  const started = Date.now() - 2000, uuid = n => n.toString(16).padStart(8, '0') + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const state = { brokenOrder: null, unavailableHub: null };
  for (let s = 0; s < 10; s++) {
    const shop = { id: uuid(s + 1), name: 'Simulation shop ' + (s + 1), hub: uuid(100 + s) };
    shops.push(shop); h.connect(shop.id, shop.name);
    store.set('sellerAlert:' + shop.id, { jid, cursor: started });
    store.set('dropoff:' + shop.id, { id: shop.hub, name: 'Hub ' + (s + 1) });
    if (automatic) store.set('autoFulfillment:' + shop.id, { owner: user, credentialKey: 'sellerCredential:' + user, jid,
      hub: { id: shop.hub, name: 'Hub ' + (s + 1) }, enabled: true, enabledAt: started, revision: 'simulation-' + s });
    for (let o = 0; o < perShop; o++) {
      const n = s * perShop + o;
      orders.push({ id: uuid(1000 + n), number: 'SIM-' + (s + 1) + '-' + (o + 1), shop,
        createdAt: new Date(started + 1000).toISOString(), item: item(shop.id, { id: uuid(100000 + n),
          product: { name: 'Product ' + n, sellerSku: 'SKU-' + n, imageUrl: 'https://ng.jumia.is/simulation-' + n + '.jpg' } }) });
    }
  }
  store.set('sellerAlert:account:' + user, { jid, cursor: started });
  if (credits) {
    store.set('billingAccount:' + user, { mode: 'credits', trialEligible: false, createdAt: started });
    sellerTools.billing.grantGift(owner, user, orders.length, randomUUID());
  } else sellerTools.billing.grantFreePilot(owner, user);
  wa.sendDocument = async (bytes, name, caption, to) => { documents.push({ bytes, name, caption, to }); events.push({ type: 'label', caption }); };
  const sendPhoto = wa.sendPhoto.bind(wa);
  wa.sendPhoto = async (...args) => { await sendPhoto(...args); events.push({ type: 'photo', photo: args[0] }); };
  h.setHandler((url, options) => {
    if (url.pathname === '/shops') return Response.json({ shops: [] });
    if (url.pathname === '/orders') {
      const candidates = orders.filter(o => o.shop.id === url.searchParams.get('shopId') &&
        (!url.searchParams.has('status') || o.item.status === url.searchParams.get('status')));
      const offset = Number(url.searchParams.get('token') || 0), size = Number(url.searchParams.get('size') || 25);
      return Response.json({ orders: candidates.slice(offset, offset + size).map(o => ({ id: o.id, number: o.number,
        shopIds: [o.shop.id], createdAt: o.createdAt, status: o.item.status })),
        ...(offset + size < candidates.length ? { nextToken: String(offset + size) } : {}) });
    }
    if (url.pathname === '/orders/items') {
      const order = orders.find(o => o.id === url.searchParams.get('orderId'));
      assert.ok(order, 'lookup refers to a simulated order');
      assert.equal(url.searchParams.get('shopId'), order.shop.id, 'item lookup stays within the selected shop');
      if (state.brokenOrder === order.id) return Response.json({}, { status: 400 });
      return Response.json({ orderId: order.id, items: [order.item] });
    }
    if (url.pathname === '/orders/shipment-providers') {
      const ids = url.searchParams.getAll('orderItemId');
      return Response.json({ orderItems: ids.map(id => {
        const order = orders.find(o => o.item.id === id); assert.ok(order);
        return { id, shipmentProviders: state.unavailableHub === order.shop.id ? [] : [{ id: order.shop.hub, name: 'Saved hub' }] };
      }) });
    }
    const body = JSON.parse(options.body || '{}');
    const ids = body.orderItemIds || body.orderItems?.map(i => i.id) || [];
    const matching = orders.filter(o => ids.includes(o.item.id));
    assert.equal(matching.length, 1, 'each write/label contains only its own order');
    const order = matching[0];
    if (url.pathname === '/orders/pack') {
      assert.equal(body.orderItems[0].shipmentProviderId, order.shop.hub, 'saved hub belongs to the correct shop');
      assert.ok(events.some(e => e.type === 'photo' && e.photo === order.item.product.imageUrl), 'photo accepted before packing');
      order.item.trackingNumber = 'TRACK-' + order.number; order.item.shipmentProviderId = order.shop.hub;
      events.push({ type: 'pack', id: order.id }); return Response.json({ success: {} });
    }
    if (url.pathname === '/orders/ready-to-ship') { order.item.status = 'READY_TO_SHIP'; return Response.json({ success: {} }); }
    if (url.pathname === '/orders/print-labels') return Response.json({ success: { labels: [{ trackingNumber: order.item.trackingNumber,
      orderItemIds: [order.item.id], label: Buffer.from('%PDF-1.4\n' + order.number).toString('base64') }] } });
    throw Error('Unexpected simulation endpoint ' + url.pathname);
  });
  const details = () => h.sent.filter(m => m.text?.startsWith('New Jumia order'));
  const telegramDetails = () => h.replies.filter(m => m.method === 'sendMessage' && m.body.text?.startsWith('New Jumia order'));
  async function drainAlerts() {
    for (let n = 0; n < Math.ceil(orders.length / 10) + 5; n++) {
      await h.app.deliverSellerNotifications(); await h.app.deliverTelegramReplies(); await h.app.deliverOrderPhotos();
      if (!store.notificationStats().pending && !store.pendingReplies().length && !(store.get('whatsappPhotoQueue') || []).length) return;
    }
    assert.fail('Simulation alert queues did not drain');
  }
  return { h, store, sellerTools, jid, shops, orders, documents, events, state, details, telegramDetails, drainAlerts };
}

test('ten-shop simulation: 100 simultaneous orders retain exact shop, hub, PDF and shared billing without replay', async t => {
  const start = performance.now(), f = tenShopSimulation(t, { perShop: 10, automatic: true, credits: true });
  assert.equal((await f.sellerTools.shops(user)).length, 10);
  await f.h.app.scanSellerAlerts(); await f.drainAlerts();
  assert.equal(f.details().length, 100); assert.equal(f.telegramDetails().length, 100);
  assert.equal(f.h.sent.filter(m => m.photo).length, 100);
  assert.equal(f.sellerTools.billing.balance(user).used, 100); assert.equal(f.sellerTools.billing.balance(user).available, 0);
  for (const order of f.orders) {
    const notice = f.details().filter(m => m.text.includes('\nOrder ' + order.number + '\n'));
    assert.equal(notice.length, 1); assert.ok(notice[0].text.includes(order.shop.name)); assert.equal(notice[0].jid, f.jid);
  }
  let ticks = 0, active = 0, peak = 0;
  const activeShops = new Set(), automatic = f.sellerTools.autoFulfillment, step = automatic.step.bind(automatic);
  automatic.step = async job => {
    assert.ok(!activeShops.has(job.shopId), 'one active workflow per shop');
    activeShops.add(job.shopId); active++; peak = Math.max(peak, active);
    try { await step(job); } finally { active--; activeShops.delete(job.shopId); }
  };
  while (f.sellerTools.autoFulfillment.jobs().some(j => j.phase !== 'done') && ticks < 110) {
    await automatic.tick(); ticks++;
  }
  assert.equal(ticks, 1); assert.equal(peak, 4); assert.equal(f.documents.length, 100);
  for (const order of f.orders) {
    const doc = f.documents.find(d => d.bytes.toString() === '%PDF-1.4\n' + order.number);
    assert.ok(doc); assert.equal(doc.to, f.jid); assert.ok(doc.caption.startsWith(order.shop.name + '\nOrder ' + order.number + ' ·'));
    assert.ok(doc.caption.includes('Hub: Hub ' + (f.shops.indexOf(order.shop) + 1)));
  }
  await f.h.app.scanSellerAlerts(); await f.drainAlerts(); await f.sellerTools.autoFulfillment.tick();
  assert.equal(f.details().length, 100); assert.equal(f.documents.length, 100);
  assert.equal(f.h.calls.filter(c => c.url.pathname === '/orders/pack').length, 100);
  assert.equal(f.h.calls.filter(c => c.url.pathname === '/orders/ready-to-ship').length, 100);
  assert.equal(f.sellerTools.billing.balance(user).used, 100);
  t.diagnostic(JSON.stringify({ scenario: '100-order burst', shops: 10, detailsPerChannel: 100, photos: 100, labels: 100,
    fulfilmentTicks: ticks, peakWorkers: peak, defaultSchedulerWaitSeconds: (ticks - 1) * 30, localElapsedMs: Math.round(performance.now() - start), mockedNetwork: true }));
});

test('ten-shop simulation: 1000 paginated orders drain both alert channels without lost or duplicated orders', async t => {
  const start = performance.now(), f = tenShopSimulation(t, { perShop: 100 });
  await f.h.app.scanSellerAlerts(); await f.drainAlerts();
  assert.equal(f.details().length, 1000); assert.equal(f.telegramDetails().length, 1000);
  assert.equal(f.h.sent.filter(m => m.photo).length, 1000);
  assert.equal(new Set(f.details().map(m => m.text.match(/\nOrder (SIM-[\d-]+)/)[1])).size, 1000);
  await f.h.app.scanSellerAlerts(); await f.drainAlerts();
  assert.equal(f.details().length, 1000); assert.equal(f.telegramDetails().length, 1000);
  assert.equal(f.sellerTools.billing.balance(user).used, 0);
  assert.ok(f.h.calls.some(c => c.url.searchParams.has('token')), 'exercise actual API pagination');
  t.diagnostic(JSON.stringify({ scenario: '1000-order paginated alerts', shops: 10, detailsPerChannel: 1000,
    photos: 1000, localElapsedMs: Math.round(performance.now() - start), mockedNetwork: true }));
});

test('ten-shop simulation: WhatsApp outage and one unavailable hub recover independently with errors routed to admin', async t => {
  const f = tenShopSimulation(t, { automatic: true }); f.h.app.wa.online = false;
  await f.h.app.scanSellerAlerts(); await f.h.app.deliverTelegramReplies();
  assert.equal(f.telegramDetails().length, 10); assert.equal(f.details().length, 0); assert.equal(f.store.notificationStats().pending, 10);
  await f.sellerTools.autoFulfillment.tick(); assert.equal(f.documents.length, 0);
  f.state.unavailableHub = f.shops[0].id; f.h.app.wa.online = true; await f.drainAlerts();
  for (let n = 0; n < 15; n++) await f.sellerTools.autoFulfillment.tick();
  assert.equal(f.details().length, 10); assert.equal(f.documents.length, 9);
  assert.equal(f.sellerTools.autoFulfillment.jobs().filter(j => j.phase === 'review').length, 1);
  assert.equal(f.h.calls.filter(c => c.url.pathname === '/orders/pack').length, 9);
  const notice = f.h.sent.filter(m => m.text?.startsWith('Automatic fulfilment needs attention'));
  assert.equal(notice.length, 1); assert.equal(notice[0].jid, '2348000000000@s.whatsapp.net');
  const admin = f.store.get('supportNotice:auto:' + f.shops[0].id + ':' + f.orders[0].id);
  assert.equal(admin.user, owner); assert.equal(admin.sourceOwner, user);
  await f.h.app.scanSellerAlerts(); await f.drainAlerts(); assert.equal(f.details().length, 10);
});

test('ten-shop simulation: a failed item lookup does not hide the other nine shops; cancellations reach both channels once', async t => {
  const f = tenShopSimulation(t); f.state.brokenOrder = f.orders[0].id;
  await f.h.app.scanSellerAlerts(); await f.drainAlerts(); assert.equal(f.details().length, 9);
  assert.ok(f.store.get('sellerOrderScan:' + f.shops[0].id).failures > 0);
  f.state.brokenOrder = null; await f.h.app.scanSellerAlerts(); await f.drainAlerts(); assert.equal(f.details().length, 10);
  for (const order of f.orders) order.item.status = 'CANCELED';
  await f.h.app.cancellationAlerts.scan(); await f.drainAlerts();
  const cancelledWA = () => f.h.sent.filter(m => m.text?.includes(' was cancelled.'));
  const cancelledTG = () => f.h.replies.filter(m => m.body?.text?.includes(' was cancelled.'));
  assert.equal(cancelledWA().length, 10); assert.equal(cancelledTG().length, 10);
  for (const order of f.orders) assert.ok(cancelledWA().some(m => m.text.includes(order.shop.name) && m.text.includes('Order ' + order.number + ' was cancelled.')));
  await f.h.app.cancellationAlerts.scan(); await f.drainAlerts();
  assert.equal(cancelledWA().length, 10); assert.equal(cancelledTG().length, 10); assert.equal(f.sellerTools.billing.balance(user).used, 0);
});

test('ten-shop simulation: production request pacing is shared across all ten shops', async t => {
  const f = tenShopSimulation(t, { realLimiter: true }), requested = [];
  const client = f.h.app.sellerShopApi(f.store.get('sellerShop:' + f.shops[0].id));
  // Keep real authorization, token storage and request pacing, but return only
  // ten empty mocked reads to measure the shared limiter without remote calls.
  f.h.setHandler(url => { requested.push(Date.now()); assert.equal(url.pathname, '/shops'); return Response.json({ shops: [] }); });
  const start = performance.now();
  await Promise.all(f.shops.map(shop => f.h.app.sellerShopApi(f.store.get('sellerShop:' + shop.id)).request('/shops')));
  assert.equal(requested.length, 10);
  for (let n = 1; n < requested.length; n++) assert.ok(requested[n] - requested[n - 1] >= 300, 'shared limiter spaces requests');
  assert.ok(client);
  t.diagnostic(JSON.stringify({ scenario: 'shared production limiter', shops: 10, requests: 10,
    elapsedMs: Math.round(performance.now() - start), minimumGapMs: Math.min(...requested.slice(1).map((at, n) => at - requested[n])), mockedNetwork: true }));
});

// The VM loads the actual main.js handlers and uses the actual encrypted SQLite Store.
// Only Telegram, WhatsApp, Jumia network calls and the service startup are replaced.
test('seller Dashboard and /menu route to seller shops without exposing legacy owner controls', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  await h.dispatch([{ action: 'home:menu' }, { text: '/menu' }]);
  assert.equal(h.replies.filter(entry => entry.method === 'sendMessage').length, 2);
  assert.match(textReplies(h), /Shop A/);
  assert.doesNotMatch(textReplies(h), /Jumia Seller Dashboard|Unknown shop action/);
  assert.doesNotMatch(textReplies(h), /Manage staff:|TELEGRAM_ID/);
});

test('staff accepts real Telegram IDs; viewer cannot write stock or pack; revocation takes effect', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  await h.app.sellerDashboard(user, user, 'seller:staff:' + shopA, [other, 'viewer']);
  assert.equal(h.app.store.get('sellerShop:' + shopA).staff[other], 'viewer');
  await h.app.sellerDashboard(other, other, 'seller:stageStock:' + shopA, ['GLASS', '9']);
  assert.match(textReplies(h), /Only the shop owner/);
  assert.equal(h.calls.length, 0);
  await h.app.sellerDashboard(user, user, 'seller:staff:' + shopA, [other, 'off']);
  await h.app.sellerDashboard(other, other, 'seller:orders:' + shopA);
  assert.match(textReplies(h), /not available to your account/);
  assert.equal(h.calls.length, 0);
});

test('seller stock flow submits once, reads actual current stock and rejects another seller', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A'); h.connect(shopB, 'Shop B', other);
  h.setHandler((url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer access-' + user);
    if (url.pathname === '/catalog/products') return Response.json({ products: [{ name: 'Glass', variations: [{
      id: itemId, sellerSku: 'GLASS', businessClients: [{ code: 'jumia-ng', qc: { status: 'APPROVED' } }]
    }] }] });
    if (url.pathname === '/catalog/stock') return Response.json({ products: [{ id: itemId, sellerSku: 'GLASS', globalStock: 3 }] });
    if (url.pathname === '/feeds/products/stock') {
      assert.deepEqual(JSON.parse(options.body), { products: [{ id: itemId, sellerSku: 'GLASS', stock: 10 }] });
      return Response.json({ feedId });
    }
    throw Error('Unexpected endpoint');
  });
  await h.app.sellerDashboard(user, user, 'seller:stageStock:' + shopA, ['GLASS', '10']);
  assert.match(textReplies(h), /Global stock: 3 → 10/);
  const draft = h.app.sellerStockDrafts.get(user);
  await h.app.sellerDashboard(other, other, 'seller:confirmStock:' + draft.token);
  await h.app.sellerDashboard(user, user, 'seller:confirmStock:' + draft.token);
  await h.app.sellerDashboard(user, user, 'seller:confirmStock:' + draft.token);
  assert.equal(h.calls.filter(c => c.url.pathname === '/feeds/products/stock').length, 1);
  assert.equal(h.app.store.get('sellerFeed:' + feedId).user, user);
});

test('WhatsApp verification links all owned shops, includes future shops and preserves isolation', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A'); h.connect(shopB, 'Shop B'); h.connect(shopC, 'Other seller', other);
  await h.app.configureAccountAlerts(user, user, 'alertSet', '2348111111111');
  const code = h.sent[0].text.match(/\b\d{6}\b/)[0];
  await h.app.configureAccountAlerts(user, user, 'alertVerify', '000000');
  assert.equal(h.app.store.get('sellerAlert:' + shopA), undefined);
  await h.app.configureAccountAlerts(user, user, 'alertVerify', code);
  const enabledAt = h.app.store.get('sellerAlert:' + shopA).cursor;
  assert.equal(h.app.store.get('sellerAlert:' + shopB).jid, '2348111111111@s.whatsapp.net');
  assert.equal(h.app.store.get('sellerAlert:' + shopC), undefined);
  const future = '88888888-8888-8888-8888-888888888888'; h.connect(future, 'Future shop');
  h.app.wa.online = false;
  await h.app.scanSellerAlerts();
  assert.equal(h.app.store.get('sellerAlert:' + future).cursor, enabledAt);
  await h.app.configureAccountAlerts(user, user, 'alertSet', 'off');
  assert.equal(h.app.store.get('sellerAlert:' + shopA), undefined);
  assert.deepEqual(h.app.store.get('sellerAlertShops'), []);
});

test('five incorrect codes lock verification; an expired code cannot link a destination', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  await h.app.configureAccountAlerts(user, user, 'alertSet', '2348111111111');
  const code = h.sent[0].text.match(/\b\d{6}\b/)[0];
  for (let i = 0; i < 5; i++) await h.app.configureAccountAlerts(user, user, 'alertVerify', '000000');
  await h.app.configureAccountAlerts(user, user, 'alertVerify', code);
  assert.equal(h.app.store.get('sellerAlert:' + shopA), undefined);
  const setting = h.app.store.get('sellerAlert:account:' + user);
  setting.challenge.attempts = 0; setting.challenge.expires = Date.now() - 1;
  h.app.store.set('sellerAlert:account:' + user, setting);
  await h.app.configureAccountAlerts(user, user, 'alertVerify', code);
  assert.equal(h.app.store.get('sellerAlert:' + shopA), undefined);
});

test('one failed order does not block newer shop alerts, and cursor waits until recovery', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  const second = '99999999-9999-9999-9999-999999999999';
  const enabledAt = Date.now() - 60000;
  h.app.store.set('sellerAlertShops', [shopA]);
  h.app.store.set('sellerAlert:' + shopA, { jid: '2348111111111@s.whatsapp.net', cursor: enabledAt });
  let broken = true;
  h.setHandler(url => {
    if (url.pathname === '/orders') return Response.json({ orders: [orderId, second].map(id => ({
      id, shopId: shopA, number: id === orderId ? '111' : '222', createdAt: new Date(enabledAt + 1000).toISOString()
    })) });
    const id = url.searchParams.get('orderId');
    if (id === orderId && broken) return Response.json({ message: 'temporarily unavailable' }, { status: 400 });
    return Response.json({ orderId: id, items: [item()] });
  });
  await h.app.scanSellerAlerts();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /Shop A\nOrder 222/);
  assert.match(h.sent[0].text, /NGN 6050/);
  assert.equal(h.sent[0].jid, '2348111111111@s.whatsapp.net');
  assert.equal(h.app.store.get('sellerAlert:' + shopA).cursor, enabledAt);
  broken = false;
  await h.app.scanSellerAlerts();
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].text, /Order 111/);
  assert.ok(h.app.store.get('sellerAlert:' + shopA).cursor > enabledAt);
});

test('queued photos never go to an old recipient after a number is changed', async t => {
  const h = harness(t);
  h.app.store.set('sellerAlert:' + shopA, { jid: 'new@s.whatsapp.net' });
  h.app.store.set('whatsappPhotoQueue', [{ photo: 'image', caption: 'Shop A', shopId: shopA, jid: 'old@s.whatsapp.net', attempts: 0 }]);
  await h.app.deliverOrderPhotos();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.app.store.get('whatsappPhotoQueue'), []);
});

test('legacy owner alerts use the verified account number, label shops and retain a zero price', async t => {
  const h = harness(t);
  h.app.store.set('sellerAlert:account:' + owner, { jid: '2348111111111@s.whatsapp.net' });
  h.setHandler(url => url.pathname === '/shops'
    ? Response.json({ shops: [{ id: shopA, name: 'Owner shop' }] })
    : Response.json({ orderId, items: [item(shopA, { paidPriceLocal: 0 })] }));
  await h.app.sendWhatsAppNotice('New order\nOrder ID: ' + orderId);
  assert.equal(h.sent[0].jid, '2348111111111@s.whatsapp.net');
  assert.match(h.sent[0].text, /Shop: Owner shop/);
  assert.match(h.sent[0].text, /NGN 0/);
  h.app.store.set('legacyAlertsDisabled', true);
  await h.app.sendWhatsAppNotice('New order\nOrder ID: ' + orderId);
  assert.equal(h.sent.length, 1);
});

test('packing has one submission, uses the standard contract, and rejects replayed buttons', async t => {
  const h = harness(t); const selections = h.app.fulfillmentSessions;
  const state = { id: randomUUID(), chat: user, order: orderId, expires: Date.now() + 60000,
    step: 'confirmPack', ids: [itemId], provider: { id: providerId, trackingRequired: false } };
  selections.set(user, state);
  const writes = [];
  const client = { items: async () => ({ items: [item()] }), request: async (path, options) => {
    writes.push({ path, ...options });
    return { success: { packages: [{ orderItems: [itemId], trackingNumber: 'TRACK' }] } };
  } };
  const scope = { api: client, refresh: async () => {} };
  await h.app.handleFulfillment(user, 'submitPack:' + state.id, undefined, scope);
  await h.app.handleFulfillment(user, 'submitPack:' + state.id, undefined, scope);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body.orderItems.map(i => ({ ...i })), [{ id: itemId, shipmentProviderId: providerId }]);
  assert.equal(writes[0].path, '/orders/pack');
});

test('packing with a caller code uses V2; an ambiguous timeout checks status without replay', async t => {
  const h = harness(t); let writes = 0, reads = 0, refreshes = 0;
  const state = { id: randomUUID(), chat: user, order: orderId, expires: Date.now() + 60000,
    step: 'confirmPack', ids: [itemId], tracking: 'PROVIDER-CODE', provider: { id: providerId, trackingRequired: true } };
  h.app.fulfillmentSessions.set(user, state);
  const client = { items: async () => { reads++; return { items: [item()] }; }, request: async (path, options) => {
    writes++; assert.equal(path, '/v2/orders/pack');
    assert.equal(options.body.packages[0].trackingCode, 'PROVIDER-CODE');
    throw new DOMException('timed out', 'TimeoutError');
  } };
  await h.app.handleFulfillment(user, 'submitPack:' + state.id, undefined, {
    api: client, refresh: async () => { refreshes++; }
  });
  assert.equal(writes, 1); assert.equal(reads, 3); assert.equal(refreshes, 1);
});

test('PDF labels are validated and sent as documents for the selected package', async t => {
  const h = harness(t); const state = { id: randomUUID(), chat: user, order: orderId,
    step: 'label', labelShopId: shopA, expires: Date.now() + 60000, groups: [['TRACK', [itemId]]] };
  h.app.fulfillmentSessions.set(user, state);
  const client = { request: async () => ({ success: { labels: [{ trackingNumber: 'TRACK', label: Buffer.from('%PDF-test').toString('base64') }] } }) };
  await h.app.handleFulfillment(user, 'package:' + state.id + ':0', undefined, { api: client });
  const document = h.replies.find(entry => entry.method === 'sendDocument');
  assert.equal(document.body.get('chat_id'), user);
  assert.equal(document.body.get('document').name, 'TRACK-shipping-label.pdf');
});

test('onboarding deletes credential messages before verification and connects multiple shops with one rotated token', async t => {
  const h = harness(t); let requests = 0, deleted = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(deleted, true); requests++;
    if (String(url).endsWith('/token')) return Response.json({ access_token: 'new-access', refresh_token: 'rotated-once', expires_in: 3600 });
    return Response.json({ shops: [{ id: shopA, name: 'Shop A' }, { id: shopB, name: 'Shop B' }, { id: shopC, name: 'Reserved' }] });
  });
  const onboarding = createOnboarding(h.app.store, shopC, async () => new Set([shopC]));
  onboarding.begin(user);
  await assert.rejects(onboarding.submit(user, 'client', 'secret', async () => false), /delete credential/);
  assert.equal(requests, 0);
  const result = await onboarding.submit(user, 'client', 'secret', async () => { deleted = true; return true; });
  const code = result.match(/myshops ([a-f0-9]{16})/)[1];
  assert.match(onboarding.choose(other, code, 1), /invalid/);
  assert.match(onboarding.choose(user, code, 3), /already has an owner/);
  assert.match(onboarding.choose(user, code, 1), /Connection saved/);
  const connectionKey = h.app.store.get('sellerShop:' + shopA).credentialKey;
  const connection = h.app.store.get(connectionKey);
  connection.oauth.refresh_token = 'newer-rotation';
  h.app.store.set(connectionKey, connection);
  assert.match(onboarding.choose(user, code, 2), /Connection saved/);
  assert.equal(h.app.store.get(connectionKey).oauth.refresh_token, 'newer-rotation');
  assert.deepEqual(h.app.store.get('sellerMembership:' + user), ['sellerShop:' + shopA, 'sellerShop:' + shopB]);
  assert.equal(h.app.store.get('sellerMembership:' + other), undefined);
});

test('onboarding rejects duplicate ownership and expired confirmations', async t => {
  const h = harness(t); h.connect(shopA, 'Already owned', other);
  t.mock.method(globalThis, 'fetch', async url => String(url).endsWith('/token')
    ? Response.json({ access_token: 'access', refresh_token: 'rotated', expires_in: 3600 })
    : Response.json({ shops: [{ id: shopA, name: 'Shop A' }, { id: shopB, name: 'Shop B' }] }));
  const onboarding = createOnboarding(h.app.store, undefined, async () => new Set());
  onboarding.begin(user);
  const result = await onboarding.submit(user, 'client', 'secret', async () => true);
  const code = result.match(/myshops ([a-f0-9]{16})/)[1];
  assert.match(onboarding.choose(user, code, 1), /already has an owner/);
  const now = Date.now(); t.mock.method(Date, 'now', () => now + 600001);
  assert.match(onboarding.choose(user, code, 2), /expired/);
  assert.equal(h.app.store.get('sellerShop:' + shopB), undefined);
});

test('a viewer cannot invoke a forged fulfillment callback', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  await h.app.sellerDashboard(user, user, 'seller:staff:' + shopA, [other, 'viewer']);
  const token = randomUUID();
  h.app.sellerOrderLinks.set(token, { user: other, shopId: shopA, orderId, expires: Date.now() + 60000, nextAction: 'pack:' + orderId });
  await h.app.sellerDashboard(other, other, 'seller:fulfill:' + token);
  assert.match(textReplies(h), /view-only/);
  assert.equal(h.calls.length, 0);
});

test('a failed Telegram verification reply still leaves all shop destinations consistent', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A'); h.connect(shopB, 'Shop B');
  await h.app.configureAccountAlerts(user, user, 'alertSet', '2348111111111');
  const code = h.sent[0].text.match(/\b\d{6}\b/)[0];
  // The verification state must commit even if the reply cannot be delivered.
  // The account helper runs its synchronization in finally.
  const setting = h.app.store.get('sellerAlert:account:' + user);
  h.failTelegram();
  await h.app.configureAccountAlerts(user, user, 'alertVerify', code);
  assert.equal(h.app.store.pendingReplies(Date.now()+60000).length,1);
  assert.equal(h.app.store.get('sellerAlert:' + shopA).jid, setting.challenge.jid);
  assert.equal(h.app.store.get('sellerAlert:' + shopB).jid, setting.challenge.jid);
});

test('failed legacy notices retry independently and persist across database handles', async t => {
  const h = harness(t);
  const second = '99999999-9999-9999-9999-999999999999';
  h.app.store.enqueue('Order ID: ' + orderId);
  h.app.store.enqueue('Order ID: ' + second);
  h.setHandler(url => {
    if (url.pathname === '/shops') return Response.json({ shops: [] });
    const id = url.searchParams.get('orderId');
    return Response.json({ orderId: id, items: id === orderId ? [] : [item()] });
  });
  await h.app.deliverOrderNotices();
  assert.equal(h.sent.length, 1);
  assert.equal(h.app.store.db.prepare('SELECT COUNT(*) n FROM outbox').get().n, 1);
  assert.equal(h.app.store.db.prepare('SELECT attempts FROM whatsapp_order_retry').get().attempts, 1);
  const reopened = new Store(h.dir, h.app.store.key.toString('base64'));
  try {
    assert.equal(reopened.db.prepare('SELECT attempts FROM whatsapp_order_retry').get().attempts, 1);
    assert.equal(reopened.db.prepare('SELECT COUNT(*) n FROM outbox').get().n, 1);
  } finally { reopened.close(); }
  await h.app.deliverOrderNotices();
  assert.equal(h.sent.length, 1);
});

test('shops sharing credentials share request pacing and a single token refresh', async t => {
  const h = harness(t, true); h.connect(shopA, 'Shop A'); h.connect(shopB, 'Shop B');
  let refreshes = 0;
  const requested = [];
  h.setHandler((url, options) => {
    if (url.pathname === '/token') {
      refreshes++;
      return Response.json({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 });
    }
    requested.push(Date.now());
    return Response.json({ shops: [] });
  });
  const key = h.app.store.get('sellerShop:' + shopA).credentialKey;
  const credential = h.app.store.get(key);
  credential.oauth.expiresAt = 0; h.app.store.set(key, credential);
  const a = h.app.sellerShopApi(h.app.store.get('sellerShop:' + shopA));
  const b = h.app.sellerShopApi(h.app.store.get('sellerShop:' + shopB));
  await Promise.all([a.request('/shops'), b.request('/shops')]);
  assert.equal(refreshes, 1);
  assert.equal(requested.length, 2);
  assert.ok(requested[1] - requested[0] >= 300);
  assert.equal(h.app.store.get(key).oauth.refresh_token, 'rotated');
});

test('scoped order item lookup rejects missing and foreign shop identities', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  const client = h.app.sellerShopApi(h.app.store.get('sellerShop:' + shopA));
  for (const value of [undefined, shopB]) {
    h.setHandler(() => Response.json({ orderId, items: [item(value || shopA, { shopId: value })] }));
    await assert.rejects(client.items(orderId), /Unexpected shop/);
  }
  h.setHandler(() => Response.json({ orderId, items: [item()] }));
  assert.equal((await client.items(orderId)).items[0].shopId, shopA);
});

test('an image appended during another image send stays in the queue', async t => {
  const h = harness(t);
  h.app.store.set('whatsappPhotoQueue', [{ photo: 'first', attempts: 0 }]);
  h.app.wa.sendPhoto = async () => {
    const queue = h.app.store.get('whatsappPhotoQueue');
    h.app.store.set('whatsappPhotoQueue', [...queue, { photo: 'second', attempts: 0 }]);
  };
  await h.app.deliverOrderPhotos();
  assert.equal(h.app.store.get('whatsappPhotoQueue')[0].photo, 'second');
});

test('encrypted backup and restore preserve connections while removing leases and stale writes', t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  h.app.store.stage(user, { command: 'stock' });
  const env = { DATA_KEY: h.app.store.key.toString('base64'), DATA_DIR: h.dir, RESTORE_PARENT: h.dir };
  const run = (...args) => spawnSync(process.execPath, ['src/recovery.js', ...args], { encoding: 'utf8', env });
  const backup = run('backup', h.dir);
  assert.equal(backup.status, 0, backup.stderr);
  const file = backup.stdout.trim().replace('Verified backup: ', '');
  const restored = run('restore', file);
  assert.equal(restored.status, 0, restored.stderr);
  const dir = restored.stdout.trim().replace('Verified restore directory: ', '');
  const database = new Store(dir, env.DATA_KEY);
  try {
    assert.equal(database.get('sellerShop:' + shopA).owner, user);
    assert.equal(database.db.prepare('SELECT COUNT(*) n FROM actions').get().n, 0);
    assert.equal(database.acquire(), true);
  } finally { database.close(); }
  const wrong = spawnSync(process.execPath, ['src/recovery.js', 'restore', file], {
    encoding: 'utf8', env: { ...env, DATA_KEY: randomBytes(32).toString('base64') }
  });
  assert.notEqual(wrong.status, 0);
});

test('seller product images are queued with shop labels and retried after WhatsApp failure', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  const enabled = Date.now() - 60000;
  const jid = '2348111111111@s.whatsapp.net';
  h.app.store.set('sellerAlertShops', [shopA]);
  h.app.store.set('sellerAlert:' + shopA, { jid, cursor: enabled });
  h.setHandler(url => url.pathname === '/orders'
    ? Response.json({ orders: [{ id: orderId, shopId: shopA, number: '123', createdAt: new Date(enabled + 1000).toISOString() }] })
    : Response.json({ orderId, items: [item(shopA, { product: { name: 'Glass', sellerSku: 'GLASS', imageUrl: 'https://ng.jumia.is/image.jpg' } })] }));
  await h.app.scanSellerAlerts();
  assert.equal(h.app.store.get('whatsappPhotoQueue')[0].jid, jid);
  h.app.wa.sendPhoto = async () => { throw Error('offline'); };
  await h.app.deliverOrderPhotos();
  assert.equal(h.app.store.get('whatsappPhotoQueue')[0].attempts, 1);
  let photo;
  h.app.wa.sendPhoto = async (url, caption, destination) => { photo = { url, caption, destination }; };
  await h.app.deliverOrderPhotos();
  assert.equal(photo.destination, jid);
  assert.match(photo.caption, /Shop A.*Glass.*GLASS/);
  assert.deepEqual(h.app.store.get('whatsappPhotoQueue'), []);
});

test('Ready to Ship requires the current selected package and submits only once', async t => {
  const h = harness(t); let writes = 0;
  const state = { id: randomUUID(), chat: user, order: orderId, expires: Date.now() + 60000,
    step: 'confirmReady', ids: [itemId], number: 'TRACK' };
  h.app.fulfillmentSessions.set(user, state);
  const client = { items: async () => ({ items: [item(shopA, { trackingNumber: 'TRACK' })] }),
    request: async (path, options) => {
      writes++;
      assert.equal(path, '/orders/ready-to-ship');
      assert.equal(options.body.orderItemIds[0], itemId);
      return { success: { packages: [{ orderItems: [itemId], trackingNumber: 'TRACK' }] } };
    } };
  await h.app.handleFulfillment(user, 'submitReady:' + state.id, undefined, { api: client });
  await h.app.handleFulfillment(user, 'submitReady:' + state.id, undefined, { api: client });
  assert.equal(writes, 1);
  assert.match(textReplies(h), /Ready to Ship/);
  const stale = { ...state, id: randomUUID() };
  h.app.fulfillmentSessions.set(user, stale);
  client.items = async () => ({ items: [item(shopA, { status: 'CANCELED', trackingNumber: 'TRACK' })] });
  await assert.rejects(h.app.handleFulfillment(user, 'submitReady:' + stale.id, undefined, { api: client }), /status changed/);
  assert.equal(writes, 1);
});

 test('WhatsApp owner commands remain responsive with Telegram enabled', async t => {
  const h = harness(t);
  const help = await h.app.wa.handle(h.app.c.ownerPhone, '!j help');
  assert.match(help, /Jumia WhatsApp controls/);
  let requested;
  h.app.api.variation = async sku => {
    requested = sku;
    return { product: { name: 'iPhone 12 Back Glass' }, variation: {
      id: itemId, sellerSku: sku, businessClients: []
    } };
  };
  const product = await h.app.wa.handle(h.app.c.ownerPhone, '!j product IPHONE12-BACK-GLASS-BLACK');
  assert.equal(requested, 'IPHONE12-BACK-GLASS-BLACK');
  assert.match(product, /IPHONE12-BACK-GLASS-BLACK/);
});

test('seller Dashboard exits an active product form and opens the connected shop', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  h.app.sellerTools.flows.set(user,{kind:'catalogInput',expires:Date.now()+600000});
  await h.dispatch([{action:'home:menu'}]);
  assert.match(textReplies(h),/Shop A/);assert.doesNotMatch(textReplies(h),/Unknown shop action|Enter a value/);
  assert.equal(h.app.sellerTools.flows.has(user),false);
});
test('seller WhatsApp alert button routes to alert settings', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  await h.dispatch([{action:'seller:alerts:'+shopA}]);
  assert.doesNotMatch(textReplies(h),/Unknown shop action/);assert.match(textReplies(h),/WhatsApp/);
});

test('shop order discovery persists alerts while WhatsApp is offline and delivers after recovery', async t => {
  const h=harness(t);h.connect(shopA,'Shop A');
  const enabled=Date.now()-60000, jid='2348111111111@s.whatsapp.net';
  h.app.store.set('sellerAlertShops',[shopA]);
  h.app.store.set('sellerAlert:'+shopA,{jid,cursor:enabled});
  h.setHandler(url=>url.pathname==='/orders'
    ? Response.json({orders:[{id:orderId,shopId:shopA,number:'123',createdAt:new Date(enabled+1000).toISOString()}]})
    : Response.json({orderId,items:[item()]}));
  h.app.wa.online=false;
  await h.app.scanSellerAlerts();
  assert.equal(h.sent.length,0);
  assert.equal(h.app.store.notificationStats().pending,1);
  assert.ok(h.app.store.get('sellerAlert:'+shopA).cursor>enabled);
  h.app.wa.online=true;await h.app.deliverSellerNotifications();
  assert.equal(h.sent.length,1);assert.equal(h.sent[0].jid,jid);
  await h.app.scanSellerAlerts();assert.equal(h.sent.length,1);
});

test('queued alerts are cancelled when a shop changes owner or destination before delivery', async t => {
  const h=harness(t);h.connect(shopA,'Shop A');
  const jid='2348111111111@s.whatsapp.net';
  h.app.store.set('sellerAlert:'+shopA,{jid,cursor:Date.now()});
  h.app.store.queueNotification('owner-change',shopA,{owner:other,jid,text:'private order'});
  h.app.store.queueNotification('recipient-change',shopA,{owner:user,jid:'wrong@s.whatsapp.net',text:'private order'});
  await h.app.deliverSellerNotifications();
  assert.equal(h.sent.length,0);assert.equal(h.app.store.notificationStats().cancelled,2);
});

test('failed shop delivery stays durable without blocking a different shop', async t => {
  const h=harness(t);h.connect(shopA,'Shop A');h.connect(shopB,'Shop B',other);
  for (const [id,who,jid] of [[shopA,user,'one@s.whatsapp.net'],[shopB,other,'two@s.whatsapp.net']]) {
    h.app.store.set('sellerAlert:'+id,{jid,cursor:Date.now()});
    h.app.store.queueNotification(id,id,{owner:who,jid,text:id});
  }
  h.app.wa.send=async(text,jid)=>{if(jid.startsWith('one'))throw Error('offline');h.sent.push({text,jid});};
  await h.app.deliverSellerNotifications();
  assert.equal(h.sent.length,1);assert.equal(h.sent[0].jid,'two@s.whatsapp.net');
  assert.equal(h.app.store.notificationStats().pending,1);assert.equal(h.app.store.notificationStats().sent,1);
});

test('shipping queues use the updated-date window and paginate with user-bound links', async t => {
  const h=harness(t);h.connect(shopA,'Shop A');
  const orders=Array.from({length:12},(_,i)=>({id:'aaaaaaa'+i.toString(16)+'-1111-1111-1111-111111111111',shopId:shopA,number:String(i),status:'SHIPPED'}));
  h.setHandler(url=>{
    assert.equal(url.searchParams.get('status'),'SHIPPED');
    assert.ok(!(url.searchParams.has('updatedAfter')&&url.searchParams.has('createdAfter')));
    return Response.json({orders});
  });
  await h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':SHIPPED');
  const body=h.replies.at(-1).body;
  assert.match(body.text,/89 days/);assert.equal(body.reply_markup.inline_keyboard.flat().filter(b=>b.callback_data.startsWith('seller:item:')).length,10);
  const next=body.reply_markup.inline_keyboard.flat().find(b=>b.text==='Next page').callback_data;
  await h.app.sellerDashboard(other,other,next);
  assert.match(h.replies.at(-1).body.text,/expired/);
  await h.app.sellerDashboard(user,user,next);
  assert.match(h.replies.at(-1).body.text,/Page 2/);
  assert.equal(h.replies.at(-1).body.reply_markup.inline_keyboard.flat().filter(b=>b.callback_data.startsWith('seller:item:')).length,2);
  const refresh=h.replies.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.text==='Refresh orders').callback_data;
  await h.app.sellerDashboard(user,user,refresh);assert.match(h.replies.at(-1).body.text,/Page 2/);
  assert.equal(h.replies.at(-1).body.reply_markup.inline_keyboard.flat().filter(b=>b.callback_data.startsWith('seller:item:')).length,2);
});

test('opening and refreshing an order edits its details without resending photos; the photo button is access scoped',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.setHandler(url=>url.pathname==='/orders'?Response.json({orders:[{id:orderId,number:'PHOTOS',shopId:shopA,status:'PENDING'}]}):Response.json({orderId,items:[item(shopA,{product:{name:'Phone glass',imageUrl:'https://ng.jumia.is/photo.jpg'}})]}));
  await h.app.processTelegramUpdate(menuCallback('seller:orders:'+shopA+':PENDING'));
  let keys=h.replies.filter(r=>r.method==='editMessageText').at(-1).body.reply_markup.inline_keyboard.flat();
  await h.app.processTelegramUpdate(menuCallback(keys.find(b=>b.callback_data.startsWith('seller:item:')).callback_data,70,2));
  keys=h.replies.filter(r=>r.method==='editMessageText').at(-1).body.reply_markup.inline_keyboard.flat();
  await h.app.processTelegramUpdate(menuCallback(keys.find(b=>b.text.includes('Refresh shipment')).callback_data,70,3));
  assert.equal(h.replies.filter(r=>r.method==='sendPhoto').length,0);
  const photos=keys.find(b=>b.text==='🖼 Product photos').callback_data;
  await h.app.processTelegramUpdate(menuCallback(photos,80,4,other));assert.equal(h.replies.filter(r=>r.method==='sendPhoto').length,0);
  await h.app.processTelegramUpdate(menuCallback(photos,70,5));assert.equal(h.replies.filter(r=>r.method==='sendPhoto').length,1);
});

test('shipment transitions reach both channels automatically without a follow button', async t => {
  const h=harness(t);h.connect(shopA,'Shop A');let status='SHIPPED';
  const jid='2348111111111@s.whatsapp.net';h.app.store.set('sellerAlert:'+shopA,{jid,cursor:Date.now()});
  h.setHandler(url=>url.pathname==='/orders' ? Response.json({orders:[{id:orderId,number:'123',shopId:shopA,status}]}) : Response.json({orderId,items:[item(shopA,{status,trackingNumber:'TRACK-123'})]}));
  await h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':SHIPPED');
  const action=h.replies.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.callback_data.startsWith('seller:item:')).callback_data;
  await h.app.sellerDashboard(user,user,action);
  assert.match(h.replies.at(-1).body.text,/TRACK-123/);
  assert.ok(!h.replies.at(-1).body.reply_markup.inline_keyboard.flat().some(b=>/Follow|Stop shipment/.test(b.text)));
  assert.match(h.replies.at(-1).body.text,/updates: automatic/);
  await h.app.deliverTelegramReplies();await h.app.deliverSellerNotifications();
  const initial=h.sent.length;
  status='DELIVERED';await h.app.scanShipmentWatches();
  assert.equal(h.app.store.notificationStats().pending,1);
  await h.app.deliverSellerNotifications();await h.app.deliverTelegramReplies();assert.match(h.sent.at(-1).text,/Jumia order update · Shop A/);assert.match(h.sent.at(-1).text,/Delivered/);
  assert.equal(h.sent.length,initial+1);
  assert.equal(h.replies.filter(r=>r.method==='sendMessage').at(-1).body.text,h.sent.at(-1).text);
  await h.app.scanShipmentWatches();assert.equal(h.app.store.notificationStats().pending,undefined);
  await h.app.sellerDashboard(user,user,action);assert.match(h.replies.at(-1).body.text,/Status history observed/);
  await h.app.sellerDashboard(user,user,action.replace('seller:item:','seller:unwatch:'));
  assert.match(h.replies.at(-1).body.text,/updates: automatic/);
});

test('shipment watches stop polling disconnected shops', async t => {
  const h=harness(t);h.app.store.set('shipmentWatches',[{shopId:shopA,orderId,owner:user,expires:Date.now()+100000}]);
  await h.app.scanShipmentWatches();assert.equal(h.calls.length,0);assert.equal(h.app.store.get('shipmentWatches').length,0);
});

test('legacy queued shipment transitions no longer require a watch before sending', async t => {
  const h=harness(t);h.connect(shopA,'Shop A');const jid='2348111111111@s.whatsapp.net';
  h.app.store.set('sellerAlert:'+shopA,{jid,cursor:Date.now()});
  h.app.store.queueNotification('shipment-event',shopA,{owner:user,jid,watchOrderId:orderId,text:'Delivered'});
  await h.app.deliverSellerNotifications();
  assert.equal(h.sent.length,1);assert.equal(h.app.store.notificationStats().sent,1);
});

test('mixed-status shipping orders are checked against scoped items and staff cannot follow', async t => {
  const h=harness(t);h.connect(shopA,'Shop A');
  const shop=h.app.store.get('sellerShop:'+shopA);
  h.app.store.set('sellerShop:'+shopA,{...shop,staff:{[other]:'viewer'}});
  h.app.store.set('sellerMembership:'+other,['sellerShop:'+shopA]);
  h.setHandler(url=>url.pathname==='/orders'
    ? Response.json({orders:[{id:orderId,number:'123',shopId:shopA,status:'PENDING',hasMultipleStatus:true}]})
    : Response.json({orderId,items:[item(shopA,{status:'SHIPPED',trackingNumber:'TRACK'})]}));
  await h.app.sellerDashboard(other,other,'seller:orders:'+shopA+':SHIPPED');
  const action=h.replies.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.callback_data.startsWith('seller:item:')).callback_data;
  await h.app.sellerDashboard(other,other,action);
  const buttons=h.replies.at(-1).body.reply_markup.inline_keyboard.flat();
  assert.ok(buttons.some(b=>b.text.includes('Refresh shipment')));
  assert.ok(!buttons.some(b=>b.text.includes('Follow on WhatsApp')));
  await h.app.sellerDashboard(other,other,action.replace('seller:item:','seller:watch:'));
  assert.match(h.replies.at(-1).body.text,/Only the shop owner/);
});

test('failed dashboard replies persist and retry without replaying the incoming action',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.failTelegram();
  await h.dispatch([{text:'/start'}]);
  const row=h.app.store.db.prepare('SELECT state FROM telegram_jobs').get();assert.equal(row.state,'done');
  assert.equal(h.app.store.db.prepare('SELECT COUNT(*) n FROM telegram_replies').get().n,1);
  h.recoverTelegram();h.app.store.db.prepare('UPDATE telegram_replies SET available=0').run();
  await h.app.deliverTelegramReplies();assert.match(textReplies(h),/Seller Dashboard/);
  assert.equal(h.app.store.db.prepare('SELECT COUNT(*) n FROM telegram_replies').get().n,0);
});
test('restart marks interrupted jobs for review without repeating a possible write',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.app.store.receiveUpdate({update_id:999,message:{text:'/confirm old',chat:{id:user,type:'private'},from:{id:user}}},user);
  h.app.store.updateState(999,'running');
  await h.dispatch([]);
  assert.equal(h.app.store.db.prepare('SELECT state FROM telegram_jobs WHERE id=999').get().state,'review');
  assert.match(textReplies(h),/server restarted/);assert.equal(h.calls.length,0);
});
test('order discovery recovers a two-week outage using the persisted cursor',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const cursor=Date.now()-14*86400000;
  h.app.store.set('sellerAlertShops',[shopA]);h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net',cursor});
  let oldWindowChecked=false;
  h.setHandler(url=>{if(url.pathname==='/shops')return Response.json({shops:[]});if(url.searchParams.has('updatedAfter')){assert.ok(Date.parse(url.searchParams.get('updatedAfter').replace(' ','T')+'+01:00')<Date.now()-13*86400000);assert.equal(url.searchParams.has('createdAfter'),false);oldWindowChecked=true;}else assert.ok(url.searchParams.has('createdAfter')||['PENDING','READY_TO_SHIP'].includes(url.searchParams.get('status')));return Response.json({orders:[]});});
  await h.app.scanSellerAlerts();assert.ok(h.app.store.get('sellerAlert:'+shopA).cursor>cursor);assert.ok(oldWindowChecked);
});

test('pending orders include the documented shopIds array and item-level status without a summary status',async t=>{
  const h=harness(t);h.connect(shopA,'Glorious Emporium');
  h.setHandler(url=>url.pathname==='/orders'
    ?Response.json({orders:[{id:orderId,number:'1357419726',shopIds:[shopA],createdAt:new Date().toISOString()}]})
    :Response.json({orderId,items:[item(shopA,{status:'PENDING'})]}));
  await h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':PENDING');
  assert.doesNotMatch(textReplies(h),/No shop-verified orders/);
  const button=h.replies.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.text.includes('1357419726'));
  assert.ok(button);await h.app.sellerDashboard(user,user,button.callback_data);assert.match(textReplies(h),/GLASS/);
});
test('array-based pending summaries cannot admit another shop through mismatched items',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.setHandler(url=>url.pathname==='/orders'?Response.json({orders:[{id:orderId,number:'foreign',shopIds:[shopA]}]}):Response.json({orderId,items:[item(shopB)]}));
  await assert.rejects(h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':PENDING'),/shop/i);
});

test('staff revoked while a Jumia write is queued cannot submit it later',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const shop={...h.app.store.get('sellerShop:'+shopA),staff:{[other]:'packing'}};
  h.app.store.set('sellerShop:'+shopA,shop);
  const api=h.app.sellerShopApi(shop,other);let release,queued;const waiting=new Promise(resolve=>{queued=resolve;});
  api.limited=async fn=>{queued();await new Promise(resolve=>{release=resolve;});return fn();};
  const request=api.request('/orders/ready-to-ship',{method:'POST',body:{orderItemIds:[itemId]}});
  const rejected=assert.rejects(request,/revoked/);await waiting;
  h.app.store.set('sellerShop:'+shopA,{...shop,staff:{}});release();await rejected;
  assert.equal(h.calls.length,0);
});
test('credential intake deletes secrets before persistence and never stores the original message',async t=>{
  const h=harness(t);
  await h.dispatch([{text:'/credentials private-client private-refresh-token'}]);
  const row=h.app.store.db.prepare('SELECT body FROM telegram_jobs').get();
  assert.doesNotMatch(h.app.store.unseal(row.body),/private-client|private-refresh-token/);
  assert.ok(h.replies.some(entry=>entry.method==='deleteMessage'));
});

test('a feed accepted before a crash is recovered from the ledger without submitting it again',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  const operation=h.app.store.beginWrite({at:Date.now(),account:user,shopId:shopA,path:'/feeds/products/stock',payload:{products:[{sellerSku:'GLASS',id:itemId,stock:7}]}});
  h.app.store.endWrite(operation,'accepted',{feedId});
  await h.app.recoverWriteFeeds();await h.app.recoverWriteFeeds();
  assert.equal(h.app.store.get('toolFeed:'+feedId).target,7);
  assert.equal(h.app.store.db.prepare('SELECT state FROM write_operations WHERE id=?').get(operation).state,'tracked');
  assert.equal(h.calls.length,0);
});

test('pending order queues offer bulk selection to owners but not viewers',async t=>{
 const h=harness(t);h.connect(shopA,'Shop A');h.setHandler(()=>Response.json({orders:[{id:orderId,number:'123',shopId:shopA,status:'PENDING'}]}));
 await h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':PENDING');
 assert.ok(h.replies.at(-1).body.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='bulk:start:'+shopA));
 h.app.store.set('sellerShop:'+shopA,{...h.app.store.get('sellerShop:'+shopA),staff:{[other]:'viewer'}});h.app.store.set('sellerMembership:'+other,['sellerShop:'+shopA]);
 await h.app.sellerDashboard(other,other,'seller:orders:'+shopA+':PENDING');
 assert.ok(!h.replies.at(-1).body.reply_markup.inline_keyboard.flat().some(b=>b.callback_data.startsWith('bulk:')));
});

test('WhatsApp requests distinguish old challenges, cooldowns and explicit resends', async t => {
  const h = harness(t); h.connect(shopA, 'Shop A');
  assert.equal((await h.app.configureAccountAlerts(user,user,'alertSet','2348111111111')).status,'sent');
  assert.equal((await h.app.configureAccountAlerts(user,user,'alertSet','2348111111111')).status,'existing');
  assert.equal((await h.app.configureAccountAlerts(user,user,'alertSet','2348222222222')).status,'cooldown');
  assert.equal(h.sent.length,1);
  assert.equal((await h.app.configureAccountAlerts(user,user,'alertResend','2348111111111')).status,'existing');
  h.app.store.set('sellerAlertCodeLimits',{});
  assert.equal((await h.app.configureAccountAlerts(user,user,'alertResend','2348111111111')).status,'sent');
  assert.equal(h.sent.length,2);
});

test('failed WhatsApp sends do not create a challenge or replace the verified number', async t => {
  const h = harness(t); h.connect(shopA,'Shop A');
  const key='sellerAlert:account:'+user;
  h.app.store.set(key,{jid:'2348111111111@s.whatsapp.net',cursor:1});
  h.app.wa.send=async()=>{throw Error('offline');};
  assert.equal((await h.app.configureAccountAlerts(user,user,'alertSet','2348222222222')).status,'send-failed');
  assert.equal(h.app.store.get(key).challenge,undefined);
  assert.equal(h.app.store.get(key).jid,'2348111111111@s.whatsapp.net');
});

test('verified owner WhatsApp links legacy shops and automatic tracking repairs existing connections', async t => {
  const h=harness(t); h.connect(shopA,'Legacy shop',owner);
  const shopKey='sellerShop:'+shopA;
  h.app.store.set(shopKey,{...h.app.store.get(shopKey),legacy:true});
  await h.app.configureAccountAlerts(owner,owner,'alertSet','2348111111111');
  const code=h.sent[0].text.match(/\b\d{6}\b/)[0];
  await h.app.configureAccountAlerts(owner,owner,'alertVerify',code);
  assert.equal(h.app.store.get('sellerAlert:'+shopA).jid,'2348111111111@s.whatsapp.net');
  assert.ok(!h.app.store.get('sellerAlertShops').includes(shopA),'legacy order monitor must not be duplicated');
  h.app.store.remove('sellerAlert:'+shopA); // Existing deployment before this repair.
  let status='READY_TO_SHIP';
  h.setHandler(url=>{
    assert.equal(url.pathname,'/orders/items');
    return Response.json({orderId,items:[{id:itemId,shopId:shopA,status,trackingNumber:'DS-TEST',product:{name:'Glass'}}]});
  });
  h.app.sellerOrderLinks.set('watch-test',{user:owner,shopId:shopA,orderId,number:'123',expires:Date.now()+60000});
  await h.app.sellerDashboard(owner,owner,'seller:watch:watch-test');
  assert.equal(h.app.store.get('shipmentWatches').length,0);
  assert.match(textReplies(h),/updates: automatic/);
  status='SHIPPED';
  await h.app.scanShipmentWatches();
  await h.app.deliverSellerNotifications();
  assert.ok(h.sent.some(s=>s.jid==='2348111111111@s.whatsapp.net'&&/Jumia order update.*Legacy shop/s.test(s.text)));
  await h.app.configureAccountAlerts(owner,owner,'alertSet','off');
  assert.equal(h.app.store.get('sellerAlert:'+shopA),undefined);
  status='DELIVERED'; const before=h.sent.length;
  await h.app.scanShipmentWatches();await h.app.deliverSellerNotifications();
  assert.equal(h.sent.length,before);
});

test('pending order discovery works before WhatsApp setup and catches orders older than verification', async t => {
  const h=harness(t);h.connect(shopA,'Shop A');
  const queries=[];
  h.setHandler(url=>{
    if(url.pathname==='/shops')return Response.json({shops:[]});
    if(url.pathname==='/orders'){queries.push(url.searchParams);return Response.json({orders:[{id:orderId,number:'MISSED-1',shopIds:[shopA],createdAt:new Date(Date.now()-86400000).toISOString()}]});}
    return Response.json({orderId,items:[item()]});
  });
  await h.app.scanSellerAlerts();
  await h.app.deliverTelegramReplies();
  assert.match(textReplies(h),/New Jumia order · Shop A\nOrder MISSED-1/);
  assert.equal(h.sent.length,0);
  assert.ok(h.app.store.get('sellerOrderDiscovery:'+shopA).cursor);
  // Linking later must recover WhatsApp independently without duplicating Telegram.
  await h.app.configureAccountAlerts(user,user,'alertSet','2348111111111');
  const code=h.sent[0].text.match(/\b\d{6}\b/)[0];
  await h.app.configureAccountAlerts(user,user,'alertVerify',code);
  const discovery=h.app.store.get('sellerOrderDiscovery:'+shopA);
  h.app.store.set('sellerOrderDiscovery:'+shopA,{...discovery,reconciledAt:1});
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.equal(h.sent.filter(s=>s.text.includes('MISSED-1')).length,1);
  assert.equal(h.replies.filter(r=>r.method==='sendMessage'&&r.body.text.includes('MISSED-1')).length,1);
  assert.ok(queries.some(q=>q.get('status')==='PENDING'));
  assert.ok(queries.some(q=>q.has('updatedAfter')));
  assert.ok(queries.some(q=>q.has('createdAfter')));
  assert.ok(queries.every(q=>!(q.has('updatedAfter')&&q.has('createdAfter'))));
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.equal(h.sent.filter(s=>s.text.includes('MISSED-1')).length,1);
});

test('WhatsApp outage does not block Telegram order alerts and failed item lookup retries', async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net',cursor:Date.now()});
  let broken=true;
  h.setHandler(url=>{
    if(url.pathname==='/shops')return Response.json({shops:[]});
    if(url.pathname==='/orders')return Response.json({orders:[{id:orderId,shopIds:[shopA],number:'RECOVERED'}]});
    return broken?Response.json({message:'not ready'},{status:400}):Response.json({orderId,items:[item()]});
  });
  h.app.wa.online=false;
  await h.app.scanSellerAlerts();
  assert.equal(h.app.store.get('sellerOrderDiscovery:'+shopA),undefined);
  broken=false;
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.match(textReplies(h),/RECOVERED/);
  assert.equal(h.sent.length,0);
  h.app.wa.online=true;await h.app.deliverSellerNotifications();
  assert.equal(h.sent.filter(s=>s.text.includes('RECOVERED')).length,1);
});

test('recovery catches recent ready-to-ship orders missed before verification even after cursor advances', async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net',enabledAt:Date.now(),cursor:Date.now()});
  h.app.store.set('sellerOrderDiscovery:'+shopA,{cursor:Date.now(),startedAt:Date.now(),reconciledAt:1});
  const queries=[];
  h.setHandler(url=>{
    if(url.pathname==='/shops')return Response.json({shops:[]});
    if(url.pathname==='/orders'){
      queries.push(url.searchParams);
      // Jumia's updated window has already moved past this order.
      return Response.json({orders:url.searchParams.has('createdAfter')?[{id:orderId,number:'MISSED-READY',shopIds:[shopA],createdAt:new Date(Date.now()-86400000).toISOString()}]:[]});
    }
    return Response.json({orderId,items:[item(shopA,{status:'READY_TO_SHIP'})]});
  });
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.match(textReplies(h),/MISSED-READY/);
  assert.match(textReplies(h),/Status: READY_TO_SHIP/);
  assert.equal(h.sent.filter(s=>s.text.includes('MISSED-READY')).length,1);
  h.app.store.set('sellerOrderDiscovery:'+shopA,{...h.app.store.get('sellerOrderDiscovery:'+shopA),reconciledAt:1});
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.equal(h.sent.filter(s=>s.text.includes('MISSED-READY')).length,1);
  assert.equal(h.replies.filter(r=>r.method==='sendMessage'&&r.body.text.includes('MISSED-READY')).length,1);
  assert.ok(queries.every(q=>!(q.has('updatedAfter')&&q.has('createdAfter'))));
});

test('a failed updated-date query does not block created-date recovery and scan failure is visible', async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');h.connect(shopB,'Private shop',other);
  h.setHandler(url=>{
    if(url.pathname==='/shops')return Response.json({shops:[]});
    if(url.pathname==='/orders')return url.searchParams.has('updatedAfter')?Response.json({}, {status:400}):Response.json({orders:[{id:orderId,number:'CREATED-RECOVERY',shopIds:[shopA]}]});
    return Response.json({orderId,items:[item()]});
  });
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.match(textReplies(h),/CREATED-RECOVERY/);
  assert.equal(h.app.store.get('sellerOrderDiscovery:'+shopA),undefined);
  await h.dispatch([{text:'/alert_status'}]);
  assert.match(textReplies(h),/Scan result: 1 failure\(s\), HTTP_400/);
  assert.match(textReplies(h),/WhatsApp destination: Not linked/);
  assert.doesNotMatch(textReplies(h),/Private shop/);
});

test('catch-up recovers old statuses as free updates while large new-order alerts still split',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  let status='CANCELED';
  h.setHandler(url=>{
    if(url.pathname==='/shops')return Response.json({shops:[]});
    if(url.pathname==='/orders')return Response.json({orders:[{id:orderId,number:'BULKY',shopIds:[shopA],createdAt:new Date(Date.now()-86400000).toISOString()}]});
    return Response.json({orderId,items:[item(shopA,{status,product:{name:'Glass '.repeat(1000)}})]});
  });
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.match(textReplies(h),/Order BULKY was cancelled/);
  status='SHIPPED';await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.match(textReplies(h),/Status: Shipped/);
  assert.doesNotMatch(textReplies(h),/New Jumia order/);
  h.replies.length=0;
  status='PENDING';h.setHandler(url=>url.pathname==='/shops'?Response.json({shops:[]}):url.pathname==='/orders'?Response.json({orders:[{id:feedId,number:'NEW-BULKY',shopIds:[shopA],createdAt:new Date().toISOString()}]}):Response.json({orderId:feedId,items:[item(shopA,{status,product:{name:'Glass '.repeat(1000)}})]}));
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  const parts=h.replies.filter(r=>r.method==='sendMessage');
  assert.ok(parts.length>1);
  assert.ok(parts.every(part=>Array.from(part.body.text).length<=1800));
  assert.match(parts.map(part=>part.body.text).join(''),/BULKY/);
});

test('current-day pending scan catches a missed order independently of an advanced date cursor',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net',cursor:Date.now()});
  h.app.store.set('sellerOrderDiscovery:'+shopA,{cursor:Date.now(),reconciledAt:Date.now(),recoveryVersion:3});
  h.setHandler(url=>{
    if(url.pathname==='/shops')return Response.json({shops:[]});
    if(url.pathname==='/orders')return Response.json({orders:url.searchParams.get('status')==='PENDING'&&!url.searchParams.has('updatedAfter')&&!url.searchParams.has('createdAfter')?[{id:orderId,number:'1386839726',shopIds:[shopA]}]:[]});
    return Response.json({orderId,items:[item(shopA,{product:{name:'iPhone 14 Pro Max Back Glass',variation:'Purple',sellerSku:'IPHONE14PROMAX-BACK-GLASS-PURPLE'}})]});
  });
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.equal(h.sent.filter(s=>s.text.includes('1386839726')).length,1);
  assert.match(textReplies(h),/1386839726.*PENDING.*Purple/s);
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.equal(h.sent.filter(s=>s.text.includes('1386839726')).length,1);
  assert.equal(h.replies.filter(r=>r.method==='sendMessage'&&r.body.text.includes('1386839726')).length,1);
});

test('default order view combines all active statuses and exposes delivered failed cancelled filters',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  const statuses=['PENDING','READY_TO_SHIP','SHIPPED','DELIVERED'];
  const orders=statuses.map((status,i)=>({id:'aaaaaaa'+i+'-1111-1111-1111-111111111111',number:'ACTIVE-'+i,shopId:shopA,status}));
  h.setHandler(url=>{
    if(url.pathname==='/orders'){
      assert.ok(['PENDING','READY_TO_SHIP','SHIPPED','PENDING,READY_TO_SHIP,SHIPPED'].includes(url.searchParams.get('status')));
      return Response.json({orders});
    }
    const order=orders.find(o=>o.id===url.searchParams.get('orderId'));
    return Response.json({orderId:order.id,items:[item(shopA,{status:order.status})]});
  });
  await h.app.sellerDashboard(user,user,'seller:orders:'+shopA);
  const body=h.replies.at(-1).body,buttons=body.reply_markup.inline_keyboard.flat();
  const listings=buttons.filter(b=>b.callback_data.startsWith('seller:item:'));
  assert.equal(listings.length,3);assert.match(body.text,/Active orders/);
  assert.ok(listings.some(b=>b.text.includes('Pending')));
  assert.ok(listings.some(b=>b.text.includes('Ready to ship')));
  assert.ok(listings.some(b=>b.text.includes('Shipped')));
  for(const status of ['DELIVERED','FAILED','CANCELED'])assert.ok(buttons.some(b=>b.callback_data==='seller:orders:'+shopA+':'+status));
  assert.ok(buttons.every(b=>Buffer.byteLength(b.callback_data)<=64));
});

test('an order found by alert reconciliation also appears in Pending, Active and bulk selection when dated searches miss it',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  h.app.store.set('sellerAlert:'+shopA,{jid:'2348111111111@s.whatsapp.net'});
  h.setHandler(url=>{
    if(url.pathname==='/shops')return Response.json({shops:[]});
    if(url.pathname==='/orders')return Response.json({orders:url.searchParams.get('status')==='PENDING'&&!url.searchParams.has('updatedAfter')&&!url.searchParams.has('createdAfter')?[{id:orderId,number:'1735528726',shopIds:[shopA]}]:[]});
    return Response.json({orderId,items:[item()]});
  });
  await h.app.scanSellerAlerts();await h.app.deliverTelegramReplies();
  assert.equal(h.sent.filter(row=>row.text?.includes('1735528726')).length,1);
  for(const filter of ['PENDING','ACTIVE']){
    await h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':'+filter);
    const body=h.replies.at(-1).body;
    assert.ok(body.reply_markup.inline_keyboard.flat().some(b=>b.text.includes('1735528726')),filter+' must include the alerted order');
    assert.doesNotMatch(body.text,/No matching orders/);
  }
  await h.dispatch([{action:'bulk:start:'+shopA}]);
  assert.match(h.replies.at(-1).body.text,/1 of 1 orders selected/);
  assert.equal(h.calls.filter(row=>row.options.method&&row.options.method!=='GET').length,0,'selecting is read-only');
});

test('older order history and refresh preserve the status and date window with no bulk scope mismatch',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');const queries=[];
  h.setHandler(url=>{queries.push(url.searchParams);return Response.json({orders:[]});});
  await h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':CANCELED');
  const initial=queries.find(q=>q.has('updatedAfter'));queries.length=0;
  let body=h.replies.at(-1).body;
  const older=body.reply_markup.inline_keyboard.flat().find(b=>b.text==='Older orders').callback_data;
  await h.app.sellerDashboard(other,other,older);
  assert.match(h.replies.at(-1).body.text,/expired/);
  await h.app.sellerDashboard(user,user,older);
  body=h.replies.at(-1).body;
  assert.match(body.text,/Cancelled/);assert.ok(body.reply_markup.inline_keyboard.flat().some(b=>b.text==='Newer orders'));
  assert.equal(queries.length,1,'historical page must not include current or created-date searches');
  assert.equal(queries[0].get('status'),'CANCELED');
  const parse=value=>Date.parse(value.replace(' ','T')+'+01:00');
  assert.equal(parse(queries[0].get('updatedBefore')),parse(initial.get('updatedAfter'))-1000);
  const refresh=body.reply_markup.inline_keyboard.flat().find(b=>b.text==='Refresh orders').callback_data;
  await h.app.sellerDashboard(user,user,refresh);
  assert.equal(queries[1].get('updatedBefore'),queries[0].get('updatedBefore'));
  assert.equal(queries[1].get('updatedAfter'),queries[0].get('updatedAfter'));
  assert.equal(queries[1].get('status'),'CANCELED');
  const delivered=h.replies.at(-1).body.reply_markup.inline_keyboard.flat().find(b=>b.text==='Delivered').callback_data;
  await h.app.sellerDashboard(user,user,delivered);
  assert.equal(queries[2].get('updatedBefore'),queries[0].get('updatedBefore'));
  assert.equal(queries[2].get('updatedAfter'),queries[0].get('updatedAfter'));
  assert.equal(queries[2].get('status'),'DELIVERED');
  assert.match(h.replies.at(-1).body.text,/Updated during \d{2} [A-Za-z]{3} \d{4}/);
});

test('current queues reconcile created-only orders, deduplicate searches and reject wrong shops or current statuses',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  for(const status of ['PENDING','READY_TO_SHIP','SHIPPED']){
    const rows=[
      {id:orderId,number:'CREATED-'+status,shopIds:[shopA]},
      {id:randomUUID(),number:'FOREIGN',shopIds:[shopB]},
      {id:randomUUID(),number:'STALE',shopIds:[shopA]}
    ];
    h.setHandler(url=>{
      if(url.pathname==='/orders')return Response.json({orders:url.searchParams.has('createdAfter')?rows:[]});
      const id=url.searchParams.get('orderId');
      return Response.json({orderId:id,items:[item(shopA,{status:id===orderId?status:'DELIVERED'})]});
    });
    for(const filter of [status,'ACTIVE']){
      await h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':'+filter);
      const buttons=h.replies.at(-1).body.reply_markup.inline_keyboard.flat().filter(b=>b.callback_data.startsWith('seller:item:'));
      assert.equal(buttons.length,1);assert.match(buttons[0].text,/CREATED-/);
    }
  }
});

test('current order pages retain reconciliation after time passes and show duplicate-free API pagination',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');
  const rows=Array.from({length:12},(_,i)=>({id:randomUUID(),number:'PAGE-'+i,shopId:shopA,status:'PENDING'}));
  h.setHandler(url=>{
    if(url.searchParams.has('createdAfter')||url.searchParams.has('updatedAfter'))return Response.json({orders:[]});
    return url.searchParams.has('token')?Response.json({orders:[rows[5],...rows.slice(6)]}):Response.json({orders:rows.slice(0,6),nextToken:'second-page'});
  });
  await h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':PENDING');
  const first=h.replies.at(-1).body.reply_markup.inline_keyboard.flat();
  const next=first.find(b=>b.text==='Next page').callback_data;
  assert.equal(first.filter(b=>b.callback_data.startsWith('seller:item:')).length,10);
  await new Promise(resolve=>setTimeout(resolve,1100));
  await h.app.sellerDashboard(user,user,next);
  const second=h.replies.at(-1).body;
  assert.match(second.text,/Current queue/);
  assert.deepEqual(second.reply_markup.inline_keyboard.flat().filter(b=>b.callback_data.startsWith('seller:item:')).map(b=>b.text),['Order PAGE-10 · Pending','Order PAGE-11 · Pending']);
});

test('failed order searches show partial results or an unavailable state instead of a false empty queue',async t=>{
  const h=harness(t);h.connect(shopA,'Shop A');let allFail=false;
  h.setHandler(url=>{
    if(url.pathname==='/orders')return allFail||url.searchParams.has('updatedAfter')?Response.json({}, {status:403}):Response.json({orders:[{id:orderId,number:'RECOVERED',shopId:shopA,status:'PENDING'}]});
    return Response.json({orderId,items:[item()]});
  });
  await h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':PENDING');
  let body=h.replies.at(-1).body;
  assert.match(body.text,/may be incomplete/);assert.ok(body.reply_markup.inline_keyboard.flat().some(b=>b.text.includes('RECOVERED')));
  assert.ok(!body.reply_markup.inline_keyboard.flat().some(b=>b.callback_data.startsWith('bulk:start:')));
  await h.dispatch([{action:'bulk:start:'+shopA}]);
  assert.ok(!h.replies.at(-1).body.text.includes('orders selected'),'incomplete bulk scan must not stage a batch');
  assert.equal(h.calls.filter(row=>row.options.method&&row.options.method!=='GET').length,0);
  allFail=true;await h.app.sellerDashboard(user,user,'seller:orders:'+shopA+':PENDING');body=h.replies.at(-1).body;
  assert.match(body.text,/could not be fully checked/);assert.doesNotMatch(body.text,/No matching orders/);
});


test('Telegram records new private users and routes vendor progress only to the platform owner',async t=>{
  const h=harness(t);
  const update=(id,who,text)=>({update_id:id,message:{message_id:id,from:{id:who,first_name:who===user?'Vendor profile':'Account',username:who===user?'vendor_profile':undefined},chat:{id:who,type:'private'},text}});
  await h.app.processTelegramUpdate(update(801,user,'/start'));
  assert.equal(h.app.store.get('vendorProgress:'+user).firstName,'Vendor profile');
  await h.app.processTelegramUpdate(update(802,owner,'/vendors'));
  assert.ok(h.replies.some(r=>/Vendor profile/.test(r.body.text||'')&&String(r.body.chat_id)===owner));
  await h.app.processTelegramUpdate(menuCallback('tools:vendors:user:'+user+':all:0',70,803,other));
  assert.ok(h.replies.some(r=>/Only the bot owner/.test(r.body.text||'')&&String(r.body.chat_id)===other));
  assert.ok(!h.replies.some(r=>/Name: Vendor profile/.test(r.body.text||'')&&String(r.body.chat_id)===other));
  await h.app.processTelegramUpdate(menuCallback('tools:connect',70,804,user));
  assert.equal(h.app.store.get('vendorProgress:'+user).stage,'credentials');
});
