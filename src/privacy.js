// Live-data deletion is separate from disconnect. Audit and backup retention is disclosed to the user.
export function eraseSeller(store, user) {
  const credits=store.db.prepare('SELECT available,held,used FROM billing_credits WHERE user=?').get(user);
  const account=store.get('billingAccount:'+user),bonus=account?.bonus;
  const freeRemaining=Math.max(0,(account?.trial?.granted||0)-Math.max(0,(credits?.used||0)-(bonus?.used||0)))+(bonus?.available||0)+(bonus?.held||0);
  if(credits && credits.available+credits.held>freeRemaining)throw Error('Your account still has order credits or reserved alerts. Contact support to resolve the balance before deleting your account.');
  const owned = store.db
    .prepare("SELECT k FROM kv WHERE k LIKE 'sellerShop:%'")
    .all()
    .map((row) => store.get(row.k))
    .filter((shop) => shop?.owner === user);
  const ownedIds = new Set(owned.map((shop) => shop.id));
  return store.transaction(() => {
    store.remove("onboarding:"+user);
    for (const { k } of store.db
      .prepare("SELECT k FROM kv WHERE k LIKE 'sellerShop:%'")
      .all()) {
      const shop = store.get(k);
      if (ownedIds.has(shop.id)) {
        store.remove(k);
        continue;
      }
      if (shop.staff?.[user]) {
        const staff = { ...shop.staff };
        delete staff[user];
        store.set(k, { ...shop, staff });
      }
    }
    for (const { k } of store.db
      .prepare(
        "SELECT k FROM kv WHERE k LIKE 'sellerMembership:%' OR k LIKE 'labelSheet:%'",
      )
      .all()) {
      const value = store.get(k);
      store.set(
        k,
        value.filter((item) =>
          typeof item === "string"
            ? !ownedIds.has(item.replace("sellerShop:", ""))
            : !ownedIds.has(item.shopId),
        ),
      );
    }
    for (const { k } of store.db.prepare("SELECT k FROM kv").all()) {
      if(k.startsWith("freePilotInvite:")&&store.get(k)?.usedBy===user){store.remove(k);continue;}
      if(k.startsWith("bulk:"+user+":")){store.remove(k);continue;}
      if(k.startsWith("staff:")){store.set(k,(store.get(k)||[]).filter(member=>member.id!==user));continue;}
      if (
        [
          `onboarding:${user}`,
          `sellerMembership:${user}`,
          `labelSheet:${user}`,
          `productDraft:${user}`,
          `subscription:${user}`,
          `billingAccount:${user}`,
          `billingReceiptFlow:${user}`,
          `billingLow:${user}`,
          `telegramMenu:${user}`,
          `vendorProgress:${user}`,
          `sellerSchedule:${user}`,
          `sellerAlert:account:${user}`,
        ].includes(k) ||
        k.startsWith(`sellerCredential:${user}:`) ||
        k === `sellerCredential:${user}` ||
        k.startsWith(`productPending:${user}:`)
      )
        store.remove(k);
      else if (
        ["sellerAlert:", "shipment:", "shipmentEvent:", "dropoff:", "autoFulfillment:", "autoJob:", "autoLabels:", "sellerAlertSent:", "sellerOrderDiscovery:", "sellerOrderTelegram:", "cancelledAlert:", "cancellationDone:"].some(
          (prefix) =>
            [...ownedIds].some(
              (id) => k === prefix + id || k.startsWith(prefix + id + ":"),
            ),
        )
      )
        store.remove(k);
      else if (
        /^(staffInvite|toolFeed|sellerFeed|serviceNotice|supportNotice|billingGift|autoAdminNotice):/.test(
          k,
        )
      ) {
        const value = store.get(k);
        if (
          value?.user === user ||
          value?.owner === user ||
          value?.sourceOwner === user ||
          ownedIds.has(value?.shopId)
        )
          store.remove(k);
      }
    }
    for (const shop of owned)
      if (
        shop.credentialKey &&
        !store.db
          .prepare("SELECT k FROM kv WHERE k LIKE 'sellerShop:%'")
          .all()
          .some((row) => store.get(row.k)?.credentialKey === shop.credentialKey)
      )
        store.remove(shop.credentialKey);
    store.set(
      "sellerAlertShops",
      (store.get("sellerAlertShops") || []).filter((id) => !ownedIds.has(id)),
    );
    store.set(
      "sellerAlertAccounts",
      (store.get("sellerAlertAccounts") || []).filter((id) => id !== user),
    );
    store.set(
      "shipmentWatches",
      (store.get("shipmentWatches") || []).filter(
        (w) => w.owner !== user && !ownedIds.has(w.shopId),
      ),
    );
    store.set(
      "supportTickets",
      (store.get("supportTickets") || []).filter(
        (ticket) => ticket.user !== user,
      ),
    );
    store.set(
      "serviceActivity",
      (store.get("serviceActivity") || []).filter(
        (event) => event.user !== user && !ownedIds.has(event.shopId),
      ),
    );
    store.db.prepare('DELETE FROM alert_deliveries WHERE owner=?').run(user);
    for(const table of ['billing_invoices','billing_order_usage','billing_credits'])store.db.prepare('DELETE FROM '+table+' WHERE user=?').run(user);
    // Retain a hashed deduplication marker without the seller or invoice link.
    store.db.prepare("UPDATE billing_payments SET user='',invoice_id=reference_digest WHERE user=?").run(user);
    for (const id of ownedIds) {
      store.db.prepare("DELETE FROM notifications WHERE tenant=?").run(id);
      store.db.prepare('DELETE FROM alert_deliveries WHERE tenant=?').run(id);
    }
    for (const table of ["telegram_jobs", "telegram_replies"])
      store.db.prepare("DELETE FROM " + table + " WHERE tenant=?").run(user);
    for (const row of store.db
      .prepare("SELECT id,body FROM write_operations")
      .all()) {
      const event = JSON.parse(store.unseal(row.body));
      if (event.account === user || ownedIds.has(event.shopId))
        store.db.prepare("DELETE FROM write_operations WHERE id=?").run(row.id);
    }
    store.audit({
      at: Date.now(),
      user,
      action: "Live seller data erased",
      shops: ownedIds.size,
    });
    return ownedIds.size;
  });
}

