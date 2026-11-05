import { apiDate } from './jumia.js';

export function orderSummary(o) {
  const amount = o.totalAmountLocal || o.totalAmount;
  return `Jumia order ${o.number || o.id}\nStatus: ${o.status}\nItems: ${o.totalItems ?? '?'}\nTotal: ${amount?.currency || '?'} ${amount?.value ?? '?'}\nOrder ID: ${o.id}`;
}
export class Monitor {
  constructor(api, store, config, send, now = () => Date.now()) { Object.assign(this, { api, store, config, send, now }); this.health = { lastSuccess: null, lastError: null }; }
  async scan() {
    if (this.scanning) return;
    this.scanning = true;
    const end = this.now();
    const cursor = this.store.get('orderCursor');
    const start = cursor ? Math.max(cursor - 120000, end - 89 * 86400000) : end - this.config.lookbackDays * 86400000;
    try {
      // Only the updatedAt pair is supplied: GOP forbids mixing it with createdAt filters.
      for await (const page of this.api.orders({ updatedAfter: apiDate(start), updatedBefore: apiDate(end), sort: 'ASC' })) {
        for (const o of page) {
          if (!o.id || !o.status) throw new Error('Order response missing id or status; cursor not advanced');
          const fingerprint = JSON.stringify([o.status, o.totalItems, o.packedItems]);
          this.store.observe(o, fingerprint, orderSummary(o));
        }
      }
      this.store.set('orderCursor', end);
      this.health.lastSuccess = new Date(end).toISOString(); this.health.lastError = null;
    } catch (e) { this.health.lastError = e.message; throw e; }
    finally { this.scanning = false; }
  }
  async deliver() {
    if (this.delivering) return;
    this.delivering = true;
    try {
      // At-least-once: ack only after WhatsApp accepts the message. Crash between send/ack can duplicate.
      for (let i = 0; i < 20; i++) { const notice = this.store.nextNotice(); if (!notice) break; await this.send(notice.text); this.store.ack(notice.id); }
    } finally { this.delivering = false; }
  }
  async checkFeeds() {
    const pending = this.store.get('pendingFeeds') || [];
    if (!pending.length) return;
    const remaining = [];
    for (const entry of pending) {
      try {
        const f = await this.api.feedStatus(entry.id);
        if (['COMPLETED', 'FAILED'].includes(f.status)) {
          const failed = Number(f.failed || 0) > 0 || f.status === 'FAILED';
          this.store.transaction(() => {
            this.store.enqueue(`Jumia feed ${entry.id}: ${failed ? 'FAILED / partial failure' : 'COMPLETED'}\nAction: ${entry.label}\nCompleted: ${f.completed ?? '?'}; Failed: ${f.failed ?? '?'}${f.errorMessage ? '\n' + String(f.errorMessage).slice(0, 300) : ''}\nUse !j feed ${entry.id} for item details.`);
            // Persist each terminal removal atomically with the notice.
            this.store.set('pendingFeeds', (this.store.get('pendingFeeds') || []).filter(x => x.id !== entry.id));
          });
        } else remaining.push(entry);
      } catch (e) { remaining.push(entry); this.health.lastError = e.message; }
    }
    // Do not overwrite the list: commands may have appended a feed while awaits were pending.
  }
}
