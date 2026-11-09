# Jumia WhatsApp Bot

Private store assistant for Glorious Emporium. Reads Jumia orders and product details, sends order/status alerts to the owner's WhatsApp, and submits confirmed stock, price and listing-status feeds using Jumia's documented Vendor API.

## Status

Implementation with automated tests. Live Jumia authorization, WhatsApp pairing and an always-on host are required before use; this repository alone does not run a service. No live orders or products were changed during development. Baileys provides an unofficial linked-device WhatsApp connection, not Meta's official Cloud API. Use a dedicated number if possible.

Order alerts poll every 30 seconds by default, plus request/delivery time. Jumia's referenced documentation does not establish an order webhook, so instantaneous delivery is not promised. On first startup, orders updated within the last seven days are reported; subsequent scans use a persisted cursor with overlap. An outage longer than 89 days requires manual reconciliation. Offline alerts remain queued. Delivery is at least once: a crash after WhatsApp accepts a message but before acknowledgement can cause a duplicate.

## Setup (Node.js 24)

```sh
npm ci
cp .env.example .env
npm run keygen
```

Put the generated key in `DATA_KEY` in `.env`. Set `OWNER_PHONE` to your international number, digits only (e.g. `234...`). Set `PAIRING_PHONE` to the WhatsApp account being linked, or leave it empty to scan a terminal QR. The owner and linked account can be the same: use your self-chat. With a dedicated bot number, message that number from the owner account.

In Jumia Vendor Center, open Settings → Manage Applications, create/select your own API application, and generate its refresh token. Enter its client ID, client secret when applicable, and initial refresh token in `.env`. Use only the official Vendor Center interface. Never commit credentials or send them through chat. Set the shop ID when your application can access multiple shops. Defaults target Nigeria (`NG`, `jumia-ng`). The application must have permissions for the endpoints it uses.

```sh
npm run check
npm test
npm start
```

Link via WhatsApp → Linked devices → Link a device → Link with phone number, using the pairing code printed locally. Alternatively scan the terminal QR. Send `!j help` from the configured owner. For a LID-only WhatsApp address without a protocol PN alternate, configure the owner's verified numeric `OWNER_LID`; never infer it from a display name.

Tokens rotate automatically and are stored encrypted. Keep the `data` directory and `DATA_KEY` together in secure backups; losing the key loses the session. Do not reuse the initial refresh token in another running integration because Jumia rotation invalidates previous tokens. Run one process per database. Do not copy the same WhatsApp session across simultaneous instances.

## Commands

| Command | Result |
| --- | --- |
| `!j help` | Command list |
| `!j health` | Order polling and queued-alert status |
| `!j orders [STATUS]` | Up to ten orders created in the past seven days |
| `!j items ORDER_UUID` | Item names, SKU, status and prices; no buyer contact information |
| `!j product SELLER_SKU` | Exact variation identity, QC, status and offer |
| `!j stock SELLER_SKU 10` | Stage quantity update |
| `!j deactivate SELLER_SKU` | Stage country listing deactivation |
| `!j activate SELLER_SKU` | Stage activation only if explicitly enabled |
| `!j price SELLER_SKU 8.50 USD` | Unavailable until the write currency is verified |
| `!j confirm CODE` | Submit the staged action once, within two minutes |
| `!j feed FEED_UUID` | Check asynchronous processing and errors |
| `!j sync` | Scan order changes immediately |

Exact SKUs with no spaces are required. Write commands recheck country QC approval at confirmation. Pending-QC listings remain blocked. **Activation is disabled by default**, preserving the inactive-catalog requirement. **Price writes are blocked in code**, including previously staged confirmations. The live Nigerian account returns NGN offers while the published feed documentation describes USD. A read response does not establish the currency accepted by a write. `ALLOW_PRICE_WRITES=true` cannot override this block. Product output uses explicit currency fields from the response and leaves unknown global currencies null. Review [the API contract](docs/API-CONTRACT.md).

Submitting a feed is not completion. The bot tracks its result and reports failures, including partial failures. An ambiguous POST timeout is not retried automatically; inspect Vendor Center/feed history before issuing another write. Cancellation, packing, shipping, images and variant-name edits are outside the current command set.

## Hosting

Use an always-on Node 24 host with persistent disk and outbound HTTPS/WebSocket access. Sleeping web hosts cannot provide continuous order alerts. Docker is included:

```sh
docker compose up --build -d
docker compose logs -f bot
```

