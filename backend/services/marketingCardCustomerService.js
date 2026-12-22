import crypto from "node:crypto";
import { prisma } from "../config/db.js";
import { createPendingGiftEntitlement } from "./giftService.js";
import {
  assertMarketingCardNotRejected,
  isMarketingCardRejected,
} from "./marketingCardService.js";
import {
  getRewardExpiresAt,
  isMarketingBenefitClaimable,
} from "../utils/marketingRewardExpiry.js";

const hashToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");

const isDelivered = (order) => {
  const status = `${String(order?.status || "")} ${String(order?.fulfillmentStatus || "")}`.toLowerCase();
  return status.includes("delivered");
};

export const assertCardOrderEligibility = (
  card,
  customerId,
  {
    ownershipMessage = "This card does not belong to this customer account.",
    deliveryMessage = "This card is not eligible because the related order is not marked as delivered.",
  } = {}
) => {
  const isDistributorAssignedOwnStoreCard = Boolean(card.campaign?.isOwnStore && card.assignedDistributorId);
  if (card.campaign?.isOwnStore && !isDistributorAssignedOwnStoreCard) return;
  if (
    isDistributorAssignedOwnStoreCard &&
    (
      !card.orderLink?.order?.userId ||
      card.orderLink.distributorId !== card.assignedDistributorId
    )
  ) {
    const error = new Error(deliveryMessage);
    error.code = "MARKETING_CARD_NOT_ELIGIBLE";
    throw error;
  }
  if (card.orderLink?.order?.userId && card.orderLink.order.userId !== customerId) {
    const error = new Error(ownershipMessage);
    error.code = "MARKETING_CARD_FORBIDDEN";
    throw error;
  }
  if (!card.orderLink?.order || !isDelivered(card.orderLink.order)) {
    const error = new Error(deliveryMessage);
    error.code = "MARKETING_CARD_NOT_ELIGIBLE";
    throw error;
  }
};

const addEvent = (tx, { cardId, eventType, actorId, fromStatus, toStatus, referenceId, metadata }) => tx.marketingCardEvent.create({
  data: { cardId, eventType, actorId, actorRole: "CUSTOMER", fromStatus, toStatus, referenceId, metadata },
});

const campaignWindowIsValid = (campaign, now = new Date()) => {
  if (!campaign) return false;
  // Allow CANCELLED campaigns for already-linked cards; block only for new verifications
  if (!["ACTIVE", "PAUSED"].includes(campaign.status) && campaign.status !== "CANCELLED") return false;
  if (campaign.startsAt && campaign.startsAt > now) return false;
  if (campaign.endsAt && campaign.endsAt < now) return false;
  return true;
};

export const assertCardCanBeScanned = (card) => {
  if (!card.exchangeLockRequestId) return;
  const error = new Error("This card is temporarily locked while an exchange is in progress.");
  error.code = "MARKETING_CARD_EXCHANGE_LOCKED";
  throw error;
};

export const assertCardNotPreviouslyScanned = (card) => {
  if (!card.customerLinks?.length) return;
  const error = new Error("This card has already been scanned and cannot be used again.");
  error.code = "MARKETING_CARD_ALREADY_SCANNED";
  throw error;
};

export const isCustomerCardScanResumable = (card, customerId) => (
  card.customerLinks?.some((link) => link.customerId === customerId && link.status !== "CANCELLED") || false
);

export const isDistributorOrderRewardCard = (card) => Boolean(
  card?.campaign?.isOwnStore &&
  card.assignedDistributorId &&
  card.orderLink?.distributorId === card.assignedDistributorId
);

/** Returns true if card expiry date has not passed (customers can still activate / partners can still redeem). */
const cardExpiryIsValid = (campaign, now = new Date()) => {
  if (!campaign) return false;
  if (campaign.cardExpiresAt && new Date(campaign.cardExpiresAt) < now) return false;
  return true;
};

export const isCustomerCardRewardRevealed = (link, events = []) => (
  link.status === "ACTIVE" || events.some((event) => (
    event.eventType === "CARD_REWARD_REVEALED" ||
    (event.eventType === "CARD_QR_SCANNED_BY_CUSTOMER" && event.metadata?.rewardHiddenUntilScratch !== true)
  ))
);

const partnerForCard = (card) => card.assignedPartner || card.partner || card.campaign?.marketingPartner || null;

const organizationForCard = (card) => (
  String(card.isPublic ? "Everyone" : card.assignedOrganization || partnerForCard(card)?.name || "Aashrit Corner").trim()
);

const NEPAL_OFFSET_MS = 345 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MONDAY_EPOCH_MS = Date.UTC(1970, 0, 5);

export const getScanWeekIndex = (date = new Date()) => (
  Math.floor((date.getTime() + NEPAL_OFFSET_MS - MONDAY_EPOCH_MS) / WEEK_MS)
);

