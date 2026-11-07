# Telegram product management

Entry: `/tools` → **Manage / add products** → choose a connected shop. Single-shop sellers go straight to the product menu. Viewers can browse; only the shop owner can create or modify listings. Existing subscription expiry checks apply.

## Included

- Paginated catalog browsing and product search with image/current stock cards.
- New-product wizard: name, description, unique seller SKU, variation, live Jumia leaf-category selection, live brand selection, image URLs, explicit local-currency regular price, initial stock, category-specific required specifications, preview and confirmation. Optional specifications are skipped by default and available through Add optional details on the preview; Finish optional details exits that list immediately.
- Existing products: name, description, variation, specifications and brand editing; price changes; activation/deactivation; existing stock flow.
- Encrypted drafts persist for 24 hours and can be resumed. Buttons expire after ten minutes and belong to the initiating user.
- Category requirements are reloaded before creation or specification updates. Product identity and content snapshots are rechecked before edits. Duplicate creation SKUs are rejected. A persisted attempt marker blocks automatic replay after ambiguous writes, including after process restart. A new SKU is needed only for a genuinely different product; resolve uncertain submissions with Jumia before reusing one.
- Feed tracking reports processing completion/failure. Feed completion does not mean QC approval or marketplace visibility.

## Current boundaries

Images require 1–8 public HTTPS URLs, first image primary. Direct Telegram photo upload needs a public image storage service and is not included. Telegram bot-token download URLs are explicitly rejected. Main images, main category and parent SKU are preserved on updates because the current API documents those fields as immutable. New listings are standalone by default (parent SKU equals seller SKU); grouping new variants into an existing parent is not yet exposed. GTIN entry, sale scheduling, bulk import and irreversible deletion are not exposed.

Changing a regular price explicitly clears the target market's existing sale discount; the confirmation preview states this. A different global-currency offer is preserved. No currency conversion is performed. Supported currencies are mapped from the configured country, and an existing offer must explicitly identify the matching local currency before a price edit. The legacy `!j price` command remains blocked; the new Telegram workflow has its own explicit-currency contract and confirmation.

A timed-out creation keeps a pending-SKU marker. There is deliberately no automatic reset that could create a duplicate listing. The operator must reconcile the listing/feed in Jumia before removing that marker. There is no claim of live product-write verification until a real seller exercises it.

## Official contract checked 7 November 2026

Source: https://vendorcenter.jumia.com/api-docs/openapi.yaml and its referenced YAML definitions:

- `/paths/catalog/catalog@categories.yaml`: numbered pages; leaf categories expose `attributeSet.sid`.
- `/paths/catalog/catalog@brands.yaml`: numbered pages; numeric brand codes.
- `/paths/catalog/catalog@attribute-sets@{id}.yaml`: numeric types 0–8, mandatory flags, active options and validation object.
- `/paths/catalog/catalog@products.yaml`: product-set fields and variation IDs, global and local price fields.
- `/paths/feeds/feeds@products@create.yaml`: `shopId`, `products`, name/description value objects, parentSku, sellerSku, variation, brand, category, images, explicit-currency price, stock, attributes.
- `/paths/feeds/feeds@products@update.yaml`: required content fields and table of immutable fields; variation ID used for the product ID.
- `/paths/feeds/feeds@products@price.yaml`: `price.currency` and business-client-specific prices; clear discounts with explicit null sale fields.
- `/paths/feeds/feeds@products@status.yaml`: business-client status payload.

The current explicit-currency schema supersedes the older USD-only PDF assumption for this Telegram workflow. Outgoing API calls still use the strict documented endpoint allowlist, scoped OAuth, shared pacing, and no automatic replay of ambiguous POST requests.
