# Seller tools release

Open `/tools`, or tap **Seller tools and setup** on the dashboard. All setup remains in private Telegram chat. The existing order packing, Ready to Ship and original shipping-label flows remain available.

## Seller experience

- Guided Jumia connection and shop selection; staff invitations never require manually entering a shop ID.
- Search products by name or SKU, view product images and current stock, and confirm a stock change. A changed stock value invalidates the preview. Completion notifications follow the asynchronous Jumia feed.
- Order details include available product images and the next eligible fulfillment actions. The last selected drop-off centre is preferred among centres currently returned by Jumia; it is never automatically submitted.
- Keep the original shipping PDF, print a centred A4 version, or collect labels for two-per-page A4 printing. Print sources expire after 30 minutes and are limited to 10 cached labels per user. Vector barcode content is preserved.
- Open **Shipping labels** or `/labels`, then **A4 PDF · shop name** to collect every current Ready to Ship package in that shop into one PDF, four labels per A4 page. Up to four packages fit on one sheet; larger queues use extra sheets. This reads current package items and generates labels without changing order status. Reconciliation reads are deduplicated; failed scans, missing labels and unverified ownership stop the export instead of silently sending a partial sheet. Maximum 80 package labels / 20 A4 pages per export. Each package PDF must contain one page. Print at 100% / Actual size. This export does not depend on the ten-label manual cache.
- Owners may choose **A4 to WhatsApp · shop name** to send the combined PDF to their linked WhatsApp destination. Packing staff may download in Telegram; viewers cannot export. WhatsApp owner command `!j labels` exports the sole owned shop, or `!j labels SHOP_UUID` selects an owned shop when there are several. Access and the destination are checked again before delivery.
- Verify a WhatsApp number once for alerts from all owned shops, with shop labels. Daily summaries and pending-order reminders are opt-in. Daily times use Lagos time; reminder intervals are 1–72 hours.
- Check the connection, reconnect, review recent activity, invite viewers or packing staff, revoke access, and disconnect seller-created shop connections. Connections configured by server environment variables remain server-managed.
- Try the clearly labelled demo without placing real orders or changing stock.
- Open support requests and view replies in the same bot.

## Owner controls and billing

Billing is manually reviewed, not an integrated payment checkout. Existing sellers retain the ongoing free Community plan. Community permits 50 connected shops and 20 staff per shop; these are access limits, not claims of load-tested capacity. New users also receive Community until the owner changes the default.

Owner-only commands:

```text
/plan_set NAME SHOP_LIMIT STAFF_LIMIT DAYS PRICE_NGN
/default_plan NAME
/grant_plan TELEGRAM_ID NAME
/reply_ticket TICKET_UUID MESSAGE
/close_ticket TICKET_UUID
```

Use DAYS 0 for an ongoing plan. Expired plans retain reading access while writes are restricted. Owner tools show connected accounts, shops, open requests and queued notices. Plan requests create support tickets for manual review; no payment is collected automatically.

## Reliability and boundaries

Staff invitations expire after 15 minutes and are single-use. Interactive selections expire after 10 minutes and are bound to the initiating Telegram user. Shop and role permissions are rechecked at execution. Confirmed stock writes are submitted once; feed polling and notification retry do not resubmit them. Support replies and feed notices persist for retry. Shop disconnect removes staff memberships and alert settings and deletes credentials once no connected shop needs them.

Automated tests use simulated Jumia, Telegram and WhatsApp responses plus the real encrypted local store. They do not establish live network delivery, seller credential validity or successful deployment to Nervox. After the server auto-update completes, verify new-account onboarding, WhatsApp code delivery, a real incoming order and a printed shipping label.

## Shipped orders and tracking

Orders now includes Pending, Ready to ship, Shipped, Delivered, Delivery failed, Returned and All recent orders. Shipping queues use Jumia's updated-date pair for the last 89 days; pending/ready also use the 89-day updated window; All recent orders retains the seven-day creation window. Lists paginate ten orders at a time using expiring, user-bound buttons and revalidate membership on every click. Mixed-status orders are checked against shop-scoped items when necessary.

Open an order to see its items/images, current status and tracking numbers returned by Jumia. Refresh shipment fetches the current items again. History is a maximum of 20 snapshots **observed by this bot**, not a reconstructed courier scan history. The display shows the latest six observations. No courier location or estimated arrival is invented.

