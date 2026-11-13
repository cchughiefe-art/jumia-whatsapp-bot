import { orderMightBelong, orderQueuePages } from './orders.js';
import { arrangeLabels } from './label-layouts.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ready = item => String(item.status || '').toUpperCase().replaceAll('-', '_') === 'READY_TO_SHIP';

// Complete one shop's live queue before returning anything. Never present a
// truncated scan, a failed package, or another shop's labels as a complete sheet.
export async function readyLabelSheet(api, shopId, { authorize = async () => {}, now = Date.now() } = {}) {
  if (!uuid.test(shopId)) throw Error('Choose a connected shop first.');
  shopId = shopId.toLowerCase();
  const seen = new Set(), packages = new Map();
  let orderCount = 0, totalBytes = 0;
  for await (const page of orderQueuePages(api, {
    status: 'READY_TO_SHIP', size: 100, sort: 'ASC', start: now - 89 * 86400000, end: now
  })) {
    for (const order of page) {
      if (!uuid.test(order.id) || !orderMightBelong(order, shopId) || seen.has(order.id.toLowerCase())) continue;
      seen.add(order.id.toLowerCase());
      if (seen.size > 2000) throw Error('This queue is too large for one export. No incomplete PDF was sent.');
      await authorize();
      const { items } = await api.items(order.id);
      if (!Array.isArray(items) || !items.length || items.some(item => item.shopId?.toLowerCase() !== shopId || !uuid.test(item.id))) {
        throw Error('Order ownership could not be verified. No incomplete PDF was sent.');
      }
      const eligible = items.filter(ready);
      if (!eligible.length) continue; // Ignore stale queue summaries.
      if (eligible.some(item => typeof item.trackingNumber !== 'string' || !item.trackingNumber.trim())) {
        throw Error('A Ready to Ship item has no tracking number. Refresh the order and try again.');
      }
      const numbers = [...new Set(eligible.map(item => item.trackingNumber))];
      if (numbers.some(number => packages.has(number))) throw Error('Two orders share a tracking number. Check the orders before printing.');
      if (packages.size + numbers.length > 80) throw Error('This shop has more than 80 package labels. No incomplete PDF was sent.');
      await authorize();
      const response = await api.request('/orders/print-labels', { method: 'POST', body: { orderItemIds: eligible.map(item => item.id) } });
      const labels = response.success?.labels;
      if (!Array.isArray(labels) || labels.some(label => !numbers.includes(label.trackingNumber))) {
        throw Error('Jumia returned unexpected package labels. No incomplete PDF was sent.');
      }
      for (const number of numbers) {
        const matches = labels.filter(label => label.trackingNumber === number);
        if (matches.length !== 1 || typeof matches[0].label !== 'string') throw Error('Jumia did not return every package label. No incomplete PDF was sent.');
        totalBytes += matches[0].label.length;
        if (totalBytes > 24_000_000) throw Error('The combined labels are too large. No incomplete PDF was sent.');
        packages.set(number, matches[0].label);
      }
      orderCount++;
    }
  }
  await authorize();
  if (!packages.size) return { orders: 0, labels: 0, pages: 0 };
  const pdf = await arrangeLabels([...packages.values()], 'grid');
  if (pdf.length > 18_000_000) throw Error('The combined PDF is too large to send.');
  return { pdf, orders: orderCount, labels: packages.size, pages: Math.ceil(packages.size / 4) };
}