export const getScanLocationSnapshot = (addresses) => {
  let parsedAddresses = addresses;
  if (typeof parsedAddresses === "string") {
    try {
      parsedAddresses = JSON.parse(parsedAddresses);
    } catch {
      return { scannedProvince: null, scannedDistrict: null };
    }
  }

  const address = Array.isArray(parsedAddresses) ? parsedAddresses[0] : null;
  const normalize = (value) => {
    if (typeof value !== "string") return null;
    const normalized = value.trim();
    return normalized.length > 0 && normalized.length <= 120 ? normalized : null;
  };

  return {
    scannedProvince: normalize(address?.province),
    scannedDistrict: normalize(address?.district),
  };
};

const quota = (used, limit) => ({ used, limit, remaining: Math.max(0, limit - used) });

export const getOwnStoreScanLimits = (
  weeklyUsed,
  organizationUsed,
  { isPublic = false, campaignUsed = 0, maxScansPerCustomer = 1 } = {}
) => ({
  weekly: quota(weeklyUsed, 5),
  campaign: quota(campaignUsed, maxScansPerCustomer),
  ...(isPublic
    ? {}
    : { organization: quota(organizationUsed, 2) }),
});

export const assertOwnStoreScanQuota = (scanLimits, assignedOrganization) => {
  if (scanLimits.weekly.used >= scanLimits.weekly.limit) {
    const error = new Error("You've reached the weekly Own Store scan limit for your account. Please try again next week.");
    error.code = "MARKETING_CARD_SCAN_LIMIT";
    error.details = { limit: "WEEKLY_CAMPAIGN", scanLimits };
    throw error;
  }
  if (scanLimits.campaign && scanLimits.campaign.used >= scanLimits.campaign.limit) {
    const limit = scanLimits.campaign.limit;
    const cardLabel = limit === 1 ? "card" : "cards";
    const error = new Error(
      `You've reached this campaign's scan limit for your account. You can scan up to ${limit} ${cardLabel} from this campaign.`,
    );
    error.code = "MARKETING_CARD_SCAN_LIMIT";
    error.details = { limit: "CAMPAIGN_CUSTOMER", scanLimits };
    throw error;
  }
  if (scanLimits.organization && scanLimits.organization.used >= scanLimits.organization.limit) {
    const organization = String(assignedOrganization || "").trim() || "this organization";
    const error = new Error(
      `You've reached the scan limit for cards from ${organization} in this campaign.`,
    );
    error.code = "MARKETING_CARD_SCAN_LIMIT";
    error.details = { limit: "ORGANIZATION_CAMPAIGN", scanLimits };
    throw error;
  }
};

const incrementScanLimits = (scanLimits) => Object.fromEntries(Object.entries(scanLimits).map(([key, limit]) => [
    key,
    { ...limit, used: limit.used + 1, remaining: Math.max(0, limit.remaining - 1) },
  ]));

export const scanQuotaFor = async ({
  client,
  customerId,
  campaignId,
  assignedOrganization,
  scanWeekIndex,
  isPublic = false,
  maxScansPerCustomer = 1,
  isDistributorOrderReward = false,
}) => {
  if (isDistributorOrderReward) return null;
  const cardScope = { campaignId, assignedDistributorId: null };
  const scope = { customerId, scanWeekIndex, card: cardScope };
  const [weeklyCount, organizationCount, campaignCount] = await Promise.all([
    client.marketingCardCustomer.count({ where: scope }),
    isPublic
      ? Promise.resolve(0)
      :       client.marketingCardCustomer.count({
        where: { customerId, card: cardScope, assignedOrganization },
      }),
    client.marketingCardCustomer.count({ where: { customerId, card: cardScope } }),
  ]);
  return getOwnStoreScanLimits(weeklyCount, organizationCount, {
    isPublic,
    campaignUsed: campaignCount,
    maxScansPerCustomer,
  });
};

