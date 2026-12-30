import { prisma } from "../config/db.js";
import {
  assertMarketingCardNotRejected,
  expireCampaignCards,
  getActivePartnerCardRejection,
  isMarketingCardRejected,
  normalizeMarketingBenefitValue,
} from "./marketingCardService.js";
import { postMarketingCpaRedemptionAccounting } from "./accountingPostingEngine.js";
import { getPagination, paginatedResponse } from "../utils/pagination.js";
import { isMarketingBenefitClaimable } from "../utils/marketingRewardExpiry.js";
import { decryptPii } from "../utils/piiEncryption.js";

const HISTORICALLY_REDEEMED_WHERE = {
  OR: [
    { status: "REDEEMED" },
    { status: "SUSPENDED", suspendedFromStatus: "REDEEMED" },
  ],
};

/**
 * Partner-scoped read-only service functions.
 * All queries enforce WHERE partnerId = req.partnerId to ensure data isolation.
 */

export const getPartnerById = (partnerId) =>
  prisma.marketingPartner.findUnique({
    where: { id: partnerId },
    select: { id: true, code: true, name: true, description: true, status: true, createdAt: true },
  });

const asCount = (value) => Number(value || 0);

export const getAdminMarketingPartnerDetail = async (partnerId) => {
  const partner = await prisma.marketingPartner.findUnique({
    where: { id: partnerId },
    select: {
      id: true,
      code: true,
      name: true,
      description: true,
      status: true,
      email: true,
      contactPhone: true,
      website: true,
      address: true,
      createdAt: true,
    },
  });
  if (!partner) {
    const error = new Error("Marketing partner not found.");
    error.code = "PARTNER_NOT_FOUND";
    throw error;
  }

  const [campaigns, campaignCardCounts, campaignScanCounts, campaignRewardCounts, distributorStats, scanLocations, distributionLocations] = await Promise.all([
    prisma.marketingCampaign.findMany({
      where: { marketingPartnerId: partnerId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        name: true,
        status: true,
        startsAt: true,
        endsAt: true,
        cardExpiresAt: true,
        targetScopeType: true,
        targetProvince: true,
        targetDistrict: true,
      },
    }),
    prisma.$queryRaw`
      SELECT \`campaignId\`, COUNT(*) AS \`totalCards\`,
        SUM(CASE WHEN \`physicalStatus\` = 'ATTACHED' THEN 1 ELSE 0 END) AS \`attachedCards\`
      FROM \`MarketingCard\`
      WHERE \`partnerId\` = ${partnerId}
      GROUP BY \`campaignId\`
    `,
    prisma.$queryRaw`
      SELECT c.\`campaignId\`, COUNT(*) AS \`scannedCards\`
      FROM \`MarketingCardCustomer\` scan
      INNER JOIN \`MarketingCard\` c ON c.\`id\` = scan.\`cardId\`
      WHERE c.\`partnerId\` = ${partnerId}
      GROUP BY c.\`campaignId\`
    `,
    prisma.$queryRaw`
      SELECT c.\`campaignId\`, COUNT(*) AS \`rewardsClaimed\`
      FROM \`MarketingBenefitRedemption\` redemption
      INNER JOIN \`MarketingCard\` c ON c.\`id\` = redemption.\`cardId\`
      WHERE c.\`partnerId\` = ${partnerId} AND redemption.\`status\` IN ('CLAIMED', 'REDEEMED')
      GROUP BY c.\`campaignId\`
    `,
    prisma.$queryRaw`
      SELECT d.\`id\`, d.\`name\`, d.\`province\`, d.\`district\`,
        COUNT(DISTINCT c.\`id\`) AS \`totalCards\`,
        COUNT(DISTINCT CASE WHEN c.\`physicalStatus\` = 'ATTACHED' THEN c.\`id\` END) AS \`attachedCards\`,
        COUNT(DISTINCT redemption.\`id\`) AS \`rewardsClaimed\`
      FROM \`MarketingCard\` c
      INNER JOIN \`Distributor\` d ON d.\`id\` = c.\`assignedDistributorId\`
      LEFT JOIN \`MarketingBenefitRedemption\` redemption
        ON redemption.\`cardId\` = c.\`id\` AND redemption.\`status\` IN ('CLAIMED', 'REDEEMED')
      WHERE c.\`partnerId\` = ${partnerId}
      GROUP BY d.\`id\`, d.\`name\`, d.\`province\`, d.\`district\`
      ORDER BY \`totalCards\` DESC, d.\`name\` ASC
    `,
    prisma.$queryRaw`
      SELECT COALESCE(scan.\`scannedProvince\`, 'Unknown') AS \`province\`,
        COALESCE(scan.\`scannedDistrict\`, 'Unknown') AS \`district\`,
        COUNT(*) AS \`scannedCards\`
      FROM \`MarketingCardCustomer\` scan
      INNER JOIN \`MarketingCard\` c ON c.\`id\` = scan.\`cardId\`
      WHERE c.\`partnerId\` = ${partnerId}
      GROUP BY COALESCE(scan.\`scannedProvince\`, 'Unknown'), COALESCE(scan.\`scannedDistrict\`, 'Unknown')
      ORDER BY \`scannedCards\` DESC, \`province\` ASC, \`district\` ASC
    `,
    prisma.$queryRaw`
      SELECT COALESCE(d.\`province\`, 'Unknown') AS \`province\`,
        COALESCE(d.\`district\`, 'Unknown') AS \`district\`,
        COUNT(*) AS \`distributedCards\`
      FROM \`MarketingCard\` c
      INNER JOIN \`Distributor\` d ON d.\`id\` = c.\`assignedDistributorId\`
      WHERE c.\`partnerId\` = ${partnerId}
      GROUP BY COALESCE(d.\`province\`, 'Unknown'), COALESCE(d.\`district\`, 'Unknown')
      ORDER BY \`distributedCards\` DESC, \`province\` ASC, \`district\` ASC
    `,
  ]);

  const cardCounts = new Map(campaignCardCounts.map((row) => [row.campaignId, row]));
  const scanCounts = new Map(campaignScanCounts.map((row) => [row.campaignId, row]));
  const rewardCounts = new Map(campaignRewardCounts.map((row) => [row.campaignId, row]));

  return {
    partner,
    campaigns: campaigns.map((campaign) => ({
      ...campaign,
      totalCards: asCount(cardCounts.get(campaign.id)?.totalCards),
      attachedCards: asCount(cardCounts.get(campaign.id)?.attachedCards),
      scannedCards: asCount(scanCounts.get(campaign.id)?.scannedCards),
      rewardsClaimed: asCount(rewardCounts.get(campaign.id)?.rewardsClaimed),
    })),
    distributors: distributorStats
      .map((row) => ({
        id: row.id,
        name: decryptPii(row.name, { context: "Distributor.name" }),
        province: row.province,
        district: row.district,
        totalCards: asCount(row.totalCards),
        attachedCards: asCount(row.attachedCards),
        rewardsClaimed: asCount(row.rewardsClaimed),
      }))
      .sort((left, right) =>
        right.totalCards - left.totalCards
        || left.name.localeCompare(right.name)
        || left.id.localeCompare(right.id)),
    scanLocations: scanLocations.map((row) => ({
      province: row.province,
      district: row.district,
      scannedCards: asCount(row.scannedCards),
    })),
    distributionLocations: distributionLocations.map((row) => ({
      province: row.province,
      district: row.district,
      distributedCards: asCount(row.distributedCards),
    })),
  };
};

