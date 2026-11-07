# Seller tools release

Open `/tools`, or tap **Seller tools and setup** on the dashboard. All setup remains in private Telegram chat. The existing order packing, Ready to Ship and original shipping-label flows remain available.

## Seller experience

- Guided Jumia connection and shop selection; staff invitations never require manually entering a shop ID.
- Search products by name or SKU, view product images and current stock, and confirm a stock change. A changed stock value invalidates the preview. Completion notifications follow the asynchronous Jumia feed.
- Order details include available product images and the next eligible fulfillment actions. The last selected drop-off centre is preferred among centres currently returned by Jumia; it is never automatically submitted.
- Keep the original shipping PDF, print a centred A4 version, or collect labels for two-per-page A4 printing. Print sources expire after 30 minutes and are limited to 10 cached labels per user. Vector barcode content is preserved.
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