The first logs contain the local pairing code/QR; protect access. The named volume retains the encrypted SQLite database across restarts. Back up the volume and key securely. Local native startup exposes `GET /healthz` on `127.0.0.1:3000`; HTTP 503 means WhatsApp or order polling is unavailable. It contains no order or credential data. It is intentionally not published by Compose. Docker restarts the process after a crash; inspect health and logs to detect authentication failures.

To relink after logout: stop the service, back up data, run `npm run reset-wa` with the same environment/data directory, then restart. Docker: `docker compose stop bot`, `docker compose run --rm bot node src/reset-wa.js`, `docker compose up -d bot`. This removes WhatsApp session keys only.

## Security and validation

Only the configured owner's direct chat can execute commands. Groups, status broadcasts and newsletters are rejected. Confirmations are short-lived, owner-bound and one-use. Credentials, WhatsApp keys and staged actions use AES-256-GCM encryption. The database directory is mode 700. Notification summaries and order fingerprints remain in the local database; protect the disk and backups. The key is held outside the database.

Tests mock external services and cover token rotation, encryption, exclusive instance leasing, pagination loops, polling deduplication, delivery retry, cursor safety, confirmations, QC checks, currency guards, feed failures and owner authorization. They do not prove live account permissions or WhatsApp availability. Validate a read-only `!j product` and `!j orders` after linking, then test a confirmed stock change on one approved inactive SKU before broader use.

## Official sources