export const getPartnerCampaigns = async ({ partnerId, status, page, limit, search } = {}) => {
  await expireCampaignCards();
  const where = {
    marketingPartnerId: partnerId,
    ...(status && status !== "all" ? { status } : {}),
    ...(search
      ? {
        OR: [
          { name: { contains: search } },
          { description: { contains: search } },
          { targetProvince: { contains: search } },
          { targetDistrict: { contains: search } },
        ],
      }
      : {}),
  };
  const query = {
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: {
      _count: {
        select: { cards: true, batches: true, benefits: true },
      },
      benefits: { select: { id: true, name: true, benefitType: true, value: true, percentage: true, status: true, rewardValidityDays: true } },
    },
  };

  if (page === undefined && limit === undefined) {
    return prisma.marketingCampaign.findMany(query);
  }

  const pagination = getPagination({ page, limit });
  const [campaigns, total] = await prisma.$transaction([
    prisma.marketingCampaign.findMany({
      ...query,
      skip: pagination.skip,
      take: pagination.limit,
    }),
    prisma.marketingCampaign.count({ where }),
  ]);
  return paginatedResponse("campaigns", campaigns, pagination, total);
};

export const getPartnerCampaignDetail = async ({ partnerId, campaignId }) => {
  await expireCampaignCards();
  const campaign = await prisma.marketingCampaign.findFirst({
    where: { id: campaignId, marketingPartnerId: partnerId },
    include: {
      benefits: true,
      batches: { select: { id: true, batchCode: true, quantity: true, status: true, createdAt: true } },
      _count: { select: { cards: true } },
    },
  });
  if (!campaign) {
    const error = new Error("Campaign not found or access denied.");
    error.code = "PARTNER_FORBIDDEN";
    throw error;
  }

  // Aggregate card stats for this campaign
  const [physicalCounts, activatedCount, redeemedCount] = await Promise.all([
    prisma.marketingCard.groupBy({
      by: ["physicalStatus"],
      where: { campaignId, partnerId },
      _count: { _all: true },
    }),
    prisma.marketingCardCustomer.count({
      where: { card: { campaignId, partnerId }, status: "ACTIVE" },
    }),
    prisma.marketingBenefitRedemption.count({
      where: { card: { campaignId, partnerId }, ...HISTORICALLY_REDEEMED_WHERE },
    }),
  ]);

  const physical = Object.fromEntries(physicalCounts.map((item) => [item.physicalStatus, item._count._all]));

  return { ...campaign, stats: { physical, activated: activatedCount, redeemed: redeemedCount } };
};

