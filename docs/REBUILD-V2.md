# Version 2: runtime and recovery rebuild

This release replaces the serial Telegram dispatcher and serial background tick. It preserves seller-facing catalog, order, packing and label features while changing the service's execution, storage and recovery model.

## Runtime boundaries

| Component | Responsibility |
|---|---|
| runtime.js / TenantExecutor | Up to four concurrent seller jobs; strict ordering within one seller; bounded pending capacity |
| runtime.js / Supervisor | Independent non-overlapping clocks for discovery, delivery, feeds, tracking, stock watches, seller tools, backups and retention |
| store.js / telegram_jobs | Encrypted durable intake, duplicate prevention and polling offset in one transaction |
| store.js / telegram_replies | Encrypted durable text responses; per-chat ordering, separate-chat delivery and retry; blocked recipients quarantined |
| orders.js | Normalizes single shop IDs, shop-ID arrays and missing/mixed summary statuses using shop-verified items |
| write_operations | Encrypted intent and result ledger; accepted feed references recovered after a crash; uncertain operations reviewed without blind replay |
| privacy.js | Account-level live-data erasure, distinct from disconnect |
| backup-transport.js | AES-GCM snapshot envelope, optional HTTPS PUT upload and encrypted snapshot restore |
| release.json / supervisor | Database-reader compatibility, pre-switch snapshot, exact-release readiness and fail-closed unsafe rollback |

Credential messages are deleted before entering a worker. Their original text is not stored in the durable inbox; only a redacted marker is persisted. If the process dies before processing one, setup must be restarted. Deletion must be confirmed. Telegram receives the original message before any deletion, and no claim is made about Telegram's infrastructure or other clients.

## Recovery semantics

- A received update is persisted before the next offset is acknowledged.
- Text responses are persisted before attempting delivery. A failed send can retry the response without executing the action again.
- Jobs interrupted while running are marked for review rather than replayed automatically; they might have submitted a Jumia write. Pending non-credential jobs resume after restart. Old in-memory buttons can expire and need Dashboard reopened.
- Every Jumia mutation receives an encrypted ledger entry before its network call. A saved accepted feed reference is recovered into normal feed monitoring if the process died before its workflow saved that reference. No second write is sent by recovery.
- Settings → Operations needing review shows attempted/uncertain operations. Product readbacks and known feed IDs can be inspected. The owner can mark an operation reviewed; this records a local decision, not a remote write or proof of causation.
- Outgoing WhatsApp notices and Telegram text responses are at least once. Crashes after remote acceptance and before local acknowledgement can duplicate messages. Exactly-once remote delivery is not claimed.
- Photos and PDF delivery remain bounded, retryable user workflows rather than the durable Telegram text-response queue. Previously sent documents cannot be recalled after revocation; cached copies cannot be re-downloaded once access is removed.

## Authorization and order correctness

- Saved label PDFs carry shop identity. Every cached-document action checks current shop access; staff removal/disconnect invalidates affected caches. Pre-v2 unscoped cached entries are discarded on access.
- Shop-scoped Jumia clients check authorization again inside the request queue immediately before sending. Revoking staff while their request waits prevents that request from being sent. A request already accepted remotely cannot be undone by revocation.
- Order list filtering supports documented `shopIds` arrays and absent order-level statuses. Missing identity/status is resolved through scoped items; foreign or unverifiable items are rejected. Errors do not masquerade as an empty list.
- All status queues use an 89-day updated-date window, including Pending and Ready to ship. All recent orders keeps its seven-day creation window. Lists paginate ten orders and expose Refresh orders.
- Connected-shop discovery catches up from its stored cursor for up to 89 days. Gaps beyond that window generate a reconciliation warning instead of silently claiming complete recovery. Discovery batches rotate across up to twenty shops, with four seller slots, and delivery has its own service clock.

## Live-data retention

