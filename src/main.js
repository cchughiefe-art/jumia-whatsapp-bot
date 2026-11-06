import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

const telegramToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
const telegramOwner = process.env.TELEGRAM_OWNER_ID?.trim();
const telegramEnabled = Boolean(telegramToken && /^[1-9]\d*$/.test(telegramOwner || ''));
if (Boolean(telegramToken || telegramOwner) && !telegramEnabled) {
  console.error('Telegram requires both TELEGRAM_BOT_TOKEN and a numeric TELEGRAM_OWNER_ID');
}
const telegramStop = new AbortController();

async function telegram(method, body) {
  const response = await fetch('https://api.telegram.org/bot' + telegramToken + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), redirect: 'error',
    signal: AbortSignal.any([telegramStop.signal, AbortSignal.timeout(35000)])
  });
  if (!response.ok) throw new Error('Telegram HTTP ' + response.status);
  const data = await response.json();
  if (!data.ok) throw new Error('Telegram rejected ' + method);
  return data.result;
}

async function telegramReply(chat, text) {
  const characters = Array.from(text);
  for (let i = 0; i < characters.length; i += 1800) {
    await telegram('sendMessage', { chat_id: chat, text: characters.slice(i, i + 1800).join('') });
  }
}

async function pollTelegram() {
  let offset;
  while (!telegramStop.signal.aborted) {
    try {
      const updates = await telegram('getUpdates', { offset, timeout: 20, allowed_updates: ['message'] });
      for (const update of updates) {
        if (telegramStop.signal.aborted) return;
        offset = update.update_id + 1;
        const message = update.message;
        if (message?.chat?.type !== 'private' || String(message.from?.id) !== telegramOwner ||
            String(message.chat.id) !== telegramOwner) continue;
        const match = message.text?.trim().match(/^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
        if (!match || !store.acceptMessage('telegram:' + update.update_id)) continue;
        const command = match[1] === 'start' ? 'help' : match[1];
        let reply;
        try {
          reply = await commands.handle('telegram:' + telegramOwner, '!j ' + command + ' ' + (match[2] || ''));
        } catch (error) {
          reply = 'Command failed: ' + String(error.message).slice(0, 1000);
        }
        if (reply) await telegramReply(message.chat.id, reply.replace('Jumia WhatsApp controls', 'Jumia Telegram controls').replaceAll('!j ', '/'));
      }
    } catch {
      if (telegramStop.signal.aborted) return;
      console.error('Telegram polling or reply failed; retrying');
      await delay(5000, undefined, { signal: telegramStop.signal }).catch(() => {});
    }
  }
}

function money(amount) {
  return amount?.currency && amount.value != null ? amount.currency + ' ' + amount.value : 'Not provided';
}

async function sendWhatsAppNotice(text) {
  const orderId = text.match(/^Order ID: ([a-f0-9-]{36})$/im)?.[1];
  if (!orderId) return wa.send(text);
  const { items } = await api.items(orderId);
  if (!Array.isArray(items) || !items.length) throw new Error('Order items not available yet');
  const lines = [];
  for (const item of items) {
    const sku = item.product?.sellerSku;
    let variant = item.product?.variation;
    if (typeof variant !== 'string' && sku) {
      try { variant = (await api.variation(sku)).variation.variation; } catch { /* Some historical SKUs are unavailable. */ }
    }
    lines.push([
      item.product?.name || 'Product name not provided',
      'Variant: ' + (typeof variant === 'string' && variant.trim() ? variant.trim() : 'Not provided'),
      'Seller SKU: ' + (sku || 'Not provided'),
      'Quantity: ' + (item.quantity ?? 1),
      'Paid price: ' + money(item.paidPriceLocal || item.paidPrice)
    ].join('\n'));
  }
  await wa.send(text + '\n\n' + lines.join('\n\n'));
}

let commands;
const wa = new WhatsApp(c, store, (owner, text) => telegramEnabled ? null : commands.handle(owner, text));
const monitor = new Monitor(api, store, c, sendWhatsAppNotice);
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
  stopped = true; telegramStop.abort(); clearInterval(heartbeat); clearTimeout(timer); wa.stop(); server.close();
  await telegramTask; await running.catch(() => {}); await wa.serial.catch(() => {});
  store.release(); store.close(); process.exit(code);
}
process.on('SIGINT', () => shutdown()); process.on('SIGTERM', () => shutdown());
const telegramTask = telegramEnabled ? pollTelegram() : Promise.resolve();
await wa.connect(); await tick();
