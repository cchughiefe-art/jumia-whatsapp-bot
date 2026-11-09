import { createHash } from 'node:crypto';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const cancelled = status => ['CANCELED', 'CANCELLED'].includes(String(status).toUpperCase());
const terminal = status => ['CANCELED', 'CANCELLED', 'DELIVERED', 'FAILED', 'RETURNED'].includes(String(status).toUpperCase());
export const activeShop = (store, shop) => store.get('sellerShop:' + shop.id)?.owner === shop.owner &&
  (store.get('sellerMembership:' + shop.owner) || []).includes('sellerShop:' + shop.id);

export function notifiedOrders(store, shop, now = Date.now()) {
  const orders = new Map();
  for (const row of store.db.prepare("SELECT body FROM alert_deliveries WHERE owner=? AND tenant=? AND state='sent' AND created>=? ORDER BY created DESC")
    .all(shop.owner, shop.id, now - 89 * 86400000)) {
    const detail = JSON.parse(store.unseal(row.body));
    if (uuid.test(detail.billing?.orderId || '') && detail.billing.kind !== 'cancellation')
      orders.set(detail.billing.orderId, { id: detail.billing.orderId, number: detail.orderNumber });
  }
  return orders;
}

// One event owns independent delivery receipts for both channels. A late
// WhatsApp link may catch up without repeating the already queued Telegram copy.
export function queueOrderUpdate(store, shop, orderId, number, text, key, kind, now, legacyId) {
  if(!activeShop(store,shop))return false;
  return store.transaction(()=>{
    const saved=store.get(key),prior=saved?.owner===shop.owner?saved:undefined;
    const event={...prior,owner:shop.owner,at:prior?.at||now,version:2};
    // Pre-upgrade cancellation markers always included a Telegram queue entry.
    if(prior&&!prior.version)event.telegram=true;
    const metadata={orderId,kind,event:key};
    if(!event.telegram)event.telegram=store.queueOrderReply({chat_id:shop.owner,text},shop.id,shop.owner,number,metadata);
    const account=store.get('sellerAlert:account:'+shop.owner),setting=store.get('sellerAlert:'+shop.id);
    const jid=account?.jid||setting?.jid;
    if(account?.jid&&setting?.jid!==jid)store.set('sellerAlert:'+shop.id,{...setting,jid,cursor:account.cursor});
    const legacy=store.db.prepare('SELECT state,payload FROM notifications WHERE id=?').get(legacyId||key);
    if(legacy&&!event.whatsapp){
      const payload=JSON.parse(store.unseal(legacy.payload));
      if(payload.owner===shop.owner){
        if(legacy.state==='sent')event.whatsapp={id:legacyId||key,jid:payload.jid};
        else if(['pending','awaiting_credit'].includes(legacy.state))store.completeNotification(legacyId||key,'cancelled');
      }
    }
    const cancelledDelivery=event.whatsapp&&store.db.prepare('SELECT state FROM notifications WHERE id=?').get(event.whatsapp.id)?.state==='cancelled';
    if(jid&&(event.whatsapp?.jid!==jid||cancelledDelivery)){
      const generation=(event.whatsapp?.generation||0)+(cancelledDelivery?1:0);
      const id=key+':'+createHash('sha256').update(shop.owner+':'+jid).digest('hex').slice(0,16)+':'+generation;
      store.queueNotification(id,shop.id,{owner:shop.owner,jid,text,orderNumber:number,billing:metadata,photos:[]},now);
      event.whatsapp={id,jid,generation};
    }
    store.set(key,event);return true;
  });
}

