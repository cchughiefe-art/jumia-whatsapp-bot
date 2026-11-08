import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/store.js';
import { Jumia, apiDate } from '../src/jumia.js';
import { Monitor } from '../src/monitor.js';
import { Commands } from '../src/commands.js';
import { isOwnerMessage, messageText, redactSignalSessionLogs } from '../src/whatsapp.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jumia-test-'));
  const key = randomBytes(32).toString('base64');
  const store = new Store(dir, key);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, dir, key };
}
const config = { country: 'NG', businessClient: 'jumia-ng', lookbackDays: 7, ownerPhone: '2348012345678' };
const variation = { id: 'variation-id', sellerSku: 'GLASS', businessClients: [{ code: 'jumia-ng', qc: { status: 'APPROVED' }, status: 'INACTIVE' }] };

test('Signal session console dumps redact private keys without suppressing useful connection errors',()=>{
  const output=[],logger=Object.fromEntries(['log','info','warn','error','debug'].map(method=>[method,(...args)=>output.push({method,args})]));
  redactSignalSessionLogs(logger);const wrapped=logger.info;redactSignalSessionLogs(logger);assert.equal(logger.info,wrapped);
  const session={currentRatchet:{ephemeralKeyPair:{privKey:Buffer.from('test-session-secret')},rootKey:Buffer.from('test-root-secret')}};
  logger.info('Closing session:',session);logger.warn('Session already closed',{arbitrarySecret:'test-session-secret'});logger.debug('Other dump',session);
  logger.error('WhatsApp reconnect failed',{status:408});logger.log('WhatsApp connected');
  assert.ok(!JSON.stringify(output).includes('test-session-secret'));assert.ok(!JSON.stringify(output).includes('test-root-secret'));
  assert.ok(output.slice(0,3).every(row=>row.args[1]==='[WhatsApp session details redacted]'));
  assert.equal(output[3].args[1].status,408);assert.equal(output[4].args[0],'WhatsApp connected');
  assert.equal(session.currentRatchet.ephemeralKeyPair.privKey.toString(),'test-session-secret','redaction does not mutate session keys');
});

test('NG order polling includes a new order when the API interprets date filters in Lagos time', async t=>{
  const {store}=fixture(t),now=Date.parse('2026-11-08T07:18:50Z'),requests=[];
  const api=new Jumia(config,store,async url=>{
    const q=new URL(url).searchParams;requests.push(q);
    const visible=q.get('updatedBefore')>='2026-11-08 07:29:28';
    return Response.json({orders:visible?[{id:'pending-1386839726',number:'1386839726',status:'PENDING',totalItems:1,createdAt:'2026-11-08T06:29:27Z'}]:[]});
  });
  api.token=async()=> 'fake';api.limited=fn=>fn();
  const monitor=new Monitor(api,store,config,async()=>{},()=>now);
  await monitor.scan();
  assert.match(store.nextNotice()?.text||'',/1386839726/);
  assert.equal(requests[0].get('updatedBefore'),'2026-11-08 08:18:50');
  assert.equal(store.get('orderCursor'),now,'cursor remains an absolute UTC instant');
});

test('order adapter converts both date pairs, handles Lagos midnight and preserves caller inputs',async t=>{
  const {store}=fixture(t),requests=[];
  const api=new Jumia(config,store,async url=>{requests.push(new URL(url).searchParams);return Response.json({orders:[]});});
  api.token=async()=> 'fake';api.limited=fn=>fn();
  const query={createdAfter:apiDate(Date.parse('2026-11-08T22:30:00Z')),createdBefore:apiDate(Date.parse('2026-11-08T23:30:00Z'))};
  for await(const _ of api.orders(query)){}
  assert.equal(requests[0].get('createdAfter'),'2026-11-08 23:30:00');
  assert.equal(requests[0].get('createdBefore'),'2026-11-09 00:30:00');
  assert.equal(query.createdBefore,'2026-11-08 23:30:00');
  for await(const _ of api.orders({status:'PENDING'})){}
  assert.equal(requests[1].has('createdBefore'),false);
  assert.equal(requests[1].has('updatedBefore'),false);
  for await(const _ of api.orders({createdAfter:'2026-11-01',createdBefore:'2026-11-08'})){}
  assert.equal(requests[2].get('createdAfter'),'2026-11-01');
});