- [Jumia Vendor Center API documentation](https://vendorcenter.jumia.com/api-docs/)
- [Jumia Product API documentation (PDF)](https://file.jumia-global.com.cn/jumia/rich_text/831dbbc0-2653-4c5d-a990-84a6d275f380.pdf)
- [Jumia Orders and OAuth documentation (PDF)](https://file.jumia-global.com.cn/jumia/rich_text/d96d2019-7df2-4b86-b340-8327198efa06.pdf)
- [Jumia official Postman collection](https://www.postman.com/jumiagandalf/jumia-vendor-api/documentation/ggwctko/vendor-api-collection)
- [Baileys source](https://github.com/WhiskeySockets/Baileys) and [pairing guidance](https://github.com/WhiskeySockets/docs/blob/main/authentication/pairing-code.mdx)

Contract checked against those sources on 2026-11-05. Review the current account documentation before expanding commands or changing price behavior.

## Automatic updates on Nervox

Upload `auto-update.mjs` beside `start.mjs`. Add `GITHUB_UPDATE_TOKEN` to the root `.env`: use a fine-grained GitHub token restricted to `cchughiefe-art/jumia-whatsapp-bot` with repository **Contents: Read-only**. Set `AUTO_UPDATE_SECONDS=300` (default). Stop the server, set the panel startup file to `auto-update.mjs`, then start it. Keep Node 24 selected. Disable any panel feature that also overwrites files from a repository; this updater manages releases itself.

The supervisor checks `main` on startup and every five minutes. It pins the commit's tree/blob hashes, fetches only package files and `src/*.js` (including nested JavaScript), installs locked dependencies in a separate release directory, checks syntax, gracefully stops the old process and starts the candidate. If the candidate exits during the first 30 seconds, it records the failed commit and restores the previous release. This detects startup crashes, not every runtime regression or Jumia permission error. Installation/network failures leave the running release alone and retry later. First installation may take several minutes.

The root `.env` and absolute data directory stay in place, so WhatsApp pairing, rotated Jumia tokens and queued orders survive updates. The GitHub token is not passed to the bot or dependency installer. GitHub errors do not expose token values. The supervisor itself stays fixed; replace `auto-update.mjs` manually when its code changes. Release directories accumulate under `.updates`; preserve the current release and state if cleaning old releases manually. Run only one server process. To disable updates, stop it and change startup back to `start.mjs` (this runs the root code, which may be older than the latest managed release).

Create/renew the token using [GitHub's official fine-grained token guide](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens). Store it directly in the server `.env`, not in chat or the repository. Token expiration prevents future downloads but does not stop the installed bot. Anyone able to push to `main` can deploy code to this server, so protect repository write access.


## SaaS operational hardening

See [production operations and acceptance](docs/OPERATIONS.md) for durable shop alerts, per-seller quotas, encrypted audit events, daily verified backups, private diagnostics, recovery commands and deployment instructions. This remains a single-worker deployment; enterprise high-availability and live acceptance checks are documented explicitly. Install the updated root supervisor once to enable release test gating.

## Version 2 runtime

The service now uses seller-isolated workers, durable Telegram intake/text replies, independent background services, a write-recovery ledger and permission-aware cached documents. See [v2 architecture, upgrade and acceptance](docs/REBUILD-V2.md). Deploy the updated root supervisor once; preserve the existing encryption key and database. Database schema 2 deliberately rejects unsafe older readers.

### Telegram menus update in place

Button-driven screens use Telegram's `editMessageText` to replace the text and inline keyboard of the menu being used. Responses from one interaction share the same screen, including automatic catalog-search progress/results. New order/cancellation alerts, background notices, photos and documents continue as independent messages. Text beyond Telegram's message limit becomes a paginated screen instead of a burst of messages; original action/confirmation buttons appear on the last text page, with Back/Dashboard navigation available throughout. Cached text pages expire after ten minutes and recheck the user's shop/staff access.

Queued edits retain their target through transport failures/restart. Telegram's unchanged-message response counts as success. A missing or uneditable menu opens a replacement; subsequent responses can use that replacement. Network/server/rate-limit errors retry the existing edit rather than generating duplicate menu messages. Order delivery history and order-credit consumption remain separate from menu transport. Previously queued sends from an older release still send normally.

A newer response supersedes an undelivered menu for the same screen, so an old retry cannot restore an outdated view. Progress/results still share one screen if the first send is delayed. Queued screens recheck current shop/staff access before delivery. Text replies in an active form reuse its menu; independent notices do not take over the active form. Back includes connection/review/help/setup screens, duplicate Dashboard controls are removed, and the root dashboard has a Refresh button. Order refresh preserves its page and historical status filters retain their date window. Order and catalog photos are sent only from their photo buttons; automatic order-alert photos are unchanged.

The dashboard counts waiting tracked order alerts rather than pending menu replies. Staff settings omit owner billing/review controls. Temporary API outages are distinguished from credential failures. Invalid stock quantities keep the form open for correction; summary/reminder settings have off buttons. Products offers Resume only for a usable saved draft, with separate review/status actions for attempted or submitted changes.


### Order alert delivery history

The seller dashboard includes Pending and Ready to Ship shortcuts, recent per-shop scan health, Telegram queue depth, and an owner-only **Alert delivery history** view with Refresh, pagination and Back navigation. History records new Telegram order alerts and connected-shop WhatsApp notifications from this release onward; it does not reconstruct older deliveries. Accepted means the messaging service accepted the request, not device delivery or a read receipt. Failed and cancelled alerts remain visible to the current authorized owner. Order numbers in history are encrypted with the existing data key. Accepted/cancelled history is retained for 30 days; account deletion removes that owner's live history. Existing queues, retry behavior, WhatsApp pairing and Jumia tokens are preserved.

Discovery checks today's Pending and Ready to Ship queues separately from incremental and recovery date windows. Existing deduplication markers prevent another notice for the same order/channel. Newly tracked Telegram order alerts recheck current shop ownership before sending, as WhatsApp notifications already do. An outage or restart can still duplicate a message if the messaging service accepted it before the local acknowledgment was saved.

### Manual order-credit billing

New vendors receive **20 free order alerts** after connecting their first eligible shop. One order covers both Telegram and linked WhatsApp, including retries. The free demo remains available before connection and never calls Jumia or changes a store. The welcome screen explains setup, and the connected dashboard/Billing page show the remaining trial allowance, reservations and total balance. There is no trial expiry timer or automatic payment. After the available credits run out, new billable alerts wait for a manually approved top-up; order management and cancellation updates remain available. Existing free accounts retain free access.

The grant is atomic and one-time per vendor, with hashed account/shop claim markers preventing the same shop or account resetting the trial by disconnecting or deleting. An additional connected shop does not earn another allowance. Free credits are used before purchased credits. Live-data deletion can forfeit unused trial credits, but unresolved paid credits still require support; de-linked hashed trial claims remain for duplicate prevention.

Use `/billing` or Dashboard → Billing. Standard pricing is NGN 20 for one order, NGN 500 for 30 order credits (save NGN 100), or NGN 1,000 for 60 order credits (save NGN 200). Automatic checkout is not implemented or enabled. Sellers create an invoice, transfer to its snapshotted receiving bank account, and tap **I have paid · upload receipt** to send a Telegram photo or JPG/PNG/WebP image file up to 10 MB. They do not need to type the transaction reference. The image creates a manual-review claim, not credits. The pending receipt-to-invoice association survives restarts for ten minutes and is cleared on navigation away. Proof is retained as an encrypted Telegram file ID on that invoice; only its seller and the platform owner can view it through the bot. No bot-token download URLs or external image host are used. Existing reference-based claims remain reviewable.

Only the bot owner can verify actual receipt, enter the received amount and actual bank reference, review the confirmation and approve the invoice's snapshotted credit amount. A receipt image or submitted reference alone never credits a wallet. Duplicate approvals are idempotent; normalized bank-reference hashes prevent one transaction crediting two invoices. Receipts, balances, reservations and per-order usage survive restarts and verified backups.

For extra free credits, the owner opens **Billing administration → Give extra free credits**, selects a connected metered vendor, enters an exact whole number (1–100,000) and confirms the named recipient/amount. This does not alter prices, grant another automatic trial, create a paid receipt, or convert existing free-access accounts. Each confirmation has a durable replay marker and audit record. Bonus gifts are tracked separately from paid credits; trial credits are reserved first, then bonus gifts, then paid credits. Failed terminal deliveries release the matching reservation without consuming a gift twice. Unused gifts may be forfeited on account deletion, while remaining paid balances stay protected. Private gift records and receipt associations are erased with the account; de-linked hashed gift-confirmation markers remain for replay prevention.

**Setup:** owner opens Billing administration → Set receiving bank details. Enter `BANK NAME 10-DIGIT ACCOUNT NUMBER ACCOUNT NAME`, with optional `|` separators. `/billing_bank` alone opens the form; `/billing_bank` followed by the details saves them directly. Review the displayed details, then explicitly enable billing for new sellers. Without receiving details, activation is blocked. Existing accounts and the platform owner retain free access. There is no retroactive conversion or automatic debit to a bank/card. Existing subscription/limit controls remain for compatibility.

For metered sellers, a credit is reserved per shop/order before a new-order alert is sent and consumed only after the first Telegram or WhatsApp acceptance. Both channels, message splits and retries share that order; they do not create additional charges. Automatic status/cancellation updates, old imports, undated orders and legacy queued notices are not newly billed. A failed send retains a reservation while a channel can still retry; it is released without a charge if all tracked channels reach a terminal failure or cancellation before acceptance. As with other alerts, a crash between remote acceptance and local acknowledgment can duplicate a message, but not a completed order debit.

At zero available credits, new metered order alerts remain durably queued in `awaiting_credit`, without blocking billing/control replies. Low-balance notices explain this condition. Manual top-up approval wakes waiting alerts; shop access is rechecked before sending. Dashboards, order management and existing free accounts continue working. Order credits do not expire automatically. Account deletion is blocked while unused/reserved paid credits remain, so the seller must resolve the paid balance with the owner first; unused trial credits can be forfeited. Live invoice/credit data is removed on deletion; de-linked bank-reference hashes remain for deduplication, and normal audit/backup retention applies. There is no automated refund or bank reconciliation; never mark a payment confirmed without checking the actual bank statement.

### Automatic order-status updates

Connected shops receive updates by default; vendors do not follow individual orders. Item-status and tracking changes cover Pending, Ready to Ship, Shipped, Delivered, Failed, Returned and Cancelled, including mixed/partial orders. Every event uses one text on Telegram and currently linked WhatsApp, queued independently without another credit, including at zero balance. Full and partial cancellations use explicit wording. The first observation of an existing terminal/shipped order is a current-status catch-up rather than a new billable order. New Pending/Ready alerts retain their normal unique-order billing.

On upgrade, discovery reconciles all statuses through Jumia's 89-day updated-date window once, then retains normal incremental discovery and current queues. Known orders from prior accepted alerts, cached shipment histories and old watches are also checked directly by item ID; at most 20 candidates rotate per tracking cycle. Terminal orders recheck every five minutes for up to 89 days after the last observed transition, allowing returns or corrected statuses. Shipment histories/event receipts retain up to 180 days and account deletion removes them. Tracking no longer depends on the 30-day transport-history retention. API/server availability, account load and Jumia indexing affect timing; transitions between observations cannot be reconstructed as if the bot witnessed them.

Event receipts prevent repeated scans, menu refreshes and restarts from re-enqueuing accepted copies. Late WhatsApp linking catches up the current event without resending Telegram; changing or unlinking the number cancels obsolete destinations. Upgrade recovery recognises an existing WhatsApp shipment copy and sends the missing Telegram copy. Old follow/unfollow callbacks cannot disable the default. WhatsApp status retries preserve per-order sequence while other orders can deliver independently. Ownership, membership and destination are rechecked before sending. A crash after remote acceptance but before local acknowledgment can still duplicate a message.


### Free pilot and automatic WhatsApp fulfilment

The owner opens **Billing → Billing administration → Invite a free pilot vendor**, then shares the private link with the intended tester. The invitation is single-use and valid for seven days. Redeeming it grants that vendor free access with no per-order charge or 20-alert cap; normal new vendors retain their existing 20-alert trial and pricing. Invite tokens are stored only as hashes. No invitation is automatically sent to anyone.

The tester connects Jumia, verifies their WhatsApp number, then opens **Settings → Automatic fulfilment**. Choose a default hub and review/confirm activation. Jumia's shipment-provider contract supplies hubs for eligible pending order items, so a pending order is needed to select a new hub. If none exists yet, the bot explains this and offers Check hubs again. Selecting a hub does not pack that setup order. Activation applies only to orders created after confirmation; old imports are not silently fulfilled. A hub requiring a caller-provided tracking code cannot be used automatically.

For eligible new dropship orders, the existing durable alert queue sends details and available Jumia product images. Automatic processing waits for text and each available image to be accepted by WhatsApp, rechecks item ownership/status and the saved hub, packs in Jumia, reads back tracking, marks the verified items Ready to Ship, reads back status, and sends the original shipping-label PDFs to that verified WhatsApp destination. Each package retains its matching tracking number and label. This changes Jumia packing/Ready to Ship state, not the physical goods: the seller still packs them and delivers to the hub. It does not mark orders Shipped.

The workflow is off until explicitly enabled for that shop. Settings provides Pause and processing history. Changing the hub, destination, credentials or shop access stops old jobs. Unavailable hubs, cancellation, outside packing, mixed fulfilment types and image-delivery exhaustion require review. The bot never substitutes a hub. Orders without a Jumia image can proceed with their details and labels; it cannot manufacture a product photograph.

Per-order steps and attempts survive restart in the encrypted store. A pack/Ready to Ship request is recorded before sending and is never blindly repeated after uncertainty; readback resolves it, or five minutes without confirmation stops that order for review. Label retrieval/delivery may retry without packing again. Cached PDF bytes are stored separately from workflow metadata, bounded to 32 MB per order and removed after delivery or termination. WhatsApp transport is at-least-once: a crash between remote acceptance and local acknowledgement can duplicate a message/document; it does not authorize repeating fulfilment. No delivery-to-device guarantee is claimed. Account deletion removes workflow settings and cached PDFs.

Automatic fulfilment uses four bounded asynchronous workers by default (`AUTO_FULFILLMENT_WORKERS=1–8`). Different shops belonging to the same seller can progress concurrently; each shop has at most one active workflow. Workers rotate across sellers and immediately take the next eligible queued order, removing the old one-order-per-seller-per-poll delay. Each pass attempts its current snapshot once; waiting prerequisites and retry backoff remain durable for later passes. The shared Jumia credential queue still spaces API requests by at least 350 ms, so worker count does not multiply the API request rate. The single-process database lease, per-order persisted mutation attempts, ownership/hub checks and admin error routing remain required. Admin WhatsApp delivery has its own supervised cycle and shared send guard, so a long fulfilment batch does not hold its errors until the batch ends. Shutdown stops dispatching queued work and drains active workers. This does not change the separate alert/photo batching limits or guarantee instant processing under load.


Automatic fulfilment processing failures and recovery delays are escalated to the **platform owner**, not pushed to the vendor. Each escalation identifies the shop, vendor Telegram ID, order and failed step. Telegram uses the owner's existing durable support-notice queue; a separate encrypted outbox sends WhatsApp alerts to the owner's verified account number, falling back to configured OWNER_PHONE. It never uses the affected vendor's destination for an administrator alert. Offline/failed WhatsApp sends retry with backoff; repeated notices are deduplicated per order/incident kind. Unsent legacy vendor-targeted automatic-fulfilment error notices are rerouted at startup. Normal order details, product photos, status/cancellation updates and shipping labels continue to the vendor's linked WhatsApp. Previously accepted messages cannot be recalled.