export const getPartnerCards = async ({ partnerId, campaignId, status, page = 1, limit = 50 } = {}) => {
  await expireCampaignCards();
  const skip = (Number(page) - 1) * Number(limit);
  const now = new Date();
  const where = {
    partnerId,
    ...(campaignId ? { campaignId } : {}),
    ...(status === "EXPIRED"
      ? {
          campaign: {
            OR: [
              { status: "EXPIRED" },
              { endsAt: { lt: now } },
              { cardExpiresAt: { lt: now } },
            ],
          },
        }
      : status && status !== "all"
        ? { physicalStatus: status }
        : {}),
  };
  const [cards, total] = await Promise.all([
    prisma.marketingCard.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: Number(limit),
      include: {
        campaign: { select: { id: true, name: true, status: true, endsAt: true, cardExpiresAt: true, targetScopeType: true, targetProvince: true, targetDistrict: true } },
        customerLinks: { select: { id: true, status: true, linkedAt: true, activatedAt: true } },
        benefitRedemptions: { select: { id: true, status: true, redeemedAt: true, suspendedFromStatus: true, suspendedAt: true } },
        assignedManufacturer: { select: { id: true, name: true, city: true } },
      },
    }),
    prisma.marketingCard.count({ where }),
  ]);
  return [
    cards.map((card) => ({
      ...card,
      dashboardCategory: isPartnerCardExpired(card.campaign, now) ? "EXPIRED" : card.physicalStatus,
    })),
    total,
  ];
};

const isPartnerCardExpired = (campaign, now) =>
  campaign?.status === "EXPIRED" ||
  Boolean(campaign?.endsAt && new Date(campaign.endsAt) < now) ||
  Boolean(campaign?.cardExpiresAt && new Date(campaign.cardExpiresAt) < now);

export const getPartnerCardDetail = async ({ partnerId, cardId }) => {
  await expireCampaignCards();
  const card = await prisma.marketingCard.findFirst({
    where: { id: cardId, partnerId },
    include: {
      campaign: { include: { benefits: true } },
      benefit: true,
      assignedManufacturer: { select: { id: true, name: true, city: true } },
      customerLinks: { select: { id: true, status: true, linkedAt: true, activatedAt: true } },
      benefitRedemptions: { select: { id: true, benefitId: true, status: true, redeemedAt: true, suspendedFromStatus: true, suspendedAt: true } },
      events: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
    },
  });
  if (!card) {
    const error = new Error("Card not found or access denied.");
    error.code = "PARTNER_FORBIDDEN";
    throw error;
  }
  // Never expose qrTokenHash
  const { qrTokenHash: _removed, ...safeCard } = card;
  return safeCard;
};

