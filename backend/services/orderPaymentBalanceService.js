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

export const getOrderPrepaidAmount = async (client, orderId) => {
  if (!client?.orderAdminPaymentReceipt?.aggregate || !orderId) return accountingDecimal("0");
  const result = await client.orderAdminPaymentReceipt.aggregate({
    where: { orderId },
    _sum: { amount: true },
  });
  return accountingDecimal(String(result?._sum?.amount || 0), "Recorded customer prepayments");
};

export const getOrderOutstandingAmount = async (
  client,
  order,
  { includeVerifiedCustomerCollections = false } = {},
) => {
  const total = getOrderGrossPayableAmount(order);
  const prepaid = await getOrderPrepaidAmount(client, order.id);
  let collected = accountingDecimal("0");
  if (includeVerifiedCustomerCollections && client?.distributorCashEvent?.aggregate) {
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
  const outstanding = total.minus(prepaid).minus(collected);
  return quantizeNprAmount(outstanding.greaterThan(0) ? outstanding : accountingDecimal("0"));
};
