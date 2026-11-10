import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  createHmac,
} from "node:crypto";

export class Store {
  constructor(dir, key, { snapshot = false } = {}) {
    this.key = Buffer.from(key, "base64");
    if (this.key.length !== 32)
      throw new Error("DATA_KEY must be a base64-encoded 32-byte key");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, "bot.db");
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS actions (code TEXT PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, expires INTEGER);`);
    if (this.db.prepare("PRAGMA user_version").get().user_version > 2)
      throw new Error(
        "Database schema is newer than this release; refusing unsafe downgrade",
      );
    const version = this.db.prepare("PRAGMA user_version").get().user_version;
    const held = this.db.prepare("SELECT expires FROM lease WHERE id=1").get();
    if (version < 2 && !snapshot && held?.expires > Date.now())
      throw new Error(
        "Stop the previous worker before migrating this database",
      );
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        available INTEGER NOT NULL, created INTEGER NOT NULL, last_code TEXT);
      CREATE INDEX IF NOT EXISTS notifications_due ON notifications(state, available);
      CREATE TABLE IF NOT EXISTS audit_events (id INTEGER PRIMARY KEY, body TEXT NOT NULL, previous TEXT NOT NULL, digest TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rate_windows (id TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);
      PRAGMA user_version=2;
    `);
    this.db
      .exec(`CREATE TABLE IF NOT EXISTS telegram_jobs (id INTEGER PRIMARY KEY, tenant TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS telegram_replies (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', body TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, available INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS write_operations (id TEXT PRIMARY KEY, body TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS alert_deliveries (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, owner TEXT NOT NULL, channel TEXT NOT NULL,
        body TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL, updated INTEGER NOT NULL, code TEXT);
      CREATE INDEX IF NOT EXISTS alert_deliveries_owner ON alert_deliveries(owner,updated DESC);
      CREATE TABLE IF NOT EXISTS billing_invoices (id TEXT PRIMARY KEY,user TEXT NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS billing_invoices_user ON billing_invoices(user,created DESC);
      CREATE TABLE IF NOT EXISTS billing_credits (user TEXT PRIMARY KEY,available INTEGER NOT NULL DEFAULT 0,held INTEGER NOT NULL DEFAULT 0,used INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS billing_order_usage (id TEXT PRIMARY KEY,user TEXT NOT NULL,state TEXT NOT NULL,body TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS billing_payments (reference_digest TEXT PRIMARY KEY,invoice_id TEXT NOT NULL UNIQUE,user TEXT NOT NULL);
    `);
    // Migrate legacy notices transactionally; preserve the routing prefix without exposing the body.
    this.transaction(() => {
      for (const row of this.db.prepare("SELECT id,text FROM outbox").all()) {
        if (
          !row.text.startsWith("enc:v1:") &&
          !row.text.startsWith("Jumia feed enc:v1:")
        )
          this.db
            .prepare("UPDATE outbox SET text=? WHERE id=?")
            .run(this.encodeNotice(row.text), row.id);
      }
    });
    this.lease = randomBytes(16).toString("hex");
  }
  seal(text) {
    const iv = randomBytes(12),
      c = createCipheriv("aes-256-gcm", this.key, iv);
    return Buffer.concat([
      iv,
      c.update(text, "utf8"),
      c.final(),
      c.getAuthTag(),
    ]).toString("base64");
  }
  unseal(value) {
    const b = Buffer.from(value, "base64"),
      d = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(-16));
    return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString(
      "utf8",
    );
  }
  get(k) {
    const r = this.db.prepare("SELECT v FROM kv WHERE k=?").get(k);
    return r ? JSON.parse(this.unseal(r.v)) : undefined;
  }
  set(k, value) {
    this.db
      .prepare(
        "INSERT INTO kv VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
      )
      .run(k, this.seal(JSON.stringify(value)));
  }
  remove(k) {
    this.db.prepare("DELETE FROM kv WHERE k=?").run(k);
  }
  transaction(fn) {
    if (fn.constructor.name === "AsyncFunction") throw new Error("Transactions require synchronous callbacks");
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  acquire() {
    return this.transaction(() => {
      const r = this.db.prepare("SELECT * FROM lease WHERE id=1").get();
      if (r && r.owner !== this.lease && r.expires > Date.now()) return false;
      this.db
        .prepare(
          "INSERT INTO lease VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires=excluded.expires",
        )
        .run(this.lease, Date.now() + 60000);
      return true;
    });
  }
  heartbeat() {
    return (
      this.db
        .prepare("UPDATE lease SET expires=? WHERE id=1 AND owner=?")
        .run(Date.now() + 60000, this.lease).changes === 1
    );
  }
  release() {
    this.db.prepare("DELETE FROM lease WHERE owner=?").run(this.lease);
  }
  acceptMessage(id) {
    this.db
      .prepare("DELETE FROM messages WHERE at<?")
      .run(Date.now() - 7 * 86400000);
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO messages VALUES (?,?)")
        .run(id, Date.now()).changes === 1
    );
  }
  encodeNotice(text) {
    return (
      (text.startsWith("Jumia feed ") ? "Jumia feed " : "") +
      "enc:v1:" +
      this.seal(text)
    );
  }
  decodeNotice(row) {
    if (!row) return row;
    const encoded = row.text.replace(/^Jumia feed /, "");
    return {
      ...row,
      text: encoded.startsWith("enc:v1:")
        ? this.unseal(encoded.slice(7))
        : row.text,
    };
  }
  enqueue(text) {
    this.db
      .prepare("INSERT INTO outbox(text) VALUES (?)")
      .run(this.encodeNotice(text));
  }
  nextNotice() {
    return this.decodeNotice(
      this.db.prepare("SELECT * FROM outbox ORDER BY id LIMIT 1").get(),
    );
  }
  ack(id) {
    this.db.prepare("DELETE FROM outbox WHERE id=?").run(id);
  }
  observe(order, fingerprint, text) {
    return this.transaction(() => {
      const previous = this.db
        .prepare("SELECT fingerprint FROM seen WHERE id=?")
        .get(order.id);
      if (previous?.fingerprint === fingerprint) return false;
      this.db
        .prepare(
          "INSERT INTO seen VALUES (?,?) ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint",
        )
        .run(order.id, fingerprint);
      this.enqueue(text);
      return true;
    });
  }
  stage(owner, body, now = Date.now()) {
    this.db.prepare("DELETE FROM actions WHERE expires<?").run(now);
    const code = randomBytes(6).toString("hex");
    this.db
      .prepare("INSERT INTO actions VALUES (?,?,?,?)")
      .run(code, owner, this.seal(JSON.stringify(body)), now + 120000);
    return code;
  }
  consume(owner, code, now = Date.now()) {
    return this.transaction(() => {
      const r = this.db
        .prepare("SELECT * FROM actions WHERE code=? AND owner=?")
        .get(code, owner);
      if (!r || r.expires < now)
        throw new Error(
          "Confirmation missing, expired, or belongs to another owner",
        );
      this.db.prepare("DELETE FROM actions WHERE code=?").run(code);
      return JSON.parse(this.unseal(r.body));
    });
  }
  allowRequest(user, limit = 40, windowMs = 60000, now = Date.now()) {
    return this.transaction(() => {
      this.db.prepare("DELETE FROM rate_windows WHERE expires<=?").run(now);
      const row = this.db
        .prepare("SELECT count FROM rate_windows WHERE id=?")
        .get(user);
      if (row?.count >= limit) return false;
      this.db
        .prepare(
          "INSERT INTO rate_windows VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET count=count+1",
        )
        .run(user, now + windowMs);
      return true;
    });
  }
  audit(event) {
    return this.transaction(() => {
      const body = this.seal(JSON.stringify(event));
      const previous =
        this.db
          .prepare("SELECT digest FROM audit_events ORDER BY id DESC LIMIT 1")
          .get()?.digest ||
        this.get("auditCheckpoint")?.digest ||
        "";
      const digest = createHmac("sha256", this.key)
        .update(previous + ":" + body)
        .digest("hex");
      this.db
        .prepare(
          "INSERT INTO audit_events(body,previous,digest) VALUES (?,?,?)",
        )
        .run(body, previous, digest);
    });
  }
  verifyAudit(database = this.db) {
    const checkpoint = database
      .prepare("SELECT v FROM kv WHERE k='auditCheckpoint'")
      .get();
    let previous = checkpoint
      ? JSON.parse(this.unseal(checkpoint.v)).digest
      : "";
    for (const row of database
      .prepare("SELECT * FROM audit_events ORDER BY id")
      .iterate()) {
      if (
        row.previous !== previous ||
        createHmac("sha256", this.key)
          .update(previous + ":" + row.body)
          .digest("hex") !== row.digest
      )
        return false;
      previous = row.digest;
    }
    return true;
  }
  queueNotification(id, tenant, payload, now = Date.now()) {
    return this.transaction(() => {
    const added = (
      this.db
        .prepare(
          "INSERT OR IGNORE INTO notifications(id,tenant,payload,available,created) VALUES (?,?,?,?,?)",
        )
        .run(id, tenant, this.seal(JSON.stringify(payload)), now, now)
        .changes === 1
    );
    if (added && payload.owner) this.trackAlert('whatsapp:' + id, tenant, payload.owner, 'WhatsApp', payload.orderNumber, now, payload.billing);
    return added;
    });
  }
  trackAlert(id, tenant, owner, channel, orderNumber, now = Date.now(), billing) {
    this.db.prepare('INSERT OR IGNORE INTO alert_deliveries(id,tenant,owner,channel,body,state,created,updated) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, tenant, owner, channel, this.seal(JSON.stringify({ orderNumber: String(orderNumber || 'Order update').slice(0,80), ...(billing ? {billing} : {}) })), 'pending', now, now);
  }
  updateAlert(id, state, code = null) {
    this.db.prepare('UPDATE alert_deliveries SET state=?,updated=?,attempts=attempts+1,code=? WHERE id=?')
      .run(state, Date.now(), code, id);
  }
  alertHistory(owner, limit = 20, offset = 0) {
    const tenants = (this.get('sellerMembership:' + owner) || []).map(key => this.get(key)).filter(shop => shop?.owner === owner).map(shop => shop.id);
    if (!tenants.length) return [];
    return this.db.prepare('SELECT * FROM alert_deliveries WHERE owner=? AND tenant IN (' + tenants.map(() => '?').join(',') + ') ORDER BY updated DESC,id DESC LIMIT ? OFFSET ?')
      .all(owner, ...tenants, limit, offset).flatMap(row => {
        const shop = this.get('sellerShop:' + row.tenant);
        if (shop?.owner !== owner || !(this.get('sellerMembership:' + owner) || []).includes('sellerShop:' + row.tenant)) return [];
        try { return [{ ...row, ...JSON.parse(this.unseal(row.body)), shopName: shop.name }]; }
        catch { return []; }
      });
  }
  queueOrderReply(body, tenant, owner, orderNumber, billing) {
    return this.transaction(() => {
      const id = this.replyQueued(body);
      this.trackAlert('telegram:' + id, tenant, owner, 'Telegram', orderNumber, Date.now(), billing);
      return id;
    });
  }
  orderReplyAuthorized(id, recipient) {
    const alert = this.db.prepare('SELECT tenant,owner FROM alert_deliveries WHERE id=?').get('telegram:' + id);
    if (!alert) return true; // Existing commands and pre-update replies keep their current routing.
    return alert.owner === String(recipient) && this.get('sellerShop:' + alert.tenant)?.owner === alert.owner &&
      (this.get('sellerMembership:' + alert.owner) || []).includes('sellerShop:' + alert.tenant);
  }
  cancelOrderReply(id) {
    this.transaction(() => {
      this.updateAlert('telegram:' + id, 'cancelled');
      this.db.prepare('DELETE FROM telegram_replies WHERE id=?').run(id);
    });
  }
  dueNotifications(now = Date.now(), limit = 20) {
    return this.db
      .prepare(
        "SELECT * FROM notifications WHERE state='pending' AND available<=? ORDER BY available,created LIMIT ?",
      )
      .all(now, limit)
      .flatMap((row) => {
        try {
          return [{ ...row, payload: JSON.parse(this.unseal(row.payload)) }];
        } catch {
          this.db
            .prepare(
              "UPDATE notifications SET state='dead',last_code='CORRUPT_PAYLOAD' WHERE id=?",
            )
            .run(row.id);
          this.updateAlert('whatsapp:' + row.id, 'dead', 'CORRUPT_PAYLOAD');
          return [];
        }
      });
  }
  completeNotification(id, state = "sent") {
    if (!["sent", "cancelled"].includes(state))
      throw Error("Invalid delivery state");
    this.transaction(() => { this.db
      .prepare("UPDATE notifications SET state=? WHERE id=?")
      .run(state, id);
    this.updateAlert('whatsapp:' + id, state); });
  }
  failNotification(id, code, now = Date.now()) {
    const row = this.db
      .prepare("SELECT attempts FROM notifications WHERE id=?")
      .get(id);
    if (!row) return;
    const attempts = row.attempts + 1;
    this.transaction(() => {
    this.db
      .prepare(
        "UPDATE notifications SET attempts=?,state=?,available=?,last_code=? WHERE id=?",
      )
      .run(
        attempts,
        attempts >= 12 ? "dead" : "pending",
        now + Math.min(3600000, 5000 * 2 ** Math.min(attempts, 10)),
        /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : "UnknownError",
        id,
      );
    this.updateAlert('whatsapp:' + id, attempts >= 12 ? 'dead' : 'pending', /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'UnknownError');
    });
  }
  operationalBacklog(now = Date.now()) {
    const notice = this.db
      .prepare(
        "SELECT COUNT(*) AS count,MIN(created) AS oldest FROM notifications WHERE state='pending'",
      )
      .get();
    const replies = this.db
      .prepare(
        "SELECT COUNT(*) AS count,MIN(created) AS oldest FROM telegram_replies WHERE state='pending'",
      )
      .get();
    const review = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM write_operations WHERE state IN ('attempted','uncertain')",
      )
      .get().count;
    return {
      notices: {
        count: notice.count,
        oldestSeconds: notice.oldest
          ? Math.floor((now - notice.oldest) / 1000)
          : 0,
      },
      replies: {
        count: replies.count,
        oldestSeconds: replies.oldest
          ? Math.floor((now - replies.oldest) / 1000)
          : 0,
      },
      unconfirmedWrites: review,
    };
  }
  notificationStats() {
    return Object.fromEntries(
      this.db
        .prepare(
          "SELECT state,COUNT(*) AS count FROM notifications GROUP BY state",
        )
        .all()
        .map((row) => [row.state, row.count]),
    );
  }
  receiveUpdate(update, tenant) {
    return this.transaction(() => {
      const added =
        this.db
          .prepare(
            "INSERT OR IGNORE INTO telegram_jobs VALUES (?,?,?,'pending',?)",
          )
          .run(
            update.update_id,
            tenant,
            this.seal(JSON.stringify(update)),
            Date.now(),
          ).changes === 1;
      this.set(
        "telegramOffset",
        Math.max(this.get("telegramOffset") || 0, update.update_id + 1),
      );
      return added;
    });
  }
  updateState(id, state) {
    this.db
      .prepare("UPDATE telegram_jobs SET state=? WHERE id=?")
      .run(state, id);
  }
  replyQueued(body) {
    return Number(
      this.db
        .prepare(
          "INSERT INTO telegram_replies(tenant,body,available,created) VALUES (?,?,?,?)",
        )
        .run(
          String(body.chat_id),
          this.seal(JSON.stringify(body)),
          Date.now(),
          Date.now(),
        ).lastInsertRowid,
    );
  }
  pendingReplies(now = Date.now()) {
    return this.db
      .prepare(
        "SELECT r.* FROM telegram_replies r WHERE r.state='pending' AND r.available<=? AND r.id=(SELECT MIN(id) FROM telegram_replies WHERE tenant=r.tenant AND state='pending') ORDER BY r.id LIMIT 20",
      )
      .all(now)
      .flatMap((row) => {
        try {
          return [{ ...row, body: JSON.parse(this.unseal(row.body)) }];
        } catch {
          this.db
            .prepare("UPDATE telegram_replies SET state='dead' WHERE id=?")
            .run(row.id);
          this.updateAlert('telegram:' + row.id, 'dead', 'CORRUPT_PAYLOAD');
          return [];
        }
      });
  }
  replyDone(id) {
    this.transaction(() => {
      this.updateAlert('telegram:' + id, 'sent');
      this.db.prepare("DELETE FROM telegram_replies WHERE id=?").run(id);
    });
  }
  replyFailed(id, status, now = Date.now()) {
    const row=this.db.prepare('SELECT attempts FROM telegram_replies WHERE id=?').get(id);
    if(!row)return;
    const attempts=row.attempts+1;
    // Invalid payload/destination errors cannot heal by resending the same body.
    const permanent=Number.isInteger(status)&&status>=400&&status<500&&![408,409,425,429].includes(status);
    const state=permanent||attempts>=12?'dead':'pending';
    this.transaction(()=>{
      this.db.prepare('UPDATE telegram_replies SET attempts=?,available=?,state=? WHERE id=?')
        .run(attempts,now+Math.min(3600000,30000*2**Math.min(attempts-1,7)),state,id);
      this.updateAlert('telegram:'+id,state,Number.isInteger(status)?'HTTP_'+status:'NetworkError');
    });
  }
  beginWrite(event) {
    const id = randomBytes(16).toString("hex");
    this.db
      .prepare("INSERT INTO write_operations VALUES (?,?,'attempted',?)")
      .run(id, this.seal(JSON.stringify(event)), Date.now());
    return id;
  }
  endWrite(id, state, result) {
    const row = this.db
      .prepare("SELECT body FROM write_operations WHERE id=?")
      .get(id);
    if (row)
      this.db
        .prepare("UPDATE write_operations SET state=?,body=? WHERE id=?")
        .run(
          state,
          this.seal(
            JSON.stringify({ ...JSON.parse(this.unseal(row.body)), result }),
          ),
          id,
        );
  }
  prune(now = Date.now()) {
    this.transaction(() => {
      this.db.prepare("DELETE FROM alert_deliveries WHERE updated<? AND state IN ('sent','cancelled')").run(now - 30 * 86400000);
      this.db
        .prepare(
          "DELETE FROM notifications WHERE state IN ('sent','cancelled') AND created<?",
        )
        .run(now - 30 * 86400000);
      let checkpoint;
      for (const row of this.db
        .prepare("SELECT id,body,digest FROM audit_events ORDER BY id")
        .iterate()) {
        const at = JSON.parse(this.unseal(row.body)).at;
        if (!at || at >= now - 180 * 86400000) break;
        checkpoint = row;
      }
      if (checkpoint) {
        this.set("auditCheckpoint", {
          id: checkpoint.id,
          digest: checkpoint.digest,
          at: now,
        });
        this.db
          .prepare("DELETE FROM audit_events WHERE id<=?")
          .run(checkpoint.id);
      }
      this.db
        .prepare(
          "DELETE FROM write_operations WHERE state IN ('accepted','tracked','reviewed') AND created<?",
        )
        .run(now - 90 * 86400000);
      this.db
        .prepare("DELETE FROM telegram_jobs WHERE state='review' AND created<?")
        .run(now - 30 * 86400000);
      this.db
        .prepare("DELETE FROM telegram_replies WHERE created<?")
        .run(now - 30 * 86400000);
      this.db
        .prepare("DELETE FROM telegram_jobs WHERE state='done' AND created<?")
        .run(now - 7 * 86400000);
      for (const { k } of this.db
        .prepare(
          "SELECT k FROM kv WHERE k LIKE 'productDraft:%' OR k LIKE 'shipment:%' OR k LIKE 'shipmentEvent:%' OR k LIKE 'cancelledAlert:%' OR k LIKE 'staffInvite:%' OR k LIKE 'freePilotInvite:%' OR k LIKE 'onboarding:%' OR k LIKE 'billingReceiptFlow:%' OR k LIKE 'bulk:%'",
        )
        .all()) {
        const value = this.get(k),
          last = value.history?.at(-1)?.at;
        if ((k.startsWith("bulk:") && value.phase==="completed" && value.finishedAt<now-30*86400000) || (value.expires < now && !["running","completed"].includes(value.phase)) || (last && last < now - 180 * 86400000) || (/^(shipmentEvent|cancelledAlert):/.test(k)&&value.at<now-180*86400000))
          this.remove(k);
      }
    });
  }
  close() {
    this.db.close();
  }
}

