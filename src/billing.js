import { randomUUID, createHash } from 'node:crypto';

export const bundles = Object.freeze({ single: { name:'1 order', amount:20, credits:1 }, bundle: { name:'30 orders', amount:500, credits:30 }, sixty: { name:'60 orders', amount:1000, credits:60 } });
export const freeTrialOrders = 20;
const hash = value => createHash('sha256').update(value).digest('hex');
const person = value => /^[1-9]\d{0,15}$/.test(value || '');
export class Billing {
  constructor(store, owner, now = () => Date.now()) {
    Object.assign(this,{store,owner,now});
    if (!store.get('billing:grandfathered')) store.transaction(() => {
      for (const {k} of store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerMembership:%' OR k LIKE 'subscription:%'").all()) {
        const user=k.slice(k.indexOf(':')+1);
        if(person(user) && !store.get('billingAccount:'+user))store.set('billingAccount:'+user,{mode:'free',createdAt:now()});
      }
      store.set('billing:grandfathered',true);
    });
  }
  account(user) {
    user=String(user);if(!person(user))throw Error('Invalid billing account.');
    let a=this.store.get('billingAccount:'+user);
    if(!a){a={mode:user===this.owner?'free':'credits',trialEligible:user!==this.owner,createdAt:this.now()};this.store.set('billingAccount:'+user,a);}
    return a;
  }
  startTrial(user) {
    return this.store.transaction(()=>{
      const a=this.account(user);
      if(a.mode!=='credits'||(!a.trialEligible&&!a.trial))return a;
      const shops=(this.store.get('sellerMembership:'+user)||[]).map(k=>this.store.get(k)).filter(s=>s?.owner===user);
      if(!shops.length)return a;
      const marker=value=>'billingTrialClaim:'+hash(value);
      if(!a.trial){
        const claimed=this.store.get(marker('user:'+user))||shops.some(s=>this.store.get(marker('shop:'+s.id.toLowerCase())));
        a.trial={granted:claimed?0:freeTrialOrders,at:this.now()};a.trialEligible=false;
        if(!claimed)this.store.db.prepare('INSERT INTO billing_credits(user,available) VALUES (?,?) ON CONFLICT(user) DO UPDATE SET available=available+excluded.available').run(user,freeTrialOrders);
        this.store.set('billingAccount:'+user,a);
        this.wake(user);
      }
      this.store.set(marker('user:'+user),true);
      for(const shop of shops)this.store.set(marker('shop:'+shop.id.toLowerCase()),true);
      return a;
    });
  }
  trial(user) {
    const a=this.account(user),w=this.balance(user),granted=a.trial?.granted||0;
    const used=Math.max(0,w.used-(a.bonus?.used||0)),remaining=Math.max(0,granted-used),held=Math.min(Math.max(0,w.held-(a.bonus?.held||0)),remaining);
    return {granted,available:Math.min(w.available,Math.max(0,remaining-held)),held,used:Math.min(granted,used),eligible:Boolean(a.trialEligible)};
  }
  grantFreePilot(actor,user){
    if(actor!==this.owner)throw Error('Only the bot owner can grant free pilot access.');
    if(!person(user)||user===this.owner)throw Error('Choose a vendor account.');
    if(this.balance(user).held)throw Error('Resolve pending credit reservations before granting free access.');
    const account=this.account(user);
    this.store.set('billingAccount:'+user,{...account,mode:'free',freePilot:true,freeGrantedBy:actor,freeGrantedAt:this.now()});
    this.store.audit({at:this.now(),user:actor,action:'Free pilot access granted',seller:user});
    this.wake(user);
  }
  giftTarget(actor,user){
    if(actor!==this.owner)throw Error('Only the bot owner can grant free credits.');
    if(!person(user)||user===this.owner||(this.store.get('sellerMembership:'+user)||[]).every(k=>this.store.get(k)?.owner!==user))throw Error('Choose a connected shop owner.');
    if(this.account(user).mode==='free')throw Error('This seller already has free access and does not need order credits.');
    return this.startTrial(user);
  }
  grantGift(actor,user,credits,id){
    if(actor!==this.owner)throw Error('Only the bot owner can grant free credits.');
    if(!Number.isSafeInteger(credits)||credits<1||credits>100000||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id||''))throw Error('Choose 1–100,000 whole order credits and a valid confirmation.');
    return this.store.transaction(()=>{
      const key='billingGift:'+id,prior=this.store.get(key);
      if(prior){if(prior.user!==user||prior.credits!==credits)throw Error('This grant confirmation has already been used.');return {replayed:true,...prior};}
      if(this.store.get('billingGiftClaim:'+hash(id)))throw Error('This grant was already processed.');
      const a=this.giftTarget(actor,user),bonus={available:0,held:0,used:0,...a.bonus};bonus.available+=credits;
      this.store.db.prepare('INSERT INTO billing_credits(user,available) VALUES (?,?) ON CONFLICT(user) DO UPDATE SET available=available+excluded.available').run(user,credits);
      this.store.set('billingAccount:'+user,{...a,bonus});
      const grant={user,credits,at:this.now()};this.store.set(key,grant);this.store.set('billingGiftClaim:'+hash(id),true);
      this.store.audit({at:this.now(),user:actor,action:'Free order credits granted',seller:user,credits,grantId:id});
      this.store.set('supportNotice:billing-gift:'+id,{user,text:'You received '+credits+' extra free order credits. Open Billing to view your balance.'});
      this.wake(user);return {replayed:false,...grant};
    });
  }
  balance(user) { this.account(user);return this.store.db.prepare('SELECT available,held,used FROM billing_credits WHERE user=?').get(user)||{available:0,held:0,used:0}; }
  usage(user,offset=0) {
    this.account(user);
    return this.store.db.prepare('SELECT state,body,created FROM billing_order_usage WHERE user=? ORDER BY created DESC,id DESC LIMIT 11 OFFSET ?').all(user,offset)
      .map(row=>({...row,...JSON.parse(this.store.unseal(row.body))}));
  }
  saveBank(actor, input) {
    if(actor!==this.owner)throw Error('Only the bot owner can set payment details.');
    const plain=input.trim().match(/^(.+?)\s+(\d{10})\s+(.+)$/);
    const fields=input.includes('|')?input.split('|').map(s=>s.trim()):plain?plain.slice(1).map(s=>s.trim()):[];
    if(fields.length!==3 || !/^[\p{L}\p{N} .&'()-]{2,80}$/u.test(fields[0]) || !/^\d{10}$/.test(fields[1]) || !/^[\p{L}\p{N} .&'()-]{2,100}$/u.test(fields[2]))throw Error('Use /billing_bank BANK NAME | 10-DIGIT ACCOUNT NUMBER | ACCOUNT NAME');
    const prior=this.store.get('billingSettings')||{};
    this.store.set('billingSettings',{...prior,bank:fields[0],number:fields[1],name:fields[2]});
  }
  enable(actor) {
    if(actor!==this.owner)throw Error('Only the bot owner can enable billing.');
    const s=this.store.get('billingSettings');if(!s?.number)throw Error('Save and review the receiving bank details first.');
    this.store.set('billingSettings',{...s,enabled:true});
    this.store.audit({at:this.now(),user:actor,action:'Manual credit billing enabled for new sellers'});
  }
  invoice(id, user, admin=false) {
    const row=this.store.db.prepare('SELECT * FROM billing_invoices WHERE id=?').get(id);
    if(!row || (admin ? user!==this.owner : row.user!==user))throw Error('Invoice is not available to this account.');
    return {...JSON.parse(this.store.unseal(row.body)),id:row.id,user:row.user,state:row.state,created:row.created};
  }
  invoices(user, admin=false, offset=0, paid=false) {
    if(admin && user!==this.owner)throw Error('Only the bot owner can review payments.');
    const rows=admin?this.store.db.prepare('SELECT id FROM billing_invoices WHERE state=? ORDER BY created DESC,id DESC LIMIT 20 OFFSET ?').all(paid?'paid':'review',offset):this.store.db.prepare('SELECT id FROM billing_invoices WHERE user=? ORDER BY created DESC,id DESC LIMIT 20 OFFSET ?').all(user,offset);
    return rows.map(row=>this.invoice(row.id,user,admin));
  }
  create(user, bundle) {
    if(this.account(user).mode!=='credits')throw Error('Your existing free access does not require order credits.');
    const pack=bundles[bundle],settings=this.store.get('billingSettings');
    if(!pack || !settings?.enabled || !settings.number)throw Error('Manual payment setup is not available yet.');
    return this.store.transaction(()=>{
      for(const old of this.invoices(user))if(old.state==='unpaid'&&old.bundle===bundle&&old.expires>this.now())return old;
      if(this.store.db.prepare("SELECT COUNT(*) n FROM billing_invoices WHERE user=? AND state IN ('unpaid','review')").get(user).n>=3)throw Error('Resolve your existing payment requests first.');
      const id=randomUUID(),body={bundle,amount:pack.amount,currency:'NGN',credits:pack.credits,expires:this.now()+86400000,bank:{bank:settings.bank,number:settings.number,name:settings.name}};
      this.store.db.prepare('INSERT INTO billing_invoices VALUES (?,?,?,?,?)').run(id,user,'unpaid',this.store.seal(JSON.stringify(body)),this.now());
      return this.invoice(id,user);
    });
  }
  report(user,id,reference,receipt) {
    if(reference!==undefined&&!/^[A-Za-z0-9][A-Za-z0-9._/-]{5,99}$/.test(reference))throw Error('Enter the bank transfer reference (6–100 letters, digits, dots, slashes or hyphens).');
    if(receipt&&(!['photo','document'].includes(receipt.type)||!/^[A-Za-z0-9_-]{10,512}$/.test(receipt.fileId||'')||!Number.isSafeInteger(receipt.size)||receipt.size<1||receipt.size>10*1024*1024||receipt.source!==String(user)))throw Error('Send a receipt image up to 10 MB.');
    if(reference===undefined&&!receipt)throw Error('Upload a receipt image.');
    return this.store.transaction(()=>{
      const inv=this.invoice(id,user);
      if(inv.state==='review'&&((receipt&&inv.receipt?.fileId===receipt.fileId)||(!receipt&&inv.reference===reference)))return inv;
      if(inv.state!=='unpaid'||inv.expires<=this.now())throw Error('This invoice is no longer open. Contact Payment help about any money already sent before paying again.');
      this.store.db.prepare('UPDATE billing_invoices SET state=?,body=? WHERE id=?').run('review',this.store.seal(JSON.stringify({...inv,...(reference?{reference}:{}),...(receipt?{receipt:{...receipt,at:this.now()}}:{})})),id);
      this.store.set('supportNotice:billing-review:'+id,{user:this.owner,text:'Manual payment needs review\nInvoice '+id+'\nSeller '+user+'\nNGN '+inv.amount+' for '+inv.credits+' order credits. Open Billing admin and verify the bank receipt independently.'});
      return this.invoice(id,user);
    });
  }
  approve(actor,id,reference,amount) {
    if(actor!==this.owner)throw Error('Only the bot owner can approve payments.');
    if(!/^[A-Za-z0-9][A-Za-z0-9._/-]{5,99}$/.test(reference))throw Error('Enter the actual bank transaction reference.');
    return this.store.transaction(()=>{
      const inv=this.invoice(id,actor,true),digest=hash(reference.replace(/[^A-Za-z0-9]/g,'').toUpperCase());
      if(inv.state==='paid')return {invoice:inv,replayed:true};
      if(inv.state!=='review'||String(inv.amount)!==String(amount))throw Error('Invoice must be awaiting review and the received NGN amount must match exactly.');
      if(this.store.db.prepare('SELECT invoice_id FROM billing_payments WHERE reference_digest=?').get(digest))throw Error('That bank transaction has already credited an invoice.');
      this.store.db.prepare('INSERT INTO billing_payments VALUES (?,?,?)').run(digest,id,inv.user);
      this.store.db.prepare('INSERT INTO billing_credits(user,available) VALUES (?,?) ON CONFLICT(user) DO UPDATE SET available=available+excluded.available').run(inv.user,inv.credits);
      this.store.db.prepare('UPDATE billing_invoices SET state=?,body=? WHERE id=?').run('paid',this.store.seal(JSON.stringify({...inv,paidAt:this.now(),verifiedReference:reference})),id);
      this.wake(inv.user);
      this.store.audit({at:this.now(),user:actor,action:'Manual payment confirmed',invoiceId:id,seller:inv.user,amount:inv.amount,currency:'NGN',credits:inv.credits});
      this.store.set('supportNotice:billing-receipt:'+id,{user:inv.user,text:'Payment confirmed\nReceipt '+id+'\nNGN '+inv.amount+' received · '+inv.credits+' order credits added. Open Billing to view your balance.'});
      return {invoice:this.invoice(id,actor,true),replayed:false};
    });
  }
  cancel(user,id) {
    const inv=this.invoice(id,user);if(inv.state!=='unpaid')throw Error('Only an unpaid invoice can be cancelled.');
    this.store.db.prepare("UPDATE billing_invoices SET state='cancelled' WHERE id=? AND state='unpaid'").run(id);
  }
  reject(actor,id) {
    if(actor!==this.owner)throw Error('Only the bot owner can reject a payment claim.');
    const inv=this.invoice(id,actor,true);if(inv.state!=='review')throw Error('This payment is no longer awaiting review.');
    this.store.db.prepare("UPDATE billing_invoices SET state='rejected' WHERE id=? AND state='review'").run(id);
    this.store.set('supportNotice:billing-rejected:'+id,{user:inv.user,text:'Payment could not be confirmed for invoice '+id+'. No credits were added. Contact support with your bank receipt; do not pay a second time before resolving this.'});
  }
  begin(deliveryId) {
    const row=this.store.db.prepare('SELECT * FROM alert_deliveries WHERE id=?').get(deliveryId);
    if(!row)return {allowed:true};
    const detail=JSON.parse(this.store.unseal(row.body)),a=this.startTrial(row.owner),b=detail.billing;
    // Do not charge old imports, status watches, untracked legacy queues or undated orders.
    if(a.mode!=='credits'||['cancellation','status'].includes(b?.kind)||!b?.orderId||!Number.isFinite(Date.parse(b.createdAt))||Date.parse(b.createdAt)<a.createdAt)return {allowed:true};
    const key=hash(row.owner+':'+row.tenant+':'+b.orderId);
    return this.store.transaction(()=>{
      const usage=this.store.db.prepare('SELECT state FROM billing_order_usage WHERE id=?').get(key);
      if(usage?.state==='charged'||usage?.state==='reserved')return {allowed:true,key,user:row.owner};
      const balance=this.balance(row.owner);
      if(balance.available<1){this.park(row);return {allowed:false};}
      const account=this.account(row.owner),bonus=account.bonus;
      const creditSource=this.trial(row.owner).available>0?'trial':bonus?.available>0?'bonus':'paid';
      this.store.db.prepare('UPDATE billing_credits SET available=available-1,held=held+1 WHERE user=?').run(row.owner);
      if(creditSource==='bonus')this.store.set('billingAccount:'+row.owner,{...account,bonus:{...bonus,available:bonus.available-1,held:bonus.held+1}});
      this.store.db.prepare("INSERT INTO billing_order_usage VALUES (?,?,'reserved',?,?) ON CONFLICT(id) DO UPDATE SET state='reserved',body=excluded.body").run(key,row.owner,this.store.seal(JSON.stringify({shopId:row.tenant,orderNumber:detail.orderNumber,orderId:b.orderId,creditSource})),this.now());
      return {allowed:true,key,user:row.owner};
    });
  }
  finish(ticket) {
    if(!ticket?.key)return;
    return this.store.transaction(()=>{
    const changed=this.store.db.prepare("UPDATE billing_order_usage SET state='charged' WHERE id=? AND state='reserved'").run(ticket.key).changes;
    if(changed){
      const usage=this.store.db.prepare('SELECT body FROM billing_order_usage WHERE id=?').get(ticket.key);
      if(JSON.parse(this.store.unseal(usage.body)).creditSource==='bonus'){const a=this.account(ticket.user);this.store.set('billingAccount:'+ticket.user,{...a,bonus:{...a.bonus,held:a.bonus.held-1,used:a.bonus.used+1}});}
      this.store.db.prepare('UPDATE billing_credits SET held=held-1,used=used+1 WHERE user=?').run(ticket.user);this.lowNotice(ticket.user);
    }
    });
  }
  releaseIfTerminal(deliveryId) {
    const row=this.store.db.prepare('SELECT * FROM alert_deliveries WHERE id=?').get(deliveryId);
    if(!row)return;
    const b=JSON.parse(this.store.unseal(row.body)).billing;if(!b?.orderId)return;
    const key=hash(row.owner+':'+row.tenant+':'+b.orderId);
    const open=this.store.db.prepare("SELECT body FROM alert_deliveries WHERE owner=? AND tenant=? AND state IN ('pending','awaiting_credit')").all(row.owner,row.tenant)
      .some(r=>JSON.parse(this.store.unseal(r.body)).billing?.orderId===b.orderId);
    if(open)return;
    this.store.transaction(()=>{
      const changed=this.store.db.prepare("UPDATE billing_order_usage SET state='released' WHERE id=? AND state='reserved'").run(key).changes;
      if(changed){
        const usage=this.store.db.prepare('SELECT body FROM billing_order_usage WHERE id=?').get(key);
        if(JSON.parse(this.store.unseal(usage.body)).creditSource==='bonus'){const a=this.account(row.owner);this.store.set('billingAccount:'+row.owner,{...a,bonus:{...a.bonus,held:a.bonus.held-1,available:a.bonus.available+1}});}
        this.store.db.prepare('UPDATE billing_credits SET held=held-1,available=available+1 WHERE user=?').run(row.owner);
      }
    });
  }
  lowNotice(user) {
    const b=this.balance(user);if(b.available>5)return;
    const last=this.store.get('billingLow:'+user)||{};
    const level=b.available===0?'empty':'low';
    if(last.level===level&&this.now()-last.at<86400000)return;
    this.store.set('billingLow:'+user,{level,at:this.now()});
    const trial=this.trial(user);
    this.store.set('supportNotice:billing-low:'+user,{user,text:(trial.granted?'Free trial: '+trial.available+' of '+trial.granted+' free order alerts remaining.\n':'')+'Order credits: '+b.available+' available, '+b.held+' reserved for pending orders. '+(b.available===0?'New order alerts will wait for a manually approved top-up.':'Top up before your credits run out.')+' Cancellation updates, your dashboard and order-management tools remain available. No automatic payment. Open Billing.'});
  }
  park(row) {
    const [channel,...rest]=row.id.split(':'),id=rest.join(':');
    if(channel==='telegram')this.store.db.prepare("UPDATE telegram_replies SET state='awaiting_credit' WHERE id=?").run(id);
    else this.store.db.prepare("UPDATE notifications SET state='awaiting_credit' WHERE id=?").run(id);
    this.store.db.prepare("UPDATE alert_deliveries SET state='awaiting_credit' WHERE id=?").run(row.id);
    this.lowNotice(row.owner);
  }
  wake(user) {
    for(const row of this.store.db.prepare("SELECT id FROM alert_deliveries WHERE owner=? AND state='awaiting_credit'").all(user)) {
      const [channel,...rest]=row.id.split(':'),id=rest.join(':');
      const table=channel==='telegram'?'telegram_replies':'notifications';
      this.store.db.prepare("UPDATE "+table+" SET state='pending',available=? WHERE id=? AND state='awaiting_credit'").run(this.now(),id);
      this.store.db.prepare("UPDATE alert_deliveries SET state='pending' WHERE id=?").run(row.id);
    }
  }
}
