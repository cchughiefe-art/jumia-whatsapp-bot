import { Store } from './store.js';
import { resolve } from 'node:path';
const [action, tenant] = process.argv.slice(2);
if (!['status','retry'].includes(action) || (action === 'retry' && !/^[a-f0-9-]{36}$/i.test(tenant || ''))) {
  throw Error('Usage: npm run queue -- status | retry SHOP_UUID (retry all dead alerts for this shop)');
}
const store = new Store(resolve(process.env.DATA_DIR || './data'), process.env.DATA_KEY || '');
try {
  if (action === 'status') console.log(JSON.stringify(store.notificationStats()));
  else {
    const count = store.transaction(() => {
      const result = store.db.prepare("UPDATE notifications SET state='pending',attempts=0,available=? WHERE tenant=? AND state='dead'").run(Date.now(), tenant).changes;
      store.audit({ at: Date.now(), actor: 'server-operator', action: 'Retry dead notifications', shopId: tenant, count: result });
      return result;
    });
    console.log('Requeued ' + count + ' alerts; recipient ownership will be rechecked before delivery.');
  }
} finally { store.close(); }