export const getPartnerMetrics = async (partnerId) => {
  await expireCampaignCards();
  const [physicalStatuses, activatedCount, redeemedCount, campaignCount] = await Promise.all([
    prisma.marketingCard.groupBy({
      by: ["physicalStatus"],
      where: { partnerId },
      _count: { _all: true },
    }),
    prisma.marketingCardCustomer.count({
      where: { card: { partnerId }, status: "ACTIVE" },
    }),
    prisma.marketingBenefitRedemption.count({
      where: { card: { partnerId }, ...HISTORICALLY_REDEEMED_WHERE },
    }),
    prisma.marketingCampaign.count({ where: { marketingPartnerId: partnerId } }),
  ]);

  const physical = Object.fromEntries(physicalStatuses.map((item) => [item.physicalStatus, item._count._all]));
  const totalCards = Object.values(physical).reduce((sum, n) => sum + n, 0);

  return {
    totalCampaigns: campaignCount,
    totalCards,
    physical,
    activated: activatedCount,
    redeemed: redeemedCount,
  };
};

export const getPartnerRedemptions = async ({ partnerId, campaignId, status, page = 1, limit = 50 } = {}) => {
  await expireCampaignCards();
  const skip = (Number(page) - 1) * Number(limit);
  const where = {
    card: { partnerId },
    ...(campaignId ? { card: { partnerId, campaignId } } : {}),
    ...(status && status !== "all" ? { status } : {}),
  };
  return Promise.all([
    prisma.marketingBenefitRedemption.findMany({
      where,
      orderBy: { redeemedAt: "desc" },
      skip,
      take: Number(limit),
      include: {
        benefit: { select: { id: true, name: true, benefitType: true, value: true } },
        card: { select: { id: true, cardCode: true, campaignId: true, campaign: { select: { name: true, targetScopeType: true, targetProvince: true, targetDistrict: true } } } },
      },
    }),
    prisma.marketingBenefitRedemption.count({ where }),
  ]);
};

/**
 * Validates a card presentation at the partner's physical shopping store.
 * Returns full customer details (name, phone, email), delivered order info,
 * product list, card activation date & expiry, and offer reward details.
 */