test('encrypted state, one-use owner confirmations, expiry and exclusive lease', t => {
  const { store, dir } = fixture(t);
  store.set('secret', { token: 'super-secret-token' });
  assert.equal(store.get('secret').token, 'super-secret-token');
  const bytes = Buffer.concat([readFileSync(join(dir, 'bot.db')), readFileSync(join(dir, 'bot.db-wal'))]);
  assert.equal(bytes.includes(Buffer.from('super-secret-token')), false);
  const code = store.stage('owner', { command: 'stock' }, 1000);
  assert.throws(() => store.consume('stranger', code, 1001));
  assert.equal(store.consume('owner', code, 1001).command, 'stock');
  assert.throws(() => store.consume('owner', code, 1002));
  const expired = store.stage('owner', {}, 1000);
  assert.throws(() => store.consume('owner', expired, 121001));
  assert.equal(store.acquire(), true);
  const oldLease = store.lease;
  store.lease = 'different-process';
  assert.equal(store.acquire(), false);
  store.lease = oldLease;
});

test('OAuth refresh is single-flight and rotated tokens persist', async t => {
  const { store } = fixture(t); let calls = 0;
  const api = new Jumia({ clientId: 'client', refreshToken: 'initial' }, store, async (url, options) => {
    calls++;
    assert.equal(String(url), 'https://vendor-api.jumia.com/token');
    assert.equal(options.body.get('refresh_token'), 'initial');
    await new Promise(r => setTimeout(r, 5));
    return Response.json({ access_token: 'access', refresh_token: 'rotated', expires_in: 3600 });
  });
  assert.deepEqual(await Promise.all([api.token(), api.token()]), ['access', 'access']);
  assert.equal(calls, 1);
  assert.equal(store.get('oauth').refresh_token, 'rotated');
  const afterRestart = new Jumia({}, store, () => { throw Error('Should use persisted token'); });
  assert.equal(await afterRestart.token(), 'access');
});

test('pagination follows tokens and rejects loops', async t => {
  const { store } = fixture(t); const api = new Jumia(config, store); const queries = [];
  api.request = async (_, { query }) => { queries.push(query); return { orders: [], nextToken: 'same' }; };
  await assert.rejects(async () => { for await (const page of api.orders()) void page; }, /Repeated pagination/);
  assert.equal(queries.length, 2); assert.equal(queries[1].token, 'same');
});

test('poll overlap deduplicates; failed delivery retains queue; failed scan preserves cursor', async t => {
  const { store } = fixture(t); let fail = false, online = false; let delivered = 0;
  const api = { async *orders(q) {
    assert.ok(q.updatedAfter); assert.equal(q.createdAfter, undefined);
    yield [{ id: 'order', number: '123', status: 'PENDING', totalItems: 1 }];
    if (fail) throw Error('page two failed');
  } };
  const monitor = new Monitor(api, store, config, async () => { if (!online) throw Error('offline'); delivered++; }, () => 1000000000);
  await monitor.scan(); await monitor.scan();
  assert.equal(store.db.prepare('SELECT count(*) n FROM outbox').get().n, 1);
  await assert.rejects(monitor.deliver()); assert.ok(store.nextNotice());
  online = true; await monitor.deliver(); assert.equal(delivered, 1); assert.equal(store.nextNotice(), undefined);
  const cursor = store.get('orderCursor'); fail = true;
  await assert.rejects(monitor.scan()); assert.equal(store.get('orderCursor'), cursor);
});

test('writes require confirmation and current QC; inactive payload and USD guard', async t => {
  const { store } = fixture(t); const writes = []; let approved = true;
  const api = { variation: async () => ({ product: { name: 'Glass' }, variation: { ...variation, businessClients: [{ code: 'jumia-ng', qc: { status: approved ? 'APPROVED' : 'PENDING' } }] } }), feed: async (type, body) => { writes.push({ type, body }); return 'feed-id'; } };
  const commands = new Commands(api, store, config, {});
  const staged = await commands.handle('owner', '!j stock GLASS 10');
  assert.equal(writes.length, 0);
  const code = staged.match(/confirm ([a-f0-9]+)/)[1];
  await commands.handle('owner', '!j confirm ' + code);
  assert.deepEqual(writes[0], { type: 'stock', body: { id: 'variation-id', sellerSku: 'GLASS', stock: 10 } });
  await assert.rejects(commands.handle('owner', '!j confirm ' + code));
  await assert.rejects(commands.handle('owner', '!j activate GLASS'), /disabled/);
  await assert.rejects(commands.handle('owner', '!j price GLASS 5320 NGN'), /disabled/);
  const prices = new Commands(api, store, { ...config, allowPrice: true }, {});
  await assert.rejects(prices.handle('owner', '!j price GLASS 5320 NGN'), /write currency must be verified/);
  const pending = await commands.handle('owner', '!j deactivate GLASS');
  const pendingCode = pending.match(/confirm ([a-f0-9]+)/)[1]; approved = false;
  await assert.rejects(commands.handle('owner', '!j confirm ' + pendingCode), /approval changed/);
  approved = true;
  const inactive = await commands.handle('owner', '!j deactivate GLASS');
  await commands.handle('owner', '!j confirm ' + inactive.match(/confirm ([a-f0-9]+)/)[1]);
  assert.deepEqual(writes[1].body.businessClients, [{ businessClientCode: 'jumia-ng', status: 'INACTIVE' }]);
});

