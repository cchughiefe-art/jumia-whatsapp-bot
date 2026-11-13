import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { PDFDocument, PageSizes, StandardFonts } from 'pdf-lib';
import { Store } from '../src/store.js';
import { SellerTools } from '../src/seller-tools.js';
import { arrangeLabels } from '../src/label-layouts.js';

const user = '200', owner = '100', other = '300';
const shopId = '11111111-1111-1111-1111-111111111111';
const secondShop = '22222222-2222-2222-2222-222222222222';
const variantId = '33333333-3333-3333-3333-333333333333';
const feedId = '44444444-4444-4444-4444-444444444444';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'seller-tools-'));
  const store = new Store(dir, randomBytes(32).toString('base64'));
  const replies = [], network = [], whatsapps = [], feeds = [];
  let currentStock = 3;
  const variation = { id: variantId, sellerSku: 'GLASS', variation: 'Blue', businessClients: [{ code: 'jumia-ng', qc: { status: 'APPROVED' } }] };
  const api = { async *products() { yield [{ name: 'Phone glass', variations: [variation] }]; },
    async *orders() { yield [{ id: 'order', shopId, status: 'PENDING', createdAt: new Date().toISOString() }]; },
    variation: async () => ({ variation }), feed: async (...args) => { feeds.push(args); return feedId; },
    feedStatus: async () => ({ status: 'COMPLETED', failed: 0 }), token: async () => 'mock' };
  const tools = new SellerTools({ store, owner, config: { country: 'NG', businessClient: 'jumia-ng' },
    ownerApi: { async *pages() { yield [{ id: shopId, name: 'Owner shop' }]; } },
    getApi: () => api, stock: async () => currentStock, photo: () => 'https://ng.jumia.is/mock.jpg',
    reply: async (chat, text, buttons) => replies.push({ chat, text, buttons }),
    telegram: async (method, body) => { network.push({ method, body }); return method === 'getMe' ? { username: 'TestJumiaBot' } : true; },
    wa: { online: true, send: async (text, jid) => whatsapps.push({ text, jid }) },
    begin: person => replies.push({ begin: person }), alerts: async (person, chat, op, input) => {
      replies.push({ person, op, input });
      if (op === 'alertSet') store.set('sellerAlert:account:' + person, { challenge: { jid: input + '@s.whatsapp.net', attempts: 0, expires: Date.now() + 300000 } });
      return { status: op === 'alertSet' ? 'sent' : 'verified' };
    }, dashboard: async (...args) => replies.push({ dashboard: args })
  });
  function connect(person, id = shopId, name = 'Shop A') {
    store.set('sellerShop:' + id, { id, name, owner: person, credentialKey: 'credential:' + person });
    store.set('credential:' + person, { oauth: { access_token: 'private' } });
    store.set('sellerMembership:' + person, [...new Set([...(store.get('sellerMembership:' + person) || []), 'sellerShop:' + id])]);
  }
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { tools, store, replies, network, whatsapps, feeds, api, connect, setStock: n => { currentStock = n; } };
}
function button(f, label) { return f.replies.at(-1).buttons.flat().find(button => button.text.includes(label)).callback_data; }
async function sampleLabel() {
  const pdf = await PDFDocument.create(), page = pdf.addPage([240, 360]);
  page.drawText('JUMIA TEST LABEL', { x: 20, y: 320, size: 12 });
  for (let i = 0; i < 30; i++) page.drawRectangle({ x: 20 + i * 6, y: 180, width: i % 3 + 1, height: 70 });
  return Buffer.from(await pdf.save()).toString('base64');
}

test('ready-label menu exports A4 PDFs with account and destination checks', async t => {
  const f = fixture(t); f.connect(user);
  const orderId = '55555555-5555-5555-5555-555555555555', label = await sampleLabel();
  f.api.orders = async function* () { yield [{ id: orderId, shopId, status: 'READY_TO_SHIP' }]; };
  f.api.items = async () => ({ items: [{ id: variantId, shopId, status: 'READY_TO_SHIP', trackingNumber: 'PACK1' }] });
  f.api.request = async () => ({ success: { labels: [{ trackingNumber: 'PACK1', label }] } });
  await f.tools.handle(user, user, '/labels');
  const action = button(f, 'A4 PDF');
  await f.tools.handle(other, other, '', action); assert.equal(f.network.filter(x => x.method === 'sendDocument').length, 0);
  await f.tools.handle(user, user, '', action);
  const sent = f.network.find(x => x.method === 'sendDocument'); assert.ok(sent);
  assert.equal((await PDFDocument.load(await sent.body.get('document').arrayBuffer())).getPageCount(), 1);
  const documents = []; f.tools.wa.sendDocument = async (...args) => documents.push(args);
  await assert.rejects(f.tools.readyLabels(user, user, shopId, 'whatsapp'), /Link WhatsApp/);
  f.store.set('sellerAlert:account:' + user, { jid: '2348000000000@s.whatsapp.net' });
  await f.tools.readyLabels(user, user, shopId, 'whatsapp'); assert.equal(documents[0][3], '2348000000000@s.whatsapp.net');
  const original = f.store.get('sellerShop:' + shopId);
  f.store.set('sellerShop:' + shopId, { ...original, staff: { [other]: 'packing' } }); f.store.set('sellerMembership:' + other, ['sellerShop:' + shopId]);
  await assert.rejects(f.tools.readyLabels(other, other, shopId, 'whatsapp'), /Only the owner/);
  await f.tools.readyLabels(other, other, shopId);
  f.store.set('sellerShop:' + shopId, { ...original, staff: { [other]: 'viewer' } });
  await assert.rejects(f.tools.readyLabels(other, other, shopId), /Only the owner or packing/);
});