export const validatePartnerQr = async ({ partnerId, cardCode }) => {
  await expireCampaignCards();
  const normalizedCode = String(cardCode || "").trim().toUpperCase();
  if (!normalizedCode) {
    const error = new Error("A valid card code is required.");
    error.code = "INVALID_INPUT";
    throw error;
  }

  const card = await prisma.marketingCard.findFirst({
    where: { cardCode: normalizedCode, partnerId },
    include: {
      campaign: { select: { id: true, name: true, targetScopeType: true, targetProvince: true, targetDistrict: true, endsAt: true, cardExpiresAt: true } },
      benefit: true,
      customerLinks: {
        where: { status: { not: "CANCELLED" } },
        include: { customer: { select: { id: true, name: true, firstName: true, lastName: true, email: true, phone: true } } },
        take: 1,
      },
      orderLink: {
        include: {
          order: true,
        },
      },
      benefitRedemptions: true,
      events: {
        where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, eventType: true, createdAt: true, referenceId: true },
      },
    },
  });

  if (!card) {
    return { valid: false, genuine: false, message: "Card not found or does not belong to your brand partner organization." };
  }

  const customerLink = card.customerLinks[0] || null;
  const isActivated = Boolean(customerLink && customerLink.status === "ACTIVE" && customerLink.activatedAt);
  const redemptions = card.benefitRedemptions || [];
  const isSuspended = redemptions.some((r) => r.status === "SUSPENDED");
  const isExchangeLocked = Boolean(card.exchangeLockRequestId);
  const isRedeemed = redemptions.some((r) => (
    r.status === "REDEEMED" || (r.status === "SUSPENDED" && r.suspendedFromStatus === "REDEEMED")
  ));
  const isRejected = isMarketingCardRejected(card);
  const hasBenefit = Boolean(card.hasBenefit && card.benefit);

  // Extract customer info from customer profile or order shipping address
  const orderObj = card.orderLink?.order || null;
  let address = {};
  if (orderObj?.address) {
    if (typeof orderObj.address === "object") {
      address = orderObj.address;
    } else if (typeof orderObj.address === "string") {
      try { address = JSON.parse(orderObj.address); } catch { address = {}; }
    }
  }

  const user = customerLink?.customer || null;
  const customerName = user?.name || `${address?.firstName || ""} ${address?.lastName || ""}`.trim() || "Verified Customer";
  const customerPhone = user?.phone || address?.phone || "N/A";
  const customerEmail = user?.email || address?.email || "N/A";

  // Extract ordered products
  let orderedProducts = [];
  if (orderObj?.items) {
    let rawItems = [];
    if (Array.isArray(orderObj.items)) {
      rawItems = orderObj.items;
    } else if (typeof orderObj.items === "string") {
      try { rawItems = JSON.parse(orderObj.items); } catch { rawItems = []; }
    }
    orderedProducts = rawItems.map((item) => ({
      name: item.name || item.title || "Store Item",
      quantity: item.quantity || 1,
      size: item.size || "-",
      price: item.price || 0,
      image: item.image || item.images?.[0] || null,
    }));
  }

  const rewardRedemption = redemptions.find((redemption) => (
    redemption.status === "CLAIMED" || redemption.status === "REDEEMED" ||
    (redemption.status === "SUSPENDED" && ["CLAIMED", "REDEEMED"].includes(redemption.suspendedFromStatus))
  )) || null;

  const benefits = hasBenefit && card.benefit
    ? [
        {
          id: card.benefit.id,
          name: card.benefit.name,
          description: card.benefit.description,
          benefitType: card.benefit.benefitType,
          value: card.benefit.value,
          terms: card.benefit.terms,
          rewardValidityDays: card.benefit.rewardValidityDays,
          claimedAt: rewardRedemption?.claimedAt || null,
          rewardExpiresAt: rewardRedemption?.rewardExpiresAt || null,
          status: isSuspended ? "SUSPENDED" : isExchangeLocked ? "LOCKED_FOR_EXCHANGE" : isRedeemed ? "REDEEMED" : isRejected ? "REJECTED" : card.benefit.status,
          redeemedAt: redemptions.find((r) => (
            r.status === "REDEEMED" || (r.status === "SUSPENDED" && r.suspendedFromStatus === "REDEEMED")
          ))?.redeemedAt || null,
        },
      ]
    : [];

  const isCancelled = card.physicalStatus === "CANCELLED";

  return {
    valid: !isCancelled,
    genuine: true,
    cardId: card.id,
    cardCode: card.cardCode,
    physicalStatus: card.physicalStatus,
    isCancelled,
    isActivated,
    activatedAt: customerLink?.activatedAt || null,
    linkedAt: customerLink?.linkedAt || null,
    campaignEndsAt: card.campaign?.endsAt || null,
    cardExpiresAt: card.campaign?.cardExpiresAt || null,
    hasBenefit,
    isRedeemed,
    isSuspended,
    isExchangeLocked,
    isRejected,
    message: isCancelled
      ? "⚠️ This card has been CANCELLED (Damaged, Lost, or Invalidated). Redemption is blocked."
      : isSuspended
      ? "⚠️ This card reward is suspended while a customer return is being reviewed."
      : isExchangeLocked
      ? "ℹ️ This card is temporarily locked while an exchange is in progress."
      : isRejected
      ? "⚠️ This card has been marked as REJECTED / Suspicious."
      : isRedeemed
      ? "⚠️ This card offer has already been redeemed."
      : !isActivated
      ? "ℹ️ This card has not been activated by the customer yet."
      : hasBenefit
      ? "✅ Valid and active card ready for redemption."
      : "🍀 Better luck next time! No reward is attached to this card.",
    customer: {
      id: user?.id || null,
      name: customerName,
      phone: customerPhone,
      email: customerEmail,
    },
    order: orderObj
      ? {
          id: orderObj.id,
          date: orderObj.date ? Number(orderObj.date) : null,
          status: orderObj.status,
          amount: orderObj.amount,
          products: orderedProducts,
        }
      : null,
    campaign: {
      id: card.campaign.id,
      name: card.campaign.name,
      targetScopeType: card.campaign.targetScopeType,
      targetProvince: card.campaign.targetProvince,
      targetDistrict: card.campaign.targetDistrict,
      endsAt: card.campaign.endsAt,
      cardExpiresAt: card.campaign.cardExpiresAt,
    },
    benefits,
  };
};

