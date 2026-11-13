import {serviceHealth, OwnerIncidents} from './reliability.js';
import {buildRecoveryBundle, restoreRecoveryBundle, sendRecoveryToTelegram} from './recovery-bundle.js';
import {readFile, writeFile, rm} from 'node:fs/promises';
import { BulkFulfillment } from './bulk-fulfillment.js';
import { CancellationAlerts } from './cancellations.js';
import { TelegramPanels, editFailure } from './telegram-panels.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Navigation } from './navigation.js';
import { orderMightBelong, verifiedOrder, orderQueuePages } from './orders.js';
import { uploadSnapshot } from './backup-transport.js';
import { TenantExecutor, Supervisor } from './runtime.js';
import { shipmentStatuses, observeShipment, shipmentDetails } from './shipments.js';
import { Operations, failureCode, authorizeOperations, verifiedBackup, operationsHandler } from './operations.js';
import { randomUUID, randomInt, createHash } from 'node:crypto';
import { createOnboarding } from './onboarding.js';
import { VendorProgress } from './vendor-progress.js';
import { SellerTools } from './seller-tools.js';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from './store.js';
import { Jumia, apiDate } from './jumia.js';
import { Monitor } from './monitor.js';
import { Commands } from './commands.js';
import { WhatsApp } from './whatsapp.js';

function networkFailureCode(error) {
  if (Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599) return 'HTTP_' + error.status;
  const code = error?.cause?.code || error?.code || error?.name || 'UnknownError';
  return /^[A-Za-z0-9_]+$/.test(code) ? code : 'UnknownError';
}

