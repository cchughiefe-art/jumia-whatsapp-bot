import { randomBytes } from 'node:crypto';

// Back re-renders a permitted navigation route. It never replays a write,
// verification-code send, delete, packing confirmation, or feed submission.
const toolReads = new Set(['autoSetup','autoShop','autoHub','autoStatus','home','settings','health','review','reconcile','summary','support','connect','disconnect','demo','orderMenu','orders','pending','ready','shipped','delivered','failed','cancelled','returned','catalog','catalogList','product','catalogResume','search','staff','dropoff','schedule','labels','labelCenter','history','alertHistory','help','tickets','plans','admin','privacy','whatsapp','verify','feed']);
const sellerReads = new Set(['shops','open','orders','page','item','stockStatus']);
const home = route => ['home:menu','tools:home','/start','/menu','/tools','/cancel'].includes(route);
export function navigationRoute(action = '') {
  if (home(action)) return 'home:menu';
  const [namespace, operation] = action.split(':');
  if(namespace==='tools'&&['billing','billingAdmin','billingHistory','billingReceipts','billingUsage','billingGifts'].includes(operation))return action;
  if (namespace === 'tools' && toolReads.has(operation)) return action;
  if (namespace === 'seller' && sellerReads.has(operation)) return action;
  if (['home:health','home:activity','home:attention','feed:latest','orders:pending','orders:ready','orders:resume'].includes(action)) return action;
  if (/^(order:[a-f0-9-]{36}|orders:page:(PENDING|READY_TO_SHIP|ALL):\d+)$/.test(action)) return action;
  return undefined;
}

export class Navigation {
  constructor({now = () => Date.now(), capacity = 2000, ttl = 600000} = {}) {
    Object.assign(this, {now, capacity, ttl}); this.histories = new Map(); this.targets = new Map();
  }
  enter(user, action = '') {
    user = String(user);
    const route = navigationRoute(action);
    let history = this.histories.get(user) || ['home:menu'];
    if (route) {
      if (route === 'home:menu') history = ['home:menu'];
      else if (history.at(-1) !== route) history = [...history, route].slice(-20);
      this.histories.delete(user); this.histories.set(user, history);
      while (this.histories.size > this.capacity) this.histories.delete(this.histories.keys().next().value);
    }
    return {user, route, history: [...history]};
  }
  keyboard(user, rows = [], context) {
    user = String(user);
    const keyboard = rows.map(row => row.map(button => ({...button})));
    // A Back control may share a row with Dashboard. Keep one home control
    // across aliases rather than adding a second row on every rendered screen.
    let hasHome = false;
    for (const row of keyboard) for (let i=row.length-1;i>=0;i--) {
      const button=row[i];
      if (['home:menu','tools:home'].includes(button.callback_data) && !/Back/i.test(button.text)) {
        if (hasHome) row.splice(i,1); else hasHome=true;
      }
    }
    const cleaned=keyboard.filter(row=>row.length);
    if (cleaned.flat().some(button => /^(?:⬅️\s*|↩️\s*)?Back(?:\s|$)/i.test(button.text))) return cleaned;
    const history = context?.user === user ? context.history : ['home:menu'];
    if (context?.route === 'home:menu' && history.length === 1) return cleaned;
    const index = context?.route ? history.length - 2 : history.length - 1;
    const route = history[Math.max(0,index)] || 'home:menu';
    for (const [id, entry] of this.targets) if (entry.expires <= this.now()) this.targets.delete(id);
    while (this.targets.size >= this.capacity * 4) this.targets.delete(this.targets.keys().next().value);
    const id = randomBytes(12).toString('hex');
    this.targets.set(id, {user, route, history: history.slice(0,Math.max(0,index)+1), expires: this.now()+this.ttl});
    const back = {text:'⬅️ Back',callback_data:'nav:back:'+id};
    const homeRow = cleaned.findIndex(row => row.length === 1 && ['home:menu','tools:home'].includes(row[0].callback_data));
    if (homeRow >= 0) cleaned[homeRow].unshift(back);
    else cleaned.push([back]);
    return cleaned;
  }
  follow(user, callback) {
    user = String(user);
    const entry = this.targets.get(callback.slice('nav:back:'.length));
    if (!entry || entry.user !== user || entry.expires <= this.now() || !navigationRoute(entry.route)) {
      this.histories.set(user,['home:menu']); return 'home:menu';
    }
    this.histories.set(user,[...entry.history]);
    return entry.route;
  }
}
