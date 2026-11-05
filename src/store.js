import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export class Store {
  constructor(dir, key) {
    this.key = Buffer.from(key, 'base64');
    if (this.key.length !== 32) throw new Error('DATA_KEY must be a base64-encoded 32-byte key');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, 'bot.db');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS actions (code TEXT PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, expires INTEGER);`);
    this.lease = randomBytes(16).toString('hex');
  }
  seal(text) {
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', this.key, iv);
    return Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
  }
  unseal(value) {
    const b = Buffer.from(value, 'base64'), d = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(-16));
    return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8');
  }
  get(k) { const r = this.db.prepare('SELECT v FROM kv WHERE k=?').get(k); return r ? JSON.parse(this.unseal(r.v)) : undefined; }
  set(k, value) { this.db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, this.seal(JSON.stringify(value))); }
  remove(k) { this.db.prepare('DELETE FROM kv WHERE k=?').run(k); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  acquire() {
    return this.transaction(() => {
      const r = this.db.prepare('SELECT * FROM lease WHERE id=1').get();
      if (r && r.owner !== this.lease && r.expires > Date.now()) return false;
      this.db.prepare('INSERT INTO lease VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires').run(this.lease, Date.now() + 90000);
      return true;
    });
  }
  heartbeat() { return this.db.prepare('UPDATE lease SET expires=? WHERE id=1 AND owner=?').run(Date.now() + 90000, this.lease).changes === 1; }
  release() { this.db.prepare('DELETE FROM lease WHERE owner=?').run(this.lease); }
  acceptMessage(id) {
    this.db.prepare('DELETE FROM messages WHERE at<?').run(Date.now() - 7 * 86400000);
    return this.db.prepare('INSERT OR IGNORE INTO messages VALUES (?,?)').run(id, Date.now()).changes === 1;
  }
  enqueue(text) { this.db.prepare('INSERT INTO outbox(text) VALUES (?)').run(text); }
  nextNotice() { return this.db.prepare('SELECT * FROM outbox ORDER BY id LIMIT 1').get(); }
  ack(id) { this.db.prepare('DELETE FROM outbox WHERE id=?').run(id); }
  observe(order, fingerprint, text) {
    return this.transaction(() => {
      const previous = this.db.prepare('SELECT fingerprint FROM seen WHERE id=?').get(order.id);
      if (previous?.fingerprint === fingerprint) return false;
      this.db.prepare('INSERT INTO seen VALUES (?,?) ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint').run(order.id, fingerprint);
      this.enqueue(text);
      return true;
    });
  }
  stage(owner, body, now = Date.now()) {
    this.db.prepare('DELETE FROM actions WHERE expires<?').run(now);
    const code = randomBytes(6).toString('hex');
    this.db.prepare('INSERT INTO actions VALUES (?,?,?,?)').run(code, owner, this.seal(JSON.stringify(body)), now + 120000);
    return code;
  }
  consume(owner, code, now = Date.now()) {
    return this.transaction(() => {
      const r = this.db.prepare('SELECT * FROM actions WHERE code=? AND owner=?').get(code, owner);
      if (!r || r.expires < now) throw new Error('Confirmation missing, expired, or belongs to another owner');
      this.db.prepare('DELETE FROM actions WHERE code=?').run(code);
      return JSON.parse(this.unseal(r.body));
    });
  }
  close() { this.db.close(); }
}