const safeCard = (linkOrWrapper) => {
  const link = linkOrWrapper.link || linkOrWrapper;
  const card = linkOrWrapper.card || link.card;
  const benefit = card?.benefit;
  const isRevealed = isCustomerCardRewardRevealed(link, card?.events || []);
  const isRejected = isMarketingCardRejected(card);
  const hasBenefit = isRevealed && !isRejected && Boolean(card?.hasBenefit && benefit);
  const isActivated = link.status === "ACTIVE" && Boolean(link.activatedAt);

  const benefits = hasBenefit
    ? [
        {
          id: benefit.id,
          name: benefit.name,
          description: benefit.description,
          benefitType: benefit.benefitType,
          value: benefit.value,
          maxDiscountAmount: benefit.maxDiscountAmount,
          productTier: benefit.productTier || "ALL",
          terms: benefit.terms,
          startsAt: benefit.startsAt,
          rewardValidityDays: benefit.rewardValidityDays,
          status: benefit.redemptions?.[0]?.status || benefit.status,
          claimedAt: benefit.redemptions?.[0]?.claimedAt || null,
          rewardExpiresAt: benefit.redemptions?.[0]?.rewardExpiresAt || null,
          redeemedAt: benefit.redemptions?.[0]?.redeemedAt || null,
        },
      ]
    : [];

  return {
    id: card.id,
    cardCode: card.cardCode,
    status: link.status,
    linkedAt: link.linkedAt,
    scannedAt: link.scannedAt,
    assignedOrganization: link.assignedOrganization || card.assignedOrganization || null,
    isPublic: Boolean(card.isPublic),
    activatedAt: link.activatedAt,
    isActivated: link.status === "ACTIVE" && !!link.activatedAt,
    isRejected,
    revealPending: !isRejected && !isRevealed,
    hasBenefit,
    benefitMessage: isRejected
      ? "This card was rejected by the marketing partner and cannot be used."
      : !isRevealed
      ? "Scratch your card to reveal your reward."
      : hasBenefit
        ? "Congratulations! You have an exclusive reward."
        : "Better luck next time!",
    cardExpiresAt: card.campaign?.cardExpiresAt || null,
    isCardExpired: card.campaign?.cardExpiresAt ? new Date() > new Date(card.campaign.cardExpiresAt) : false,
    partner: partnerForCard(card)
      ? { id: partnerForCard(card).id, name: partnerForCard(card).name, code: partnerForCard(card).code }
      : { id: null, name: card.assignedOrganization || "Aashrit Corner", code: "OWN" },
    campaign: {
      id: card.campaign.id,
      name: card.campaign.name,
      isOwnStore: Boolean(card.campaign.isOwnStore),
      status: card.campaign.status,
      minOrderValue: card.campaign.minOrderValue || 0,
      targetScopeType: card.campaign.targetScopeType,
      targetProvince: card.campaign.targetProvince,
      targetDistrict: card.campaign.targetDistrict,
      startsAt: card.campaign.startsAt,
      endsAt: card.campaign.endsAt,
      cardExpiresAt: card.campaign.cardExpiresAt,
    },
    benefits,
  };
};

