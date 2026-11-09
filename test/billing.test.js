import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {Store} from '../src/store.js';
import {Billing,bundles,freeTrialOrders} from '../src/billing.js';
import {eraseSeller} from '../src/privacy.js';
const owner='100',user='200',other='300',shop='shop-a';
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'billing-')),key=randomBytes(32).toString('base64'),store=new Store(dir,key);
  let now=Date.now();const b=new Billing(store,owner,()=>now);
  b.saveBank(owner,'Test Bank | 0123456789 | Courage Test');b.enable(owner);b.account(user);b.account(other);
  for(const id of [user,other])store.set('billingAccount:'+id,{...b.account(id),trialEligible:false});
  store.set('sellerShop:'+shop,{id:shop,owner:user});store.set('sellerMembership:'+user,['sellerShop:'+shop]);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,b,dir,key,advance:ms=>{now+=ms;},paid:(bundle='bundle',ref='BANK-REAL-0001')=>{const i=b.create(user,bundle);b.report(user,i.id,'CLAIM-123456');b.approve(owner,i.id,ref,i.amount);return i;},queue:(id,channel='Telegram',orderId='order-a',createdAt=new Date(now+1).toISOString())=>{
    store.trackAlert(id,shop,user,channel,'ORDER-'+orderId,Date.now(),{orderId,createdAt});
  }};
}
test('published pricing is exactly NGN20 for one and NGN500 for 30, with bank details required before enabling',t=>{
  assert.deepEqual(bundles.single,{name:'1 order',amount:20,credits:1});assert.equal(bundles.bundle.amount,500);assert.equal(bundles.bundle.credits,30);
  const f=fixture(t);assert.throws(()=>f.b.enable(other),/Only/);assert.throws(()=>f.b.saveBank(other,'Bad'),/Only/);
  f.store.remove('billingSettings');assert.throws(()=>f.b.enable(owner),/bank/);
});

test('free-credit gifts are owner-only, exact, idempotent and never become paid receipts',t=>{
  const f=fixture(t),id=randomUUID();assert.throws(()=>f.b.grantGift(other,user,7,id),/Only/);
  assert.throws(()=>f.b.grantGift(owner,other,7,id),/connected/);assert.throws(()=>f.b.grantGift(owner,user,0,id),/Choose/);
  assert.equal(f.b.grantGift(owner,user,7,id).replayed,false);assert.equal(f.b.grantGift(owner,user,7,id).replayed,true);
  assert.throws(()=>f.b.grantGift(owner,user,8,id),/already/);assert.equal(f.b.balance(user).available,7);
  assert.equal(f.b.account(user).bonus.available,7);assert.equal(f.b.invoices(user).length,0);assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM billing_payments').get().n,0);
});

test('gift reservations refund on terminal failures and consume once across both channels',t=>{
  const f=fixture(t);f.b.grantGift(owner,user,2,randomUUID());f.queue('telegram:bonus');f.queue('whatsapp:bonus','WhatsApp');
  const ticket=f.b.begin('telegram:bonus');f.b.begin('whatsapp:bonus');assert.deepEqual(f.b.account(user).bonus,{available:1,held:1,used:0});
  f.store.updateAlert('telegram:bonus','dead');f.b.releaseIfTerminal('telegram:bonus');assert.equal(f.b.account(user).bonus.held,1);
  f.store.updateAlert('whatsapp:bonus','dead');f.b.releaseIfTerminal('whatsapp:bonus');f.b.releaseIfTerminal('whatsapp:bonus');assert.deepEqual(f.b.account(user).bonus,{available:2,held:0,used:0});
  const retry=f.b.begin('telegram:bonus');f.b.finish(retry);f.b.finish(retry);assert.deepEqual(f.b.account(user).bonus,{available:1,held:0,used:1});assert.equal(f.b.balance(user).used,1);
});