test('ready export stops destination changes and releases the busy guard after failure', async t => {
  const f = fixture(t); f.connect(user); const documents = [], label = await sampleLabel();
  f.store.set('sellerAlert:account:' + user, { jid: '2348000000000@s.whatsapp.net' });
  f.tools.wa.sendDocument = async (...args) => documents.push(args);
  f.api.orders = async function* () { yield [{ id: feedId, shopId }]; };
  f.api.items = async () => ({ items: [{ id: variantId, shopId, status: 'READY_TO_SHIP', trackingNumber: 'PACK1' }] });
  f.api.request = async () => {
    f.store.set('sellerAlert:account:' + user, { jid: '2348111111111@s.whatsapp.net' });
    return { success: { labels: [{ trackingNumber: 'PACK1', label }] } };
  };
  await assert.rejects(f.tools.readyLabels(user, user, shopId, 'whatsapp'), /connection changed/);
  assert.equal(documents.length, 0); assert.equal(f.tools.readyLabelJobs.size, 0);
});

test('new sellers see guided setup and demo without any Jumia calls', async t => {
  const f = fixture(t); let calls = 0; f.tools.getApi = () => { calls++; throw Error('real API'); };
  assert.equal(await f.tools.handle(user, user, '/start'), true);
  assert.match(f.replies.at(-1).text, /Connect your first/);
  assert.match(f.replies.at(-1).text,/20 free order alerts/);
  await f.tools.handle(user, user, '', 'tools:demo:order');
  await f.tools.handle(user, user, '', 'tools:demo:packed');
  await f.tools.handle(user, user, '', 'tools:demo:ready');
  await f.tools.handle(user, user, '', 'tools:demo:stock');
  await f.tools.handle(user, user, '', 'tools:demo:stockDone');
  assert.equal(calls, 0); assert.equal(f.feeds.length, 0);
});

test('new vendor dashboard shows twenty free alerts and WhatsApp setup; staff never gets owner trial information',async t=>{
  const f=fixture(t);f.connect(user);f.store.set('billingAccount:'+user,{mode:'credits',trialEligible:true,createdAt:Date.now()});
  await f.tools.menu(user,user);
  assert.match(f.replies.at(-1).text,/Free trial: 20\/20/);assert.match(f.replies.at(-1).text,/Next: Settings/);
  await f.tools.handle(user,user,'/billing');assert.match(f.replies.at(-1).text,/20 of 20 free order alerts/);
  assert.ok(!f.replies.at(-1).buttons.flat().some(b=>b.text.includes('NGN 500')),'payment choices stay off before owner activation');
  const original=f.store.get('sellerShop:'+shopId);f.store.set('sellerShop:'+shopId,{...original,staff:{[other]:'viewer'}});f.store.set('sellerMembership:'+other,['sellerShop:'+shopId]);
  await f.tools.menu(other,other);assert.doesNotMatch(f.replies.at(-1).text,/Free trial|Total order credits/);
  assert.equal(f.tools.billing.balance(other).available,0);
});

test('product search offers its photo on demand and current stock, then submits a one-use confirmation', async t => {
  const f = fixture(t); f.connect(user);
  await f.tools.handle(user, user, '', 'tools:search');
  await f.tools.handle(user, user, 'phone glass');
  await f.tools.handle(user, user, '', button(f, 'Phone glass'));
  assert.match(f.replies.at(-1).text, /Current stock 3/);
  assert.equal(f.network.some(entry => entry.method === 'sendPhoto'), false);
  await f.tools.handle(user,user,'',button(f,'Product photo'));
  assert.equal(f.network.filter(entry => entry.method === 'sendPhoto').length,1);
  await f.tools.handle(user, user, '', button(f, 'Change stock'));
  await f.tools.handle(user, user, '10');
  const confirmation = button(f, 'Confirm stock');
  await f.tools.handle(other, other, '', confirmation);
  assert.equal(f.feeds.length, 0);
  await f.tools.handle(user, user, '', confirmation);
  await f.tools.handle(user, user, '', confirmation);
  assert.equal(f.feeds.length, 1);
  assert.deepEqual(f.feeds[0], ['stock', { id: variantId, sellerSku: 'GLASS', stock: 10 }]);
  assert.equal(f.store.get('toolFeed:' + feedId).user, user);
});