const cardIncludeForCustomer = (customerId) => ({
  card: {
    include: {
      benefit: {
        include: {
          redemptions: { where: { customerId, status: { in: ["CLAIMED", "REDEEMED", "SUSPENDED"] } }, orderBy: { redeemedAt: "desc" }, take: 1 },
        },
      },
      benefitRedemptions: {
        where: { status: "REJECTED" },
        select: { status: true },
      },
      events: {
        where: {
          OR: [
            {
              actorId: customerId,
              actorRole: "CUSTOMER",
              eventType: { in: ["CARD_REWARD_REVEALED", "CARD_QR_SCANNED_BY_CUSTOMER"] },
            },
            { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
          ],
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, eventType: true, createdAt: true, referenceId: true, metadata: true },
      },
      partner: true,
      assignedPartner: true,
      campaign: {
        include: {
          marketingPartner: true,
        },
      },
    },
  },
});

export const listCustomerCards = async (customerId, client = prisma) => {
  const links = await client.marketingCardCustomer.findMany({
    where: { customerId, status: { not: "CANCELLED" } },
    orderBy: { linkedAt: "desc" },
    include: cardIncludeForCustomer(customerId),
  });
  return links
    .filter(({ status, card }) => (
      status !== "CANCELLED" &&
      card?.physicalStatus !== "CANCELLED"
    ))
    .map(safeCard);
};

export const claimCustomerReward = async ({ customerId, cardId, client = prisma }) => client.$transaction(async (tx) => {
  if (!cardId) throw new Error("A card ID is required.");

  const card = await tx.marketingCard.findUnique({
    where: { id: String(cardId) },
    include: {
      orderLink: { include: { order: true } },
      customerLinks: { where: { customerId, status: { not: "CANCELLED" } } },
      benefit: true,
      partner: true,
      assignedPartner: true,
      campaign: { include: { marketingPartner: true } },
      events: {
        where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, eventType: true, createdAt: true, referenceId: true },
      },
      benefitRedemptions: { where: { status: "REJECTED" }, select: { status: true } },
    },
  });
  if (!card || card.physicalStatus === "CANCELLED") throw new Error("Card not found or has been cancelled.");
  assertMarketingCardNotRejected(card);
  assertCardCanBeScanned(card);
  if (!card.campaign.isOwnStore) throw new Error("Only Own Store campaign rewards can be claimed online.");
  if (!card.customerLinks.length) throw new Error("Scan and verify this card before claiming its reward.");
  assertCardOrderEligibility(card, customerId, {
    deliveryMessage: "This reward is only available after the related order has been delivered.",
  });
  if (!card.hasBenefit || !card.benefit) {
    const error = new Error("This card has no currently claimable reward.");
    error.code = "MARKETING_CARD_REWARD_INVALID";
    throw error;
  }
  const link = card.customerLinks[0];
  const existing = await tx.marketingBenefitRedemption.findUnique({
    where: { cardId_benefitId: { cardId: card.id, benefitId: card.benefit?.id } },
  });
  if (existing?.status === "REDEEMED") {
    const error = new Error("This reward has already been redeemed.");
    error.code = "MARKETING_CARD_REWARD_REDEEMED";
    throw error;
  }
  if (existing?.status === "CLAIMED") {
    if (existing.rewardExpiresAt && new Date(existing.rewardExpiresAt) < new Date()) {
      throw Object.assign(new Error("This marketing card reward has expired."), {
        code: "MARKETING_CARD_REWARD_EXPIRED",
        statusCode: 409,
      });
    }
    return {
      cardId: card.id,
      benefitId: card.benefit.id,
      benefitType: card.benefit.benefitType,
      status: "CLAIMED",
      claimedAt: existing.claimedAt,
      rewardExpiresAt: existing.rewardExpiresAt,
      alreadyClaimed: true,
    };
  }
  if (existing) {
    const error = new Error("This reward is no longer available.");
    error.code = "MARKETING_CARD_REWARD_INVALID";
    throw error;
  }

  if (!card.hasBenefit || !isMarketingBenefitClaimable(card.benefit) || !cardExpiryIsValid(card.campaign)) {
    const error = new Error("This card has no currently claimable reward.");
    error.code = "MARKETING_CARD_REWARD_INVALID";
    throw error;
  }
  if (!["DISCOUNT", "GIFT", "VOUCHER"].includes(card.benefit.benefitType)) {
    const error = new Error("Only discount, gift, and voucher rewards can be claimed online.");
    error.code = "MARKETING_CARD_REWARD_INVALID";
    throw error;
  }
  const benefitValue = Number(card.benefit.value);
  if (
    !Number.isFinite(benefitValue) ||
    benefitValue <= 0 ||
    (card.benefit.benefitType === "DISCOUNT" && benefitValue > 100)
  ) {
    const error = new Error("This card reward has an invalid value.");
    error.code = "MARKETING_CARD_REWARD_INVALID";
    throw error;
  }

  const claimedAt = new Date();
  const rewardExpiresAt = getRewardExpiresAt(claimedAt, card.benefit.rewardValidityDays);
  const redemption = await tx.marketingBenefitRedemption.create({
    data: {
      cardId: card.id,
      benefitId: card.benefit.id,
      customerId,
      status: "CLAIMED",
      claimedAt,
      rewardExpiresAt,
      redeemedAt: null,
    },
  });
  if (card.benefit.benefitType === "GIFT") {
    await createPendingGiftEntitlement({
      client: tx,
      customerId,
      sourceType: "CARD",
      sourceKey: `MARKETING_BENEFIT_REDEMPTION:${redemption.id}`,
      rewardValue: card.benefit.value,
      marketingBenefitRedemptionId: redemption.id,
      productTier: card.benefit.productTier || "ALL",
    });
  }
  if (link.status !== "ACTIVE" || !link.activatedAt) {
    await tx.marketingCardCustomer.update({
      where: { id: link.id },
      data: { status: "ACTIVE", activatedAt: claimedAt },
    });
  }
  await addEvent(tx, {
    cardId: card.id,
    eventType: "BENEFIT_CLAIMED_BY_CUSTOMER",
    actorId: customerId,
    fromStatus: link.status,
    toStatus: "ACTIVE",
    referenceId: redemption.id,
    metadata: { benefitId: card.benefit.id, benefitName: card.benefit.name },
  });
  return {
    cardId: card.id,
    benefitId: card.benefit.id,
    benefitType: card.benefit.benefitType,
    status: "CLAIMED",
    claimedAt,
    rewardExpiresAt,
    alreadyClaimed: false,
  };
}, { isolationLevel: "Serializable" });

export const redeemClaimedMarketingReward = async ({
  client,
  redemptionId,
  customerId,
  now = new Date(),
}) => {
  const updated = await client.marketingBenefitRedemption.updateMany({
    where: {
      id: redemptionId,
      customerId,
      status: "CLAIMED",
      OR: [{ rewardExpiresAt: null }, { rewardExpiresAt: { gte: now } }],
    },
    data: { status: "REDEEMED", redeemedAt: now },
  });
  if (updated.count === 1) return;

  const current = await client.marketingBenefitRedemption.findUnique({
    where: { id: redemptionId },
    select: { customerId: true, status: true, rewardExpiresAt: true },
  });
  if (
    current?.customerId === customerId &&
    current.status === "CLAIMED" &&
    current.rewardExpiresAt &&
    new Date(current.rewardExpiresAt) < now
  ) {
    throw Object.assign(new Error("This marketing card reward has expired."), {
      code: "MARKETING_CARD_REWARD_EXPIRED",
      status: 409,
      statusCode: 409,
    });
  }
  throw Object.assign(new Error("This card reward has already been applied to another order."), {
    code: "MARKETING_CARD_REWARD_REDEEMED",
    status: 409,
    statusCode: 409,
  });
};

