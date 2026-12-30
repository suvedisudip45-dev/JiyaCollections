import { prisma } from "../config/db.js";
import { normalizeRewardProductTier } from "../utils/rewardProductTier.js";
import {
  addDecimals,
  compareDecimals,
  serializeAccountingDecimal,
  subtractDecimals,
} from "../services/accountingDecimal.js";
import {
  effectiveOrderPricingSnapshot,
  decimalFromStoredFloat,
  pricingSnapshotAmounts,
} from "../services/checkoutPricingService.js";
import { resolveOrderLineFinancialValues } from "../services/orderLinePricingService.js";
import {
  cacheCustomerStatus,
  getCachedCustomerStatus,
  invalidateCustomerStatusCaches,
} from "../services/storefrontRedisCache.js";

// Default initial loyalty tiers with customizable combination perks
const DEFAULT_LEVELS = [
  {
    levelNumber: 1,
    name: "Bronze Explorer",
    badgeIcon: "🥉",
    color: "#CD7F32",
    minSpend: 0,
    minOrders: 0,
    rewardType: "NONE",
    rewardValue: 0,
    rewardTitle: "Entry Level (No Perks)",
    rewardDescription: "Welcome to Pokhara Threads! Place orders to level up and unlock exclusive discounts.",
    rewardOrderLimit: 1,
    freeShipping: false,
    discountAmount: 0,
    giftAmount: 0,
    giftDescription: "",
    letterIncluded: false,
    customPerk: "",
  },
  {
    levelNumber: 2,
    name: "Silver VIP",
    badgeIcon: "🥈",
    color: "#94A3B8",
    minSpend: 3000,
    minOrders: 2,
    rewardType: "COMBO",
    rewardValue: 100,
    rewardTitle: "Rs. 100 Off + Handwritten Letter",
    rewardDescription: "Rs. 100 flat discount on up to 3 loyalty reward uses + Personalized handwritten thank-you note.",
    rewardOrderLimit: 3,
    freeShipping: false,
    discountAmount: 100,
    giftAmount: 0,
    giftDescription: "",
    letterIncluded: true,
    customPerk: "",
  },
  {
    levelNumber: 3,
    name: "Gold Champion",
    badgeIcon: "🥇",
    color: "#F59E0B",
    minSpend: 8000,
    minOrders: 4,
    rewardType: "COMBO",
    rewardValue: 150,
    rewardTitle: "Free Delivery + Rs. 150 Off",
    rewardDescription: "Free delivery & Rs. 150 off on up to 3 loyalty reward uses + handwritten letter.",
    rewardOrderLimit: 3,
    freeShipping: true,
    discountAmount: 150,
    giftAmount: 0,
    giftDescription: "",
    letterIncluded: true,
    customPerk: "VIP priority dispatch",
  },
  {
    levelNumber: 4,
    name: "Diamond Legend",
    badgeIcon: "💎",
    color: "#3B82F6",
    minSpend: 18000,
    minOrders: 8,
    rewardType: "COMBO",
    rewardValue: 250,
    rewardTitle: "Free Delivery + Rs. 250 Off + Rs. 500 Gift",
    rewardDescription: "Free shipping, Rs. 250 discount on up to 3 loyalty reward uses, plus a physical gift valued at Rs. 500 when assigned distributor stock is available.",
    rewardOrderLimit: 3,
    freeShipping: true,
    discountAmount: 250,
    giftAmount: 500,
    giftDescription: "Exclusive loyalty gift",
    letterIncluded: true,
    customPerk: "Exclusive VIP Luxury Packaging",
  },
];

// Helper to ensure default levels are seeded
const ensureSeedLevels = async (client = prisma) => {
  const count = await client.customerLevel.count();
  if (count === 0) {
    for (const lvl of DEFAULT_LEVELS) {
      await client.customerLevel.create({ data: lvl });
    }
  }
};

const parseJsonArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const parseRewardData = (value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const isAppliedLoyaltyReward = (rewardData) => {
  const source = String(rewardData.source || "");
  return source === "LOYALTY" ||
    (rewardData.applied === true && /^(Direct Hub|Distributor Direct)\b/.test(source));
};

const orderMerchandiseTotal = (order) => {
  const storedItems = parseJsonArray(order.items);
  const storedLineValues = storedItems.map((item) =>
    item.returnableNetLineTotal ?? item._pricingDecimal?.returnableNetLineTotal
  );
  const snapshot = effectiveOrderPricingSnapshot(order);
  if (snapshot?.lines?.length) {
    const snapshotItems = resolveOrderLineFinancialValues(order);
    if (snapshotItems.length) {
      return addDecimals(...snapshotItems.map((item) => item.returnableNetLineTotal));
    }
  }
  if (
    storedLineValues.length > 0 &&
    storedLineValues.every((value) => value !== undefined && value !== null)
  ) {
    return addDecimals(...storedLineValues.map((value) =>
      decimalFromStoredFloat(value, "Loyalty merchandise value")
    ));
  }

  const items = resolveOrderLineFinancialValues(order);
  if (items.length) {
    return addDecimals(...items.map((item) => item.returnableNetLineTotal));
  }

  const amounts = pricingSnapshotAmounts(order);
  const merchandiseTotal = subtractDecimals(amounts.finalPayableTotal, amounts.deliveryFee || "0");
  return compareDecimals(merchandiseTotal, "0") > 0
    ? merchandiseTotal
    : decimalFromStoredFloat("0");
};

const acceptedReturnAmount = (returnRecord) => {
  const items = parseJsonArray(returnRecord.items);
  const amountsBySku = new Map();
  let hasUnvaluedItem = false;
  for (const [index, item] of items.entries()) {
    const amount = item.returnableNetAmount ?? item.refundAmount;
    let itemAmount = null;
    if (amount !== undefined && amount !== null) {
      itemAmount = decimalFromStoredFloat(amount, "Loyalty returned item value");
    } else if (item.unitPrice !== undefined || item.price !== undefined) {
      itemAmount = decimalFromStoredFloat(item.quantity ?? 1, "Loyalty returned quantity")
        .mul(decimalFromStoredFloat(item.unitPrice ?? item.price ?? 0, "Loyalty returned unit price"))
        .toDecimalPlaces(2);
    } else {
      hasUnvaluedItem = true;
      continue;
    }

    if (compareDecimals(itemAmount, "0") < 0) {
      throw new TypeError("Accepted loyalty return values cannot be negative.");
    }
    const sku = JSON.stringify([
      String(item.productId || item._id || item.id || `legacy-${index}`),
      String(item.size || ""),
      String(item.color || ""),
    ]);
    const previous = amountsBySku.get(sku);
    if (!previous || compareDecimals(itemAmount, previous) > 0) {
      amountsBySku.set(sku, itemAmount);
    }
  }
  if (amountsBySku.size && !hasUnvaluedItem) {
    return addDecimals(...amountsBySku.values());
  }
  const total = decimalFromStoredFloat(
    returnRecord.totalRefundAmount ?? 0,
    "Loyalty accepted return value",
  );
  if (compareDecimals(total, "0") < 0) {
    throw new TypeError("Accepted loyalty return values cannot be negative.");
  }
  return total;
};

const isAcceptedLoyaltyReturn = (returnRecord) => {
  const status = String(returnRecord.lifecycleStatus || "").toUpperCase();
  return [
    "REFUND_PENDING",
    "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW",
    "DISTRIBUTOR_REFUND_REVIEW",
    "REFUNDED",
  ].includes(status) ||
    (status === "LEGACY_PROCESSED" && String(returnRecord.refundStatus || "").toUpperCase() === "COMPLETED");
};

const toPublicLoyaltyLevel = (level = null) => {
  if (!level) return null;

  return {
    id: level.id,
    levelNumber: level.levelNumber,
    name: level.name,
    badgeIcon: level.badgeIcon,
    color: level.color,
    minSpend: Number(level.minSpend || 0),
    minOrders: Number(level.minOrders || 0),
    rewardType: level.rewardType,
    rewardValue: Number(level.rewardValue || 0),
    rewardTitle: level.rewardTitle,
    rewardDescription: level.rewardDescription,
    rewardOrderLimit: Number(level.rewardOrderLimit || 3),
    freeShipping: Boolean(level.freeShipping),
    discountAmount: Number(level.discountAmount || 0),
    giftAmount: Number(level.giftAmount || 0),
    giftDescription: level.giftDescription || "",
    letterIncluded: Boolean(level.letterIncluded),
    customPerk: level.customPerk || "",
    productTier: level.productTier || "ALL",
  };
};

export const buildPublicLoyaltySummary = (loyaltyData = {}) => {
  const currentLevel = toPublicLoyaltyLevel(loyaltyData.currentLevel);
  const nextLevel = toPublicLoyaltyLevel(loyaltyData.nextLevel);
  const activeReward = loyaltyData.activeReward || {};
  const allLevels = Array.isArray(loyaltyData.allLevels)
    ? loyaltyData.allLevels.map((level) => toPublicLoyaltyLevel(level))
    : [];

  return {
    totalSpend: Number(loyaltyData.totalSpend || 0),
    totalSpendDecimal: loyaltyData.totalSpendDecimal
      ? serializeAccountingDecimal(loyaltyData.totalSpendDecimal)
      : serializeAccountingDecimal(decimalFromStoredFloat(loyaltyData.totalSpend || 0, "Loyalty total spend")),
    totalOrders: Number(loyaltyData.totalOrders || 0),
    currentLevel,
    nextLevel,
    progressPercentage: Number(loyaltyData.progressPercentage || 0),
    remainingSpend: Number(loyaltyData.remainingSpend || 0),
    remainingOrders: Number(loyaltyData.remainingOrders || 0),
    activeReward: {
      freeShipping: Boolean(activeReward.freeShipping),
      discountAmount: Number(activeReward.discountAmount || 0),
      giftAmount: Number(activeReward.giftAmount || 0),
      giftDescription: activeReward.giftDescription || "",
      letterIncluded: Boolean(activeReward.letterIncluded),
      customPerk: activeReward.customPerk || "",
      productTier: activeReward.productTier || "ALL",
      perkTags: Array.isArray(activeReward.perkTags) ? activeReward.perkTags : [],
      title: activeReward.title,
      description: activeReward.description,
      orderLimit: Number(activeReward.orderLimit || 0),
      remainingUses: Number(activeReward.remainingUses || 0),
      currentUseIndex: Number(activeReward.currentUseIndex || 0),
      isEligible: Boolean(activeReward.isEligible),
      usageBadge: activeReward.usageBadge,
    },
    allLevels,
  };
};

// Helper to calculate a user's loyalty status based on their orders and configured levels
export const calculateUserLoyalty = async (userId, { client = prisma } = {}) => {
  await ensureSeedLevels(client);

  const [levels, orders] = await Promise.all([
    client.customerLevel.findMany({ orderBy: { levelNumber: "asc" } }),
    client.order.findMany({
      where: { userId },
      orderBy: { date: "asc" },
    }),
  ]);

  const completedPaidOrders = orders.filter((order) =>
    String(order.status || "").trim().toLowerCase() === "delivered" && order.payment === true
  );
  const orderIds = orders.map((order) => order.id);
  const returns = orderIds.length
    ? await client.customerReturn.findMany({
        where: {
          orderId: { in: orderIds },
          OR: [
            {
              lifecycleStatus: {
                in: [
                  "REFUND_PENDING",
                  "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW",
                  "DISTRIBUTOR_REFUND_REVIEW",
                  "REFUNDED",
                ],
              },
            },
            { lifecycleStatus: "LEGACY_PROCESSED", refundStatus: "COMPLETED" },
          ],
        },
        select: {
          orderId: true,
          items: true,
          totalRefundAmount: true,
          lifecycleStatus: true,
          refundStatus: true,
        },
      })
    : [];
  const returnsByOrderId = new Map();
  for (const returnRecord of returns) {
    if (!isAcceptedLoyaltyReturn(returnRecord) || !returnRecord.orderId) continue;
    const acceptedReturns = returnsByOrderId.get(returnRecord.orderId) || [];
    acceptedReturns.push(returnRecord);
    returnsByOrderId.set(returnRecord.orderId, acceptedReturns);
  }

  const checkoutGroups = new Map();
  const loyaltyRewardCheckoutGroups = new Map();
  const retainedMerchandiseByOrderId = new Map();
  for (const order of completedPaidOrders) {
    const rewardData = parseRewardData(order.rewardApplied);
    if (rewardData.loyaltyExcluded === true) continue;

    const grossSpend = decimalFromStoredFloat(
      pricingSnapshotAmounts(order).finalPayableTotal,
      "Loyalty order value",
    );
    const merchandiseTotal = orderMerchandiseTotal(order);
    const returnedValue = addDecimals(
      ...(returnsByOrderId.get(order.id) || []).map(acceptedReturnAmount),
    );
    const cappedReturnedValue = compareDecimals(returnedValue, merchandiseTotal) > 0
      ? merchandiseTotal
      : returnedValue;
    const retainedMerchandise = subtractDecimals(merchandiseTotal, cappedReturnedValue);
    retainedMerchandiseByOrderId.set(order.id, retainedMerchandise);
    const retainedSpend = retainedMerchandise.isZero()
      ? decimalFromStoredFloat("0")
      : (compareDecimals(grossSpend, cappedReturnedValue) > 0
          ? subtractDecimals(grossSpend, cappedReturnedValue)
          : decimalFromStoredFloat("0"));
    const checkoutId = order.checkoutGroupId || order.id;
    const group = checkoutGroups.get(checkoutId) || {
      retainedMerchandise: decimalFromStoredFloat("0"),
      retainedSpend: decimalFromStoredFloat("0"),
    };
    group.retainedMerchandise = addDecimals(group.retainedMerchandise, retainedMerchandise);
    group.retainedSpend = addDecimals(group.retainedSpend, retainedSpend);
    checkoutGroups.set(checkoutId, group);
  }

  for (const order of orders) {
    if (String(order.status || "").trim().toLowerCase() === "cancelled") continue;
    const rewardData = parseRewardData(order.rewardApplied);
    if (!isAppliedLoyaltyReward(rewardData) || rewardData.loyaltyExcluded === true) continue;
    const merchandiseTotal = orderMerchandiseTotal(order);
    const returnedValue = addDecimals(
      ...(returnsByOrderId.get(order.id) || []).map(acceptedReturnAmount),
    );
    const cappedReturnedValue = compareDecimals(returnedValue, merchandiseTotal) > 0
      ? merchandiseTotal
      : returnedValue;
    const retainedMerchandise = retainedMerchandiseByOrderId.get(order.id) ||
      subtractDecimals(merchandiseTotal, cappedReturnedValue);
    if (compareDecimals(retainedMerchandise, "0") <= 0) continue;

    const checkoutId = order.checkoutGroupId || order.id;
    const rewardLevels = loyaltyRewardCheckoutGroups.get(checkoutId) || new Set();
    rewardLevels.add(
      rewardData.levelNumber !== undefined
        ? Number(rewardData.levelNumber)
        : rewardData.levelName,
    );
    loyaltyRewardCheckoutGroups.set(checkoutId, rewardLevels);
  }

  const eligibleCheckoutGroups = [...checkoutGroups.entries()]
    .filter(([, group]) => compareDecimals(group.retainedMerchandise, "0") > 0);
  const totalOrders = eligibleCheckoutGroups.length;
  const totalSpendDecimal = eligibleCheckoutGroups.reduce(
    (total, [, group]) => addDecimals(total, group.retainedSpend),
    "0",
  );
  const totalSpend = Number(totalSpendDecimal.toString());

  // Determine highest tier achieved where user meets BOTH minSpend AND minOrders
  let currentLevel = levels[0] || DEFAULT_LEVELS[0];
  let nextLevel = null;

  for (let i = 0; i < levels.length; i++) {
    const lvl = levels[i];
    if (
      compareDecimals(totalSpendDecimal, decimalFromStoredFloat(lvl.minSpend || 0, "Loyalty minimum spend")) >= 0 &&
      totalOrders >= Number(lvl.minOrders)
    ) {
      currentLevel = lvl;
      nextLevel = levels[i + 1] || null;
    }
  }

  if (!nextLevel && levels.length > 0) {
    const firstUnmet = levels.find(
      (l) =>
        compareDecimals(totalSpendDecimal, decimalFromStoredFloat(l.minSpend || 0, "Loyalty minimum spend")) < 0 ||
        totalOrders < Number(l.minOrders)
    );
    if (firstUnmet && firstUnmet.levelNumber > currentLevel.levelNumber) {
      nextLevel = firstUnmet;
    }
  }

  // Calculate progress percentage to next level
  let progressPercentage = 100;
  let remainingSpend = 0;
  let remainingOrders = 0;

  if (nextLevel) {
    const nextMinimumSpend = decimalFromStoredFloat(nextLevel.minSpend || 0, "Loyalty next-level spend");
    const currentMinimumSpend = decimalFromStoredFloat(currentLevel.minSpend || 0, "Loyalty current-level spend");
    const remainingSpendDecimal = compareDecimals(totalSpendDecimal, nextMinimumSpend) >= 0
      ? decimalFromStoredFloat("0")
      : subtractDecimals(nextMinimumSpend, totalSpendDecimal);
    const spendGap = Math.max(0, Number(subtractDecimals(nextMinimumSpend, currentMinimumSpend).toString()));
    const userSpendProgress = Math.max(0, Number(subtractDecimals(totalSpendDecimal, currentMinimumSpend).toString()));
    const spendRatio = spendGap > 0 ? Math.min(1, userSpendProgress / spendGap) : 1;

    const ordersGap = Math.max(0, Number(nextLevel.minOrders) - Number(currentLevel.minOrders));
    const userOrdersProgress = Math.max(0, totalOrders - Number(currentLevel.minOrders));
    const ordersRatio = ordersGap > 0 ? Math.min(1, userOrdersProgress / ordersGap) : 1;

    progressPercentage = Math.round(((spendRatio + ordersRatio) / 2) * 100);
    remainingSpend = Number(remainingSpendDecimal.toString());
    remainingOrders = Math.max(0, Number(nextLevel.minOrders) - totalOrders);
  }

  // Resolve modular combination perks
  const isFreeShipping = Boolean(
    currentLevel.freeShipping ||
    currentLevel.rewardType === "FREE_SHIPPING" ||
    currentLevel.rewardType === "FREE_SHIPPING_AND_DISCOUNT"
  );

  const discountAmount = Number(
    currentLevel.discountAmount !== undefined && currentLevel.discountAmount !== null
      ? currentLevel.discountAmount
      : (currentLevel.rewardType === "DISCOUNT_AMOUNT" || currentLevel.rewardType === "FREE_SHIPPING_AND_DISCOUNT"
          ? currentLevel.rewardValue
          : 0)
  ) || 0;

  const giftAmount = Number(currentLevel.giftAmount || 0);
  const giftDescription = (currentLevel.giftDescription || "").trim();
  const letterIncluded = Boolean(currentLevel.letterIncluded || currentLevel.rewardType === "HANDWRITTEN_LETTER");
  const customPerk = (currentLevel.customPerk || "").trim();

  // Has any active perk configured?
  const hasPerks = isFreeShipping || discountAmount > 0 || giftAmount > 0 || letterIncluded || customPerk;

  const rewardOrderLimit = Number(currentLevel.rewardOrderLimit || 3);
  const loyaltyRewardUseCount = [...loyaltyRewardCheckoutGroups.values()].filter((levelsUsed) =>
    levelsUsed.has(Number(currentLevel.levelNumber)) ||
    levelsUsed.has(currentLevel.name)
  ).length;
  const remainingRewardUses = Math.max(0, rewardOrderLimit - loyaltyRewardUseCount);
  const currentUseIndex = Math.min(rewardOrderLimit, loyaltyRewardUseCount + 1);
  const isRewardEligible = hasPerks && remainingRewardUses > 0;

  // Build list of perk tags for display
  const perkTags = [];
  if (isFreeShipping) perkTags.push("Free Delivery");
  if (discountAmount > 0) perkTags.push(`Rs. ${discountAmount} Off`);
  if (giftAmount > 0) perkTags.push(`${giftDescription || "Loyalty gift"} valued at Rs. ${giftAmount}`);
  if (letterIncluded) perkTags.push("Handwritten Letter");
  if (customPerk) perkTags.push(customPerk);

  const activeReward = {
    freeShipping: isFreeShipping,
    discountAmount: discountAmount,
    giftAmount: giftAmount,
    giftDescription: giftDescription,
    letterIncluded: letterIncluded,
    customPerk: customPerk,
    productTier: currentLevel.productTier || "ALL",
    perkTags: perkTags,
    title: currentLevel.rewardTitle,
    description: currentLevel.rewardDescription,
    orderLimit: rewardOrderLimit,
    remainingUses: remainingRewardUses,
    currentUseIndex: currentUseIndex,
    isEligible: isRewardEligible,
    usageBadge: isRewardEligible
      ? `${currentLevel.rewardTitle} (Use ${currentUseIndex} of ${rewardOrderLimit})`
      : (hasPerks ? `Reward Completed (${rewardOrderLimit}/${rewardOrderLimit} used)` : "No Perks"),
  };

  return {
    totalSpend,
    totalSpendDecimal: serializeAccountingDecimal(totalSpendDecimal),
    totalOrders,
    currentLevel,
    nextLevel,
    progressPercentage,
    remainingSpend,
    remainingOrders,
    activeReward,
    allLevels: levels,
  };
};

export const assertLoyaltyRewardStillAvailable = async ({
  client,
  userId,
  rewardApplied,
} = {}) => {
  if (!client || !userId || !rewardApplied) {
    throw Object.assign(new Error("Customer and loyalty reward details are required."), {
      status: 409,
      code: "LOYALTY_REWARD_CONTEXT_MISSING",
    });
  }
  const lockedCustomers = await client.$queryRaw`SELECT id FROM User WHERE id = ${userId} FOR UPDATE`;
  if (!lockedCustomers.length) {
    throw Object.assign(new Error("Your customer account could not be verified for this loyalty reward."), {
      status: 409,
      code: "LOYALTY_CUSTOMER_NOT_FOUND",
    });
  }
  const loyalty = await calculateUserLoyalty(userId, { client });
  const expectedLevel = rewardApplied.levelNumber !== undefined
    ? Number(rewardApplied.levelNumber)
    : String(rewardApplied.levelName || "");
  const actualLevel = rewardApplied.levelNumber !== undefined
    ? Number(loyalty.currentLevel.levelNumber)
    : String(loyalty.currentLevel.name || "");
  if (!loyalty.activeReward.isEligible || expectedLevel !== actualLevel) {
    throw Object.assign(new Error("Your loyalty reward is no longer available. Refresh and try again."), {
      status: 409,
      code: "LOYALTY_REWARD_NO_LONGER_ELIGIBLE",
    });
  }
  return loyalty.activeReward;
};

// GET /api/loyalty/levels (Public / Admin)
export const getAllLevels = async (req, res) => {
  try {
    await ensureSeedLevels();
    const levels = await prisma.customerLevel.findMany({
      orderBy: { levelNumber: "asc" },
    });
    res.json({ success: true, levels });
  } catch (error) {
    console.error("Error fetching loyalty levels:", error);
    res.json({ success: false, message: error.message });
  }
};

// POST /api/loyalty/level (Admin only) - Create or Update Level with Modular Perks
export const createOrUpdateLevel = async (req, res) => {
  try {
    const {
      id,
      levelNumber,
      name,
      badgeIcon,
      color,
      minSpend,
      minOrders,
      rewardType,
      rewardValue,
      rewardTitle,
      rewardDescription,
      rewardOrderLimit,
      freeShipping,
      discountAmount,
      giftAmount,
      giftDescription,
      letterIncluded,
      customPerk,
      productTier: requestedProductTier,
    } = req.body;

    if (!name) {
      return res.json({ success: false, message: "Level Name is required" });
    }

    const isFreeShipping = Boolean(freeShipping);
    const discAmt = Math.max(0, Number(discountAmount !== undefined ? discountAmount : (rewardValue || 0)));
    const giftAmt = Number(giftAmount || 0);
    const giftDesc = (giftDescription || "").trim();
    if (!Number.isFinite(giftAmt) || giftAmt < 0 || (giftAmt === 0 && giftDesc)) {
      return res.status(400).json({ success: false, message: "Set a valid positive exact gift value for a loyalty gift, or leave the gift fields empty." });
    }
    const isLetter = Boolean(letterIncluded);
    const cPerk = (customPerk || "").trim();
    const normalizedProductTier = normalizeRewardProductTier(requestedProductTier);
    if (!normalizedProductTier.valid) {
      return res.status(400).json({ success: false, message: normalizedProductTier.message });
    }

    // Auto-generate title if not explicitly provided
    let title = (rewardTitle || "").trim();
    if (!title) {
      const parts = [];
      if (isFreeShipping) parts.push("Free Delivery");
      if (discAmt > 0) parts.push(`Rs. ${discAmt} Off`);
      if (giftAmt > 0) parts.push(`${giftDesc || "Loyalty gift"} valued at Rs. ${giftAmt}`);
      if (isLetter) parts.push("Handwritten Letter");
      if (cPerk) parts.push(cPerk);
      title = parts.length > 0 ? parts.join(" + ") : "Entry Level";
    }

    const data = {
      levelNumber: Number(levelNumber || 1),
      name: name.trim(),
      badgeIcon: badgeIcon || "⭐",
      color: color || "#3B82F6",
      minSpend: Math.max(0, Number(minSpend || 0)),
      minOrders: Math.max(0, Number(minOrders || 0)),
      rewardType: rewardType || "COMBO",
      rewardValue: discAmt,
      rewardTitle: title,
      rewardDescription: (rewardDescription || "").trim(),
      rewardOrderLimit: Math.max(1, Number(rewardOrderLimit || 3)),
      freeShipping: isFreeShipping,
      discountAmount: discAmt,
      giftAmount: giftAmt,
      giftDescription: giftDesc,
      letterIncluded: isLetter,
      customPerk: cPerk,
      productTier: normalizedProductTier.tier,
    };

    let level;
    if (id) {
      level = await prisma.customerLevel.update({
        where: { id },
        data,
      });
    } else {
      level = await prisma.customerLevel.create({ data });
    }

    await invalidateCustomerStatusCaches();
    res.json({ success: true, message: "Loyalty Level saved successfully", level });
  } catch (error) {
    console.error("Error saving loyalty level:", error);
    res.json({ success: false, message: error.message });
  }
};

// DELETE /api/loyalty/level/:id (Admin only)
export const deleteLevel = async (req, res) => {
  try {
    const { id } = req.params;
    await prisma.customerLevel.delete({ where: { id } });
    await invalidateCustomerStatusCaches();
    res.json({ success: true, message: "Loyalty level removed" });
  } catch (error) {
    console.error("Error deleting loyalty level:", error);
    res.json({ success: false, message: error.message });
  }
};

// GET /api/loyalty/my-status (Authenticated User)
export const getUserLoyaltyStatus = async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) {
      return res.json({ success: false, message: "User ID required" });
    }

    const cached = await getCachedCustomerStatus("loyalty", userId);
    if (cached?.hit) return res.json({ success: true, loyalty: cached.data });

    const loyaltyData = await calculateUserLoyalty(userId);
    const loyalty = buildPublicLoyaltySummary(loyaltyData);
    if (cached) await cacheCustomerStatus("loyalty", userId, loyalty, cached.generation);
    res.json({ success: true, loyalty });
  } catch (error) {
    console.error("Error fetching user loyalty status:", error);
    res.json({ success: false, message: error.message });
  }
};