- Sent/cancelled WhatsApp notices: 30 days. Dead/unconfirmed alerts remain for operator investigation/replay.
- Completed Telegram intake jobs: seven days; interrupted-review jobs: 30 days.
- Telegram response records: deleted on delivery, otherwise at most 30 days.
- Accepted/tracked/reviewed operation payloads: 90 days. Unconfirmed operation records remain until reviewed or account deletion.
- Expired product drafts/staff invitations are purged; shipment observation records expire after 180 days without observation.
- Security audit events: 180-day prefix retention with an encrypted checkpoint so the remaining HMAC chain can be verified. This is not externally immutable anchoring.
- Automatic local backups: latest fourteen snapshots. Account deletion does not rewrite historical snapshots; snapshots expire under that retention policy. Off-host object retention/versioning must be configured at the destination.

Privacy → Delete my live bot account uses an owner-bound, expiring confirmation. It disconnects owned shops, removes the user's memberships from other shops, removes live credentials/drafts/alerts/labels and related operational records, and leaves other sellers' shops intact. It does not delete Jumia listings/orders or recall messages already delivered to chat clients. Security audit records remain subject to their retention policy. The platform owner's environment-backed account requires operator decommissioning rather than this self-service flow.

## Upgrade on Nervox

1. Stop the server. Preserve `.env`, DATA_KEY and the data directory; do not regenerate the key.
2. Replace the root `/home/container/auto-update.mjs` with the v2 supervisor and restart.
3. The supervisor restages cached releases missing `release.json`, installs dependencies and runs tests before publishing a candidate directory.
4. Before switching, it checks the declared database-reader compatibility, stops its child, waits for any remaining lease and takes a private SQLite pre-release snapshot.
5. The new application migrates schema 1 to schema 2. Its normal automatic backup validates the new encrypted tables as well.
6. Candidate promotion requires `/readyz` to return healthy with the candidate's exact commit SHA. An incompatible or unknown previous reader is not started against migrated data. A failed migration-changing deployment may require operator recovery rather than automatic rollback.
7. Check the recorded release in `/ops` or `/readyz`, test `/start`, Pending, an order detail, label access and the Settings review/privacy screens. Verify the actual pending order against Vendor Center.

The old root supervisor cannot install its own replacement. Updating application source alone does not enable the new supervisor checks. Older application releases reject schema 2; do not manually point them at the upgraded live database. Pre-release snapshots are recovery artifacts, not permission to blindly rewind acknowledged Jumia work.

## Optional off-host snapshots

Set `BACKUP_UPLOAD_URL` to a private HTTPS PUT destination (for example a storage-provider presigned object URL). The bot envelopes the entire verified SQLite snapshot with AES-256-GCM using DATA_KEY before uploading. The destination URL is not logged. Keep DATA_KEY separately. Off-host replication is **not active until a destination is configured and a successful upload is observed**. A fixed object URL stores the latest snapshot unless destination-side versioning is enabled. Expiring signed URLs need renewal.

Download the object as a filename ending in `.sealed`, then use `npm run restore -- /path/to/backup.sealed` with the original DATA_KEY. Authenticated decryption must succeed before SQLite checks. Restore writes a new directory; promotion still requires stopping the worker and reconciling Jumia's remote state.

## Acceptance and limits

The suite tests ordering across sellers, blocked-tenant isolation, independent service clocks, durable intake/replies, crash feed recovery, encrypted credentials/queues, revocation during queued writes, cached-label revocation, erasure isolation, audit checkpoints, snapshot encryption/restore, release compatibility and candidate readiness. It includes a regression for a pending order returned with a shop-ID array and item-level status only.

This remains one application process and SQLite database, not an HA cluster. The WhatsApp sending session, host, storage and external APIs are still dependencies. External on-call routing, actual off-host storage, live load/soak tests and an independent security review require production configuration/testing. Billing remains manually reviewed. No SLA or enterprise certification is established by this release.