export const listClaimedCustomerRewards = async (customerId, client = prisma) => {
  const now = new Date();
  const redemptions = await client.marketingBenefitRedemption.findMany({
    where: {
      customerId,
      status: "CLAIMED",
      OR: [{ rewardExpiresAt: null }, { rewardExpiresAt: { gte: now } }],
      card: {
        physicalStatus: { not: "CANCELLED" },
        campaign: { isOwnStore: true },
        customerLinks: { some: { customerId, status: { not: "CANCELLED" } } },
      },
    },
    orderBy: { claimedAt: "desc" },
    include: {
      benefit: true,
      card: {
        include: {
          assignedPartner: true,
          partner: true,
          campaign: { include: { marketingPartner: true } },
        },
      },
    },
  });
  return redemptions
    .map(({ id, benefit, card, claimedAt, rewardExpiresAt }) => ({
      id,
      cardId: card.id,
      cardCode: card.cardCode,
      campaignId: card.campaign.id,
      campaignName: card.campaign.name,
      campaign: {
        minOrderValue: card.campaign.minOrderValue || 0,
        targetScopeType: card.campaign.targetScopeType,
        targetProvince: card.campaign.targetProvince,
        targetDistrict: card.campaign.targetDistrict,
      },
      assignedOrganization: organizationForCard(card),
      benefit: {
        id: benefit.id,
        name: benefit.name,
        benefitType: benefit.benefitType,
        value: benefit.value,
        maxDiscountAmount: benefit.maxDiscountAmount,
        productTier: benefit.productTier || "ALL",
        description: benefit.description,
        terms: benefit.terms,
        rewardValidityDays: benefit.rewardValidityDays,
      },
      claimedAt,
      rewardExpiresAt,
    }));
};

/**
 * Step 1: Customer enters card code to verify eligibility before QR scan.
 */
export const verifyCustomerCardCode = async ({ customerId, cardCode }) => {
  const normalizedCode = String(cardCode || "").trim().toUpperCase();
  if (!normalizedCode || normalizedCode.length > 64) {
    throw new Error("A valid card code is required.");
  }

  const card = await prisma.marketingCard.findUnique({
    where: { cardCode: normalizedCode },
    include: {
      orderLink: { include: { order: true } },
      customerLinks: { take: 1, select: { id: true } },
      partner: true,
      assignedPartner: true,
      campaign: { include: { marketingPartner: true } },
      benefit: true,
      events: {
        where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, eventType: true, createdAt: true, referenceId: true },
      },
      benefitRedemptions: { where: { status: "REJECTED" }, select: { status: true } },
    },
  });

  if (!card || card.physicalStatus === "CANCELLED") {
    throw new Error("Card not found or has been cancelled.");
  }
  assertMarketingCardNotRejected(card);
  assertCardCanBeScanned(card);

  await prisma.marketingCardEvent.create({
    data: {
      cardId: card.id,
      eventType: "CARD_CODE_ENTERED_BY_CUSTOMER",
      actorId: customerId,
      actorRole: "CUSTOMER",
      metadata: { cardCode: card.cardCode, isOwnStore: Boolean(card.campaign.isOwnStore) },
    },
  });
  assertCardNotPreviouslyScanned(card);

  // Partner campaign cards remain tied to their delivered order and customer.
  assertCardOrderEligibility(card, customerId, {
    ownershipMessage: "This card was delivered to a different customer account.",
    deliveryMessage: "This card is only eligible for verification after your order has been delivered.",
  });

  // Allow verification for active campaigns only (campaign must not have ended)
  const isActive = card.campaign.status === "ACTIVE";
  const hasEnded = card.campaign.endsAt && new Date() > new Date(card.campaign.endsAt);
  if (!isActive || hasEnded) {
    throw new Error("This card's campaign is no longer active and cannot accept new verifications.");
  }

  return {
    success: true,
    verified: true,
    cardId: card.id,
    cardCode: card.cardCode,
    partner: partnerForCard(card)
      ? { id: partnerForCard(card).id, name: partnerForCard(card).name, code: partnerForCard(card).code }
      : { id: null, name: organizationForCard(card), code: "OWN" },
    assignedOrganization: organizationForCard(card),
    campaign: {
      id: card.campaign.id,
      name: card.campaign.name,
      isOwnStore: Boolean(card.campaign.isOwnStore),
      maxScansPerCustomer: card.campaign.maxScansPerCustomer,
    },
    isDistributorOrderReward: isDistributorOrderRewardCard(card),
    isPublic: Boolean(card.isPublic),
    ad: card.campaign.adMediaType && card.campaign.adMediaType !== "NONE" && card.campaign.adMediaUrl ? {
      mediaType: card.campaign.adMediaType,
      mediaUrl: card.campaign.adMediaUrl,
      headline: card.campaign.adHeadline || `${partnerForCard(card)?.name || "Aashrit Corner"} Special Offer`,
      description: card.campaign.adDescription || "",
      externalLink: card.campaign.adExternalLink || "",
    } : null,
    message: "Card code verified! Proceed to scan the physical QR code.",
  };
};

/**
 * Customer scans a QR code directly; a card code may be supplied by legacy clients.
 */
