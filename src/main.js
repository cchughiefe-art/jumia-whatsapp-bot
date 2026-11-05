import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Store } from './store.js';
import { Jumia } from './jumia.js';
import { Monitor } from './monitor.js';
import { Commands } from './commands.js';
import { WhatsApp } from './whatsapp.js';

function digits(name, required = false) { const v = process.env[name] || ''; if ((required && !v) || (v && !/^\d{8,16}$/.test(v))) throw new Error(`${name} must contain international digits without +`); return v; }
function number(name, fallback, min, max) { const n = Number(process.env[name] || fallback); if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Invalid ${name}`); return n; }
const c = {
  ownerPhone: digits('OWNER_PHONE', true), ownerLid: digits('OWNER_LID'), pairingPhone: digits('PAIRING_PHONE'),
  clientId: process.env.JUMIA_CLIENT_ID, clientSecret: process.env.JUMIA_CLIENT_SECRET,
  refreshToken: process.env.JUMIA_REFRESH_TOKEN, country: process.env.JUMIA_COUNTRY || 'NG',
  businessClient: process.env.JUMIA_BUSINESS_CLIENT || 'jumia-ng', shopId: process.env.JUMIA_SHOP_ID || '',
  pollSeconds: number('POLL_SECONDS', 30, 15, 3600), lookbackDays: number('ORDER_LOOKBACK_DAYS', 7, 1, 89),
  allowPrice: process.env.ALLOW_PRICE_WRITES === 'true', allowActivation: process.env.ALLOW_ACTIVATION === 'true'
};
if (!c.clientId) throw new Error('JUMIA_CLIENT_ID is required');
if (!/^[A-Z]{2}$/.test(c.country) || !/^jumia-[a-z]{2}$/.test(c.businessClient)) throw new Error('Invalid country/business-client configuration');
const store = new Store(resolve(process.env.DATA_DIR || './data'), process.env.DATA_KEY || '');
if (!store.acquire()) throw new Error('Another bot instance holds this database lease. Use one process only.');
const api = new Jumia(c, store);
let commands;
const wa = new WhatsApp(c, store, (owner, text) => commands.handle(owner, text));
const monitor = new Monitor(api, store, c, text => wa.send(text));
commands = new Commands(api, store, c, monitor);
const heartbeat = setInterval(() => { if (!store.heartbeat()) { console.error('Lost database lease'); shutdown(1); } }, 30000);
let stopped = false, timer, running = Promise.resolve();
async function tick() {
  if (stopped) return;
  running = (async () => {
    try { await monitor.scan(); } catch (e) { console.error('Order polling failed:', e.message); }
    try { await monitor.checkFeeds(); } catch (e) { console.error('Feed polling failed:', e.message); }
    if (wa.online) try { await monitor.deliver(); } catch { console.error('Order alert delivery deferred'); }
  })();
  await running;
  if (!stopped) timer = setTimeout(tick, c.pollSeconds * 1000);
}
const server = createServer((req, res) => {
  if (req.url !== '/healthz' || req.method !== 'GET') { res.writeHead(404); res.end(); return; }
  const healthy = wa.online && monitor.health.lastSuccess && Date.now() - Date.parse(monitor.health.lastSuccess) < Math.max(c.pollSeconds * 4000, 180000) && !monitor.health.lastError;
  res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  // Public health contains no credentials, phone numbers, order IDs or internal errors.
  res.end(JSON.stringify({ ok: Boolean(healthy), whatsapp: wa.online, lastOrderCheck: monitor.health.lastSuccess }));
});
server.listen(number('PORT', 3000, 1, 65535), process.env.HEALTH_HOST || '127.0.0.1');
async function shutdown(code = 0) {
  if (stopped) return;
  stopped = true; clearInterval(heartbeat); clearTimeout(timer); wa.stop(); server.close();
  await running.catch(() => {}); await wa.serial.catch(() => {});
  store.release(); store.close(); process.exit(code);
}
process.on('SIGINT', () => shutdown()); process.on('SIGTERM', () => shutdown());
await wa.connect(); await tick();
