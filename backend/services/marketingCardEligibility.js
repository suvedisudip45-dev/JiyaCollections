const isDelivered = (order) => {
  const status = `${String(order?.status || "")} ${String(order?.fulfillmentStatus || "")}`.toLowerCase();
  return status.includes("delivered");
};

const getCardOrderEligibilityFailure = (
  card,
  customerId,
  {
    ownershipMessage = "This card does not belong to this customer account.",
    deliveryMessage = "This card is not eligible because the related order is not marked as delivered.",
  } = {}
) => {
  const isDistributorAssignedOwnStoreCard = Boolean(card?.campaign?.isOwnStore && card.assignedDistributorId);
  if (card?.campaign?.isOwnStore && !isDistributorAssignedOwnStoreCard) {
    const hasCustomerDistribution = Boolean(
      card.isPublic ||
      String(card.assignedOrganization || "").trim() ||
      card.assignedPartnerId
    );
    return hasCustomerDistribution
      ? null
      : {
        code: "MARKETING_CARD_NOT_ELIGIBLE",
        message: "This card has not been assigned for customer distribution.",
      };
  }
  if (
    isDistributorAssignedOwnStoreCard &&
    (
      !card.orderLink?.order?.userId ||
      card.orderLink.distributorId !== card.assignedDistributorId
    )
  ) {
    return { code: "MARKETING_CARD_NOT_ELIGIBLE", message: deliveryMessage };
  }
  if (card.orderLink?.order?.userId && card.orderLink.order.userId !== customerId) {
    return { code: "MARKETING_CARD_FORBIDDEN", message: ownershipMessage };
  }
  if (!card.orderLink?.order || !isDelivered(card.orderLink.order)) {
    return { code: "MARKETING_CARD_NOT_ELIGIBLE", message: deliveryMessage };
  }
  return null;
};

export const isCardOrderEligible = (card, customerId) => (
  !getCardOrderEligibilityFailure(card, customerId)
);

export const assertCardOrderEligibility = (card, customerId, options) => {
  const failure = getCardOrderEligibilityFailure(card, customerId, options);
  if (!failure) return;
  const error = new Error(failure.message);
  error.code = failure.code;
  throw error;
};
