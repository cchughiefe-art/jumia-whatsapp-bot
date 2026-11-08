import { createHash } from 'node:crypto';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const cancelled = status => ['CANCELED', 'CANCELLED'].includes(String(status).toUpperCase());
const terminal = status => ['CANCELED', 'CANCELLED', 'DELIVERED', 'FAILED', 'RETURNED'].includes(String(status).toUpperCase());
const activeShop = (store, shop) => store.get('sellerShop:' + shop.id)?.owner === shop.owner &&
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

export function queueCancellation(store, shop, orderId, number, items, now = Date.now()) {
  if (!activeShop(store, shop) || !Array.isArray(items) || !items.length ||
      items.some(item => item.shopId?.toLowerCase() !== shop.id || !uuid.test(item.id || '')))
    throw Error('Cancellation order ownership could not be verified');
  const removed = items.filter(item => cancelled(item.status));
  if (!removed.length || !notifiedOrders(store, shop, now).has(orderId)) return false;
  const event = createHash('sha256').update(removed.map(item => item.id).sort().join(':')).digest('hex');
  const key = 'cancelledAlert:' + shop.id + ':' + orderId + ':' + event;
  return store.transaction(() => {
    if (store.get(key)?.owner === shop.owner) return true;
    const all = removed.length === items.length;
    const lines = ['❌ Jumia order cancellation · ' + shop.name, 'Order ' + number + (all ? ' was cancelled.' : ' was partially cancelled.'),
      'Status: ' + (all ? 'CANCELLED' : removed.length + ' of ' + items.length + ' items cancelled'),
      ...removed.map(item => item.product?.name || item.product?.sellerSku || 'Order item'),
      'Open Orders → Cancelled for the latest details. This update uses no order credit.'];
    const text = lines.join('\n').slice(0, 1800);
    const metadata = { orderId, kind: 'cancellation' };
    store.queueOrderReply({ chat_id: shop.owner, text }, shop.id, shop.owner, number, metadata);
    const jid = store.get('sellerAlert:account:' + shop.owner)?.jid || store.get('sellerAlert:' + shop.id)?.jid;
    if (jid) store.queueNotification(key, shop.id, { owner: shop.owner, jid, text, orderNumber: number, billing: metadata, photos: [] }, now);
    store.set(key, { owner: shop.owner, at: now });
    return true;
  });
}

export class CancellationAlerts {
  constructor(deps) { Object.assign(this, deps); this.now ||= () => Date.now(); }
  async scan() {
    if (this.running) return;
    this.running = true;
    try {
      const candidates = [];
      for (const shop of await this.shops()) if (activeShop(this.store, shop))
        for (const order of notifiedOrders(this.store, shop, this.now()).values())
          if (this.store.get('cancellationDone:' + shop.id + ':' + order.id)?.owner !== shop.owner)
            candidates.push({ shop, order });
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
          queueCancellation(this.store, shop, order.id, order.number, items, this.now());
          if (items.every(item => terminal(item.status))) this.store.set('cancellationDone:' + shop.id + ':' + order.id, { owner: shop.owner, at: this.now() });
        } catch (error) { failure = error; }
      }
      this.store.set('cancellationScanOffset', (start + 20) % candidates.length);
      if (failure) throw failure;
    } finally { this.running = false; }
  }
}