// ─── MANUFACTURER LOYALTY ENDPOINTS ──────────────────────────────────────────

/**
 * GET /api/loyalty/customer-by-phone?phone=98XXXXXXXX
 * Manufacturer: Look up a customer's loyalty status by phone number.
 */
export const getCustomerLoyaltyByPhone = async (req, res) => {
  try {
    const phone = (req.query.phone || "").trim();
    if (!phone) {
      return res.json({ success: false, message: "Phone number is required" });
    }

    // Try exact match first, then last 10 digits
    const user = await prisma.user.findFirst({
      where: { phone },
      select: { id: true, name: true, firstName: true, lastName: true, email: true, phone: true },
    });

    if (!user) {
      return res.json({
        success: true,
        found: false,
        message: "No registered account found for this phone number. Loyalty perks are not available for unregistered customers.",
      });
    }

    const loyaltyData = await calculateUserLoyalty(user.id);

    res.json({
      success: true,
      found: true,
      customer: {
        id: user.id,
        name: user.name || `${user.firstName || ""} ${user.lastName || ""}`.trim(),
        email: user.email,
        phone: user.phone,
      },
      loyalty: buildPublicLoyaltySummary(loyaltyData),
    });
  } catch (error) {
    console.error("Error fetching customer loyalty by phone:", error);
    res.json({ success: false, message: error.message });
  }
};