test('trial credits reserve before gifted credits, including the last trial credit and mixed reservations',t=>{
  const f=fixture(t);f.store.set('billingAccount:'+user,{...f.b.account(user),trialEligible:true});f.b.startTrial(user);f.b.grantGift(owner,user,3,randomUUID());
  const tickets=[];for(let i=0;i<20;i++){f.queue('telegram:trial-'+i,'Telegram','trial-'+i);tickets.push(f.b.begin('telegram:trial-'+i));}
  assert.deepEqual(f.b.account(user).bonus,{available:3,held:0,used:0});assert.equal(f.b.trial(user).held,20);
  f.queue('telegram:gift','Telegram','gift');const gift=f.b.begin('telegram:gift');assert.equal(f.b.account(user).bonus.held,1);assert.equal(f.b.trial(user).held,20);
  f.b.finish(gift);f.b.finish(tickets[0]);assert.equal(f.b.trial(user).used,1);assert.equal(f.b.trial(user).held,19);assert.equal(f.b.account(user).bonus.used,1);
});

test('gift credits remain separate from an older paid balance and free gifts can be forfeited on erasure',t=>{
  const f=fixture(t);f.paid();f.queue('telegram:paid');f.b.finish(f.b.begin('telegram:paid'));
  const id=randomUUID();f.b.grantGift(owner,user,5,id);f.queue('telegram:gift','Telegram','gift-order');f.b.finish(f.b.begin('telegram:gift'));
  assert.equal(f.b.account(user).bonus.available,4);assert.equal(f.b.balance(user).available,33);assert.throws(()=>eraseSeller(f.store,user),/still has/);
  f.store.db.prepare('UPDATE billing_credits SET available=4,used=31 WHERE user=?').run(user);eraseSeller(f.store,user);
  assert.equal(f.store.get('billingGift:'+id),undefined);assert.throws(()=>f.b.grantGift(owner,user,5,id),/already processed/);
});

test('image payment claims remain encrypted, scoped and uncredited until exact bank verification',t=>{
  const f=fixture(t),i=f.b.create(user,'bundle'),receipt={type:'photo',fileId:'receipt-photo-0123456789',size:4000,source:user};
  assert.throws(()=>f.b.report(other,i.id,undefined,{...receipt,source:other}),/not available/);
  assert.throws(()=>f.b.report(user,i.id,undefined,{...receipt,size:11*1024*1024}),/image/);
  f.b.report(user,i.id,undefined,receipt);assert.equal(f.b.invoice(i.id,user).state,'review');assert.equal(f.b.balance(user).available,0);
  assert.ok(!f.store.db.prepare('SELECT body FROM billing_invoices WHERE id=?').get(i.id).body.includes(receipt.fileId));
  f.b.approve(owner,i.id,'ACTUAL-BANK-123456',500);assert.equal(f.b.balance(user).available,30);
});
test('existing sellers and the owner retain free access while new sellers are trial eligible before payment activation',t=>{
  const f=fixture(t);f.store.remove('billing:grandfathered');f.store.set('sellerMembership:400',['sellerShop:old']);
  const b=new Billing(f.store,owner);assert.equal(b.account('400').mode,'free');assert.equal(b.account(owner).mode,'free');assert.equal(b.account('500').mode,'credits');
  f.store.remove('billingSettings');assert.equal(b.account('600').mode,'credits');assert.equal(b.account('600').trialEligible,true);
});
test('payment claims do not add credits and manual receipt approval is exact, authorized and idempotent',t=>{
  const f=fixture(t),i=f.b.create(user,'bundle');assert.equal(f.b.create(user,'bundle').id,i.id);
  f.b.report(user,i.id,'CLAIM-123456');assert.equal(f.b.balance(user).available,0);
  assert.throws(()=>f.b.approve(other,i.id,'BANK-001',500),/Only/);assert.throws(()=>f.b.approve(owner,i.id,'BANK-001',499),/match exactly/);
  const result=f.b.approve(owner,i.id,'BANK-001',500);assert.equal(result.replayed,false);assert.equal(f.b.balance(user).available,30);
  assert.equal(f.b.approve(owner,i.id,'BANK-001',500).replayed,true);assert.equal(f.b.balance(user).available,30);
  assert.equal(f.b.invoice(i.id,user).state,'paid');assert.ok(!f.store.db.prepare('SELECT body FROM billing_invoices WHERE id=?').get(i.id).body.includes('CLAIM-123456'));
});

