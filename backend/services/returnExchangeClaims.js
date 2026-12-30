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
      select: { items: true },
    }),
  ]);

  return [...returns, ...exchanges];
};