export const redeemPartnerBenefit = async (
  { partnerId, cardCode, benefitId },
  { client = prisma, postAccounting = postMarketingCpaRedemptionAccounting, expireCards = expireCampaignCards } = {},
) => {
  const redeem = async (tx) => {
    await expireCards({ db: tx });
    const card = await tx.marketingCard.findFirst({
      where: { cardCode: String(cardCode).trim().toUpperCase(), partnerId },
      include: {
        campaign: true,
        benefit: true,
        partner: true,
        customerLinks: { where: { status: { not: "CANCELLED" } } },
        events: {
          where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, eventType: true, createdAt: true, referenceId: true },
        },
      },
    });
    if (!card) {
      const error = new Error("Card not found or does not belong to this partner.");
      error.code = "PARTNER_FORBIDDEN";
      throw error;
    }
    if (card.physicalStatus === "CANCELLED") {
      throw new Error("This card has been cancelled and cannot be redeemed.");
    }
    assertMarketingCardNotRejected(card);
    if (card.exchangeLockRequestId) {
      throw new Error("This card is temporarily locked while an exchange is in progress.");
    }
    if (!card.hasBenefit || !card.benefit || card.benefitId !== benefitId) {
      throw new Error("This card does not carry any claimable benefit. Better luck next time!");
    }
    const benefit = card.benefit;
    normalizeMarketingBenefitValue(benefit.benefitType, benefit.value);
    if (!isMarketingBenefitClaimable(benefit)) {
      throw new Error("Benefit is not currently valid.");
    }
    const existing = await tx.marketingBenefitRedemption.findFirst({
      where: { cardId: card.id, benefitId },
    });
    if (existing?.status === "SUSPENDED") {
      throw new Error("This card reward is suspended while a customer return is being reviewed.");
    }
    if (existing?.status === "REDEEMED") {
      throw new Error("Benefit has already been redeemed for this card.");
    }
    if (existing) {
      throw new Error("This card reward is unavailable and cannot be redeemed.");
    }
    const customerLink = card.customerLinks[0];
    if (!customerLink || customerLink.status !== "ACTIVE" || !customerLink.activatedAt) {
      throw new Error("Card must be activated by the customer before benefit redemption.");
    }
    // Check card expiry — campaign can be deactivated but card is still redeemable until cardExpiresAt
    if (card.campaign?.cardExpiresAt && new Date() > new Date(card.campaign.cardExpiresAt)) {
      throw new Error(`This card has expired as of ${new Date(card.campaign.cardExpiresAt).toLocaleDateString()}. The offer can no longer be redeemed.`);
    }
    const customerId = customerLink.customerId;
    const cpaRateSnapshot = String(card.campaign?.cpaRate ?? 0);

    const redemption = await tx.marketingBenefitRedemption.create({
      data: { cardId: card.id, benefitId, customerId, status: "REDEEMED" },
    });

    await tx.marketingCardEvent.create({
      data: {
        cardId: card.id,
        eventType: "BENEFIT_REDEEMED",
        actorRole: "MARKETING_PARTNER",
        actorId: partnerId,
        referenceId: redemption.id,
        metadata: {
          benefitName: benefit.name,
          value: benefit.value,
          redemptionId: redemption.id,
          cpaRateSnapshot,
        },
      },
    });

    // Accrue Marketing CPA Double-Entry Accounting
    if (Number(cpaRateSnapshot) > 0) {
      await postAccounting(
        {
          redemption: { ...redemption, cpaRateSnapshot },
          campaign: card.campaign,
          partner: card.partner,
          client: tx,
        },
      );
    }

    return {
      success: true,
      redemptionId: redemption.id,
      redeemedAt: redemption.redeemedAt,
      benefit: { id: benefit.id, name: benefit.name, benefitType: benefit.benefitType, value: benefit.value },
    };
  };
  return typeof client.$transaction === "function" ? client.$transaction(redeem) : redeem(client);
};