test('stock changes between preview and confirm stop submission', async t => {
  const f = fixture(t); f.connect(user);
  const draft = { shopId, sku: 'GLASS', id: variantId, current: 3, target: 10 };
  f.setStock(4); await f.tools.stockConfirm(user, user, draft);
  assert.equal(f.feeds.length, 0); assert.match(f.replies.at(-1).text, /Stock changed/);
});

test('staff invitation is owner-only, expires, is single-use and can be revoked through the menu', async t => {
  const f = fixture(t); f.connect(user);
  await assert.rejects(f.tools.invite(other, other, { shopId, role: 'packing' }), /Only the shop owner/);
  await f.tools.invite(user, user, { shopId, role: 'packing' });
  const code = f.replies.at(-1).text.match(/invite_([a-f0-9]{24})/)[1];
  await f.tools.join(other, other, code);
  assert.equal(f.store.get('sellerShop:' + shopId).staff[other], 'packing');
  await assert.rejects(f.tools.join('400', '400', code), /expired|revoked/);
  await f.tools.removeStaff(user, user, { shopId, id: other });
  assert.equal(f.store.get('sellerShop:' + shopId).staff[other], undefined);
  assert.deepEqual(f.store.get('sellerMembership:' + other), []);
});

test('expired staff invitations cannot grant access', async t => {
  const f = fixture(t); f.connect(user);
  await f.tools.invite(user, user, { shopId, role: 'viewer' });
  const code = f.replies.at(-1).text.match(/invite_([a-f0-9]{24})/)[1];
  const key = 'staffInvite:' + createHash('sha256').update(code).digest('hex');
  f.store.set(key, { ...f.store.get(key), expires: Date.now() - 1 });
  await assert.rejects(f.tools.join(other, other, code), /expired/);
  assert.equal(f.store.get('sellerShop:' + shopId).staff?.[other], undefined);
  assert.equal(f.store.get('sellerMembership:' + other), undefined);
});

test('subscription limits block extra shops and staff while expiry preserves read access', async t => {
  const f = fixture(t); f.connect(user);
  await f.tools.command(owner, owner, 'plan_set', 'Starter 1 0 1 2500');
  await f.tools.command(owner, owner, 'grant_plan', user + ' Starter');
  assert.match(f.tools.canConnect(user, secondShop), /shop limit/);
  assert.match(f.tools.staffError(user, f.store.get('sellerShop:' + shopId), other), /staff limit/);
  f.store.set('subscription:' + user, { name: 'Starter', expires: Date.now() - 1 });
  assert.match(f.tools.writeError(user), /expired/);
  assert.equal((await f.tools.shops(user)).length, 1);
  await assert.rejects(f.tools.command(user, user, 'grant_plan', user + ' Starter'), /Only the bot owner/);
});

test('disconnect revokes staff, removes alerts, retains credentials shared by another shop', async t => {
  const f = fixture(t); f.connect(user); f.connect(user, secondShop, 'Shop B');
  const shop = f.store.get('sellerShop:' + shopId); shop.staff = { [other]: 'viewer' }; f.store.set('sellerShop:' + shopId, shop);
  f.store.set('sellerMembership:' + other, ['sellerShop:' + shopId]);
  f.store.set('sellerAlert:' + shopId, { jid: 'phone' }); f.store.set('sellerAlertShops', [shopId]);
  await f.tools.disconnect(user, user, shopId);
  assert.equal(f.store.get('sellerShop:' + shopId), undefined);
  assert.deepEqual(f.store.get('sellerMembership:' + other), []);
  assert.equal(f.store.get('sellerAlert:' + shopId), undefined);
  assert.ok(f.store.get('credential:' + user));
  await f.tools.disconnect(user, user, secondShop);
  assert.equal(f.store.get('credential:' + user), undefined);
});

