import { setTimeout as wait } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { apiDate } from "./jumia.js";
import { orderMightBelong } from "./orders.js";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const button = (text, data) => [{ text, callback_data: "bulk:" + data }];
const home = [{ text: "🏠 Dashboard", callback_data: "home:menu" }];

export class BulkFulfillment {
  constructor(deps) {
    Object.assign(this, deps);
    this.busy = new Set();
    this.pause ||= wait;
  }
  key(user, id) {
    return "bulk:" + user + ":" + id;
  }
  save(user, state) {
    this.store.set(this.key(user, state.id), state);
  }
  async access(user, shopId) {
    const shop = (await this.shops(user)).find((shop) => shop.id === shopId);
    if (!shop || (shop.owner !== user && shop.staff?.[user] !== "packing"))
      throw Error("Only the owner or packing staff can fulfil these orders.");
    const error = this.writeError(shop.owner);
    if (error) throw Error(error);
    return shop;
  }
  async items(api, id, shopId) {
    const { items } = await api.items(id);
    if (
      !Array.isArray(items) ||
      !items.length ||
      items.some(
        (item) => item.shopId?.toLowerCase() !== shopId || !uuid.test(item.id),
      )
    )
      throw Error("Order items could not be verified for this shop.");
    return items;
  }
  async readUntil(api, id, shopId, predicate) {
    let items;
    for (const pause of [0, 1000, 3000]) {
      if (pause) await this.pause(pause);
      items = await this.items(api, id, shopId);
      if (predicate(items)) break;
    }
    return items;
  }
  async start(user, chat, shopId) {
    const shop = await this.access(user, shopId),
      api = this.getApi(shop, user),
      end = Date.now(),
      orders = [];
    for await (const page of api.orders({
      status: "PENDING",
      size: 50,
      sort: "ASC",
      updatedAfter: apiDate(end - 89 * 86400000),
      updatedBefore: apiDate(end),
    })) {
      for (const order of page) {
        if (
          !uuid.test(order.id) ||
          !orderMightBelong(order, shopId) ||
          orders.some((row) => row.id === order.id)
        )
          continue;
        const items = (await this.items(api, order.id, shopId)).filter(
          (item) =>
            item.status === "PENDING" &&
            String(item.shipmentType).toLowerCase() === "dropshipping",
        );
        if (items.length)
          orders.push({
            id: order.id,
            number: order.number || order.orderNumber || order.id,
            items,
            selected: true,
          });
        if (orders.length > 100)
          throw Error(
            "More than 100 eligible orders. Use individual fulfilment or narrow the batch; nothing was submitted.",
          );
      }
    }
    if (!orders.length)
      return this.reply(
        chat,
        "No pending dropship items are eligible for bulk fulfilment.",
        [home],
      );
    const state = {
      id: randomUUID(),
      shopId,
      owner: shop.owner,
      orders,
      phase: "selection",
      expires: Date.now() + 1200000,
      created: Date.now(),
      results: [],
    };
    this.save(user, state);
    return this.selection(user, chat, state, 0);
  }
  async selection(user, chat, state, page = 0) {
    const selected = state.orders.filter((order) => order.selected);
    return this.reply(
      chat,
      "📦 Bulk fulfilment\n" +
        selected.length +
        " of " +
        state.orders.length +
        " orders selected across all pages.\nTap an order to include or exclude it. Each order keeps its own package.",
      [
        ...state.orders
          .slice(page * 10, page * 10 + 10)
          .map((order, n) =>
            button(
              (order.selected ? "✅ " : "☐ ") + order.number,
              "toggle:" + state.id + ":" + (page * 10 + n),
            ),
          ),
        ...(page > 0
          ? [button("Previous orders", "page:" + state.id + ":" + (page - 1))]
          : []),
        ...((page + 1) * 10 < state.orders.length
          ? [button("Next orders", "page:" + state.id + ":" + (page + 1))]
          : []),
        button("Select all orders", "all:" + state.id),
        button("Deselect all", "none:" + state.id),
        ...(selected.length
          ? [
              button(
                "Continue · " + selected.length + " orders",
                "providers:" + state.id,
              ),
            ]
          : []),
        button("Cancel batch", "cancel:" + state.id),
        [{text:'⬅️ Back',callback_data:'seller:orders:'+state.shopId+':PENDING'}],
        home,
      ],
    );
  }
  async providersFor(api, items) {
    if (!items.length) return [];
    const rows = [];
    for (let offset = 0; offset < items.length; offset += 25) {
      const result = await api.request("/orders/shipment-providers", {
        query: {
          orderItemId: items.slice(offset, offset + 25).map((item) => item.id),
        },
      });
      if (!Array.isArray(result.orderItems))
        throw Error("Shipment options could not be verified.");
      rows.push(...result.orderItems);
    }
    return this.providers(
      rows,
      items.map((item) => item.id),
    ).filter((provider) => !provider.trackingRequired);
  }
  async choose(user, chat, state) {
    const shop = await this.access(user, state.shopId),
      api = this.getApi(shop, user);
    const unpacked = state.orders
      .filter((order) => order.selected)
      .flatMap((order) => order.items.filter((item) => !item.trackingNumber));
    state.providers = await this.providersFor(api, unpacked);
    if (!unpacked.length) {
      state.provider = null;
      return this.review(user, chat, state);
    }
    if (!state.providers.length)
      return this.reply(
        chat,
        "No shared drop-off centre without a manual tracking-code requirement was returned for this selection. Select fewer orders or pack those orders individually.",
        [button("⬅️ Back", "page:" + state.id + ":0"), home],
      );
    state.phase = "providers";
    this.save(user, state);
    return this.reply(
      chat,
      "Choose one drop-off centre for the selected orders. Centres requiring caller-supplied tracking codes must be handled individually.",
      [
        ...state.providers.map((provider, n) =>
          button(provider.name, "provider:" + state.id + ":" + n),
        ),
        button("⬅️ Back", "page:" + state.id + ":0"),
        home,
      ],
    );
  }
  async review(user, chat, state) {
    const selected = state.orders.filter((order) => order.selected);
    state.phase = "confirm";
    state.confirmToken = randomUUID().replaceAll("-", "").slice(0, 12);
    this.save(user, state);
    return this.reply(
      chat,
      "Review bulk fulfilment\n" +
        selected.length +
        " orders · " +
        selected.reduce((n, order) => n + order.items.length, 0) +
        " items\nCentre for unpacked items: " +
        (state.provider?.name ||
          "Already packed packages retain their centres") +
        "\nAlready-packed packages keep their original centres.\n\n" +
        selected
          .map((order) => order.number + " · " + order.items.length + " items")
          .join("\n") +
        "\n\nConfirm only after physically packing every selected item. The bot will pack eligible items, mark verified packages Ready to Ship, and report each order separately. It will not mark them Shipped.",
      [
        button(
          "I have packed them · Confirm all",
          "confirm:" + state.id + ":" + state.confirmToken,
        ),
        button("Change selection", "page:" + state.id + ":0"),
        button("⬅️ Back", (state.providers?.length ? "providers:" : "page:") + state.id + (state.providers?.length ? "" : ":0")),
        button("Cancel batch", "cancel:" + state.id),
        home,
      ],
    );
  }
  async run(user, chat, state) {
    if (this.busy.has(user) || state.phase !== "confirm")
      throw Error(
        "This batch was already attempted. Refresh its results instead.",
      );
    this.busy.add(user);
    state.phase = "running";
    this.save(user, state);
    try {
      await this.reply(
        chat,
        "Processing " +
          state.orders.filter((order) => order.selected).length +
          " orders. You will receive a per-order report. Do not repeat this batch while it runs.",
        [home],
      );
      for (const order of state.orders.filter((order) => order.selected)) {
        const result = {
          id: order.id,
          number: order.number,
          status: "checking",
        };
        state.results.push(result);
        this.save(user, state);
        try {
          const shop = await this.access(user, state.shopId);
          if (shop.owner !== state.owner)
            throw Error("Shop ownership changed.");
          const api = this.getApi(shop, user),
            ids = order.items.map((item) => item.id);
          let fresh = await this.items(api, order.id, state.shopId);
          if (
            !ids.every((id) =>
              fresh.some(
                (item) =>
                  item.id === id &&
                  ["PENDING", "READY_TO_SHIP"].includes(item.status),
              ),
            )
          )
            throw Error("Selected items changed or are no longer pending.");
          const unpacked = fresh.filter(
            (item) =>
              ids.includes(item.id) &&
              item.status === "PENDING" &&
              !item.trackingNumber,
          );
          if (unpacked.length) {
            if (
              !state.provider ||
              (await this.providersFor(api, unpacked)).every(
                (provider) => provider.id !== state.provider.id,
              )
            )
              throw Error("Selected centre is no longer eligible.");
            result.status = "packing-attempted";
            this.save(user, state);
            try {
              await api.request("/orders/pack", {
                method: "POST",
                body: {
                  orderItems: unpacked.map((item) => ({
                    id: item.id,
                    shipmentProviderId: state.provider.id,
                  })),
                },
              });
            } catch {
              /* Resolve by readback only, never replay a mutation. */
            }
            fresh = await this.readUntil(api, order.id, state.shopId, (rows) =>
              ids.every((id) =>
                rows.some(
                  (item) =>
                    item.id === id &&
                    (item.status === "READY_TO_SHIP" ||
                      (item.status === "PENDING" && item.trackingNumber)),
                ),
              ),
            );
          }
          if (
            !ids.every((id) =>
              fresh.some(
                (item) =>
                  item.id === id &&
                  (item.status === "READY_TO_SHIP" ||
                    (item.status === "PENDING" && item.trackingNumber)),
              ),
            )
          )
            throw Error(
              "Packing was not confirmed for every selected item. Refresh this order before retrying.",
            );
          const ready = fresh.filter(
            (item) =>
              ids.includes(item.id) &&
              item.status === "PENDING" &&
              item.trackingNumber,
          );
          if (ready.length) {
            result.status = "ready-attempted";
            this.save(user, state);
            try {
              await api.request("/orders/ready-to-ship", {
                method: "POST",
                body: { orderItemIds: ready.map((item) => item.id) },
              });
            } catch {
              /* Remote outcome is resolved by readback. */
            }
            fresh = await this.readUntil(api, order.id, state.shopId, (rows) =>
              ids.every((id) =>
                rows.some(
                  (item) => item.id === id && item.status === "READY_TO_SHIP",
                ),
              ),
            );
          }
          if (
            !ids.every((id) =>
              fresh.some(
                (item) => item.id === id && item.status === "READY_TO_SHIP",
              ),
            )
          )
            throw Error(
              "Ready to Ship was not confirmed for every selected item.",
            );
          result.status = "ready";
          result.tracking = [
            ...new Set(
              fresh
                .filter((item) => ids.includes(item.id))
                .map((item) => item.trackingNumber)
                .filter(Boolean),
            ),
          ];
          this.record(user, shop.id, "Bulk order Ready to Ship", order.number);
        } catch (error) {
          result.status = "needs-review";
          result.reason = String(error.message).slice(0, 200);
        }
        this.save(user, state);
      }
      state.phase = "completed";
      state.finishedAt = Date.now();
      this.save(user, state);
      return this.report(user, chat, state);
    } finally {
      this.busy.delete(user);
    }
  }
  async report(user, chat, state) {
    const rows = state.orders
      .filter((order) => order.selected)
      .map(
        (order) =>
          state.results.find((row) => row.id === order.id) || {
            number: order.number,
            status: "not-attempted",
            reason: "Not attempted; inspect order before starting a new batch",
          },
      );
    return this.reply(
      chat,
      "Bulk fulfilment results\n" +
        rows.filter((row) => row.status === "ready").length +
        " Ready to Ship · " +
        rows.filter((row) => row.status !== "ready").length +
        " need review\n\n" +
        rows
          .map(
            (row) =>
              row.number +
              " · " +
              (row.status === "ready"
                ? "✅ Ready to Ship"
                : "⚠️ " +
                  (row.reason || "Interrupted; refresh order before retrying")),
          )
          .join("\n"),
      [
        ...(state.results.some((row) => row.status === "ready")
          ? [button("Download labels for ready orders", "labels:" + state.id)]
          : []),
        button("Refresh batch results", "report:" + state.id),
        [
          {
            text: "Ready to ship orders",
            callback_data: "seller:orders:" + state.shopId + ":READY_TO_SHIP",
          },
        ],
        home,
      ],
    );
  }
  async labels(user, chat, state) {
    const shop = await this.access(user, state.shopId),
      api = this.getApi(shop, user);
    let sent = 0,
      failed = 0;
    for (const row of state.results.filter((row) => row.status === "ready"))
      try {
        const order = state.orders.find((order) => order.id === row.id),
          ids = order.items.map((item) => item.id);
        const items = await this.items(api, row.id, state.shopId);
        const eligible = items.filter(
          (item) =>
            ids.includes(item.id) &&
            ["READY_TO_SHIP", "SHIPPED", "DELIVERED"].includes(item.status),
        );
        if (eligible.length !== ids.length)
          throw Error("Package state changed.");
        const response = await api.request("/orders/print-labels", {
          method: "POST",
          body: { orderItemIds: eligible.map((item) => item.id) },
        });
        const labels = response.success?.labels;
        if (!Array.isArray(labels) || !labels.length)
          throw Error("No labels returned.");
        const expected = new Set(
          eligible.map((item) => item.trackingNumber).filter(Boolean),
        );
        if (
          !expected.size ||
          labels.some(
            (label) =>
              !expected.has(label.trackingNumber) ||
              (Array.isArray(label.orderItemIds) &&
                label.orderItemIds.some((id) => !ids.includes(id))),
          ) ||
          [...expected].some(
            (number) =>
              !labels.some((label) => label.trackingNumber === number),
          )
        )
          throw Error("Labels did not match every selected package.");
        for (const label of labels) {
          await this.sendLabel(chat, label, state.shopId);
          sent++;
        }
      } catch {
        failed++;
      }
    return this.reply(
      chat,
      sent +
        " labels sent · " +
        failed +
        " orders could not supply labels. Labels remain separate per package. Use Shipping labels to arrange saved PDFs on A4.",
      [button("Batch results", "report:" + state.id), home],
    );
  }
  async handle(user, chat, action) {
    const [, operation, id, index] = action.split(":");
    if (operation === "start") return this.start(user, chat, id);
    const state = this.store.get(this.key(user, id));
    if (!state) throw Error("This batch is unavailable to your account.");
    const shop = await this.access(user, state.shopId);
    if (shop.owner !== state.owner) throw Error("Shop ownership changed.");
    if (["report", "labels"].includes(operation))
      return operation === "labels"
        ? this.labels(user, chat, state)
        : this.report(user, chat, state);
    if (state.expires <= Date.now())
      throw Error(
        "Selection expired. Start a new batch; no changes were submitted by this button.",
      );
    if (["running", "completed", "cancelled"].includes(state.phase))
      throw Error(
        "This batch was already attempted or closed. Open its results.",
      );
    if (operation === "confirm") {
      if (index !== state.confirmToken)
        throw Error(
          "This confirmation is from an older selection. Use the latest preview.",
        );
      return this.run(user, chat, state);
    }
    if (operation === "cancel") {
      state.phase = "cancelled";
      this.save(user, state);
      return this.reply(chat, "Batch cancelled. No further actions will run.", [
        home,
      ]);
    }
    if (operation === "provider") {
      if (state.phase !== "providers" || !state.providers[Number(index)])
        throw Error("Centre selection expired.");
      state.provider = state.providers[Number(index)];
      return this.review(user, chat, state);
    }
    if (["toggle", "all", "none", "page"].includes(operation)) {
      state.phase = "selection";
      if (operation === "toggle") {
        const order = state.orders[Number(index)];
        if (!order) throw Error("Unknown order.");
        order.selected = !order.selected;
      }
      if (operation === "all" || operation === "none")
        for (const order of state.orders) order.selected = operation === "all";
      this.save(user, state);
      return this.selection(
        user,
        chat,
        state,
        operation === "page" ? Math.max(0, Number(index) || 0) : 0,
      );
    }
    if (operation === "providers") return this.choose(user, chat, state);
    throw Error("Unknown bulk action.");
  }
}