export const rejectPartnerCard = async (
  { partnerId, cardCode, reason },
  { client = prisma, expireCards = expireCampaignCards } = {},
) => {
  const reject = async (tx) => {
    await expireCards({ db: tx });
    const card = await tx.marketingCard.findFirst({
      where: { cardCode: String(cardCode).trim().toUpperCase(), partnerId },
      include: {
        events: {
          where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, eventType: true, createdAt: true, referenceId: true },
        },
      },
    });
    if (!card) {
      const error = new Error("Card not found or does not belong to this partner.");
      error.code = "PARTNER_FORBIDDEN";
      throw error;
    }

    if (!getActivePartnerCardRejection(card).length) {
      await tx.marketingCardEvent.create({
        data: {
          cardId: card.id,
          eventType: "CARD_REJECTED_BY_PARTNER",
          actorRole: "MARKETING_PARTNER",
          actorId: partnerId,
          metadata: { reason: reason || "Suspicious or invalid card presented" },
        },
      });
    }

    return {
      success: true,
      cardCode: card.cardCode,
      status: "REJECTED",
      reason: reason || "Suspicious card flagged",
    };
  };
  return typeof client.$transaction === "function"
    ? client.$transaction(reject, { isolationLevel: "Serializable" })
    : reject(client);
};

export const resolvePartnerCardRejection = async (
  { cardId, actorId, reason },
  { client = prisma } = {},
) => {
  const resolutionReason = String(reason || "").trim();
  if (!cardId || !resolutionReason || resolutionReason.length > 500) {
    throw Object.assign(new Error("A card ID and an Admin resolution note of 1–500 characters are required."), {
      code: "INVALID_INPUT",
      statusCode: 400,
    });
  }

  return client.$transaction(async (tx) => {
    const card = await tx.marketingCard.findUnique({
      where: { id: String(cardId) },
      include: {
        events: {
          where: { eventType: { in: ["CARD_REJECTED_BY_PARTNER", "CARD_REJECTION_REVERSED"] } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, eventType: true, createdAt: true, referenceId: true },
        },
        benefitRedemptions: {
          where: { status: "REJECTED" },
          select: { status: true },
        },
      },
    });
    if (!card) {
      throw Object.assign(new Error("Marketing card not found."), {
        code: "MARKETING_CARD_NOT_FOUND",
        statusCode: 404,
      });
    }
    const activeRejection = getActivePartnerCardRejection(card)[0] || null;
    if (!isMarketingCardRejected(card)) {
      throw Object.assign(new Error("This card has no active partner rejection to resolve."), {
        code: "MARKETING_CARD_REJECTION_NOT_ACTIVE",
        statusCode: 409,
      });
    }

    await tx.marketingBenefitRedemption.deleteMany({
      where: { cardId: card.id, status: "REJECTED" },
    });
    const event = await tx.marketingCardEvent.create({
      data: {
        cardId: card.id,
        eventType: "CARD_REJECTION_REVERSED",
        actorRole: "ADMIN",
        actorId,
        fromStatus: "REJECTED",
        toStatus: "ACTIVE",
        referenceId: activeRejection?.id || null,
        metadata: { reason: resolutionReason },
      },
    });
    return {
      cardId: card.id,
      cardCode: card.cardCode,
      status: "ACTIVE",
      resolvedAt: event.createdAt,
      reason: resolutionReason,
    };
  }, { isolationLevel: "Serializable" });
};

export const updatePartnerProfile = async ({ partnerId, name, contactPhone, website, address }) =>
  prisma.marketingPartner.update({
    where: { id: partnerId },
    data: {
      ...(name ? { name: String(name).trim() } : {}),
      ...(contactPhone !== undefined ? { contactPhone: contactPhone || null } : {}),
      ...(website !== undefined ? { website: website || null } : {}),
      ...(address !== undefined ? { address: address || null } : {}),
    },
    select: { id: true, code: true, name: true, email: true, status: true, contactPhone: true, website: true, address: true },
  });