test('support tickets and admin replies stay scoped to the requester', async t => {
  const f = fixture(t);
  await f.tools.ticket(user, user, 'My order is not loading');
  await f.tools.tickets(other, other); assert.equal(f.replies.at(-1).text, 'No support requests.');
  const ticket = f.store.get('supportTickets')[0];
  await assert.rejects(f.tools.command(other, other, 'reply_ticket', ticket.id + ' hacked'), /Only the bot owner/);
  await f.tools.command(owner, owner, 'reply_ticket', ticket.id + ' Please open Connection recovery');
  await f.tools.tick();
  assert.ok(f.replies.some(reply => reply.chat === user && reply.text?.includes('Please open')));
  assert.equal(f.store.get('supportNotice:' + ticket.id), undefined);
  await assert.rejects(f.tools.ticket(user, user, 'Here is my refresh_token private'), /without passwords/);
});

test('daily summaries use Lagos time, are once per day, and separate seller destinations', async t => {
  const f = fixture(t); f.connect(user); f.connect(other, secondShop, 'Shop B');
  f.store.set('sellerAlert:account:' + user, { jid: 'seller-a' });
  f.store.set('sellerAlert:account:' + other, { jid: 'seller-b' });
  f.store.set('sellerSchedule:' + user, { time: '00:00' });
  f.store.set('sellerSchedule:' + other, { time: '00:00' });
  f.api.orders = async function* (query) { yield [{ shopId: query.shopId, status: 'PENDING', createdAt: new Date().toISOString() }]; };
  await f.tools.tick(); assert.equal(f.whatsapps.length, 2);
  assert.match(f.whatsapps[0].text, /Shop A/); assert.doesNotMatch(f.whatsapps[0].text, /Shop B/);
  assert.equal(f.whatsapps[1].jid, 'seller-b');
  f.tools.nextCheck = 0; await f.tools.tick(); assert.equal(f.whatsapps.length, 2);
});

test('a destination changed while building a summary does not receive the old pending send', async t => {
  const f = fixture(t); f.connect(user);
  f.store.set('sellerAlert:account:' + user, { jid: 'old' });
  f.store.set('sellerSchedule:' + user, { time: '00:00' });
  f.tools.summary = async () => { f.store.set('sellerAlert:account:' + user, { jid: 'new' }); return 'Pending 1'; };
  await f.tools.tick(); assert.equal(f.whatsapps.length, 0);
});

test('expired label cache and foreign-user label references are rejected', async t => {
  const f = fixture(t); f.connect(user); const label = await sampleLabel();
  await f.tools.offerLabel(user, { label, trackingNumber: 'TRACK' }, shopId);
  const id = f.store.get('labelSheet:' + user)[0].id;
  await assert.rejects(f.tools.labelAction(other, other, 'labelCenter', id), /expired/);
  await f.tools.labelAction(user, user, 'labelAdd', id);
  await f.tools.labelAction(user, user, 'labelBuild');
  const document = f.network.find(entry => entry.method === 'sendDocument');
  const bytes = new Uint8Array(await document.body.get('document').arrayBuffer());
  assert.equal((await PDFDocument.load(bytes)).getPageCount(), 1);
  const values = f.store.get('labelSheet:' + user); values[0].expires = Date.now() - 1; f.store.set('labelSheet:' + user, values);
  await assert.rejects(f.tools.labelAction(user, user, 'labelCenter', id), /expired/);
});

test('A4 layouts preserve label scale and make two labels per sheet', async () => {
  const label = await sampleLabel();
  const centered = await PDFDocument.load(await arrangeLabels([label], 'center'));
  assert.deepEqual(centered.getPages()[0].getSize(), { width: PageSizes.A4[0], height: PageSizes.A4[1] });
  assert.equal(centered.getPageCount(), 1);
  const pair = await PDFDocument.load(await arrangeLabels([label, label, label], 'pair'));
  assert.equal(pair.getPageCount(), 2);
  await assert.rejects(arrangeLabels(['garbage'], 'center'), /Invalid PDF/);
});

test('stock feed completion survives a failed notification and produces history', async t => {
  const f = fixture(t); f.connect(user);
  f.store.set('toolFeed:' + feedId, { user, shopId, variant: { id: variantId, sku: 'GLASS' }, target: 10 });
  await f.tools.checkFeeds();
  assert.ok(f.store.get('toolFeed:' + feedId).terminalAt);
  assert.match(f.store.get('serviceNotice:' + feedId).text, /Shop A.*\nStock update completed/);
  assert.equal(f.store.get('serviceActivity')[0].action, 'Stock update completed');
  await f.tools.tick(); assert.equal(f.store.get('serviceNotice:' + feedId), undefined);
});

test('WhatsApp setup prompts for the code without requiring a shop ID or a command', async t => {
  const f = fixture(t);
  await f.tools.handle(user, user, '', 'tools:whatsapp');
  await f.tools.handle(user, user, '+234 811 111 1111');
  assert.equal(f.replies.find(entry => entry.op === 'alertSet').input, '2348111111111');
  assert.equal(f.tools.flows.get(user).kind, 'verify');
  await f.tools.handle(user, user, '123456');
  assert.equal(f.replies.find(entry => entry.op === 'alertVerify').input, '123456');
});


