export const ACTIVE_RETURN_CLAIM_STATES = [
  "PENDING_ADMIN_REVIEW",
  "AWAITING_CUSTOMER_EVIDENCE",
  "APPROVED_BY_ADMIN",
  "DISTRIBUTOR_RETURN_PENDING",
  "DISTRIBUTOR_RETURN_PROCESSING",
  "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW",
  "DISTRIBUTOR_REFUND_REVIEW",
  "SUBMITTING",
  "NCM_SUBMISSION_UNKNOWN",
  "NCM_REJECTED",
  "NCM_RETURN_INITIATED",
  "RETURN_IN_TRANSIT",
  "RECEIVED_AT_WAREHOUSE",
  "REFUND_PENDING",
];

export const ACTIVE_EXCHANGE_CLAIM_STATES = [
  "REQUESTED",
  "AWAITING_CUSTOMER_EVIDENCE",
  "APPROVED",
  "APPROVED_FOR_DISTRIBUTOR",
  "SUBMITTING",
  "NCM_SUBMISSION_UNKNOWN",
  "NCM_WAYBILLS_VERIFYING",
  "NCM_MANUAL_REQUIRED",
  "NCM_REJECTED",
  "NCM_CREATED",
  "RETURN_PICKUP_COMPLETE",
  "RETURN_RECEIVED",
  "INSPECTED",
  "COMPLETED",
  "IN_PROGRESS",
];

const parseArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

export const getDeliveredExchangeReplacementItems = (exchangeRequests) =>
  exchangeRequests.flatMap((request) => {
    if (!request.replacementDeliveredAt || !request.id) return [];
    const deliveredAt = new Date(request.replacementDeliveredAt);
    if (Number.isNaN(deliveredAt.getTime())) return [];
    return parseArray(request.replacementItems)
      .filter((item) => String(item.productId || "") && Number.isInteger(Number(item.quantity)) && Number(item.quantity) > 0)
      .map((item) => {
        const unitPrice = Number(item.unitPrice ?? item.purchasedUnitPrice ?? item.price ?? 0);
        const quantity = Number(item.quantity);
        return {
          ...item,
          unitPrice,
          purchasedUnitPrice: unitPrice,
          price: unitPrice,
          quantity,
          returnableNetLineTotal: (Math.round(unitPrice * 100) * quantity / 100).toFixed(2),
          sourceExchangeRequestId: request.id,
          returnExchangeDeliveredAt: deliveredAt.toISOString(),
        };
      });
  });

export const lockAndGetOrderReturnExchangeClaims = async (tx, orderId) => {
  const lockedOrders = await tx.$queryRaw`
    SELECT id
    FROM \`Order\`
    WHERE id = ${orderId}
    FOR UPDATE
  `;
  if (!lockedOrders.length) {
    throw Object.assign(new Error("Order not found while reserving return or exchange items."), {
      code: "ORDER_NOT_FOUND",
      status: 404,
    });
  }

  const [returns, exchanges] = await Promise.all([
    tx.customerReturn.findMany({
      where: {
        orderId,
        OR: [
          { lifecycleStatus: { in: ACTIVE_RETURN_CLAIM_STATES } },
          { lifecycleStatus: "REFUNDED" },
          { requestKey: null, refundStatus: "COMPLETED" },
        ],
      },
      select: { items: true },
    }),
    tx.orderExchangeRequest.findMany({
      where: {
        orderId,
        status: { in: ACTIVE_EXCHANGE_CLAIM_STATES },
      },
      select: {
        items: true,
        replacementItems: true,
        replacementDeliveredAt: true,
        id: true,
      },
    }),
  ]);

  return [...returns, ...exchanges];
};
