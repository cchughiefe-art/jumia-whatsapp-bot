import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { Jumia } from './jumia.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ttl = 10 * 60 * 1000;

export function createOnboarding(store, existingShop, reservedShops = async () => new Set(existingShop ? [existingShop.toLowerCase()] : []), canConnect = () => undefined) {
  const sessions = new Map();
  function load(user) {
    if(sessions.has(user)){const active=sessions.get(user);if(active.expires<=Date.now()){cancel(user);return;}return active;}
    const saved=store.get('onboarding:'+user);if(!saved||saved.expires<=Date.now())return;
    const value={...saved,reserved:new Set(saved.reserved||[])};sessions.set(user,value);return value;
  }
  function persist(user,session){store.set('onboarding:'+user,{...session,reserved:[...(session.reserved||[])]});}
  function cancel(user){sessions.delete(user);store.remove('onboarding:'+user);}
  function begin(user) {
    cancel(user);
    for (const [id, session] of sessions) if (session.expires <= Date.now()) sessions.delete(id);
    if (sessions.size >= 100 && !sessions.has(user)) throw new Error('Onboarding is busy');
    const session = { expires: Date.now() + ttl, used: false };
    sessions.set(user, session);
    setTimeout(() => { if (sessions.get(user) === session) cancel(user); }, ttl).unref();
  }

  async function submit(user, clientId, refreshToken, deleteMessage) {
    if (await deleteMessage() !== true) throw new Error('Could not delete credential message');
    const session = sessions.get(user);
    if (!session || session.used || session.expires <= Date.now()) return 'Setup expired. Send /connect again.';
    session.used = true;
    if (!clientId || clientId.length > 200 || !refreshToken || refreshToken.length > 12000) return 'Invalid credential format. Send /connect again.';
    const reserved = await reservedShops();
    const values = new Map();
    const api = new Jumia({ clientId, refreshToken }, values);
    const shops = [];
    for await (const page of api.pages('/shops', {}, 'shops')) {
      for (const shop of page) {
        if (typeof shop.id !== 'string' || !uuid.test(shop.id)) continue;
        const id = shop.id.toLowerCase();
        if (!shops.some(entry => entry.id === id)) shops.push({ id, name: String(shop.name || id).slice(0, 100) });
        if (shops.length === 50) break;
      }
      if (shops.length === 50) break;
    }
    if (sessions.get(user) !== session || session.expires <= Date.now()) return 'Setup expired. Send /connect again.';
    if (!shops.length) return 'Jumia returned no authorized shops. Check Vendor Center permissions.';
    const code = randomBytes(8).toString('hex');
    Object.assign(session, { reserved, clientId, oauth: values.get('oauth'), shops, codeHash: digest(code) });
    persist(user,session);
    return choose(user, code);
  }

  function choose(user, code, index) {
    return store.transaction(() => {
      const pending = load(user);
      if (!pending?.codeHash || pending.expires <= Date.now() || !/^[a-f0-9]{16}$/.test(code || '') ||
          !timingSafeEqual(Buffer.from(pending.codeHash), Buffer.from(digest(code)))) return 'Connection expired or code invalid.';
      if (index === undefined && pending.shops.length === 1) return 'Connect ' + pending.shops[0].name + '? Confirm with /myshops ' + code + ' 1';
      if (index === undefined) return pending.shops.map((shop, i) => (i + 1) + '. ' + shop.name).join('\n') +
        '\n\nChoose with /myshops ' + code + ' NUMBER';
      const shop = pending.shops[index - 1];
      if (!shop) return 'Choose a number from the shop list.';
      const shopKey = 'sellerShop:' + shop.id.toLowerCase();
      const saved = store.get(shopKey);
      if (pending.reserved?.has(shop.id.toLowerCase()) || shop.id.toLowerCase() === existingShop?.toLowerCase() || (saved && saved.owner !== user)) return 'That shop already has an owner on this bot.';
      const limitError = canConnect(user, shop.id);
      if (limitError) return limitError;
      const credentialKey = 'sellerCredential:' + user + ':' + digest(pending.clientId);
      if (!pending.credentialSaved) store.set(credentialKey, { clientId: pending.clientId, oauth: pending.oauth });
      store.set(shopKey, { ...saved, ...shop, owner: user, credentialKey });
      const memberships = store.get('sellerMembership:' + user) || [];
      store.set('sellerMembership:' + user, [...new Set([...memberships, shopKey])]);
      pending.credentialSaved = true;persist(user,pending);
      return 'Connection saved for ' + shop.name + '. Send /shops to open it.' +
        (pending.shops.length > 1 ? '\nTo connect another listed shop, use /myshops ' + code + ' NUMBER before setup expires.' : '');
    });
  }
  return { begin, submit, choose, cancel };
}