function digits(name, required = false) { const v = process.env[name] || ''; if ((required && !v) || (v && !/^\d{8,16}$/.test(v))) throw new Error(`${name} must contain international digits without +`); return v; }
function number(name, fallback, min, max) { const n = Number(process.env[name] || fallback); if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Invalid ${name}`); return n; }
const c = {
  ownerPhone: digits('OWNER_PHONE', true), ownerLid: digits('OWNER_LID'), pairingPhone: digits('PAIRING_PHONE'),
  clientId: process.env.JUMIA_CLIENT_ID, clientSecret: process.env.JUMIA_CLIENT_SECRET,
  refreshToken: process.env.JUMIA_REFRESH_TOKEN, country: process.env.JUMIA_COUNTRY || 'NG',
  businessClient: process.env.JUMIA_BUSINESS_CLIENT || 'jumia-ng', shopId: process.env.JUMIA_SHOP_ID || '',
  orderTimeZone: process.env.JUMIA_ORDER_TIMEZONE,
  pollSeconds: number('POLL_SECONDS', 30, 15, 3600), lookbackDays: number('ORDER_LOOKBACK_DAYS', 7, 1, 89),
  autoFulfillmentWorkers: number('AUTO_FULFILLMENT_WORKERS', 4, 1, 8),
  allowPrice: process.env.ALLOW_PRICE_WRITES === 'true', allowActivation: process.env.ALLOW_ACTIVATION === 'true'
};
if (!c.clientId) throw new Error('JUMIA_CLIENT_ID is required');
if (!/^[A-Z]{2}$/.test(c.country) || !/^jumia-[a-z]{2}$/.test(c.businessClient)) throw new Error('Invalid country/business-client configuration');
const store = new Store(resolve(process.env.DATA_DIR || './data'), process.env.DATA_KEY || '');
if (!store.acquire()) throw new Error('Another bot instance holds this database lease. Use one process only.');
const operations = new Operations(store);
const api = new Jumia(c, store);
const onboarding = createOnboarding(store, c.shopId, async () => {
  const reserved = new Set(c.shopId ? [c.shopId.toLowerCase()] : []);
  for await (const page of api.pages('/shops', {}, 'shops')) {
    for (const shop of page) {
      if (typeof shop.id === 'string') reserved.add(shop.id.toLowerCase());
    }
  }
  if (!reserved.size) throw new Error('Existing owner shops could not be verified');
  return reserved;
}, (user, shopId) => sellerTools.canConnect(user, shopId), (...args) => vendorProgress.mark(...args));

const telegramToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
const telegramOwner = process.env.TELEGRAM_OWNER_ID?.trim();
const vendorProgress = new VendorProgress(store, telegramOwner);
const telegramEnabled = Boolean(telegramToken && /^[1-9]\d*$/.test(telegramOwner || ''));
if (Boolean(telegramToken || telegramOwner) && !telegramEnabled) {
  console.error('Telegram requires both TELEGRAM_BOT_TOKEN and a numeric TELEGRAM_OWNER_ID');
}
const telegramStop = new AbortController();
c.signal = telegramStop.signal;
let telegramRetryAt = 0;

async function telegram(method, body) {
  if (telegramRetryAt > Date.now()) await delay(telegramRetryAt - Date.now(), undefined, { signal: telegramStop.signal });
  const response = await fetch('https://api.telegram.org/bot' + telegramToken + '/' + method, {
    method: 'POST', headers: body instanceof FormData ? {} : { 'Content-Type': 'application/json' },
    body: body instanceof FormData ? body : JSON.stringify(body), redirect: 'error',
    signal: AbortSignal.any([telegramStop.signal, AbortSignal.timeout(35000)])
  });
  if (!response.ok) {
    const error = new Error('Telegram HTTP ' + response.status);
    error.status = response.status;
    if(method==='editMessageText'&&response.status===400) {
      const details=await response.json().catch(()=>null),reason=editFailure(details?.description);
      if(reason==='unchanged')return true;
      if(reason==='unavailable')error.editUnavailable=true;
    }
    if (response.status === 429) {
      const details = await response.json().catch(() => null);
      const retry = Number(details?.parameters?.retry_after);
      if (Number.isFinite(retry) && retry > 0) telegramRetryAt = Date.now() + Math.min(retry, 86400) * 1000;
    }
    throw error;
  }
  const data = await response.json();
  if (!data.ok) throw new Error('Telegram rejected ' + method);
  return data.result;
}

const telegramProfile = {
  "description": "For Jumia store administration only.\n\n• Telegram & WhatsApp order alerts\n• Automatic status and cancellation updates\n• Order filters, packing and shipping labels\n• Stock, prices and multiple shops\n\n20 free alerts for eligible new vendors. Then ₦20/order, ₦500/30 or ₦1,000/60. Manual payments only.\n\nYou can disconnect your shop in this bot or revoke API access through the Jumia Vendor Center website.\n\nIndependent tool, not an official Jumia service. Tap Start to connect or try the demo.",
  "short_description": "Jumia store administration only. Order alerts and seller tools. Revoke access in the bot or Jumia Vendor Center."
};
async function configureTelegramProfile() {
  const hash=createHash('sha256').update(JSON.stringify(telegramProfile)).digest('hex');
  if(store.get('telegramProfilePublished')?.hash===hash)return;
  if(telegramProfile.description.length>512||telegramProfile.short_description.length>120)throw Error('Telegram profile exceeds its text limits');
  for(const language_code of ['', 'en']) {
    await telegram('setMyDescription',{description:telegramProfile.description,language_code});
    await telegram('setMyShortDescription',{short_description:telegramProfile.short_description,language_code});
    const description=await telegram('getMyDescription',{language_code});
    const about=await telegram('getMyShortDescription',{language_code});
    if(description?.description!==telegramProfile.description||about?.short_description!==telegramProfile.short_description)throw Error('Telegram profile readback did not match');
  }
  store.set('telegramProfilePublished',{hash,verifiedAt:Date.now()});
  console.log('Telegram bot description and About verified');
}

let deliveringReplies = false;
const navigation = new Navigation();
const navigationContext = new AsyncLocalStorage();
const telegramPanels=new TelegramPanels({access:user=>createHash('sha256').update(JSON.stringify([
  user===telegramOwner,
  (store.get('sellerMembership:'+user)||[]).map(key=>{const shop=store.get(key);return shop?[shop.id,shop.owner,shop.staff?.[user],shop.credentialKey]:[key];}),
  (store.get('staff:'+c.shopId)||[]).find(staff=>staff.id===user)
])).digest('hex')});
const telegramReplyWorkers=new TenantExecutor({concurrency:4,capacity:100});
async function deliverTelegramReplies() {
  if (deliveringReplies) return;
  deliveringReplies = true;
  try {
    for(let pass=0;pass<20;pass++) {
      const due=store.pendingReplies();if(!due.length)break;
      await Promise.allSettled(due.map(row=>telegramReplyWorkers.submit(row.tenant,async()=>{
        if(row.body._menu&&row.body._menuAccess!==telegramPanels.access(row.tenant)){store.replyDone(row.id);return;}
        if (!store.orderReplyAuthorized(row.id, row.body.chat_id)) { store.cancelOrderReply(row.id); sellerTools.billing.releaseIfTerminal('telegram:'+row.id); return; }
        const billing=sellerTools.billing.begin('telegram:'+row.id);if(!billing.allowed)return;
        try {
          const {_menu:menuKey,_menuAccess:menuAccess,...payload}=row.body;
          let body={...payload},result;
          const prior=store.get('telegramMenu:'+row.tenant),replacements=prior?.at>Date.now()-86400000?{...prior.replacements}:{};
          if(menuKey&&Number.isInteger(prior?.screens?.[menuKey]))body.message_id=prior.screens[menuKey];
          let method=Number.isInteger(body.message_id)?'editMessageText':'sendMessage';
          const originalId=body.message_id;
          for(let n=0;n<20&&replacements[body.message_id];n++)body.message_id=replacements[body.message_id];
          try {result=await telegram(method,body);}
          catch(error) {
            if(method!=='editMessageText'||!error.editUnavailable)throw error;
            const missingId=body.message_id;
            delete body.message_id;method='sendMessage';
            store.db.prepare('UPDATE telegram_replies SET body=? WHERE id=?').run(store.seal(JSON.stringify({...body,...(menuKey?{_menu:menuKey,_menuAccess:menuAccess}:{})})),row.id);
            result=await telegram(method,body);
            if(Number.isInteger(result?.message_id)){replacements[originalId]=result.message_id;replacements[missingId]=result.message_id;}
          }
          const messageId=method==='editMessageText'?body.message_id:result?.message_id;
          store.transaction(()=>{
            if(body.reply_markup&&Number.isInteger(messageId)&&(menuKey||Number.isInteger(originalId))) {
              const current=store.get('telegramMenu:'+row.tenant)||{},pending={...current.pending};
              if(pending[menuKey]===row.id)delete pending[menuKey];
              store.set('telegramMenu:'+row.tenant,{...current,messageId,replyId:row.id,at:Date.now(),pending,
                screens:Object.fromEntries(Object.entries({...current.screens,...(menuKey?{[menuKey]:messageId}:{})}).slice(-20)),
                replacements:Object.fromEntries(Object.entries({...current.replacements,...replacements}).slice(-20))});
            }
            store.replyDone(row.id);sellerTools.billing.finish(billing);
          });
          operations.success('telegramDelivery');if(/^(New|Recovered) Jumia order/.test(row.body.text))console.log('Telegram order alert accepted');
          if(/^(❌ Jumia order cancellation|Jumia order update)/.test(row.body.text))console.log('Telegram order-status update accepted');
        }
        catch(error){store.replyFailed(row.id,error.status);sellerTools.billing.releaseIfTerminal('telegram:'+row.id);operations.fail('telegramDelivery',error);}
      })));
    }
  } finally {deliveringReplies=false;}
}
async function telegramReply(chat, text, buttons) {
  const root = buttons === startMenu || text.startsWith('🏪 Seller Dashboard') || text.startsWith('🏪 Welcome to your seller dashboard');
  let keyboard = buttons || [];
  if (!root && !keyboard.flat().some(button => ['home:menu','tools:home'].includes(button.callback_data))) keyboard = [...keyboard, homeButton];
  keyboard = navigation.keyboard(chat, keyboard, navigationContext.getStore());
  const context=navigationContext.getStore(),panel=telegramPanels.prepare(String(chat),text,keyboard);
  const target=context?.user===String(chat)?context.messageId:undefined;
  const menuKey=context?.user===String(chat)?(context.menuKey||=(Number.isInteger(target)?'message:'+target:randomUUID())):undefined;
  const id=store.transaction(()=>{
    const current=store.get('telegramMenu:'+String(chat))||{},previous=current.pending?.[menuKey];
    // Only supersede an older menu for this screen. Alerts and notices retain
    // their durable delivery and billing records, even during a menu retry.
    if(menuKey&&previous)store.db.prepare("DELETE FROM telegram_replies WHERE id=? AND tenant=? AND NOT EXISTS(SELECT 1 FROM alert_deliveries WHERE id=?)")
      .run(previous,String(chat),'telegram:'+previous);
    const id=store.replyQueued({chat_id:chat,text:panel.text,reply_markup:{inline_keyboard:panel.keyboard},...(Number.isInteger(target)?{message_id:target}:{}),...(menuKey?{_menu:menuKey,_menuAccess:telegramPanels.access(String(chat))}:{})});
    if(menuKey)store.set('telegramMenu:'+String(chat),{...current,pending:Object.fromEntries(Object.entries({...current.pending,[menuKey]:id}).slice(-20))});
    return id;
  });
  await deliverTelegramReplies();
  const latest=store.get('telegramMenu:'+String(chat));
  if(context?.user===String(chat)&&latest?.replyId===id)context.messageId=latest.messageId;
}


let stockFlow;
const stockOwner = 'telegram-stock:' + telegramOwner;
const startMenu = [
  [{ text: '📦 Pending orders', callback_data: 'orders:pending' },
   { text: '🚚 Ready to ship', callback_data: 'orders:ready' }],
  [{ text: '✏️ Update stock', callback_data: 'stock:start' },
   { text: '🔎 Latest update', callback_data: 'feed:latest' }],
  [{ text: '↪️ Resume fulfillment', callback_data: 'orders:resume' },
   { text: '🩺 Connection status', callback_data: 'home:health' }],
  [{ text: '📋 Activity', callback_data: 'home:activity' },
   { text: '🛍 Manage products', callback_data: 'tools:catalog' }]
];
const homeButton = [{ text: '🏠 Dashboard', callback_data: 'home:menu' }];
const needsAttention = [{ text: 'Needs attention', callback_data: 'home:attention' }];
startMenu.unshift(needsAttention);
startMenu.push([{ text: '⚙️ Settings and seller tools', callback_data: 'tools:home' }]);
const homeText = '🏪 Jumia Seller Dashboard\n\nChoose what you want to do below. Order alerts arrive on Telegram and your linked WhatsApp number.\n\nType /help for the full command list.';

function stockButtons(choices) {
  const buttons = choices.map(([text, action]) => [{
    text: Array.from(text).slice(0, 70).join(''),
    callback_data: 'stock:' + stockFlow.id + ':' + action
  }]);
  buttons.push([{text:'⬅️ Back',callback_data:'stock:'+stockFlow.id+':back'}]);
  return buttons;
}

async function readGlobalStock(variant, stockApi = api) {
  for await (const page of stockApi.pages('/catalog/stock', { productSids: [variant.id], size: 10 }, 'products')) {
    const stock = page.find(item => item.sellerSku === variant.sku && item.id === variant.id);
    if (Number.isInteger(stock?.globalStock) && stock.globalStock >= 0) return stock.globalStock;
  }
}

async function watchStock(chat, sku, threshold) {
  const watches = store.get('stockWatches') || [];
  const rest = watches.filter(entry => entry.sku !== sku);
  if (threshold === 'off') {
    store.set('stockWatches', rest);
    return telegramReply(chat, 'Stock alerts disabled for ' + sku);
  }
  if (!/^\d{1,6}$/.test(threshold) || rest.length >= 20) {
    return telegramReply(chat, 'Use a threshold from 0 to 999999. Up to 20 SKUs can be watched.');
  }
  const { variation } = await api.variation(sku);
  store.set('stockWatches', [...rest, { sku: variation.sellerSku, id: variation.id, threshold: Number(threshold) }]);
  return telegramReply(chat, 'Watching ' + sku + ' at ' + threshold + ' units or below.');
}

let nextStockScan = 0;
async function scanStockWatches() {
  if (Date.now() < nextStockScan) return;
  nextStockScan = Date.now() + 300000;
  const watches = store.get('stockWatches') || [];
  for (const watch of watches) {
    try {
      const actual = await readGlobalStock(watch);
      if (actual === undefined) continue;
      const low = actual <= watch.threshold;
      if (low === Boolean(watch.alerted)) continue;
      if (low) await telegramReply(telegramOwner, 'Low stock · ' + watch.sku + '\nGlobal stock: ' + actual + ' units.', startMenu);
      const current = store.get('stockWatches') || [];
      store.set('stockWatches', current.map(entry => entry.sku === watch.sku &&
        entry.id === watch.id && entry.threshold === watch.threshold ? { ...entry, alerted: low } : entry));
    } catch { console.error('Stock watch check deferred'); }
  }
}

function stockLabel(value) {
  return value === undefined ? 'Global stock: unavailable' : 'Global stock: ' + value + ' units';
}

async function handleStock(message, action) {
  const chat = message.chat.id;
  const reply = (text, buttons) => telegramReply(chat, text, buttons || (stockFlow ? stockButtons([['Cancel','cancel']]) : undefined));
  if (action === 'stock:start' || message.text?.trim() === '/update_stock') {
    stockFlow = { id: randomUUID(), expires: Date.now() + 300000, step: 'search' };
    return reply('Enter the product name or seller SKU.', stockButtons([['Cancel', 'cancel']]));
  }
  if (!stockFlow || Date.now() >= stockFlow.expires) {
    stockFlow = undefined;
    return reply('This stock session expired. Tap Update stock to start again.', startMenu);
  }
  if (action) {
    const [namespace, id, choice] = action.split(':');
    if (namespace !== 'stock' || id !== stockFlow.id) return reply('This button is from an earlier stock session.');
    if (choice === 'back') {
      if (stockFlow.code) store.db.prepare('DELETE FROM actions WHERE code=? AND owner=?').run(stockFlow.code,stockOwner);
      delete stockFlow.code;
      stockFlow.id = randomUUID(); stockFlow.expires = Date.now()+300000;
      if (stockFlow.step === 'confirm') {
        stockFlow.step = 'quantity';
        return reply(stockFlow.variant.label+'\n'+stockFlow.currentLabel+'\nEnter the new total stock (0–1,000,000).');
      }
      if (stockFlow.step === 'quantity') {
        stockFlow.step = 'variant';
        return reply('Choose a variant:',stockButtons([...stockFlow.matches.map((item,i)=>[(i+1)+'. '+item.button,String(i)]),['Cancel','cancel']]));
      }
      if (stockFlow.step === 'variant') {
        stockFlow.step = 'search';return reply('Enter the product name or seller SKU.');
      }
      stockFlow = undefined;return sellerTools.menu(telegramOwner,chat);
    }
    if (choice === 'cancel') {
      stockFlow = undefined;
      return reply('Stock update cancelled.', startMenu);
    }
    if (choice === 'confirm' && stockFlow.step === 'confirm') {
      const { code, variant, currentStock, target } = stockFlow;
      const fresh = await readGlobalStock(variant).catch(() => undefined);
      if (fresh === undefined) return reply('Could not verify global stock. Tap Confirm to retry the lookup, or Cancel.',
        stockButtons([['Confirm', 'confirm'], ['Cancel', 'cancel']]));
      if (fresh === target) {
        stockFlow = undefined;
        return reply('Jumia already shows ' + target + ' units. No update needed.', startMenu);
      }
      if (fresh !== currentStock) {
        Object.assign(stockFlow, { id: randomUUID(), currentStock: fresh, currentLabel: stockLabel(fresh) });
        return reply('Stock changed or was unavailable when you opened this variant.\n' + variant.label +
          '\n' + stockLabel(fresh) + '\nRequested total: ' + target + ' units. Confirm again to proceed.',
          stockButtons([['Confirm', 'confirm'], ['Cancel', 'cancel']]));
      }
      stockFlow = undefined;
      const result = await commands.handle(stockOwner, '!j confirm ' + code);
      const id = rememberTelegramFeed(result, { variant: { id: variant.id, sku: variant.sku }, target });
      return id ? reply('Stock update sent to Jumia. Tap Check status to see when it’s applied.', feedButtons(id))
        : reply(result.replaceAll('!j ', '/'), startMenu);
    }
    if (stockFlow.step !== 'variant' || !/^\d+$/.test(choice)) return reply('That step is no longer active. Use the latest prompt.');
    const variant = stockFlow.matches[Number(choice)];
    if (!variant) return;
    const currentStock = await readGlobalStock(variant).catch(() => undefined);
    const currentLabel = stockLabel(currentStock);
    Object.assign(stockFlow, { variant, currentStock, currentLabel, step: 'quantity' });
    if (variant.photo) {
      try { await telegram('sendPhoto', { chat_id: chat, photo: variant.photo, caption: variant.label.slice(0, 650) + '\n' + currentLabel }); }
      catch { /* The quantity prompt still works if Telegram cannot load the image. */ }
    }
    return reply(variant.label + '\n' + currentLabel + '\nEnter the new total stock (0–1,000,000). Enter 0 to set it out of stock.', stockButtons([['Cancel', 'cancel']]));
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
          matches.set(sku, { sku, id: variant.id, label, photo: catalogPhoto(product, variant), button: [variant.variation, sku].filter(Boolean).join(' · ') });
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
  if (stockFlow.step === 'variant') return reply('Tap a variant in the list above.');
  if (stockFlow.step === 'confirm') return reply('Tap Confirm or Cancel in the latest stock prompt.');
  if (stockFlow.step === 'quantity') {
    if (!/^(0|[1-9]\d{0,6})$/.test(input) || Number(input) > 1000000) return reply('Enter a whole number from 0 to 1,000,000.');
    const { variant } = stockFlow;
    const staged = await commands.handle(stockOwner, '!j stock ' + variant.sku + ' ' + input);
    const code = staged.match(/Send !j confirm (\S+) within 2 minutes/)?.[1];
    if (!code) throw new Error('Could not prepare the stock confirmation');
    Object.assign(stockFlow, { code, target: Number(input), step: 'confirm', expires: Date.now() + 120000 });
    return reply('Confirm stock update\n\n' + variant.label + '\n' + stockFlow.currentLabel + '\nNew total: ' + input + ' units',
      stockButtons([['Confirm', 'confirm'], ['Cancel', 'cancel']]));
  }
}


const orderIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function pendingOrders(chat, status = 'PENDING', offset = 0, orderNumber) {
  const orders = new Map();
  const end = Date.now();
  for await (const page of api.orders({
    status, sort: 'DESC', size: 50,
    createdAfter: apiDate(end - 7 * 86400000), createdBefore: apiDate(end)
  })) {
    for (const order of page) {
      if (!orderIdPattern.test(order.id)) continue;
      if (orderNumber && String(order.number) !== orderNumber && order.id.toLowerCase() !== orderNumber.toLowerCase()) continue;
      orders.set(order.id, order);
    }
    if (orders.size > offset + 10 || (orderNumber && orders.size)) break;
  }
  const rows = [...orders.values()].slice(offset, offset + 10);
  const buttons = rows.map(order => orderButton('Order ' + (order.number || order.id), 'order:' + order.id));
  if (!orderNumber) {
    const navigation = [];
    if (offset > 0) navigation.push(...orderButton('Previous', 'orders:page:' + status + ':' + (offset - 10)));
    if (orders.size > offset + 10) navigation.push(...orderButton('Next', 'orders:page:' + status + ':' + (offset + 10)));
    if (navigation.length) buttons.push(navigation);
    buttons.push(orderButton('Search by order number', 'orders:search'));
  }
  const title = orderNumber ? 'Order search' : status === 'PENDING' ? 'Pending orders' : 'Ready to Ship orders';
  return telegramReply(chat, title + ' · last 7 days\n' +
    (rows.length ? 'Tap an order to open it.' : 'No matching orders.'), buttons);
}

async function showPendingOrder(chat, id) {
  if (!orderIdPattern.test(id)) return;
  const { items, orderNumber } = await api.items(id);
  if (!Array.isArray(items)) throw new Error('Jumia did not return an item list');
  await sendOrderImages(chat, items);
  const lines = items.map(item => [
    item.product?.name || 'Unnamed item',
    item.product?.variation,
    item.product?.sellerSku,
    item.status,
    item.quantity == null ? null : 'Qty ' + item.quantity,
    itemMoney(item)
  ].filter(Boolean).join(' · '));
  fulfillmentSessions.delete(String(chat));
  const buttons = [orderButton('Back to Pending Orders', 'orders:pending')];
  if (pendingUnpacked(items).length) buttons.unshift(orderButton('Choose drop-off centre', 'pack:' + id));
  if (items.some(item => item.status === 'PENDING' && item.trackingNumber)) buttons.unshift(orderButton('Mark Ready to Ship', 'ready:' + id));
  if (items.some(item => item.status === 'READY_TO_SHIP' && item.trackingNumber)) buttons.unshift(orderButton('Get shipping label', 'label:' + id));
  return telegramReply(chat, 'Order ' + (orderNumber || id) + '\n\n' + (lines.join('\n') || 'No items returned.'),
    buttons);
}


const fulfillmentSessions = new Map();

function orderButton(text, data) {
  return [{ text: Array.from(text).slice(0, 70).join(''), callback_data: data }];
}

async function fulfillmentItems(id, orderApi = api, shopId) {
  const { items } = await orderApi.items(id);
  if (shopId && items?.some(item => item.shopId && item.shopId !== shopId)) throw new Error('Unexpected shop on order item');
  if (!Array.isArray(items)) throw new Error('Jumia did not return an item list');
  return items.filter(item => orderIdPattern.test(item.id));
}

function availableProviders(rows, ids) {
  if (!Array.isArray(rows)) throw new Error('Jumia did not return shipment options');
  const choices = ids.map(id => rows.find(row => row.id === id)?.shipmentProviders || []);
  return choices[0].filter(provider => orderIdPattern.test(provider.id) &&
    choices.every(list => list.some(option => option.id === provider.id)))
    .map(provider => ({
      id: provider.id, name: provider.name || provider.id,
      trackingRequired: choices.some(list => list.some(option =>
        option.id === provider.id && (option.requireTrackingCode || option.requiredTrackingCode)))
    }));
}

function pendingUnpacked(items) {
  return items.filter(item => item.status === 'PENDING' && !item.trackingNumber &&
    String(item.shipmentType).toLowerCase() === 'dropshipping');
}

async function sendShippingLabel(chat, label, shopId) {
  if (typeof label.label !== 'string' || label.label.length > 25000000) throw new Error('Invalid shipping label size');
  const pdf = Buffer.from(label.label, 'base64');
  if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new Error('Jumia did not return a PDF label');
  const name = String(label.trackingNumber || 'jumia').replace(/[^a-z0-9_-]/gi, '').slice(0, 80);
  const body = new FormData();
  body.set('chat_id', String(chat));
  body.set('document', new Blob([pdf], { type: 'application/pdf' }), name + '-shipping-label.pdf');
  await telegram('sendDocument', body);
  sellerTools.record(String(chat), undefined, 'Shipping label downloaded', label.trackingNumber);
  await sellerTools.offerLabel(chat, label, shopId);
}

function rememberFulfillment(id) {
  const previous = store.get('telegramFulfillmentOrders') || [];
  store.set('telegramFulfillmentOrders', [id, ...previous.filter(order => order !== id)].slice(0, 50));
}

async function resumeFulfillment(chat) {
  const saved = store.get('telegramFulfillmentOrders') || [];
  const legacy = store.get('telegramFulfillmentOrder');
  const ids = [...new Set([...saved, legacy])].filter(id => orderIdPattern.test(id || ''));
  if (!ids.length) return pendingOrders(chat);
  return telegramReply(chat, 'Recent fulfillment orders. Tap one to refresh its status from Jumia.',
    ids.map(id => orderButton('Order ' + id, 'order:' + id)));
}

function showPackageSelection(chat, state, button = orderButton) {
  const buttons = state.eligible.map((item, index) => button(
    (state.selected.has(item.id) ? '✓ ' : '○ ') + [item.product?.name || 'Item', item.product?.variation, item.product?.sellerSku].filter(Boolean).join(' · '),
    'toggleItem:' + state.id + ':' + index));
  if (state.selected.size) buttons.push(button('Choose drop-off centre', 'chooseProvider:' + state.id));
  buttons.push(button('Cancel', 'order:' + state.order));
  return telegramReply(chat, state.selected.size + ' of ' + state.eligible.length +
    ' items selected for this package. Tap an item to include or remove it.', buttons);
}

async function handleFulfillment(chat, action, tracking, scope) {
  const orderApi = scope?.api || api;
  const button = scope?.button || orderButton;
  const refresh = scope?.refresh || (id => showPendingOrder(chat, id));
  const [step, key, index] = action.split(':');
  if (step === 'pack' || step === 'ready' || step === 'label') {
    if (!orderIdPattern.test(key)) return;
    const items = await fulfillmentItems(key, orderApi, scope?.shopId);
    const state = { id: randomUUID(), chat: String(chat), shopId: scope?.shopId, order: key, labelShopId: scope?.shopId || items[0]?.shopId, expires: Date.now() + 300000 };
    if (step === 'pack') {
      const eligible = pendingUnpacked(items);
      if (!eligible.length) return refresh(key);
      const selection = { ...state, step: 'selectItems', eligible, selected: new Set(eligible.map(item => item.id)) };
      fulfillmentSessions.set(String(chat), selection);
      return showPackageSelection(chat, selection, button);

    }
    const status = step === 'ready' ? 'PENDING' : 'READY_TO_SHIP';
    const groups = new Map();
    for (const item of items) {
      if (item.status !== status || !item.trackingNumber) continue;
      const group = groups.get(item.trackingNumber) || [];
      group.push(item.id);
      groups.set(item.trackingNumber, group);
    }
    if (!groups.size) return refresh(key);
    const selection = { ...state, step, groups: [...groups] };
    fulfillmentSessions.set(String(chat), selection);
    return telegramReply(chat, step === 'ready' ? 'Choose the package to mark Ready to Ship.' : 'Choose the package label to download.',
      selection.groups.map(([number], i) => button(number, 'package:' + state.id + ':' + i)));
  }
  const state = fulfillmentSessions.get(String(chat));
  if (!state || state.chat !== String(chat) || state.shopId !== scope?.shopId || state.id !== key || Date.now() >= state.expires) {
    return telegramReply(chat, 'This fulfillment selection expired. Reopen the order.',
      scope?.orderId ? [button('Refresh order', 'order:' + scope.orderId)] : [button('Pending orders', 'orders:pending')]);
  }
  const back = [button('Refresh order', 'order:' + state.order)];
  if (step === 'toggleItem' && state.step === 'selectItems') {
    const item = state.eligible[Number(index)];
    if (!item) return;
    if (state.selected.has(item.id)) state.selected.delete(item.id);
    else state.selected.add(item.id);
    return showPackageSelection(chat, state, button);
  }
  if (step === 'chooseProvider' && state.step === 'selectItems' && state.selected.size) {
    const ids = [...state.selected];
    const { orderItems } = await orderApi.request('/orders/shipment-providers', { query: { orderItemId: ids } });
    const providers = availableProviders(orderItems, ids);
    const shopId = scope?.shopId || state.eligible[0]?.shopId;
    const preferred = shopId && store.get('dropoff:' + shopId);
    providers.sort((a, b) => Number(b.id === preferred?.id) - Number(a.id === preferred?.id));
    if (!providers.length) {
      await telegramReply(chat, 'No shared drop-off centre for this selection. Choose a smaller package.');
      return showPackageSelection(chat, state, button);
    }
    Object.assign(state, { step: 'pack', ids, providers, items: state.eligible.filter(item => state.selected.has(item.id)) });
    return telegramReply(chat, 'Choose a drop-off centre for ' + ids.length + ' selected items.',
      [...providers.map((provider, i) => button(provider.name, 'provider:' + state.id + ':' + i)), ...back]);
  }
  if (step === 'provider' && state.step === 'pack') {
    const provider = state.providers[Number(index)];
    if (!provider) return;
    state.provider = provider;
    const shopId = scope?.shopId || state.items[0]?.shopId;
    if (shopId) store.set('dropoff:' + shopId, { id: provider.id, name: provider.name });
    state.step = provider.trackingRequired ? 'tracking' : 'confirmPack';
    const summary = state.items.map(item => [item.product?.name || item.id, item.product?.variation, item.product?.sellerSku].filter(Boolean).join(' · ')).join('\n');
    if (provider.trackingRequired) return telegramReply(chat, 'Centre: ' + provider.name + '\n' + summary + '\nThis centre requires a tracking code. Send ' + (scope ? scope.tracking(state.id) : '/tracking CODE') + '.', back);
    return telegramReply(chat, 'Centre: ' + provider.name + '\n' + summary + '\nConfirm once the items are physically packed.',
      [button('Confirm packing', 'submitPack:' + state.id), ...back]);
  }
  if (step === 'tracking' && state.step === 'tracking') {
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(tracking)) throw new Error('Use /tracking followed by the carrier tracking code');
    state.tracking = tracking;
    state.step = 'confirmPack';
    return telegramReply(chat, 'Confirm packing for ' + state.provider.name + ' with tracking code ' + tracking + '?',
      [button('Confirm packing', 'submitPack:' + state.id), ...back]);
  }
  if (step === 'package' && ['ready', 'label'].includes(state.step)) {
    const group = state.groups[Number(index)];
    if (!group) return;
    const [number, ids] = group;
    if (state.step === 'label') {
      const result = await orderApi.request('/orders/print-labels', { method: 'POST', body: { orderItemIds: ids } });
      const label = result.success?.labels?.find(entry => entry.trackingNumber === number);
      if (!label) throw new Error('Jumia did not generate this package label');
      return sendShippingLabel(chat, label, scope?.shopId || state.labelShopId);
    }
    Object.assign(state, { number, ids, step: 'confirmReady' });
    return telegramReply(chat, 'Mark package ' + number + ' Ready to Ship?',
      [button('Confirm Ready to Ship', 'submitReady:' + state.id), ...back]);
  }
  if (step === 'submitPack' && state.step === 'confirmPack') {
    fulfillmentSessions.delete(String(chat));
    let fresh;
    try {
      fresh = pendingUnpacked(await fulfillmentItems(state.order, orderApi, scope?.shopId));
    } catch {
      return telegramReply(chat, 'Could not check the order with Jumia before packing. No packing request was sent. Tap Refresh order to reopen it.', back);
    }
    if (!state.ids.every(id => fresh.some(item => item.id === id))) throw new Error('Order items changed. Refresh the order.');
    if (!scope) rememberFulfillment(state.order);
    let result;
    try {
      const shipmentProviderId = state.provider.id;
      const path = state.provider.trackingRequired ? '/v2/orders/pack' : '/orders/pack';
      const body = state.provider.trackingRequired
        ? { packages: [{ orderItems: state.ids, shipmentProviderId, trackingCode: state.tracking }] }
        : { orderItems: state.ids.map(id => ({ id, shipmentProviderId })) };
      result = await orderApi.request(path, { method: 'POST', body });
    } catch (error) {
      await telegramReply(chat, 'Jumia did not confirm packing. ' + error.message +
        '\nReopening the order to check the current status.', back);
      if (['TimeoutError', 'TypeError'].includes(error.name)) {
        for (const pause of [2000, 5000]) {
          await delay(pause);
          const items = await fulfillmentItems(state.order, orderApi, scope?.shopId).catch(() => []);
          const packed = state.ids.every(id => items.some(item => item.id === id && item.trackingNumber));
          if (packed) break;
        }
      }
      try { return await refresh(state.order); }
      catch { return telegramReply(chat, 'Jumia is still unavailable. Tap Refresh order to check its status before trying to pack again.', back); }
    }
    const packages = result.success?.packages || [];
    const packedIds = new Set(packages.flatMap(entry => entry.orderItems || []));
    if (state.ids.every(id => packedIds.has(id))) sellerTools.record(String(chat), scope?.shopId || fresh[0]?.shopId, 'Order packed', state.order);
    const trackingNumbers = [...new Set(packages.map(entry => entry.trackingNumber).filter(Boolean))];
    return telegramReply(chat, state.ids.every(id => packedIds.has(id)) &&
      !result.error?.packages?.length && !result.error?.orderItems?.length
      ? 'Packed. Tracking: ' + (trackingNumbers.join(', ') || 'pending') + '. Refresh to mark Ready to Ship.'
      : 'Jumia did not confirm every item as packed. Refresh the order to see what changed.', back);
  }
  if (step === 'submitReady' && state.step === 'confirmReady') {
    fulfillmentSessions.delete(String(chat));
    const fresh = await fulfillmentItems(state.order, orderApi, scope?.shopId);
    if (!state.ids.every(id => fresh.some(item => item.id === id && item.status === 'PENDING' && item.trackingNumber === state.number))) {
      throw new Error('Package status changed. Refresh the order.');
    }
    if (!scope) rememberFulfillment(state.order);
    const result = await orderApi.request('/orders/ready-to-ship', { method: 'POST', body: { orderItemIds: state.ids } });
    const confirmed = result.success?.packages?.flatMap(entry => entry.orderItemIds || entry.orderItems || []) || [];
    if (state.ids.every(id => confirmed.includes(id))) sellerTools.record(String(chat), scope?.shopId || fresh[0]?.shopId, 'Ready to Ship', state.order);
    return telegramReply(chat, state.ids.every(id => confirmed.includes(id)) && !result.error?.orderItems?.length
      ? 'Ready to Ship. Refresh the order to get the label.'
      : 'Jumia did not confirm every item as Ready to Ship. Refresh the order to see what changed.', back);
  }
}


function recordFeedActivity(id, status, sku) {
  const history = store.get('telegramFeedActivity') || [];
  const previous = history.find(entry => entry.id === id);
  store.set('telegramFeedActivity', [{
    id, status, sku: sku || previous?.sku, updatedAt: Date.now()
  }, ...history.filter(entry => entry.id !== id)].slice(0, 50));
}

async function showNeedsAttention(chat) {
  const low = (store.get('stockWatches') || []).filter(entry => entry.alerted);
  const failed = (store.get('telegramFeedActivity') || []).filter(entry => entry.status === 'Failed');
  const pending = store.get('pendingFeeds') || [];
  const lines = ['Needs attention', '', 'Updates awaiting Jumia: ' + pending.length,
    'Failed updates in recent history: ' + failed.length, 'Watched variants last seen low: ' + low.length];
  for (const entry of low.slice(0, 5)) lines.push('• ' + entry.sku);
  return telegramReply(chat, lines.join('\n'), [
    orderButton('Pending orders', 'orders:pending'),
    orderButton('Resume fulfillment', 'orders:resume'),
    orderButton('Update activity', 'home:activity'),
    orderButton('Update stock', 'stock:start')
  ]);
}

async function showActivity(chat) {
  const history = (store.get('telegramFeedActivity') || []).slice(0, 8);
  return telegramReply(chat, history.length ? 'Recent Jumia updates. Tap one for details.' : 'No recorded updates yet.',
    history.map(entry => orderButton(entry.status + ' · ' + (entry.sku || entry.id), 'feed:' + entry.id)));
}

function rememberTelegramFeed(reply, stockUpdate) {
  const id = reply?.match(/Feed: ([a-f0-9-]{36})/i)?.[1];
  if (id && orderIdPattern.test(id)) {
    store.set('telegramLatestFeed', id);
    recordFeedActivity(id, 'Submitted', stockUpdate?.variant.sku);
    if (stockUpdate) store.set('stockFeed:' + id, stockUpdate);
    return id;
  }
}

function feedButtons(id) {
  return [orderButton('Check status', 'feed:' + id), ...startMenu];
}

async function stockReadback(id) {
  const update = store.get('stockFeed:' + id);
  if (!update) return '';
  const actual = await readGlobalStock(update.variant).catch(() => undefined);
  if (actual === undefined) return '\nJumia completed the feed. Global stock could not be read back yet.';
  return '\n' + stockLabel(actual) + ' · requested ' + update.target +
    (actual === update.target ? ' · verified' : ' · differs from requested quantity');
}

async function showFeedStatus(chat, id) {
  if (!id) return telegramReply(chat, 'No recent submission found. Use the Check status button on your next update.', startMenu);
  if (!orderIdPattern.test(id)) throw new Error('Invalid feed ID');
  const feed = await api.feedStatus(id);
  const status = String(feed.status || '').toUpperCase();
  const failed = Number(feed.failed || 0) > 0 ||
    feed.feedItems?.some(item => /FAIL|ERROR/i.test(item.status || '') || item.errorMessage || item.errors?.length);
  const text = status === 'FAILED' || (status === 'COMPLETED' && failed)
    ? 'Jumia reported a failed update.'
    : status === 'COMPLETED' ? 'Jumia completed the update.'
      : status ? 'Jumia status: ' + status + '. Check again shortly.'
        : 'Jumia did not return a status. Check again shortly.';
  const details = feed.errorMessage || feed.feedItems?.find(item => item.errorMessage)?.errorMessage;
  const readback = status === 'COMPLETED' && !failed ? await stockReadback(id) : '';
  return telegramReply(chat, text + readback + (details ? '\n' + String(details).slice(0, 300) : ''),
    ['COMPLETED', 'FAILED'].includes(status) ? startMenu : feedButtons(id));
}


const sellerOrderLinks = new Map();
const sellerOrderPages = new Map();
const sellerStockDrafts = new Map();

const alertCodeHash = (shopId, code) => createHash('sha256').update(shopId + ':' + code).digest('hex');
const sellerTokenQueues = new Map();
const sellerRequestQueues = new Map();

function sellerShopApi(shop, actor=shop.owner) {
  const beforeRequest=(path,method)=>{
    const current=store.get('sellerShop:'+shop.id),role=current?.owner===actor?'owner':current?.staff?.[actor];
    if(!current||current.owner!==shop.owner||!['owner','viewer','packing'].includes(role))throw Error('Shop access was revoked.');
    if(method!=='GET'&&role!=='owner'&&!(role==='packing'&&/^\/(?:v2\/)?orders\/(?:pack|ready-to-ship|print-labels)$/.test(path)))throw Error('This role cannot submit that operation.');
  };
  if (shop.legacy) {
    const client = new Jumia({ ...c, shopId: shop.id, beforeRequest }, store);
    client.token = force => api.token(force);
    client.limited = fn => api.limited(fn);
    return client;
  }
  const connection = store.get(shop.credentialKey);
  if (!connection?.oauth) throw new Error('Shop connection missing');
  const scopedStore = {
    audit: event => store.audit({ ...event, account: shop.owner, shopId: shop.id }),
    beginWrite: event=>store.beginWrite({...event,account:shop.owner,shopId:shop.id}),
    endWrite: (...args)=>store.endWrite(...args),
    get: key => key === 'oauth' ? store.get(shop.credentialKey)?.oauth : undefined,
    set: (key, value) => {
      if (key !== 'oauth') throw new Error('Unexpected credential field');
      const current = store.get(shop.credentialKey);
      if (!current) throw new Error('Shop connection was removed');
      store.set(shop.credentialKey, { ...current, oauth: value });
    }
  };
  const client = new Jumia({ clientId: connection.clientId, country: c.country, orderTimeZone: c.orderTimeZone, shopId: shop.id, signal: c.signal, beforeRequest }, scopedStore);
  let limiter = sellerRequestQueues.get(shop.credentialKey);
  if (!limiter) {
    limiter = { queue: Promise.resolve(), lastRequest: 0 };
    sellerRequestQueues.set(shop.credentialKey, limiter);
  }
  client.limited = fn => Jumia.prototype.limited.call(limiter, fn);
  const token = client.token.bind(client);
  client.token = force => {
    const previous = sellerTokenQueues.get(shop.credentialKey) || Promise.resolve();
    const current = previous.catch(() => {}).then(() => token(force));
    sellerTokenQueues.set(shop.credentialKey, current);
    return current.finally(() => {
      if (sellerTokenQueues.get(shop.credentialKey) === current) sellerTokenQueues.delete(shop.credentialKey);
    });
  };
  return client;
}

async function configureSellerAlerts(chat, shop, operation, input) {
  const key = 'sellerAlert:' + shop.id;
  const prior = store.get(key) || {};
  const respond = async (status, text) => { await telegramReply(chat, text); return { status }; };
  if (operation === 'alerts') {
    const state = prior.jid ? 'Verified number ending ' + prior.jid.split('@')[0].slice(-4) : 'No verified number';
    return telegramReply(chat, shop.name + '\n' + state +
      '\n\nSet your number: ' + (shop.id.startsWith('account:') ? '/whatsapp PHONE' : '/shop_alert ' + shop.id + ' PHONE') + '\nUse international digits, then enter the code sent to WhatsApp.');
  }
  if (operation === 'alertVerify') {
    if (!prior.challenge || prior.challenge.expires <= Date.now() || prior.challenge.attempts >= 5) {
      return respond('expired', 'Verification expired. Request a new code.');
    }
    if (!/^\d{6}$/.test(input || '')) return respond('incorrect', 'Send the six-digit WhatsApp code, using digits only.');
    if (alertCodeHash(shop.id, input) !== prior.challenge.hash) {
      prior.challenge.attempts++;
      store.set(key, prior);
      return respond(prior.challenge.attempts >= 5 ? 'expired' : 'incorrect', prior.challenge.attempts >= 5 ? 'Too many incorrect codes. Request a new code.' : 'Incorrect verification code. Try again with the six-digit WhatsApp code.');
    }
    store.transaction(() => {
      store.set(key, { jid: prior.challenge.jid, cursor: Date.now() });
      const active = store.get('sellerAlertShops') || [];
      store.set('sellerAlertShops', [...new Set([...active, shop.id])]);
    });
    return respond('verified', shop.name + ' · WhatsApp destination verified. Alerts apply to new orders.');
  }
  if (input === 'off') {
    store.transaction(() => {
      store.remove(key);
      store.set('sellerAlertShops', (store.get('sellerAlertShops') || []).filter(id => id !== shop.id));
    });
    return telegramReply(chat, shop.name + ' · WhatsApp alerts disabled.');
  }
  if (!/^[1-9]\d{7,14}$/.test(input || '')) return respond('invalid', 'Use international digits without + or spaces.');
  const jid = input + '@s.whatsapp.net';
  if (prior.jid === jid) return respond('verified', 'This WhatsApp number is already linked for your shop alerts.');
  const now = Date.now();
  const valid = prior.challenge?.jid === jid && prior.challenge.expires > now && prior.challenge.attempts < 5;
  if (valid && operation !== 'alertResend') return respond('existing', 'A verification code was already sent to WhatsApp ending ' + input.slice(-4) + '. Enter that six-digit code below, or tap Resend code.');
  if (!wa.online) return respond('offline', 'WhatsApp is offline. Your number has not been changed. Try again later.');
  const limits = store.get('sellerAlertCodeLimits') || {};
  const recent = Object.fromEntries(Object.entries(limits).filter(([, time]) => time > now - 60000));
  if (recent[shop.id] || recent[input] || Object.keys(recent).length >= 40) {
    const seconds = Math.max(1, Math.ceil((Math.max(...Object.values(recent)) + 60000 - now) / 1000));
    return respond(valid ? 'existing' : 'cooldown', 'Please wait ' + seconds + ' seconds before requesting another code.' + (valid ? ' Your previous code is still valid for WhatsApp ending ' + input.slice(-4) + '.' : ' No new code was sent. Send your number again after the wait.'));
  }
  store.set('sellerAlertCodeLimits', { ...recent, [shop.id]: now, [input]: now });
  const code = String(randomInt(100000, 1000000));
  try {
    await wa.send('Your Jumia seller alert verification code is ' + code + '. If you did not request this, ignore it.', jid);
  } catch {
    return respond(valid ? 'existing' : 'send-failed', 'Could not send a new WhatsApp code.' + (valid ? ' Your previous code is still valid.' : ' Send your number again in 60 seconds to retry.'));
  }
  store.set(key, { ...(store.get(key) || {}), challenge: { jid, hash: alertCodeHash(shop.id, code), expires: Date.now() + 300000, attempts: 0 } });
  return respond('sent', 'Verification code sent to WhatsApp ending ' + input.slice(-4) + '. Send the six-digit code here. It expires in 5 minutes.');
}

async function configureAccountAlerts(user, chat, operation, input) {
  const account = { id: 'account:' + user, name: 'All your connected shops' };
  try {
    const result=await configureSellerAlerts(chat, account, operation, input);
    if(operation!=='alerts')vendorProgress.whatsapp(user,result?.status);
    return result;
  } finally {
    const setting = store.get('sellerAlert:' + account.id);
    store.transaction(() => {
      const owned = (store.get('sellerMembership:' + user) || []).map(key => store.get(key))
        .filter(shop => shop?.owner === user);
      const active = new Set(store.get('sellerAlertShops') || []);
      active.delete(account.id);
      if (user === telegramOwner && (setting?.jid || (operation === 'alertSet' && input === 'off'))) {
        store.set('legacyAlertsDisabled', !setting?.jid);
      }
      const accounts = new Set(store.get('sellerAlertAccounts') || []);
      if (setting?.jid) accounts.add(user);
      else accounts.delete(user);
      store.set('sellerAlertAccounts', [...accounts]);
      for (const shop of owned) {
        if (input === 'off' && operation === 'alertSet') {
          store.remove('sellerAlert:' + shop.id);
          active.delete(shop.id);
        } else if (setting?.jid) {
          const prior = store.get('sellerAlert:' + shop.id);
          if (prior?.jid !== setting.jid) store.set('sellerAlert:' + shop.id, { jid: setting.jid, cursor: setting.cursor, enabledAt: setting.cursor });
          if (!shop.legacy) active.add(shop.id);
        }
      }
      store.set('sellerAlertShops', [...active]);
    });
  }
}

const sellerBackgroundWorkers = new TenantExecutor({concurrency:4,capacity:100});
async function scanSellerAlerts() {
  let scanFailed = false;
  for (const user of store.get('sellerAlertAccounts') || []) {
    const setting = store.get('sellerAlert:account:' + user);
    if (!setting?.jid) continue;
    const active = new Set(store.get('sellerAlertShops') || []);
    for (const key of store.get('sellerMembership:' + user) || []) {
      const shop = store.get(key);
      if (shop?.owner !== user) continue;
      const prior = store.get('sellerAlert:' + shop.id);
      if (prior?.jid !== setting.jid) store.set('sellerAlert:' + shop.id, { jid: setting.jid, cursor: setting.cursor, enabledAt: setting.cursor });
      if (!shop.legacy) active.add(shop.id);
    }
    store.set('sellerAlertShops', [...active]);
  }
  await sellerTools.shops(telegramOwner);
  // Discovery is required for every connected shop, even without WhatsApp setup.
  const allShops=store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerShop:%'").all()
    .map(row=>store.get(row.k)).filter(shop=>shop?.owner && (store.get('sellerMembership:'+shop.owner)||[]).includes('sellerShop:'+shop.id)).map(shop=>shop.id);
  const startIndex=allShops.length?(store.get('sellerAlertScanOffset')||0)%allShops.length:0;
  const ids=[...allShops.slice(startIndex),...allShops.slice(0,startIndex)].slice(0,20);
  const scanResults=await Promise.allSettled(ids.map(id=>sellerBackgroundWorkers.submit(store.get('sellerShop:'+id)?.owner||id,async()=>{
    const shop = store.get('sellerShop:' + id);
    const key = 'sellerAlert:' + id;
    const account = store.get('sellerAlert:account:' + shop?.owner);
    const setting = store.get(key) || {};
    const jid = account?.jid || setting.jid || (shop?.legacy && !store.get('legacyAlertsDisabled') ? c.ownerPhone + '@s.whatsapp.net' : undefined);
    if (!shop) return;
    if (jid && setting.jid !== jid) store.set(key, { ...setting, jid });
    const discoveryKey = 'sellerOrderDiscovery:' + id;
    const discovery = store.get(discoveryKey) || {};
    const diagnosticKey = 'sellerOrderScan:' + id;
    const diagnostic = { attemptedAt: Date.now(), checked: 0, telegramQueued: 0, whatsappQueued: 0, failures: 0 };
    try {
      const client = sellerShopApi(shop);
      const end = Date.now();
      let failed = false;
      const gap = discovery.cursor ? end - discovery.cursor : 0;
      if (gap > 89 * 86400000 && !setting.gapWarned) {
        await telegramReply(shop.owner, shop.name + ': order discovery has a gap older than Jumia’s 89-day recovery window. Reconcile older orders in Vendor Center.');
        store.set(key, { ...setting, gapWarned: true });
      }
      const start = Math.max((discovery.cursor || end - 89 * 86400000) - 120000, end - 89 * 86400000);
      const upgrade=discovery.recoveryVersion!==4;
      const reconcile = upgrade || !discovery.reconciledAt || end - discovery.reconciledAt >= 300000;
      // The API's default today query is independent of incremental date cursors.
      const queries = [{ size: 25, sort: 'DESC', status: 'PENDING' },
        { size: 25, sort: 'DESC', status: 'READY_TO_SHIP' },
        { size: 25, sort: 'ASC', updatedAfter: apiDate(start), updatedBefore: apiDate(end) }];
      if (reconcile) {
        // A recently created order can be indexed after the updated cursor advances.
        // Keep createdAt and updatedAt filters in separate requests, as in the dashboard.
        queries.unshift({ size: 25, sort: 'DESC', createdAfter: apiDate(end - 7 * 86400000), createdBefore: apiDate(end) });
        if (discovery.cursor) for (const status of ['PENDING', 'READY_TO_SHIP'])
          queries.push({ size: 25, sort: 'ASC', status, updatedAfter: apiDate(end - 89 * 86400000), updatedBefore: apiDate(end) });
        // Once on upgrade, reconcile every status, including cancellations
        // older than the last seven days and already past the saved cursor.
        if(upgrade&&discovery.cursor)queries.push({size:25,sort:'ASC',updatedAfter:apiDate(end-89*86400000),updatedBefore:apiDate(end)});
      }
      const checkedOrders=new Set();
      for (const query of queries) {
      try { for await (const page of client.orders(query)) {
        for (const order of page) {
          try {
            if (!orderMightBelong(order,id) || !orderIdPattern.test(order.id)||checkedOrders.has(order.id)) continue;
            checkedOrders.add(order.id);
            diagnostic.checked++;
            const seen = 'sellerAlertSent:' + id + ':' + order.id;
            const telegramSeen = 'sellerOrderTelegram:' + id + ':' + order.id;
            const { items } = await client.items(order.id);
            if (!Array.isArray(items) || !items.length || items.some(item => item.shopId?.toLowerCase() !== id)) {
              throw new Error('Order items not ready or shop mismatch');
            }
            const currentShop = store.get('sellerShop:' + id);
            if (currentShop?.owner !== shop.owner) throw Error('Shop ownership changed during discovery');
            sellerTools.autoFulfillment.observe(shop,order,items);
            const observation=observeShipment(store,shop,order.id,order.number||order.id,items);
            const statuses = [...new Set(items.map(item => String(item.status || '').toUpperCase().replaceAll('-', '_')).filter(Boolean))];
            const active = statuses.some(status => ['PENDING', 'READY_TO_SHIP'].includes(status));
            if(!active||store.get('shipmentEvent:'+id+':'+order.id+':'+observation.sequence)?.owner===shop.owner){
              store.set(telegramSeen,true);if(jid)store.set(seen,true);continue;
            }
            if (store.get(telegramSeen) && (!jid || store.get(seen))) continue;
            const lines = items.map(item => [item.product?.name || 'Unnamed item', item.product?.variation,
              item.product?.sellerSku, item.quantity == null ? null : 'Qty ' + item.quantity,
              itemMoney(item)].filter(Boolean).join(' · '));
            const heading = statuses.includes('READY_TO_SHIP') && !statuses.includes('PENDING') ? 'Recovered Jumia order' : 'New Jumia order';
            const text = heading + ' · ' + shop.name + '\nOrder ' + (order.number || order.id) + '\nStatus: ' + (statuses.join(', ') || 'Not provided') + '\n\n' + lines.join('\n');
            const photos = new Map();
            for (const item of items) {
              const photo = jumiaPhoto(item.product?.imageUrl);
              if (photo) photos.set(item.product?.sellerSku || photo, { photo, caption: [shop.name, item.product?.name, item.product?.sellerSku].filter(Boolean).join(' · ').slice(0, 500) });
            }
            store.transaction(() => {
              if (!store.get(telegramSeen)) {
                const characters = Array.from(text);
                for (let offset = 0; offset < characters.length; offset += 1800)
                  store.queueOrderReply({ chat_id: shop.owner, text: characters.slice(offset, offset + 1800).join('') }, id, shop.owner, order.number || order.id, {orderId:order.id,createdAt:order.createdAt});
                store.set(telegramSeen, true);
                diagnostic.telegramQueued++;
              }
              const currentDestination = store.get('sellerAlert:account:' + shop.owner)?.jid || store.get(key)?.jid ||
                (shop.legacy && !store.get('legacyAlertsDisabled') ? c.ownerPhone + '@s.whatsapp.net' : undefined);
              if (jid && currentDestination === jid && !store.get(seen)) {
                store.queueNotification(seen, id, { owner: shop.owner, jid, text, orderNumber: order.number || order.id, billing:{orderId:order.id,createdAt:order.createdAt}, photos: [...photos.values()] });
                store.set(seen, true);
                diagnostic.whatsappQueued++;
              }
            });
          } catch (error) {
            failed = true; scanFailed = true; diagnostic.failures++; diagnostic.code = failureCode(error); operations.fail('sellerOrderScan', error);
            console.error('Connected seller order discovery deferred', failureCode(error));
          }
        }
      }
      } catch (error) {
        failed = true; scanFailed = true; diagnostic.failures++; diagnostic.code = failureCode(error);
        operations.fail('sellerOrderScan', error);
        console.error('Order alert query deferred', query.createdAfter ? 'created' : 'updated', failureCode(error));
      }
      }
      const latest = store.get(key);
      if (!failed) {
        store.set(discoveryKey, { cursor: end, startedAt: discovery.startedAt || end, reconciledAt: reconcile ? end : discovery.reconciledAt, recoveryVersion: 4 });
        if (latest?.jid === jid) store.set(key, { ...latest, cursor: end, enabledAt: setting.enabledAt || setting.cursor || end });
      }
    } catch (error) { scanFailed = true; diagnostic.failures++; diagnostic.code = failureCode(error); operations.fail('sellerOrderScan', error); console.error('Connected seller order alert scan deferred', failureCode(error)); }
    finally {
      const prior = store.get(diagnosticKey) || {};
      store.set(diagnosticKey, { ...diagnostic, lastSuccess: diagnostic.failures ? prior.lastSuccess : Date.now() });
      console.log('Order alert scan:', diagnostic.failures ? 'deferred' : 'complete', 'rows', diagnostic.checked,
        'Telegram queued', diagnostic.telegramQueued, 'WhatsApp queued', diagnostic.whatsappQueued,
        ...(diagnostic.code ? [diagnostic.code] : []));
    }
  })));
  for(const result of scanResults)if(result.status==='rejected'){scanFailed=true;operations.fail('sellerOrderScan',result.reason);}
  store.set('sellerAlertScanOffset',allShops.length?(startIndex+ids.length)%allShops.length:0);
  if (!scanFailed) operations.success('sellerOrderScan');
  if (!allShops.length) console.error('Order alert discovery has no connected owner shops');
  await deliverSellerNotifications();
}

let sendingSellerNotices=false;
async function deliverSellerNotifications() {
  if (!wa.online || sendingSellerNotices) return;
  sendingSellerNotices=true;
  try {
  for (const notice of store.dueNotifications()) {
    const current = store.get('sellerShop:' + notice.tenant);
    const recipient = store.get('sellerAlert:' + notice.tenant);
    if (!current || current.owner !== notice.payload.owner || !(store.get('sellerMembership:'+current.owner)||[]).includes('sellerShop:'+current.id) || recipient?.jid !== notice.payload.jid) {
      store.completeNotification(notice.id, 'cancelled'); sellerTools.billing.releaseIfTerminal('whatsapp:'+notice.id); continue;
    }
    const updateOrder=notice.payload.billing?.orderId;
    if(updateOrder&&['status','cancellation'].includes(notice.payload.billing.kind)){
      const earlier=store.db.prepare("SELECT payload FROM notifications WHERE tenant=? AND state='pending' AND rowid<(SELECT rowid FROM notifications WHERE id=?)").all(notice.tenant,notice.id);
      if(earlier.some(row=>{const payload=JSON.parse(store.unseal(row.payload));return payload.owner===notice.payload.owner&&payload.jid===notice.payload.jid&&
        (payload.watchOrderId===updateOrder||(['status','cancellation'].includes(payload.billing?.kind)&&payload.billing.orderId===updateOrder));}))continue;
    }
    const billing=sellerTools.billing.begin('whatsapp:'+notice.id);if(!billing.allowed)continue;
    try {
      await wa.send(notice.payload.text, recipient.jid);
      store.transaction(() => {
        store.completeNotification(notice.id);
        sellerTools.billing.finish(billing);
        const photos = store.get('whatsappPhotoQueue') || [];
        store.set('whatsappPhotoQueue', [...photos, ...(notice.payload.photos || []).map(photo => ({ ...photo, jid: recipient.jid, shopId: notice.tenant, owner: current.owner, orderId:notice.payload.billing?.orderId, attempts: 0 }))]);
        if(notice.payload.billing?.orderId&&!['status','cancellation'].includes(notice.payload.billing.kind))sellerTools.autoFulfillment.alertSent(notice.tenant,notice.payload.billing.orderId,recipient.jid,notice.payload.photos);
      });
      operations.success('sellerAlertDelivery');
      console.log('WhatsApp seller alert accepted');
    } catch (error) { store.failNotification(notice.id, failureCode(error)); sellerTools.billing.releaseIfTerminal('whatsapp:'+notice.id); operations.fail('sellerAlertDelivery', error); }
  }
  } finally {sendingSellerNotices=false;}
}

async function orderAlertStatus(user, chat) {
  const shops = (await sellerTools.shops(user)).filter(shop => shop.owner === user);
  const release = (process.env.APP_RELEASE_SHA || 'local').slice(0, 12);
  const time = value => value ? new Date(value).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' }) + ' WAT' : 'Not yet';
  const sections = shops.map(shop => {
    const scan = store.get('sellerOrderScan:' + shop.id) || {};
    const destination = store.get('sellerAlert:account:' + user)?.jid || store.get('sellerAlert:' + shop.id)?.jid ||
      (shop.legacy && !store.get('legacyAlertsDisabled') ? c.ownerPhone : undefined);
    const counts = store.db.prepare("SELECT state,COUNT(*) count FROM notifications WHERE tenant=? GROUP BY state").all(shop.id);
    const count = state => counts.find(row => row.state === state)?.count || 0;
    return shop.name + '\nLast scan: ' + time(scan.attemptedAt) + '\nLast successful scan: ' + time(scan.lastSuccess) +
      '\nRows checked: ' + (scan.checked ?? 0) + '\nQueued by last scan: Telegram ' + (scan.telegramQueued ?? 0) + ', WhatsApp ' + (scan.whatsappQueued ?? 0) +
      '\nScan result: ' + (scan.failures ? scan.failures + ' failure(s), ' + scan.code : scan.attemptedAt ? 'Completed' : 'Not run') +
      '\nWhatsApp destination: ' + (destination ? 'Linked' : 'Not linked') + '\nWhatsApp queue: ' + count('pending') + ' waiting, ' + count('dead') + ' need attention';
  });
  const replies = store.db.prepare("SELECT COUNT(*) count FROM telegram_replies WHERE tenant=? AND state='pending'").get(user).count;
  return telegramReply(chat, 'Order alert status · ' + release + '\nWhatsApp: ' + (wa.online ? 'Connected' : 'Offline') +
    '\nTelegram messages waiting: ' + replies + '\n\n' + (sections.join('\n\n') || 'No owned shops connected.'), [homeButton]);
}

async function scanShipmentWatches() {
  return cancellationAlerts.scan();
}

async function sellerDashboard(user, chat, action, args = []) {
  const memberships = store.get('sellerMembership:' + user) || [];
  const shops = memberships.map(key => store.get(key)).filter(shop => shop && (shop.owner === user || ['viewer', 'packing'].includes(shop.staff?.[user])));
  if (['home:menu', '/start', '/menu', '/shops'].includes(action)) action = 'seller:shops';
  const [, operation, key, argument] = action.split(':');
  const selection = ['item', 'photos', 'fulfill', 'watch', 'unwatch'].includes(operation) ? sellerOrderLinks.get(key) : undefined;
  if (['item', 'photos', 'fulfill', 'watch', 'unwatch'].includes(operation) && (!selection || selection.user !== user || selection.expires <= Date.now())) {
    return telegramReply(chat, 'This order link expired. Open Orders again.');
  }
  const stockLink = operation === 'confirmStock' ? sellerStockDrafts.get(user) :
    operation === 'stockStatus' ? store.get('sellerFeed:' + key) : undefined;
  if (operation === 'stockStatus' && stockLink?.user !== user) return telegramReply(chat, 'This update is not available to your account.');
  const pageSelection = operation === 'page' ? sellerOrderPages.get(key) : undefined;
  if (operation === 'page' && (!pageSelection || pageSelection.user !== user || pageSelection.expires <= Date.now())) return telegramReply(chat, 'This order list expired. Open Orders again.');
  const shopId = selection?.shopId || pageSelection?.shopId || stockLink?.shopId || key || (shops.length === 1 ? shops[0].id : undefined);
  const shop = shops.find(entry => entry.id === shopId);
  if ((!operation || operation === 'shops') && shops.length !== 1) {
    return telegramReply(chat, shops.length ? 'My Jumia shops' : 'No connected shops. Send /connect to add one.',
      shops.map(entry => orderButton(entry.name, 'seller:open:' + entry.id)));
  }
  if (!shop) return telegramReply(chat, 'This shop is not available to your account.');
  const back = [orderButton('My shops', 'seller:shops')];
  const role = shop.owner === user ? 'owner' : shop.staff[user];
  if (operation === 'fulfill' && role === 'viewer') return telegramReply(chat, 'Your role is view-only.', back);
  if (['staff', 'stock', 'stageStock', 'confirmStock', 'stockStatus'].includes(operation) && role !== 'owner') return telegramReply(chat, 'Only the shop owner can do that.', back);
  if (['stageStock', 'confirmStock', 'fulfill'].includes(operation) || (operation === 'staff' && args[1] !== 'off')) {
    const isLabel = operation === 'fulfill' && (selection?.nextAction?.startsWith('label:') ||
      (selection?.nextAction?.startsWith('package:') && fulfillmentSessions.get(String(chat))?.step === 'label'));
    const error = !isLabel && sellerTools.writeError(shop.owner);
    if (error) return telegramReply(chat, error, back);
  }
  if (['alerts', 'alertSet', 'alertVerify'].includes(operation)) {
    if (role !== 'owner') return telegramReply(chat, 'Only the shop owner can manage alerts.', back);
    return configureAccountAlerts(user, chat, operation, args[0]);
  }
  if (operation === 'staff') {
    const [id, access] = args;
    if (id === user || !/^[1-9]\d{0,15}$/.test(id || '') || !['viewer', 'packing', 'off'].includes(access)) return telegramReply(chat, 'Invalid staff assignment.', back);
    const staffError = access !== 'off' && sellerTools.staffError(user, shop, id);
    if (staffError) return telegramReply(chat, staffError, back);
    store.transaction(() => {
      const key = 'sellerShop:' + shop.id.toLowerCase();
      const staff = { ...shop.staff };
      if (access === 'off') delete staff[id];
      else staff[id] = access;
      store.set(key, { ...shop, staff });
      const links = (store.get('sellerMembership:' + id) || []).filter(link => link !== key);
      store.set('sellerMembership:' + id, access === 'off' ? links : [...links, key]);
    });
    fulfillmentSessions.delete(id);
    sellerTools.record(user, shop.id, 'Staff access changed', id + ' · ' + access);
    return telegramReply(chat, shop.name + ' · Staff access ' + (access === 'off' ? 'removed' : 'saved: ' + access), back);
  }
  if (!operation || operation === 'shops' || operation === 'open') return telegramReply(chat, shop.name + '\nChoose what you want to manage.', [
    orderButton('Recent orders', 'seller:orders:' + shop.id),
    ...(role === 'owner' ? [orderButton('Manage products', 'tools:catalog'), orderButton('Update stock', 'tools:search'), orderButton('WhatsApp alerts', 'seller:alerts:' + shop.id), orderButton('Staff access', 'tools:staff')] : []), orderButton('Seller tools', 'tools:home'), ...back
  ]);
  if (!['orders', 'page', 'item', 'photos', 'fulfill', 'watch', 'unwatch', 'stock', 'stageStock', 'confirmStock', 'stockStatus'].includes(operation)) return telegramReply(chat, 'Unknown shop action.', back);
  const sellerApi = sellerShopApi(shop,user);
  if (operation === 'stock') return telegramReply(chat, shop.name +
    '\nEnter /shop_stock ' + shop.id + ' SELLER_SKU NEW_TOTAL. You will see current stock before confirming.', back);
  if (operation === 'stageStock') {
    const [sku, total] = args;
    if (!sku || !/^(?:0|[1-9]\d{0,6})$/.test(total || '') || Number(total) > 1000000) {
      return telegramReply(chat, 'Enter a whole-number stock total between 0 and 1,000,000.', back);
    }
    const { product, variation } = await sellerApi.variation(sku);
    const listing = variation.businessClients?.find(entry => entry.code === c.businessClient);
    if (!orderIdPattern.test(variation.id) || listing?.qc?.status !== 'APPROVED') {
      return telegramReply(chat, 'This variant is not approved in the configured market.', back);
    }
    const current = await readGlobalStock({ id: variation.id, sku }, sellerApi);
    if (current === undefined) return telegramReply(chat, 'Could not verify current global stock.', back);
    if (current === Number(total)) return telegramReply(chat, shop.name + ' already shows ' + total + ' units.', back);
    const token = randomUUID();
    sellerStockDrafts.set(user, { token, shopId: shop.id, sku, id: variation.id, current, target: Number(total), expires: Date.now() + 120000 });
    const photo = catalogPhoto(product, variation);
    if (photo) await telegram('sendPhoto', { chat_id: chat, photo, caption: sku }).catch(() => {});
    return telegramReply(chat, shop.name + '\n' + [product.name, variation.variation, sku].filter(Boolean).join(' · ') +
      '\nGlobal stock: ' + current + ' → ' + total, [
      orderButton('Confirm stock update', 'seller:confirmStock:' + token), ...back
    ]);
  }
  if (operation === 'confirmStock') {
    const draft = sellerStockDrafts.get(user);
    if (!draft || draft.token !== key || draft.shopId !== shop.id || draft.expires <= Date.now()) {
      return telegramReply(chat, 'Stock confirmation expired. Start again.', back);
    }
    sellerStockDrafts.delete(user);
    const { variation } = await sellerApi.variation(draft.sku);
    const listing = variation.businessClients?.find(entry => entry.code === c.businessClient);
    if (variation.id !== draft.id || listing?.qc?.status !== 'APPROVED') throw new Error('Listing changed');
    const current = await readGlobalStock(draft, sellerApi);
    if (current !== draft.current) return telegramReply(chat, 'Current stock changed or could not be verified. Start again to review it.', back);
    const id = await sellerApi.feed('stock', { id: draft.id, sellerSku: draft.sku, stock: draft.target });
    if (!orderIdPattern.test(id)) throw new Error('Unexpected feed ID');
    sellerTools.record(user, shop.id, 'Stock submitted', draft.sku + ' → ' + draft.target);
    store.set('sellerFeed:' + id, { createdAt: Date.now(), shopId: shop.id, user, variant: { id: draft.id, sku: draft.sku }, target: draft.target });
    return telegramReply(chat, shop.name + '\nStock update submitted.', [
      orderButton('Check stock update', 'seller:stockStatus:' + id), ...back
    ]);
  }
  if (operation === 'stockStatus') {
    const update = store.get('sellerFeed:' + key);
    const feed = await sellerApi.feedStatus(key);
    const current = feed.status === 'COMPLETED' && !Number(feed.failed) ? await readGlobalStock(update.variant, sellerApi) : undefined;
    return telegramReply(chat, shop.name + '\nUpdate status: ' + (Number(feed.failed) ? 'Failed or partially failed' : feed.status || 'Unknown') +
      (current === undefined ? '' : '\nGlobal stock: ' + current + ' · requested ' + update.target), [
      orderButton('Refresh status', 'seller:stockStatus:' + key), ...back
    ]);
  }
  const scopedButton = (label, nextAction) => {
    if (nextAction.startsWith('order:')) return orderButton(label, 'seller:item:' + (selection.root || key));
    const token = randomUUID();
    sellerOrderLinks.set(token, { ...selection, root: selection.root || key, nextAction });
    while (sellerOrderLinks.size > 1000) sellerOrderLinks.delete(sellerOrderLinks.keys().next().value);
    return orderButton(label, 'seller:fulfill:' + token);
  };
  if (operation === 'fulfill') {
    if (!selection.nextAction) return telegramReply(chat, 'Open the order again.');
    const trackingCode = args[0];
    if (selection.nextAction.startsWith('tracking:') && !trackingCode) return;
    return handleFulfillment(chat, selection.nextAction, trackingCode, {
      api: sellerApi, shopId: shop.id, orderId: selection.orderId, button: scopedButton,
      refresh: () => sellerDashboard(user, chat, 'seller:item:' + (selection.root || key)),
      tracking: id => '/shop_tracking ' + scopedButton('Tracking', 'tracking:' + id)[0].callback_data.split(':').at(-1) + ' CODE'
    });
  }
  if (selection) {
    const { items } = await sellerApi.items(selection.orderId);
    if (!Array.isArray(items) || !items.length || items.some(item => item.shopId?.toLowerCase() !== shop.id)) {
      throw new Error('Order items could not be verified for this shop');
    }
    // Repair pre-existing shop links from the owner's verified account destination.
    const accountAlert = store.get('sellerAlert:account:' + shop.owner);
    if (accountAlert?.jid && store.get('sellerAlert:' + shop.id)?.jid !== accountAlert.jid) {
      store.set('sellerAlert:' + shop.id, { jid: accountAlert.jid, cursor: accountAlert.cursor, enabledAt: accountAlert.cursor });
    }
    const record = observeShipment(store, shop, selection.orderId, selection.number, items);
    if (['watch','unwatch'].includes(operation)) {
      if (role !== 'owner') return telegramReply(chat, 'Only the shop owner can manage shipment alerts.', back);
      // Old keyboards remain safe, but never disable the automatic default.
      store.set('shipmentWatches',(store.get('shipmentWatches')||[]).filter(w=>!(w.shopId===shop.id&&w.orderId===selection.orderId)));
    }
    if(operation==='photos')await sendOrderImages(chat, items);
    const lines = items.map(item => [
      item.product?.name || 'Unnamed item', item.product?.variation, item.product?.sellerSku,
      item.quantity == null ? null : 'Qty ' + item.quantity, itemMoney(item), item.status
    ].filter(Boolean).join(' · '));
    return telegramReply(chat, shop.name + '\nOrder ' + selection.number + '\n\n' +
      (lines.join('\n') || 'No items returned.') + '\n\n' + shipmentDetails(record, items) + '\nOrder-status updates: automatic on Telegram and linked WhatsApp. No per-order subscription needed.', [
        orderButton('🔄 Refresh shipment', 'seller:item:' + (selection.root || key)),
        orderButton('🖼 Product photos', 'seller:photos:' + (selection.root || key)),
        ...(role !== 'viewer' && pendingUnpacked(items).length ? [scopedButton('Choose drop-off centre', 'pack:' + selection.orderId)] : []),
        ...(role !== 'viewer' && items.some(item => item.status === 'PENDING' && item.trackingNumber) ? [scopedButton('Mark Ready to Ship', 'ready:' + selection.orderId)] : []),
        ...(role !== 'viewer' && items.some(item => item.status === 'READY_TO_SHIP' && item.trackingNumber) ? [scopedButton('Get shipping label', 'label:' + selection.orderId)] : []),
        orderButton('Active orders', 'seller:orders:' + shop.id), ...back
      ]);
  }
  const end = Date.now();
  const orders = [];
  const filter = pageSelection?.filter || (Object.hasOwn(shipmentStatuses, argument) || ['ACTIVE','ALL'].includes(argument) ? argument : 'ACTIVE');
  const status = filter === 'ACTIVE' ? 'PENDING,READY_TO_SHIP,SHIPPED' : filter === 'ALL' ? undefined : filter;
  const offset = pageSelection?.offset || 0;
  const windowEnd = Math.min(pageSelection?.end || end, end);
  const windowStart = windowEnd - 89 * 86400000;
  const currentWindow = pageSelection?.current ?? !pageSelection?.end;
  let incomplete = false;
  for await (const page of orderQueuePages(sellerApi, { status, start: windowStart, end: windowEnd, current: currentWindow }, error => {
    incomplete = true;
    operations.fail('sellerOrderList', error);
    console.error('Order list query deferred', failureCode(error));
  })) {
    for (const order of page) {
      if (!orderIdPattern.test(order.id) || orders.some(saved=>saved.id===order.id)) continue;
      const verified=await verifiedOrder(sellerApi,order,shop.id,status);
      if(verified&&!orders.some(saved=>saved.id===verified.id))orders.push(verified);
    }
    if (orders.length > offset+10) break;
  }
  for (const [token, link] of sellerOrderLinks) {
    if (link.expires <= end) sellerOrderLinks.delete(token);
  }
  const buttons = orders.slice(offset, offset+10).map(order => {
    const token = randomUUID();
    const number = order.number || order.id;
    sellerOrderLinks.set(token, { user, shopId: shop.id, orderId: order.id, number, expires: end + 300000 });
    return orderButton('Order ' + number + ' · ' + (shipmentStatuses[order.status] || order.status || 'Unknown'), 'seller:item:' + token);
  });
  while (sellerOrderLinks.size > 1000) sellerOrderLinks.delete(sellerOrderLinks.keys().next().value);
  const pagination = [];
  for (const [label, next] of [['Previous page',offset-10],['Next page',offset+10]]) {
    if (next < 0 || (next > offset && orders.length <= next)) continue;
    const token = randomUUID(); sellerOrderPages.set(token,{user,shopId:shop.id,filter,offset:next,end:windowEnd,current:currentWindow,expires:end+300000});
    pagination.push(...orderButton(label,'seller:page:'+token));
  }
  const history = [];
  for (const [label, target] of [['Older orders', windowStart - 1000], ...(windowEnd < end - 1000 ? [['Newer orders', Math.min(end, windowEnd + 89 * 86400000 + 1000)]] : [])]) {
    const token = randomUUID(); sellerOrderPages.set(token,{user,shopId:shop.id,filter,offset:0,end:target,current:target>=end-1000,expires:end+300000});
    history.push(...orderButton(label,'seller:page:'+token));
  }
  for (const [token,link] of sellerOrderPages) if(link.expires<=end)sellerOrderPages.delete(token);
  while(sellerOrderPages.size>1000)sellerOrderPages.delete(sellerOrderPages.keys().next().value);
  const filterButton = (label,value) => {
    let action='seller:orders:'+shop.id+':'+value;
    if(!currentWindow){const token=randomUUID();sellerOrderPages.set(token,{user,shopId:shop.id,filter:value,offset:0,end:windowEnd,current:false,expires:end+300000});action='seller:page:'+token;}
    return orderButton((filter===value?'✓ ':'') + label,action)[0];
  };
  const filters = [
    [filterButton('Pending','PENDING'),filterButton('Ready to Ship','READY_TO_SHIP'),filterButton('Shipped','SHIPPED')],
    [filterButton('Delivered','DELIVERED'),filterButton('Failed','FAILED'),filterButton('Cancelled','CANCELED')],
    [filterButton('All active','ACTIVE'),filterButton('All statuses','ALL'),filterButton('Returned','RETURNED')]
  ];
  const dateLabel = value => new Date(value).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric',timeZone:c.orderTimeZone || (c.country==='NG'?'Africa/Lagos':'UTC')});
  const refresh = randomUUID();sellerOrderPages.set(refresh,{user,shopId:shop.id,filter,offset,...(!currentWindow?{end:windowEnd,current:false}:{}),expires:end+300000});
  return telegramReply(chat, shop.name + '\n' + (filter==='ACTIVE'?'Active orders · Pending, Ready to Ship and Shipped':filter==='ALL'?'All order statuses':shipmentStatuses[filter]) +
    '\n' + (currentWindow ? 'Current queue + recent orders + updates during ' : 'Updated during ') + dateLabel(windowStart) + ' – ' + dateLabel(windowEnd) + ' · 89 days\nPage ' + (offset/10+1) +
    '\n\n' + (buttons.length ? 'Tap an order for items, tracking and status. Use Next page for more orders or Older orders for earlier history.' : incomplete ? 'The order list could not be fully checked. Refresh orders to retry.' : 'No matching orders in the checked queues. Choose Older orders or another status.') +
    (incomplete && buttons.length ? '\n\nSome Jumia searches failed. This list may be incomplete; refresh to retry.' : ''),
    [...filters, ...(status==='PENDING'&&orders.length&&role!=='viewer'&&currentWindow&&!incomplete?[orderButton('✅ Select all pending · Bulk fulfilment','bulk:start:'+shop.id)]:[]),
      ...buttons, ...(pagination.length ? [pagination] : []), history, orderButton('Refresh orders','seller:page:'+refresh), orderButton('Order sections','tools:orderMenu'), ...back]);
}

const telegramWorkers = new TenantExecutor({concurrency:4,capacity:200});
async function processTelegramUpdate(incoming) {
  const callback = incoming.callback_query, message = callback?.message || incoming.message;
  const user = String((callback?.from || message?.from)?.id);
  if (message?.chat?.type !== 'private' || String(message.chat.id) !== user) return;
  let action = callback?.data || message?.text?.trim() || '';
  if (callback && action.startsWith('nav:back:')) {
    action = navigation.follow(user,action);
    incoming = {...incoming,callback_query:{...callback,data:action}};
  }
  vendorProgress.observe(callback?.from || message.from, {started:/^\/start(?:@\w+)?(?:\s|$)/.test(action),demo:action.startsWith('tools:demo'),whatsappStep:action==='tools:whatsapp'?'number':['tools:verify','tools:resendVerify'].includes(action)?'code':undefined});
  const context=navigation.enter(user,action);
  if(callback&&typeof message.text==='string'&&Number.isInteger(message.message_id))context.messageId=message.message_id;
  else if(!callback&&sellerTools.flows.has(user)&&!action.startsWith('/'))context.messageId=store.get('telegramMenu:'+user)?.messageId;
  return navigationContext.run(context,()=>processTelegramUpdateBody(incoming));
}
async function processTelegramUpdateBody(incoming) {
  const updates=[incoming];
      for (const update of updates) {
        const callback = update.callback_query;
        const message = callback?.message || update.message;
        const user = String((callback?.from || message?.from)?.id);
        if (message?.chat?.type !== 'private' || String(message.chat.id) !== user) continue;
        if (!store.allowRequest('telegram:' + user)) {
          if (!callback && /^\/credentials(?:@\w+)?(?:\s|$)/.test(message.text || '')) await telegram('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
          if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id, text: 'Please wait a minute before trying again.' }).catch(() => {});
          continue;
        }
        const owner = user === telegramOwner;
        if ((!callback && /^\/vendors(?:@\w+)?$/.test(message.text?.trim() || '')) || callback?.data?.startsWith('tools:vendors')) {
          if (!store.acceptMessage('telegram:' + update.update_id)) continue;
          if (callback) await telegram('answerCallbackQuery', {callback_query_id:callback.id}).catch(()=>{});
          await vendorProgress.handle(user,message.chat.id,callback?.data?.replace(/^tools:vendors:?/,'')||'all:0',telegramReply);
          continue;
        }
        if(callback?.data?.startsWith('panel:page:')) {
          if(!store.acceptMessage('telegram:'+update.update_id))continue;
          await telegram('answerCallbackQuery',{callback_query_id:callback.id}).catch(()=>{});
          try {const panel=telegramPanels.page(user,callback.data);await telegramReply(message.chat.id,panel.text,panel.keyboard);}
          catch(error){await telegramReply(message.chat.id,error.message,[homeButton]);}
          continue;
        }
        const input = callback ? '' : message.text?.trim() || '';
        if (input === '/alert_status') {
          if (!store.acceptMessage('telegram:' + update.update_id)) continue;
          await orderAlertStatus(user, message.chat.id);
          continue;
        }
        if (await sellerTools.handle(user, message.chat.id, input, callback?.data || '', callback?.id, update.update_id,message)) continue;
        if(callback?.data?.startsWith('bulk:')){
          if(!store.acceptMessage('telegram:'+update.update_id))continue;
          await telegram('answerCallbackQuery',{callback_query_id:callback.id}).catch(()=>{});
          try{await bulkFulfillment.handle(user,message.chat.id,callback.data);}catch(error){await telegramReply(message.chat.id,String(error.message).slice(0,500));}
          continue;
        }
        if (owner && input === '/shop_id') {
          if (!store.acceptMessage('telegram:' + update.update_id)) continue;
          try {
            const shops = new Map();
            if (c.shopId) shops.set(c.shopId, 'Configured shop');
            try {
              for await (const page of api.pages('/shops', {}, 'shops')) {
                for (const shop of page) {
                  if (orderIdPattern.test(shop.id)) shops.set(shop.id, shop.name || 'Shop');
                }
              }
            } catch { /* The owner credential may only have order access. */ }
            if (!shops.size) {
              const end = Date.now();
              let checked = 0;
              scan: for await (const page of api.orders({ size: 10, sort: 'DESC',
                createdAfter: apiDate(end - 7 * 86400000), createdBefore: apiDate(end) })) {
                for (const order of page) {
                  if (checked++ >= 10) break scan;
                  if (orderIdPattern.test(order.shopId)) shops.set(order.shopId, 'Shop from order ' + (order.number || order.id));
                  else if (orderIdPattern.test(order.id)) {
                    const result = await api.items(order.id).catch(() => null);
                    for (const item of result?.items || []) {
                      if (orderIdPattern.test(item.shopId)) shops.set(item.shopId, 'Shop from order ' + (order.number || order.id));
                    }
                  }
                }
              }
            }
            await telegramReply(message.chat.id, shops.size
              ? [...shops].map(([id, name]) => name + ' — ' + id).join('\n')
              : 'No shop ID was available from Jumia shops or recent orders.');
          } catch {
            await telegramReply(message.chat.id, 'Could not retrieve shop IDs from Jumia. Check the connection and try again.');
          }
          continue;
        }
        const accountAlert = input.match(/^\/(whatsapp|verify_whatsapp)(?:\s+([0-9]+|off))?$/);
        if (accountAlert) {
          if (!store.acceptMessage('telegram:' + update.update_id)) continue;
          try {
            await configureAccountAlerts(user, message.chat.id,
              accountAlert[1] === 'verify_whatsapp' ? 'alertVerify' : accountAlert[2] ? 'alertSet' : 'alerts',
              accountAlert[2]);
          } catch { await telegramReply(message.chat.id, 'Could not link WhatsApp. Check the connection and try again.'); }
          continue;
        }
        const shopChoice = input.match(/^\/myshops\s+([a-f0-9]{16})(?:\s+([1-9]\d?))?$/);
        if (/^\/credentials(?:\s|$)/.test(input)) {
          const remove = () => update.credentialsDeleted ? Promise.resolve(true) : telegram('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id });
          if (!onboarding) {
            const removed = await remove().catch(() => false);
            await telegramReply(message.chat.id, removed ? 'Seller signup is not configured on this server.' : 'Delete your credential message manually.');
            continue;
          }
          const fields = input.split(/\s+/);
          let removed = false;
          try {
            const result = await onboarding.submit(user, fields.length === 3 ? fields[1] : undefined, fields[2], async () => {
              removed = await remove() === true;
              return removed;
            });
            await telegramReply(message.chat.id, result);
          } catch {
            await telegramReply(message.chat.id, removed ? 'Could not verify the Jumia connection. Check your credentials and send /connect again.' :
              'I could not delete your credential message. Delete it manually and request a new refresh token before trying again.');
          }
          continue;
        }
        const newSellerStart = !owner && /^\/start(?:\s|$)/.test(input) &&
          !(store.get('sellerMembership:' + user) || []).length &&
          !(c.shopId && (store.get('staff:' + c.shopId) || []).some(entry => entry.id === user));
        if (input === '/connect' || shopChoice || newSellerStart) {
          if (!onboarding) {
            await telegramReply(message.chat.id, owner
              ? 'Seller signup needs JUMIA_SHOP_ID set to your existing shop ID on the server.'
              : 'Seller signup is temporarily unavailable. Ask the bot owner to enable it.');
            continue;
          }
          if (!store.acceptMessage('telegram:' + update.update_id)) continue;
          try {
            if (shopChoice) {
              const result=onboarding.choose(user, shopChoice[1], shopChoice[2] && Number(shopChoice[2]));
              await telegramReply(message.chat.id,result);
              if(result.startsWith('Connection saved')){sellerTools.billing.startTrial(user);await sellerTools.menu(user,message.chat.id);}
            }
            else {
              onboarding.begin(user);
              await telegramReply(message.chat.id, 'In this private chat, send /credentials CLIENT_ID REFRESH_TOKEN. I will delete the message before verifying it. Telegram receives the message first. Setup expires in 10 minutes.');
            }
          } catch { await telegramReply(message.chat.id, 'Could not start onboarding. Try again shortly.'); }
          continue;
        }
        const stockInput = input.match(/^\/shop_stock\s+([a-f0-9-]{36})\s+(\S+)\s+(\d+)$/i);
        const shopTracking = input.match(/^\/shop_tracking\s+([a-f0-9-]{36})\s+([A-Za-z0-9._-]{1,100})$/);
        const shopStaff = input.match(/^\/shop_staff\s+([a-f0-9-]{36})\s+([1-9]\d{0,15})\s+(viewer|packing|off)$/);
        const alertInput = input.match(/^\/shop_(alert|verify)\s+([a-f0-9-]{36})\s+([0-9]+|off)$/);
        const sellerAction = alertInput ? 'seller:' + (alertInput[1] === 'alert' ? 'alertSet' : 'alertVerify') + ':' + alertInput[2] : shopStaff ? 'seller:staff:' + shopStaff[1] : shopTracking ? 'seller:fulfill:' + shopTracking[1] : callback?.data || (stockInput ? 'seller:stageStock:' + stockInput[1] : '');
        if (onboarding && (input === '/shops' || (!owner && (input === '/start' || input === '/menu' || sellerAction === 'home:menu') && (store.get('sellerMembership:' + user) || []).length) || sellerAction.startsWith('seller:'))) {
          if (!store.acceptMessage('telegram:' + update.update_id)) continue;
          if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
          try { await sellerDashboard(user, message.chat.id, sellerAction, alertInput ? [alertInput[3]] : shopStaff ? shopStaff.slice(2) : shopTracking ? [shopTracking[2]] : stockInput?.slice(2)); }
          catch { await telegramReply(message.chat.id, 'Could not load this shop from Jumia. Check the connection and try again.'); }
          continue;
        }
        const role = c.shopId && (store.get('staff:' + c.shopId) || []).find(entry => entry.id === user)?.role;
        if (!owner && !['viewer', 'packing'].includes(role)) continue;
        if (!owner) {
          const action = callback?.data || '';
          const text = callback ? '' : message.text?.trim() || '';
          if (text === '/start' || action === 'home:menu') {
            if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
            await telegramReply(message.chat.id, 'Jumia staff dashboard · ' + role,
              [orderButton('Pending orders', 'orders:pending'), orderButton('Ready to ship', 'orders:ready')]);
            continue;
          }
          const read = /^(order:|orders:(pending$|ready$|search$|page:))/.test(action) || /^\/(pending|find_order)(?:\s|$)/.test(text);
          const pack = role === 'packing' && (/^(pack|ready|label|toggleItem|chooseProvider|provider|package|submitPack|submitReady):/.test(action) || /^\/tracking\s/.test(text));
          if (!read && !pack) {
            if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
            await telegramReply(message.chat.id, 'Your staff role cannot use this action.');
            continue;
          }
        }
        if (!store.acceptMessage('telegram:' + update.update_id)) continue;
        const action = callback?.data || '';
        const watch = !callback && message.text?.trim().match(/^\/watch_stock\s+(\S+)\s+(\S+)$/);
        if (watch) {
          try { await watchStock(message.chat.id, watch[1], watch[2]); }
          catch { await telegramReply(message.chat.id, 'Could not configure the stock alert. Check the exact SKU.'); }
          continue;
        }
        const admin = !callback && message.text?.trim().match(/^\/staff(?:\s+(add|remove)\s+([1-9]\d{0,15})(?:\s+(viewer|packing))?)?$/);
        if (owner && (admin || action === 'home:setup' || message.text?.trim() === '/setup')) {
          if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
          const staff = store.get('staff:' + c.shopId) || [];
          if (admin?.[1]) {
            const [, operation, id, role] = admin;
            if (!c.shopId || id === telegramOwner || (operation === 'add') !== Boolean(role)) {
              await telegramReply(message.chat.id, 'Set JUMIA_SHOP_ID and use /staff add TELEGRAM_ID viewer|packing or /staff remove TELEGRAM_ID.');
              continue;
            }
            const next = staff.filter(entry => entry.id !== id);
            if (operation === 'add') next.push({ id, role });
            store.set('staff:' + c.shopId, next);
            fulfillmentSessions.delete(id);
            await telegramReply(message.chat.id, operation === 'add' ? 'Staff role saved: ' + role : 'Staff access removed.');
          } else {
            await telegramReply(message.chat.id, 'Seller setup · ' + c.country + '\nShop: ' + (c.shopId || 'Set JUMIA_SHOP_ID to enable staff') +
              '\nJumia: ' + (monitor.health.lastSuccess && !monitor.health.lastError ? 'Connected' : 'Check connection') +
              '\nWhatsApp: ' + (wa.online ? 'Connected' : 'Offline') +
              '\n\n/staff add TELEGRAM_ID viewer\n/staff add TELEGRAM_ID packing\n/staff remove TELEGRAM_ID\n\n' +
              (staff.map(entry => entry.id + ' · ' + entry.role).join('\n') || 'No staff assigned.'));
          }
          continue;
        }
        if (['home:activity', 'home:attention'].includes(action)) {
          await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
          if (action === 'home:attention') await showNeedsAttention(message.chat.id);
          else await showActivity(message.chat.id);
          continue;
        }
        const orderSearch = !callback && message.text?.trim().match(/^\/find_order\s+([a-z0-9-]{1,36})$/i);
        const orderPage = action.match(/^orders:page:(PENDING|READY_TO_SHIP):(\d{1,5})$/);
        if (['home:health', 'home:menu'].includes(action) || (!callback && /^\/(start|menu)(?:@\w+)?(?:\s|$)/.test(message.text?.trim() || ''))) {
          if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
          stockFlow = undefined;
          fulfillmentSessions.delete(String(message.chat.id));
          const health = monitor.health;
          const lastCheck = health.lastSuccess
            ? new Intl.DateTimeFormat('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' }).format(new Date(health.lastSuccess))
            : 'Waiting for first successful check';
          const status = '🩺 Connection status\n\nJumia: ' + (health.lastError ? 'Check failed' : health.lastSuccess ? 'Last check succeeded' : 'Waiting') +
            '\nLast successful check: ' + lastCheck + '\nWhatsApp: ' + (wa.online ? 'Connected' : 'Offline');
          await telegramReply(message.chat.id, action === 'home:health' ? status : homeText, startMenu);
          continue;
        }
        if (action.startsWith('feed:') || (!callback && message.text?.trim() === '/feed')) {
          if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
          const id = callback && action !== 'feed:latest' ? action.slice(5) : store.get('telegramLatestFeed') || store.get('pendingFeeds')?.at(-1)?.id;
          try { await showFeedStatus(message.chat.id, id); }
          catch { await telegramReply(message.chat.id, 'Could not check Jumia right now. Try again shortly.', id && orderIdPattern.test(id) ? feedButtons(id) : startMenu); }
          continue;
        }
        const tracking = !callback && message.text?.trim().match(/^\/tracking\s+(.+)$/);
        if (/^(pack|ready|label|toggleItem|chooseProvider|provider|package|submitPack|submitReady):/.test(action) || tracking) {
          if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
          const fulfillment = fulfillmentSessions.get(String(message.chat.id));
          const order = fulfillment?.order || action.split(':')[1];
          try { await handleFulfillment(message.chat.id, tracking ? 'tracking:' + fulfillment?.id : action, tracking?.[1]); }
          catch (error) {
            await telegramReply(message.chat.id, 'Fulfillment step failed: ' + String(error.message).slice(0, 300) + '\nRefresh the order to check its current state before retrying.',
              orderIdPattern.test(order) ? [orderButton('Refresh order', 'order:' + order)] : startMenu);
          }
          continue;
        }
        if (orderSearch || orderPage || action === 'orders:search' || action === 'orders:resume' || action === 'orders:ready' || callback?.data === 'orders:pending' || callback?.data?.startsWith('order:') || (!callback && message.text?.trim() === '/pending')) {
          if (callback) await telegram('answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
          try {
            if (action === 'orders:search') await telegramReply(message.chat.id, 'Send /find_order followed by the order number. Example: /find_order 123456789');
            else if (orderSearch) await pendingOrders(message.chat.id, 'ALL', 0, orderSearch[1]);
            else if (orderPage) await pendingOrders(message.chat.id, orderPage[1], Number(orderPage[2]));
            else if (callback?.data?.startsWith('order:')) await showPendingOrder(message.chat.id, callback.data.slice(6));
            else if (action === 'orders:resume') {
              await resumeFulfillment(message.chat.id);
            }
            else await pendingOrders(message.chat.id, action === 'orders:ready' ? 'READY_TO_SHIP' : 'PENDING');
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
        const feedId = rememberTelegramFeed(reply);
        if (feedId) {
          await telegramReply(message.chat.id, 'Update sent to Jumia. Tap Check status to see when it’s applied.', feedButtons(feedId));
          continue;
        }
        if (reply) await telegramReply(message.chat.id, reply.replace('Jumia WhatsApp controls', 'Jumia Telegram controls').replaceAll('!j ', '/'), command === 'help' ? startMenu : undefined);
      }
}
async function executeTelegramJob(update) {
  if(c.closing)return;
  const id=update.update_id;
  store.updateState(id,'running');
  try {await processTelegramUpdate(update);store.updateState(id,'done');}
  catch(error) {store.updateState(id,'review');operations.fail('telegramWorker',error);const message=update.callback_query?.message||update.message;try{if(message?.chat?.id)await telegramReply(message.chat.id,'This action could not finish. Refresh the order or product and check Activity before submitting another change.');}catch{console.error('Worker recovery response could not be queued');}}
}
async function pollTelegram() {
  let offset=store.get('telegramOffset');
  // Interrupted jobs are never blindly replayed: some may have written upstream.
  for(const row of store.db.prepare("SELECT * FROM telegram_jobs WHERE state IN ('pending','running') ORDER BY id").all()) {
    if(row.state==='running') {store.updateState(row.id,'review');await telegramReply(row.tenant,'The server restarted during your last action. Check Activity or refresh the order/product before submitting another change.');continue;}
    let update;try{update=JSON.parse(store.unseal(row.body));}catch(error){store.updateState(row.id,'review');operations.fail('telegramInbox',error);continue;}
    if(update.credentialsRedacted){store.updateState(row.id,'review');await telegramReply(row.tenant,'Seller setup was interrupted. Send /connect to restart it.');continue;}
    if(telegramWorkers.pending.length>=190)await telegramWorkers.drain();
    telegramWorkers.submit(row.tenant,()=>executeTelegramJob(update)).catch(error=>operations.fail('telegramWorker',error));
  }
  try {
    while(!telegramStop.signal.aborted) {
      try {
        const updates=await telegram('getUpdates',{offset,timeout:20,limit:50,allowed_updates:['message','callback_query']});
        operations.success('telegram');
        for(const update of updates) {
          const message=update.callback_query?.message||update.message;
          const user=String((update.callback_query?.from||message?.from)?.id);
          if(message?.chat?.type!=='private'||String(message.chat.id)!==user){offset=update.update_id+1;store.set('telegramOffset',offset);continue;}
          if(telegramWorkers.pending.length>=190) {await telegramWorkers.drain();}
          let saved=update;
          if(/^\/credentials(?:\s|$)/.test(message.text||'')) {
            try {if(await telegram('deleteMessage',{chat_id:message.chat.id,message_id:message.message_id})!==true)throw Error('Deletion not confirmed');update.credentialsDeleted=true;}
            catch {await telegramReply(user,'Delete your credential message manually; setup was not processed.');offset=update.update_id+1;store.set('telegramOffset',offset);continue;}
            saved={update_id:update.update_id,credentialsRedacted:true};
          }
          if(telegramWorkers.pending.filter(job=>job.tenant===user).length>=10 || !store.allowRequest('telegramIntake:'+user)) {
            if((store.get('intakeNotice:'+user)||0)<Date.now()-60000){store.set('intakeNotice:'+user,Date.now());store.replyQueued({chat_id:user,text:'Your earlier requests are still being processed, or you reached the request limit. This request was not accepted. Wait a minute and try again.'});}
            offset=update.update_id+1;store.set('telegramOffset',offset);continue;
          }
          if(store.receiveUpdate(saved,user))telegramWorkers.submit(user,()=>executeTelegramJob(update)).catch(error=>operations.fail('telegramWorker',error));
          offset=update.update_id+1;
        }
      } catch(error) {
        if(telegramStop.signal.aborted)break;
        operations.fail('telegram',error);console.error('Telegram polling failed',failureCode(error));
        await delay(5000,undefined,{signal:telegramStop.signal}).catch(()=>{});
      }
    }
  } finally {await telegramWorkers.drain();}
}

function jumiaPhoto(value) {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        /^(?:[a-z]{2}\.jumia\.is|vendorcenter\.jumia\.com)$/i.test(url.hostname)) return url.href;
  } catch { /* Missing or malformed listing photo. */ }
}

function catalogPhoto(product, variant) {
  for (const entry of [variant, product]) {
    const images = Array.isArray(entry?.images) ? entry.images : [];
    for (const image of [...images.filter(image => image?.primary), ...images]) {
      const url = jumiaPhoto(image?.url);
      if (url) return url;
    }
  }
}

function money(amount) {
  return amount?.currency && amount.value != null ? amount.currency + ' ' + amount.value : 'Not provided';
}

async function sendOrderImages(chat, items) {
  const images = new Map();
  for (const item of items) {
    const photo = jumiaPhoto(item.product?.imageUrl);
    if (photo) images.set(photo, [item.product?.name, item.product?.variation, item.product?.sellerSku].filter(Boolean).join(' · '));
  }
  for (const [photo, caption] of [...images].slice(0, 5)) {
    await telegram('sendPhoto', { chat_id: chat, photo, caption: caption.slice(0, 700) }).catch(() => {});
  }
}

function itemMoney(item) {
  const local = item.paidPriceLocal;
  const amount = local ?? item.paidPrice;
  if (typeof amount === 'number' && Number.isFinite(amount)) {
    const currency = local != null ? item.country?.currencyCode : undefined;
    return (currency || 'Currency not provided') + ' ' + amount;
  }
  return money(amount);
}

async function sendWhatsAppNotice(text) {
  const orderId = text.match(/^Order ID: ([a-f0-9-]{36})$/im)?.[1];
  const jid = store.get('sellerAlert:account:' + telegramOwner)?.jid || c.ownerPhone + '@s.whatsapp.net';
  if (store.get('legacyAlertsDisabled')) return;
  if (!orderId) return wa.send(text, jid);
  let items;
  try { ({ items } = await api.items(orderId)); }
  catch { throw new Error('Jumia order item lookup failed'); }
  if (!Array.isArray(items) || !items.length) throw new Error('Jumia returned no order items');
  if (telegramEnabled && items.every(item => {
    const shop = store.get('sellerShop:' + item.shopId?.toLowerCase());
    return shop?.legacy && shop.owner === telegramOwner && (store.get('sellerMembership:' + telegramOwner) || []).includes('sellerShop:' + shop.id);
  })) return;
  const lines = [];
  const photos = new Map();
  let shopNames = store.get('ownerShopNames') || {};
  if (!shopNames.checkedAt || Date.now() - shopNames.checkedAt > 900000) {
    try {
      const names = {};
      for await (const page of api.pages('/shops', {}, 'shops')) {
        for (const shop of page) if (orderIdPattern.test(shop.id)) names[shop.id.toLowerCase()] = shop.name || shop.id;
      }
      shopNames = { names, checkedAt: Date.now() };
      store.set('ownerShopNames', shopNames);
    } catch { /* Keep order delivery available while shop names are unavailable. */ }
  }
  for (const item of items) {
    const shopName = shopNames.names?.[item.shopId?.toLowerCase()] || item.shopId || 'Shop unavailable';
    const sku = item.product?.sellerSku;
    let variant = item.product?.variation;
    let photo = jumiaPhoto(item.product?.imageUrl);
    if ((!photo || typeof variant !== 'string') && sku) {
      try {
        const listing = await api.variation(sku);
        photo ||= catalogPhoto(listing.product, listing.variation);
        variant ??= listing.variation.variation;
      } catch { /* Some historical SKUs are unavailable. */ }
    }
    if (photo) photos.set(sku || photo, { photo, caption: [shopName, item.product?.name, variant, sku].filter(Boolean).join(' · ').slice(0, 500) });
    lines.push([
      'Shop: ' + shopName,
      item.product?.name || 'Product name not provided',
      'Variant: ' + (typeof variant === 'string' && variant.trim() ? variant.trim() : 'Not provided'),
      'Seller SKU: ' + (sku || 'Not provided'),
      'Quantity: ' + (item.quantity ?? 1),
      'Paid price: ' + itemMoney(item)
    ].join('\n'));
  }
  try { await wa.send(text + '\n\n' + lines.join('\n\n'), jid); }
  catch { throw new Error('WhatsApp message send failed'); }
  if (photos.size) {
    const queued = store.get('whatsappPhotoQueue') || [];
    store.set('whatsappPhotoQueue', [...queued, ...[...photos.values()].map(photo => ({ ...photo, jid, attempts: 0 }))]);
  }
}

let commands;
const wa = new WhatsApp(c, store, async (owner, text) => {
  const parts = text.trim().split(/\s+/);
  if (parts[0] === '!j' && parts[1] === 'labels') {
    if (!telegramOwner) throw Error('Set up the seller dashboard before exporting labels.');
    const shops = (await sellerTools.shops(telegramOwner)).filter(shop => shop.owner === telegramOwner);
    const shop = parts.length === 2 && shops.length === 1 ? shops[0] : parts.length === 3 ? shops.find(shop => shop.id === parts[2].toLowerCase()) : undefined;
    if (!shop) return 'Use !j labels SHOP_UUID. Your shops:\n' + (shops.map(shop => shop.name + ' · ' + shop.id).join('\n') || 'No connected shops.');
    return sellerTools.readyLabels(telegramOwner, telegramOwner, shop.id, 'whatsapp');
  }
  return commands.handle(owner, text);
});
const monitor = new Monitor(api, store, c, sendWhatsAppNotice);
commands = new Commands(api, store, c, monitor);
const sellerTools = new SellerTools({
  store, config: c, owner: telegramOwner, ownerApi: api, wa, reply: telegramReply, telegram,
  getApi: sellerShopApi, stock: readGlobalStock, photo: catalogPhoto,
  dashboard: sellerDashboard, begin: user => onboarding.begin(user), cancel:user=>onboarding.cancel(user), alerts: configureAccountAlerts
});
const bulkFulfillment=new BulkFulfillment({store,shops:user=>sellerTools.shops(user),getApi:sellerShopApi,writeError:user=>sellerTools.writeError(user),reply:telegramReply,providers:availableProviders,sendLabel:sendShippingLabel,record:(...args)=>sellerTools.record(...args)});
const cancellationAlerts=new CancellationAlerts({store,getApi:sellerShopApi,observe:observeShipment,shops:()=>store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerShop:%'").all().map(row=>store.get(row.k))});

async function recoverWriteFeeds() {
  for(const row of store.db.prepare("SELECT id,body FROM write_operations WHERE state='accepted'").all()) {
    const event=JSON.parse(store.unseal(row.body)),id=event.result?.feedId;
    if(!id||!orderIdPattern.test(id)||!event.path.startsWith('/feeds/products/'))continue;
    const product=event.payload?.products?.[0];if(!product?.sellerSku)continue;
    store.transaction(()=>{
      if(event.account && event.shopId) {
        const shop=store.get('sellerShop:'+event.shopId);if(!shop||shop.owner!==(event.account||telegramOwner))return;
        if(!store.get('toolFeed:'+id)&&!store.get('sellerFeed:'+id))store.set('toolFeed:'+id,{createdAt:event.at,user:shop.owner,shopId:shop.id,kind:'Recovered '+event.path.split('/').at(-1)+' submission',variant:{id:product.id,sku:product.sellerSku},target:product.stock??''});
      }else {
        const pending=store.get('pendingFeeds')||[];
        if(!pending.some(feed=>feed.id===id))store.set('pendingFeeds',[...pending,{id,label:'Recovered '+product.sellerSku,createdAt:event.at}]);
      }
      store.db.prepare("UPDATE write_operations SET state='tracked' WHERE id=?").run(row.id);
    });
  }
}

async function deliverTelegramNotices() {
  const notices = store.db.prepare("SELECT id, text FROM outbox WHERE text LIKE 'Jumia feed %' ORDER BY id LIMIT 20").all().map(row => store.decodeNotice(row));
  for (const notice of notices) {
    const id = notice.text.match(/^Jumia feed ([a-f0-9-]{36}):/i)?.[1];
    if (!id || !orderIdPattern.test(id)) continue;
    const text = notice.text.split('\nUse !j feed ')[0];
    const readback = /^Jumia feed [^:]+: COMPLETED\n/.test(text) ? await stockReadback(id) : '';
    recordFeedActivity(id, /^Jumia feed [^:]+: COMPLETED\n/.test(text) ? 'Completed' : 'Failed');
    await telegramReply(telegramOwner, text + readback, feedButtons(id));
    store.ack(notice.id);
  }
}

async function deliverOrderPhotos() {
  const queued = store.get('whatsappPhotoQueue') || [];
  for (let index = 0; index < Math.min(queued.length, 10); index++) {
    const photo = queued[index];
    let retry;
    try {
      const current = photo.shopId ? store.get('sellerAlert:' + photo.shopId)?.jid :
        store.get('sellerAlert:account:' + telegramOwner)?.jid || c.ownerPhone + '@s.whatsapp.net';
      if ((!photo.owner || store.get('sellerShop:' + photo.shopId)?.owner === photo.owner) && (!photo.jid || photo.jid === current) && (photo.shopId || !store.get('legacyAlertsDisabled'))) {
        await wa.sendPhoto(photo.photo, photo.caption, photo.jid || current);
        sellerTools.autoFulfillment.photoSent(photo);
      }
    }
    catch {
      if (photo.attempts < 4) retry = { ...photo, attempts: photo.attempts + 1 };
      else {console.error('WhatsApp order photo exhausted retries');sellerTools.autoFulfillment.photoSent(photo,true);}
    }
    const pending = store.get('whatsappPhotoQueue') || [];
    store.set('whatsappPhotoQueue', [...pending.slice(1), ...(retry ? [retry] : [])]);
  }
}

store.db.exec(`
  CREATE TABLE IF NOT EXISTS whatsapp_order_retry (
    notice_id INTEGER PRIMARY KEY,
    attempts INTEGER NOT NULL,
    retry_at INTEGER NOT NULL
  )
`);

async function deliverOrderNotices() {
  const notices = store.db.prepare(`
    SELECT outbox.id, outbox.text, COALESCE(retry.attempts, 0) AS attempts
    FROM outbox
    LEFT JOIN whatsapp_order_retry AS retry ON retry.notice_id = outbox.id
    WHERE outbox.text NOT LIKE 'Jumia feed %'
      AND (retry.retry_at IS NULL OR retry.retry_at <= ?)
    ORDER BY outbox.id LIMIT 20
  `).all(Date.now()).map(row => store.decodeNotice(row));
  for (const notice of notices) {
    try {
      await sendWhatsAppNotice(notice.text);
    } catch (error) {
      const attempts = notice.attempts + 1;
      const delayMs = Math.min(30_000 * 2 ** Math.min(attempts - 1, 6), 900_000);
      store.db.prepare(`
        INSERT INTO whatsapp_order_retry VALUES (?, ?, ?)
        ON CONFLICT(notice_id) DO UPDATE SET attempts = excluded.attempts, retry_at = excluded.retry_at
      `).run(notice.id, attempts, Date.now() + delayMs);
      const reason = ['Jumia order item lookup failed', 'Jumia returned no order items', 'WhatsApp message send failed'].find(message => message === error?.message)
        || 'Unexpected alert delivery error';
      console.error(`WhatsApp order alert deferred (queue #${notice.id}, attempt ${attempts}, retry in ${delayMs / 1000}s): ${reason}`);
      continue;
    }
    store.ack(notice.id);
    store.db.prepare('DELETE FROM whatsapp_order_retry WHERE notice_id = ?').run(notice.id);
  }
}