export const verifyCustomerQr = async ({ customerId, cardCode, token }) => {
  const normalizedCode = String(cardCode || "").trim().toUpperCase();
  const rawToken = String(token || "").trim();

  if (!rawToken) throw new Error("QR token is required.");

  const card = await prisma.marketingCard.findUnique({
    where: normalizedCode
      ? { cardCode: normalizedCode }
      : { qrTokenHash: hashToken(rawToken) },
    include: {
      orderLink: { include: { order: true } },
      customerLinks: { take: 1, select: { id: true, customerId: true, status: true } },
      benefit: {
        include: {
          redemptions: { where: { customerId, status: { in: ["CLAIMED", "REDEEMED", "SUSPENDED"] } }, orderBy: { redeemedAt: "desc" }, take: 1 },
        },
      },
      partner: true,
      assignedPartner: true,
      campaign: { include: { marketingPartner: true } },
      events: {
        where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, eventType: true, createdAt: true, referenceId: true },
      },
      benefitRedemptions: { where: { status: "REJECTED" }, select: { status: true } },
    },
  });

  if (!card || card.physicalStatus === "CANCELLED") {
    throw new Error("Card not found or has been cancelled.");
  }
  assertMarketingCardNotRejected(card);
  assertCardCanBeScanned(card);

  // Validate QR hash match
  const expectedHash = hashToken(rawToken);
  if (card.qrTokenHash !== expectedHash) {
    throw new Error("The scanned QR code is invalid. Please scan the QR code printed on your card.");
  }
  await prisma.marketingCardEvent.create({
    data: {
      cardId: card.id,
      eventType: "CARD_QR_SCAN_ATTEMPTED",
      actorId: customerId,
      actorRole: "CUSTOMER",
      metadata: {
        cardCode: card.cardCode,
        isOwnStore: Boolean(card.campaign.isOwnStore),
        isPublic: Boolean(card.isPublic),
      },
    },
  });

  const canResumeExistingScan = isCustomerCardScanResumable(card, customerId);
  if (card.customerLinks.length && !canResumeExistingScan) {
    assertCardNotPreviouslyScanned(card);
  }

  // Partner campaign cards remain tied to their delivered order and customer.
  assertCardOrderEligibility(card, customerId, {
    ownershipMessage: "This card is not allocated to your customer account.",
    deliveryMessage: "This card is not eligible until it is attached to your delivered order.",
  });
  if (!canResumeExistingScan && (
    card.campaign.status !== "ACTIVE" ||
    (card.campaign.startsAt && new Date() < new Date(card.campaign.startsAt)) ||
    (card.campaign.endsAt && new Date() > new Date(card.campaign.endsAt)) ||
    !cardExpiryIsValid(card.campaign)
  )) {
    throw new Error("This card or its campaign is no longer valid.");
  }

  let scanLimits = null;
  const scanWeekIndex = getScanWeekIndex();
  const assignedOrganization = organizationForCard(card);
  let scanResult;
  try {
    scanResult = await prisma.$transaction(async (tx) => {
      const latestCard = await tx.marketingCard.findUnique({
        where: { id: card.id },
        include: {
          orderLink: { include: { order: true } },
          partner: true,
          assignedPartner: true,
          campaign: { include: { marketingPartner: true } },
          events: {
            where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: { id: true, eventType: true, createdAt: true, referenceId: true },
          },
          benefitRedemptions: { where: { status: "REJECTED" }, select: { status: true } },
        },
      });
      if (!latestCard || latestCard.physicalStatus === "CANCELLED") {
        throw new Error("Card not found or has been cancelled.");
      }
      assertMarketingCardNotRejected(latestCard);
      assertCardCanBeScanned(latestCard);
      assertCardOrderEligibility(latestCard, customerId, {
        ownershipMessage: "This card is not allocated to your customer account.",
        deliveryMessage: "This card is not eligible until it is attached to your delivered order.",
      });
      const existingLink = await tx.marketingCardCustomer.findUnique({ where: { cardId: card.id } });
      if (existingLink) {
        if (!isCustomerCardScanResumable({ customerLinks: [existingLink] }, customerId)) {
          assertCardNotPreviouslyScanned({ customerLinks: [existingLink] });
        }
        return {
          link: existingLink,
          quotas: null,
          isDistributorOrderReward: isDistributorOrderRewardCard(latestCard),
          reused: true,
        };
      }
      if (
        latestCard.campaign.status !== "ACTIVE" ||
        (latestCard.campaign.startsAt && new Date() < new Date(latestCard.campaign.startsAt)) ||
        (latestCard.campaign.endsAt && new Date() > new Date(latestCard.campaign.endsAt)) ||
        !cardExpiryIsValid(latestCard.campaign)
      ) {
        throw new Error("This card or its campaign is no longer valid.");
      }

      const currentOrganization = organizationForCard(latestCard);
      let quotas = null;
      const distributorOrderReward = isDistributorOrderRewardCard(latestCard);
      if (latestCard.campaign.isOwnStore) {
        quotas = await scanQuotaFor({
          client: tx,
          customerId,
          campaignId: latestCard.campaignId,
          assignedOrganization: currentOrganization,
          scanWeekIndex,
          isPublic: latestCard.isPublic,
          maxScansPerCustomer: latestCard.campaign.maxScansPerCustomer,
          isDistributorOrderReward: distributorOrderReward,
        });
        if (quotas) assertOwnStoreScanQuota(quotas, currentOrganization);
      }

      const scanClaim = await tx.marketingCard.updateMany({
        where: { id: card.id, exchangeLockRequestId: null },
        data: { updatedAt: new Date() },
      });
      if (scanClaim.count !== 1) assertCardCanBeScanned({ exchangeLockRequestId: "locked" });

      const customer = await tx.user.findUnique({
        where: { id: customerId },
        select: { addresses: true },
      });
      const scanLocation = getScanLocationSnapshot(customer?.addresses);

      const link = await tx.marketingCardCustomer.create({
        data: {
          cardId: card.id,
          customerId,
          status: "LINKED",
          scannedAt: new Date(),
          assignedOrganization: currentOrganization,
          scanWeekIndex,
          ...scanLocation,
        },
      });
      await tx.marketingCardEvent.create({
        data: {
          cardId: card.id,
          eventType: "CARD_SCANNED_BY_CUSTOMER",
          actorId: customerId,
          actorRole: "CUSTOMER",
          referenceId: link.id,
          metadata: {
            cardCode: card.cardCode,
            isOwnStore: Boolean(latestCard.campaign.isOwnStore),
            isPublic: Boolean(latestCard.isPublic),
            assignedOrganization: currentOrganization,
          },
        },
      });
      await tx.marketingCardEvent.create({
        data: {
          cardId: card.id,
          eventType: "CARD_QR_SCANNED_BY_CUSTOMER",
          actorId: customerId,
          actorRole: "CUSTOMER",
          referenceId: link.id,
          metadata: {
            cardCode: card.cardCode,
            isPublic: Boolean(latestCard.isPublic),
            rewardHiddenUntilScratch: true,
          },
        },
      });
      return { link, quotas, isDistributorOrderReward: distributorOrderReward, reused: false };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error.code === "P2002" || error.code === "P2034") {
      const existingLink = await prisma.marketingCardCustomer.findUnique({ where: { cardId: card.id } });
      if (existingLink && isCustomerCardScanResumable({ customerLinks: [existingLink] }, customerId)) {
        scanResult = {
          link: existingLink,
          quotas: null,
          isDistributorOrderReward: isDistributorOrderRewardCard(card),
          reused: true,
        };
      } else if (existingLink) {
        assertCardNotPreviouslyScanned({ customerLinks: [existingLink] });
      } else {
        throw error;
      }
    } else {
      throw error;
    }
  }
  const link = scanResult.link;
  if (!scanResult.reused && card.campaign.isOwnStore && !scanResult.isDistributorOrderReward) {
    scanLimits = scanResult.quotas
      ? incrementScanLimits(scanResult.quotas)
      : await scanQuotaFor({
          client: prisma,
          customerId,
          campaignId: card.campaignId,
          assignedOrganization,
          scanWeekIndex,
          isPublic: card.isPublic,
          maxScansPerCustomer: card.campaign.maxScansPerCustomer,
        });
  }

  return {
    success: true,
    cardId: card.id,
    cardCode: card.cardCode,
    isActivated: link.status === "ACTIVE" && !!link.activatedAt,
    partner: {
      id: partnerForCard(card)?.id || null,
      name: partnerForCard(card)?.name || assignedOrganization,
      code: partnerForCard(card)?.code || "OWN",
    },
    assignedOrganization,
    isPublic: Boolean(card.isPublic),
    campaign: {
      id: card.campaign.id,
      name: card.campaign.name,
      isOwnStore: Boolean(card.campaign.isOwnStore),
      maxScansPerCustomer: card.campaign.maxScansPerCustomer,
    },
    isDistributorOrderReward: scanResult.isDistributorOrderReward,
    scanLimits,
    ad: card.campaign.adMediaType && card.campaign.adMediaType !== "NONE" && card.campaign.adMediaUrl ? {
      mediaType: card.campaign.adMediaType,
      mediaUrl: card.campaign.adMediaUrl,
      headline: card.campaign.adHeadline || `${partnerForCard(card)?.name || "Aashrit Corner"} Special Offer`,
      description: card.campaign.adDescription || "",
      externalLink: card.campaign.adExternalLink || "",
    } : null,
    message: scanResult.reused
      ? "Previously scanned card resumed. Scratch to reveal your reward."
      : "Card validated. Scratch to reveal your reward.",
  };
};

