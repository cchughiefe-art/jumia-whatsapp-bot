import {restoreRecoveryBundle} from './recovery-bundle.js';
import {readFile} from 'node:fs/promises';
import { unsealSnapshot } from "./backup-transport.js";
import { backup, DatabaseSync } from "node:sqlite";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { Store } from "./store.js";

const [mode, argument, extra] = process.argv.slice(2);
if (!["backup", "restore"].includes(mode) || !argument || extra) {
  console.error(
    "Usage: node --env-file-if-exists=.env src/recovery.js backup BACKUP_PARENT | restore BACKUP_FILE",
  );
  process.exit(2);
}
const key = process.env.DATA_KEY || "";
if (Buffer.from(key, "base64").length !== 32)
  throw new Error("The original DATA_KEY is required");
const liveDir = resolve(process.env.DATA_DIR || "./data");
const parent =
  mode === "backup"
    ? resolve(argument)
    : resolve(process.env.RESTORE_PARENT || ".");
await mkdir(parent, { recursive: true, mode: 0o700 });
const destination = await mkdtemp(
  join(parent, mode === "backup" ? "jumia-backup-" : "jumia-restored-"),
);
if(mode==='restore'&&argument.endsWith('.recovery.enc')){
  const recovered=await restoreRecoveryBundle(await readFile(resolve(argument)),Buffer.from(key,'base64'),parent);
  await rm(destination,{recursive:true,force:true});
  console.log('Verified restore directory: '+recovered.directory);process.exit(0);
}
const database = join(destination, "bot.db");
try {
  const encrypted = mode === "restore" && argument.endsWith(".sealed");
  const sourcePath = encrypted
    ? join(destination, ".source.db")
    : mode === "backup"
      ? join(liveDir, "bot.db")
      : resolve(argument);
  if (encrypted)
    await unsealSnapshot(
      resolve(argument),
      sourcePath,
      Buffer.from(key, "base64"),
    );
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    await backup(source, database);
  } finally {
    source.close();
    if (encrypted) await rm(sourcePath, { force: true });
  }
  await chmod(database, 0o600);

  const recovered = new Store(destination, key, { snapshot: true });
  try {
    const checks = recovered.db.prepare("PRAGMA integrity_check").all();
    if (checks.length !== 1 || checks[0].integrity_check !== "ok")
      throw new Error("SQLite integrity check failed");
    for (const { k } of recovered.db.prepare("SELECT k FROM kv").iterate())
      recovered.get(k);
    for (const row of recovered.db
      .prepare("SELECT payload FROM notifications")
      .iterate())
      JSON.parse(recovered.unseal(row.payload));
    for (const row of recovered.db
      .prepare("SELECT id,text FROM outbox")
      .iterate())
      recovered.decodeNotice(row);
    for (const table of [
      "telegram_jobs",
      "telegram_replies",
      "write_operations",
      "alert_deliveries",
      "billing_invoices",
      "billing_order_usage",
    ])
      for (const row of recovered.db
        .prepare("SELECT body FROM " + table)
        .iterate())
        JSON.parse(recovered.unseal(row.body));
    if (!recovered.verifyAudit())
      throw new Error("Audit integrity check failed");
    if (mode === "restore")
      recovered.db.exec("DELETE FROM lease; DELETE FROM actions;");
  } finally {
    recovered.close();
  }
  console.log(
    mode === "backup"
      ? "Verified backup: " + database
      : "Verified restore directory: " + destination,
  );
} catch (error) {
  await rm(destination, { recursive: true, force: true });
  throw error;
}

