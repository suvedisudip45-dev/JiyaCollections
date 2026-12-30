import crypto from "node:crypto";
import { prisma } from "../config/db.js";
import { normalizeRewardProductTier } from "../utils/rewardProductTier.js";
import { getPlatformFeatures } from "./platformFeatureService.js";
import {
  get4CharCodeForCampaign,
  resolveLocationEntry,
} from "../utils/nepalLocationData.js";
import { getLocationLookupData } from "./locationLookupService.js";
import { compareDecimals } from "./accountingDecimal.js";
import { normalizeRewardValidityDays } from "../utils/marketingRewardExpiry.js";
import {
  decimalFromStoredFloat,
  pricingSnapshotAmounts,
} from "./checkoutPricingService.js";

const MAX_BATCH_SIZE = 5000;
const ACTIVE_CAMPAIGN_STATUSES = new Set(["ACTIVE"]);

export const normalizeBenefitAllocation = (benefit) => {
  const percentage = Number(benefit?.percentage || 0);
  const rawQuantity = benefit?.quantity === undefined || benefit.quantity === null || benefit.quantity === ""
    ? benefit?.maxQuantity ?? 0
    : benefit.quantity;
  const quantity = Number(rawQuantity);
  if (!Number.isInteger(percentage) || percentage < 0 || percentage > 100) {
    throw new Error("Benefit allocation percentage must be a whole number between 0 and 100.");
  }
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_BATCH_SIZE) {
    throw new Error(`Benefit quantity must be an integer between 0 and ${MAX_BATCH_SIZE}.`);
  }
  if (percentage > 0 && quantity > 0) {
    throw new Error("Choose either percentage or fixed-quantity allocation for each benefit.");
  }
  return { percentage, quantity };
};

export const validateBenefitAllocationTotal = (benefits) => {
  const totalPercentage = benefits.reduce((total, benefit) => total + benefit.percentage, 0);
  if (totalPercentage > 100) {
    throw new Error("Total benefit allocation percentage cannot exceed 100%.");
  }
};

export const normalizeMarketingBenefitValue = (benefitType, value) => {
  const type = String(benefitType || "CUSTOM").toUpperCase();
  const normalizedValue = Number(value || 0);
  if (!Number.isFinite(normalizedValue) || normalizedValue < 0) {
    throw new Error("Benefit value must be a non-negative number.");
  }
  if (type === "DISCOUNT" && (normalizedValue <= 0 || normalizedValue > 100)) {
    throw new Error("Discount benefit value must be greater than zero and at most 100 percent.");
  }
  if (["GIFT", "VOUCHER"].includes(type) && normalizedValue <= 0) {
    throw new Error("Gift and voucher benefit values must be greater than zero.");
  }
  return normalizedValue;
};

export const assertCampaignAcceptingCardDistribution = (campaign, now = new Date()) => {
  if (!campaign || !ACTIVE_CAMPAIGN_STATUSES.has(campaign.status)) {
    throw new Error("Only active campaigns can generate or assign cards.");
  }
  if (
    (campaign.endsAt && new Date(campaign.endsAt) < now) ||
    (campaign.cardExpiresAt && new Date(campaign.cardExpiresAt) < now)
  ) {
    throw new Error("Campaigns past their end date or card expiry cannot generate or assign cards.");
  }
};

export const getActivePartnerCardRejection = (card) => {
  const rejectionEvents = (card?.events || [])
    .filter((event) => ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"].includes(event.eventType));
  const reversedEventIds = new Set(
    rejectionEvents
      .filter((event) => event.eventType === "CARD_REJECTION_REVERSED" && event.referenceId)
      .map((event) => event.referenceId),
  );
  return rejectionEvents
    .filter((event) => event.eventType === "CARD_REJECTED_BY_PARTNER" && (!event.id || !reversedEventIds.has(event.id)))
    .sort((left, right) => (
      new Date(right.createdAt || 0).getTime() - new Date(left.createdAt || 0).getTime() ||
      String(right.id || "").localeCompare(String(left.id || ""))
    ));
};

export const isMarketingCardRejected = (card) => {
  const rejectionEvents = (card?.events || [])
    .filter((event) => ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"].includes(event.eventType));
  if (rejectionEvents.length) return getActivePartnerCardRejection(card).length > 0;
  return Boolean(card?.benefitRedemptions?.some((redemption) => redemption.status === "REJECTED"));
};

export const assertMarketingCardNotRejected = (card) => {
  if (isMarketingCardRejected(card)) {
    throw Object.assign(new Error("This card was rejected by the marketing partner and cannot be used."), {
      code: "MARKETING_CARD_REJECTED",
      statusCode: 409,
    });
  }
};

export const allocateBenefitsForBatch = ({ benefits, quantity, generatedQuantity }) => {
  const activeBenefits = benefits.filter((benefit) => benefit.status === "ACTIVE");
  const percentageBenefits = activeBenefits.filter((benefit) => benefit.percentage > 0);
  const percentageTotal = percentageBenefits.reduce((total, benefit) => total + benefit.percentage, 0);
  const generatedAfterBatch = generatedQuantity + quantity;
  const targetPercentageWinners = Math.round((percentageTotal / 100) * generatedAfterBatch);
  const percentageTargets = new Map(
    percentageBenefits.map((benefit) => [
      benefit.id,
      Math.floor((benefit.percentage / 100) * generatedAfterBatch),
    ]),
  );
  const remainderSeats = targetPercentageWinners -
    [...percentageTargets.values()].reduce((total, target) => total + target, 0);
  const remainderPriority = [...percentageBenefits].sort((a, b) => {
    const aRemainder = (a.percentage / 100) * generatedAfterBatch - Math.floor((a.percentage / 100) * generatedAfterBatch);
    const bRemainder = (b.percentage / 100) * generatedAfterBatch - Math.floor((b.percentage / 100) * generatedAfterBatch);
    return bRemainder - aRemainder || String(a.id).localeCompare(String(b.id));
  });
  for (const benefit of remainderPriority.slice(0, remainderSeats)) {
    percentageTargets.set(benefit.id, percentageTargets.get(benefit.id) + 1);
  }

  const targets = activeBenefits.map((benefit) => {
    const assigned = Number(benefit.assignedQuantity || 0);
    const target = benefit.percentage > 0
      ? Math.max(assigned, percentageTargets.get(benefit.id) || 0)
      : Math.max(assigned, Number(benefit.quantity || 0));
    return { benefit, assigned, target };
  });
  const assignedNow = new Map(targets.map(({ benefit }) => [benefit.id, 0]));
  const assignments = [];

  while (assignments.length < quantity) {
    const candidates = targets
      .filter(({ benefit, assigned, target }) => assigned + assignedNow.get(benefit.id) < target)
      .sort((a, b) => {
        const aProgress = (a.assigned + assignedNow.get(a.benefit.id)) / Math.max(1, a.target);
        const bProgress = (b.assigned + assignedNow.get(b.benefit.id)) / Math.max(1, b.target);
        return aProgress - bProgress || String(a.benefit.id).localeCompare(String(b.benefit.id));
      });
    if (!candidates.length) break;
    const selected = candidates[0].benefit;
    assignments.push(selected.id);
    assignedNow.set(selected.id, assignedNow.get(selected.id) + 1);
  }

  return { assignments, assignedNow };
};

/** Returns true if the campaign is still accepting new card-to-order attachments (not expired/cancelled). */
const isCampaignAcceptingOrders = (campaign, now = new Date()) => {
  if (!ACTIVE_CAMPAIGN_STATUSES.has(campaign.status)) return false;
  if (campaign.endsAt && now > new Date(campaign.endsAt)) return false;
  return true;
};

/** Returns true if a card from this campaign can still be redeemed by a customer (card hasn't expired). */
export const isCampaignCardRedeemable = (campaign) => {
  if (campaign.cardExpiresAt && new Date() > new Date(campaign.cardExpiresAt)) return false;
  return true;
};

export const isMarketingCardAttachable = (card, now = new Date()) => {
  const campaign = card?.campaign;
  if (!campaign || !isCampaignAcceptingOrders(campaign, now)) return false;
  if (campaign.cardExpiresAt && now > new Date(campaign.cardExpiresAt)) return false;
  return true;
};

export const campaignMeetsMinimumOrderValue = (campaign, order) => (
  !campaign?.minOrderValue ||
  compareDecimals(
    decimalFromStoredFloat(pricingSnapshotAmounts(order).finalPayableTotal, "Accepted order amount"),
    decimalFromStoredFloat(campaign.minOrderValue, "Campaign minimum order value"),
  ) >= 0
);

const normalizeCode = (value, fallback = "AAMA") => {
  const code = String(value || fallback).toUpperCase().replace(/[^A-Z0-9]/g, "");
  return code.slice(0, 16) || fallback;
};

const geographyCode = (campaign) => get4CharCodeForCampaign(campaign);

const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");
export const marketingCardQrTokenForCard = (cardId, secret = process.env.JWT_REFRESH_SECRET) => {
  const key = String(secret || "");
  if (key.length < 32) {
    throw new Error("JWT_REFRESH_SECRET must contain at least 32 characters to generate marketing card QR tokens.");
  }
  const normalizedCardId = String(cardId || "").trim();
  if (!normalizedCardId) throw new Error("A card ID is required to generate a marketing card QR token.");
  return crypto.createHmac("sha256", key)
    .update(`marketing-card-qr:v1:${normalizedCardId}`)
    .digest("hex");
};
const randomBatchSuffix = () => crypto.randomBytes(4).toString("hex").toUpperCase();
const normalizeLocation = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
const parseJsonObject = (value) => {
  if (value && typeof value === "object") return value;
  try { return JSON.parse(value || "{}"); } catch { return {}; }
};

export const getOrderLocationCodes = (order) => {
  const address = parseJsonObject(order.address);
  const districtRaw = address.district || address.city;
  const provinceRaw = address.province || address.state;

  const districtLoc = resolveLocationEntry(districtRaw);
  const provinceLoc = resolveLocationEntry(provinceRaw) || (districtLoc?.province ? resolveLocationEntry(districtLoc.province) : null);

  return {
    districtCode: districtLoc?.code || null,
    districtName: districtLoc?.name || districtRaw,
    provinceCode: provinceLoc?.code || null,
    provinceName: provinceLoc?.name || provinceRaw,
    rawDistrict: districtRaw,
    rawProvince: provinceRaw,
  };
};

export const campaignMatchesOrder = (campaign, order) => {
  if (campaign.targetScopeType === "NATIONWIDE") return true;
  const loc = getOrderLocationCodes(order);

  if (campaign.targetScopeType === "PROVINCE") {
    const campaignProv = resolveLocationEntry(campaign.targetProvince);
    if (campaignProv && loc.provinceCode) {
      return campaignProv.code === loc.provinceCode;
    }
    return normalizeLocation(campaign.targetProvince) === normalizeLocation(loc.provinceName || loc.rawProvince);
  }

  if (campaign.targetScopeType === "DISTRICT") {
    const campaignDist = resolveLocationEntry(campaign.targetDistrict);
    if (campaignDist && loc.districtCode) {
      return campaignDist.code === loc.districtCode;
    }
    return normalizeLocation(campaign.targetDistrict) === normalizeLocation(loc.districtName || loc.rawDistrict);
  }

  return false;
};

export const campaignMatchesCategory = (campaign, orderCategories) => {
  let targetCats = campaign.targetCategories;
  if (typeof targetCats === "string") {
    try { targetCats = JSON.parse(targetCats); } catch { targetCats = []; }
  }
  if (!Array.isArray(targetCats) || targetCats.length === 0) {
    return { isTargeted: false, matches: true }; // General campaign (applies to all products)
  }

  // Campaign has specific clothing categories targeted
  const normalizedTargets = targetCats.map((c) => String(c).toLowerCase().trim()).filter(Boolean);
  if (normalizedTargets.length === 0) return { isTargeted: false, matches: true };

  const hasMatch = normalizedTargets.some((target) => {
    for (const ordCat of orderCategories) {
      if (ordCat.includes(target) || target.includes(ordCat)) return true;
    }
    return false;
  });

  return { isTargeted: true, matches: hasMatch };
};

const addEvent = (tx, { cardId, eventType, actorId, actorRole, fromStatus, toStatus, referenceId, metadata }) => tx.marketingCardEvent.create({
  data: { cardId, eventType, actorId, actorRole, fromStatus, toStatus, referenceId, metadata },
});

const EXPIRABLE_CARD_STATUSES = ["GENERATED", "ASSIGNED", "AVAILABLE", "RESERVED"];

const expireCampaignCardsInTransaction = async (tx, now) => {
  const cards = await tx.marketingCard.findMany({
    where: {
      physicalStatus: { in: EXPIRABLE_CARD_STATUSES },
      campaign: { endsAt: { lt: now } },
    },
    select: {
      id: true,
      campaignId: true,
      physicalStatus: true,
      assignments: { orderBy: { assignedAt: "desc" }, take: 1, select: { id: true, status: true } },
    },
  });

  let cancelled = 0;
  for (const card of cards) {
    const changed = await tx.marketingCard.updateMany({
      where: { id: card.id, physicalStatus: { in: EXPIRABLE_CARD_STATUSES } },
      data: { physicalStatus: "CANCELLED" },
    });
    if (changed.count !== 1) continue;

    const assignment = card.assignments[0];
    if (assignment && assignment.status !== "CANCELLED") {
      await tx.marketingCardAssignment.update({
        where: { id: assignment.id },
        data: { status: "CANCELLED", notes: "Campaign expired before card use." },
      });
    }
    await addEvent(tx, {
      cardId: card.id,
      eventType: "CARD_CANCELLED",
      actorRole: "SYSTEM",
      fromStatus: card.physicalStatus,
      toStatus: "CANCELLED",
      metadata: { reason: "CAMPAIGN_EXPIRED", campaignId: card.campaignId },
    });
    cancelled += 1;
  }
  return cancelled;
};

export const expireCampaignCards = async ({ db = prisma, now = new Date() } = {}) => {
  if (db === prisma) return prisma.$transaction((tx) => expireCampaignCardsInTransaction(tx, now));
  return expireCampaignCardsInTransaction(db, now);
};

const assertQuantity = (quantity) => {
  const parsed = Number(quantity);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_BATCH_SIZE) {
    const error = new Error(`Quantity must be an integer between 1 and ${MAX_BATCH_SIZE}.`);
    error.code = "INVALID_QUANTITY";
    throw error;
  }
  return parsed;
};

export const listPartners = () => prisma.marketingPartner.findMany({
  orderBy: { createdAt: "desc" },
  select: {
    id: true, code: true, name: true, description: true, status: true, email: true,
    contactPhone: true, website: true, address: true, createdAt: true,
  },
});

export const approvePartner = async ({ partnerId, code }) => {
  const normalizedCode = normalizeCode(code);
  if (!normalizedCode || normalizedCode.startsWith("PENDING")) throw new Error("A permanent partner code is required.");

  return prisma.$transaction(async (tx) => {
    const partner = await tx.marketingPartner.findUnique({
      where: { id: partnerId },
      select: { id: true, accountId: true },
    });

    if (!partner) {
      const error = new Error("Marketing partner not found.");
      error.code = "PARTNER_NOT_FOUND";
      throw error;
    }

    if (partner.accountId) {
      await tx.authAccount.update({
        where: { id: partner.accountId },
        data: { status: "ACTIVE" },
      });
    }

    return tx.marketingPartner.update({
      where: { id: partnerId },
      data: { code: normalizedCode, status: "ACTIVE" },
      select: {
        id: true, code: true, name: true, description: true, status: true, email: true,
        contactPhone: true, website: true, address: true, createdAt: true,
      },
    });
  });
};

export const normalizeMaxScansPerCustomer = (value = 1) => {
  const parsed = value === null || value === "" ? 1 : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_BATCH_SIZE) {
    throw new Error(`Maximum scans per customer must be an integer between 1 and ${MAX_BATCH_SIZE}.`);
  }
  return parsed;
};

