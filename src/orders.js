const normalized = (value) =>
  typeof value === "string"
    ? value.toUpperCase().replaceAll("-", "_")
    : undefined;
export function orderMightBelong(order, shopId) {
  const id = shopId.toLowerCase();
  if (typeof order.shopId === "string")
    return order.shopId.toLowerCase() === id;
  if (Array.isArray(order.shopIds))
    return order.shopIds.some(
      (value) => typeof value === "string" && value.toLowerCase() === id,
    );
  // Missing summary identity is not proof of ownership; verify through scoped items.
  return true;
}
export async function verifiedOrder(api, order, shopId, status) {
  if (!orderMightBelong(order, shopId)) return null;
  const current = normalized(order.status);
  const wanted = status ? status.split(',').map(normalized) : [];
  const matches = value => !wanted.length || wanted.includes(normalized(value));
  let items;
  if (
    !order.shopId ||
    !current ||
    order.hasMultipleStatus ||
    !matches(current)
  ) {
    ({ items } = await api.items(order.id));
    if (
      !Array.isArray(items) ||
      !items.length ||
      items.some((item) => item.shopId?.toLowerCase() !== shopId.toLowerCase())
    )
      throw Error("Order ownership could not be verified");
    if (!items.some((item) => matches(item.status)))
      return null;
  } else if (!matches(current)) return null;
  const states = items
    ? [...new Set(items.map((item) => normalized(item.status)).filter(Boolean))]
    : [current];
  return {
    ...order,
    shopId: shopId.toLowerCase(),
    number: order.number || order.orderNumber || order.id,
    status: states.length === 1 ? states[0] : "MIXED",
    itemStatuses: states,
  };
}