Shop owners can choose Follow on WhatsApp after linking a verified WhatsApp destination. Follow up to 100 shipments for 89 days. The background task checks up to ten watched orders per polling cycle, rotating fairly across watches; this is polling, not a real-time webhook. Changed item status or tracking number queues a durable shop-labelled WhatsApp notice. Unchanged snapshots do not generate another notice. Stops, disconnects, ownership changes and destination changes are rechecked before queued delivery. Tracking may continue after delivery to observe a later return; use Stop shipment updates when finished. Staff may view and refresh according to current shop access but cannot subscribe the owner's WhatsApp.

Jumia contract references: https://vendorcenter.jumia.com/api-docs/ and https://file.jumia-global.com.cn/jumia/rich_text/d96d2019-7df2-4b86-b340-8327198efa06.pdf (Get All Orders status filters, updated-date window, and Get Order Items trackingNumber). These views make read-only Jumia calls; no shipped or delivered status is written by the bot.

Version 2 adds Settings → Operations needing review and Privacy and delete account. See [runtime/recovery and data-retention rules](REBUILD-V2.md).

## Select all pending orders / bulk fulfilment

Open Orders → Pending → Select all pending · Bulk fulfilment. The bot reloads eligible pending dropship orders across API pages in the shop's 89-day updated window and initially selects all of them. Toggle individual orders, Select all, or Deselect all; review up to 100 eligible orders per batch. Larger selections are refused before any write rather than silently truncated.

Choose a shared drop-off centre for unpacked items. Already packed items retain their existing centres. Centres requiring caller-supplied tracking codes need individual processing. If no centre is shared by all selected unpacked items, reduce the selection. Shipment-provider lookups are split into bounded read-only chunks.

After physically packing the selected items, confirm the latest preview once. The bot rechecks access, item states and centre eligibility for each order, packs that order's items separately, verifies tracking numbers, marks eligible items Ready to Ship, and verifies the result. It never marks orders Shipped, combines different customer orders in a package, or automatically replays timed-out mutations. Each selected order has a persisted result; a failed order does not stop another. Interrupted batches are not automatically resumed with writes: inspect their saved results and refresh affected orders before starting another batch.

The results screen offers Download labels for ready orders. Each label must match the selected package tracking numbers; PDFs remain separate and may be arranged on A4 through Shipping labels. Partial label failures are reported. Bulk selection expires after 20 minutes; confirmations are tied to the latest preview and cannot be reused. Owners and packing staff can use this flow; viewers cannot. New orders arriving after the selection snapshot are not automatically included.

Completed bulk reports are retained for 30 days. Interrupted running checkpoints remain available for review until account deletion; they are never automatically replayed. The existing shipping-label cache keeps up to ten PDFs, while bulk download sends every verified package label separately.

# Order queues

## Back navigation

Interactive Telegram screens include an `⬅️ Back` control, next to Dashboard when available. Navigation remembers up to 20 safe menu/read routes per account, including the exact order page/filter. The first Dashboard has no previous screen. Expired Back controls or controls from before a process restart return to Dashboard; a control from another account cannot reveal its destination. Async background replies do not change the current request's navigation history.

Back re-renders safe routes and never repeats a stock confirmation, product submission, verification-code send, deletion or packing operation. Product forms retain up to 30 unsubmitted local draft checkpoints; an attempted/submitted draft cannot be restored through Back. Legacy stock forms invalidate older buttons and staged confirmations when stepping back. Bulk fulfilment returns from centre selection to the selection list and from review to centre selection or the order selection, without submitting writes.

The Orders screen opens a combined active queue for Pending, Ready to Ship and Shipped. Each queue also exposes direct status filters for Pending, Ready to Ship, Shipped, Delivered, Failed, Cancelled and Returned, plus All statuses. Mixed-status orders are checked against shop-scoped items before inclusion.

Lists show ten orders per page. Next/Previous preserve the shop, status filter and query end time. Older/Newer orders move between contiguous 89-day update windows so earlier history remains accessible within the API's maximum per-request date span. The period is shown explicitly; an empty period still offers older history. Refresh retains an older selected period. Item and pagination links are user-bound and expire after five minutes; current shop access is checked again on every request. Bulk fulfilment is offered only on the current Pending period, preserving its existing selection scope.
