import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { Store } from "../src/store.js";
import { BulkFulfillment } from "../src/bulk-fulfillment.js";
const shopId = "11111111-1111-1111-1111-111111111111",
  providerId = "22222222-2222-2222-2222-222222222222";
const oid = (n) =>
  n.toString(16).padStart(8, "0") + "-3333-3333-3333-333333333333";
function fixture(t, count = 2) {
  const dir = mkdtempSync(join(tmpdir(), "bulk-")),
    store = new Store(dir, randomBytes(32).toString("base64"));
  const shop = {
      id: shopId,
      owner: "200",
      name: "Shop A",
      staff: { 300: "packing", 400: "viewer" },
    },
    replies = [],
    calls = [],
    labels = [];
  const orders = Array.from({ length: count }, (_, n) => ({
    id: oid(n + 1),
    number: String(100 + n),
    shopIds: [shopId],
  }));
  const inventory = new Map(
    orders.map((o, n) => [
      o.id,
      [
        {
          id: oid(1000 + n),
          shopId,
          status: "PENDING",
          shipmentType: "Dropshipping",
          product: { name: "Item" },
        },
      ],
    ]),
  );
  let failPack,
    manual = false,
    access = true;
  const api = {
    async *orders() {
      for (let n = 0; n < orders.length; n += 10) yield orders.slice(n, n + 10);
    },
    items: async (id) => ({ items: structuredClone(inventory.get(id)) }),
    request: async (path, options) => {
      calls.push({ path, ...options });
      if (path === "/orders/shipment-providers")
        return {
          orderItems: options.query.orderItemId.map((id) => ({
            id,
            shipmentProviders: [
              { id: providerId, name: "Alaba", requireTrackingCode: manual },
            ],
          })),
        };
      if (path === "/orders/pack") {
        if (
          failPack &&
          options.body.orderItems.some((row) => row.id === failPack)
        )
          throw new TypeError("lost response");
        for (const row of options.body.orderItems)
          for (const items of inventory.values())
            for (const item of items)
              if (item.id === row.id) item.trackingNumber = "TRACK-" + row.id;
        return { success: {} };
      }
      if (path === "/orders/ready-to-ship") {
        for (const items of inventory.values())
          for (const item of items)
            if (options.body.orderItemIds.includes(item.id))
              item.status = "READY_TO_SHIP";
        return { success: {} };
      }
      if (path === "/orders/print-labels") {
        const selected = [...inventory.values()]
          .flat()
          .filter((item) => options.body.orderItemIds.includes(item.id));
        return {
          success: {
            labels: [
              {
                trackingNumber: selected[0].trackingNumber,
                orderItemIds: options.body.orderItemIds,
                label: "pdf",
              },
            ],
          },
        };
      }
    },
  };
  const bulk = new BulkFulfillment({
    store,
    pause: async () => {},
    shops: async (user) =>
      access && [shop.owner, ...Object.keys(shop.staff)].includes(user)
        ? [shop]
        : [],
    getApi: () => api,
    writeError: () => undefined,
    reply: async (chat, text, buttons) => replies.push({ chat, text, buttons }),
    providers: (rows, ids) => {
      const lists = ids.map(
        (id) => rows.find((row) => row.id === id)?.shipmentProviders || [],
      );
      return lists[0]
        .filter((p) => lists.every((list) => list.some((q) => q.id === p.id)))
        .map((p) => ({
          ...p,
          trackingRequired: lists.some((list) =>
            list.some((q) => q.id === p.id && q.requireTrackingCode),
          ),
        }));
    },
    sendLabel: async (...args) => labels.push(args),
    record: () => {},
  });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    bulk,
    store,
    shop,
    inventory,
    replies,
    calls,
    labels,
    fail: (id) => (failPack = id),
    manual: () => (manual = true),
    revoke: () => (access = false),
  };
}
const action = (f, label) =>
  f.replies
    .at(-1)
    .buttons.flat()
    .find((b) => b.text.includes(label)).callback_data;
