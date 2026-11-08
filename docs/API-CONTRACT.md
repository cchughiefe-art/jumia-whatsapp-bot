# Jumia endpoint contract

Base: `https://vendor-api.jumia.com`. Bearer access token, OAuth refresh through `POST /token` using form encoding. Refresh responses rotate both access and refresh tokens. Persist the new refresh token before further calls. No credentials are sent to arbitrary URLs; redirects are rejected.

| Operation | Documented endpoint | Mapping |
| --- | --- | --- |
| Order changes | `GET /orders` | `country`, optional `shopId`, `updatedAfter`, `updatedBefore`, `sort`, pagination `token` → `orders`, `nextToken` |
| Recent orders | `GET /orders` | Uses the created date pair instead; never mixes created and updated pairs |
| Order items | `GET /orders/items` | `orderId`, optional `shopId`; product fields nested under `items[].product` |
| Product lookup | `GET /catalog/products` | `sellerSku`, optional `shopId`, `size`, `token` → `products`, `nextToken` |
| Stock | `POST /feeds/products/stock` | `products:[{id,sellerSku,stock}]` |
| Price | `POST /feeds/products/price` | `products:[{id,sellerSku,price:{value,salePrice:{value,startAt,endAt}}}]` |
| Listing status | `POST /feeds/products/status` | `products:[{id,sellerSku,businessClients:[{businessClientCode,status}]}]` |
| Feed result | `GET /feeds/{feedId}` | Terminal `COMPLETED` or `FAILED`; also inspect failed count/item errors |

Use variation `id` (ProductSid), not parent product `id` (ProductSetSid), for stock, price and status. Country entries in product lookup have `code`, `qc.status` and `status`; status-write entries use `businessClientCode`. The bot requires current country QC `APPROVED`, a stricter rule than previously approved products potentially allowed by the API.

The product API PDF describes price-feed values as USD. On 2026-11-05 the user's live Nigerian account returned an offer explicitly labelled `currency: NGN`, `localCurrency: NGN`, regular value 10500 and sale value 5320. These read fields must not be relabelled USD. Product output now preserves the global price with its own currency (null if missing), and derives the current country offer from explicit local currency/value fields, respecting sale dates. No currency is inferred from amount equality or the configured country.

This read response does not prove the currency accepted by a price-write feed. Legacy chat price writes and their stale confirmations remain blocked regardless of the legacy environment flag. The new Telegram product manager uses the current explicit-currency OpenAPI contract described in [PRODUCT-MANAGEMENT.md](PRODUCT-MANAGEMENT.md), with its own preview and owner confirmation. Stock and inactive-status commands continue unchanged. Resolve the feed contract with current account-specific Jumia documentation before reimplementing price writes. No conversion or price submission was performed by this fix.

Orders accept a maximum three-month date range. Polling uses a seven-day initial window, two-minute overlap and at most 89 days after a prolonged outage. Cursor commits only after every page succeeds. API calls are spaced at least 350 ms apart, below the documented 200/minute limit for this process; other integrations share account limits. GET retries honor bounded Retry-After/backoff. Writes only retry after an explicit 401 rejection; network errors/5xx are ambiguous and are not automatically replayed.

Sources are linked in the README. The public docs do not establish a supported order webhook or guarantee update latency. No undocumented webhook, Gmail scraping or browser session cookie is used.

### Nigerian order date filters verified live on 2026-11-08

A read-only comparison against Vendor Center found a pending order created at `2026-11-08T06:29:27Z` absent when the upper filter was `2026-11-08 07:18:50`, despite the server clock being `07:18:50Z`. That exact-time query returned four orders; a full-calendar-day query returned five, including the pending item. The default today/PENDING query also returned the missing item. Vendor Center displayed the creation time as 07:29 Lagos time.

The order adapter now converts internal UTC `apiDate` values to `Africa/Lagos` at the transport boundary for NG. Database cursors remain UTC epoch values, and date-only filters keep their calendar-day meaning. Both created and updated filter pairs are converted, including midnight rollover. Other countries retain UTC unless the operator explicitly sets `JUMIA_ORDER_TIMEZONE`; their filter-zone behavior has not been live verified here. Every seller scan also checks the documented default today/PENDING query independently of the cursor. This patch resets the recovery revision so existing deployments reconcile immediately.

### Queue reconciliation

Current Telegram order lists and bulk-pending selection use a shared read path: separate current-day queries for the selected statuses, a seven-day created-date recovery query, and the 89-day updated-date query. Results are deduplicated and checked against the selected shop and current item statuses before display or selection. Older-history pages use only their selected updated-date window. Page links retain whether they represent the current queue, so moving to page two after a delay does not silently disable recovery queries.

The dashboard preserves results from successful searches while explicitly marking a failed search as incomplete; an entirely failed lookup never claims the queue is empty. Bulk selection requires every search to succeed before staging a batch, and continues to require item checks and explicit confirmation before writes. Regression coverage reproduces order 1735528726 appearing in alerts but disappearing from the old dated-only list, plus created-only recovery, duplicate API pages, foreign shops, stale status, history windows and API failures.


