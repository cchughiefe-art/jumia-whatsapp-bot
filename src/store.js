import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, createHmac } from 'node:crypto';

export class Store {
  constructor(dir, key) {
    this.key = Buffer.from(key, 'base64');
    if (this.key.length !== 32) throw new Error('DATA_KEY must be a base64-encoded 32-byte key');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, 'bot.db');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS actions (code TEXT PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, expires INTEGER);`);
    if (this.db.prepare('PRAGMA user_version').get().user_version > 1) throw new Error('Database schema is newer than this release; refusing unsafe downgrade');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        available INTEGER NOT NULL, created INTEGER NOT NULL, last_code TEXT);
      CREATE INDEX IF NOT EXISTS notifications_due ON notifications(state, available);
      CREATE TABLE IF NOT EXISTS audit_events (id INTEGER PRIMARY KEY, body TEXT NOT NULL, previous TEXT NOT NULL, digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rate_windows (id TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);
      PRAGMA user_version=1;
    `);
    // Migrate legacy notices transactionally; preserve the routing prefix without exposing the body.
    this.transaction(() => {
      for (const row of this.db.prepare('SELECT id,text FROM outbox').all()) {
        if (!row.text.startsWith('enc:v1:') && !row.text.startsWith('Jumia feed enc:v1:')) this.db.prepare('UPDATE outbox SET text=? WHERE id=?').run(this.encodeNotice(row.text),row.id);
      }
    });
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
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  acquire() {
    return this.transaction(() => {
      const r = this.db.prepare('SELECT * FROM lease WHERE id=1').get();
      if (r && r.owner !== this.lease && r.expires > Date.now()) return false;
      this.db.prepare('INSERT INTO lease VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires').run(this.lease, Date.now() + 60000);
      return true;
    });
  }
  heartbeat() { return this.db.prepare('UPDATE lease SET expires=? WHERE id=1 AND owner=?').run(Date.now() + 60000, this.lease).changes === 1; }
  release() { this.db.prepare('DELETE FROM lease WHERE owner=?').run(this.lease); }
  acceptMessage(id) {
    this.db.prepare('DELETE FROM messages WHERE at<?').run(Date.now() - 7 * 86400000);
    return this.db.prepare('INSERT OR IGNORE INTO messages VALUES (?,?)').run(id, Date.now()).changes === 1;
  }
  encodeNotice(text) { return (text.startsWith('Jumia feed ') ? 'Jumia feed ' : '') + 'enc:v1:' + this.seal(text); }
  decodeNotice(row) {
    if (!row) return row;
    const encoded = row.text.replace(/^Jumia feed /, '');
    return { ...row, text: encoded.startsWith('enc:v1:') ? this.unseal(encoded.slice(7)) : row.text };
  }
  enqueue(text) { this.db.prepare('INSERT INTO outbox(text) VALUES (?)').run(this.encodeNotice(text)); }
  nextNotice() { return this.decodeNotice(this.db.prepare('SELECT * FROM outbox ORDER BY id LIMIT 1').get()); }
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
  allowRequest(user, limit = 40, windowMs = 60000, now = Date.now()) {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM rate_windows WHERE expires<=?').run(now);
      const row = this.db.prepare('SELECT count FROM rate_windows WHERE id=?').get(user);
      if (row?.count >= limit) return false;
      this.db.prepare('INSERT INTO rate_windows VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET count=count+1').run(user, now + windowMs);
      return true;
    });
  }
  audit(event) {
    return this.transaction(() => {
    const body = this.seal(JSON.stringify(event));
    const previous = this.db.prepare('SELECT digest FROM audit_events ORDER BY id DESC LIMIT 1').get()?.digest || '';
    const digest = createHmac('sha256', this.key).update(previous + ':' + body).digest('hex');
    this.db.prepare('INSERT INTO audit_events(body,previous,digest) VALUES (?,?,?)').run(body, previous, digest);
    });
  }
  verifyAudit(database = this.db) {
    let previous = '';
    for (const row of database.prepare('SELECT * FROM audit_events ORDER BY id').iterate()) {
      if (row.previous !== previous || createHmac('sha256', this.key).update(previous + ':' + row.body).digest('hex') !== row.digest) return false;
      previous = row.digest;
    }
    return true;
  }
  queueNotification(id, tenant, payload, now = Date.now()) {
    return this.db.prepare('INSERT OR IGNORE INTO notifications(id,tenant,payload,available,created) VALUES (?,?,?,?,?)')
      .run(id, tenant, this.seal(JSON.stringify(payload)), now, now).changes === 1;
  }
  dueNotifications(now = Date.now(), limit = 20) {
    return this.db.prepare("SELECT * FROM notifications WHERE state='pending' AND available<=? ORDER BY available,created LIMIT ?")
      .all(now, limit).map(row => ({ ...row, payload: JSON.parse(this.unseal(row.payload)) }));
  }
  completeNotification(id, state = 'sent') {
    if (!['sent','cancelled'].includes(state)) throw Error('Invalid delivery state');
    this.db.prepare('UPDATE notifications SET state=? WHERE id=?').run(state, id);
  }
  failNotification(id, code, now = Date.now()) {
    const row = this.db.prepare('SELECT attempts FROM notifications WHERE id=?').get(id);
    if (!row) return;
    const attempts = row.attempts + 1;
    this.db.prepare('UPDATE notifications SET attempts=?,state=?,available=?,last_code=? WHERE id=?').run(
      attempts, attempts >= 12 ? 'dead' : 'pending', now + Math.min(3600000, 5000 * 2 ** Math.min(attempts,10)),
      /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'UnknownError', id);
  }
  notificationStats() {
    return Object.fromEntries(this.db.prepare('SELECT state,COUNT(*) AS count FROM notifications GROUP BY state').all().map(row => [row.state, row.count]));
  }
  close() { this.db.close(); }
}