async function confirmable(f, user = "200") {
  await f.bulk.handle(user, user, "bulk:start:" + shopId);
  await f.bulk.handle(user, user, action(f, "Continue"));
  await f.bulk.handle(user, user, action(f, "Alaba"));
  return action(f, "Confirm all");
}
test("one confirmation packs separate orders, verifies Ready to Ship and offers all labels", async (t) => {
  const f = fixture(t),
    confirm = await confirmable(f);
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 0);
  await f.bulk.handle("200", "200", confirm);
  assert.match(f.replies.at(-1).text, /2 Ready to Ship/);
  assert.equal(f.calls.filter((c) => c.path === "/orders/pack").length, 2);
  assert.ok(
    f.calls
      .filter((c) => c.path === "/orders/pack")
      .every((c) => c.body.orderItems.length === 1),
  );
  assert.equal(
    f.calls.filter((c) => c.path === "/orders/ready-to-ship").length,
    2,
  );
  await assert.rejects(
    f.bulk.handle("200", "200", confirm),
    /already attempted/,
  );
  await f.bulk.handle("200", "200", action(f, "Download labels"));
  assert.equal(f.labels.length, 2);
});
test("select all spans every API page and deselection changes the review count", async (t) => {
  const f = fixture(t, 12);
  await f.bulk.handle("200", "200", "bulk:start:" + shopId);
  assert.match(f.replies.at(-1).text, /12 of 12/);
  await f.bulk.handle("200", "200", action(f, "Deselect all"));
  assert.match(f.replies.at(-1).text, /0 of 12/);
  await f.bulk.handle("200", "200", action(f, "Select all orders"));
  await f.bulk.handle("200", "200", action(f, "Next orders"));
  assert.ok(
    f.replies
      .at(-1)
      .buttons.flat()
      .some((b) => b.text.includes("111")),
  );
});
test("a failed order does not stop another and ambiguous packing is never replayed", async (t) => {
  const f = fixture(t);
  f.fail(oid(1000));
  await f.bulk.handle("200", "200", await confirmable(f));
  assert.match(f.replies.at(-1).text, /1 Ready to Ship · 1 need review/);
  assert.equal(f.calls.filter((c) => c.path === "/orders/pack").length, 2);
  assert.equal(
    f.calls.filter((c) => c.path === "/orders/ready-to-ship").length,
    1,
  );
});
test("viewers, foreign users and revoked packing staff cannot submit a batch", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    f.bulk.handle("400", "400", "bulk:start:" + shopId),
    /owner or packing/,
  );
  const confirm = await confirmable(f, "300");
  await assert.rejects(f.bulk.handle("500", "500", confirm), /unavailable/);
  f.revoke();
  await assert.rejects(
    f.bulk.handle("300", "300", confirm),
    /owner or packing/,
  );
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 0);
});
test("centres requiring caller tracking codes do not offer unsafe bulk confirmation", async (t) => {
  const f = fixture(t);
  f.manual();
  await f.bulk.handle("200", "200", "bulk:start:" + shopId);
  await f.bulk.handle("200", "200", action(f, "Continue"));
  assert.match(f.replies.at(-1).text, /No shared drop-off centre/);
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 0);
});
test("an old confirmation cannot submit a changed selection", async (t) => {
  const f = fixture(t),
    old = await confirmable(f);
  await f.bulk.handle("200", "200", action(f, "Change selection"));
  await f.bulk.handle("200", "200", action(f, "100"));
  await f.bulk.handle("200", "200", action(f, "Continue"));
  await f.bulk.handle("200", "200", action(f, "Alaba"));
  await assert.rejects(f.bulk.handle("200", "200", old), /older selection/);
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 0);
});

test("already packed orders retain their packages without another packing request", async (t) => {
  const f = fixture(t);
  for (const items of f.inventory.values())
    for (const item of items) item.trackingNumber = "EXISTING-" + item.id;
  await f.bulk.handle("200", "200", "bulk:start:" + shopId);
  await f.bulk.handle("200", "200", action(f, "Continue"));
  const confirm = action(f, "Confirm all");
  await f.bulk.handle("200", "200", confirm);
  assert.equal(f.calls.filter((c) => c.path === "/orders/pack").length, 0);
  assert.match(f.replies.at(-1).text, /2 Ready to Ship/);
});
test("revoked access is rechecked between orders and a persisted attempted batch cannot replay", async (t) => {
  const f = fixture(t),
    confirm = await confirmable(f);
  const record = f.bulk.record;
  f.bulk.record = (...args) => {
    record(...args);
    f.revoke();
  };
  await f.bulk.handle("200", "200", confirm);
  assert.equal(f.calls.filter((c) => c.path === "/orders/pack").length, 1);
  assert.match(f.replies.at(-1).text, /1 Ready to Ship · 1 need review/);
  const state = JSON.parse(
    f.store.unseal(
      f.store.db.prepare("SELECT v FROM kv WHERE k LIKE 'bulk:%'").get().v,
    ),
  );
  assert.equal(state.phase, "completed");
  assert.equal(state.results.length, 2);
});

test("oversized batches are refused before any mutation rather than silently truncated", async (t) => {
  const f = fixture(t, 101);
  await assert.rejects(
    f.bulk.handle("200", "200", "bulk:start:" + shopId),
    /More than 100/,
  );
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 0);
});
test("orders cancelled after preview are skipped without packing or ready writes", async (t) => {
  const f = fixture(t),
    confirm = await confirmable(f);
  for (const items of f.inventory.values())
    for (const item of items) item.status = "CANCELED";
  await f.bulk.handle("200", "200", confirm);
  assert.match(f.replies.at(-1).text, /0 Ready to Ship · 2 need review/);
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 0);
});
test("cancelled and expired selections cannot be confirmed", async (t) => {
  const f = fixture(t),
    confirm = await confirmable(f);
  await f.bulk.handle("200", "200", action(f, "Cancel batch"));
  await assert.rejects(f.bulk.handle("200", "200", confirm), /closed/);
  assert.equal(f.calls.filter((c) => c.method === "POST").length, 0);
  const expired = fixture(t),
    old = await confirmable(expired),
    id = old.split(":")[2];
  const state = expired.store.get(expired.bulk.key("200", id));
  state.expires = 0;
  expired.bulk.save("200", state);
  await assert.rejects(expired.bulk.handle("200", "200", old), /expired/);
  assert.equal(expired.calls.filter((c) => c.method === "POST").length, 0);
});

test("eventually consistent packing reads are retried without another packing mutation", async (t) => {
  const f = fixture(t),
    api = f.bulk.getApi(),
    request = api.request.bind(api),
    items = api.items.bind(api);
  let lag = 0;
  api.request = async (path, options) => {
    const result = await request(path, options);
    if (path === "/orders/pack") lag = 2;
    return result;
  };
  api.items = async (id) => {
    const result = await items(id);
    if (
      lag > 0 &&
      result.items.some(
        (item) => item.status === "PENDING" && item.trackingNumber,
      )
    ) {
      lag--;
      for (const item of result.items) delete item.trackingNumber;
    }
    return result;
  };
  await f.bulk.handle("200", "200", await confirmable(f));
  assert.match(f.replies.at(-1).text, /2 Ready to Ship/);
  assert.equal(f.calls.filter((c) => c.path === "/orders/pack").length, 2);
});
