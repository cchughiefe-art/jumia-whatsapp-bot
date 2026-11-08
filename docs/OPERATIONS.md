# Version 2 supersedes the runtime details below

For the current worker, database schema, upgrade, retention and recovery rules, read [REBUILD-V2.md](REBUILD-V2.md). The earlier hardening notes below describe the v1 baseline.

# SaaS operations and production acceptance

This release hardens the existing Telegram SaaS. It is **not a certification of enterprise readiness**. It runs one bot worker against one SQLite database and one WhatsApp sending session. Do not launch replicas against copies of the same database/session. High availability and horizontal scaling require a separate architecture and rollout.

## Implemented controls

- Existing owner/staff membership checks, shop-scoped clients, encrypted rotated OAuth tokens, one-use confirmations and fresh-state checks remain in force.
- Per-Telegram-user quota: 40 incoming private-chat requests per 60 seconds, persisted in SQLite. Over-limit credential messages are still submitted for deletion. Telegram receives credentials before the bot can delete them; deletion cannot guarantee removal from Telegram infrastructure or other clients.
- Connected-shop alerts are discovered independently of WhatsApp availability. An encrypted durable alert and its deduplication marker are committed together before advancing the cursor.
- Before each alert send, recheck current shop ownership and verified destination. Cancel stale alerts after disconnects, owner changes or destination changes. One failed delivery does not stop other due alerts in that batch.
- Twelve delivery failures move a connected-shop text alert to `dead`. Retry backoff grows to one hour. Image delivery remains a separate bounded best-effort queue. Order scans still use the existing seven-day catch-up window; a longer outage needs explicit reconciliation.
- WhatsApp delivery is **at least once**, not exactly once. A crash after the remote service accepts a send but before local acknowledgement can duplicate the alert. Dead-alert replay can also duplicate messages whose remote acceptance was uncertain.
- Legacy order/feed notice bodies are migrated to AES-GCM encryption while their routing class remains visible. SQLite uses FULL synchronous mode. Older WAL pages, existing backups and disk snapshots may still contain pre-migration plaintext; use encrypted disks and restricted storage.
- Audit events record seller activity and external write attempts/results without OAuth tokens or request bodies. Events are encrypted and chained using HMAC. This detects modification within the retained chain; a privileged host operator can truncate an entire tail or access the key. External immutable anchoring is not configured.
- Jumia writes are not automatically retried after network timeouts. An unconfirmed result needs remote-state reconciliation before resubmission. API requests inherit shutdown cancellation. Telegram `retry_after` responses delay subsequent Telegram API calls.
- Daily online SQLite backups are integrity checked, decrypted with the current key, and audit-verified before being published. Keep 14 snapshots. Failed backups retry after an hour. The default destination is `DATA_DIR/backups`.
- Updated updater code stages and tests a release before publishing it. Installer/test subprocesses receive a minimal environment, without application credentials. Existing startup-crash rollback remains. This is not a canary rollout or a full live integration test.
- Docker configuration drops Linux capabilities, uses a read-only root filesystem, restricts temporary storage and checks local process liveness. Data remains on its writable volume.

## Server configuration

1. Retain the current `DATA_KEY` separately from the database, with restricted access. Never regenerate it during an upgrade.
2. Set `BACKUP_DIR` to a mounted persistent destination, ideally separate from the application volume. If unset, local snapshots are created automatically. Configure **off-host replication** separately; local snapshots do not survive loss of the host/disk.
3. Generate a random `OPERATIONS_TOKEN` of at least 32 characters. Set it in the server environment. Keep `HEALTH_HOST=127.0.0.1`; if exposing operational routes, use a private network or authenticated TLS proxy.
4. Deploy current `src/` and dependencies normally. The root `auto-update.mjs` supervisor does not replace itself: install the updated root supervisor file and restart it once to enable its new pre-release test gate. Its existing version will still deploy the new application code.
5. Verify `/livez`, `/readyz` and authenticated `/ops` after deployment. Confirm `operations:lastBackup` exists after a completed poll cycle. Observe a real order and reconcile against Vendor Center.

The runtime records backup time and component failures, but does not itself send incidents to an external on-call system. Connect your monitoring service to `/ops` and page on growing failures, `dead > 0`, or a backup older than 26 hours. Do not put bearer tokens in URLs or share diagnostic output publicly.

## Health endpoints