const heartbeat = setInterval(() => { if (!store.heartbeat()) { console.error('Lost database lease'); shutdown(1); } }, 30000);
let stopped = false, initialized = false, timer, running = Promise.resolve();
const processStarted=Date.now(),backupInterval=21600000;
const supervisor = new Supervisor((name,error)=>{operations.fail(name,error);console.error('Background service deferred',name,failureCode(error));});
async function tick() {
  const service=(name,work)=>supervisor.add(name,c.pollSeconds*1000,async()=>{await work();operations.success(name);},{timeoutMs:900000});
  service('jumia',()=>monitor.scan());service('ownerFeeds',()=>monitor.checkFeeds());service('writeRecovery',recoverWriteFeeds);
  if(telegramEnabled){
    supervisor.add('telegramProfile',300000,configureTelegramProfile);
    service('telegramReplies',deliverTelegramReplies);service('feedReplies',deliverTelegramNotices);
    service('ownerAlerts',async()=>{if(wa.online)await deliverOrderNotices();});
    service('orderUpdates',scanShipmentWatches);
    service('sellerAlerts',scanSellerAlerts);service('sellerDelivery',deliverSellerNotifications);
    service('automaticFulfilment',()=>sellerTools.autoFulfillment.tick());
    service('automaticFulfilmentAdmin',()=>sellerTools.autoFulfillment.deliverAdminAlerts());
    service('stockWatches',scanStockWatches);service('sellerTools',()=>sellerTools.tick());
  }else service('ownerAlerts',async()=>{if(wa.online)await monitor.deliver();});
  service('photos',async()=>{if(wa.online)await deliverOrderPhotos();});
  supervisor.add('reliability',30000,checkReliability,{timeoutMs:300000});
  supervisor.add('backup',3600000,scheduledBackup,{timeoutMs:300000});supervisor.add('retention',86400000,()=>store.prune());
}
const backupDirectory = resolve(process.env.BACKUP_DIR || process.env.DATA_DIR || './data', process.env.BACKUP_DIR ? '.' : 'backups');
let backupTask;
async function scheduledBackup() {
  if (backupTask) return backupTask;
  const last = store.get('operations:lastBackup');
  const remote=store.get('operations:remoteBackup');
  if (last?.at > Date.now() - backupInterval && remote?.verified && remote?.at >= last.at) return;
  // Failure backoff prevents a full disk from causing a backup storm every polling cycle.
  if (store.get('operations:backupRetry') > Date.now()) return;
  backupTask = verifiedBackup(store, backupDirectory).then(async path => {
    operations.success('backup');
    const bundle=await buildRecoveryBundle(path,store.key,resolve('.env'),process.env.APP_RELEASE_SHA||'local');
    const restored=await restoreRecoveryBundle(bundle,store.key,backupDirectory);
    await rm(restored.directory,{recursive:true,force:true});
    store.set('operations:restoreDrill',{at:Date.now(),verified:true,counts:restored.counts});
    await writeFile(resolve(process.env.DATA_DIR||'./data','recovery-key.txt'),store.key.toString('base64')+'\n',{mode:0o600});
    await writeFile(path+'.recovery.enc',bundle,{mode:0o600});
    // Always verify an independently downloadable off-host copy in the owner's existing Telegram account.
    if(telegramEnabled){const receipt=await sendRecoveryToTelegram(bundle,telegram,telegramToken,telegramOwner);store.set('operations:remoteBackup',{...receipt,at:Date.now()});operations.success('remoteBackup');}
    else if(process.env.BACKUP_UPLOAD_URL){await uploadSnapshot(path,store.key,process.env.BACKUP_UPLOAD_URL,fetch,c.signal);store.set('operations:remoteBackup',{at:Date.now(),uploaded:true,verified:false});}
    console.log('Recovery backup:',telegramEnabled?'off-host upload and readback verified':'local only', 'restore drill verified');
  }).catch(error => {
    store.set('operations:backupRetry', Date.now() + 3600000); operations.fail('backup', error);
    console.error('Verified backup failed', failureCode(error));
  }).finally(() => { backupTask = undefined; });
  return backupTask;
}
const healthSnapshot=()=>serviceHealth({store,operations,supervisor,wa,monitor,telegramEnabled,initialized,stopped,pollSeconds:c.pollSeconds,backupInterval,started:processStarted});
const ownerIncidents=new OwnerIncidents(store,{sendTelegram:text=>telegram('sendMessage',{chat_id:telegramOwner,text}),sendWhatsApp:text=>wa.send(text,c.ownerPhone+'@s.whatsapp.net')});
operations.health=healthSnapshot;
async function checkReliability(){
  try{const storage=JSON.parse(await readFile(resolve('.updates/storage-health.json'),'utf8'));if(Date.now()-storage.at<3600000)store.set('operations:storage',storage);}catch{/* No updater storage sample yet. */}
  const issues=healthSnapshot().issues;
  try{const event=JSON.parse(await readFile(resolve('.updates/watchdog-event.json'),'utf8'));if(Date.now()-event.at<300000)issues.push({code:'WORKER_STALL_RESTART',count:1});}catch{}
  await ownerIncidents.tick(issues);
}
const server = createServer(operationsHandler({
  operations, token: process.env.OPERATIONS_TOKEN,
  status: () => ({...healthSnapshot(),whatsapp:wa.online,lastOrderCheck:monitor.health.lastSuccess})
}));
server.listen(number('PORT', 3000, 1, 65535), process.env.HEALTH_HOST || '127.0.0.1');
async function shutdown(code = 0) {
  if (stopped) return;
  stopped = true; c.closing=true; telegramStop.abort(); clearInterval(heartbeat); clearTimeout(timer); wa.stop(); server.close();
  await telegramTask; await supervisor.stop(); await running.catch(() => {}); if (backupTask) await backupTask; await wa.serial.catch(() => {});
  store.release(); store.close(); process.exit(code);
}
process.on('SIGINT', () => shutdown()); process.on('SIGTERM', () => shutdown());
const telegramTask = telegramEnabled ? pollTelegram() : Promise.resolve();
await wa.connect(); await tick(); initialized=true;


