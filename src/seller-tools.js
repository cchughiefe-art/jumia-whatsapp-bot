import { StaffManager } from './staff-manager.js';
import { verifiedOrder } from './orders.js';
import { eraseSeller } from './privacy.js';
import { ProductManager } from './product-manager.js';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { arrangeLabels } from './label-layouts.js';
import { readyLabelSheet } from './ready-labels.js';
import { apiDate } from './jumia.js';
import { Billing, freeTrialOrders } from './billing.js';
import { BillingUI } from './billing-ui.js';
import { AutoFulfillment } from './auto-fulfillment.js';

const digest = text => createHash('sha256').update(text).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const token = () => randomBytes(12).toString('hex');
const row = (text, action) => [{ text, callback_data: 'tools:' + action }];
const home = row('🏠 Dashboard', 'home');
const community = { name: 'Community', shops: 50, staff: 20, days: 0, price: 0 };

export class SellerTools {
  constructor(deps) {
    Object.assign(this, deps); this.catalog = new ProductManager(this); this.flows = new Map(); this.links = new Map(); this.nextCheck = 0; this.feedOffset = 0;
    this.readyLabelJobs = new Set();
    this.billing = new Billing(this.store, this.owner);
    this.billingUI = new BillingUI(this);
    this.staffManager = new StaffManager(this);
    this.autoFulfillment = new AutoFulfillment(this);
    if (!this.store.get('serviceBillingMigrated')) {
      this.store.transaction(() => {
        for (const { k } of this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerMembership:%'").all()) {
          const user = k.slice('sellerMembership:'.length);
          if (!this.store.get('subscription:' + user)) this.store.set('subscription:' + user, { name: 'Community', startedAt: Date.now(), expires: null });
        }
        this.store.set('serviceBillingMigrated', true);
      });
    }
  }
  link(user, kind, value) {
    for (const [id, entry] of this.links) if (entry.expires <= Date.now()) this.links.delete(id);
    while (this.links.size >= 2000) this.links.delete(this.links.keys().next().value);
    const id = token(); this.links.set(id, { user, kind, value, expires: Date.now() + 600000 });
    return id;
  }
  choice(user, kind, value, label) { return row(label.slice(0, 60), kind + ':' + this.link(user, kind, value)); }
  record(user, shopId, action, detail = '') {
    this.store.audit({ at: Date.now(), user, shopId, action, detail: String(detail).slice(0, 200) });
    const entries = this.store.get('serviceActivity') || [];
    this.store.set('serviceActivity', [{ at: Date.now(), user, shopId, action, detail: String(detail).slice(0, 200) }, ...entries].slice(0, 500));
  }
  plan(user) {
    this.billing.account(user);
    const plans = this.store.get('servicePlans') || {};
    let subscription = this.store.get('subscription:' + user);
    if (!subscription) {
      const name = user === this.owner ? 'Community' : this.store.get('defaultServicePlan') || 'Community';
      const selected = plans[name] || community;
      subscription = { name: selected.name, startedAt: Date.now(), expires: selected.days ? Date.now() + selected.days * 86400000 : null };
      this.store.set('subscription:' + user, subscription);
    }
    return { ...community, ...(plans[subscription.name] || {}), ...subscription };
  }
  writeError(user) {
    if (user === this.owner) return;
    const plan = this.plan(user);
    if (plan.expires && plan.expires <= Date.now()) return 'Your subscription has expired. Open Plans to request renewal.';
  }
  canConnect(user, shopId) {
    const error = this.writeError(user); if (error) return error;
    const keys = this.store.get('sellerMembership:' + user) || [];
    const owned = keys.map(key => this.store.get(key)).filter(shop => shop?.owner === user);
    if (!owned.some(shop => shop.id === shopId) && owned.length >= this.plan(user).shops) return 'Your plan has reached its shop limit. Open Plans to request more shops.';
  }
  staffError(owner, shop, id) {
    const error = this.writeError(owner); if (error) return error;
    if (!shop.staff?.[id] && Object.keys(shop.staff || {}).length >= this.plan(owner).staff) return 'This shop has reached its staff limit.';
  }
  async shops(user) {
    let shops = (this.store.get('sellerMembership:' + user) || []).map(key => this.store.get(key))
      .filter(shop => shop && (shop.owner === user || ['viewer', 'packing'].includes(shop.staff?.[user])));
    if (user === this.owner) {
      let cache = this.store.get('ownerShopNames');
      if (!cache?.checkedAt || Date.now() - cache.checkedAt > 900000) {
        try {
          const names = {};
          for await (const page of this.ownerApi.pages('/shops', {}, 'shops')) {
            for (const shop of page) if (uuid.test(shop.id)) names[shop.id.toLowerCase()] = String(shop.name || shop.id);
          }
          cache = { names, checkedAt: Date.now() }; this.store.set('ownerShopNames', cache);
        } catch { /* Cached owner shops remain usable during an outage. */ }
      }
      const names = { ...(cache?.names || {}) };
      if (this.config.shopId) names[this.config.shopId] ||= 'Main shop';
      for (const [id, name] of Object.entries(names)) {
        if (shops.some(shop => shop.id === id)) continue;
        const saved = this.store.get('sellerShop:' + id);
        if (saved && saved.owner !== user) continue;
        const shop = saved || { id, name, owner: user, legacy: true };
        this.store.transaction(() => {
          this.store.set('sellerShop:' + id, shop);
          this.store.set('sellerMembership:' + user, [...new Set([...(this.store.get('sellerMembership:' + user) || []), 'sellerShop:' + id])]);
        });
        shops.push(shop);
      }
    }
    return shops;
  }
  async menu(user, chat) {
    this.flows.delete(user);
    const shops = await this.shops(user);
    if (!shops.length) return this.reply(chat, '🏪 Welcome to your seller dashboard\n\nConnect your first Jumia shop to manage orders and products here.\n\n'+(this.billing.account(user).freePilot?'Free pilot: no order charges or credit limit. Connect Jumia, link WhatsApp, then choose Automatic fulfilment in Settings.':'New vendors get '+freeTrialOrders+' free order alerts after connecting an eligible shop. One order covers Telegram and WhatsApp together. No payment needed to test.')+'\n\nThe demo uses sample data and does not change your store. The bot owner can see your Telegram profile, setup progress and last bot activity to help with onboarding.', [
      row('👀 Try the free demo', 'demo'), row('🔗 Connect my shop', 'connect'), row('💳 Free trial and pricing', 'billing'), row('💬 Get help', 'support')
    ]);
    const owned = shops.filter(shop => shop.owner === user);
    const account=owned.length?this.billing.startTrial(user):undefined;
    const trial=owned.length?this.billing.trial(user):undefined;
    const wallet=owned.length?this.billing.balance(user):undefined;
    const credits=account?.freePilot?'\nFree pilot: no order charges or credit limit.':account?.mode==='credits'?'\n'+(trial.granted?'Free trial: '+trial.available+'/'+trial.granted+' free order alerts left'+(trial.held?' · '+trial.held+' reserved':''):trial.eligible?'Free trial starts after connecting an eligible shop.':account.trial?'Free trial already claimed.':'Standard order-credit account.')+'\nTotal order credits: '+wallet.available+' available'+(wallet.available===0?' · top-up needed for new alerts':'')+'\nCancellation updates are free. No automatic payments.':'';
    const name = shops.length === 1 ? shops[0].name : shops.length + ' connected shops';
    const role = owned.length === shops.length ? 'Shop owner' : owned.length ? 'Owner and staff access' : shops.every(shop => shop.staff?.[user] === 'viewer') ? 'View-only access' : 'Packing staff access';
    const alerts = owned.length ? '\nWhatsApp alerts: ' + ((this.store.get('sellerAlert:account:' + user)?.jid || (user === this.owner && this.config.ownerPhone)) ? (this.wa?.online ? 'Connected' : 'Connection needs attention') : 'Not linked yet') : '';
    const recent = owned.filter(shop => {
      const scan = this.store.get('sellerOrderScan:' + shop.id);
      return scan?.lastSuccess > Date.now() - Math.max((this.config.pollSeconds || 30) * 4000,180000) && !scan.failures;
    }).length;
    const checks = owned.length ? '\nOrder checks: ' + recent + '/' + owned.length + ' shops checked recently' + (recent < owned.length ? ' · needs attention' : '') : '';
    const telegram = owned.length ? '\nTelegram alerts: ' + this.store.db.prepare("SELECT COUNT(*) count FROM alert_deliveries WHERE owner=? AND channel='Telegram' AND state IN ('pending','awaiting_credit') AND tenant IN ("+owned.map(()=>'?').join(',')+")").get(user,...owned.map(shop=>shop.id)).count + ' order alerts waiting' : '';
    const setup=owned.length&&!this.store.get('sellerAlert:account:'+user)?.jid&&user!==this.owner?'\n\nTelegram alerts are ready. Next: Settings → WhatsApp alerts to link your number.':'';
    return this.reply(chat, '🏪 Seller Dashboard\n' + name + '\n' + role + credits + checks + telegram + alerts + (owned.length?'\nOrder-status updates: automatic · no per-order subscription':'') + setup + '\n\nWhat would you like to do?', [
      [...row('⏳ Pending', 'pending'), ...row('🚚 Ready to ship', 'ready')],
      [...row('📦 Orders', 'orderMenu'), ...row('🛍 Products', 'catalog')],
      [...row('🖨 Shipping labels', 'labels'), ...row('📋 Activity', 'history')],
      ...(owned.length ? [[...row('🔔 Alert history', 'alertHistory'), ...row('💳 Billing', 'billing')]] : []),
      [...row('⚙️ Settings', 'settings'), ...row('💬 Help', 'help')],
      row('🔄 Refresh dashboard', 'home')
    ]);
  }
  async alertHistory(user, chat, offset = 0) {
    const owns = (await this.shops(user)).some(shop => shop.owner === user);
    if (!owns) return this.reply(chat, 'Only shop owners can view alert delivery history.', [home]);
    const rows = this.store.alertHistory(user, 11, offset);
    const labels = { pending:'Queued · retrying automatically', awaiting_credit:'Waiting for order credits', sent:'Accepted by service', dead:'Failed · needs attention', cancelled:'Cancelled · destination/access changed' };
    const text = rows.slice(0,10).map(entry => entry.shopName + ' · ' + entry.orderNumber + '\n' + entry.channel + ': ' + (labels[entry.state] || entry.state) +
      '\n' + new Date(entry.updated).toLocaleString('en-GB', {timeZone:'Africa/Lagos'}) + ' WAT' +
      (entry.code ? '\nLast issue: ' + entry.code : '')).join('\n\n');
    return this.reply(chat, '🔔 Alert delivery history\n\n' + (text || 'No tracked order alerts on this page.') +
      '\n\nTracking starts with this update. Accepted means Telegram/WhatsApp accepted the message; it does not confirm delivery to your device or that you read it.', [
      row('Refresh', 'alertHistory:' + offset),
      ...(offset ? [row('Previous', 'alertHistory:' + Math.max(0,offset-10))] : []),
      ...(rows.length > 10 ? [row('Next', 'alertHistory:' + (offset+10))] : []),
      row('Connection status', 'health'), home
    ]);
  }
  async settings(user, chat) {
    const shops = await this.shops(user), owns = shops.some(shop => shop.owner === user);
    return this.reply(chat, '⚙️ Settings\n\nManage your connections and preferences.', [
      ...(owns ? [row('📱 WhatsApp alerts', 'whatsapp'), row('🔔 Summaries and reminders', 'schedule'), row('👥 Staff access', 'staffAdmin'), row('📍 Preferred drop-off centre', 'dropoff')] : []),
      ...(owns ? [row('📦 Automatic fulfilment', 'autoSetup'), row('💳 Billing and order credits', 'billing'), row('⚠️ Operations needing review', 'review')] : []),
      row('🩺 Connection status', 'health'), row('Privacy and delete account', 'privacy'),
      ...(owns ? [row('🔗 Connect another shop', 'connect'), row('Disconnect a shop', 'disconnect')] : []),
      ...(owns&&this.billing.account(user).mode==='free'&&((this.store.get('subscription:'+user)?.name||'Community')!=='Community'||Object.keys(this.store.get('servicePlans')||{}).length)?[row('My service plan','plans')]:[]),
      ...(user === this.owner ? [row('🔐 Platform administration', 'admin')] : []), home
    ]);
  }
  async review(user,chat) {
    const owned=new Set((await this.shops(user)).filter(shop=>shop.owner===user).map(shop=>shop.id));
    const rows=this.store.db.prepare("SELECT * FROM write_operations WHERE state IN ('attempted','uncertain') ORDER BY created DESC").all()
      .map(row=>({...row,event:JSON.parse(this.store.unseal(row.body))})).filter(row=>owned.has(row.event.shopId)||(user===this.owner&&!row.event.account)).slice(0,20);
    return this.reply(chat,'Operations needing review\n'+(rows.length?'These requests were not confirmed locally. Recheck their Jumia state before making another change.':'No uncertain writes recorded.'),[...rows.map(row=>[{text:(row.event.path+' · '+(row.event.payload?.products?.[0]?.sellerSku||row.id.slice(0,8))).slice(0,60),callback_data:'tools:reconcile:'+row.id}]),home]);
  }
  async reconcile(user,chat,id) {
    const row=this.store.db.prepare('SELECT * FROM write_operations WHERE id=?').get(id);
    if(!row)throw Error('Operation not found.');
    const event=JSON.parse(this.store.unseal(row.body)),platform=user===this.owner&&!event.account,shop=platform?{id:event.shopId,name:'Platform integration'}:(await this.shops(user)).find(s=>s.id===event.shopId&&s.owner===user);
    if(!shop)throw Error('This operation is not available to your account.');
    const api=platform?this.ownerApi:this.getApi(shop),product=event.payload?.products?.[0];
    if(event.result?.feedId){const result=await api.feedStatus(event.result.feedId);return this.reply(chat,shop.name+'\nJumia feed: '+result.status,[this.choice(user,'resolveOperation',{id},'Mark operation reviewed'),home]);}
    if(product?.sellerSku) {
      const current=await api.variation(product.sellerSku);
      const stock=await this.stock({id:current.variation.id,sku:product.sellerSku},api);
      return this.reply(chat,shop.name+'\nSKU '+product.sellerSku+'\nCurrent stock: '+(stock??'unavailable')+'\nRequested stock: '+(product.stock??'not a stock change')+'\nCurrent listing status: '+(current.variation.businessClients?.find(b=>b.code===this.config.businessClient)?.status||'not supplied')+'\nThis readback does not prove which request caused the current state. No write has been repeated.',[this.choice(user,'resolveOperation',{id},'Mark operation reviewed'),home]);
    }
    return this.reply(chat,shop.name+'\nUnconfirmed '+event.path+'\nRefresh the affected order to inspect packing/tracking before resubmitting. No write has been repeated.',[this.choice(user,'resolveOperation',{id},'Mark operation reviewed'),home]);
  }
  async orderMenu(user, chat) {
    return this.reply(chat, '📦 Orders\n\nActive orders combines Pending, Ready to Ship and Shipped. Choose a status below to filter. Next page shows the rest; Older orders opens earlier history.', [
      row('📋 All active orders', 'orders'),
      [...row('⏳ Pending', 'pending'), ...row('🚚 Ready to ship', 'ready')],
      row('📦 Shipped', 'shipped'),
      [...row('✅ Delivered', 'delivered'), ...row('⚠️ Failed', 'failed')],
      [...row('❌ Cancelled', 'cancelled'), ...row('↩️ Returned', 'returned')], home
    ]);
  }
  async pickShop(user, chat, kind, ownedOnly = false) {
    const shops = (await this.shops(user)).filter(shop => !ownedOnly || shop.owner === user);
    if (!shops.length) return this.reply(chat, 'No eligible shops connected. Tap Connect Jumia.', [row('Connect Jumia', 'connect'), home]);
    if (shops.length === 1) return this.openShop(user, chat, kind, shops[0]);
    return this.reply(chat, 'Choose a shop', [...shops.map(shop => this.choice(user, kind, shop.id, shop.name)), home]);
  }
  async openShop(user, chat, kind, shop) {
    if (kind === 'catalog') return this.catalog.menu(user, chat, shop);
    if (['orders','pending','ready','shipped','delivered','failed','cancelled','returned'].includes(kind)) return this.dashboard(user, chat, 'seller:orders:' + shop.id + (kind === 'orders' ? '' : ':' + ({pending:'PENDING',ready:'READY_TO_SHIP',shipped:'SHIPPED',delivered:'DELIVERED',failed:'FAILED',cancelled:'CANCELED',returned:'RETURNED'}[kind])));
    if (kind === 'search') {
      this.flows.set(user, { kind: 'search', shopId: shop.id, expires: Date.now() + 600000 });
      return this.reply(chat, shop.name + '\nSend a product name or seller SKU.', [home]);
    }
    if (kind === 'dropoff') {
      const saved = this.store.get('dropoff:' + shop.id);
      return this.reply(chat, shop.name + '\n' + (saved ? 'Preferred centre ' + saved.name : 'No saved centre. Choose one when packing an order.'), [
        ...(saved ? [this.choice(user, 'clearDropoff', shop.id, 'Forget this centre')] : []), home
      ]);
    }
    if (kind === 'staff') {
      const rows = Object.entries(shop.staff || {}).map(([id, role]) => this.choice(user, 'removeStaff', { shopId: shop.id, id }, 'Remove ' + id + ' · ' + role));
      return this.reply(chat, shop.name + '\nChoose the staff role to invite. Invitations expire in 15 minutes.', [
        this.choice(user, 'invite', { shopId: shop.id, role: 'viewer' }, 'Invite a viewer'),
        this.choice(user, 'invite', { shopId: shop.id, role: 'packing' }, 'Invite packing staff'), ...rows, home
      ]);
    }
    if (kind === 'disconnect') {
      if (shop.legacy) return this.reply(chat, 'This is the server owner connection. Its API credentials are managed in the server settings.', [home]);
      return this.reply(chat, 'Disconnect ' + shop.name + '? Its staff access, reminders and WhatsApp alerts will stop.', [
        this.choice(user, 'confirmDisconnect', shop.id, 'Confirm disconnect'), home
      ]);
    }
  }
  async search(user, chat, flow, text) {
    const shop = (await this.shops(user)).find(entry => entry.id === flow.shopId);
    if (!shop) throw new Error('This shop is no longer connected.');
    const api = this.getApi(shop);
    const words = text.toLowerCase().trim().split(/\s+/);
    if (text.length < 2 || text.length > 100) return this.reply(chat, 'Enter 2–100 characters from the name or SKU.', [home]);
    const matches = []; let pages = 0;
    for await (const page of api.products({ shopId: shop.id })) {
      for (const product of page) for (const variant of product.variations || []) {
        const label = [product.name, variant.variation, variant.sellerSku].filter(Boolean).join(' · ');
        if (uuid.test(variant.id) && variant.sellerSku && words.every(word => label.toLowerCase().includes(word))) {
          matches.push({ shopId: shop.id, id: variant.id, sku: variant.sellerSku, label, photo: this.photo(product, variant) });
        }
      }
      if (matches.length >= 10 || ++pages >= 10) break;
    }
    this.flows.delete(user);
    return this.reply(chat, matches.length ? 'Choose the product. Refine your search if it is not listed.' : 'No matches in the searched catalog pages. Try an exact SKU.', [
      ...matches.slice(0, 10).map(match => this.choice(user, 'product', match, match.label)), row('Search again', 'search'), home
    ]);
  }
  async product(user, chat, value, showPhoto = false) {
    const shop = (await this.shops(user)).find(entry => entry.id === value.shopId);
    if (!shop) throw new Error('Shop access has changed.');
    const current = await this.stock(value, this.getApi(shop));
    if (showPhoto&&value.photo) await this.telegram('sendPhoto', { chat_id: chat, photo: value.photo, caption: value.label.slice(0, 700) }).catch(() => {});
    return this.reply(chat, shop.name + '\n' + value.label + '\nCurrent stock ' + (current ?? 'unavailable'), [
      ...(value.photo?[this.choice(user,'productPhoto',value,'🖼 Product photo')]:[]),
      ...(shop.owner === user ? [this.choice(user, 'quantity', value, 'Change stock'),
        this.choice(user,'catalogEdit',{...value,field:'name'},'Edit product name'),
        this.choice(user,'catalogEdit',{...value,field:'description'},'Edit description'),
        this.choice(user,'catalogEdit',{...value,field:'variation'},'Edit variation'),
        this.choice(user,'catalogEdit',{...value,field:'attributes'},'Edit specifications'),
        this.choice(user,'catalogEdit',{...value,field:'brand'},'Change brand'),
        this.choice(user,'catalogPrice',value,'Change price'),
        this.choice(user,'catalogStatus',{...value,status:'ACTIVE'},'Activate listing'),
        this.choice(user,'catalogStatus',{...value,status:'INACTIVE'},'Deactivate listing')] : []), row('Search again', 'search'), home
    ]);
  }
  async stockConfirm(user, chat, draft) {
    const shop = (await this.shops(user)).find(entry => entry.id === draft.shopId && entry.owner === user);
    if (!shop || this.writeError(user)) throw new Error(this.writeError(user) || 'Shop access changed.');
    if (draft.used) return this.reply(chat, 'This confirmation was already used. Check the latest update.', [home]);
    draft.used = true;
    const api = this.getApi(shop);
    const { variation } = await api.variation(draft.sku);
    if (variation.id !== draft.id || variation.businessClients?.find(entry => entry.code === this.config.businessClient)?.qc?.status !== 'APPROVED') throw new Error('The listing identity or approval changed. Search again.');
    const current = await this.stock(draft, api);
    if (current === undefined || current !== draft.current) return this.reply(chat, 'Stock changed or could not be verified. Search again to review it.', [row('Search products', 'search'), home]);
    if (this.store.get('sellerShop:' + shop.id)?.owner !== user || this.writeError(user)) throw new Error('Shop access or subscription changed.');
    const id = await api.feed('stock', { id: draft.id, sellerSku: draft.sku, stock: draft.target });
    if (!uuid.test(id)) throw new Error('Jumia returned an unexpected feed reference. Check Vendor Center before retrying.');
    this.store.set('toolFeed:' + id, { createdAt: Date.now(), user, shopId: shop.id, variant: { id: draft.id, sku: draft.sku }, target: draft.target });
    this.record(user, shop.id, 'Stock submitted', draft.sku + ' → ' + draft.target);
    return this.reply(chat, shop.name + '\nStock submitted. Jumia is processing the update.', [row('Check update', 'feed:' + id), home]);
  }
  async feed(user, chat, id) {
    const update = this.store.get('toolFeed:' + id);
    const shop = (await this.shops(user)).find(entry => entry.id === update?.shopId && entry.owner === user);
    if (!update || update.user !== user || !shop) throw new Error('This update is not available to your account.');
    const api = this.getApi(shop); const result = await api.feedStatus(id);
    const current = result.status === 'COMPLETED' && !Number(result.failed) ? await this.stock(update.variant, api) : undefined;
    return this.reply(chat, shop.name + '\nUpdate ' + (Number(result.failed) ? 'failed or partly failed' : result.status || 'pending') +
      (current === undefined ? '' : '\nCurrent stock ' + current + ' · requested ' + update.target), [row('Refresh update', 'feed:' + id), home]);
  }
  async offerLabel(chat, label, shopId) {
    const user = String(chat), now = Date.now();
    const labels = (this.store.get('labelSheet:' + user) || []).filter(entry => entry.expires > now && entry.number !== label.trackingNumber);
    const total = labels.reduce((n, entry) => n + entry.pdf.length, 0) + label.label.length;
    if (label.label.length > 24_000_000 || total > 32_000_000) return this.reply(chat, 'The original label was sent. Clear the label sheet before adding more.', [row('Label sheet', 'labels'), home]);
    if (!shopId) throw new Error('A shop reference is required for saved labels.');
    const id = token(); labels.push({ id, shopId, pdf: label.label, number: label.trackingNumber, expires: now + 1800000, selected: false });
    this.store.set('labelSheet:' + user, labels.slice(-10));
    return this.reply(chat, 'Print options for ' + label.trackingNumber, [row('Centred on A4', 'labelCenter:' + id), row('Add to A4 label sheet', 'labelAdd:' + id), home]);
  }
  async sendPdf(chat, bytes, name) {
    const body = new FormData(); body.set('chat_id', String(chat));
    body.set('document', new Blob([bytes], { type: 'application/pdf' }), name);
    return this.telegram('sendDocument', body);
  }
  async readyLabels(user, chat, shopId, channel = 'telegram') {
    if (!['telegram', 'whatsapp'].includes(channel)) throw Error('Unknown label destination.');
    const access = async () => {
      const shop = (await this.shops(user)).find(shop => shop.id === shopId);
      if (!shop || (shop.owner !== user && shop.staff?.[user] !== 'packing')) throw Error('Only the owner or packing staff can download this shop’s labels.');
      if (channel === 'whatsapp' && shop.owner !== user) throw Error('Only the owner can send labels to their linked WhatsApp.');
      return shop;
    };
    const destination = () => this.store.get('sellerAlert:account:' + user)?.jid || (user === this.owner && this.config.ownerPhone ? this.config.ownerPhone + '@s.whatsapp.net' : undefined);
    const shop = await access(), jid = channel === 'whatsapp' ? destination() : undefined;
    if (channel === 'whatsapp' && (!jid || !this.wa?.online)) throw Error('Link WhatsApp in Settings and wait for it to connect before sending labels.');
    const key = user + ':' + shopId;
    if (this.readyLabelJobs.has(key)) throw Error('The A4 labels for this shop are already being prepared.');
    this.readyLabelJobs.add(key);
    try {
      if (channel === 'telegram') await this.reply(chat, shop.name + '\nCollecting all Ready to Ship package labels…', [home]);
      const sheet = await readyLabelSheet(this.getApi(shop, user), shop.id, { authorize: access });
      await access();
      if (!sheet.labels) {
        const text = shop.name + '\nNo Ready to Ship labels found.';
        if (channel === 'telegram') await this.reply(chat, text, [home]);
        return text;
      }
      const name = 'jumia-ready-labels-' + shop.id + '-a4.pdf';
      const summary = shop.name + '\n' + sheet.orders + ' orders · ' + sheet.labels + ' package labels · ' + sheet.pages + ' A4 page' + (sheet.pages === 1 ? '' : 's') + '\nUp to four labels per page. Print on A4 at 100% / Actual size.';
      if (channel === 'whatsapp') {
        if (destination() !== jid || !this.wa.online) throw Error('WhatsApp connection changed. Request the labels again.');
        await this.wa.sendDocument(sheet.pdf, name, summary, jid);
      } else await this.sendPdf(chat, sheet.pdf, name);
      this.record(user, shop.id, 'Ready to Ship A4 labels sent', sheet.labels + ' labels via ' + channel);
      if (channel === 'telegram') await this.reply(chat, summary, [row('Shipping labels', 'labels'), home]);
      return summary;
    } finally { this.readyLabelJobs.delete(key); }
  }
  async labelAction(user, chat, action, id) {
    const shops = await this.shops(user);
    const allowed = new Set(shops.map(shop=>shop.id));
    const labels = (this.store.get('labelSheet:' + user) || []).filter(entry => entry.expires > Date.now() && allowed.has(entry.shopId));
    this.store.set('labelSheet:' + user, labels);
    if (action === 'labelClear') { this.store.remove('labelSheet:' + user); return this.reply(chat, 'Label sheet cleared.', [home]); }
    if (action === 'labelBuild') {
      const selected = labels.filter(entry => entry.selected);
      if (!selected.length) return this.reply(chat, 'Download a shipping label and tap Add to A4 label sheet first.', [home]);
      await this.sendPdf(chat, await arrangeLabels(selected.map(entry => entry.pdf), 'pair'), 'jumia-labels-a4.pdf');
      return this.reply(chat, 'A4 label sheet sent. Print at 100% and check barcode readability.', [home]);
    }
    const label = labels.find(entry => entry.id === id);
    if (action === 'labelCenter' || action === 'labelAdd') {
      if (!label) throw new Error('This saved label expired. Download it again from the order.');
      if (action === 'labelCenter') return this.sendPdf(chat, await arrangeLabels([label.pdf], 'center'), 'jumia-label-centred-a4.pdf');
      label.selected = true; this.store.set('labelSheet:' + user, labels);
    }
    const ready = shops.filter(shop => shop.owner === user || shop.staff?.[user] === 'packing');
    return this.reply(chat, 'Ready to Ship → A4 PDF\nChoose a shop to collect all its current labels automatically. Up to four labels per page.\n\n' + labels.filter(entry => entry.selected).length + ' manual labels selected. Saved PDFs expire after 30 minutes.', [
      ...ready.flatMap(shop => [this.choice(user, 'readyLabels', { shopId: shop.id }, 'A4 PDF · ' + shop.name),
        ...(shop.owner === user ? [this.choice(user, 'readyLabelsWa', { shopId: shop.id }, 'A4 to WhatsApp · ' + shop.name)] : [])]),
      row('Build manual sheet · two per page', 'labelBuild'), row('Clear saved labels', 'labelClear'), home]);
  }
  async invite(user, chat, value) {
    if (!['viewer','packing'].includes(value.role)) throw new Error('Invalid staff role.');
    const ids=[...new Set(value.shopIds||[value.shopId])];
    const owned=await this.shops(user),shops=ids.map(id=>owned.find(entry=>entry.id===id&&entry.owner===user));
    if(!ids.length||ids.length>50||shops.some(shop=>!shop))throw new Error('Only the shop owner can invite staff.');
    for(const shop of shops){const error=this.staffError(user,shop);if(error)throw new Error(error);}
    const code=token();
    this.store.set('staffInvite:'+digest(code),{owner:user,shopId:ids[0],shopIds:ids,role:value.role,expires:Date.now()+900000});
    const bot=await this.telegram('getMe',{}).catch(()=>null);
    const url=/^[A-Za-z0-9_]+$/.test(bot?.username||'')?'https://t.me/'+bot.username+'?start=invite_'+code:undefined;
    return this.reply(chat,shops.map(shop=>shop.name).join('\n')+'\nInvitation for '+value.role+'\nExpires in 15 minutes and works once. Share it only with your intended staff member.\n\n'+(url||'Ask the staff member to send /join '+code),[row('Manage staff','staffAdmin'),home]);
  }
  async join(user, chat, code) {
    if(!/^[a-f0-9]{24}$/.test(code))throw new Error('Invalid invitation.');
    let names;
    this.store.transaction(()=>{
      const invite=this.store.get('staffInvite:'+digest(code)),ids=invite&&(invite.shopIds||[invite.shopId]);
      if(!invite||invite.expires<=Date.now()||!['viewer','packing'].includes(invite.role)||!Array.isArray(ids)||!ids.length||ids.length>50)throw new Error('The invitation expired or was revoked.');
      const shops=[...new Set(ids)].map(id=>this.store.get('sellerShop:'+id));
      if(shops.some(shop=>!shop||shop.owner!==invite.owner))throw new Error('The invitation expired or was revoked.');
      if(user===invite.owner)throw new Error('You already own this shop.');
      for(const shop of shops){const error=this.staffError(shop.owner,shop,user);if(error)throw new Error(error);}
      for(const shop of shops)this.store.set('sellerShop:'+shop.id,{...shop,staff:{...shop.staff,[user]:invite.role}});
      this.store.set('sellerMembership:'+user,[...new Set([...(this.store.get('sellerMembership:'+user)||[]),...shops.map(shop=>'sellerShop:'+shop.id)])]);
      this.store.remove('staffInvite:'+digest(code));names=shops.map(shop=>shop.name).join(', ');
    });
    this.record(user,undefined,'Staff invitation accepted',names);
    return this.reply(chat,'You now have staff access to '+names,[home]);
  }
  async removeStaff(user, chat, value) {
    const shop = (await this.shops(user)).find(entry => entry.id === value.shopId && entry.owner === user);
    if (!shop) throw new Error('Only the shop owner can remove staff.');
    this.store.transaction(() => {
      const staff = { ...shop.staff }; delete staff[value.id];
      this.store.set('sellerShop:' + shop.id, { ...shop, staff });
      this.store.set('sellerMembership:' + value.id, (this.store.get('sellerMembership:' + value.id) || []).filter(key => key !== 'sellerShop:' + shop.id));
    });
    this.store.set('labelSheet:' + value.id, (this.store.get('labelSheet:' + value.id) || []).filter(label=>label.shopId!==shop.id));
    this.record(user, shop.id, 'Staff removed', value.id);
    return this.reply(chat, 'Staff access removed from ' + shop.name, [home]);
  }
  async disconnect(user, chat, id) {
    const shop = (await this.shops(user)).find(entry => entry.id === id && entry.owner === user && !entry.legacy);
    if (!shop) throw new Error('This connection cannot be removed from your account.');
    this.store.transaction(() => {
      for (const person of [user, ...Object.keys(shop.staff || {})]) {
        this.store.set('sellerMembership:' + person, (this.store.get('sellerMembership:' + person) || []).filter(key => key !== 'sellerShop:' + id));
      }
      for (const person of [user,...Object.keys(shop.staff || {})]) this.store.set('labelSheet:' + person,(this.store.get('labelSheet:' + person)||[]).filter(label=>label.shopId!==id));
      this.store.remove('autoFulfillment:'+id);
      for(const {k}of this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'autoJob:%'").all())if(this.store.get(k)?.shopId===id){const job=this.store.get(k);this.store.remove('autoLabels:'+id+':'+job.orderId);this.store.remove(k);}
      this.store.remove('sellerShop:' + id); this.store.remove('sellerAlert:' + id);
      this.store.set('sellerAlertShops', (this.store.get('sellerAlertShops') || []).filter(value => value !== id));
      const otherShops = this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerShop:%'").all().map(row => this.store.get(row.k));
      if (!otherShops.some(entry => entry?.credentialKey === shop.credentialKey)) this.store.remove(shop.credentialKey);
      for (const { k } of this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'staffInvite:%'").all()) {
        if (this.store.get(k)?.shopId === id) this.store.remove(k);
      }
    });
    for (const [key, link] of this.links) if (link.value?.shopId === id || link.value === id) this.links.delete(key);
    this.cancel?.(user);this.record(user, id, 'Shop disconnected', shop.name);
    return this.reply(chat, shop.name + ' disconnected.', [home]);
  }
  async health(user, chat) {
    const shops = await this.shops(user); const lines = [];
    for (const shop of shops) {
      try {
        for await (const page of this.getApi(shop).orders({ shopId: shop.id, size: 1,
          createdAfter: apiDate(Date.now() - 86400000), createdBefore: apiDate(Date.now()) })) { void page; break; }
        lines.push(shop.name + ' · API reachable');
      }
      catch(error) { lines.push(shop.name + (error.status===401||error.status===403?' · credentials need attention':' · temporarily unavailable; try again')); }
    }
    return this.reply(chat, 'Connections\nWhatsApp ' + (this.wa.online ? 'connected' : 'offline') + '\n' + (lines.join('\n') || 'No shops connected') +
      '\n'+(shops.some(shop=>shop.owner===user)?'Reconnect Jumia only if credentials need attention. ':'Ask the shop owner to resolve connection problems. ')+
      'If WhatsApp is offline, the server owner needs to reconnect the sending session.', [...(shops.some(shop=>shop.owner===user)?[row('Reconnect Jumia', 'connect')]:[]),row('Check again', 'health'), home]);
  }
  async summary(user, since = Date.now() - 86400000) {
    const shops = (await this.shops(user)).filter(shop => shop.owner === user); const lines = [];
    for (const shop of shops) {
      let pending = 0, ready = 0, recent = 0;
      const api=this.getApi(shop);
      for await (const page of api.orders({ shopId: shop.id, country: this.config.country,
        createdAfter: apiDate(Date.now() - 89 * 86400000), createdBefore: apiDate(Date.now()), sort: 'DESC', size: 50 })) {
        for (const order of page) {
          const verified=await verifiedOrder(api,order,shop.id);if(!verified)continue;
          if (Date.parse(order.createdAt) >= since) recent++;
          if (verified.itemStatuses.includes('PENDING')) pending++;
          if (verified.itemStatuses.includes('READY_TO_SHIP')) ready++;
        }
      }
      const failed = this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'toolFeed:%' OR k LIKE 'sellerFeed:%'").all()
        .map(row => this.store.get(row.k)).filter(feed => feed.shopId === shop.id && feed.failed && feed.terminalAt >= since).length;
      lines.push(shop.name + '\nNew orders ' + recent + ' · Pending ' + pending + ' · Ready to Ship ' + ready + '\nFailed bot stock updates ' + failed);
    }
    return lines.join('\n\n') || 'No owned shops connected.';
  }
  async schedule(user, chat) {
    const setting = this.store.get('sellerSchedule:' + user) || {};
    return this.reply(chat, 'Summaries and reminders · Lagos time\nDaily summary ' + (setting.time || 'off') +
      '\nPending-order reminder ' + (setting.remindHours ? 'every ' + setting.remindHours + ' hours' : 'off') +
      '\nSend /digest HH:MM or /digest off. Send /remind HOURS (1–72), or /remind off.', [
      row('Summary now', 'summary'), row('Daily at 8 am', 'digest8'), row('Remind every 4 hours', 'remind4'),
      ...(setting.time?[row('Turn daily summary off','digestOff')]:[]),...(setting.remindHours?[row('Turn reminders off','remindOff')]:[]),home
    ]);
  }
  async ticket(user, chat, message, planName) {
    if (message.length < 5 || message.length > 1000 || /credentials|refresh[_ ]?token|client[_ ]?secret|[A-Za-z0-9_-]{60}/i.test(message)) throw new Error('Describe the issue in 5–1000 characters without passwords or API tokens.');
    const tickets = this.store.get('supportTickets') || [];
    if (tickets.filter(entry => entry.user === user && entry.status === 'open').length >= 3) throw new Error('You already have three open requests. Open My requests to follow them.');
    const id = randomUUID();
    this.store.set('supportTickets', [{ id, user, message, planName, status: 'open', at: Date.now(), replies: [] }, ...tickets].slice(0, 500));
    return this.reply(chat, 'Request saved · ' + id.slice(0, 8) + '\nThe bot owner can reply through Support.', [row('My requests', 'tickets'), home]);
  }
  async tickets(user, chat) {
    const tickets = (this.store.get('supportTickets') || []).filter(entry => user === this.owner || entry.user === user);
    return this.reply(chat, tickets.slice(0, 10).map(entry => entry.id + '\n' + entry.status + ' · ' + entry.message +
      (entry.replies.length ? '\nLatest reply ' + entry.replies.at(-1).message : '')).join('\n\n') || 'No support requests.', [home]);
  }
  async plans(user, chat) {
    if(this.billing.account(user).mode==='credits')return this.billingUI.page(user,chat);
    const current = this.plan(user), plans = Object.values(this.store.get('servicePlans') || {});
    return this.reply(chat, 'Your plan ' + current.name + '\nShop limit ' + current.shops + ' · Staff per shop ' + current.staff +
      '\nExpiry ' + (current.expires ? new Date(current.expires).toLocaleDateString('en-GB') : 'ongoing') +
      '\nPlan requests are reviewed by the bot owner. Payment is arranged with the owner.', [
      ...plans.map(plan => this.choice(user, 'requestPlan', plan.name, plan.name + ' · NGN ' + plan.price + ' / ' + plan.days + ' days')),
      row('Ask about a plan', 'support'), home
    ]);
  }
  async admin(user, chat) {
    if (user !== this.owner) throw new Error('Only the bot owner can open this screen.');
    const memberships = this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerMembership:%'").all();
    const shops = this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerShop:%'").all();
    const open = (this.store.get('supportTickets') || []).filter(entry => entry.status === 'open').length;
    return this.reply(chat, 'Admin overview\nSeller/staff accounts ' + memberships.length + '\nConnected shops ' + shops.length +
      '\nOpen support requests ' + open + '\nQueued updates ' + this.store.db.prepare("SELECT COUNT(*) n FROM kv WHERE k LIKE 'serviceNotice:%' OR k LIKE 'supportNotice:%'").get().n + '\nPending owner notices ' + this.store.db.prepare('SELECT COUNT(*) n FROM outbox').get().n + '\nWhatsApp ' + (this.wa.online ? 'connected' : 'offline') +
      '\n\n/plan_set NAME SHOP_LIMIT STAFF_LIMIT DAYS PRICE_NGN\n/default_plan NAME\n/grant_plan TELEGRAM_ID NAME\n/reply_ticket TICKET_ID MESSAGE\n/close_ticket TICKET_ID', [row('👥 Vendor onboarding','vendors:all:0'), row('Billing administration','billingAdmin'), row('Support inbox', 'tickets'), home]);
  }
  async demo(chat, step = 'home') {
    const text = { home: 'Demo shop\nSample data for a prospective seller. Choose a task to try.',
      order: 'Demo shop · Sample order 100001\nBlue phone case · Qty 1\nStatus Pending\nTap Pack sample order.',
      packed: 'Demo sample packed\nTracking DEMO-001\nNext step Ready to Ship.',
      ready: 'Demo sample Ready to Ship\nA real order would now offer its Jumia shipping label.',
      stock: 'Demo product · Blue phone case\nCurrent stock 3\nSample requested total 10',
      stockDone: 'Demo stock updated to 10. You can now explore the other sample actions.' };
    const buttons = step === 'order' ? [row('Pack sample order', 'demo:packed')] : step === 'packed' ? [row('Ready to Ship', 'demo:ready')]
      : step === 'stock' ? [row('Confirm sample stock', 'demo:stockDone')]
      : [row('View sample order', 'demo:order'), row('Try sample stock update', 'demo:stock')];
    return this.reply(chat, text[step] || text.home, [...buttons, row('Connect my Jumia shop', 'connect'), home]);
  }
  async handle(user, chat, input, action = '', callbackId, updateId,message) {
    if((action&&!action.startsWith('tools:catalog'))||['/start','/menu','/cancel','/tools'].includes(input))this.catalog.cancelLookup(user);
    const join = input.match(/^\/(?:join\s+|start\s+invite_)([a-f0-9]{24})$/);
    const toolAction = action.startsWith('tools:');
    const command = input.match(/^\/(labels|digest|remind|plan_set|default_plan|grant_plan|reply_ticket|close_ticket|billing|billing_bank)(?:\s+(.*))?$/s);
    if (action && !toolAction) this.flows.delete(user);
    if(action||input.startsWith('/'))this.store.remove('billingReceiptFlow:'+user);
    if(!action&&!input.startsWith('/')&&!this.flows.has(user)){
      const receipt=this.store.get('billingReceiptFlow:'+user);if(receipt)this.flows.set(user,receipt);
    }
    const flow = this.flows.get(user);
    const legacyStaff = this.config.shopId && (this.store.get('staff:' + this.config.shopId) || []).some(entry => entry.id === user);
    const dashboardNav = !legacyStaff && (['/start','/menu','/tools','/cancel'].includes(input) || action === 'home:menu' || action === 'home:setup');
    const newStart = (/^\/start(?:\s|$)/.test(input) || action === 'home:menu') && user !== this.owner &&
      !legacyStaff && !(this.store.get('sellerMembership:' + user) || []).length;
    const freePilotJoin=/^\/start(?:@\w+)? freepilot_[a-f0-9]{32}$/.test(input);
    if (!toolAction && !join && !command && !newStart && !dashboardNav && !freePilotJoin && !(flow && !action && !input.startsWith('/')) && input !== '/tools') return false;
    if (updateId !== undefined && !this.store.acceptMessage('telegram:' + updateId)) return true;
    if (toolAction) this.flows.delete(user);
    if (action && callbackId) await this.telegram('answerCallbackQuery', { callback_query_id: callbackId }).catch(() => {});
    try {
      if(await this.autoFulfillment.handle(user,chat,input,action))return true;
      if(await this.billingUI.handle(user,chat,input,action,message))return true;
      if (join) { await this.join(user, chat, join[1]); return true; }
      if (newStart || dashboardNav) { if(input==='/cancel')this.cancel?.(user);await this.menu(user, chat); return true; }
      if (command) {
        if (command[1] === 'labels') await this.labelAction(user, chat, 'labels');
        else await this.command(user, chat, command[1], command[2] || '');
        return true;
      }
      if (input === '/tools') { await this.menu(user, chat); return true; }
      if (!toolAction && !action && flow) {
        if (!input.trim()) { await this.reply(chat, 'This step needs a text reply. Use the buttons to leave this form or send the requested value.', [home]); return true; }
        if (flow.expires <= Date.now()) { this.flows.delete(user); throw new Error('This step expired. Open Seller tools again.'); }
        if (flow.kind === 'catalogInput') await this.catalog.input(user, chat, input);
        if (flow.kind === 'search') await this.search(user, chat, flow, input);
        if (flow.kind === 'whatsapp') {
          const result = await this.alerts(user, chat, 'alertSet', input.replace(/[ +()-]/g, ''));
          const challenge = this.store.get('sellerAlert:account:' + user)?.challenge;
          if (['sent', 'existing'].includes(result?.status) && challenge?.expires > Date.now()) {
            this.flows.set(user, { kind: 'verify', expires: challenge.expires });
            await this.reply(chat, 'Enter the six-digit verification code sent to your WhatsApp number. You can resend it or change the number below.', [row('Resend code', 'resendVerify'), row('Change number', 'whatsapp'), home]);
          } else if (result?.status === 'verified') this.flows.delete(user);
        }
        if (flow.kind === 'verify') {
          const result = await this.alerts(user, chat, 'alertVerify', input);
          if (result?.status !== 'incorrect') this.flows.delete(user);
        }
        if (flow.kind === 'support') { this.flows.delete(user); await this.ticket(user, chat, input); }
        if (flow.kind === 'quantity') {
          if (!/^(0|[1-9]\d{0,6})$/.test(input) || Number(input) > 1000000) throw new Error('Enter a stock total from 0 to 1,000,000.');
          const shop = (await this.shops(user)).find(shop => shop.id === flow.value.shopId && shop.owner === user);
          if (!shop || this.writeError(user)) throw new Error(this.writeError(user) || 'Shop access changed.');
          const current = await this.stock(flow.value, this.getApi(shop));
          if (current === undefined) throw new Error('Current stock could not be verified. Search again.');
          this.flows.delete(user);
          if (current === Number(input)) { await this.reply(chat, 'Jumia already shows that stock total.', [home]); return true; }
          const draft = { ...flow.value, current, target: Number(input), used: false };
          await this.reply(chat, shop.name + '\n' + draft.label + '\nStock ' + current + ' → ' + input, [this.choice(user, 'stockConfirm', draft, 'Confirm stock update'), home]);
        }
        return true;
      }
      const [, operation, key] = action.split(':');
      if (operation === 'home') await this.menu(user, chat);
      else if (operation === 'staffAdmin') await this.staffManager.handle(user,chat,key);
      else if (operation === 'settings') await this.settings(user, chat);
      else if (operation === 'alertHistory') await this.alertHistory(user, chat, /^\d{1,5}$/.test(key || '') ? Number(key) : 0);
      else if (operation === 'privacy') {
        await this.reply(chat,'Privacy and live-data deletion\nDisconnect removes a shop connection. Delete account also removes your live bot drafts, cached labels, alerts and memberships. It does not delete Jumia listings or orders. Resolve any remaining paid order-credit balance before deletion; unused free trial and gift credits are forfeited. Your Telegram profile and onboarding progress are visible only to the bot owner for setup support and are removed by Delete account. Live billing records are removed; hashed payment-reference, gift-confirmation and trial-claim markers remain to prevent duplicate credit or repeated trials. Security audit records are retained for 180 days; backup snapshots expire separately after 14 automatic snapshots. Previously sent Telegram/WhatsApp messages cannot be recalled by this deletion.',[...(user!==this.owner?[this.choice(user,'eraseAccount',{},'Delete my live bot account')]:[]),home]);
      } else if (operation === 'eraseAccount') {
        const link=this.links.get(key);if(user===this.owner||!link||link.user!==user||link.kind!=='eraseAccount'||link.expires<=Date.now())throw Error('Deletion link expired.');
        const code=this.store.stage(user,{kind:'eraseAccount'});
        await this.reply(chat,'Confirm deletion of your live bot account and all connected shop access. Jumia products and orders remain on Jumia.',[row('Confirm account deletion','eraseConfirm:'+code),home]);
      } else if (operation === 'eraseConfirm') {
        if(user===this.owner||this.store.consume(user,key).kind!=='eraseAccount')throw Error('Invalid deletion confirmation.');
        eraseSeller(this.store,user);for(const [id,link]of this.staffManager.links)if(link.user===user)this.staffManager.links.delete(id);this.cancel?.(user);this.flows.delete(user);for(const [id,link]of this.links)if(link.user===user)this.links.delete(id);
        await this.reply(chat,'Your live bot account was deleted. Audit and backup retention still applies. Send /start if you want to connect again.',[home]);
      } else if (operation === 'review') await this.review(user,chat);
      else if (operation === 'reconcile') await this.reconcile(user,chat,key);
      else if (operation === 'orderMenu') await this.orderMenu(user, chat);
      else if (operation === 'help') await this.reply(chat, '💬 Help\n\nOrders: open an order to pack it or get its shipping label.\nProducts: browse listings, change stock or add a product. Only shop owners can change listings.\nSettings: link WhatsApp, manage staff and set reminders.\n\nTap Dashboard or send /start whenever you want to start again. Product drafts can be resumed from Products.', [row('Contact support', 'support'), row('My support requests', 'tickets'), home]);
      else if (operation === 'connect') {
        this.begin(user);
        await this.reply(chat, 'Connect Jumia\nOpen Vendor Center API settings and copy your Client ID and Refresh Token.\n\nSend /credentials CLIENT_ID REFRESH_TOKEN here. The message is deleted before verification. Setup expires in 10 minutes.', [home]);
      } else if (['catalog', 'search', 'orders', 'pending', 'ready', 'shipped', 'delivered', 'failed', 'cancelled', 'returned'].includes(operation) && !key) await this.pickShop(user, chat, operation);
      else if (['staff', 'disconnect', 'dropoff'].includes(operation) && !key) await this.pickShop(user, chat, operation, true);
      else if (operation === 'whatsapp') {
        this.flows.set(user, { kind: 'whatsapp', expires: Date.now() + 300000 });
        await this.reply(chat, 'Send your WhatsApp number, including country code. One verified number receives alerts for all your shops.', [row('Enter verification code', 'verify'), row('Turn WhatsApp alerts off', 'alertsOff'), home]);
      } else if (operation === 'verify' || operation === 'resendVerify') {
        let challenge = this.store.get('sellerAlert:account:' + user)?.challenge;
        if (operation === 'resendVerify' && challenge?.jid) {
          await this.alerts(user, chat, 'alertResend', challenge.jid.split('@')[0]);
          challenge = this.store.get('sellerAlert:account:' + user)?.challenge;
        }
        if (challenge?.expires > Date.now() && challenge.attempts < 5) {
          this.flows.set(user, { kind: 'verify', expires: challenge.expires });
          await this.reply(chat, 'Enter the six-digit code for WhatsApp ending ' + challenge.jid.split('@')[0].slice(-4) + '.', [row('Resend code', 'resendVerify'), row('Change number', 'whatsapp'), home]);
        } else {
          this.flows.set(user, { kind: 'whatsapp', expires: Date.now() + 300000 });
          await this.reply(chat, 'There is no active verification code. Send your WhatsApp number including country code to request one.', [home]);
        }
      } else if (operation === 'alertsOff') await this.alerts(user, chat, 'alertSet', 'off');
      else if (operation === 'health') await this.health(user, chat);
      else if (operation === 'summary') await this.reply(chat, await this.summary(user), [home]);
      else if (operation === 'schedule') await this.schedule(user, chat);
      else if (operation === 'digest8') await this.command(user, chat, 'digest', '08:00');
      else if (operation === 'remind4') await this.command(user, chat, 'remind', '4');
      else if (operation === 'digestOff') await this.command(user,chat,'digest','off');
      else if (operation === 'remindOff') await this.command(user,chat,'remind','off');
      else if (operation === 'history') {
        const names = new Map((await this.shops(user)).map(shop => [shop.id, shop.name]));
        const ids = new Set(names.keys());
        const entries = (this.store.get('serviceActivity') || []).filter(entry => entry.user === user || ids.has(entry.shopId));
        await this.reply(chat, entries.slice(0, 20).map(entry => new Date(entry.at).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' }) + ' · ' + entry.action + '\n' + (names.get(entry.shopId) || '') + ' · By ' + entry.user + ' · ' + entry.detail).join('\n\n') || 'No recorded actions yet.', [home]);
      } else if (['labels', 'labelCenter', 'labelAdd', 'labelBuild', 'labelClear'].includes(operation)) await this.labelAction(user, chat, operation, key);
      else if (operation === 'support') { this.flows.set(user, { kind: 'support', expires: Date.now() + 600000 }); await this.reply(chat, 'Describe your issue in one message. Leave out passwords and API tokens.', [row('My requests', 'tickets'), home]); }
      else if (operation === 'tickets') await this.tickets(user, chat);
      else if (operation === 'feed') await this.feed(user, chat, key);
      else if (operation === 'plans') await this.plans(user, chat);
      else if (operation === 'admin') await this.admin(user, chat);
      else if (operation === 'demo') await this.demo(chat, key);
      else {
        const link = this.links.get(key);
        if (!link || link.user !== user || link.kind !== operation || link.expires <= Date.now()) throw new Error('This button expired. Open Seller tools again.');
        const value = link.value;
        if (['catalog', 'search', 'orders', 'pending', 'ready', 'shipped', 'delivered', 'failed', 'cancelled', 'returned', 'staff', 'disconnect', 'dropoff'].includes(operation)) {
          const shop = (await this.shops(user)).find(shop => shop.id === value && (!['staff', 'disconnect', 'dropoff'].includes(operation) || shop.owner === user));
          if (!shop) throw new Error('This shop is not available to your account.');
          await this.openShop(user, chat, operation, shop);
        } else if (operation === 'readyLabels' || operation === 'readyLabelsWa') {
          await this.readyLabels(user, chat, value.shopId, operation === 'readyLabelsWa' ? 'whatsapp' : 'telegram');
        } else if (operation === 'resolveOperation') {
          const record=this.store.db.prepare('SELECT body FROM write_operations WHERE id=?').get(value.id);
          const event=record&&JSON.parse(this.store.unseal(record.body));
          if(!event||(!(user===this.owner&&!event.account)&&(await this.shops(user)).every(shop=>shop.id!==event.shopId||shop.owner!==user)))throw Error('Operation not available.');
          this.store.endWrite(value.id,'reviewed',{resolution:'Seller reviewed remote state'});this.record(user,event.shopId,'Unconfirmed operation reviewed',value.id);
          await this.reply(chat,'Marked reviewed. No Jumia request was repeated.',[home]);
        } else if (operation.startsWith('catalog')) { await this.catalog.select(user, chat, operation, value);
        } else if (operation === 'clearDropoff') {
          const shop = (await this.shops(user)).find(shop => shop.id === value && shop.owner === user);
          if (!shop) throw new Error('Only the shop owner can change this setting.');
          this.store.remove('dropoff:' + value); await this.reply(chat, 'Saved centre cleared.', [home]);
        } else if (operation === 'product'||operation==='productPhoto') await this.product(user, chat, value,operation==='productPhoto');
        else if (operation === 'quantity') { this.flows.set(user, { kind: 'quantity', value, expires: Date.now() + 300000 }); await this.reply(chat, 'Send the new total stock for ' + value.label, [home]); }
        else if (operation === 'stockConfirm') await this.stockConfirm(user, chat, value);
        else if (operation === 'invite') await this.invite(user, chat, value);
        else if (operation === 'removeStaff') await this.reply(chat, 'Remove staff ' + value.id + ' from this shop?', [this.choice(user, 'confirmStaffRemoval', value, 'Confirm removal'), home]);
        else if (operation === 'confirmStaffRemoval') { this.links.delete(key); await this.removeStaff(user, chat, value); }
        else if (operation === 'confirmDisconnect') { this.links.delete(key); await this.disconnect(user, chat, value); }
        else if (operation === 'requestPlan') { this.links.delete(key); await this.ticket(user, chat, 'Plan request for ' + value, value); }
        else throw new Error('Unknown action. Open Seller tools.');
      }
      // Feed identifiers are scoped separately because updates survive process restarts.
    } catch (error) {
      const draft=this.store.get('productDraft:'+user),catalogStep=action.startsWith('tools:catalog')||flow?.kind==='catalogInput';
      const owned=draft&&this.store.get('sellerShop:'+draft.shopId)?.owner===user;
      const resumable=catalogStep&&owned&&draft.expires>Date.now()&&!draft.attempted&&!draft.submitted;
      if(resumable&&draft.step!=='review')this.flows.set(user,{kind:'catalogInput',expires:Date.now()+600000});
      await this.reply(chat,(error.message || 'Could not complete this step. Open Connection recovery.')+(resumable?'\nYour draft is saved. Correct this step or resume below.':''),[
        ...(resumable?[this.choice(user,'catalogResume',{shopId:draft.shopId},'Resume product draft'),this.catalog.backButton(user,draft)]:[]),home]);
    }
    return true;
  }
  async command(user, chat, name, argument) {
    if (name === 'digest' || name === 'remind') {
      if (name === 'digest' && argument !== 'off' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(argument)) throw new Error('Use /digest HH:MM or /digest off, in Lagos time.');
      if (name === 'remind' && argument !== 'off' && (!/^\d{1,2}$/.test(argument) || Number(argument) < 1 || Number(argument) > 72)) throw new Error('Use /remind 1–72 or /remind off.');
      const settings = this.store.get('sellerSchedule:' + user) || {};
      if (name === 'digest') settings.time = argument === 'off' ? null : argument;
      else settings.remindHours = argument === 'off' ? null : Number(argument);
      this.store.set('sellerSchedule:' + user, settings);
      return this.schedule(user, chat);
    }
    if (user !== this.owner) throw new Error('Only the bot owner can use this command.');
    const parts = argument.trim().split(/\s+/);
    if (name === 'plan_set') {
      const [label, shops, staff, days, price] = parts;
      if (parts.length !== 5 || !/^[A-Za-z][A-Za-z0-9_-]{0,19}$/.test(label || '') ||
        ![shops, staff, days, price].every(value => /^\d{1,7}$/.test(value || '')) || Number(shops) < 1 || Number(shops) > 50 || Number(staff) > 50 || Number(days) > 366) throw new Error('Use /plan_set NAME SHOP_LIMIT(1–50) STAFF_LIMIT(0–50) DAYS(0–366) PRICE_NGN');
      const plans = this.store.get('servicePlans') || {};
      this.store.set('servicePlans', { ...plans, [label]: { name: label, shops: Number(shops), staff: Number(staff), days: Number(days), price: Number(price) } });
    } else if (name === 'default_plan') {
      if (!(this.store.get('servicePlans') || {})[argument]) throw new Error('Create this plan first with /plan_set.');
      this.store.set('defaultServicePlan', argument);
    } else if (name === 'grant_plan') {
      const [person, label] = parts; const plan = (this.store.get('servicePlans') || {})[label];
      if (parts.length !== 2 || !/^[1-9]\d{0,15}$/.test(person || '') || !plan) throw new Error('Use /grant_plan TELEGRAM_ID PLAN_NAME');
      this.store.set('subscription:' + person, { name: label, startedAt: Date.now(), expires: plan.days ? Date.now() + plan.days * 86400000 : null });
      this.record(user, undefined, 'Subscription granted', person + ' · ' + label);
    } else if (name === 'reply_ticket' || name === 'close_ticket') {
      const [id, ...message] = parts; const tickets = this.store.get('supportTickets') || [];
      const ticket = tickets.find(entry => entry.id === id); if (!ticket) throw new Error('Ticket not found.');
      if (name === 'close_ticket') ticket.status = 'closed';
      else {
        const text = message.join(' '); if (!text || text.length > 1000) throw new Error('Enter a reply up to 1000 characters.');
        ticket.replies.push({ at: Date.now(), message: text }); ticket.replies = ticket.replies.slice(-20);
      }
      this.store.set('supportTickets', tickets);
      this.store.set('supportNotice:' + id, { user: ticket.user, text: 'Support update · ' + id.slice(0, 8) + '\n' + (name === 'close_ticket' ? 'Request closed.' : message.join(' ')) });
    }
    return this.reply(chat, 'Saved.', [home]);
  }
  async checkFeeds() {
    const feeds = this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'toolFeed:%' OR k LIKE 'sellerFeed:%'").all();
    const pending = feeds.filter(({ k }) => !this.store.get(k).terminalAt);
    const batch = [...pending.slice(this.feedOffset), ...pending.slice(0, this.feedOffset)].slice(0, 20);
    this.feedOffset = pending.length ? (this.feedOffset + batch.length) % pending.length : 0;
    for (const { k } of batch) {
      const update = this.store.get(k);
      if (update.terminalAt) continue;
      const shop = this.store.get('sellerShop:' + update.shopId);
      if (!shop || shop.owner !== update.user) continue;
      try {
        const id = k.slice(k.indexOf(':') + 1);
        const result = await this.getApi(shop).feedStatus(id);
        if (!['COMPLETED', 'FAILED'].includes(result.status)) continue;
        const failed = result.status === 'FAILED' || Number(result.failed) > 0;
        this.store.transaction(() => {
          this.store.set(k, { ...update, terminalAt: Date.now(), failed });
          this.store.set('serviceNotice:' + id, { user: update.user, shopId: shop.id,
            text: shop.name + '\n' + (update.kind || 'Stock update') + ' ' + (failed ? 'failed or partly failed' : 'completed') + '\n' + update.variant.sku + (update.target !== '' ? ' · requested ' + update.target : '') });
        });
        this.record(update.user, shop.id, (update.kind || 'Stock update') + (failed ? ' failed' : ' completed'), update.variant.sku);
      } catch { console.error('Seller feed status check deferred'); }
    }
  }
  async tick() {
    const now = Date.now(); if (now < this.nextCheck) return;
    this.nextCheck = now + 60000;
    await this.checkFeeds();
    for (const [id, flow] of this.flows) if (flow.expires <= now) this.flows.delete(id);
    const keys = this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerSchedule:%' OR k LIKE 'supportNotice:%' OR k LIKE 'labelSheet:%' OR k LIKE 'staffInvite:%' OR k LIKE 'serviceNotice:%'").all();
    for (const { k } of keys) {
      try {
        const value = this.store.get(k);
        if (k.startsWith('serviceNotice:')) {
          const shop = this.store.get('sellerShop:' + value.shopId);
          if (shop?.owner === value.user) await this.reply(value.user, value.text, [home]);
          this.store.remove(k); continue;
        }
        if (k.startsWith('supportNotice:')) { await this.reply(value.user, value.text, [home]); this.store.remove(k); continue; }
        if (k.startsWith('staffInvite:')) { if (value.expires <= now) this.store.remove(k); continue; }
        if (k.startsWith('labelSheet:')) { const fresh = value.filter(entry => entry.expires > now); fresh.length ? this.store.set(k, fresh) : this.store.remove(k); continue; }
        const user = k.slice('sellerSchedule:'.length);
        if (!this.wa.online || this.writeError(user)) continue;
        const destination = this.store.get('sellerAlert:account:' + user)?.jid;
        if (!destination) continue;
        const local = new Date(now + 3600000).toISOString(); const day = local.slice(0, 10), time = local.slice(11, 16);
        const digestDue = value.time && time >= value.time && value.lastDigest !== day;
        const reminderDue = value.remindHours && now - (value.lastReminder || 0) >= value.remindHours * 3600000;
        if (!digestDue && !reminderDue) continue;
        const summary = await this.summary(user);
        const active = this.store.get(k);
        if (this.store.get('sellerAlert:account:' + user)?.jid !== destination || active?.time !== value.time || active?.remindHours !== value.remindHours) continue;
        if (digestDue || /Pending [1-9]/.test(summary)) await this.wa.send((digestDue ? 'Daily Jumia summary' : 'Pending Jumia orders reminder') + '\n\n' + summary, destination);
        const latest = this.store.get(k);
        if (latest?.time === value.time && latest.remindHours === value.remindHours) this.store.set(k, { ...latest,
          ...(digestDue ? { lastDigest: day } : {}), ...(reminderDue ? { lastReminder: now } : {}) });
      } catch { console.error('Seller scheduled task deferred'); }
    }
  }
}