test('seller dashboards share a compact layout while names and settings stay isolated', async t => {
  const f = fixture(t);
  f.connect(user, shopId, 'Bright Accessories');
  f.connect(other, secondShop, 'Other Seller');
  await f.tools.menu(user, user);
  const first = f.replies.at(-1);
  assert.ok(first.buttons.every(row=>row.length<=2));
  assert.ok(first.buttons.flat().some(b=>b.text.includes('Refresh dashboard')));
  assert.ok(first.buttons.flat().some(b => b.callback_data === 'tools:alertHistory'));
  assert.match(first.text, /Bright Accessories/);
  assert.doesNotMatch(first.text, /Other Seller/);
  await f.tools.menu(other, other);
  assert.deepEqual(f.replies.at(-1).buttons, first.buttons);
  assert.match(f.replies.at(-1).text, /Other Seller/);
  assert.doesNotMatch(f.replies.at(-1).text, /Bright Accessories/);
  await f.tools.settings(user, user);
  assert.ok(f.replies.at(-1).buttons.flat().some(b => b.text.includes('Staff access')));
  assert.ok(!f.replies.at(-1).buttons.flat().some(b => b.text.includes('Platform administration')));
  await f.tools.settings(owner, owner);
  assert.ok(f.replies.at(-1).buttons.flat().some(b => b.text.includes('Platform administration')));
});

test('billing UI submits claims without credits and requires owner bank verification plus confirmation',async t=>{
  const f=fixture(t),b=f.tools.billing;f.connect(user);
  b.saveBank(owner,'Test Bank | 0123456789 | Courage Test');b.enable(owner);b.account(user);
  f.store.set('billingAccount:'+user,{...b.account(user),trialEligible:false});
  await f.tools.handle(user,user,'/billing');
  await f.tools.handle(user,user,'',button(f,'500'));
  const invoice=b.invoices(user)[0];assert.equal(invoice.credits,30);assert.equal(invoice.amount,500);
  await f.tools.handle(user,user,'',button(f,'I have paid'));
  await f.tools.handle(user,user,'',undefined,undefined,undefined,{photo:[{file_id:'receipt-photo-0123456789',file_size:4000}]});assert.equal(b.balance(user).available,0);
  assert.equal(b.invoice(invoice.id,user).receipt.fileId,'receipt-photo-0123456789');
  await f.tools.handle(owner,owner,'','tools:billingAdmin');await f.tools.handle(owner,owner,'',button(f,'Review NGN'));
  await f.tools.handle(owner,owner,'',button(f,'Verify received'));
  await f.tools.handle(owner,owner,'500 ACTUAL-BANK-123456');assert.equal(b.balance(user).available,0);
  const confirm=button(f,'Confirm money received');
  await f.tools.handle(other,other,'',confirm);assert.equal(b.balance(user).available,0);
  await f.tools.handle(owner,owner,'',confirm);assert.equal(b.balance(user).available,30);
  await f.tools.handle(owner,owner,'',confirm);assert.equal(b.balance(user).available,30);
});

test('owner can choose a vendor and exact extra free-credit amount with a one-use confirmation',async t=>{
  const f=fixture(t),b=f.tools.billing;f.connect(user);f.store.set('billingAccount:'+user,{mode:'credits',trialEligible:false,createdAt:Date.now()});
  await f.tools.handle(owner,owner,'','tools:billingAdmin');await f.tools.handle(owner,owner,'',button(f,'Give extra free'));
  await f.tools.handle(owner,owner,'',button(f,'Shop A'));
  await f.tools.handle(owner,owner,'7');assert.match(f.replies.at(-1).text,/7 extra FREE/);assert.equal(b.balance(user).available,0);
  const confirm=button(f,'Confirm 7 free');
  await f.tools.handle(other,other,'',confirm);assert.equal(b.balance(user).available,0);
  await f.tools.handle(owner,owner,'',confirm);await f.tools.handle(owner,owner,'',confirm);assert.equal(b.balance(user).available,7);
  assert.equal(b.invoices(user).length,0);assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM billing_payments').get().n,0);
});

