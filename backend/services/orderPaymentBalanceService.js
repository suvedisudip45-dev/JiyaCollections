import { accountingDecimal, quantizeNprAmount } from "./accountingDecimal.js";
import { effectiveOrderPricingSnapshot, pricingSnapshotAmounts } from "./checkoutPricingService.js";

export const getOrderGrossPayableAmount = (order) => {
  const amounts = pricingSnapshotAmounts(order);
  const payable = accountingDecimal(amounts.finalPayableTotal, "Order total");
  const total = effectiveOrderPricingSnapshot(order)
    ? payable
    : payable.plus(accountingDecimal(amounts.deliveryFee || "0", "Delivery fee"));
  if (total.isNegative()) {
    throw Object.assign(new Error("Order collection amount is invalid."), {
      code: "INVALID_COLLECTION_AMOUNT",
      statusCode: 409,
    });
  }
  return quantizeNprAmount(total);
};

const calculateOrderOutstandingAmount = (order, prepaidAmount, collectedAmount) => {
  const outstanding = getOrderGrossPayableAmount(order)
    .minus(prepaidAmount)
    .minus(collectedAmount);
  return quantizeNprAmount(outstanding.greaterThan(0) ? outstanding : accountingDecimal("0"));
};

export const getOrderPrepaidAmount = async (client, orderId) => {
  if (!client?.orderAdminPaymentReceipt?.aggregate || !orderId) return accountingDecimal("0");
  const result = await client.orderAdminPaymentReceipt.aggregate({
    where: { orderId },
    _sum: { amount: true },
  });
  return accountingDecimal(String(result?._sum?.amount || 0), "Recorded customer prepayments");
};

export const getOrdersOutstandingAmounts = async (
  client,
  orders,
  { includeVerifiedCustomerCollections = false } = {},
) => {
  const validOrders = (Array.isArray(orders) ? orders : []).filter((order) => order?.id);
  const orderIds = [...new Set(validOrders.map((order) => order.id))];
  if (!orderIds.length) return new Map();

  const [prepaidRows, collectionRows] = await Promise.all([
    client.orderAdminPaymentReceipt.groupBy({
      by: ["orderId"],
      where: { orderId: { in: orderIds } },
      _sum: { amount: true },
    }),
    includeVerifiedCustomerCollections
      ? client.distributorCashEvent.groupBy({
          by: ["orderId"],
          where: {
            orderId: { in: orderIds },
            eventType: "CUSTOMER_COLLECTION",
            status: { in: ["VERIFIED", "POSTED"] },
          },
          _sum: { amount: true },
        })
      : Promise.resolve([]),
  ]);
  const amountByOrderId = (rows, fieldName) => new Map(rows.map((row) => [
    row.orderId,
    accountingDecimal(String(row._sum?.amount || 0), fieldName),
  ]));
  const prepaidByOrderId = amountByOrderId(prepaidRows, "Recorded customer prepayments");
  const collectedByOrderId = amountByOrderId(collectionRows, "Verified customer collections");

  return new Map(validOrders.map((order) => [
    order.id,
    calculateOrderOutstandingAmount(
      order,
      prepaidByOrderId.get(order.id) || accountingDecimal("0"),
      collectedByOrderId.get(order.id) || accountingDecimal("0"),
    ),
  ]));
};

export const getOrderOutstandingAmount = async (
  client,
  order,
  {
    includeVerifiedCustomerCollections = false,
    verifiedCustomerCollections = undefined,
  } = {},
) => {
  const prepaid = await getOrderPrepaidAmount(client, order.id);
  let collected = accountingDecimal("0");
  if (verifiedCustomerCollections !== undefined) {
    collected = accountingDecimal(
      String(verifiedCustomerCollections),
      "Verified customer collections",
    );
  } else if (includeVerifiedCustomerCollections && client?.distributorCashEvent?.aggregate) {
    const result = await client.distributorCashEvent.aggregate({
      where: {
        orderId: order.id,
        eventType: "CUSTOMER_COLLECTION",
        status: { in: ["VERIFIED", "POSTED"] },
      },
      _sum: { amount: true },
    });
    collected = accountingDecimal(String(result?._sum?.amount || 0), "Verified customer collections");
  }
  return calculateOrderOutstandingAmount(order, prepaid, collected);
};
