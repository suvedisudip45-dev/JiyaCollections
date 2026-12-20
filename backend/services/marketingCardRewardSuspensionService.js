const REWARD_STATUSES_THAT_CAN_BE_SUSPENDED = new Set(["CLAIMED", "REDEEMED"]);
const toIsoString = (value) => value instanceof Date ? value.toISOString() : value || null;

const findCard = (client, cardId) => client.marketingCard.findUnique({
  where: { id: cardId },
  select: {
    id: true,
    cardCode: true,
    physicalStatus: true,
    exchangeLockRequestId: true,
    hasBenefit: true,
    benefitId: true,
    benefit: {
      select: {
        id: true,
        name: true,
        benefitType: true,
        status: true,
      },
    },
    campaign: {
      select: {
        name: true,
        isOwnStore: true,
      },
    },
  },
});

const findRedemption = (client, cardId, benefitId) => client.marketingBenefitRedemption.findUnique({
  where: { cardId_benefitId: { cardId, benefitId } },
  select: {
    id: true,
    status: true,
    claimedAt: true,
    rewardExpiresAt: true,
    redeemedAt: true,
    suspendedFromStatus: true,
    suspendedAt: true,
    suspensionReason: true,
    suspendedForReturnId: true,
    giftRewardEntitlement: {
      select: {
        status: true,
        assignedAt: true,
        fulfilledAt: true,
      },
    },
  },
});

const toSnapshot = (card, redemption) => {
  const rewardStatus = card.hasBenefit && card.benefit
    ? redemption?.status || "AVAILABLE"
    : "NO_BENEFIT";
  const effectiveStatus = rewardStatus === "SUSPENDED"
    ? redemption?.suspendedFromStatus
    : rewardStatus;
  const partnerBenefitProvided = Boolean(
    card.campaign && !card.campaign.isOwnStore && redemption?.redeemedAt && effectiveStatus === "REDEEMED",
  );
  const giftEntitlementStatus = redemption?.giftRewardEntitlement?.status || null;
  const ownStoreBenefitApplied = Boolean(
    card.campaign?.isOwnStore && (
      (redemption?.redeemedAt && effectiveStatus === "REDEEMED") ||
      ["ASSIGNED", "FULFILLED"].includes(giftEntitlementStatus)
    ),
  );

  return {
    cardId: card.id,
    cardCode: card.cardCode,
    cardStatus: card.physicalStatus,
    exchangeLocked: Boolean(card.exchangeLockRequestId),
    benefitName: card.benefit?.name || null,
    benefitType: card.benefit?.benefitType || null,
    benefitStatus: card.benefit?.status || null,
    campaignName: card.campaign?.name || null,
    rewardStatus,
    previousRewardStatus: rewardStatus === "SUSPENDED" ? redemption?.suspendedFromStatus || null : null,
    rewardSuspended: rewardStatus === "SUSPENDED",
    benefitEnabled: Boolean(
      card.hasBenefit && card.benefit?.status === "ACTIVE" && card.physicalStatus !== "CANCELLED",
    ),
    partnerBenefitProvided,
    ownStoreBenefitApplied,
    ownStoreRewardEntitlementStatus: giftEntitlementStatus,
    benefitProvidedAt: partnerBenefitProvided || ownStoreBenefitApplied
      ? toIsoString(
          redemption?.giftRewardEntitlement?.fulfilledAt ||
          redemption?.giftRewardEntitlement?.assignedAt ||
          redemption?.redeemedAt,
        )
      : null,
    suspendedAt: toIsoString(redemption?.suspendedAt),
    suspendedByReturn: redemption?.suspensionReason === "CUSTOMER_RETURN_REQUESTED",
    suspendedForReturnId: redemption?.suspendedForReturnId || null,
    redemptionId: redemption?.id || null,
    claimedAt: toIsoString(redemption?.claimedAt),
    rewardExpiresAt: toIsoString(redemption?.rewardExpiresAt),
    redeemedAt: toIsoString(redemption?.redeemedAt),
  };
};

export const getMarketingCardRewardSnapshot = async ({ client, cardId }) => {
  if (!cardId) return null;
  const card = await findCard(client, cardId);
  if (!card) return null;
  const redemption = card.benefitId
    ? await findRedemption(client, card.id, card.benefitId)
    : null;
  return toSnapshot(card, redemption);
};

