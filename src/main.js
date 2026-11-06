import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from './store.js';
import { Jumia, apiDate } from './jumia.js';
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

async function telegramReply(chat, text, buttons) {
  const characters = Array.from(text);
  for (let i = 0; i < characters.length; i += 1800) {
    await telegram('sendMessage', { chat_id: chat, text: characters.slice(i, i + 1800).join(''), ...(buttons && i + 1800 >= characters.length ? { reply_markup: { inline_keyboard: buttons } } : {}) });
  }
}


let stockFlow;
const stockOwner = 'telegram-stock:' + telegramOwner;
const startMenu = [[{ text: 'Update Stock', callback_data: 'stock:start' }, { text: 'Pending Orders', callback_data: 'orders:pending' }]];

function stockButtons(choices) {
  return choices.map(([text, action]) => [{
    text: Array.from(text).slice(0, 70).join(''),
    callback_data: 'stock:' + stockFlow.id + ':' + action
  }]);
}

async function handleStock(message, action) {
  const chat = message.chat.id;
  const reply = (text, buttons) => telegramReply(chat, text, buttons);
  if (action === 'stock:start' || message.text?.trim() === '/update_stock') {
    stockFlow = { id: randomUUID(), expires: Date.now() + 300000, step: 'search' };
    return reply('Enter the product name or seller SKU.', stockButtons([['Cancel', 'cancel']]));
  }
  if (!stockFlow || Date.now() >= stockFlow.expires) {
    stockFlow = undefined;
    if (action) return reply('This stock session expired. Start a new one.', startMenu);
    return;
  }
  if (action) {
    const [namespace, id, choice] = action.split(':');
    if (namespace !== 'stock' || id !== stockFlow.id) return reply('This button is from an earlier stock session.');
    if (choice === 'cancel') {
      stockFlow = undefined;
      return reply('Stock update cancelled.', startMenu);
    }
    if (choice === 'confirm' && stockFlow.step === 'confirm') {
      const { code } = stockFlow;
      stockFlow = undefined;
      const result = await commands.handle(stockOwner, '!j confirm ' + code);
      return reply(result.replaceAll('!j ', '/'), startMenu);
    }
    if (stockFlow.step !== 'variant' || !/^\d+$/.test(choice)) return;
    const variant = stockFlow.matches[Number(choice)];
    if (!variant) return;
    Object.assign(stockFlow, { variant, step: 'quantity' });
    return reply(variant.label + '\nEnter the new total stock (0–1,000,000).', stockButtons([['Cancel', 'cancel']]));
  }
  const input = message.text?.trim();
  if (!input || input.startsWith('/')) return;
  if (stockFlow.step === 'search') {
    if (input.length < 2 || input.length > 100) return reply('Enter 2–100 characters from the product name or SKU.');
    const query = input.toLowerCase().split(/\s+/);
    const matches = new Map();
    for await (const page of api.products()) {
      for (const product of page) {
        for (const variant of product.variations || []) {
          const sku = variant.sellerSku;
          if (!sku || /\s/.test(sku)) continue;
          const label = [product.name, variant.variation, sku].filter(Boolean).join(' · ');
          if (!query.every(word => label.toLowerCase().includes(word))) continue;
          const country = variant.businessClients?.find(entry => entry.code === c.businessClient);
          if (country?.qc?.status !== 'APPROVED') continue;
          matches.set(sku, { sku, label, button: [variant.variation, sku].filter(Boolean).join(' · ') });
          if (matches.size > 10) return reply('More than 10 variants match. Add the model or colour to narrow your search.');
        }
      }
    }
    if (!matches.size) return reply('No QC-approved variants matched. Try a different name or SKU.');
    stockFlow.matches = [...matches.values()];
    stockFlow.step = 'variant';
    return reply('Choose a variant:\n' + stockFlow.matches.map((item, i) => (i + 1) + '. ' + item.label).join('\n'),
      stockButtons([...stockFlow.matches.map((item, i) => [(i + 1) + '. ' + item.button, String(i)]), ['Cancel', 'cancel']]));
  }
  if (stockFlow.step === 'quantity') {
    if (!/^(0|[1-9]\d{0,6})$/.test(input) || Number(input) > 1000000) return reply('Enter a whole number from 0 to 1,000,000.');
    const { variant } = stockFlow;
    const staged = await commands.handle(stockOwner, '!j stock ' + variant.sku + ' ' + input);
    const code = staged.match(/Send !j confirm (\S+) within 2 minutes/)?.[1];
    if (!code) throw new Error('Could not prepare the stock confirmation');
    Object.assign(stockFlow, { code, step: 'confirm', expires: Date.now() + 120000 });
    return reply('Set stock to ' + input + '?\n' + variant.label,
      stockButtons([['Confirm', 'confirm'], ['Cancel', 'cancel']]));
  }
}


const orderIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function pendingOrders(chat) {
  const orders = [];
  for await (const page of api.orders({
    status: 'PENDING', sort: 'DESC', size: 10,
    createdAfter: apiDate(Date.now() - 7 * 86400000), createdBefore: apiDate(Date.now())
  })) {
    orders.push(...page.filter(order => orderIdPattern.test(order.id)));
    if (orders.length >= 10) break;
  }
  return telegramReply(chat, orders.length ? 'Pending orders from the last 7 days. Tap an order to see what to pack.' : 'No pending orders in the last 7 days.',
    orders.slice(0, 10).map(order => [{ text: 'Order ' + (order.number || order.id), callback_data: 'order:' + order.id }]));
}

async function showPendingOrder(chat, id) {
  if (!orderIdPattern.test(id)) return;
  const { items } = await api.items(id);
  if (!Array.isArray(items)) throw new Error('Jumia did not return an item list');
  const lines = items.map(item => [
    item.product?.name || 'Unnamed item',
    item.product?.variation,
    item.product?.sellerSku,
    item.status,
    item.quantity == null ? null : 'Qty ' + item.quantity,
    money(item.paidPriceLocal || item.paidPrice)
  ].filter(Boolean).join(' · '));
  return telegramReply(chat, 'Order ' + id + '\n\n' + (lines.join('\n') || 'No items returned.'),
    [[{ text: 'Back to Pending Orders', callback_data: 'orders:pending' }]]);
}

async function pollTelegram() {
  let offset;
  while (!telegramStop.signal.aborted) {
    try {
      const updates = await telegram('getUpdates', { offset, timeout: 20, allowed_updates: ['message', 'callback_query'] });
      for (const update of updates) {
        if (telegramStop.signal.aborted) return;
        offset = update.update_id + 1;
        const callback = update.callback_query;
        const message = callback?.message || update.message;
        if (message?.chat?.type !== 'private' || String((callback?.from || message.from)?.id) !== telegramOwner ||
            String(message.chat.id) !== telegramOwner) continue;
        if (!store.acceptMessage('telegram:' + update.update_id)) continue;
        if (callback?.data === 'orders:pending' || callback?.data?.startsWith('order:') || (!callback && message.text?.trim() === '/pending')) {
          if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
          try {
            if (callback?.data?.startsWith('order:')) await showPendingOrder(message.chat.id, callback.data.slice(6));
            else await pendingOrders(message.chat.id);
          } catch (error) {
            await telegramReply(message.chat.id, 'Could not load orders: ' + String(error.message).slice(0, 500), startMenu);
          }
          continue;
        }
        if (callback || message.text?.trim() === '/update_stock' || (stockFlow && !message.text?.trim().startsWith('/'))) {
          if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
          try { await handleStock(message, callback?.data); }
          catch (error) { await telegramReply(message.chat.id, 'Stock workflow failed: ' + String(error.message).slice(0, 500)); }
          continue;
        }
        const match = message.text?.trim().match(/^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
        if (!match) continue;
        const command = match[1] === 'start' ? 'help' : match[1];
        let reply;
        try {
          reply = await commands.handle('telegram:' + telegramOwner, '!j ' + command + ' ' + (match[2] || ''));
        } catch (error) {
          reply = 'Command failed: ' + String(error.message).slice(0, 1000);
        }
        if (reply) await telegramReply(message.chat.id, reply.replace('Jumia WhatsApp controls', 'Jumia Telegram controls').replaceAll('!j ', '/'), command === 'help' ? startMenu : undefined);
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
