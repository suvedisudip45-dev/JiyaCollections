import { prisma } from "../config/db.js";

const invalidFilter = (message) => {
  const error = new Error(message);
  error.code = "INVALID_INPUT";
  return error;
};

const KATHMANDU_OFFSET_MS = (5 * 60 + 45) * 60 * 1000;

const nextDate = (dateText) => {
  const date = new Date(`${dateText}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
};

const kathmanduDate = (date) => new Date(
  new Date(date).getTime() + KATHMANDU_OFFSET_MS,
).toISOString().slice(0, 10);

const parseDate = (value, label) => {
  if (!value) return null;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw invalidFilter(`${label} must be a date in YYYY-MM-DD format.`);
  }
  const calendarDate = new Date(`${text}T00:00:00.000Z`);
  const date = new Date(`${text}T00:00:00+05:45`);
  if (Number.isNaN(date.getTime()) || calendarDate.toISOString().slice(0, 10) !== text) {
    throw invalidFilter(`${label} is not a valid date.`);
  }
  return date;
};

export const parseMarketingCardAnalyticsFilters = ({ from, to, campaignId, province, district } = {}) => {
  const start = parseDate(from, "Start date");
  const end = parseDate(to, "End date");
  if (start && end && start > end) {
    throw invalidFilter("Start date must be on or before end date.");
  }
  const endExclusive = end
    ? new Date(`${nextDate(String(to).trim())}T00:00:00+05:45`)
    : null;

  const normalizeLocation = (value, label) => {
    if (value === undefined || value === null || String(value).trim() === "") return undefined;
    const normalized = String(value).trim();
    if (normalized.length > 120) throw invalidFilter(`${label} must be 120 characters or fewer.`);
    return normalized;
  };

  return {
    campaignId: campaignId ? String(campaignId).trim() : undefined,
    province: normalizeLocation(province, "Province"),
    district: normalizeLocation(district, "District"),
    scannedAt: {
      ...(start ? { gte: start } : {}),
      ...(endExclusive ? { lt: endExclusive } : {}),
    },
    redeemedAt: {
      ...(start ? { gte: start } : {}),
      ...(endExclusive ? { lt: endExclusive } : {}),
    },
    orderDate: {
      ...(start ? { gte: BigInt(start.getTime()) } : {}),
      ...(endExclusive ? { lt: BigInt(endExclusive.getTime()) } : {}),
    },
    range: {
      from: start ? String(from).trim() : null,
      to: end ? String(to).trim() : null,
    },
  };
};

const increment = (map, key, update) => {
  const entry = map.get(key) || {};
  update(entry);
  map.set(key, entry);
};

export const summarizeMarketingCardAnalytics = ({
  scans,
  redemptions,
  giftFulfillments = [],
  actualDiscounts = new Map(),
  includeActualDiscounts = false,
  includeGiftFulfillment = false,
  includeScanRecords = false,
  actualDiscountsByCard = new Map(),
}) => {
  const campaigns = new Map();
  const provinces = new Map();
  const districts = new Map();
  const benefits = new Map();
  const scanDates = new Map();
  const scannedUsers = new Set();

  for (const scan of scans) {
    const campaign = scan.card?.campaign;
    if (campaign) increment(campaigns, campaign.id, (entry) => {
      entry.campaignId = campaign.id;
      entry.campaignName = campaign.name;
      entry.scannedCards = (entry.scannedCards || 0) + 1;
      entry.scannerIds = entry.scannerIds || new Set();
      entry.scannerIds.add(scan.customerId);
    });
    scannedUsers.add(scan.customerId);

    const province = scan.scannedProvince || "Unknown";
    const district = scan.scannedDistrict || "Unknown";
    increment(provinces, province, (entry) => {
      entry.province = province;
      entry.scannedCards = (entry.scannedCards || 0) + 1;
      entry.scannerIds = entry.scannerIds || new Set();
      entry.scannerIds.add(scan.customerId);
    });
    increment(districts, `${province}\u0000${district}`, (entry) => {
      entry.province = province;
      entry.district = district;
      entry.scannedCards = (entry.scannedCards || 0) + 1;
      entry.scannerIds = entry.scannerIds || new Set();
      entry.scannerIds.add(scan.customerId);
    });
    if (scan.scannedAt) {
      const date = kathmanduDate(scan.scannedAt);
      scanDates.set(date, (scanDates.get(date) || 0) + 1);
    }
  }

  const rewardCounts = { total: 0, discounts: 0, gifts: 0, vouchers: 0, other: 0 };
  for (const redemption of redemptions) {
    const campaign = redemption.card?.campaign;
    const benefit = redemption.benefit;
    const type = String(benefit?.benefitType || "OTHER").toUpperCase();
    const category = type === "DISCOUNT" ? "discounts"
      : type === "GIFT" ? "gifts"
        : type === "VOUCHER" ? "vouchers" : "other";
    rewardCounts.total += 1;
    rewardCounts[category] += 1;
    if (campaign) increment(campaigns, campaign.id, (entry) => {
      entry.campaignId = campaign.id;
      entry.campaignName = campaign.name;
      entry.redeemedRewards = (entry.redeemedRewards || 0) + 1;
      entry[category] = (entry[category] || 0) + 1;
    });
    const benefitKey = benefit?.id || `${type}:${benefit?.name || "Reward"}`;
    increment(benefits, benefitKey, (entry) => {
      entry.benefitId = benefit?.id || null;
      entry.benefitName = benefit?.name || "Reward";
      entry.benefitType = type;
      entry.redeemed = (entry.redeemed || 0) + 1;
      entry.campaignName = campaign?.name || "Campaign";
    });
  }

  for (const fulfillment of giftFulfillments) {
    const redemption = fulfillment.marketingBenefitRedemption;
    const campaign = redemption?.card?.campaign;
    const benefit = redemption?.benefit;
    if (campaign) increment(campaigns, campaign.id, (entry) => {
      entry.campaignId = campaign.id;
      entry.campaignName = campaign.name;
      entry.giftsFulfilled = (entry.giftsFulfilled || 0) + 1;
    });
    const benefitKey = benefit?.id || `GIFT:${benefit?.name || "Gift"}`;
    increment(benefits, benefitKey, (entry) => {
      entry.benefitId = benefit?.id || null;
      entry.benefitName = benefit?.name || "Gift";
      entry.benefitType = "GIFT";
      entry.giftsFulfilled = (entry.giftsFulfilled || 0) + 1;
      entry.campaignName = campaign?.name || "Campaign";
    });
  }

  const toRows = (map, countKey) => [...map.values()]
    .map((entry) => ({
      ...entry,
      ...(entry.scannerIds ? { uniqueScanners: entry.scannerIds.size } : {}),
      ...(entry.scannerIds ? { scannerIds: undefined } : {}),
      ...(countKey && entry[countKey] === undefined ? { [countKey]: 0 } : {}),
    }))
    .sort((a, b) => (b.scannedCards || b.redeemedRewards || 0) - (a.scannedCards || a.redeemedRewards || 0));

  const campaignRows = toRows(campaigns, "redeemedRewards").map((row) => ({
    ...row,
    uniqueScanners: row.uniqueScanners || 0,
    redeemedRewards: row.redeemedRewards || 0,
    discounts: row.discounts || 0,
    gifts: row.gifts || 0,
    ...(includeGiftFulfillment ? { giftsFulfilled: row.giftsFulfilled || 0 } : {}),
    vouchers: row.vouchers || 0,
    other: row.other || 0,
    ...(actualDiscounts.has(row.campaignId) ? { actualDiscountAmount: actualDiscounts.get(row.campaignId) } : {}),
  }));
  const geoRows = (map) => toRows(map).map(({ scannerIds: _scannerIds, ...row }) => row);
  const redeemedCardBenefits = new Set(redemptions.map((redemption) => (
    `${redemption.card?.id || ""}\u0000${redemption.benefit?.id || ""}`
  )));
  const scanRecords = includeScanRecords
    ? [...scans]
      .sort((a, b) => new Date(b.scannedAt || 0) - new Date(a.scannedAt || 0))
      .slice(0, 100)
      .map((scan) => ({
        cardCode: scan.card?.cardCode || null,
        campaignName: scan.card?.campaign?.name || "Campaign",
        scannedAt: scan.scannedAt,
        province: scan.scannedProvince || "Unknown",
        district: scan.scannedDistrict || "Unknown",
        benefitName: scan.card?.benefit?.name || null,
        benefitType: scan.card?.benefit?.benefitType || null,
        redeemedInPeriod: Boolean(
          scan.card?.benefit?.id && redeemedCardBenefits.has(
            `${scan.card.id}\u0000${scan.card.benefit.id}`,
          ),
        ),
        actualDiscountAmount: actualDiscountsByCard.get(scan.card?.id) || 0,
      }))
    : undefined;

  return {
    scannedCards: scans.length,
    uniqueScanners: scannedUsers.size,
    rewardsRedeemed: rewardCounts.total,
    discountRewardsRedeemed: rewardCounts.discounts,
    giftsRedeemed: rewardCounts.gifts,
    ...(includeGiftFulfillment ? { giftsFulfilled: giftFulfillments.length } : {}),
    vouchersRedeemed: rewardCounts.vouchers,
    otherRewardsRedeemed: rewardCounts.other,
    campaigns: campaignRows,
    benefits: [...benefits.values()].sort((a, b) => b.redeemed - a.redeemed),
    geography: {
      provinces: geoRows(provinces),
      districts: geoRows(districts),
    },
    scansByDate: [...scanDates.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, scannedCards]) => ({ date, scannedCards })),
    ...(includeActualDiscounts
      ? {
          actualDiscountAmount: Number(
            [...actualDiscounts.values()].reduce((sum, amount) => sum + amount, 0).toFixed(2),
          ),
        }
      : {}),
    ...(includeScanRecords ? { scanRecords, scanRecordTotal: scans.length } : {}),
  };
};

const campaignFilter = ({ partnerId, ownStore, campaignId }) => ({
  ...(partnerId ? { partnerId } : {}),
  ...(campaignId ? { campaignId } : {}),
  ...(ownStore ? { campaign: { isOwnStore: true } } : {}),
});

const getAnalytics = async ({ partnerId, ownStore = false, ...inputFilters }, client) => {
  const filters = parseMarketingCardAnalyticsFilters(inputFilters);
  const cards = campaignFilter({ partnerId, ownStore, campaignId: filters.campaignId });
  const location = {
    ...(filters.province ? { scannedProvince: filters.province } : {}),
    ...(filters.district ? { scannedDistrict: filters.district } : {}),
  };
  const scansWhere = {
    card: cards,
    ...(Object.keys(filters.scannedAt).length ? { scannedAt: filters.scannedAt } : {}),
    ...location,
  };
  const redemptionWhere = {
    OR: [
      { status: "REDEEMED" },
      { status: "SUSPENDED", suspendedFromStatus: "REDEEMED" },
    ],
    card: {
      ...cards,
      ...(Object.keys(location).length ? { customerLinks: { some: location } } : {}),
    },
    ...(Object.keys(filters.redeemedAt).length ? { redeemedAt: filters.redeemedAt } : {}),
  };

  const [scans, redemptions] = await Promise.all([
    client.marketingCardCustomer.findMany({
      where: scansWhere,
      select: {
        customerId: true,
        scannedAt: true,
        scannedProvince: true,
        scannedDistrict: true,
        card: {
          select: {
            id: true,
            cardCode: true,
            campaign: { select: { id: true, name: true } },
            benefit: { select: { id: true, name: true, benefitType: true } },
          },
        },
      },
    }),
    client.marketingBenefitRedemption.findMany({
      where: redemptionWhere,
      select: {
        redeemedAt: true,
        benefit: { select: { id: true, name: true, benefitType: true } },
        card: { select: { id: true, campaign: { select: { id: true, name: true } } } },
      },
    }),
  ]);

  const giftFulfillments = ownStore
    ? await client.giftRewardEntitlement.findMany({
      where: {
        sourceType: "CARD",
        status: "FULFILLED",
        ...(Object.keys(filters.redeemedAt).length ? { fulfilledAt: filters.redeemedAt } : {}),
        marketingBenefitRedemption: {
          benefit: { benefitType: "GIFT" },
          card: {
            ...cards,
            ...(Object.keys(location).length ? { customerLinks: { some: location } } : {}),
          },
        },
      },
      select: {
        marketingBenefitRedemption: {
          select: {
            benefit: { select: { id: true, name: true } },
            card: { select: { campaign: { select: { id: true, name: true } } } },
          },
        },
      },
    })
    : [];

  let actualDiscounts = new Map();
  const actualDiscountsByCard = new Map();
  if (ownStore) {
    const redeemedKeys = new Set(redemptions.map((redemption) => (
      `${redemption.card?.id || ""}\u0000${redemption.benefit?.id || ""}`
    )));
    const orders = await client.order.findMany({
      where: {
        rewardApplied: { path: ["source"], equals: "MARKETING_CARD" },
        status: { not: "Cancelled" },
        cancelledAt: null,
        ...(Object.keys(filters.orderDate).length ? { date: filters.orderDate } : {}),
      },
      select: { rewardApplied: true },
    });
    const campaignForCard = new Map();
    for (const redemption of redemptions) {
      if (redemption.card?.id && redemption.card?.campaign?.id) {
        campaignForCard.set(`${redemption.card.id}\u0000${redemption.benefit?.id || ""}`, redemption.card.campaign.id);
      }
    }
    actualDiscounts = new Map();
    for (const order of orders) {
      const reward = order.rewardApplied;
      if (!reward || reward.source !== "MARKETING_CARD" || !reward.cardId || !reward.benefitId) continue;
      const key = `${reward.cardId}\u0000${reward.benefitId}`;
      if (!redeemedKeys.has(key)) continue;
      const campaignId = campaignForCard.get(key) || reward.campaignId;
      if (!campaignId || (filters.campaignId && campaignId !== filters.campaignId)) continue;
      const amount = Number(reward.discountAmount || 0);
      if (!Number.isFinite(amount) || amount <= 0) continue;
      actualDiscounts.set(campaignId, Number(((actualDiscounts.get(campaignId) || 0) + amount).toFixed(2)));
      actualDiscountsByCard.set(
        reward.cardId,
        Number(((actualDiscountsByCard.get(reward.cardId) || 0) + amount).toFixed(2)),
      );
    }
  }

  return {
    filters: {
      from: filters.range.from,
      to: filters.range.to,
      campaignId: filters.campaignId || null,
      province: filters.province || null,
      district: filters.district || null,
    },
    metrics: summarizeMarketingCardAnalytics({
      scans,
      redemptions,
      giftFulfillments,
      actualDiscounts,
      includeActualDiscounts: ownStore,
      includeGiftFulfillment: ownStore,
      includeScanRecords: ownStore,
      actualDiscountsByCard,
    }),
  };
};

export const getPartnerCardAnalytics = (filters, client = prisma) =>
  getAnalytics({ ...filters, ownStore: false }, client);

export const getOwnStoreMarketingCardAnalytics = (filters, client = prisma) =>
  getAnalytics({ ...filters, ownStore: true }, client);