test('receipt upload requires an image, preserves correction flow, and lets only the seller and owner view the proof',async t=>{
  const f=fixture(t),b=f.tools.billing;f.connect(user);b.saveBank(owner,'Test Bank | 0123456789 | Test Owner');b.enable(owner);
  f.store.set('billingAccount:'+user,{mode:'credits',trialEligible:false,createdAt:Date.now()});
  await f.tools.handle(user,user,'/billing');await f.tools.handle(user,user,'',button(f,'500'));const inv=b.invoices(user)[0];
  await f.tools.handle(user,user,'',button(f,'I have paid'));await f.tools.handle(user,user,'I paid');assert.match(f.replies.at(-1).text,/Upload a receipt screenshot/);assert.equal(f.tools.flows.get(user).kind,'billingReceipt');
  f.tools.flows.clear(); // A server restart must retain the pending invoice association.
  await f.tools.handle(user,user,'',undefined,undefined,undefined,{document:{file_id:'receipt-file-0123456789',file_size:4000,mime_type:'image/png'}});
  assert.equal(b.invoice(inv.id,user).state,'review');assert.equal(b.balance(user).available,0);
  const view=button(f,'View payment receipt');await f.tools.handle(other,other,'',view);assert.equal(f.network.filter(r=>r.method==='sendDocument').length,0);
  await f.tools.handle(user,user,'',view);assert.equal(f.network.filter(r=>r.method==='sendDocument').length,1);
  await f.tools.handle(owner,owner,'','tools:billingAdmin');await f.tools.handle(owner,owner,'',button(f,'Review NGN'));await f.tools.handle(owner,owner,'',button(f,'View payment receipt'));
  assert.equal(f.network.filter(r=>r.method==='sendDocument').length,2);assert.equal(b.balance(user).available,0);
});

test('bank setup accepts natural replies and a bare command opens the form without enabling billing',async t=>{
  const f=fixture(t);
  await f.tools.handle(owner,owner,'/billing_bank');assert.match(f.replies.at(-1).text,/one message/);
  assert.equal(f.tools.flows.get(owner).kind,'billingBank');
  await f.tools.handle(owner,owner,'OPay 0123456789 Courage Test');
  assert.equal(f.store.get('billingSettings').bank,'OPay');assert.equal(f.store.get('billingSettings').number,'0123456789');assert.equal(f.store.get('billingSettings').name,'Courage Test');
  assert.equal(f.store.get('billingSettings').enabled,undefined);
  await f.tools.handle(owner,owner,'/billing_bank 9PSB 1111111111 Test Merchant');assert.equal(f.store.get('billingSettings').bank,'9PSB');
  await f.tools.handle(owner,owner,'/billing_bank Test Bank | 2222222222 | Test Account');assert.equal(f.store.get('billingSettings').bank,'Test Bank');
  await f.tools.handle(other,other,'/billing_bank Other Bank 3333333333 Other Name');assert.equal(f.store.get('billingSettings').number,'2222222222');
});

test('staff dashboard retains the layout without exposing owner settings', async t => {
  const f = fixture(t); f.connect(user);
  const shop = f.store.get('sellerShop:' + shopId);
  f.store.set('sellerShop:' + shopId, { ...shop, staff: { [other]: 'viewer' } });
  f.store.set('sellerMembership:' + other, ['sellerShop:' + shopId]);
  await f.tools.menu(other, other);
  assert.match(f.replies.at(-1).text, /View-only access/);
  assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text.includes('Refresh dashboard')));
  assert.ok(!f.replies.at(-1).buttons.flat().some(b => b.callback_data === 'tools:alertHistory'));
  await f.tools.settings(other, other);
  assert.ok(!f.replies.at(-1).buttons.flat().some(b => /Staff access|Disconnect|WhatsApp|administration|Billing|review/.test(b.text)));
});

test('dashboard waiting-alert count excludes menu replies, other sellers and former shops',async t=>{
  const f=fixture(t);f.connect(user);f.connect(other,secondShop);
  f.store.replyQueued({chat_id:user,text:'Old menu reply'});
  f.store.queueOrderReply({chat_id:user,text:'Pending order'},shopId,user,'ORDER-1');
  f.store.queueOrderReply({chat_id:other,text:'Other owner'},secondShop,other,'ORDER-2');
  f.store.trackAlert('former',secondShop,user,'Telegram','FORMER',Date.now());
  await f.tools.menu(user,user);assert.match(f.replies.at(-1).text,/Telegram alerts: 1 order alerts waiting/);
});

test('stock validation preserves the quantity form so a corrected value can reach confirmation',async t=>{
  const f=fixture(t);f.connect(user);
  f.tools.flows.set(user,{kind:'quantity',value:{shopId,id:variantId,sku:'GLASS',label:'Phone glass'},expires:Date.now()+60000});
  await f.tools.handle(user,user,'ten');assert.match(f.replies.at(-1).text,/stock total/);
  assert.equal(f.tools.flows.get(user)?.kind,'quantity');
  await f.tools.handle(user,user,'10');assert.match(f.replies.at(-1).text,/Stock 3 → 10/);
  assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text==='Confirm stock update'));assert.equal(f.feeds.length,0);
});

