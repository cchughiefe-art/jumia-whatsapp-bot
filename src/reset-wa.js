import { Store } from './store.js';
const store = new Store(process.env.DATA_DIR || './data', process.env.DATA_KEY || '');
if (!store.acquire()) throw new Error('Stop the running bot before resetting WhatsApp');
try {
  store.db.prepare("DELETE FROM kv WHERE k LIKE 'wa:%'").run();
  console.log('WhatsApp session removed. Restart the bot to link again. Jumia tokens and queued alerts retained.');
} finally { store.release(); store.close(); }