test('feed partial failures notify as failures and remove pending entry atomically', async t => {
  const { store } = fixture(t);
  store.set('pendingFeeds', [{ id: 'feed', label: 'stock GLASS' }]);
  const monitor = new Monitor({ feedStatus: async () => ({ status: 'COMPLETED', completed: 0, failed: 1 }) }, store, config, async () => {});
  await monitor.checkFeeds();
  assert.match(store.nextNotice().text, /partial failure/);
  assert.deepEqual(store.get('pendingFeeds'), []);
});

test('owner authorization rejects strangers and groups, accepts protocol PN alternate', () => {
  const m = remoteJid => ({ key: { remoteJid } });
  assert.equal(isOwnerMessage(m('2348012345678@s.whatsapp.net'), config), true);
  assert.equal(isOwnerMessage(m('2348012345679@s.whatsapp.net'), config), false);
  assert.equal(isOwnerMessage({ key: { remoteJid: 'group@g.us', remoteJidAlt: '2348012345678@s.whatsapp.net' } }, config), false);
  assert.equal(isOwnerMessage({ key: { remoteJid: '12345@lid', remoteJidAlt: '2348012345678@s.whatsapp.net' } }, config), true);
  assert.equal(messageText({ message: { ephemeralMessage: { message: { conversation: '!j help' } } } }), '!j help');
});

test('unsafe endpoints are rejected without requesting credentials', async t => {
  const { store } = fixture(t); const api = new Jumia(config, store);
  await assert.rejects(api.request('https://attacker.invalid'), /allowlisted/);
});

test('ambiguous feed failures are never automatically replayed', async t => {
  const { store } = fixture(t); let calls = 0;
  store.set('oauth', { access_token: 'access', refresh_token: 'refresh', expiresAt: Date.now() + 3600000 });
  const api = new Jumia(config, store, async () => { calls++; throw Error('socket disconnected after submission'); });
  await assert.rejects(api.feed('stock', { id: 'id', sellerSku: 'GLASS', stock: 10 }), /socket disconnected/);
  assert.equal(calls, 1);
});

test('item formatting follows nested product schema and excludes buyer details', async t => {
  const { store } = fixture(t);
  const commands = new Commands({ items: async () => ({ items: [{ id: 'item', product: { name: 'Glass', sellerSku: 'GLASS' }, status: 'PENDING', paidPriceLocal: 5320, buyerPhone: 'private', address: 'private' }] }) }, store, config, {});
  const result = await commands.handle('owner', '!j items 41ea7c3b-20f0-466d-a095-e6e909298180');
  assert.match(result, /GLASS/); assert.match(result, /5320/); assert.doesNotMatch(result, /private/);
});

test('live NGN offer is labelled correctly; missing global currency stays unknown', async t => {
  const { store } = fixture(t);
  const offer = { localCurrency: 'NGN', localValue: 10500, currency: 'NGN', value: 10500, salePrice: { localValue: 5320, value: 5320, startAt: '2020-01-01T00:00:00Z', endAt: '2035-01-01T00:00:00Z' } };
  const v = { ...variation, variation: 'Black ', globalPrice: { value: 10500 }, businessClients: [{ code: 'jumia-ng', qc: { status: 'APPROVED' }, status: 'INACTIVE', price: offer }] };
  const commands = new Commands({ variation: async () => ({ product: { name: 'Glass' }, variation: v }) }, store, { ...config, allowPrice: true }, {});
  const result = JSON.parse(await commands.handle('owner', '!j product GLASS'));
  assert.equal(result.globalPriceUSD, undefined);
  assert.deepEqual(result.globalPrice, { currency: null, value: 10500 });
  assert.deepEqual(result.currentOffer, { currency: 'NGN', regularPrice: 10500, currentPrice: 5320, saleActive: true });
  assert.equal(result.variation, 'Black');
  offer.salePrice.endAt = '2021-01-01T00:00:00Z';
  assert.equal(JSON.parse(await commands.handle('owner', '!j product GLASS')).currentOffer.currentPrice, 10500);
  await assert.rejects(commands.handle('owner', '!j price GLASS 5320 USD'), /write currency must be verified/);
  const code = store.stage('owner', { command: 'price', sku: 'GLASS', id: v.id, value: 5 });
  await assert.rejects(commands.handle('owner', '!j confirm ' + code), /write currency is verified/);
});