/**
 * GET /api/loyalty/hub-customers?page=1&limit=20
 * Distributor: Get list of customers who have placed direct orders at this hub,
 * enriched with loyalty tier.
 */
export const getHubCustomers = async (req, res) => {
  try {
    const distributorId = req.distributorId;
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(50, Math.max(5, Number(req.query.limit || 20)));
    const skip = (page - 1) * limit;
    const search = (req.query.search || "").trim().toLowerCase();

    // Fetch distributor direct orders for this hub.
    const directOrders = await prisma.order.findMany({
      where: {
        distributorId,
        orderType: "DIRECT_DISTRIBUTOR",
      },
      orderBy: { date: "desc" },
    });

    // Build customer map by phone (deduplicate)
    const customerMap = new Map();
    for (const order of directOrders) {
      const addr = typeof order.address === "string" ? JSON.parse(order.address) : order.address;
      const phone = (addr?.phone || "").trim();
      if (!phone) continue;

      if (!customerMap.has(phone)) {
        customerMap.set(phone, {
          phone,
          name: addr.name || `${addr.firstName || ""} ${addr.lastName || ""}`.trim() || "Unknown",
          email: addr.email || "",
          userId: order.userId && !order.userId.startsWith("GUEST_") ? order.userId : null,
          visitCount: 0,
          lastVisit: 0,
          totalSpentAtHub: 0,
          totalSpentAtHubDecimal: "0",
          orderIds: [],
        });
      }
      const entry = customerMap.get(phone);
      entry.visitCount += 1;
      entry.totalSpentAtHubDecimal = serializeAccountingDecimal(
        addDecimals(entry.totalSpentAtHubDecimal, pricingSnapshotAmounts(order).finalPayableTotal),
      );
      entry.totalSpentAtHub = Number(entry.totalSpentAtHubDecimal);
      entry.orderIds.push(order.id);
      const orderDate = Number(order.date);
      if (orderDate > entry.lastVisit) entry.lastVisit = orderDate;
    }

    // Filter by search
    let customers = Array.from(customerMap.values());
    if (search) {
      customers = customers.filter(
        (c) =>
          c.name.toLowerCase().includes(search) ||
          c.phone.includes(search) ||
          c.email.toLowerCase().includes(search)
      );
    }

    // Sort by last visit descending
    customers.sort((a, b) => b.lastVisit - a.lastVisit);

    const total = customers.length;
    const paginated = customers.slice(skip, skip + limit);

    // Enrich with loyalty data for registered customers
    const enriched = await Promise.all(
      paginated.map(async (c) => {
        if (c.userId) {
          try {
            const loyaltyData = await calculateUserLoyalty(c.userId);
            const publicLoyalty = buildPublicLoyaltySummary(loyaltyData);
            return {
              ...c,
              lastVisit: c.lastVisit > 0 ? new Date(c.lastVisit).toISOString() : null,
              loyalty: {
                currentLevel: publicLoyalty.currentLevel,
                totalSpend: publicLoyalty.totalSpend,
                totalOrders: publicLoyalty.totalOrders,
                progressPercentage: publicLoyalty.progressPercentage,
                nextLevel: publicLoyalty.nextLevel,
                activeReward: publicLoyalty.activeReward,
              },
              isRegistered: true,
            };
          } catch {
            return { ...c, lastVisit: c.lastVisit > 0 ? new Date(c.lastVisit).toISOString() : null, loyalty: null, isRegistered: false };
          }
        }
        return { ...c, lastVisit: c.lastVisit > 0 ? new Date(c.lastVisit).toISOString() : null, loyalty: null, isRegistered: false };
      })
    );

    res.json({
      success: true,
      customers: enriched,
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error("Error fetching hub customers:", error);
    res.json({ success: false, message: error.message });
  }
};

/**
 * POST /api/loyalty/hub-gift
 * Distributor: Record that a loyalty gift/perk was physically handed to a customer.
 * Body: { orderId, giftType, giftNote, customerPhone, customerName }
 */
export const recordLoyaltyGift = async (req, res) => {
  try {
    const distributorId = req.distributorId;
    const { orderId, giftType, giftNote, customerPhone, customerName } = req.body;

    if (!giftType) {
      return res.json({ success: false, message: "Gift type is required" });
    }

    // Verify order belongs to this distributor if orderId provided.
    if (orderId) {
      const order = await prisma.order.findFirst({
        where: { id: orderId, distributorId },
      });
      if (!order) {
        return res.json({ success: false, message: "Order not found or not assigned to your distributor hub." });
      }
    }

    // Store as a CustomerLetterImage record (reusing existing model for gift tracking)
    // We embed the gift metadata in the title/notes fields
    let userId = null;
    let userEmail = null;
    if (customerPhone) {
      const user = await prisma.user.findFirst({ where: { phone: customerPhone.trim() } });
      if (user) {
        userId = user.id;
        userEmail = user.email;
      }
    }

    const giftRecord = await prisma.customerLetterImage.create({
      data: {
        userId: userId || "GUEST",
        userEmail: userEmail || "",
        imageUrl: "", // No image for gift records
        title: `[HUB GIFT] ${giftType}`,
        notes: JSON.stringify({
          giftType,
          giftNote: giftNote || "",
          customerPhone: customerPhone || "",
          customerName: customerName || "",
          distributorId,
          handedOver: true,
          handedOverAt: new Date().toISOString(),
        }),
        orderId: orderId || null,
      },
    });

    res.json({
      success: true,
      message: "Loyalty gift recorded successfully!",
      record: giftRecord,
    });
  } catch (error) {
    console.error("Error recording loyalty gift:", error);
    res.json({ success: false, message: error.message });
  }
};

/**
 * GET /api/loyalty/hub-gifts
 * Distributor: Get all gift records for this hub.
 */
export const getHubGifts = async (req, res) => {
  try {
    const distributorId = req.distributorId;

    const gifts = await prisma.customerLetterImage.findMany({
      where: {
        title: { startsWith: "[HUB GIFT]" },
        notes: { contains: distributorId },
      },
      orderBy: { createdAt: "desc" },
    });

    const parsed = gifts.map((g) => {
      let meta = {};
      try { meta = JSON.parse(g.notes || "{}"); } catch {}
      return {
        id: g.id,
        orderId: g.orderId,
        giftType: meta.giftType || g.title.replace("[HUB GIFT] ", ""),
        giftNote: meta.giftNote || "",
        customerName: meta.customerName || "",
        customerPhone: meta.customerPhone || "",
        handedOverAt: meta.handedOverAt || g.createdAt,
        userId: g.userId,
        userEmail: g.userEmail,
        createdAt: g.createdAt,
      };
    });

    res.json({ success: true, gifts: parsed });
  } catch (error) {
    console.error("Error fetching hub gifts:", error);
    res.json({ success: false, message: error.message });
  }
};