export const createCampaign = async ({
  marketingPartnerId,
  isOwnStore = false,
  maxScansPerCustomer = 1,
  name,
  description,
  targetScopeType,
  targetProvince,
  targetDistrict,
  targetCategories = [],
  minOrderValue = 0,
  cpaRate = 0,
  requestedQuantity,
  benefitConfig,
  benefits,
  startsAt,
  endsAt,
  cardExpiresAt,
  adMediaType = "NONE",
  adMediaUrl,
  adHeadline,
  adDescription,
  adExternalLink,
}) => {
  const ownStore = isOwnStore === true || String(isOwnStore).toLowerCase() === "true";
  const partner = marketingPartnerId
    ? await prisma.marketingPartner.findUnique({ where: { id: marketingPartnerId } })
    : null;
  if ((!ownStore && !partner) || (marketingPartnerId && (!partner || partner.status !== "ACTIVE"))) {
    throw new Error("Select an active marketing partner or create an Own Store campaign.");
  }
  const scope = String(targetScopeType || "NATIONWIDE").toUpperCase();
  if (!["NATIONWIDE", "PROVINCE", "DISTRICT"].includes(scope)) throw new Error("Invalid campaign targeting scope.");
  if (scope === "PROVINCE" && !String(targetProvince || "").trim()) throw new Error("Province is required for province campaigns.");
  if (scope === "DISTRICT" && !String(targetDistrict || "").trim()) throw new Error("District is required for district campaigns.");
  const requested = requestedQuantity === undefined || requestedQuantity === "" ? 0 : Number(requestedQuantity);
  if (!Number.isInteger(requested) || requested < 0 || requested > MAX_BATCH_SIZE) throw new Error(`Requested quantity must be an integer between 0 and ${MAX_BATCH_SIZE}.`);

  // Validate dates: cardExpiresAt must be at least 1 day after endsAt
  const parsedStartsAt = startsAt ? new Date(startsAt) : null;
  const parsedEndsAt = endsAt ? new Date(endsAt) : null;
  const parsedCardExpiresAt = cardExpiresAt ? new Date(cardExpiresAt) : null;
  if (parsedStartsAt && isNaN(parsedStartsAt.getTime())) throw new Error("Invalid campaign start date.");
  if (parsedEndsAt && isNaN(parsedEndsAt.getTime())) throw new Error("Invalid campaign end date.");
  if (parsedCardExpiresAt && isNaN(parsedCardExpiresAt.getTime())) throw new Error("Invalid card expiry date.");
  if (parsedStartsAt && parsedEndsAt && parsedStartsAt > parsedEndsAt) throw new Error("Campaign start date cannot be after its end date.");
  if (parsedEndsAt && parsedCardExpiresAt) {
    const minCardExpiry = new Date(parsedEndsAt.getTime() + 24 * 60 * 60 * 1000); // +1 day
    if (parsedCardExpiresAt < minCardExpiry) {
      throw new Error("Card expiry date must be at least 1 day after the campaign end date.");
    }
  }

  const parsedCategories = Array.isArray(targetCategories)
    ? targetCategories.map((c) => String(c).trim()).filter(Boolean)
    : (typeof targetCategories === "string" ? (() => { try { return JSON.parse(targetCategories); } catch { return [targetCategories.trim()].filter(Boolean); } })() : []);

  const parsedMinOrderValue = Math.max(0, Number(minOrderValue || 0));
  const parsedCpaRate = Math.max(0, Number(cpaRate || 0));
  const parsedMaxScansPerCustomer = ownStore ? normalizeMaxScansPerCustomer(maxScansPerCustomer) : 1;

  const campaignBenefits = (Array.isArray(benefits) ? benefits : []).filter((benefit) => String(benefit?.name || "").trim()).map((benefit) => {
    const benefitType = String(benefit.benefitType || "CUSTOM").toUpperCase();
    const allocation = normalizeBenefitAllocation(benefit);
    const rawMaxDiscountAmount = benefit.maxDiscountAmount;
    const maxDiscountAmount = rawMaxDiscountAmount === undefined || rawMaxDiscountAmount === null || rawMaxDiscountAmount === ""
      ? null
      : Number(rawMaxDiscountAmount);
    if (maxDiscountAmount !== null && (!Number.isFinite(maxDiscountAmount) || maxDiscountAmount <= 0)) {
      throw new Error("Maximum discount must be greater than zero.");
    }
    if (maxDiscountAmount !== null && (!ownStore || benefitType !== "DISCOUNT")) {
      throw new Error("Maximum discount is only available for Own Store percentage discounts.");
    }
    const normalizedProductTier = normalizeRewardProductTier(benefit.productTier);
    if (!normalizedProductTier.valid) throw new Error(normalizedProductTier.message);
    return {
      name: String(benefit.name).trim(),
      description: benefit.description || null,
      benefitType,
      value: normalizeMarketingBenefitValue(benefitType, benefit.value),
      maxDiscountAmount,
      ...allocation,
      productTier: ownStore ? normalizedProductTier.tier : "ALL",
      terms: benefit.terms || null,
      startsAt: benefit.startsAt ? new Date(benefit.startsAt) : null,
      rewardValidityDays: normalizeRewardValidityDays(benefit.rewardValidityDays),
    };
  });
  validateBenefitAllocationTotal(campaignBenefits);
  return prisma.$transaction(async (tx) => {
    const campaignData = {
      marketingPartnerId: partner?.id || null,
      isOwnStore: ownStore,
      maxScansPerCustomer: parsedMaxScansPerCustomer,
      name: String(name || "").trim(),
      description: description || null,
      targetScopeType: scope,
      targetProvince: targetProvince || null,
      targetDistrict: targetDistrict || null,
      targetCategories: parsedCategories,
      minOrderValue: parsedMinOrderValue,
      cpaRate: parsedCpaRate,
      requestedQuantity: requested,
      benefitConfig: Array.isArray(benefitConfig) ? benefitConfig : campaignBenefits,
      startsAt: parsedStartsAt,
      endsAt: parsedEndsAt,
      cardExpiresAt: parsedCardExpiresAt,
    };

    if (adMediaType && adMediaType !== "NONE") {
      campaignData.adMediaType = String(adMediaType).toUpperCase();
      campaignData.adMediaUrl = adMediaUrl || null;
      campaignData.adHeadline = adHeadline || null;
      campaignData.adDescription = adDescription || null;
      campaignData.adExternalLink = adExternalLink || null;
    }

    const campaign = await tx.marketingCampaign.create({
      data: campaignData,
    });
    if (campaignBenefits.length) await tx.marketingBenefit.createMany({ data: campaignBenefits.map((benefit) => ({ ...benefit, campaignId: campaign.id })) });
    return tx.marketingCampaign.findUnique({ where: { id: campaign.id }, include: { marketingPartner: true, benefits: true } });
  });
};