test('NGN1000 purchase credits exactly sixty orders after manual approval and never doubles on replay',t=>{
  const f=fixture(t),i=f.b.create(user,'sixty');assert.equal(i.amount,1000);assert.equal(i.credits,60);
  f.b.report(user,i.id,'CLAIM-123456');assert.equal(f.b.balance(user).available,0);
  assert.throws(()=>f.b.approve(owner,i.id,'BANK-1000-123456',500),/match exactly/);
  f.b.approve(owner,i.id,'BANK-1000-123456',1000);f.b.approve(owner,i.id,'BANK-1000-123456',1000);
  assert.equal(f.b.balance(user).available,60);assert.equal(f.b.invoice(i.id,user).amount,1000);
});
test('one verified bank reference cannot credit another invoice, even with different letter case',t=>{
  const f=fixture(t);f.paid('single','Bank-Actual-1234');const i=f.b.create(other,'bundle');f.b.report(other,i.id,'CLAIM-234567');
  assert.throws(()=>f.b.approve(owner,i.id,'BANK-ACTUAL-1234',500),/already credited/);
  assert.throws(()=>f.b.approve(owner,i.id,'BANK.ACTUAL.1234',500),/already credited/);assert.equal(f.b.balance(other).available,0);
});
test('invoices snapshot receiving details and reject cross-account reads and forged payment reports',t=>{
  const f=fixture(t),i=f.b.create(user,'bundle');f.b.saveBank(owner,'Other Bank | 1111111111 | Other Account');
  assert.equal(f.b.invoice(i.id,user).bank.number,'0123456789');assert.throws(()=>f.b.invoice(i.id,other),/not available/);
  assert.throws(()=>f.b.report(other,i.id,'CLAIM-123456'),/not available/);assert.throws(()=>f.b.invoices(other,true),/Only/);
  f.advance(86400001);assert.throws(()=>f.b.report(user,i.id,'CLAIM-123456'),/no longer open/);
});
test('unpaid cancellation and rejected claims never add credits or become paid',t=>{
  const f=fixture(t),i=f.b.create(user,'single');f.b.cancel(user,i.id);assert.throws(()=>f.b.approve(owner,i.id,'BANK-001',20),/review/);
  const j=f.b.create(user,'bundle');f.b.report(user,j.id,'CLAIM-123456');f.b.reject(owner,j.id);
  assert.throws(()=>f.b.approve(owner,j.id,'BANK-002',500),/review/);assert.equal(f.b.balance(user).available,0);
});
test('one unique order uses one credit after acceptance across both channels and repeated retries',t=>{
  const f=fixture(t);f.paid();f.queue('telegram:1');f.queue('whatsapp:a','WhatsApp');
  const a=f.b.begin('telegram:1'),b=f.b.begin('whatsapp:a');assert.equal(a.key,b.key);
  assert.deepEqual({...f.b.balance(user)},{available:29,held:1,used:0});
  f.b.finish(a);f.b.finish(b);f.b.finish(a);assert.deepEqual({...f.b.balance(user)},{available:29,held:0,used:1});
  f.b.finish(f.b.begin('telegram:1'));assert.equal(f.b.balance(user).used,1);
});
test('reserving the last credit prevents overspending and parked alerts do not block billing controls',t=>{
  const f=fixture(t);f.paid('single');
  const metadata=id=>({orderId:id,createdAt:new Date(Date.now()+1000).toISOString()});
  const first=f.store.queueOrderReply({chat_id:user,text:'ORDER-A'},shop,user,'A',metadata('a'));
  const a=f.b.begin('telegram:'+first);
  const next=f.store.queueOrderReply({chat_id:user,text:'ORDER-B'},shop,user,'B',metadata('b'));
  assert.equal(f.b.begin('telegram:'+next).allowed,false);
  f.store.replyQueued({chat_id:user,text:'Billing controls'});
  f.store.replyDone(first);f.b.finish(a);
  assert.ok(f.store.pendingReplies().some(r=>r.body.text==='Billing controls'));
  assert.equal(f.b.balance(user).available,0);assert.equal(f.b.balance(user).used,1);
});
test('failed sends are not consumed; terminal failure refunds a reservation only when neither channel can retry',t=>{
  const f=fixture(t);f.paid('single');f.queue('telegram:1');f.queue('whatsapp:a','WhatsApp');
  f.b.begin('telegram:1');f.store.updateAlert('telegram:1','dead');f.b.releaseIfTerminal('telegram:1');
  assert.equal(f.b.balance(user).held,1);assert.equal(f.b.balance(user).used,0);
  f.store.updateAlert('whatsapp:a','dead');f.b.releaseIfTerminal('whatsapp:a');f.b.releaseIfTerminal('whatsapp:a');
  assert.deepEqual({...f.b.balance(user)},{available:1,held:0,used:0});
});
test('old imports, undated orders, legacy replies and status watches never consume new-order credits',t=>{
  const f=fixture(t);f.paid('single');
  f.queue('telegram:old','Telegram','old','2000-01-01T00:00:00Z');f.queue('telegram:bad','Telegram','bad','bad-date');f.store.trackAlert('whatsapp:watch',shop,user,'WhatsApp','Status watch');
  for(const id of ['telegram:old','telegram:bad','whatsapp:watch','telegram:legacy'])f.b.finish(f.b.begin(id));
  assert.deepEqual({...f.b.balance(user)},{available:1,held:0,used:0});
});
test('top-up approval wakes waiting alerts and survives a fresh billing service without double credit',t=>{
  const f=fixture(t),id=f.store.queueOrderReply({chat_id:user,text:'New order'},shop,user,'A',{orderId:'a',createdAt:new Date(Date.now()+1000).toISOString()});
  assert.equal(f.b.begin('telegram:'+id).allowed,false);assert.equal(f.store.pendingReplies().length,0);
  f.paid('bundle');assert.equal(f.store.pendingReplies().length,1);
  const b=new Billing(f.store,owner);b.finish(b.begin('telegram:'+id));assert.equal(b.balance(user).used,1);assert.equal(b.balance(user).available,29);
});
test('account erasure clears live billing data but preserves a de-linked payment deduplication marker',t=>{
  const f=fixture(t);f.paid();assert.throws(()=>eraseSeller(f.store,user),/still has order credits/);
  f.store.db.prepare('UPDATE billing_credits SET available=0,used=30 WHERE user=?').run(user);eraseSeller(f.store,user);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM billing_invoices WHERE user=?').get(user).n,0);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM billing_credits WHERE user=?').get(user).n,0);
  const marker=f.store.db.prepare('SELECT * FROM billing_payments').get();assert.equal(marker.user,'');assert.equal(marker.invoice_id,marker.reference_digest);
});

