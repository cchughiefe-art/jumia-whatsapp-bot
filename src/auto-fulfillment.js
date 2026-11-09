import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { orderQueuePages, orderMightBelong } from './orders.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const button = (text, action) => [{text, callback_data:'tools:'+action}];
const home = button('🏠 Dashboard','home');
const hash = value => createHash('sha256').update(value).digest('hex');
const terminal = new Set(['done','review','cancelled']);
// All instances using the same live Store share the tick guard. The application
// still runs one database-lease holder; these are bounded asynchronous workers.
const workerStates = new WeakMap();

// One persisted workflow per shop/order. Mutation attempts are saved BEFORE
// calling Jumia. An uncertain pack/RTS is reconciled by reads, never replayed.
export class AutoFulfillment {
  constructor(tools, now = () => Date.now()) {
    this.t=tools; this.store=tools.store; this.now=now;
    if(!workerStates.has(this.store))workerStates.set(this.store,{running:false,offset:0});
    this.workers=workerStates.get(this.store);
    const configured=tools.config?.autoFulfillmentWorkers;
    this.concurrency=Number.isInteger(configured)&&configured>=1&&configured<=8?configured:4;
    this.recoverAdminAlerts();
  }
  labelsKey(job) { return 'autoLabels:'+job.shopId+':'+job.orderId; }
  key(shopId,orderId) { return 'autoJob:'+shopId+':'+orderId; }
  destination(shop) { return this.store.get('sellerAlert:account:'+shop.owner)?.jid || this.store.get('sellerAlert:'+shop.id)?.jid; }
  configured(shop,config=this.store.get('autoFulfillment:'+shop.id)) {
    return Boolean(config?.enabled&&config.owner===shop.owner&&config.credentialKey===shop.credentialKey&&config.jid===this.destination(shop)&&config.hub?.id===this.store.get('dropoff:'+shop.id)?.id);
  }
  async owned(user,id) {
    const shop=(await this.t.shops(user)).find(s=>s.id===id&&s.owner===user);
    if(!shop)throw Error('Only this shop owner can configure automatic fulfilment.');
    return shop;
  }
  async invite(user,chat) {
    if(user!==this.t.owner)throw Error('Only the bot owner can invite a free pilot vendor.');
    const code=randomBytes(16).toString('hex');
    this.store.set('freePilotInvite:'+hash(code),{owner:user,expires:this.now()+7*86400000});
    const bot=await this.t.telegram('getMe',{});
    if(!/^[A-Za-z0-9_]{5,32}$/.test(bot?.username||''))throw Error('Could not read the bot name. Try creating the invitation again.');
    return this.t.reply(chat,'Private free-pilot invitation\n\nhttps://t.me/'+bot.username+'?start=freepilot_'+code+
      '\n\nShare only with your tester. One vendor can use this link within seven days. His access will have no order charges or 20-alert limit. He will connect Jumia and verify WhatsApp himself. Automatic fulfilment needs his one-time hub selection and confirmation.',[button('Billing administration','billingAdmin'),home]);
  }
  async redeem(user,chat,code) {
    const key='freePilotInvite:'+hash(code);
    this.store.transaction(()=>{
      const invite=this.store.get(key);
      if(!invite||invite.owner!==this.t.owner||invite.expires<=this.now()||(invite.usedBy&&invite.usedBy!==user))throw Error('This invitation expired or has already been used. Ask the bot owner for a new one.');
      if(!invite.usedBy){
        this.t.billing.grantFreePilot(this.t.owner,user);
        this.store.set('subscription:'+user,{name:'Community',startedAt:this.now(),expires:null});
        this.store.set(key,{...invite,usedBy:user,usedAt:this.now()});
      }
    });
    await this.t.menu(user,chat);
    return this.t.reply(chat,'Welcome to the free pilot. Your order alerts have no charges or credit limit.\n\n1. Connect Jumia.\n2. Settings → WhatsApp alerts: verify your number.\n3. Settings → Automatic fulfilment: choose your hub and enable it.\n\nNew orders will send details and available product images, become Ready to Ship using that hub, and send their shipping-label PDFs to WhatsApp. You still physically pack the goods and take them to the hub.',[button('Connect Jumia','connect'),button('Automatic fulfilment','autoSetup'),home]);
  }
  async setup(user,chat,id) {
    const shops=(await this.t.shops(user)).filter(s=>s.owner===user);
    if(!id&&shops.length!==1)return this.t.reply(chat,'Automatic fulfilment\nChoose your shop.'+(!shops.length?' Connect Jumia first.':''),[
      ...shops.map(s=>this.t.choice(user,'autoShop',{shopId:s.id},s.name)),...(!shops.length?[button('Connect Jumia','connect')]:[]),button('⬅️ Back','settings'),home]);
    const shop=await this.owned(user,id||shops[0].id),config=this.store.get('autoFulfillment:'+shop.id),hub=this.store.get('dropoff:'+shop.id);
    const enabled=this.configured(shop,config);
    return this.t.reply(chat,shop.name+'\nAutomatic fulfilment: '+(enabled?'ON':'OFF')+'\nDefault hub: '+(hub?.name||'Not selected')+'\nWhatsApp: '+(this.destination(shop)?'Verified':'Not linked')+
      '\n\nFor new pending dropship orders: WhatsApp details + available product images → pack in Jumia → Ready to Ship → original PDF labels on WhatsApp. Existing orders are not automatically processed. Physically pack and deliver the goods yourself.\n\nIf a hub is unavailable or a write is unconfirmed, the bot stops that order for review rather than choosing another hub or repeating it.',[
      this.t.choice(user,'autoHub',{shopId:shop.id},'Choose / change default hub'),
      this.t.choice(user,enabled?'autoOff':'autoReview',{shopId:shop.id},enabled?'Pause automatic fulfilment':'Review enabling'),
      this.t.choice(user,'autoStatus',{shopId:shop.id},'Processing history'),button('⬅️ Back','settings'),home]);
  }
  async chooseHub(user,chat,id) {
    const shop=await this.owned(user,id),api=this.t.getApi(shop,user);
    let checked=0;
    for await(const page of orderQueuePages(api,{status:'PENDING',size:25,sort:'DESC',start:this.now()-89*86400000,end:this.now()})) {
      for(const order of page){
        if(++checked>25)break;
        if(!uuid.test(order.id)||!orderMightBelong(order,id))continue;
        const items=await this.items(api,order.id,id);
        const pending=items.filter(i=>i.status==='PENDING'&&!i.trackingNumber&&String(i.shipmentType).toLowerCase()==='dropshipping');
        if(!pending.length)continue;
        const hubs=await this.providers(api,pending);
        if(!hubs.length)continue;
        return this.t.reply(chat,shop.name+'\nChoose the default hub. These centres were returned by Jumia for pending order '+(order.number||order.id)+'. Each future order will be checked again. This selection does not pack the current order.',[
          ...hubs.slice(0,40).map(hub=>this.t.choice(user,'autoHubSave',{shopId:id,hub,orderId:order.id,ids:pending.map(i=>i.id)},hub.name)),this.t.choice(user,'autoShop',{shopId:id},'⬅️ Back'),home]);
      }
      if(checked>=25)break;
    }
    return this.t.reply(chat,shop.name+'\nJumia hub choices require an eligible pending order. No available centre was found in the first 25 pending orders. When the first order alert arrives, open this screen and choose the hub once. Existing orders remain available for manual fulfilment.',[this.t.choice(user,'autoHub',{shopId:id},'Check hubs again'),this.t.choice(user,'autoShop',{shopId:id},'⬅️ Back'),home]);
  }
  async providers(api,items) {
    const rows=[];
    for(let n=0;n<items.length;n+=25){
      const data=await api.request('/orders/shipment-providers',{query:{orderItemId:items.slice(n,n+25).map(i=>i.id)}});
      if(!Array.isArray(data.orderItems))throw Error('Jumia shipment options are unavailable.');
      rows.push(...data.orderItems);
    }
    const lists=items.map(i=>rows.find(r=>r.id===i.id)?.shipmentProviders||[]);
    return (lists[0]||[]).filter(h=>uuid.test(h.id)&&lists.every(list=>list.some(o=>o.id===h.id&&!o.requireTrackingCode&&!o.requiredTrackingCode)))
      .map(h=>({id:h.id,name:h.name||h.id}));
  }
  async items(api,id,shopId) {
    const {items}=await api.items(id);
    if(!Array.isArray(items)||!items.length||new Set(items.map(i=>i.id)).size!==items.length||items.some(i=>!uuid.test(i.id)||i.shopId?.toLowerCase()!==shopId))throw Error('Order items could not be verified for this shop.');
    return items;
  }
  async handle(user,chat,input,action) {
    const join=input.match(/^\/start(?:@\w+)? freepilot_([a-f0-9]{32})$/);
    if(join){await this.redeem(user,chat,join[1]);return true;}
    if(!action.startsWith('tools:auto'))return false;
    const [,op,key]=action.split(':');
    if(op==='autoInvite'){await this.invite(user,chat);return true;}
    if(op==='autoSetup'){await this.setup(user,chat);return true;}
    const link=this.t.links.get(key);
    if(!link||link.user!==user||link.kind!==op||link.expires<=this.now())throw Error('This setup button expired. Open Automatic fulfilment again.');
    const value=link.value,shop=await this.owned(user,value.shopId);
    if(op==='autoShop')await this.setup(user,chat,shop.id);
    else if(op==='autoHub')await this.chooseHub(user,chat,shop.id);
    else if(op==='autoHubSave'){
      const api=this.t.getApi(shop,user),items=(await this.items(api,value.orderId,shop.id)).filter(i=>value.ids.includes(i.id)&&i.status==='PENDING'&&!i.trackingNumber);
      if(items.length!==value.ids.length||!(await this.providers(api,items)).some(h=>h.id===value.hub.id))throw Error('That hub selection changed. Check available hubs again.');
      const prior=this.store.get('autoFulfillment:'+shop.id);
      this.store.transaction(()=>{
        this.store.set('dropoff:'+shop.id,value.hub);
        if(prior)this.store.set('autoFulfillment:'+shop.id,{...prior,enabled:false});
      });
      await this.setup(user,chat,shop.id);
    }else if(op==='autoReview'){
      const hub=this.store.get('dropoff:'+shop.id),jid=this.destination(shop);
      if(!hub||!uuid.test(hub.id))throw Error('Choose your default hub first.');
      if(!jid)throw Error('Link and verify your WhatsApp number first in Settings → WhatsApp alerts.');
      if(this.t.writeError(user))throw Error(this.t.writeError(user));
      await this.t.reply(chat,'Enable automatic fulfilment for '+shop.name+'?\nHub: '+hub.name+'\nWhatsApp ending '+jid.split('@')[0].slice(-4)+
        '\n\nOnly orders created after confirmation will be processed. New-order details and available images are sent first. Jumia packing and Ready to Ship then run without asking for each order, followed by the shipping-label PDFs. This does not mark an order Shipped. You must physically pack it and deliver it to the hub.',[
        this.t.choice(user,'autoEnable',{shopId:shop.id,hub,jid},'Enable for future orders'),this.t.choice(user,'autoShop',{shopId:shop.id},'⬅️ Back'),home]);
    }else if(op==='autoEnable'){
      const hub=this.store.get('dropoff:'+shop.id),jid=this.destination(shop);
      if(!hub||hub.id!==value.hub.id||jid!==value.jid||this.t.writeError(user))throw Error('Setup changed. Review the hub and verified number again.');
      if(!this.configured(shop)){
        this.store.set('autoFulfillment:'+shop.id,{owner:user,credentialKey:shop.credentialKey,jid,hub,enabled:true,enabledAt:this.now(),revision:randomUUID()});
        this.t.record(user,shop.id,'Automatic fulfilment enabled',hub.name);
      }
      this.t.links.delete(key);await this.setup(user,chat,shop.id);
    }else if(op==='autoOff'){
      const prior=this.store.get('autoFulfillment:'+shop.id);
      if(prior)this.store.set('autoFulfillment:'+shop.id,{...prior,enabled:false});
      this.t.record(user,shop.id,'Automatic fulfilment paused');await this.setup(user,chat,shop.id);
    }else if(op==='autoStatus'){
      const rows=this.jobs().filter(j=>j.shopId===shop.id&&j.owner===user).sort((a,b)=>b.created-a.created).slice(0,10);
      await this.t.reply(chat,shop.name+'\nAutomatic fulfilment history\n\n'+(rows.map(j=>'Order '+j.number+' · '+({done:'Ready to Ship · labels accepted by WhatsApp',review:'Needs review',cancelled:'Stopped',waiting:'Waiting for WhatsApp alert and images'}[j.phase]||'Processing')+(j.issue?'\n'+j.issue:'')).join('\n\n')||'No future orders have entered this workflow yet.'),[this.t.choice(user,'autoStatus',{shopId:shop.id},'Refresh'),this.t.choice(user,'autoShop',{shopId:shop.id},'⬅️ Back'),home]);
    }else throw Error('Unknown automatic fulfilment action.');
    return true;
  }
  save(job) { job.updated=this.now();this.store.set(this.key(job.shopId,job.orderId),job); }
  jobs() { return this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'autoJob:%'").all().map(r=>this.store.get(r.k)).filter(Boolean); }
  observe(shop,order,items) {
    const config=this.store.get('autoFulfillment:'+shop.id),created=Date.parse(order.createdAt);
    if(!this.configured(shop,config)||!Number.isFinite(created)||created<config.enabledAt||created>this.now()+300000||!items.some(i=>i.status==='PENDING'))return;
    const key=this.key(shop.id,order.id);
    if(this.store.get(key))return;
    this.save({shopId:shop.id,owner:shop.owner,orderId:order.id,number:order.number||order.id,revision:config.revision,jid:config.jid,phase:'waiting',created:this.now(),ids:items.map(i=>i.id),photos:[],sentPhotos:[]});
  }
  alertSent(shopId,orderId,jid,photos=[]) {
    const job=this.store.get(this.key(shopId,orderId));
    if(!job||job.jid!==jid||terminal.has(job.phase))return;
    job.alertSent=true;job.photos=[...new Set(photos.map(p=>p.photo))];this.save(job);
  }
  photoSent(photo,failed=false) {
    if(!photo.orderId||!photo.shopId)return;
    const job=this.store.get(this.key(photo.shopId,photo.orderId));
    if(!job||job.jid!==photo.jid||job.owner!==photo.owner||terminal.has(job.phase))return;
    if(failed){this.review(job,'The product image could not be sent. Check WhatsApp and fulfil this order manually.');return;}
    job.sentPhotos=[...new Set([...job.sentPhotos,photo.photo])];this.save(job);
  }
  notifyAdmin(job,issue,kind='review',stage=job.phase) {
    const shop=this.store.get('sellerShop:'+job.shopId);
    const text='Automatic fulfilment '+(kind==='review'?'needs attention':'is waiting for recovery')+
      '\nShop: '+(shop?.name||job.shopId)+'\nShop ID: '+job.shopId+'\nVendor Telegram ID: '+job.owner+
      '\nOrder: '+job.number+'\nStep: '+stage+'\n'+issue+
      '\nCheck the current Jumia state before any retry. Unconfirmed packing or Ready to Ship writes are not repeated.';
    const id='autoAdminNotice:'+kind+':'+job.shopId+':'+job.orderId;
    this.store.transaction(()=>{
      const telegramKey='supportNotice:'+(kind==='review'?'auto:':'auto-retry:')+job.shopId+':'+job.orderId;
      const previous=this.store.get(telegramKey);
      if(!this.store.get(id)||(previous&&previous.user!==this.t.owner))this.store.set(telegramKey,
        {user:this.t.owner,sourceOwner:job.owner,shopId:job.shopId,text});
      if(!this.store.get(id))this.store.set(id,{user:this.t.owner,sourceOwner:job.owner,shopId:job.shopId,orderId:job.orderId,text,created:this.now(),state:'pending',attempts:0});
    });
  }
  recoverAdminAlerts() {
    if(!/^[1-9]\d*$/.test(String(this.t.owner||'')))return;
    // Reroute unsent notices left by the previous release before any worker
    // can deliver them to a vendor. Sent messages cannot be recalled.
    for(const row of this.store.db.prepare("SELECT id,tenant,payload FROM notifications WHERE id LIKE 'autoReview:%' AND state='pending'").all()){
      const payload=JSON.parse(this.store.unseal(row.payload)),orderId=row.id.split(':').at(-1);
      const job=this.store.get(this.key(row.tenant,orderId))||{shopId:row.tenant,orderId,owner:payload.owner,number:payload.orderNumber||orderId,phase:'review'};
      this.store.transaction(()=>{this.notifyAdmin(job,payload.text,'review');this.store.completeNotification(row.id,'cancelled');});
    }
    for(const {k}of this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'supportNotice:auto:%' OR k LIKE 'supportNotice:auto-retry:%'").all()){
      const notice=this.store.get(k);if(!notice||notice.user===this.t.owner)continue;
      const parts=k.split(':'),shopId=parts[2],orderId=parts[3];
      const job=this.store.get(this.key(shopId,orderId))||{shopId,orderId,owner:notice.user,number:orderId,phase:'review'};
      this.notifyAdmin(job,notice.text,k.startsWith('supportNotice:auto-retry:')?'retry':'review');
    }
  }
  async deliverAdminAlerts() {
    if(!this.t.wa?.online||this.workers.adminRunning)return;
    const jid=this.store.get('sellerAlert:account:'+this.t.owner)?.jid||
      (/^\d{8,16}$/.test(this.t.config?.ownerPhone||'')?this.t.config.ownerPhone+'@s.whatsapp.net':undefined);
    if(!/^\d{8,16}@s\.whatsapp\.net$/.test(jid||''))return;
    this.workers.adminRunning=true;
    try{
    let count=0;
    for(const {k}of this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'autoAdminNotice:%' ORDER BY k").all()){
      const notice=this.store.get(k);
      if(notice?.user!==this.t.owner||notice.state!=='pending'||notice.retryAt>this.now())continue;
      if(count++>=10)break;
      try{await this.t.wa.send(notice.text,jid);this.store.set(k,{...notice,state:'sent',sentAt:this.now()});}
      catch{const attempts=notice.attempts+1;this.store.set(k,{...notice,attempts,retryAt:this.now()+Math.min(300000,30000*2**Math.min(attempts,4))});}
    }
    }finally{this.workers.adminRunning=false;}
  }
  review(job,issue) {
    const stage=job.phase;
    job.phase='review';job.issue=issue;delete job.labels;this.store.remove(this.labelsKey(job));this.save(job);
    this.notifyAdmin(job,issue,'review',stage);
  }
  access(job) {
    const shop=this.store.get('sellerShop:'+job.shopId),config=this.store.get('autoFulfillment:'+job.shopId);
    if(!shop||shop.owner!==job.owner||!(this.store.get('sellerMembership:'+job.owner)||[]).includes('sellerShop:'+shop.id)||!config?.enabled||config.owner!==job.owner||config.revision!==job.revision||config.credentialKey!==shop.credentialKey||config.jid!==job.jid||this.destination(shop)!==job.jid||this.store.get('dropoff:'+shop.id)?.id!==config.hub.id||this.t.writeError(job.owner))throw Error('Automatic setup, access, number or hub changed.');
    return {shop,config,api:this.t.getApi(shop,job.owner)};
  }
  async step(job) {
    let context;
    try{context=this.access(job);}catch{
      const stage=job.phase,config=this.store.get('autoFulfillment:'+job.shopId);
      job.phase='cancelled';job.issue='Setup or access changed; the current Jumia order needs review.';delete job.labels;this.store.remove(this.labelsKey(job));this.save(job);
      if(['pack-attempted','ready-attempted','labels'].includes(stage)||(config?.enabled&&config.revision===job.revision))this.notifyAdmin(job,job.issue,'review',stage);
      return;
    }
    const {shop,config,api}=context;
    if(!this.t.wa?.online||!job.alertSent||job.photos.some(p=>!job.sentPhotos.includes(p))){
      if(this.now()-job.created>300000&&!job.waitAlerted){job.waitAlerted=true;this.save(job);this.notifyAdmin(job,'The vendor order alert or product images are still waiting for WhatsApp acceptance.','retry');}
      return;
    }
    const read=async()=>{const items=await this.items(api,job.orderId,job.shopId);this.access(job);return items;};
    let items=await read();
    if(items.length!==job.ids.length||items.some(i=>!job.ids.includes(i.id)||!['PENDING','READY_TO_SHIP'].includes(i.status)||String(i.shipmentType).toLowerCase()!=='dropshipping'))return this.review(job,'The order changed, was cancelled, or contains items requiring manual fulfilment.');
    if(job.phase==='waiting'){
      if(items.some(i=>i.status!=='PENDING'||i.trackingNumber))return this.review(job,'This order was already packed or updated outside this workflow.');
      const providers=await this.providers(api,items);this.access(job);
      if(!providers.some(h=>h.id===config.hub.id))return this.review(job,'Your saved hub is unavailable for this order or needs a manual tracking code. Choose a hub manually.');
      this.access(job);job.phase='pack-attempted';job.attemptedAt=this.now();this.save(job);
      try{await api.request('/orders/pack',{method:'POST',body:{orderItems:job.ids.map(id=>({id,shipmentProviderId:config.hub.id}))}});}catch{/* Outcome resolved by readback only. */}
      items=await read();
    }
    if(items.some(i=>!['PENDING','READY_TO_SHIP'].includes(i.status)))return this.review(job,'Order status changed during packing. Inspect it before any further action.');
    if(job.phase==='pack-attempted'){
      if(!items.every(i=>i.trackingNumber)){
        if(this.now()-job.attemptedAt>300000)this.review(job,'Packing could not be confirmed after five minutes. Inspect the order before any manual retry.');
        return;
      }
      if(items.some(i=>i.shipmentProviderId&&i.shipmentProviderId!==config.hub.id))return this.review(job,'The package hub does not match the saved hub.');
      const pending=items.filter(i=>i.status==='PENDING');
      this.access(job);job.phase='ready-attempted';job.attemptedAt=this.now();this.save(job);
      if(pending.length)try{await api.request('/orders/ready-to-ship',{method:'POST',body:{orderItemIds:pending.map(i=>i.id)}});}catch{/* Never repeat an uncertain mutation. */}
      items=await read();
    }
    if(job.phase==='ready-attempted'){
      if(!items.every(i=>i.status==='READY_TO_SHIP'&&i.trackingNumber)){
        if(this.now()-job.attemptedAt>300000)this.review(job,'Ready to Ship could not be confirmed after five minutes. Inspect the order before any manual retry.');
        return;
      }
      job.phase='labels';this.save(job);
    }
    if(job.phase==='labels'){
      if(!items.every(i=>i.status==='READY_TO_SHIP'&&i.trackingNumber))return this.review(job,'Order status changed before labels could be delivered.');
      if(!job.labels){
        this.access(job);
        const result=await api.request('/orders/print-labels',{method:'POST',body:{orderItemIds:job.ids}}),labels=result.success?.labels;
        this.access(job);
        const tracking=[...new Set(items.map(i=>i.trackingNumber))];
        if(!Array.isArray(labels)||tracking.some(n=>!labels.some(l=>l.trackingNumber===n)))throw Error('Jumia has not returned all package labels yet.');
        if(labels.reduce((n,l)=>n+(typeof l.label==='string'?l.label.length:0),0)>32000000)throw Error('Shipping labels exceed the delivery size limit. Download them individually from Orders.');
        const prepared=tracking.map(number=>{
          const label=labels.find(l=>l.trackingNumber===number),ids=items.filter(i=>i.trackingNumber===number).map(i=>i.id),returned=label.orderItemIds||label.orderItems;
          if(returned&&(!Array.isArray(returned)||returned.some(id=>!ids.includes(id))||ids.some(id=>!returned.includes(id))))throw Error('Shipping label items do not match this package.');
          if(typeof label.label!=='string'||label.label.length>25000000||Buffer.from(label.label,'base64').subarray(0,5).toString()!=='%PDF-')throw Error('Jumia did not return a valid PDF shipping label.');
          return {tracking:number,pdf:label.label,sent:false};
        });
        this.store.transaction(()=>{this.store.set(this.labelsKey(job),prepared);job.labels=prepared.map(({tracking,sent})=>({tracking,sent}));this.save(job);});
      }
      for(const label of job.labels){
        if(label.sent)continue;
        this.access(job);
        const fresh=await read();
        if(fresh.length!==job.ids.length||fresh.some(i=>!job.ids.includes(i.id)||i.status!=='READY_TO_SHIP')||!fresh.some(i=>i.trackingNumber===label.tracking))return this.review(job,'Order or package status changed before sending the label.');
        this.access(job);
        const cached=this.store.get(this.labelsKey(job))?.find(l=>l.tracking===label.tracking);
        if(!cached?.pdf)throw Error('Saved label is unavailable. Open Orders to download it manually.');
        await this.t.wa.sendDocument(Buffer.from(cached.pdf,'base64'),String(label.tracking).replace(/[^a-z0-9_-]/gi,'').slice(0,80)+'-shipping-label.pdf',shop.name+'\nOrder '+job.number+' · Ready to Ship\nHub: '+config.hub.name+'\nTracking: '+label.tracking+'\nPack the goods and take them to this hub.',job.jid);
        this.access(job);
        this.store.transaction(()=>{label.sent=true;this.save(job);const remaining=(this.store.get(this.labelsKey(job))||[]).filter(l=>l.tracking!==label.tracking);if(remaining.length)this.store.set(this.labelsKey(job),remaining);else this.store.remove(this.labelsKey(job));});
      }
      job.phase='done';delete job.labels;this.store.remove(this.labelsKey(job));this.save(job);this.t.record(job.owner,job.shopId,'Automatic Ready to Ship and WhatsApp labels',job.number);
    }
  }
  async attempt(snapshot) {
    // Re-read immediately before dispatch: another worker may have yielded to
    // deletion, a pause, a new destination or a photo-failure review.
    const key=this.key(snapshot.shopId,snapshot.orderId),job=this.store.get(key);
    if(!job||job.owner!==snapshot.owner||job.revision!==snapshot.revision||terminal.has(job.phase)||job.retryAt>this.now())return;
    const exists=()=>{const current=this.store.get(key);return current?.owner===job.owner&&current.revision===job.revision;};
    try{
      await this.step(job);
      if(exists()){job.failures=0;delete job.retryAt;this.save(job);}
    }catch{
      if(!exists())return; // Do not resurrect a deleted vendor's work.
      job.failures=(job.failures||0)+1;job.retryAt=this.now()+Math.min(300000,30000*2**Math.min(job.failures,4));this.save(job);
      if(job.failures===5)this.notifyAdmin(job,'Jumia or WhatsApp could not complete the saved step after repeated attempts. Recovery will check it again.','retry');
    }
  }
  async tick() {
    if(this.workers.running)return;
    this.workers.running=true;this.running=true;
    try{
      const byOwner=new Map();
      for(const job of this.jobs())if(!terminal.has(job.phase)&&(!job.retryAt||job.retryAt<=this.now())){
        if(!byOwner.has(job.owner))byOwner.set(job.owner,[]);
        byOwner.get(job.owner).push(job);
      }
      const owners=[...byOwner.keys()],active=new Set(),shops=new Set();
      let cursor=owners.length?this.workers.offset%owners.length:0,failure;
      const take=()=>{
        for(let n=0;n<owners.length;n++){
          const index=(cursor+n)%owners.length,queue=byOwner.get(owners[index]);
          const next=queue.findIndex(job=>!shops.has(job.shopId));
          if(next<0)continue;
          cursor=(index+1)%owners.length;
          return queue.splice(next,1)[0];
        }
      };
      // Drain this snapshot without a poll-period sleep between orders. Keep
      // only concurrency promises/PDFs live, interleave sellers, and allow one
      // workflow per shop. Existing Jumia credential-level pacing still applies.
      while(true){
        if(!failure&&!this.t.config?.closing&&!this.t.config?.signal?.aborted){
          while(active.size<this.concurrency){
            const job=take();if(!job)break;
            shops.add(job.shopId);
            const work=Promise.resolve().then(()=>this.attempt(job)).catch(error=>{failure ||= error;})
              .finally(()=>{shops.delete(job.shopId);active.delete(work);});
            active.add(work);
          }
        }
        if(!active.size)break;
        await Promise.race(active);
      }
      this.workers.offset++;
      if(failure)throw failure;
      if(!this.t.config?.closing&&!this.t.config?.signal?.aborted)await this.deliverAdminAlerts();
    }finally{this.workers.running=false;this.running=false;}
  }
}