export const updateOwnStoreCampaignBenefits = async ({ campaignId, benefits, client = prisma }) => {
  const campaignBenefits = (Array.isArray(benefits) ? benefits : [])
    .filter((benefit) => String(benefit?.name || "").trim())
    .map((benefit) => {
      const benefitType = String(benefit.benefitType || "CUSTOM").toUpperCase();
      const allocation = normalizeBenefitAllocation(benefit);
      const rawMaxDiscountAmount = benefit.maxDiscountAmount;
      const maxDiscountAmount = rawMaxDiscountAmount === undefined || rawMaxDiscountAmount === null || rawMaxDiscountAmount === ""
        ? null
        : Number(rawMaxDiscountAmount);
      if (maxDiscountAmount !== null && (!Number.isFinite(maxDiscountAmount) || maxDiscountAmount <= 0)) {
        throw new Error("Maximum discount must be greater than zero.");
      }
      if (maxDiscountAmount !== null && benefitType !== "DISCOUNT") {
        throw new Error("Maximum discount is only available for percentage discounts.");
      }
      const normalizedProductTier = normalizeRewardProductTier(benefit.productTier);
      if (!normalizedProductTier.valid) throw new Error(normalizedProductTier.message);
      const value = normalizeMarketingBenefitValue(benefitType, benefit.value);
      return {
        name: String(benefit.name).trim(),
        description: benefit.description || null,
        benefitType,
        value,
        maxDiscountAmount,
        ...allocation,
        productTier: normalizedProductTier.tier,
        terms: benefit.terms || null,
        startsAt: benefit.startsAt ? new Date(benefit.startsAt) : null,
        rewardValidityDays: normalizeRewardValidityDays(benefit.rewardValidityDays),
      };
    });
  validateBenefitAllocationTotal(campaignBenefits);
  if (!campaignBenefits.length) throw new Error("At least one named campaign reward is required.");

  return client.$transaction(async (tx) => {
    const campaign = await tx.marketingCampaign.findUnique({
      where: { id: campaignId },
      include: {
        _count: { select: { cards: true, batches: true } },
        benefits: { select: { assignedQuantity: true } },
      },
    });
    if (!campaign) throw new Error("Campaign not found.");
    if (!campaign.isOwnStore) {
      throw Object.assign(new Error("Only Own Store campaign rewards can be edited here."), {
        code: "OWN_STORE_CAMPAIGN_REQUIRED",
        statusCode: 403,
      });
    }
    if (
      campaign.generatedQuantity > 0 ||
      campaign._count.cards > 0 ||
      campaign._count.batches > 0 ||
      campaign.benefits.some((benefit) => benefit.assignedQuantity > 0)
    ) {
      throw Object.assign(new Error("Campaign rewards cannot be changed after cards or batches have been generated."), {
        code: "CAMPAIGN_REWARDS_LOCKED",
        statusCode: 409,
      });
    }

    await tx.marketingBenefit.deleteMany({ where: { campaignId } });
    await tx.marketingBenefit.createMany({
      data: campaignBenefits.map((benefit) => ({ ...benefit, campaignId })),
    });
    await tx.marketingCampaign.update({
      where: { id: campaignId },
      data: { benefitConfig: campaignBenefits },
    });
    return tx.marketingCampaign.findUnique({
      where: { id: campaignId },
      include: { marketingPartner: true, benefits: true },
    });
  }, { isolationLevel: "Serializable" });
};

/**
 * Deactivate a campaign (set to CANCELLED status).
 * Cards already with customers remain redeemable until cardExpiresAt.
 * No new cards can be attached to orders after deactivation.
 */
export const deactivateCampaign = async ({ campaignId, actorId, reason }) => {
  const campaign = await prisma.marketingCampaign.findUnique({ where: { id: campaignId } });
  if (!campaign) throw new Error("Campaign not found.");
  if (campaign.status === "CANCELLED") throw new Error("Campaign is already cancelled.");
  return prisma.marketingCampaign.update({
    where: { id: campaignId },
    data: { status: "CANCELLED", endsAt: campaign.endsAt || new Date() },
    include: { marketingPartner: true, benefits: true, _count: { select: { cards: true } } },
  });
};

export const listCampaigns = () => prisma.marketingCampaign.findMany({
  orderBy: { createdAt: "desc" },
  include: { marketingPartner: true, benefits: true, _count: { select: { cards: true, batches: true } } },
});

export const searchMarketingCampaignProducts = async ({ client = prisma, search }) => {
  const searchTerm = String(search || "").trim();
  if (searchTerm.length < 2) return [];
  return client.product.findMany({
    where: {
      deletedAt: null,
      OR: [
        { name: { contains: searchTerm } },
        { nepaliName: { contains: searchTerm } },
      ],
    },
    select: { id: true, name: true, category: true },
    orderBy: { name: "asc" },
    take: 20,
  });
};

export const listMarketingCampaignProductRules = ({ client = prisma } = {}) => client.marketingCampaignProductRule.findMany({
  include: {
    product: { select: { id: true, name: true, category: true } },
    campaign: { select: { id: true, name: true, status: true } },
  },
  orderBy: { updatedAt: "desc" },
});

export const setMarketingCampaignProductRule = async ({ client = prisma, productId, campaignId }) => {
  const normalizedProductId = String(productId || "").trim();
  const normalizedCampaignId = String(campaignId || "").trim();
  if (!normalizedProductId) throw new Error("A product is required for a campaign rule.");

  const product = await client.product.findFirst({
    where: { id: normalizedProductId, deletedAt: null },
    select: { id: true },
  });
  if (!product) throw new Error("Product not found.");

  if (!normalizedCampaignId) {
    await client.marketingCampaignProductRule.deleteMany({ where: { productId: normalizedProductId } });
    return null;
  }

  const campaign = await client.marketingCampaign.findUnique({
    where: { id: normalizedCampaignId },
    select: { id: true, status: true },
  });
  if (!campaign || campaign.status !== "ACTIVE") throw new Error("Select an active marketing campaign.");

  return client.marketingCampaignProductRule.upsert({
    where: { productId: normalizedProductId },
    create: { productId: normalizedProductId, campaignId: normalizedCampaignId },
    update: { campaignId: normalizedCampaignId },
    include: {
      product: { select: { id: true, name: true, category: true } },
      campaign: { select: { id: true, name: true, status: true } },
    },
  });
};

export const generateBatch = async ({ campaignId, quantity, actorId }) => {
  const count = assertQuantity(quantity);
  const created = await prisma.$transaction(async (tx) => {
    const campaign = await tx.marketingCampaign.findUnique({
      where: { id: campaignId },
      include: { marketingPartner: true, benefits: true },
    });
    if (!campaign) throw new Error("Campaign not found.");
    assertCampaignAcceptingCardDistribution(campaign);

    const partnerCode = campaign.marketingPartner?.code || "OWN";
    const batchCode = `${normalizeCode(partnerCode)}-${geographyCode(campaign)}-${Date.now()}-${randomBatchSuffix()}`;
    const batchSegment = randomBatchSuffix().slice(0, 4);
    const batch = await tx.marketingCardBatch.create({ data: { campaignId, batchCode, quantity: count } });

    const activeBenefits = await tx.marketingBenefit.findMany({
      where: { campaignId, status: "ACTIVE" },
      orderBy: { id: "asc" },
    });
    const normalizedActiveBenefits = activeBenefits.map((benefit) => ({
      ...benefit,
      value: normalizeMarketingBenefitValue(benefit.benefitType, benefit.value),
      ...normalizeBenefitAllocation(benefit),
    }));
    validateBenefitAllocationTotal(normalizedActiveBenefits);
    const { assignments: benefitAssignments, assignedNow } = allocateBenefitsForBatch({
      benefits: normalizedActiveBenefits,
      quantity: count,
      generatedQuantity: campaign.generatedQuantity,
    });
    for (const benefit of normalizedActiveBenefits) {
      const toAssign = assignedNow.get(benefit.id) || 0;
      if (toAssign) {
        await tx.marketingBenefit.update({
          where: { id: benefit.id },
          data: { assignedQuantity: { increment: toAssign } },
        });
      }
    }

    while (benefitAssignments.length < count) {
      benefitAssignments.push(null);
    }

    // Randomly shuffle benefit assignments across the batch (Fisher-Yates shuffle)
    for (let i = benefitAssignments.length - 1; i > 0; i--) {
      const j = crypto.randomInt(i + 1);
      const temp = benefitAssignments[i];
      benefitAssignments[i] = benefitAssignments[j];
      benefitAssignments[j] = temp;
    }

    const cards = [];
    for (let index = 1; index <= count; index += 1) {
      const serial = String(campaign.generatedQuantity + index).padStart(5, "0");
      const cardCode = `AAMA-${geographyCode(campaign)}-${normalizeCode(partnerCode).slice(0, 3)}-${batchSegment}B${serial}`;
      const assignedBenefitId = benefitAssignments[index - 1] || null;
      const cardId = crypto.randomUUID();
      const token = marketingCardQrTokenForCard(cardId);

      const card = await tx.marketingCard.create({
        data: {
          id: cardId,
          cardCode,
          qrTokenHash: hashToken(token),
          partnerId: campaign.marketingPartnerId,
          campaignId,
          batchId: batch.id,
          serialNumber: campaign.generatedQuantity + index,
          hasBenefit: !!assignedBenefitId,
          benefitId: assignedBenefitId,
        },
      });
      await addEvent(tx, { cardId: card.id, eventType: "CARD_CREATED", actorId, actorRole: "ADMIN", toStatus: "GENERATED", metadata: { batchId: batch.id, hasBenefit: !!assignedBenefitId, benefitId: assignedBenefitId } });
      cards.push({ id: card.id, cardCode: card.cardCode, qrToken: token, hasBenefit: !!assignedBenefitId });
    }
    await tx.marketingCampaign.update({ where: { id: campaignId }, data: { generatedQuantity: { increment: count } } });
    return { batch, cards };
  }, { isolationLevel: "Serializable" });
  return created;
};

