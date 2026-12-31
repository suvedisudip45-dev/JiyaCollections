const normalize = (value) => String(value || "").trim().toUpperCase();

export const isOrderDeliveredForReturnExchange = ({ order, assignment } = {}) => (
  normalize(order?.status) === "DELIVERED" ||
  normalize(order?.fulfillmentStatus) === "DELIVERED" ||
  normalize(order?.deliveryOrder?.state) === "DELIVERED" ||
  normalize(assignment?.status) === "DELIVERED"
);

export const resolveReturnExchangeRoute = ({ assignment, deliveryOrder, order } = {}) => {
  const assignmentDeliveryType = normalize(assignment?.deliveryType);
  const deliveryType = normalize(deliveryOrder?.deliveryType);
  const hasNcmOrder = Number.isInteger(Number(deliveryOrder?.ncmOrderId)) && Number(deliveryOrder.ncmOrderId) > 0;

  if (
    normalize(order?.orderType) === "DIRECT_DISTRIBUTOR"
    && normalize(order?.directOrderType) === "HUB_VISIT"
  ) {
    const orderDistributorId = String(order.distributorId || "").trim();
    const assignmentDistributorId = String(assignment?.distributorId || "").trim();
    if (
      !orderDistributorId
      || !assignmentDistributorId
      || orderDistributorId !== assignmentDistributorId
    ) {
      return null;
    }
    return { route: "DISTRIBUTOR", distributorId: orderDistributorId };
  }

  if (hasNcmOrder || assignmentDeliveryType === "NCM" || (deliveryType && deliveryType !== "SELF_DELIVERY")) {
    return { route: "NCM", distributorId: null };
  }

  if (assignment?.distributorId && assignmentDeliveryType === "SELF_DELIVERY") {
    return { route: "DISTRIBUTOR", distributorId: assignment.distributorId };
  }

  return null;
};

export const getOriginalDeliveryDistributorId = ({
  deliveryOrder,
  storedDistributorId,
  assignment,
} = {}) => deliveryOrder?.distributorId || storedDistributorId || assignment?.distributorId || null;