| Endpoint | Purpose | Access |
|---|---|---|
| `GET /livez` | Process running and not stopping | Bound to HEALTH_HOST |
| `GET /healthz`, `GET /readyz` | Legacy owner order polling fresh and WhatsApp online | Bound to HEALTH_HOST |
| `GET /ops` | Component timestamps/failure counts, queue state counts, last verified backup | Exact bearer OPERATIONS_TOKEN required |

Readiness currently reflects the platform owner's integration, not every seller's OAuth health. A seller can require reconnection while the platform is ready. Operational diagnostics exclude error message bodies, phone numbers, order IDs and credentials. Do not use `/livez` alone as an availability SLA.

## Recovery procedures

- Order discovery reconciles recent created orders separately from updated-date windows every five minutes, and recovers both Pending and Ready to Ship orders. Each query can fail independently without blocking notices found by another query; discovery cursors advance only after all queries and item lookups succeed. Telegram and WhatsApp keep independent deduplication and durable queues.
- In the bot's private Telegram chat, `/alert_status` shows only the sender's owned shops: scan timestamps in Lagos time, rows checked, safe failure codes, linked destination state and pending/dead WhatsApp queue counts. The console reports queue counts and transport acceptance without order IDs or destination numbers. Acceptance is not proof that the recipient read the message.

- Manual backup: `npm run backup -- /secure/backup-parent`.
- Restore drill: set `RESTORE_PARENT` to a private directory, then `npm run restore -- /path/to/snapshot.db`. It creates a **new** directory and does not overwrite the live database. Restores clear process leases and staged confirmation actions, and retain queued deliveries.
- To promote a restore: stop the bot, verify no other instance is running, preserve the current database/session, point DATA_DIR at the verified restore directory, then start once and reconcile orders against Jumia before accepting writes. Never remove an active lease just to run a second worker.
- Inspect alert queue counts: `npm run queue -- status`.
- After fixing the underlying delivery issue, retry dead alerts for one shop: `npm run queue -- retry SHOP_UUID`. Destination and owner are rechecked. This command requires server access and the DATA_KEY; it does not expose alert payloads.
- Retain the original deployment and a pre-upgrade backup. **Do not run a pre-encryption release against this migrated database**: old code cannot decode encrypted notices. Roll back code and database together during a maintenance window, then reconcile any writes/orders since that snapshot. Blind database rollback can lose acknowledged work.

## Evidence from automated tests

The suite exercises actual encrypted SQLite storage and application handlers with mocked Telegram/Jumia/WhatsApp transports: seller isolation, staff restrictions, callbacks, product drafts, packing, image queues, persisted alerts during outages, recipient changes, per-shop delivery failure isolation, quota persistence, audit tampering, backup/restore and updater rejection. A 100-tenant / 2,000-alert storage workload checks deduplication and quota isolation. This is not an end-to-end throughput benchmark or an external API contract guarantee.

## Required production acceptance before an enterprise claim

- Live two-seller onboarding, credential rotation, one-shop and multi-shop routing; verify no cross-account access, including revoked staff and old buttons.
- Real order-to-packing-to-ready-to-ship-to-label test and Vendor Center reconciliation. Real product create/update/QC and stock writes.
- WhatsApp reconnect and destination-change drills, Telegram flood limits, upstream outages, forced process termination and safe replay; measure lag and duplicates.
- Off-host encrypted backups with a restore on a fresh server. Measure recovery point and recovery time; the unverified daily-backup target is up to 24 hours of data loss, not a contractual RPO.
- Expected-volume soak/load tests, disk-full and storage corruption drills, supported dependency/runtime review, independent security assessment.
- External alerting and incident response ownership; privacy policy, seller consent, retention/deletion rules, support and service-level terms. Secrets entered into Telegram must be disclosed honestly.
- For high-availability contracts: shared transactional storage, coordinated workers, redundant infrastructure, tested failover and a WhatsApp transport strategy. This single-worker deployment does not provide those guarantees.

No production server, vendor write or live WhatsApp send is exercised by the automated test suite. Do not mark these acceptance items passed based on unit/integration checks.

References: Node 24 SQLite online backup documentation https://nodejs.org/docs/latest-v24.x/api/sqlite.html#sqlitebackupsourceDb-path-options and Telegram ResponseParameters https://core.telegram.org/bots/api#responseparameters.
