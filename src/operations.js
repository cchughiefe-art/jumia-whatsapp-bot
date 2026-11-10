import { backup, DatabaseSync } from "node:sqlite";
import { chmod, mkdir, readdir, rm, rename } from "node:fs/promises";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";

// Only explicitly safe identifiers may reach diagnostics. Never accept error messages or request bodies.
export function failureCode(error) {
  if (Number.isInteger(error?.status)) return "HTTP_" + error.status;
  const value =
    error?.cause?.code || error?.code || error?.name || "UnknownError";
  return /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : "UnknownError";
}
export class Operations {
  constructor(store, { now = () => Date.now() } = {}) {
    this.store = store;
    this.now = now;
    this.started = now();
    this.signals = new Map();
  }
  success(name) {
    const prior = this.signals.get(name);
    this.signals.set(name, {
      lastSuccess: this.now(),
      failures: 0,
      totalFailures: prior?.totalFailures || 0,
    });
  }
  fail(name, error) {
    const prior = this.signals.get(name) || {};
    this.signals.set(name, {
      ...prior,
      failures: (prior.failures || 0) + 1,
      totalFailures: (prior.totalFailures || 0) + 1,
      code: failureCode(error),
      lastFailure: this.now(),
    });
  }
  snapshot() {
    return {
      health: this.health?.(),
      release: process.env.APP_RELEASE_SHA || "local",
      uptimeSeconds: Math.floor((this.now() - this.started) / 1000),
      dependencies: Object.fromEntries(this.signals),
      notifications: this.store.notificationStats(),
      backlog: this.store.operationalBacklog(),
      backup: this.store.get("operations:lastBackup") || null,
      remoteBackup: this.store.get("operations:remoteBackup") || null,
    };
  }
}
export function authorizeOperations(header, token) {
  if (
    typeof token !== "string" ||
    token.length < 32 ||
    typeof header !== "string"
  )
    return false;
  const expected = Buffer.from("Bearer " + token),
    actual = Buffer.from(header);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
export async function verifiedBackup(
  store,
  directory,
  { retain = 14, now = Date.now() } = {},
) {
  if (!Number.isInteger(retain) || retain < 1 || retain > 365)
    throw Error("Backup retention must be 1–365");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const name = "bot-" + now + "-" + process.pid + ".db";
  const temporary = join(directory, name + ".partial"),
    final = join(directory, name);
  try {
    await backup(store.db, temporary);
    await chmod(temporary, 0o600);
    const check = new DatabaseSync(temporary, { readOnly: true });
    try {
      const result = check.prepare("PRAGMA integrity_check").all();
      if (result.length !== 1 || result[0].integrity_check !== "ok")
        throw Error("Backup integrity check failed");
      for (const row of check.prepare("SELECT id,text FROM outbox").iterate())
        store.decodeNotice(row);
      // Check encrypted content too, including the durable delivery queue and audit history.
      for (const row of check.prepare("SELECT v FROM kv").iterate())
        JSON.parse(store.unseal(row.v));
      for (const row of check
        .prepare("SELECT payload FROM notifications")
        .iterate())
        JSON.parse(store.unseal(row.payload));
      for (const table of [
        "telegram_jobs",
        "telegram_replies",
        "write_operations",
        "alert_deliveries",
        "billing_invoices",
        "billing_order_usage",
      ])
        for (const row of check.prepare("SELECT body FROM " + table).iterate())
          JSON.parse(store.unseal(row.body));
      for (const row of check
        .prepare("SELECT body FROM audit_events")
        .iterate())
        JSON.parse(store.unseal(row.body));
      if (!store.verifyAudit(check))
        throw Error("Audit integrity check failed");
    } finally {
      check.close();
    }
    await rename(temporary, final);
    store.set("operations:lastBackup", { at: now, verified: true });
    const files = (await readdir(directory))
      .filter((n) => /^bot-\d+-\d+\.db$/.test(n))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const old of files.slice(retain)) { await rm(join(directory, old)); await rm(join(directory,old+'.recovery.enc'),{force:true}); }
    await rm(temporary+'-wal',{force:true});await rm(temporary+'-shm',{force:true});
    return final;
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export function operationsHandler({ operations, token, status }) {
  return (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    if (req.method !== "GET") {
      res.writeHead(405);
      return res.end("{}");
    }
    const state = status();
    if (req.url === "/livez") {
      res.writeHead(state.live ? 200 : 503);
      return res.end(JSON.stringify({ ok: state.live }));
    }
    if (req.url === "/ops") {
      if (!authorizeOperations(req.headers.authorization, token)) {
        res.writeHead(401);
        return res.end("{}");
      }
      res.writeHead(200);
      return res.end(JSON.stringify(operations.snapshot()));
    }
    if (!["/healthz", "/readyz"].includes(req.url)) {
      res.writeHead(404);
      return res.end("{}");
    }
    const ok=req.url==="/readyz"?state.ready:(state.healthy??state.ready);
    res.writeHead(ok ? 200 : 503);
    res.end(
      JSON.stringify({
        ok: Boolean(ok),
        issues: state.issues || [],
        release: process.env.APP_RELEASE_SHA || "local",
        whatsapp: state.whatsapp,
        lastOrderCheck: state.lastOrderCheck,
      }),
    );
  };
}