const validateQrTokenCardIds = (cardIds) => {
  if (!Array.isArray(cardIds) || cardIds.length === 0) {
    throw new Error("At least one card ID is required.");
  }
  if (cardIds.length > 500) {
    throw new Error("Cannot prepare QR codes for more than 500 cards at once.");
  }
  if (cardIds.some((cardId) => typeof cardId !== "string" || !cardId.trim())) {
    throw new Error("Every card ID must be a non-empty string.");
  }
  const uniqueCardIds = [...new Set(cardIds)];
  if (uniqueCardIds.length !== cardIds.length) {
    throw new Error("Duplicate card IDs are not allowed.");
  }
  return uniqueCardIds;
};

export const getMarketingCardQrTokensForPrint = async ({ cardIds, actorId }) => {
  const uniqueCardIds = validateQrTokenCardIds(cardIds);
  return prisma.$transaction(async (tx) => {
    const cards = await tx.marketingCard.findMany({
      where: { id: { in: uniqueCardIds } },
      select: { id: true, cardCode: true, qrTokenHash: true },
    });
    if (cards.length !== uniqueCardIds.length) {
      throw new Error("One or more selected cards could not be found.");
    }

    const printableCards = [];
    const legacyCardIds = [];
    for (const card of cards) {
      const qrToken = marketingCardQrTokenForCard(card.id);
      if (card.qrTokenHash !== hashToken(qrToken)) {
        legacyCardIds.push(card.id);
        printableCards.push({ id: card.id, cardCode: card.cardCode, qrToken: null });
        continue;
      }

      await addEvent(tx, {
        cardId: card.id,
        eventType: "CARD_QR_TOKEN_PRINTED",
        actorId,
        actorRole: "ADMIN",
        metadata: { reason: "ADMIN_PRINT" },
      });
      printableCards.push({ id: card.id, cardCode: card.cardCode, qrToken });
    }

    return { cards: printableCards, legacyCardIds };
  }, { isolationLevel: "Serializable" });
};

export const replaceLegacyMarketingCardQrTokens = async ({
  cardIds,
  actorId,
  confirmLegacyReplacement = false,
}) => {
  const uniqueCardIds = validateQrTokenCardIds(cardIds);
  return prisma.$transaction(async (tx) => {
    const cards = await tx.marketingCard.findMany({
      where: { id: { in: uniqueCardIds } },
      select: {
        id: true,
        cardCode: true,
        qrTokenHash: true,
        physicalStatus: true,
        exchangeLockRequestId: true,
        customerLinks: { take: 1, select: { id: true } },
        orderLink: { select: { id: true } },
      },
    });
    if (cards.length !== uniqueCardIds.length) {
      throw new Error("One or more selected cards could not be found.");
    }

    const printableCards = [];
    for (const card of cards) {
      const qrToken = marketingCardQrTokenForCard(card.id);
      if (card.qrTokenHash === hashToken(qrToken)) {
        printableCards.push({ id: card.id, cardCode: card.cardCode, qrToken });
        continue;
      }
      if (confirmLegacyReplacement !== true) {
        throw Object.assign(new Error(
          "Explicit confirmation is required to replace this legacy QR token. Its previous print will stop working.",
        ), {
          code: "MARKETING_CARD_QR_REPLACEMENT_CONFIRMATION_REQUIRED",
          statusCode: 409,
        });
      }
      if (
        !card ||
        card.physicalStatus === "CANCELLED" ||
        ["RESERVED", "ATTACHED"].includes(card.physicalStatus) ||
        card.exchangeLockRequestId ||
        card.orderLink ||
        card.customerLinks?.length
      ) {
        throw Object.assign(new Error(
          `Card ${card.cardCode} is already in use and its legacy QR cannot be replaced.`,
        ), {
          code: "MARKETING_CARD_NOT_ELIGIBLE",
          statusCode: 409,
        });
      }

      const updated = await tx.marketingCard.updateMany({
        where: {
          id: card.id,
          qrTokenHash: card.qrTokenHash,
          physicalStatus: card.physicalStatus,
          exchangeLockRequestId: null,
          customerLinks: { none: {} },
          orderLink: null,
        },
        data: { qrTokenHash: hashToken(qrToken) },
      });
      if (updated.count !== 1) {
        throw Object.assign(new Error(
          `Card ${card.cardCode} changed while replacing its legacy QR. Refresh and try again.`,
        ), {
          code: "MARKETING_CARD_NOT_ELIGIBLE",
          statusCode: 409,
        });
      }

      await addEvent(tx, {
        cardId: card.id,
        eventType: "CARD_QR_TOKEN_REPLACED",
        actorId,
        actorRole: "ADMIN",
        fromStatus: card.physicalStatus,
        toStatus: card.physicalStatus,
        metadata: { reason: "ADMIN_CONFIRMED_LEGACY_QR_REPLACEMENT" },
      });
      printableCards.push({ id: card.id, cardCode: card.cardCode, qrToken });
    }

    return { cards: printableCards };
  }, { isolationLevel: "Serializable" });
};

export const listAdminCards = async ({ partnerId, campaignId, manufacturerId, distributorId, status, page = 1, pageSize = 50, search } = {}) => {
  await expireCampaignCards();
  const where = {
    ...(campaignId ? { campaignId } : {}),
    ...(partnerId && !campaignId ? { campaign: { marketingPartnerId: partnerId } } : {}),
    ...(manufacturerId ? { assignedManufacturerId: manufacturerId } : {}),
    ...(distributorId ? { assignedDistributorId: distributorId } : {}),
    ...(status && status !== "all" ? { physicalStatus: status } : {}),
    ...(search ? { cardCode: { contains: search } } : {}),
  };
  const skip = (Math.max(1, Number(page)) - 1) * Number(pageSize);
  const take = Math.min(200, Math.max(1, Number(pageSize)));
  const [cards, total] = await Promise.all([
    prisma.marketingCard.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take,
      include: {
        campaign: { include: { marketingPartner: true } },
        benefit: true,
        batch: true,
        assignedManufacturer: { select: { id: true, name: true, city: true } },
        assignedDistributor: { select: { id: true, name: true, city: true } },
        events: {
          where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, eventType: true, createdAt: true, referenceId: true, metadata: true },
        },
        benefitRedemptions: {
          where: { status: "REJECTED" },
          select: { status: true },
        },
      },
    }),
    prisma.marketingCard.count({ where }),
  ]);
  return {
    cards: cards.map((card) => {
      const partnerRejected = isMarketingCardRejected(card);
      const latestRejection = getActivePartnerCardRejection(card)[0] || null;
      return {
        ...card,
        partnerRejected,
        partnerRejectionReason: partnerRejected
          ? latestRejection?.metadata?.reason || "Legacy partner rejection"
          : null,
        partnerRejectedAt: partnerRejected ? latestRejection?.createdAt || null : null,
      };
    }),
    total,
    page: Number(page),
    pageSize: take,
    totalPages: Math.ceil(total / take),
  };
};

