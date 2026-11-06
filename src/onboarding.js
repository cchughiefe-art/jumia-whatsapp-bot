import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { Jumia } from './jumia.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ttl = 10 * 60 * 1000;

export function createOnboarding(store, origin, existingShop) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.href !== url.origin + '/') throw new Error('ONBOARDING_ORIGIN must be a bare HTTPS origin');
  const sessions = new Map();
  function begin(user) {
    for (const [key, session] of sessions) {
      if (session.expires <= Date.now() || session.user === user) sessions.delete(key);
    }
    if (sessions.size >= 100) throw new Error('Onboarding is busy. Try again later.');
    const token = randomBytes(24).toString('hex');
    store.remove('onboard:' + user);
    sessions.set(digest(token), { user, expires: Date.now() + ttl, used: false });
    return url.origin + '/connect/' + token;
  }
  async function handle(req, res) {
    const path = req.url?.match(/^\/connect\/([a-f0-9]{48})$/);
    if (!path) return false;
    const key = digest(path[1]);
    const session = sessions.get(key);
    const send = (status, text) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>Connect Jumia</title><main><h1>Connect Jumia</h1>' + text + '</main>');
      return true;
    };
    if (!session || session.used || session.expires <= Date.now()) return send(410, '<p>This link expired. Open Telegram and request another one.</p>');
    if (req.method === 'GET') return send(200, '<p>Use your Vendor Center Self Authorization application.</p><form method="post" autocomplete="off"><p><label>Client ID <input name="clientId" required maxlength="200"></label></p><p><label>Refresh token <input type="password" name="refreshToken" required maxlength="12000"></label></p><button>Verify credentials</button></form>');
    if (req.method !== 'POST' || req.headers.origin !== url.origin ||
        req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') return send(403, '<p>Request rejected.</p>');
    session.used = true;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 40000) return send(413, '<p>Request too large.</p>');
        chunks.push(chunk);
      }
      const data = new URLSearchParams(Buffer.concat(chunks).toString());
      const clientId = data.get('clientId')?.trim();
      const refreshToken = data.get('refreshToken')?.trim();
      if (!clientId || clientId.length > 200 || !refreshToken || refreshToken.length > 12000) return send(400, '<p>Invalid credentials. Request a new link.</p>');
      const config = { clientId, refreshToken };
      const values = new Map();
      const api = new Jumia(config, values);
      const shops = [];
      for await (const page of api.pages('/shops', {}, 'shops')) {
        for (const shop of page) if (typeof shop.id === 'string' && uuid.test(shop.id) && shops.length < 50 &&
          !shops.some(entry => entry.id === shop.id.toLowerCase())) shops.push({ id: shop.id.toLowerCase(), name: String(shop.name || shop.id).slice(0, 100) });
      }
      if (!shops.length) return send(422, '<p>No authorized shops found. Check the application permissions.</p>');
      if (sessions.get(key) !== session || session.expires <= Date.now()) return send(410, '<p>This attempt expired or was replaced. Use your latest Telegram link.</p>');
      const code = randomBytes(8).toString('hex');
      store.set('onboard:' + session.user, { clientId, oauth: values.get('oauth'), shops,
        codeHash: digest(code), expires: Date.now() + ttl });
      return send(200, '<p>Return to your private bot chat and send <code>/myshops ' + code + '</code> to see your shops.</p>');
    } catch {
      return send(422, '<p>Could not verify the Jumia connection. Check your credentials and request a new link.</p>');
    }
  }
  function choose(user, code, index) {
    return store.transaction(() => {
      const key = 'onboard:' + user;
      const pending = store.get(key);
      if (!pending || pending.expires <= Date.now() || !/^[a-f0-9]{16}$/.test(code || '') ||
          !timingSafeEqual(Buffer.from(pending.codeHash), Buffer.from(digest(code)))) return 'Connection expired or code invalid.';
      if (index === undefined && pending.shops.length === 1) return 'Connect ' + pending.shops[0].name + '? Confirm with /myshops ' + code + ' 1';
      if (index === undefined) return pending.shops.map((shop, i) => (i + 1) + '. ' + shop.name).join('\n') +
        '\n\nChoose with /myshops ' + code + ' NUMBER';
      const shop = pending.shops[index - 1];
      if (!shop) return 'Choose a number from the shop list.';
      const shopKey = 'sellerShop:' + shop.id.toLowerCase();
      const saved = store.get(shopKey);
      if (shop.id.toLowerCase() === existingShop?.toLowerCase() || (saved && saved.owner !== user)) return 'That shop already has an owner on this bot.';
      const credentialKey = 'sellerCredential:' + user + ':' + digest(pending.clientId);
      store.set(credentialKey, { clientId: pending.clientId, oauth: pending.oauth });
      store.set(shopKey, { ...shop, owner: user, credentialKey });
      const memberships = store.get('sellerMembership:' + user) || [];
      store.set('sellerMembership:' + user, [...new Set([...memberships, shopKey])]);
      store.remove(key);
      return 'Connection saved for ' + shop.name + '. Send /shops to open it.';
    });
  }
  return { begin, handle, choose };
}