test('wallet balances, paid receipts and reserved orders persist across database handles without duplicate credit',t=>{
  const f=fixture(t),invoice=f.paid();f.queue('telegram:reserve');f.b.begin('telegram:reserve');
  const reopened=new Store(f.dir,f.key,{snapshot:true});
  try{
    const b=new Billing(reopened,owner);assert.equal(b.invoice(invoice.id,user).state,'paid');
    assert.deepEqual({...b.balance(user)},{available:29,held:1,used:0});
    assert.equal(b.approve(owner,invoice.id,'BANK-REAL-0001',500).replayed,true);
    b.finish(b.begin('telegram:reserve'));assert.deepEqual({...b.balance(user)},{available:29,held:0,used:1});
    assert.equal(b.usage(user)[0].orderNumber,'ORDER-order-a');assert.equal(b.usage(other).length,0);
  }finally{reopened.close();}
});

test('a verified new vendor gets twenty free orders exactly once, independently of payment activation',t=>{
  const f=fixture(t),seller='500',id='11111111-1111-1111-1111-111111111111';
  f.store.remove('billingSettings');
  assert.equal(freeTrialOrders,20);f.b.startTrial(seller);assert.equal(f.b.balance(seller).available,0);
  f.store.set('sellerShop:'+id,{id,owner:seller});f.store.set('sellerMembership:'+seller,['sellerShop:'+id]);
  f.b.startTrial(seller);f.b.startTrial(seller);
  const restored=new Billing(f.store,owner);restored.startTrial(seller);
  assert.equal(restored.balance(seller).available,20);assert.equal(restored.trial(seller).available,20);
  f.store.set('billingAccount:600',{mode:'free',createdAt:Date.now()});
  f.store.set('sellerMembership:600',['sellerShop:'+id]);restored.startTrial('600');
  assert.equal(restored.account('600').mode,'free');assert.equal(restored.balance('600').available,0);
});