export const getAdminCardStats = async () => {
  await expireCampaignCards();
  const [
    partnerStats,
    campaignStats,
    manufacturerStats,
    distributorStats,
    statusBreakdown,
  ] = await Promise.all([
    // Per-partner: total generated, attached, cancelled
    prisma.marketingCard.groupBy({
      by: ["partnerId"],
      _count: { _all: true },
    }),
    // Per-campaign: total, attached, cancelled, activated
    prisma.marketingCampaign.findMany({
      include: {
        marketingPartner: { select: { id: true, name: true, code: true } },
        _count: { select: { cards: true, batches: true } },
        benefits: {
          select: {
            id: true,
            name: true,
            description: true,
            benefitType: true,
            value: true,
            maxDiscountAmount: true,
            percentage: true,
            quantity: true,
            assignedQuantity: true,
            productTier: true,
            terms: true,
            rewardValidityDays: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    }),
    // Per-manufacturer: assigned, received, attached, cancelled
    prisma.marketingCard.groupBy({
      by: ["assignedManufacturerId", "physicalStatus"],
      where: { assignedManufacturerId: { not: null } },
      _count: { _all: true },
    }),
    prisma.marketingCard.groupBy({
      by: ["assignedDistributorId", "physicalStatus"],
      where: { assignedDistributorId: { not: null } },
      _count: { _all: true },
    }),
    // Global status breakdown
    prisma.marketingCard.groupBy({
      by: ["physicalStatus"],
      _count: { _all: true },
    }),
  ]);

  // Partner lookup
  const allPartners = await prisma.marketingPartner.findMany({ select: { id: true, name: true, code: true, status: true } });
  const partnerMap = Object.fromEntries(allPartners.map((p) => [p.id, p]));

  // Enrich partner stats
  const partnerBreakdown = await Promise.all(allPartners.map(async (partner) => {
    const rows = await prisma.marketingCard.groupBy({
      by: ["physicalStatus"],
      where: { partnerId: partner.id },
      _count: { _all: true },
    });
    const statusMap = Object.fromEntries(rows.map((r) => [r.physicalStatus, r._count._all]));
    const total = Object.values(statusMap).reduce((s, v) => s + v, 0);
    return { partner, total, ...statusMap };
  }));

  // Manufacturer breakdown
  const manufacturerIds = [...new Set(manufacturerStats.filter((r) => r.assignedManufacturerId).map((r) => r.assignedManufacturerId))];
  const manufacturers = await prisma.manufacturer.findMany({ where: { id: { in: manufacturerIds } }, select: { id: true, name: true, city: true } });
  const manuMap = Object.fromEntries(manufacturers.map((m) => [m.id, m]));
  const manuBreakdown = {};
  for (const row of manufacturerStats) {
    const id = row.assignedManufacturerId;
    if (!id) continue;
    if (!manuBreakdown[id]) manuBreakdown[id] = { manufacturer: manuMap[id] || { id, name: "Unknown" }, total: 0 };
    manuBreakdown[id][row.physicalStatus] = row._count._all;
    manuBreakdown[id].total += row._count._all;
  }

  const distributorIds = [...new Set(distributorStats.map((row) => row.assignedDistributorId).filter(Boolean))];
  const distributors = await prisma.distributor.findMany({
    where: { id: { in: distributorIds } },
    select: { id: true, name: true, city: true },
  });
  const distributorMap = Object.fromEntries(distributors.map((distributor) => [distributor.id, distributor]));
  const distributorBreakdown = {};
  for (const row of distributorStats) {
    const id = row.assignedDistributorId;
    if (!id) continue;
    if (!distributorBreakdown[id]) {
      distributorBreakdown[id] = { distributor: distributorMap[id] || { id, name: "Unknown" }, total: 0 };
    }
    distributorBreakdown[id][row.physicalStatus] = row._count._all;
    distributorBreakdown[id].total += row._count._all;
  }

  return {
    partnerBreakdown,
    campaignBreakdown: campaignStats.map((c) => ({
      id: c.id, name: c.name, status: c.status,
      isOwnStore: c.isOwnStore,
      targetScopeType: c.targetScopeType, targetProvince: c.targetProvince, targetDistrict: c.targetDistrict,
      partner: c.marketingPartner,
      cardCount: c._count.cards, batchCount: c._count.batches,
      generatedQuantity: c.generatedQuantity, requestedQuantity: c.requestedQuantity,
      benefits: c.benefits,
      startsAt: c.startsAt, endsAt: c.endsAt, createdAt: c.createdAt,
    })),
    manufacturerBreakdown: Object.values(manuBreakdown),
    distributorBreakdown: Object.values(distributorBreakdown),
    statusBreakdown: Object.fromEntries(statusBreakdown.map((r) => [r.physicalStatus, r._count._all])),
  };
};

export const adminInvalidateCards = async ({ cardIds, reason, actorId }) => {
  if (!Array.isArray(cardIds) || cardIds.length === 0) throw new Error("At least one card ID is required.");
  if (cardIds.length > 500) throw new Error("Cannot invalidate more than 500 cards at once.");

  return prisma.$transaction(async (tx) => {
    const cards = await tx.marketingCard.findMany({
      where: { id: { in: cardIds } },
      include: { assignments: { orderBy: { assignedAt: "desc" }, take: 1 } },
    });
    if (cards.length === 0) throw new Error("No cards found.");

    const results = { succeeded: [], skipped: [], failed: [] };
    for (const card of cards) {
      if (card.physicalStatus === "CANCELLED") {
        results.skipped.push({ id: card.id, reason: "Already cancelled." });
        continue;
      }
      if (["REDEEMED"].includes(card.physicalStatus)) {
        results.skipped.push({ id: card.id, reason: `Cannot invalidate a ${card.physicalStatus} card.` });
        continue;
      }
      try {
        await tx.marketingCard.update({ where: { id: card.id }, data: { physicalStatus: "CANCELLED" } });
        const assignment = card.assignments?.[0];
        if (assignment && assignment.status !== "CANCELLED") {
          await tx.marketingCardAssignment.update({ where: { id: assignment.id }, data: { status: "CANCELLED", notes: reason || "Invalidated by admin." } });
        }
        await addEvent(tx, { cardId: card.id, eventType: "CARD_CANCELLED", actorId, actorRole: "ADMIN", fromStatus: card.physicalStatus, toStatus: "CANCELLED", metadata: { reason: reason || "Admin invalidation" } });
        results.succeeded.push({ id: card.id, fromStatus: card.physicalStatus });
      } catch (err) {
        results.failed.push({ id: card.id, reason: err.message });
      }
    }
    return { results, summary: { total: cards.length, succeeded: results.succeeded.length, skipped: results.skipped.length, failed: results.failed.length } };
  });
};

export const getCardMetrics = async () => {
  await expireCampaignCards();
  const [physicalStatuses, assignedCount, receivedCount, attachedCount, deliveredCount, activatedCount, redeemedCount] = await Promise.all([
    prisma.marketingCard.groupBy({ by: ["physicalStatus"], _count: { _all: true } }),
    prisma.marketingCardAssignment.count({ where: { status: { not: "CANCELLED" } } }),
    prisma.marketingCardReceipt.count(),
    prisma.marketingCardOrder.count(),
    prisma.marketingCardOrder.count({ where: { order: { fulfillmentStatus: "delivered" } } }),
    prisma.marketingCardCustomer.count({ where: { status: "ACTIVE" } }),
    prisma.marketingBenefitRedemption.count({
      where: {
        OR: [
          { status: "REDEEMED" },
          { status: "SUSPENDED", suspendedFromStatus: "REDEEMED" },
        ],
      },
    }),
  ]);
  return {
    physical: Object.fromEntries(physicalStatuses.map((item) => [item.physicalStatus, item._count._all])),
    assigned: assignedCount,
    received: receivedCount,
    attached: attachedCount,
    delivered: deliveredCount,
    activated: activatedCount,
    redeemed: redeemedCount,
  };
};

export const assignCards = async ({ campaignId, distributorId, quantity, cardIds, actorId }) => {
  await expireCampaignCards();
  const distributor = await prisma.distributor.findFirst({
    where: { id: distributorId, status: "ACTIVE", isActive: true },
    select: { id: true },
  });
  if (!distributor) throw new Error("Active distributor not found.");
  const requestedIds = Array.isArray(cardIds) && cardIds.length ? cardIds : null;
  const count = requestedIds ? requestedIds.length : assertQuantity(quantity);

  return prisma.$transaction(async (tx) => {
    const campaign = await tx.marketingCampaign.findUnique({
      where: { id: campaignId },
      select: { id: true, status: true, endsAt: true, cardExpiresAt: true },
    });
    if (!campaign) throw new Error("Campaign not found.");
    assertCampaignAcceptingCardDistribution(campaign);

    const cards = await tx.marketingCard.findMany({
      where: {
        campaignId,
        physicalStatus: "GENERATED",
        assignedManufacturerId: null,
        assignedDistributorId: null,
        assignedPartnerId: null,
        assignedOrganization: null,
        isPublic: false,
        ...(requestedIds ? { id: { in: requestedIds } } : {}),
      },
      orderBy: { createdAt: "asc" },
      take: count,
    });
    if (cards.length !== count) throw new Error("Not enough unassigned cards are available for this assignment.");

    const assignments = [];
    for (const card of cards) {
      const changed = await tx.marketingCard.updateMany({
        where: {
          id: card.id,
          physicalStatus: "GENERATED",
          assignedManufacturerId: null,
          assignedDistributorId: null,
          assignedPartnerId: null,
          assignedOrganization: null,
          isPublic: false,
        },
        data: { assignedDistributorId: distributorId, physicalStatus: "ASSIGNED", assignedAt: new Date() },
      });
      if (changed.count !== 1) throw new Error("Card inventory changed during assignment. Please retry.");
      const assignment = await tx.marketingCardAssignment.create({ data: { cardId: card.id, distributorId, assignedBy: actorId } });
      await addEvent(tx, {
        cardId: card.id,
        eventType: "CARD_ASSIGNED_TO_DISTRIBUTOR",
        actorId,
        actorRole: "ADMIN",
        fromStatus: "GENERATED",
        toStatus: "ASSIGNED",
        referenceId: assignment.id,
        metadata: { distributorId },
      });
      assignments.push(assignment);
    }
    await tx.marketingCardBatch.updateMany({ where: { id: { in: cards.map((card) => card.batchId) } }, data: { status: "ASSIGNED" } });
    return { count: assignments.length, assignments };
  }, { isolationLevel: "Serializable" });
};

export const assignCardsToOrganization = async ({
  campaignId,
  marketingPartnerId,
  assignedOrganization,
  isPublic = false,
  quantity,
  cardIds,
  actorId,
}) => {
  const publicAssignment = isPublic === true || String(isPublic).toLowerCase() === "true";
  const hasPartner = Boolean(String(marketingPartnerId || "").trim());
  const organizationName = String(assignedOrganization || "").trim();
  if ((publicAssignment && (hasPartner || organizationName)) || (!publicAssignment && hasPartner === Boolean(organizationName))) {
    throw new Error(publicAssignment
      ? "Public assignment cannot include a partner or custom organization."
      : "Select either a marketing partner, a custom organization name, or everyone.");
  }
  if (organizationName.length > 191) throw new Error("Organization name must be 191 characters or fewer.");

  if (!publicAssignment && !hasPartner && !organizationName) {
    throw new Error("Select either a marketing partner or enter a custom organization name.");
  }

  const partner = hasPartner
    ? await prisma.marketingPartner.findFirst({
        where: { id: String(marketingPartnerId).trim(), status: "ACTIVE" },
        select: { id: true, name: true },
      })
    : null;
  if (hasPartner && !partner) throw new Error("Active marketing partner not found.");

  const requestedIds = Array.isArray(cardIds) && cardIds.length ? cardIds : null;
  const count = requestedIds ? requestedIds.length : assertQuantity(quantity);
  const resolvedOrganization = publicAssignment ? null : partner?.name || organizationName;

  return prisma.$transaction(async (tx) => {
    const campaign = await tx.marketingCampaign.findUnique({
      where: { id: campaignId },
      select: { id: true, isOwnStore: true, status: true, endsAt: true, cardExpiresAt: true },
    });
    if (!campaign) throw new Error("Campaign not found.");
    if (!campaign.isOwnStore) throw new Error("Organization assignment is only available for Own Store campaigns.");
    assertCampaignAcceptingCardDistribution(campaign);

    const cards = await tx.marketingCard.findMany({
      where: {
        campaignId,
        physicalStatus: "GENERATED",
        assignedOrganization: null,
        assignedPartnerId: null,
        assignedManufacturerId: null,
        assignedDistributorId: null,
        isPublic: false,
        ...(requestedIds ? { id: { in: requestedIds } } : {}),
      },
      orderBy: { createdAt: "asc" },
      take: count,
      select: { id: true, physicalStatus: true },
    });
    if (cards.length !== count) throw new Error("Not enough unassigned Own Store cards are available.");

    const updated = await tx.marketingCard.updateMany({
      where: {
        id: { in: cards.map(({ id }) => id) },
        physicalStatus: "GENERATED",
        assignedOrganization: null,
        assignedPartnerId: null,
        assignedManufacturerId: null,
        assignedDistributorId: null,
        isPublic: false,
      },
      data: {
        assignedOrganization: resolvedOrganization,
        assignedPartnerId: partner?.id || null,
        isPublic: publicAssignment,
      },
    });
    if (updated.count !== cards.length) throw new Error("Card inventory changed during organization assignment. Please retry.");

    await tx.marketingCardEvent.createMany({
      data: cards.map(({ id }) => ({
        cardId: id,
        eventType: publicAssignment ? "CARD_ASSIGNED_TO_PUBLIC" : "CARD_ASSIGNED_TO_ORGANIZATION",
        actorId,
        actorRole: "ADMIN",
        fromStatus: "GENERATED",
        toStatus: "GENERATED",
        metadata: {
          marketingPartnerId: partner?.id || null,
          assignedOrganization: resolvedOrganization,
          isPublic: publicAssignment,
        },
      })),
    });

    return {
      count: cards.length,
      assignedOrganization: resolvedOrganization,
      isPublic: publicAssignment,
      marketingPartner: partner,
    };
  }, { isolationLevel: "Serializable" });
};

export const getManufacturerInventory = async ({ manufacturerId, status }) => {
  await expireCampaignCards();
  return prisma.marketingCard.findMany({
    where: {
      assignedManufacturerId: manufacturerId,
      ...(status && status !== "all" ? { physicalStatus: status } : {}),
    },
    orderBy: { assignedAt: "desc" },
    include: { campaign: { include: { marketingPartner: true } }, batch: true, orderLink: true, assignments: { orderBy: { assignedAt: "desc" }, take: 1, include: { receipt: true } } },
  });
};

export const receiveCard = async ({ cardId, manufacturerId, notes }) => prisma.$transaction(async (tx) => {
  await expireCampaignCards({ db: tx });
  const card = await tx.marketingCard.findUnique({ where: { id: cardId }, include: { assignments: { orderBy: { assignedAt: "desc" }, take: 1 } } });
  const assignment = card?.assignments?.[0];
  if (!card || !assignment || assignment.manufacturerId !== manufacturerId) throw new Error("Assigned card not found.");
  if (card.physicalStatus === "AVAILABLE") return card;
  if (card.physicalStatus !== "ASSIGNED") throw new Error("Only assigned cards can be received.");
  await tx.marketingCardReceipt.create({ data: { assignmentId: assignment.id, confirmedBy: manufacturerId, notes: notes || null } });
  const updated = await tx.marketingCard.update({ where: { id: card.id }, data: { physicalStatus: "AVAILABLE", receivedAt: new Date() } });
  await tx.marketingCardAssignment.update({ where: { id: assignment.id }, data: { status: "RECEIVED", confirmedAt: new Date(), notes: notes || assignment.notes } });
  await addEvent(tx, { cardId: card.id, eventType: "CARD_RECEIPT_CONFIRMED", actorId: manufacturerId, actorRole: "MANUFACTURER", fromStatus: "ASSIGNED", toStatus: "AVAILABLE", referenceId: assignment.id });
  return updated;
});

/**
 * Bulk update card statuses for a manufacturer.
 * action: "RECEIVE"    → ASSIGNED → AVAILABLE  (confirms receipt)
 * action: "DAMAGED"    → ASSIGNED | AVAILABLE  → CANCELLED  (physical damage)
 * action: "NOT_FOUND"  → ASSIGNED → CANCELLED  (card missing / not delivered)
 */
export const bulkUpdateManufacturerCards = async ({ cardIds, action, manufacturerId, notes }) => {
  if (!Array.isArray(cardIds) || cardIds.length === 0) throw new Error("At least one card must be selected.");
  if (cardIds.length > 200) throw new Error("Cannot update more than 200 cards at once.");
  const validActions = ["RECEIVE", "DAMAGED", "NOT_FOUND"];
  if (!validActions.includes(action)) throw new Error(`Invalid action. Must be one of: ${validActions.join(", ")}.`);

  return prisma.$transaction(async (tx) => {
    await expireCampaignCards({ db: tx });
    // Fetch all cards scoped to this manufacturer
    const cards = await tx.marketingCard.findMany({
      where: { id: { in: cardIds }, assignedManufacturerId: manufacturerId },
      include: { assignments: { orderBy: { assignedAt: "desc" }, take: 1 } },
    });

    const found = new Set(cards.map((c) => c.id));
    const notFound = cardIds.filter((id) => !found.has(id));
    if (notFound.length > 0) throw new Error(`${notFound.length} card(s) not found in your inventory.`);

    const results = { succeeded: [], skipped: [], failed: [] };

    for (const card of cards) {
      const assignment = card.assignments?.[0];
      const fromStatus = card.physicalStatus;

      try {
        if (action === "RECEIVE") {
          if (fromStatus === "AVAILABLE") { results.skipped.push({ id: card.id, reason: "Already received." }); continue; }
          if (fromStatus !== "ASSIGNED") { results.skipped.push({ id: card.id, reason: `Cannot receive card with status ${fromStatus}.` }); continue; }
          if (!assignment) { results.failed.push({ id: card.id, reason: "No assignment record found." }); continue; }
          await tx.marketingCardReceipt.create({ data: { assignmentId: assignment.id, confirmedBy: manufacturerId, notes: notes || null } });
          await tx.marketingCard.update({ where: { id: card.id }, data: { physicalStatus: "AVAILABLE", receivedAt: new Date() } });
          await tx.marketingCardAssignment.update({ where: { id: assignment.id }, data: { status: "RECEIVED", confirmedAt: new Date(), notes: notes || assignment.notes } });
          await addEvent(tx, { cardId: card.id, eventType: "CARD_RECEIPT_CONFIRMED", actorId: manufacturerId, actorRole: "MANUFACTURER", fromStatus, toStatus: "AVAILABLE", referenceId: assignment?.id });
          results.succeeded.push({ id: card.id, toStatus: "AVAILABLE" });

        } else if (action === "DAMAGED") {
          if (!["ASSIGNED", "AVAILABLE"].includes(fromStatus)) { results.skipped.push({ id: card.id, reason: `Cannot mark ${fromStatus} card as damaged.` }); continue; }
          await tx.marketingCard.update({ where: { id: card.id }, data: { physicalStatus: "CANCELLED" } });
          if (assignment && assignment.status !== "CANCELLED") {
            await tx.marketingCardAssignment.update({ where: { id: assignment.id }, data: { status: "CANCELLED", notes: notes || "Marked as DAMAGED by manufacturer." } });
          }
          await addEvent(tx, { cardId: card.id, eventType: "CARD_CANCELLED", actorId: manufacturerId, actorRole: "MANUFACTURER", fromStatus, toStatus: "CANCELLED", metadata: { reason: "DAMAGED", notes: notes || null } });
          results.succeeded.push({ id: card.id, toStatus: "CANCELLED", reason: "DAMAGED" });

        } else if (action === "NOT_FOUND") {
          if (fromStatus !== "ASSIGNED") { results.skipped.push({ id: card.id, reason: `Only ASSIGNED cards can be marked as not found. Current status: ${fromStatus}.` }); continue; }
          await tx.marketingCard.update({ where: { id: card.id }, data: { physicalStatus: "CANCELLED" } });
          if (assignment && assignment.status !== "CANCELLED") {
            await tx.marketingCardAssignment.update({ where: { id: assignment.id }, data: { status: "CANCELLED", notes: notes || "Marked as NOT FOUND by manufacturer." } });
          }
          await addEvent(tx, { cardId: card.id, eventType: "CARD_CANCELLED", actorId: manufacturerId, actorRole: "MANUFACTURER", fromStatus, toStatus: "CANCELLED", metadata: { reason: "NOT_FOUND", notes: notes || null } });
          results.succeeded.push({ id: card.id, toStatus: "CANCELLED", reason: "NOT_FOUND" });
        }
      } catch (err) {
        results.failed.push({ id: card.id, reason: err.message });
      }
    }

    return results;
  });
};

export const isCardOrderAssignmentOwner = ({ order, assignment, manufacturerId, distributorId }) => Boolean(
  order &&
  assignment &&
  (!manufacturerId || assignment.manufacturerId === manufacturerId) &&
  (!distributorId || assignment.distributorId === distributorId) &&
  (!manufacturerId || !order.manufacturerId || order.manufacturerId === manufacturerId) &&
  (!distributorId || !order.distributorId || order.distributorId === distributorId)
);

const CARD_CHANGE_LOCKED_STATUSES = new Set([
  "ON_HOLD",
  "READY_FOR_PICKUP",
  "PICKED_UP",
  "IN_TRANSIT",
  "ARRIVED_AT_DESTINATION",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "RETURN_REQUESTED",
  "RETURNED",
]);

const isMarketingCardChangeLocked = (order, assignment) => {
  const assignmentStatus = String(assignment?.status || "").trim().toUpperCase();
  const orderStatus = String(order?.fulfillmentStatus || "").trim().toUpperCase();
  const delivery = order?.deliveryOrder;
  const deliveryState = String(delivery?.state || "").trim().toUpperCase();
  return CARD_CHANGE_LOCKED_STATUSES.has(assignmentStatus) ||
    CARD_CHANGE_LOCKED_STATUSES.has(orderStatus) ||
    Boolean(delivery?.ncmOrderId || delivery?.pickedUpAt || delivery?.deliveredAt) ||
    ["SUBMISSION_PENDING", "NCM_SUBMISSION_STARTED", "NCM_CREATED", "PICKUP_CONFIRMED", "PICKED_UP", "IN_TRANSIT", "ARRIVED_AT_DESTINATION", "OUT_FOR_DELIVERY", "DELIVERED"]
      .includes(deliveryState);
};

export const attachRandomCardToOrder = async ({
  orderId,
  manufacturerId,
  distributorId,
  refreshExisting = false,
}) => prisma.$transaction(async (tx) => {
  await expireCampaignCards({ db: tx });
  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: {
      marketingCardOrder: { include: { card: { include: { campaign: true } } } },
      deliveryOrder: true,
    },
  });
  if (!order) throw new Error("Order not found or unauthorized.");
  const assignment = await tx.orderAssignment.findUnique({ where: { orderId } });
  if (!isCardOrderAssignmentOwner({ order, assignment, manufacturerId, distributorId })) {
    throw new Error("Order not found or unauthorized.");
  }
  if (!order.marketingCardRequired) throw new Error("This order does not require a marketing card.");

  const currentLink = order.marketingCardOrder;
  const currentCardIsValid = Boolean(
    currentLink &&
    currentLink.card?.physicalStatus === "ATTACHED" &&
    isMarketingCardAttachable(currentLink.card)
  );
  if (currentCardIsValid && !refreshExisting) return currentLink;
  if (isMarketingCardChangeLocked(order, assignment)) {
    const error = new Error("Marketing cards cannot be changed after delivery handoff has started.");
    error.code = "MARKETING_CARD_REFRESH_LOCKED";
    throw error;
  }

  const cardScope = {
    ...(manufacturerId
      ? {
          assignedManufacturerId: manufacturerId,
          assignments: { some: { manufacturerId, status: "RECEIVED", receipt: { isNot: null } } },
        }
      : { assignedDistributorId: distributorId }),
    physicalStatus: "AVAILABLE",
    events: {
      none: {
        referenceId: orderId,
        eventType: "CARD_RELEASED_FOR_ORDER_REFRESH",
      },
    },
  };
  const campaignRows = await tx.marketingCampaign.findMany({
    where: { cards: { some: cardScope } },
    include: {
      cards: {
        where: cardScope,
        orderBy: [{ serialNumber: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        take: 1,
      },
    },
  });
  const inventory = campaignRows.flatMap(({ cards, ...campaign }) =>
    cards.length ? [{ ...cards[0], campaign }] : []
  );
  const now = new Date();
  const parsedItems = (() => {
    if (Array.isArray(order.items)) return order.items;
    if (typeof order.items === "string") {
      try { return JSON.parse(order.items); } catch { return []; }
    }
    return [];
  })();
  const productIds = [...new Set(parsedItems
    .map((item) => String(item?.productId || item?._id || item?.id || "").trim())
    .filter(Boolean))];
  const productRules = productIds.length
    ? await tx.marketingCampaignProductRule.findMany({
      where: { productId: { in: productIds } },
      select: { campaignId: true },
    })
    : [];
  const preferredCampaignIds = new Set(productRules.map(({ campaignId }) => campaignId));

  const orderCategories = new Set(
    parsedItems
      .flatMap((item) => [item.category, item.subCategory, item.name])
      .filter(Boolean)
      .map((value) => String(value).toLowerCase().trim())
  );
  const productPreferredInventory = inventory.filter((card) =>
    preferredCampaignIds.has(card.campaignId) && isMarketingCardAttachable(card, now)
  );
  const eligibleInventory = inventory.filter((card) => {
    const campaign = card.campaign;
    return isMarketingCardAttachable(card, now) &&
      campaignMeetsMinimumOrderValue(campaign, order) &&
      campaignMatchesOrder(campaign, order);
  });
  const fallbackInventory = inventory.filter((card) => isMarketingCardAttachable(card, now));
  let selectionInventory = productPreferredInventory.length
    ? productPreferredInventory
    : eligibleInventory.length
      ? eligibleInventory
      : fallbackInventory;

  if (refreshExisting && currentLink && selectionInventory.length > 1) {
    const otherCampaigns = selectionInventory.filter((card) => card.campaignId !== currentLink.card.campaignId);
    if (otherCampaigns.length) selectionInventory = otherCampaigns;
  }
  if (!selectionInventory.length) {
    const error = new Error("No received marketing cards from an active, unexpired campaign are available at this hub.");
    error.code = "MARKETING_CARD_NOT_ELIGIBLE";
    throw error;
  }

  const candidateTiers = {
    CAT_DISTRICT:   { tier: "CAT_DISTRICT",   weight: 10, cards: [] },
    CAT_PROVINCE:   { tier: "CAT_PROVINCE",   weight: 8,  cards: [] },
    CAT_NATIONWIDE: { tier: "CAT_NATIONWIDE", weight: 6,  cards: [] },
    GEN_DISTRICT:   { tier: "GEN_DISTRICT",   weight: 5,  cards: [] },
    GEN_PROVINCE:   { tier: "GEN_PROVINCE",   weight: 3,  cards: [] },
    GEN_NATIONWIDE: { tier: "GEN_NATIONWIDE", weight: 2,  cards: [] },
  };

  for (const card of selectionInventory) {
    const campaign = card.campaign;
    const categoryCheck = campaignMatchesCategory(campaign, orderCategories);
    const isCategoryMatch = categoryCheck.isTargeted && categoryCheck.matches;
    const scope = campaign.targetScopeType || "NATIONWIDE";
    if (isCategoryMatch) {
      if (scope === "DISTRICT") candidateTiers.CAT_DISTRICT.cards.push(card);
      else if (scope === "PROVINCE") candidateTiers.CAT_PROVINCE.cards.push(card);
      else candidateTiers.CAT_NATIONWIDE.cards.push(card);
    } else if (!categoryCheck.isTargeted) {
      if (scope === "DISTRICT") candidateTiers.GEN_DISTRICT.cards.push(card);
      else if (scope === "PROVINCE") candidateTiers.GEN_PROVINCE.cards.push(card);
      else candidateTiers.GEN_NATIONWIDE.cards.push(card);
    } else {
      candidateTiers.GEN_NATIONWIDE.cards.push(card);
    }
  }

  const activeTiers = Object.values(candidateTiers).filter((tier) => tier.cards.length > 0);
  const totalWeight = activeTiers.reduce((sum, tier) => sum + tier.weight, 0);
  let randomWeight = Math.random() * totalWeight;
  let chosenTierCards = activeTiers[0].cards;
  for (const tier of activeTiers) {
    if (randomWeight < tier.weight) {
      chosenTierCards = tier.cards;
      break;
    }
    randomWeight -= tier.weight;
  }

  const selected = chosenTierCards[crypto.randomInt(chosenTierCards.length)];
  const claimed = await tx.marketingCard.updateMany({
    where: {
      id: selected.id,
      ...(manufacturerId ? { assignedManufacturerId: manufacturerId } : { assignedDistributorId: distributorId }),
      physicalStatus: "AVAILABLE",
    },
    data: { physicalStatus: "ATTACHED", reservedAt: new Date(), attachedAt: new Date() },
  });
  if (claimed.count !== 1) throw new Error("Card inventory changed during attachment. Please retry.");

  if (currentLink) {
    const releaseToAvailable = currentCardIsValid && refreshExisting;
    const invalidationReason = currentLink.card?.campaign?.status === "ACTIVE" &&
      currentLink.card.campaign.endsAt && now > new Date(currentLink.card.campaign.endsAt)
      ? "CAMPAIGN_ENDED_BEFORE_ORDER_PLACEMENT"
      : currentLink.card?.campaign?.cardExpiresAt && now > new Date(currentLink.card.campaign.cardExpiresAt)
        ? "CARD_EXPIRED_BEFORE_ORDER_PLACEMENT"
        : "CAMPAIGN_NO_LONGER_ACTIVE";
    if (currentLink.card?.physicalStatus === "ATTACHED") {
      const released = await tx.marketingCard.updateMany({
        where: { id: currentLink.cardId, physicalStatus: "ATTACHED" },
        data: {
          physicalStatus: releaseToAvailable ? "AVAILABLE" : "CANCELLED",
          reservedAt: null,
          attachedAt: null,
        },
      });
      if (released.count !== 1) throw new Error("The currently attached card changed during replacement. Please retry.");
    }
    await tx.marketingCardOrder.delete({ where: { id: currentLink.id } });
    if (currentLink.card?.physicalStatus === "ATTACHED") {
      await addEvent(tx, {
        cardId: currentLink.cardId,
        eventType: releaseToAvailable ? "CARD_RELEASED_FOR_ORDER_REFRESH" : "CARD_RELEASED_AFTER_CAMPAIGN_INVALIDATION",
        actorId: manufacturerId || distributorId,
        actorRole: manufacturerId ? "MANUFACTURER" : "DISTRIBUTOR",
        fromStatus: "ATTACHED",
        toStatus: releaseToAvailable ? "AVAILABLE" : "CANCELLED",
        referenceId: orderId,
        metadata: releaseToAvailable ? { reason: "DISTRIBUTOR_REFRESH" } : { reason: invalidationReason },
      });
    }
  }

  const link = await tx.marketingCardOrder.create({
    data: { cardId: selected.id, orderId, manufacturerId: manufacturerId || null, distributorId: distributorId || null },
  });
  await addEvent(tx, {
    cardId: selected.id,
    eventType: "CARD_ATTACHED_TO_ORDER",
    actorId: manufacturerId || distributorId,
    actorRole: manufacturerId ? "MANUFACTURER" : "DISTRIBUTOR",
    fromStatus: "AVAILABLE",
    toStatus: "ATTACHED",
    referenceId: orderId,
  });
  return tx.marketingCardOrder.findUnique({
    where: { id: link.id },
    include: { card: { include: { campaign: true } } },
  });
}, { isolationLevel: "Serializable" });

export const ensureOrderCardAttached = async ({ tx = prisma, orderId, manufacturerId, distributorId }) => {
  if (tx === prisma) {
    return prisma.$transaction(
      (client) => ensureOrderCardAttached({ tx: client, orderId, manufacturerId, distributorId }),
      { isolationLevel: "Serializable" },
    );
  }
  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: { marketingCardOrder: { include: { card: { include: { campaign: true } } } } },
  });
  if (!order) throw new Error("Order not found or unauthorized.");
  if (manufacturerId && order.manufacturerId && order.manufacturerId !== manufacturerId) {
    throw new Error("Order not found or unauthorized.");
  }
  if (distributorId && order.distributorId && order.distributorId !== distributorId) {
    throw new Error("Order not found or unauthorized.");
  }
  const features = await getPlatformFeatures(tx);
  if (!features.marketingCardsEnabled) return null;
  if (!order.marketingCardRequired) return order.marketingCardOrder;

  let cardLink = order.marketingCardOrder;
  if (
    cardLink &&
    cardLink.card?.physicalStatus === "ATTACHED" &&
    isMarketingCardAttachable(cardLink.card)
  ) return cardLink;

  if (distributorId) {
    const availableCards = await tx.marketingCard.findMany({
      where: {
        assignedDistributorId: distributorId,
        physicalStatus: "AVAILABLE",
        events: {
          none: {
            referenceId: orderId,
            eventType: "CARD_RELEASED_FOR_ORDER_REFRESH",
          },
        },
      },
      include: { campaign: true },
    });
    const hasAttachableCard = availableCards.some((card) => isMarketingCardAttachable(card));
    if (cardLink && cardLink.card?.physicalStatus !== "ATTACHED") {
      await tx.marketingCardOrder.delete({ where: { id: cardLink.id } });
      cardLink = null;
    }
    if (!hasAttachableCard) {
      if (cardLink?.card?.physicalStatus === "ATTACHED") {
        const invalidationReason = cardLink.card.campaign?.status === "ACTIVE" &&
          cardLink.card.campaign.endsAt && new Date() > new Date(cardLink.card.campaign.endsAt)
          ? "CAMPAIGN_ENDED_BEFORE_ORDER_PLACEMENT"
          : cardLink.card.campaign?.cardExpiresAt && new Date() > new Date(cardLink.card.campaign.cardExpiresAt)
            ? "CARD_EXPIRED_BEFORE_ORDER_PLACEMENT"
            : "CAMPAIGN_NO_LONGER_ACTIVE";
        const released = await tx.marketingCard.updateMany({
          where: { id: cardLink.cardId, physicalStatus: "ATTACHED" },
          data: { physicalStatus: "CANCELLED", reservedAt: null, attachedAt: null },
        });
        if (released.count !== 1) {
          throw new Error("The invalid marketing card changed during fulfillment. Refresh and try again.");
        }
        await addEvent(tx, {
          cardId: cardLink.cardId,
          eventType: "CARD_RELEASED_AFTER_CAMPAIGN_INVALIDATION",
          actorId: distributorId,
          actorRole: "DISTRIBUTOR",
          fromStatus: "ATTACHED",
          toStatus: "CANCELLED",
          referenceId: orderId,
          metadata: { reason: invalidationReason },
        });
      }
      if (cardLink) await tx.marketingCardOrder.delete({ where: { id: cardLink.id } });
      if (order.marketingCardRequired) {
        await tx.order.updateMany({
          where: { id: orderId, marketingCardRequired: true },
          data: { marketingCardRequired: false },
        });
      }
      return null;
    }
  }

  if (!cardLink) {
    const error = new Error("A marketing card must be attached before delivery handoff.");
    error.code = "MARKETING_CARD_REQUIRED";
    throw error;
  }
  const error = new Error("The attached marketing card's campaign has ended or the card has expired. Attach a replacement from an active campaign before continuing.");
  error.code = "MARKETING_CARD_REATTACH_REQUIRED";
  throw error;
};

export const getLocationMappingsService = async () => {
  const { locations } = await getLocationLookupData();
  return locations;
};

export const cardTokenHash = hashToken;

// ─────────────────────────────────────────────────────────────────────────────
// Distributor Hub Marketing Card Functions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * List all marketing cards assigned to a distributor hub.
 */
export const getDistributorInventory = async ({ distributorId, status }) => {
  await expireCampaignCards();
  return prisma.marketingCard.findMany({
    where: {
      assignedDistributorId: distributorId,
      ...(status && status !== "all" ? { physicalStatus: status } : {}),
    },
    orderBy: { assignedAt: "desc" },
    include: {
      campaign: { include: { marketingPartner: true } },
      batch: true,
      orderLink: true,
      assignments: { orderBy: { assignedAt: "desc" }, take: 1, include: { receipt: true } },
    },
  });
};

/**
 * Confirm receipt of a single marketing card assigned to a distributor hub.
 */
export const receiveCardAsDistributor = async ({ cardId, distributorId, notes }) =>
  prisma.$transaction(async (tx) => {
    await expireCampaignCards({ db: tx });
    const card = await tx.marketingCard.findUnique({
      where: { id: cardId },
      include: { assignments: { orderBy: { assignedAt: "desc" }, take: 1 } },
    });
    if (!card || card.assignedDistributorId !== distributorId) throw new Error("Assigned card not found.");
    if (card.physicalStatus === "AVAILABLE") return card;
    if (card.physicalStatus !== "ASSIGNED") throw new Error("Only assigned cards can be received.");
    const assignment = card.assignments?.[0];
    if (assignment) {
      await tx.marketingCardReceipt.create({
        data: { assignmentId: assignment.id, confirmedBy: distributorId, notes: notes || null },
      });
      await tx.marketingCardAssignment.update({
        where: { id: assignment.id },
        data: { status: "RECEIVED", confirmedAt: new Date(), notes: notes || assignment.notes },
      });
    }
    const updated = await tx.marketingCard.update({
      where: { id: card.id },
      data: { physicalStatus: "AVAILABLE", receivedAt: new Date() },
    });
    await addEvent(tx, {
      cardId: card.id,
      eventType: "CARD_RECEIPT_CONFIRMED",
      actorId: distributorId,
      actorRole: "DISTRIBUTOR",
      fromStatus: "ASSIGNED",
      toStatus: "AVAILABLE",
      referenceId: assignment?.id,
    });
    return updated;
  });

/**
 * Bulk update card statuses for a distributor hub.
 * action: "RECEIVE"   → ASSIGNED → AVAILABLE
 * action: "DAMAGED"   → ASSIGNED | AVAILABLE → CANCELLED
 * action: "NOT_FOUND" → ASSIGNED → CANCELLED
 */
export const bulkUpdateDistributorCards = async ({ cardIds, action, distributorId, notes }) => {
  if (!Array.isArray(cardIds) || cardIds.length === 0) throw new Error("At least one card must be selected.");
  if (cardIds.length > 200) throw new Error("Cannot update more than 200 cards at once.");
  const validActions = ["RECEIVE", "DAMAGED", "NOT_FOUND"];
  if (!validActions.includes(action)) throw new Error(`Invalid action. Must be one of: ${validActions.join(", ")}.`);

  return prisma.$transaction(async (tx) => {
    await expireCampaignCards({ db: tx });
    const cards = await tx.marketingCard.findMany({
      where: { id: { in: cardIds }, assignedDistributorId: distributorId },
      include: { assignments: { orderBy: { assignedAt: "desc" }, take: 1 } },
    });

    const found = new Set(cards.map((c) => c.id));
    const notFound = cardIds.filter((id) => !found.has(id));
    if (notFound.length > 0) throw new Error(`${notFound.length} card(s) not found in your inventory.`);

    const results = { succeeded: [], skipped: [], failed: [] };

    for (const card of cards) {
      const assignment = card.assignments?.[0];
      const fromStatus = card.physicalStatus;
      try {
        if (action === "RECEIVE") {
          if (fromStatus === "AVAILABLE") { results.skipped.push({ id: card.id, reason: "Already received." }); continue; }
          if (fromStatus !== "ASSIGNED") { results.skipped.push({ id: card.id, reason: `Cannot receive card with status ${fromStatus}.` }); continue; }
          if (assignment) {
            await tx.marketingCardReceipt.create({ data: { assignmentId: assignment.id, confirmedBy: distributorId, notes: notes || null } });
            await tx.marketingCard.update({ where: { id: card.id }, data: { physicalStatus: "AVAILABLE", receivedAt: new Date() } });
            await tx.marketingCardAssignment.update({ where: { id: assignment.id }, data: { status: "RECEIVED", confirmedAt: new Date(), notes: notes || assignment.notes } });
          }
          await addEvent(tx, { cardId: card.id, eventType: "CARD_RECEIPT_CONFIRMED", actorId: distributorId, actorRole: "DISTRIBUTOR", fromStatus, toStatus: "AVAILABLE", referenceId: assignment?.id });
          results.succeeded.push({ id: card.id, toStatus: "AVAILABLE" });

        } else if (action === "DAMAGED") {
          if (!["ASSIGNED", "AVAILABLE"].includes(fromStatus)) { results.skipped.push({ id: card.id, reason: `Cannot mark ${fromStatus} card as damaged.` }); continue; }
          await tx.marketingCard.update({ where: { id: card.id }, data: { physicalStatus: "CANCELLED" } });
          if (assignment && assignment.status !== "CANCELLED") {
            await tx.marketingCardAssignment.update({ where: { id: assignment.id }, data: { status: "CANCELLED", notes: notes || "Marked as DAMAGED by distributor." } });
          }
          await addEvent(tx, { cardId: card.id, eventType: "CARD_CANCELLED", actorId: distributorId, actorRole: "DISTRIBUTOR", fromStatus, toStatus: "CANCELLED", metadata: { reason: "DAMAGED", notes: notes || null } });
          results.succeeded.push({ id: card.id, toStatus: "CANCELLED", reason: "DAMAGED" });

        } else if (action === "NOT_FOUND") {
          if (fromStatus !== "ASSIGNED") { results.skipped.push({ id: card.id, reason: `Only ASSIGNED cards can be marked as not found. Current status: ${fromStatus}.` }); continue; }
          await tx.marketingCard.update({ where: { id: card.id }, data: { physicalStatus: "CANCELLED" } });
          if (assignment && assignment.status !== "CANCELLED") {
            await tx.marketingCardAssignment.update({ where: { id: assignment.id }, data: { status: "CANCELLED", notes: notes || "Marked as NOT FOUND by distributor." } });
          }
          await addEvent(tx, { cardId: card.id, eventType: "CARD_CANCELLED", actorId: distributorId, actorRole: "DISTRIBUTOR", fromStatus, toStatus: "CANCELLED", metadata: { reason: "NOT_FOUND", notes: notes || null } });
          results.succeeded.push({ id: card.id, toStatus: "CANCELLED", reason: "NOT_FOUND" });
        }
      } catch (err) {
        results.failed.push({ id: card.id, reason: err.message });
      }
    }
    return results;
  });
};