test('summary and reminder switches can be turned off using buttons without changing the other setting',async t=>{
  const f=fixture(t);f.connect(user);
  await f.tools.handle(user,user,'','tools:digest8');await f.tools.handle(user,user,'','tools:remind4');
  await f.tools.handle(user,user,'',button(f,'Turn daily summary off'));
  assert.equal(f.store.get('sellerSchedule:'+user).time,null);assert.equal(f.store.get('sellerSchedule:'+user).remindHours,4);
  await f.tools.handle(user,user,'',button(f,'Turn reminders off'));assert.equal(f.store.get('sellerSchedule:'+user).remindHours,null);
});

test('connection health distinguishes a service outage from a credential failure',async t=>{
  const f=fixture(t);f.connect(user);let status=503;
  f.api.orders=async function*(){throw Object.assign(Error('Unavailable'),{status});};
  await f.tools.health(user,user);assert.match(f.replies.at(-1).text,/Shop A · temporarily unavailable/);assert.doesNotMatch(f.replies.at(-1).text,/Shop A · credentials need attention/);
  status=401;await f.tools.health(user,user);assert.match(f.replies.at(-1).text,/credentials need attention/);
});

test('order queue buttons preserve shop and status scope', async t => {
  const f = fixture(t); f.connect(user);
  const shop = f.store.get('sellerShop:' + shopId);
  await f.tools.openShop(user, user, 'pending', shop);
  assert.deepEqual(f.replies.at(-1).dashboard, [user, user, 'seller:orders:' + shopId + ':PENDING']);
  await f.tools.openShop(user, user, 'ready', shop);
  assert.deepEqual(f.replies.at(-1).dashboard, [user, user, 'seller:orders:' + shopId + ':READY_TO_SHIP']);
});

test('Orders menu exposes shipped delivered and exception queues for every shop', async t => {
  const f=fixture(t);f.connect(user);
  await f.tools.orderMenu(user,user);
  const labels=f.replies.at(-1).buttons.flat().map(b=>b.text).join(' ');
  assert.match(labels,/Shipped/);assert.match(labels,/Delivered/);assert.match(labels,/Returned/);assert.match(labels,/Cancelled/);assert.match(labels,/All active/);
  const shop=f.store.get('sellerShop:'+shopId);
  for(const [kind,status] of [['shipped','SHIPPED'],['delivered','DELIVERED'],['failed','FAILED'],['cancelled','CANCELED'],['returned','RETURNED']]) {
    await f.tools.openShop(user,user,kind,shop);
    assert.equal(f.replies.at(-1).dashboard[2],'seller:orders:'+shopId+':'+status);
  }
});

test('revoking staff invalidates cached labels and prevents another document download',async t=>{
  const f=fixture(t);f.connect(user);
  f.store.set('sellerShop:'+shopId,{...f.store.get('sellerShop:'+shopId),staff:{[other]:'packing'}});
  f.store.set('sellerMembership:'+other,['sellerShop:'+shopId]);
  await f.tools.offerLabel(other,{label:await sampleLabel(),trackingNumber:'TRACK'},shopId);
  const id=f.store.get('labelSheet:'+other)[0].id;
  await f.tools.removeStaff(user,user,{shopId,id:other});
  await assert.rejects(f.tools.labelAction(other,other,'labelCenter',id),/expired/);
  assert.ok(!f.network.some(n=>n.method==='sendDocument'));
});

test('WhatsApp cooldown cannot select a stale code for a different number', async t => {
  const f=fixture(t);
  f.store.set('sellerAlert:account:'+user,{challenge:{jid:'2348111111111@s.whatsapp.net',attempts:0,expires:Date.now()+300000}});
  f.tools.alerts=async()=>({status:'cooldown'});
  await f.tools.handle(user,user,'','tools:whatsapp');
  await f.tools.handle(user,user,'2348222222222');
  assert.equal(f.tools.flows.get(user).kind,'whatsapp');
  assert.ok(!f.replies.some(r=>r.text==='Verification options'));
});

test('WhatsApp wrong codes retain entry flow and missing codes request a number', async t => {
  const f=fixture(t);
  await f.tools.handle(user,user,'','tools:verify');
  assert.equal(f.tools.flows.get(user).kind,'whatsapp');
  await f.tools.handle(user,user,'2348111111111');
  f.tools.alerts=async()=>({status:'incorrect'});
  await f.tools.handle(user,user,'000000');
  assert.equal(f.tools.flows.get(user).kind,'verify');
  f.tools.alerts=async()=>({status:'verified'});
  await f.tools.handle(user,user,'123456');
  assert.equal(f.tools.flows.has(user),false);
});


