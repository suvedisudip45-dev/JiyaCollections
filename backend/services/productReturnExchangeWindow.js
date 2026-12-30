export const DEFAULT_RETURN_EXCHANGE_WINDOW_DAYS = 7;
const MAX_RETURN_EXCHANGE_WINDOW_DAYS = 365;
const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;

const fail = (message, code, status = 409) => Object.assign(new Error(message), { code, status });

const toDate = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date
    ? new Date(value.getTime())
    : new Date(typeof value === "bigint" ? Number(value) : value);
  return Number.isNaN(date.getTime()) ? null : date;
};

export const getOrderDeliveredAt = (order) => (
  toDate(
    order?.deliveryOrder?.deliveredAt ||
    order?.assignment?.deliveredAt ||
    order?.distributorDelivery?.deliveredAt ||
    order?.date,
  )
);

export const snapshotReturnExchangeWindow = async ({ client, order, items }) => {
  const orderDeliveredAt = getOrderDeliveredAt(order);

  const missingProductIds = [...new Set(items
    .filter((item) => item.returnExchangeWindowDays === undefined || item.returnExchangeWindowDays === null)
    .map((item) => String(item.productId || ""))
    .filter(Boolean))];
  const products = missingProductIds.length
    ? await client.product.findMany({
      where: { id: { in: missingProductIds } },
      select: { id: true, returnExchangeWindowDays: true },
    })
    : [];
  const windowsByProductId = new Map(products.map((product) => [product.id, product.returnExchangeWindowDays]));

  return items.map((item) => {
    const deliveredAt = toDate(item.returnExchangeDeliveredAt) || orderDeliveredAt;
    if (!deliveredAt) {
      throw fail("The delivered order has no valid delivery date for return or exchange eligibility.", "RETURN_EXCHANGE_DELIVERY_DATE_MISSING");
    }
    const rawDays = item.returnExchangeWindowDays ??
      windowsByProductId.get(String(item.productId || "")) ??
      DEFAULT_RETURN_EXCHANGE_WINDOW_DAYS;
    const days = Number(rawDays);
    if (!Number.isInteger(days) || days < 0 || days > MAX_RETURN_EXCHANGE_WINDOW_DAYS) {
      throw fail("A product has an invalid return and exchange window.", "RETURN_EXCHANGE_WINDOW_INVALID");
    }
    return {
      ...item,
      returnExchangeWindowDays: days,
      returnExchangeDeliveredAt: deliveredAt.toISOString(),
      returnExchangeExpiresAt: new Date(deliveredAt.getTime() + days * DAY_IN_MILLISECONDS).toISOString(),
    };
  });
};

export const recordAdminReturnExchangeWindowOverride = (items, at = new Date()) => (
  items.map((item) => ({
    ...item,
    adminReturnExchangeWindowOverrideAt: at.toISOString(),
  }))
);

export const hasAdminReturnExchangeWindowOverride = (items) => (
  Array.isArray(items) && items.some((item) => (
    typeof item?.adminReturnExchangeWindowOverrideAt === "string" &&
    !Number.isNaN(Date.parse(item.adminReturnExchangeWindowOverrideAt))
  ))
);

export const assertCustomerReturnExchangeWindowOpen = (items, now = new Date()) => {
  const nowTime = now.getTime();
  const notYetDeliveredItem = items.find((item) => nowTime < new Date(item.returnExchangeDeliveredAt).getTime());
  if (notYetDeliveredItem) {
    throw fail("Customer returns and exchanges are available only after confirmed delivery.", "RETURN_EXCHANGE_NOT_DELIVERED");
  }
  const expiredItem = items.find((item) => (
    Number(item.returnExchangeWindowDays) === 0 ||
    nowTime > new Date(item.returnExchangeExpiresAt).getTime()
  ));
  if (expiredItem) {
    throw fail(
      `The customer return and exchange period for ${expiredItem.name || "this product"} has expired.`,
      "RETURN_EXCHANGE_WINDOW_EXPIRED",
    );
  }
};