test('twenty unique orders exhaust the trial once across both channels; the next waits for manual top-up',t=>{
  const f=fixture(t);f.store.set('billingAccount:'+user,{mode:'credits',trialEligible:true,createdAt:Date.now()-60000});f.b.startTrial(user);
  for(let n=0;n<20;n++){
    f.queue('telegram:trial-'+n,'Telegram','trial-'+n);f.queue('whatsapp:trial-'+n,'WhatsApp','trial-'+n);
    const one=f.b.begin('telegram:trial-'+n),two=f.b.begin('whatsapp:trial-'+n);assert.equal(one.key,two.key);
    f.b.finish(one);f.b.finish(two);
  }
  assert.deepEqual({...f.b.balance(user)},{available:0,held:0,used:20});assert.equal(f.b.trial(user).used,20);
  f.queue('telegram:trial-21','Telegram','trial-21');assert.equal(f.b.begin('telegram:trial-21').allowed,false);
  f.store.trackAlert('telegram:cancel',shop,user,'Telegram','trial-0',Date.now(),{orderId:'trial-0',kind:'cancellation',createdAt:new Date(Date.now()+1000).toISOString()});
  assert.equal(f.b.begin('telegram:cancel').allowed,true);assert.equal(f.b.balance(user).available,0);
  f.paid('single');f.b.finish(f.b.begin('telegram:trial-21'));
  assert.equal(f.b.balance(user).used,21);assert.equal(f.b.balance(user).available,0);assert.equal(f.b.trial(user).used,20);
});

test('trial deletion forfeits free credits and hashed claims prevent resets through the same user or shop',t=>{
  const f=fixture(t);f.store.set('billingAccount:'+user,{mode:'credits',trialEligible:true,createdAt:Date.now()});f.b.startTrial(user);
  assert.equal(f.b.balance(user).available,20);eraseSeller(f.store,user);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM billing_credits WHERE user=?').get(user).n,0);
  f.store.set('sellerShop:'+shop,{id:shop,owner:other});f.store.set('sellerMembership:'+other,['sellerShop:'+shop]);
  f.store.set('billingAccount:'+other,{mode:'credits',trialEligible:true,createdAt:Date.now()});f.b.startTrial(other);
  assert.equal(f.b.balance(other).available,0,'the same shop cannot claim another trial');
  const fresh='new-shop';f.store.set('sellerShop:'+fresh,{id:fresh,owner:user});f.store.set('sellerMembership:'+user,['sellerShop:'+fresh]);f.b.startTrial(user);
  assert.equal(f.b.balance(user).available,0,'the same user cannot reset by deleting and reconnecting');
});

test('trial top-ups stay separate from eligibility and unused paid credits still block deletion',t=>{
  const f=fixture(t);f.store.set('billingAccount:'+user,{mode:'credits',trialEligible:true,createdAt:Date.now()-60000});f.b.startTrial(user);f.paid('single');
  assert.equal(f.b.balance(user).available,21);assert.equal(f.b.trial(user).available,20);
  assert.throws(()=>eraseSeller(f.store,user),/still has order credits/);
  f.queue('telegram:one');const ticket=f.b.begin('telegram:one');assert.equal(f.b.trial(user).held,1);f.b.finish(ticket);
  assert.equal(f.b.trial(user).available,19);assert.equal(f.b.balance(user).available,20);
  assert.throws(()=>eraseSeller(f.store,user),/still has order credits/);
});