test('one staff invitation assigns multiple selected shops atomically and works only once',async t=>{
  const f=fixture(t);f.connect(user);f.connect(user,secondShop,'Shop B');
  await f.tools.invite(user,user,{shopIds:[shopId,secondShop],role:'packing'});
  const code=f.replies.at(-1).text.match(/invite_([a-f0-9]{24})/)[1];
  await f.tools.join(other,other,code);
  assert.equal(f.store.get('sellerShop:'+shopId).staff[other],'packing');assert.equal(f.store.get('sellerShop:'+secondShop).staff[other],'packing');
  assert.equal(f.store.get('sellerMembership:'+other).length,2);
  await assert.rejects(f.tools.join('400','400',code),/expired|revoked/);
  await f.tools.menu(other,other);assert.match(f.replies.at(-1).text,/2 connected shops/);assert.doesNotMatch(f.replies.at(-1).text,/Total order credits/);
});
test('multi-shop invitations reject invalid roles and ownership changes without partial access',async t=>{
  const f=fixture(t);f.connect(user);f.connect(user,secondShop,'Shop B');
  await assert.rejects(f.tools.invite(user,user,{shopIds:[shopId],role:'owner'}),/Invalid staff role/);
  await f.tools.invite(user,user,{shopIds:[shopId,secondShop],role:'viewer'});
  const code=f.replies.at(-1).text.match(/invite_([a-f0-9]{24})/)[1];
  f.store.set('sellerShop:'+secondShop,{...f.store.get('sellerShop:'+secondShop),owner:'500'});
  await assert.rejects(f.tools.join(other,other,code),/expired|revoked/);
  assert.equal(f.store.get('sellerShop:'+shopId).staff?.[other],undefined);assert.equal(f.store.get('sellerMembership:'+other),undefined);
});
test('staff assignment changes preserve other owners shops, remove cached labels and reject stale permission edits',async t=>{
  const f=fixture(t);f.connect(user);f.connect(user,secondShop,'Shop B');
  const foreign='99999999-9999-9999-9999-999999999999';f.connect('500',foreign,'Foreign shop');
  for(const id of [shopId,foreign])f.store.set('sellerShop:'+id,{...f.store.get('sellerShop:'+id),staff:{[other]:'packing'}});
  f.store.set('sellerMembership:'+other,['sellerShop:'+shopId,'sellerShop:'+foreign]);f.store.set('labelSheet:'+other,[{shopId},{shopId:foreign}]);
  const draft=await f.tools.staffManager.draft(user,other);draft.selected=[secondShop];draft.role='viewer';
  await f.tools.staffManager.save(user,user,draft);
  assert.equal(f.store.get('sellerShop:'+shopId).staff[other],undefined);assert.equal(f.store.get('sellerShop:'+secondShop).staff[other],'viewer');assert.equal(f.store.get('sellerShop:'+foreign).staff[other],'packing');
  assert.deepEqual(f.store.get('sellerMembership:'+other),['sellerShop:'+foreign,'sellerShop:'+secondShop]);assert.deepEqual(f.store.get('labelSheet:'+other),[{shopId:foreign}]);
  await assert.rejects(f.tools.staffManager.save(user,user,draft),/access changed/);
  const forged=await f.tools.staffManager.draft(user,other);forged.selected=[foreign];await assert.rejects(f.tools.staffManager.save(user,user,forged),/ownership changed/);
  const revoked=await f.tools.staffManager.draft(user,other,true);await f.tools.staffManager.save(user,user,revoked);assert.deepEqual(f.store.get('sellerMembership:'+other),['sellerShop:'+foreign]);
});
test('staff management UI scopes buttons to owner, previews assignments and supports cancelling pending invites',async t=>{
  const f=fixture(t);f.connect(user);f.connect(user,secondShop,'Shop B');
  await f.tools.handle(user,user,'','tools:staffAdmin');const newInvite=button(f,'Invite staff');
  await f.tools.handle(other,other,'',newInvite);assert.match(f.replies.at(-1).text,/expired/);
  await f.tools.handle(user,user,'',newInvite);await f.tools.handle(user,user,'',button(f,'Shop A'));await f.tools.handle(user,user,'',button(f,'Packing and Ready'));
  await f.tools.handle(user,user,'',button(f,'Review assignments'));assert.match(f.replies.at(-1).text,/Review staff access/);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM kv WHERE k LIKE 'staffInvite:%'").get().n,0);
  await f.tools.handle(user,user,'',button(f,'Create invitation'));assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM kv WHERE k LIKE 'staffInvite:%'").get().n,1);
  await f.tools.handle(user,user,'','tools:staffAdmin');await f.tools.handle(user,user,'',button(f,'Pending invitations'));await f.tools.handle(user,user,'',button(f,'Cancel'));
  assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM kv WHERE k LIKE 'staffInvite:%'").get().n,0);
});