export const revealCustomerQr = async ({ customerId, cardId }) => prisma.$transaction(async (tx) => {
  const card = await tx.marketingCard.findUnique({
    where: { id: String(cardId || "") },
    include: {
      orderLink: { include: { order: true } },
      customerLinks: { where: { customerId, status: { not: "CANCELLED" } }, take: 1 },
      benefit: true,
      partner: true,
      assignedPartner: true,
      campaign: { include: { marketingPartner: true } },
      events: {
        where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, eventType: true, createdAt: true, referenceId: true },
      },
      benefitRedemptions: { where: { status: "REJECTED" }, select: { status: true } },
    },
  });
  if (!card || card.physicalStatus === "CANCELLED") {
    throw new Error("Card not found or has been cancelled.");
  }
  assertMarketingCardNotRejected(card);
  assertCardCanBeScanned(card);
  const link = card.customerLinks[0];
  if (!link) throw new Error("Scan and verify this card before revealing its reward.");
  assertCardOrderEligibility(card, customerId, {
    ownershipMessage: "This card is not allocated to your customer account.",
    deliveryMessage: "This card is not eligible until it is attached to your delivered order.",
  });

  const existingReveal = await tx.marketingCardEvent.findFirst({
    where: {
      cardId: card.id,
      eventType: "CARD_REWARD_REVEALED",
      actorId: customerId,
      actorRole: "CUSTOMER",
    },
    select: { id: true },
  });
  const hasBenefit = Boolean(card.hasBenefit && card.benefit);
  const assignedOrganization = organizationForCard(card);
  const partnerName = partnerForCard(card)?.name || assignedOrganization;
  if (!existingReveal) {
    await tx.marketingCardEvent.create({
      data: {
        cardId: card.id,
        eventType: "CARD_REWARD_REVEALED",
        actorId: customerId,
        actorRole: "CUSTOMER",
        referenceId: link.id,
        metadata: {
          hasBenefit,
          benefitName: hasBenefit ? card.benefit.name : null,
        },
      },
    });
  }

  return {
    success: true,
    hasBenefit,
    benefit: hasBenefit
      ? {
          id: card.benefit.id,
          name: card.benefit.name,
          description: card.benefit.description,
          benefitType: card.benefit.benefitType,
          value: card.benefit.value,
          maxDiscountAmount: card.benefit.maxDiscountAmount,
          productTier: card.benefit.productTier || "ALL",
          terms: card.benefit.terms,
          rewardValidityDays: card.benefit.rewardValidityDays,
        }
      : null,
    message: hasBenefit
      ? `Congratulations! You unlocked: ${card.benefit.name}.${card.campaign.isOwnStore ? " Claim it in your customer portal." : ` Activate your card to claim this offer at ${partnerName}.`}`
      : `Better luck next time! Thank you for participating in ${partnerName}'s campaign.`,
  };
}, { isolationLevel: "Serializable" });

