import { orderSummary } from './monitor.js';
import { apiDate } from './jumia.js';

export const HELP = `Jumia WhatsApp controls
!j help
!j health
!j orders [STATUS] — last 7 days, up to 10
!j items ORDER_UUID
!j product SELLER_SKU — exact SKU
!j stock SELLER_SKU QUANTITY
!j price SELLER_SKU AMOUNT USD — disabled by default
!j deactivate SELLER_SKU
!j activate SELLER_SKU — separately disabled by default
!j confirm CODE — authorizes one staged write, valid 2 minutes
!j feed FEED_UUID
!j sync — check order updates now
Writes create asynchronous feeds. Wait for completion; do not blindly repeat a timed-out write.
Order alerts poll every 30s by default while the process is online.`;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const integer = value => /^(0|[1-9]\d*)$/.test(value || '') && Number.isSafeInteger(Number(value));

export class Commands {
  constructor(api, store, config, monitor) { Object.assign(this, { api, store, config, monitor }); }
  async handle(owner, text) {
    const [prefix, command = 'help', ...a] = text.trim().split(/\s+/);
    if (prefix !== '!j') return null;
    if (command === 'help') return HELP;
    if (command === 'health') return JSON.stringify({ orders: this.monitor.health, queuedNotices: this.store.db.prepare('SELECT count(*) n FROM outbox').get().n, country: this.config.country, shop: this.config.shopId || 'all authorized shops', pendingFeeds: (this.store.get('pendingFeeds') || []).length }, null, 2);
    if (command === 'sync') { await this.monitor.scan(); return 'Order scan completed; pending alerts will be delivered.'; }
    if (command === 'orders') {
      const found = [];
      const status = a[0]?.toUpperCase();
      if (status && !/^[A-Z_]+$/.test(status)) throw new Error('Invalid status');
      for await (const page of this.api.orders({ status, createdAfter: apiDate(Date.now() - 7 * 86400000), createdBefore: apiDate(Date.now()), sort: 'DESC' })) {
        found.push(...page); if (found.length >= 10) break;
      }
      return found.length ? found.slice(0, 10).map(orderSummary).join('\n\n') : 'No matching orders in the last 7 days.';
    }
    if (command === 'items') {
      if (!UUID.test(a[0] || '')) throw new Error('Use !j items ORDER_UUID');
      const r = await this.api.items(a[0]);
      // Exclude buyer addresses/phone numbers from chat output.
      if (!Array.isArray(r.items)) throw new Error('Unexpected order-items response');
      return JSON.stringify(r.items.map(i => ({ id: i.id, name: i.product?.name, sellerSku: i.product?.sellerSku, status: i.status, paidPriceUSD: i.paidPrice, paidPriceLocal: i.paidPriceLocal })), null, 2);
    }
    if (command === 'feed') {
      if (!UUID.test(a[0] || '')) throw new Error('Use !j feed FEED_UUID');
      const f = await this.api.feedStatus(a[0]);
      return JSON.stringify({ id: f.feedSid, status: f.status, completed: f.completed, failed: f.failed, error: f.errorMessage, items: f.feedItems?.map(i => ({ sku: i.sellerSKU, status: i.status, error: i.errorMessage, errors: i.errors })) }, null, 2);
    }
    if (command === 'confirm') return this.execute(this.store.consume(owner, a[0]));
    if (!['product', 'stock', 'price', 'activate', 'deactivate'].includes(command)) return HELP;
    if (!a[0]) throw new Error('An exact seller SKU is required. SKUs containing spaces are not supported by chat commands.');
    const { product, variation: v } = await this.api.variation(a[0]);
    const country = (v.businessClients || []).find(x => x.code === this.config.businessClient);
    if (command === 'product') return JSON.stringify({ name: product.name, sellerSku: v.sellerSku, variation: v.variation, id: v.id, qc: country?.qc?.status || 'not created in country', status: country?.status, globalPriceUSD: v.globalPrice?.value, localOffer: country?.price }, null, 2);
    if (!country || country.qc?.status !== 'APPROVED') throw new Error('This variation must be QC approved in the configured country before this bot submits a write.');
    const action = { command, sku: v.sellerSku, id: v.id };
    if (command === 'stock') {
      if (a.length !== 2 || !integer(a[1]) || Number(a[1]) > 1000000) throw new Error('Stock must be a whole number from 0 to 1000000');
      action.value = Number(a[1]);
    }
    if (command === 'price') {
      if (!this.config.allowPrice) throw new Error('Price writes disabled. Read docs/API-CONTRACT.md before setting ALLOW_PRICE_WRITES=true.');
      if (a.length !== 3 || a[2] !== 'USD' || !/^\d+(\.\d{1,2})?$/.test(a[1]) || !(Number(a[1]) > 0) || Number(a[1]) > 100000) throw new Error('Use !j price SKU AMOUNT USD. API feed amounts are documented in USD, not NGN.');
      action.value = Number(a[1]);
    }
    if (command === 'activate' && !this.config.allowActivation) throw new Error('Activation is disabled to preserve your inactive-listing requirement.');
    const code = this.store.stage(owner, action);
    return `Confirm ${command} for ${v.sellerSku}${action.value !== undefined ? ': '+action.value+(command === 'price' ? ' USD (NOT naira)' : ' units') : ''}.\n${command === 'price' ? 'This sets the global price, clears global sale price, and may override country offers.\n' : ''}Send !j confirm ${code} within 2 minutes. No change has been submitted yet.`;
  }
  async execute(a) {
    // Re-read approval and identity; do not trust stale data from staging.
    const { variation: v } = await this.api.variation(a.sku);
    const country = (v.businessClients || []).find(x => x.code === this.config.businessClient);
    if (v.id !== a.id || country?.qc?.status !== 'APPROVED') throw new Error('Product identity or approval changed. Stage the command again.');
    let type, payload = { id: a.id, sellerSku: a.sku };
    if (a.command === 'stock') { type = 'stock'; payload.stock = a.value; }
    else if (a.command === 'price') {
      if (!this.config.allowPrice) throw new Error('Price writes disabled');
      type = 'price'; payload.price = { value: a.value, salePrice: { value: null, startAt: null, endAt: null } };
    } else {
      if (a.command === 'activate' && !this.config.allowActivation) throw new Error('Activation disabled');
      type = 'status'; payload.businessClients = [{ businessClientCode: this.config.businessClient, status: a.command === 'activate' ? 'ACTIVE' : 'INACTIVE' }];
    }
    const id = await this.api.feed(type, payload);
    this.store.set('pendingFeeds', [...(this.store.get('pendingFeeds') || []), { id, label: `${a.command} ${a.sku}`, createdAt: Date.now() }]);
    return `Submitted, NOT yet completed. Feed: ${id}\nThe bot will report completion or failure. Use !j feed ${id} to check.`;
  }
}