export const suspendMarketingCardRewardForReturn = async ({
  client,
  orderId,
  customerId,
  returnId,
  now = new Date(),
}) => {
  const orderCard = await client.marketingCardOrder.findFirst({
    where: { orderId },
    select: { cardId: true },
  });
  if (!orderCard?.cardId) return null;

  const card = await findCard(client, orderCard.cardId);
  if (!card) return null;
  if (!card.hasBenefit || !card.benefitId || !card.benefit) {
    return toSnapshot(card, null);
  }

  const redemption = await findRedemption(client, card.id, card.benefitId);
  if (redemption?.status === "SUSPENDED") {
    return {
      ...toSnapshot(card, redemption),
      suspendedByThisReturn: redemption.suspendedForReturnId === returnId,
      previousRewardStatus: redemption.suspendedFromStatus || null,
      createdSuspensionRecord: false,
    };
  }
  if (redemption && !REWARD_STATUSES_THAT_CAN_BE_SUSPENDED.has(redemption.status)) {
    return toSnapshot(card, redemption);
  }

  let updatedRedemption;
  if (redemption) {
    const updated = await client.marketingBenefitRedemption.updateMany({
      where: { id: redemption.id, status: redemption.status },
      data: {
        status: "SUSPENDED",
        suspendedFromStatus: redemption.status,
        suspendedAt: now,
        suspensionReason: "CUSTOMER_RETURN_REQUESTED",
        suspendedForReturnId: returnId,
      },
    });
    if (updated.count !== 1) {
      const error = new Error("The marketing-card reward changed while the return was being submitted.");
      error.code = "MARKETING_CARD_REWARD_SUSPENSION_CONFLICT";
      throw error;
    }
    updatedRedemption = {
      ...redemption,
      status: "SUSPENDED",
      suspendedFromStatus: redemption.status,
      suspendedAt: now,
      suspensionReason: "CUSTOMER_RETURN_REQUESTED",
      suspendedForReturnId: returnId,
    };
  } else {
    updatedRedemption = await client.marketingBenefitRedemption.create({
      data: {
        cardId: card.id,
        benefitId: card.benefitId,
        customerId,
        status: "SUSPENDED",
        redeemedAt: null,
        suspendedAt: now,
        suspensionReason: "CUSTOMER_RETURN_REQUESTED",
        suspendedForReturnId: returnId,
      },
      select: {
        id: true,
        status: true,
        claimedAt: true,
        rewardExpiresAt: true,
        redeemedAt: true,
        suspendedFromStatus: true,
        suspendedAt: true,
        suspensionReason: true,
        suspendedForReturnId: true,
        giftRewardEntitlement: {
          select: {
            status: true,
            assignedAt: true,
            fulfilledAt: true,
          },
        },
      },
    });
  }

  await client.marketingCardEvent.create({
    data: {
      cardId: card.id,
      eventType: "CARD_REWARD_SUSPENDED_AFTER_RETURN_REQUEST",
      actorRole: "SYSTEM",
      fromStatus: redemption?.status || "AVAILABLE",
      toStatus: "SUSPENDED",
      referenceId: returnId,
      metadata: { returnId, previousRewardStatus: redemption?.status || "AVAILABLE" },
    },
  });

  return {
    ...toSnapshot(card, updatedRedemption),
    suspendedByThisReturn: true,
    previousRewardStatus: redemption?.status || "AVAILABLE",
    createdSuspensionRecord: !redemption,
  };
};

export const restoreMarketingCardRewardAfterReturnRejection = async ({
  client,
  rewardSnapshot,
  returnId,
}) => {
  if (!rewardSnapshot?.suspendedByThisReturn || rewardSnapshot.suspendedForReturnId !== returnId) {
    return false;
  }

  const card = await findCard(client, rewardSnapshot.cardId);
  if (!card || !card.benefitId) return false;

  let changed = false;
  if (rewardSnapshot.createdSuspensionRecord) {
    const removed = await client.marketingBenefitRedemption.deleteMany({
      where: {
        id: rewardSnapshot.redemptionId,
        status: "SUSPENDED",
        suspendedForReturnId: returnId,
      },
    });
    changed = removed.count === 1;
  } else {
    const restored = await client.marketingBenefitRedemption.updateMany({
      where: {
        id: rewardSnapshot.redemptionId,
        status: "SUSPENDED",
        suspendedForReturnId: returnId,
      },
      data: {
        status: rewardSnapshot.previousRewardStatus,
        suspendedFromStatus: null,
        suspendedAt: null,
        suspensionReason: null,
        suspendedForReturnId: null,
      },
    });
    changed = restored.count === 1;
  }

  if (changed) {
    await client.marketingCardEvent.create({
      data: {
        cardId: card.id,
        eventType: "CARD_REWARD_RESTORED_AFTER_RETURN_REJECTION",
        actorRole: "SYSTEM",
        fromStatus: "SUSPENDED",
        toStatus: rewardSnapshot.createdSuspensionRecord ? "AVAILABLE" : rewardSnapshot.previousRewardStatus,
        referenceId: returnId,
        metadata: { returnId },
      },
    });
  }
  return changed;
};

export const releaseMarketingCardExchangeLock = async ({
  client,
  cardId,
  exchangeRequestId,
  reason,
}) => {
  if (!cardId || !exchangeRequestId) return false;
  const card = await client.marketingCard.findUnique({
    where: { id: cardId },
    select: { id: true, physicalStatus: true, exchangeLockRequestId: true },
  });
  if (!card || card.exchangeLockRequestId !== exchangeRequestId) return false;

  const released = await client.marketingCard.updateMany({
    where: { id: cardId, exchangeLockRequestId: exchangeRequestId },
    data: { exchangeLockRequestId: null },
  });
  if (released.count !== 1) return false;

  await client.marketingCardEvent.create({
    data: {
      cardId,
      eventType: "CARD_EXCHANGE_LOCK_RELEASED",
      actorRole: "SYSTEM",
      fromStatus: card.physicalStatus,
      toStatus: card.physicalStatus,
      referenceId: exchangeRequestId,
      metadata: { exchangeRequestId, reason, rewardRetained: true },
    },
  });
  return true;
};
