import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PageSizes, degrees } from 'pdf-lib';
import { readyLabelSheet } from '../src/ready-labels.js';
import { arrangeLabels } from '../src/label-layouts.js';

const shop = '11111111-1111-1111-1111-111111111111';
const foreign = '22222222-2222-2222-2222-222222222222';
const id = n => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
async function pdf(rotation = 0, pages = 1) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([301.6, 425.2]); page.setRotation(degrees(rotation));
    page.drawText('Package label', { x: 15, y: 300, size: 16 });
    for (let j = 0; j < 50; j++) page.drawRectangle({ x: 20 + j * 5, y: 150, width: j % 3 + 1, height: 60 });
  }
  return Buffer.from(await doc.save()).toString('base64');
}
function fixture(label, count = 4) {
  const rows = Array.from({ length: count }, (_, n) => ({ id: id(n + 1), shopId: shop, status: 'READY_TO_SHIP' }));
  const writes = [], queries = [];
  const api = {
    async *orders(query) { queries.push(query); yield rows.slice(0, 2); yield rows.slice(2); },
    async items(orderId) { return { items: [{ id: id(100 + Number(orderId.slice(-12))), shopId: shop, status: 'READY_TO_SHIP', trackingNumber: 'TRACK-' + orderId }] }; },
    async request(path, options) {
      writes.push({ path, ...options });
      return { success: { labels: options.body.orderItemIds.map(item => ({ trackingNumber: 'TRACK-' + id(Number(item.slice(-12)) - 100), label })) } };
    }
  };
  return { api, writes, queries, rows };
}
test('collects all queue pages, deduplicates reconciliation and puts four labels on one A4', async () => {
  const f = fixture(await pdf()), result = await readyLabelSheet(f.api, shop);
  assert.equal(result.orders, 4); assert.equal(result.labels, 4); assert.equal(result.pages, 1);
  assert.equal(f.writes.length, 4); assert.equal(f.queries.length, 3);
  assert.ok(f.writes.every(call => call.path === '/orders/print-labels'));
  const doc = await PDFDocument.load(result.pdf); assert.equal(doc.getPageCount(), 1);
  assert.deepEqual(doc.getPage(0).getSize(), { width: PageSizes.A4[0], height: PageSizes.A4[1] });
});
test('groups split packages once each and excludes shipped/cancelled items', async () => {
  const label = await pdf(), f = fixture(label, 1);
  f.api.items = async () => ({ items: [
    { id: id(101), shopId: shop, status: 'READY_TO_SHIP', trackingNumber: 'A' },
    { id: id(102), shopId: shop, status: 'READY_TO_SHIP', trackingNumber: 'A' },
    { id: id(103), shopId: shop, status: 'ready-to-ship', trackingNumber: 'B' },
    { id: id(104), shopId: shop, status: 'CANCELED', trackingNumber: 'C' },
    { id: id(105), shopId: shop, status: 'SHIPPED', trackingNumber: 'D' }
  ] });
  f.api.request = async (path, options) => { assert.deepEqual(options.body.orderItemIds, [id(101), id(102), id(103)]); return { success: { labels: ['A', 'B'].map(trackingNumber => ({ trackingNumber, label })) } }; };
  const result = await readyLabelSheet(f.api, shop); assert.equal(result.labels, 2); assert.equal(result.orders, 1);
});
test('stale ready summary produces no label or shipping-status write', async () => {
  const f = fixture(await pdf(), 1); f.api.items = async () => ({ items: [{ id: id(101), shopId: shop, status: 'SHIPPED' }] });
  assert.deepEqual(await readyLabelSheet(f.api, shop), { orders: 0, labels: 0, pages: 0 }); assert.equal(f.writes.length, 0);
});
test('refuses foreign items, missing tracking and incomplete or unexpected labels', async () => {
  const label = await pdf();
  for (const change of [
    f => { f.api.items = async () => ({ items: [{ id: id(101), shopId: foreign, status: 'READY_TO_SHIP', trackingNumber: 'A' }] }); },
    f => { f.api.items = async () => ({ items: [{ id: id(101), shopId: shop, status: 'READY_TO_SHIP' }] }); },
    f => { f.api.request = async () => ({ success: { labels: [] } }); },
    f => { f.api.request = async () => ({ success: { labels: [{ trackingNumber: 'WRONG', label }] } }); },
    f => { f.api.request = async () => ({ success: { labels: [{ trackingNumber: 'TRACK-' + id(1), label: Buffer.from('not pdf').toString('base64') }] } }); }
  ]) { const f = fixture(label, 1); change(f); await assert.rejects(readyLabelSheet(f.api, shop)); }
});
test('never returns a partial sheet after a later-page failure or access revocation', async () => {
  const label = await pdf(), f = fixture(label);
  f.api.orders = async function* () { yield f.rows.slice(0, 1); throw Error('Queue unavailable'); };
  await assert.rejects(readyLabelSheet(f.api, shop), /Queue unavailable/);
  let calls = 0;
  await assert.rejects(readyLabelSheet(fixture(label).api, shop, { authorize: async () => { if (++calls > 2) throw Error('Access revoked'); } }), /Access revoked/);
});
test('grid preserves rotated source pages, uses overflow A4 sheets, and rejects multipage packages', async () => {
  const labels = await Promise.all([0, 90, 180, 270].map(rotation => pdf(rotation)));
  for (const count of [1, 4, 5, 80]) {
    const out = await arrangeLabels(Array.from({ length: count }, (_, i) => labels[i % 4]), 'grid');
    const doc = await PDFDocument.load(out); assert.equal(doc.getPageCount(), Math.ceil(count / 4));
  }
  await assert.rejects(arrangeLabels([await pdf(0, 2)], 'grid'), /exactly one/);
  await assert.rejects(arrangeLabels(Array(81).fill(labels[0]), 'grid'), /eighty/);
});
