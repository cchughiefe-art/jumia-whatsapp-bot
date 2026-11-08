import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export class ApiError extends Error {
  constructor(status, requestId) {
    super(
      `Jumia API returned HTTP ${status}${requestId ? " (request " + requestId + ")" : ""}`,
    );
    this.status = status;
  }
}
export const apiDate = (date) =>
  new Date(date).toISOString().slice(0, 19).replace("T", " ");

export class Jumia {
  constructor(config, store, fetcher = fetch) {
    this.c = config;
    this.store = store;
    this.fetch = fetcher;
    this.queue = Promise.resolve();
    this.lastRequest = 0;
  }
  async limited(fn) {
    const next = this.queue
      .catch(() => {})
      .then(async () => {
        await sleep(Math.max(0, 350 - (Date.now() - this.lastRequest)));
        this.lastRequest = Date.now();
        return fn();
      });
    this.queue = next.catch(() => {});
    return next;
  }
  async token(force = false) {
    const saved = this.store.get("oauth");
    if (!force && saved?.expiresAt > Date.now() + 60000)
      return saved.access_token;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const form = new URLSearchParams({
        client_id: this.c.clientId,
        grant_type: "refresh_token",
        refresh_token: saved?.refresh_token || this.c.refreshToken,
      });
      if (!form.get("refresh_token"))
        throw new Error(
          "JUMIA_REFRESH_TOKEN is required for initial authorization",
        );
      if (this.c.clientSecret) form.set("client_secret", this.c.clientSecret);
      const response = await this.limited(() =>
        this.fetch("https://vendor-api.jumia.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form,
          signal: this.c.signal
            ? AbortSignal.any([this.c.signal, AbortSignal.timeout(20000)])
            : AbortSignal.timeout(20000),
          redirect: "error",
        }),
      );
      if (!response.ok) throw new ApiError(response.status);
      const data = await response.json();
      if (
        !data.access_token ||
        !data.refresh_token ||
        !(Number(data.expires_in) > 0)
      )
        throw new Error("Unexpected OAuth response; no token persisted");
      // Persist the rotated refresh token before using the new access token.
      this.store.set("oauth", {
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expiresAt: Date.now() + Number(data.expires_in) * 1000,
      });
      return data.access_token;
    })();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = null;
    }
  }
  async request(path, options = {}) {
    if ((options.method || "GET") === "GET")
      return this.performRequest(path, options);
    const operation = randomUUID();
    const event = {
      at: Date.now(),
      operation,
      shopId: this.c.shopId || null,
      path,
      method: options.method,
    };
    const ledger = this.store.beginWrite?.({ ...event, payload: options.body });
    this.store.audit?.({ ...event, outcome: "attempted" });
    try {
      const result = await this.performRequest(path, options);
      if (
        /^\/feeds\/products\//.test(path) &&
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
          result.feedId || "",
        )
      )
        throw Error(
          "Feed reference missing or invalid; verify remotely before retrying.",
        );
      if (ledger)
        this.store.endWrite(ledger, "accepted", {
          feedId: result.feedId || null,
        });
      this.store.audit?.({ ...event, at: Date.now(), outcome: "accepted" });
      return result;
    } catch (error) {
      if (ledger)
        this.store.endWrite(ledger, "uncertain", {
          status: error.status || null,
        });
      // A timeout is an unknown outcome; it is never retried automatically for writes.
      this.store.audit?.({
        ...event,
        at: Date.now(),
        outcome: "unconfirmed",
        status: Number.isInteger(error.status) ? error.status : null,
      });
      throw error;
    }
  }
  async performRequest(path, { method = "GET", query = {}, body } = {}) {
    if (
      !/^\/(orders(?:\/items|\/pack|\/shipment-providers|\/ready-to-ship|\/print-labels)?|v2\/orders\/pack|shops|catalog\/(?:products|stock|brands|categories|attribute-sets\/[a-fA-F0-9-]{36})|feeds\/(?:[a-zA-Z0-9-]+|products\/(?:stock|price|status|create|update)))$/.test(
        path,
      )
    )
      throw new Error("Endpoint not allowlisted");
    this.c.beforeRequest?.(path, method);
    const url = new URL(path, "https://vendor-api.jumia.com");
    for (const [k, v] of Object.entries(query))
      for (const value of Array.isArray(v) ? v : [v])
        if (value !== undefined && value !== "")
          url.searchParams.append(k, value);
    const packing =
      method === "POST" &&
      (path === "/orders/pack" || path === "/v2/orders/pack");
    let token = await this.token();
    for (let attempt = 0; attempt < 4; attempt++) {
      let r;
      try {
        r = await this.limited(() => {
          this.c.beforeRequest?.(path, method);
          return this.fetch(url, {
            method,
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: "application/json",
              ...(body ? { "Content-Type": "application/json" } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: this.c.signal
              ? AbortSignal.any([
                  this.c.signal,
                  AbortSignal.timeout(packing ? 60000 : 20000),
                ])
              : AbortSignal.timeout(packing ? 60000 : 20000),
            redirect: "error",
          });
        });
      } catch (error) {
        if (
          method !== "GET" ||
          attempt >= 2 ||
          !["TypeError", "TimeoutError"].includes(error.name)
        )
          throw error;
        await sleep(500 * 2 ** attempt);
        continue;
      }
      if (r.status === 401 && attempt === 0) {
        token = await this.token(true);
        continue;
      }
      if (
        method === "GET" &&
        (r.status === 429 || r.status >= 500) &&
        attempt < 3
      ) {
        const retry = r.headers.get("retry-after");
        const ms = retry
          ? Number.isFinite(Number(retry))
            ? Number(retry) * 1000
            : Date.parse(retry) - Date.now()
          : 1000 * 2 ** attempt;
        await sleep(Math.max(500, Math.min(60000, ms || 1000)));
        continue;
      }
      if (!r.ok) {
        const error = new ApiError(r.status, r.headers.get("x-request-id"));
        if (
          (path === "/orders/pack" || path === "/v2/orders/pack") &&
          r.status === 400
        ) {
          const details = await r.json().catch(() => null);
          if (typeof details?.message === "string") {
            const reason = details.message
              .replace(/[\u0000-\u001f\u007f]/g, " ")
              .trim()
              .slice(0, 250);
            if (reason) error.message += " — " + reason;
          }
        }
        throw error;
      }
      return r.status === 204 ? {} : r.json();
    }
    throw new Error("Jumia request exhausted retries");
  }
  async *pages(path, query, field) {
    let token;
    const tokens = new Set();
    do {
      const page = await this.request(path, { query: { ...query, token } });
      if (path === "/shops" && Array.isArray(page)) {
        yield page;
        return;
      }
      if (!Array.isArray(page[field]))
        throw new Error(`Unexpected ${field} response`);
      yield page[field];
      token = page.nextToken;
      if (token && tokens.has(token))
        throw new Error("Repeated pagination token; stopping incomplete scan");
      if (token) tokens.add(token);
    } while (token);
  }
  orders(query = {}) {
    // Internal callers use apiDate (UTC) and cursors remain absolute instants.
    // Nigeria's GOP date filters are interpreted in Lagos time, despite response
    // timestamps carrying Z. Convert only at this single transport boundary.
    // Date-only filters already describe API calendar days and stay unchanged.
    const dates = { ...query };
    const timeZone = this.c.orderTimeZone || ((query.country || this.c.country) === 'NG' ? 'Africa/Lagos' : 'UTC');
    for (const key of ['createdAfter', 'createdBefore', 'updatedAfter', 'updatedBefore']) {
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dates[key] || '')) continue;
      const instant = new Date(dates[key].replace(' ', 'T') + 'Z');
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
      }).formatToParts(instant).map(part => [part.type, part.value]));
      dates[key] = `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
    }
    return this.pages(
      "/orders",
      { country: this.c.country, shopId: this.c.shopId, ...dates },
      "orders",
    );
  }
  products(query = {}) {
    return this.pages(
      "/catalog/products",
      { shopId: this.c.shopId, size: 100, ...query },
      "products",
    );
  }
  async items(id) {
    const result = await this.request("/orders/items", {
      query: { orderId: id, shopId: this.c.shopId },
    });
    const rows = Array.isArray(result)
      ? result
      : Array.isArray(result?.orders)
        ? result.orders
        : [result];
    const order = rows.find(
      (row) =>
        typeof row?.orderId === "string" &&
        row.orderId.toLowerCase() === id.toLowerCase(),
    );
    if (!Array.isArray(order?.items))
      throw new Error("Jumia did not return items for the requested order");
    if (
      this.c.shopId &&
      order.items.some(
        (item) => item.shopId?.toLowerCase() !== this.c.shopId.toLowerCase(),
      )
    ) {
      throw new Error("Unexpected shop on order item");
    }
    return order;
  }
  async variation(sku) {
    const matches = [];
    for await (const page of this.products({ sellerSku: sku }))
      for (const product of page)
        for (const variation of product.variations || [])
          if (variation.sellerSku === sku) matches.push({ product, variation });
    if (matches.length !== 1)
      throw new Error(
        "SKU must match exactly one variation in the configured shop",
      );
    return matches[0];
  }
  async feed(type, payload) {
    const result = await this.request(`/feeds/products/${type}`, {
      method: "POST",
      body: { products: [payload] },
    });
    if (!result.feedId)
      throw new Error(
        "No feedId returned. Check Vendor Center before retrying the write.",
      );
    return result.feedId;
  }
  feedStatus(id) {
    return this.request("/feeds/" + id);
  }
}