/**
 * Step 3: Customer activates their card with the offer.
 * Note: Customer cannot self-redeem. The card must be taken to the marketing partner's store.
 */
export const activateCustomerCard = async ({ customerId, cardId }) => prisma.$transaction(async (tx) => {
  const card = await tx.marketingCard.findUnique({
    where: { id: cardId },
    include: {
      orderLink: { include: { order: true } },
      customerLinks: { where: { customerId, status: { not: "CANCELLED" } } },
      benefit: true,
      campaign: { include: { marketingPartner: true } },
      events: {
        where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, eventType: true, createdAt: true, referenceId: true },
      },
      benefitRedemptions: { where: { status: "REJECTED" }, select: { status: true } },
    },
  });

  if (!card || card.physicalStatus === "CANCELLED") {
    throw new Error("Card not found or has been cancelled.");
  }
  assertMarketingCardNotRejected(card);

  if (!card.customerLinks.length) {
    throw new Error("Card must be verified by scanning the QR code before activation.");
  }
  assertCardOrderEligibility(card, customerId);

  const link = card.customerLinks[0];
  if (link.status === "ACTIVE" && link.activatedAt) {
    return safeCard({ link, card });
  }

  // Check card expiry — campaign can be inactive/cancelled but card can still be activated if not expired
  if (!cardExpiryIsValid(card.campaign)) {
    throw new Error(`This card has expired. The card expiry date was ${new Date(card.campaign.cardExpiresAt).toLocaleDateString()}. No further activation is possible.`);
  }

  const updatedLink = await tx.marketingCardCustomer.update({
    where: { id: link.id },
    data: {
      status: "ACTIVE",
      activatedAt: new Date(),
    },
  });

  await addEvent(tx, {
    cardId: card.id,
    eventType: "CARD_ACTIVATED_BY_CUSTOMER",
    actorId: customerId,
    fromStatus: "LINKED",
    toStatus: "ACTIVE",
    referenceId: updatedLink.id,
    metadata: {
      hasBenefit: card.hasBenefit,
      benefitName: card.benefit?.name || null,
      partnerName: partnerForCard(card)?.name || card.assignedOrganization || "Aashrit Corner",
    },
  });

  return safeCard({ link: updatedLink, card });
}, { isolationLevel: "Serializable" });

/**
 * Backward-compatible helper for legacy resolve/link
 */
export const linkCustomerCard = async ({ customerId, cardCode }) => {
  const verify = await verifyCustomerCardCode({ customerId, cardCode });
  return verify;
};

export const resolveCustomerQr = async ({ customerId, token }) => {
  return verifyCustomerQr({ customerId, token });
};

export const redeemCustomerBenefit = async () => {
  throw new Error("Customer direct redemption is disabled. Please present your physical card to the partner's shopping store for verification and redemption.");
};