export function queueCancellation(store, shop, orderId, number, items, now = Date.now(), {legacyId,eventId} = {}) {
  if (!activeShop(store, shop) || !Array.isArray(items) || !items.length ||
      items.some(item => item.shopId?.toLowerCase() !== shop.id || !uuid.test(item.id || '')))
    throw Error('Cancellation order ownership could not be verified');
  const removed = items.filter(item => cancelled(item.status));
  if (!removed.length) return false;
  const event = createHash('sha256').update(removed.map(item => item.id).sort().join(':')).digest('hex');
  const key = 'cancelledAlert:' + shop.id + ':' + orderId + ':' + event + (eventId?':'+eventId:'');
  return store.transaction(() => {
    const all = removed.length === items.length;
    const lines = ['❌ Jumia order cancellation · ' + shop.name, 'Order ' + number + (all ? ' was cancelled.' : ' was partially cancelled.'),
      'Status: ' + (all ? 'CANCELLED' : removed.length + ' of ' + items.length + ' items cancelled'),
      ...removed.map(item => [item.product?.name || item.product?.sellerSku || 'Order item',item.product?.variation,item.trackingNumber?'Tracking: '+item.trackingNumber:null].filter(Boolean).join(' · ')),
      'Open Orders → Cancelled for the latest details. This update uses no order credit.'];
    const text = lines.join('\n').slice(0, 1800);
    return queueOrderUpdate(store,shop,orderId,number,text,key,'cancellation',now,legacyId);
  });
}

export class CancellationAlerts {
  constructor(deps) { Object.assign(this, deps); this.now ||= () => Date.now(); }
  async scan() {
    if (this.running) return;
    this.running = true;
    try {
      const candidates = [],now=this.now();
      const shops=new Map((await this.shops()).filter(shop=>activeShop(this.store,shop)).map(shop=>[shop.id,shop]));
      const orders=new Map();
      for(const shop of shops.values())for(const order of notifiedOrders(this.store,shop,now).values())orders.set(shop.id+':'+order.id,{shop,order});
      for(const {k}of this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'shipment:%'").all()){
        const [,shopId,id]=k.split(':'),shop=shops.get(shopId),record=this.store.get(k);
        if(shop&&uuid.test(id)&&(!record.owner||record.owner===shop.owner)&&record.history?.at(-1)?.at>=now-180*86400000)
          orders.set(shopId+':'+id,{shop,order:{id,number:record.number},record});
      }
      const watches=(this.store.get('shipmentWatches')||[]).filter(w=>w.expires>now&&shops.get(w.shopId)?.owner===w.owner);
      this.store.set('shipmentWatches',watches);
      for(const watch of watches)if(uuid.test(watch.orderId)){
        const shop=shops.get(watch.shopId),key=shop.id+':'+watch.orderId;
        if(!orders.has(key))orders.set(key,{shop,order:{id:watch.orderId,number:watch.number}});
      }
      for(const candidate of orders.values()){
        const {shop,order,record}=candidate;
        const states=record?.history?.at(-1)?.states;
        // Recheck terminal orders periodically too: a delivered order may be returned.
        if(states?.every(item=>terminal(item.status))&&(record.checkedAt>now-300000||record.history.at(-1).at<now-89*86400000))continue;
        candidates.push(candidate);
      }
      if (!candidates.length) return;
      const start = (this.store.get('cancellationScanOffset') || 0) % candidates.length;
      let failure;
      for (let n = 0; n < Math.min(20, candidates.length); n++) {
        const { shop, order } = candidates[(start + n) % candidates.length];
        try {
          const { items } = await this.getApi(shop).items(order.id);
          if (!activeShop(this.store, shop)) continue;
          if (!Array.isArray(items) || !items.length || items.some(item => item.shopId?.toLowerCase() !== shop.id || !uuid.test(item.id || '')))
            throw Error('Cancellation order ownership could not be verified');
          if(this.observe)this.observe(this.store,shop,order.id,order.number,items,this.now());
          else queueCancellation(this.store, shop, order.id, order.number, items, this.now());
        } catch (error) { failure = error; }
      }
      this.store.set('cancellationScanOffset', (start + 20) % candidates.length);
      if (failure) throw failure;
    } finally { this.running = false; }
  }
}
