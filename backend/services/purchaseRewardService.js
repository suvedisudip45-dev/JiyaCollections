import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { recordSystemAudit } from "./auditService.js";
import { HUB_SALE_TENDER_EVENT_TYPE } from "./distributorHubSaleTenderService.js";

const TRIGGER_TYPES = new Set(["ORDER_VALUE", "PRODUCT_PURCHASE", "LOYALTY_TIER"]);
const REWARD_MODES = new Set(["GUARANTEED", "CHANCE"]);
const MAX_CODES_PER_REQUEST = 1000;
const MAX_CODE_LENGTH = 500;

const fail = (message, code = "PURCHASE_REWARD_INVALID", statusCode = 400) =>
  Object.assign(new Error(message), { code, statusCode });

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

const parseJsonObject = (value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const normalizeText = (value) => String(value || "").trim();
const normalizeTier = (value) => normalizeText(value).toLocaleLowerCase("en");
const isDate = (value) => value instanceof Date && Number.isFinite(value.getTime());
const toDate = (value, fieldName) => {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!isDate(parsed)) throw fail(`${fieldName} must be a valid date.`);
  return parsed;
};

const getVoucherKeys = (secret = process.env.PURCHASE_REWARD_VOUCHER_SECRET) => {
  const value = String(secret || "");
  if (value.length < 32) {
    throw fail(
      "Digital reward codes are unavailable because PURCHASE_REWARD_VOUCHER_SECRET is not configured.",
      "PURCHASE_REWARD_VOUCHER_SECRET_REQUIRED",
      503,
    );
  }
  const secretBytes = Buffer.from(value, "utf8");
  const derive = (purpose) => Buffer.from(crypto.hkdfSync(
    "sha256",
    secretBytes,
    Buffer.from("jiya-collections-purchase-rewards", "utf8"),
    Buffer.from(`purchase-reward:${purpose}:v1`, "utf8"),
    32,
  ));
  return { encryptionKey: derive("aes-256-gcm"), fingerprintKey: derive("hmac-sha256") };
};

export const encryptPurchaseRewardCode = (code, secret) => {
  const { encryptionKey } = getVoucherKeys(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey, iv);
  const ciphertext = Buffer.concat([cipher.update(String(code), "utf8"), cipher.final()]);
  return {
    version: 1,
    algorithm: "AES-256-GCM",
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
};

export const decryptPurchaseRewardCode = (encrypted, secret) => {
  if (
    !encrypted ||
    encrypted.version !== 1 ||
    encrypted.algorithm !== "AES-256-GCM" ||
    typeof encrypted.iv !== "string" ||
    typeof encrypted.authTag !== "string" ||
    typeof encrypted.ciphertext !== "string"
  ) {
    throw fail("Stored reward code is invalid.", "PURCHASE_REWARD_CODE_INVALID", 500);
  }
  const { encryptionKey } = getVoucherKeys(secret);
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      encryptionKey,
      Buffer.from(encrypted.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(encrypted.authTag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(encrypted.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw fail("Reward code could not be decrypted. Check the configured voucher secret.", "PURCHASE_REWARD_CODE_DECRYPT_FAILED", 503);
  }
};

const fingerprintCode = (code, secret) => {
  const { fingerprintKey } = getVoucherKeys(secret);
  return crypto.createHmac("sha256", fingerprintKey)
    .update(String(code).trim().toLocaleUpperCase("en"), "utf8")
    .digest("hex");
};

const normalizeProductIds = (value) => {
  const input = parseJsonArray(value);
  const unique = [...new Set(input.map((id) => normalizeText(id)).filter(Boolean))];
  if (unique.length > 100) throw fail("A promotion can target at most 100 products.");
  if (unique.some((id) => id.length > 191)) throw fail("A product identifier is too long.");
  return unique;
};

const buildCampaignData = (payload = {}) => {
  const name = normalizeText(payload.name);
  const rewardTitle = normalizeText(payload.rewardTitle);
  const triggerType = normalizeText(payload.triggerType).toUpperCase();
  const rewardMode = normalizeText(payload.rewardMode).toUpperCase();
  const startsAt = toDate(payload.startsAt, "Promotion start");
  const endsAt = toDate(payload.endsAt, "Promotion end");
  const minimumSpend = new Prisma.Decimal(String(payload.minimumSpend || 0));
  const minimumProductQuantity = Number(payload.minimumProductQuantity || 1);
  const maxAwards = payload.maxAwards === "" || payload.maxAwards === null || payload.maxAwards === undefined
    ? null
    : Number(payload.maxAwards);
  const isActive = payload.isActive === true;
  const productIds = normalizeProductIds(payload.productIds);
  const loyaltyTierName = normalizeText(payload.loyaltyTierName);
  const winProbabilityBps = payload.winProbabilityBps === null || payload.winProbabilityBps === undefined ||
    payload.winProbabilityBps === ""
    ? null
    : Number(payload.winProbabilityBps);

  if (!name || name.length > 160) throw fail("Promotion name is required and must be 160 characters or fewer.");
  if (!rewardTitle || rewardTitle.length > 160) throw fail("Reward title is required and must be 160 characters or fewer.");
  if (!TRIGGER_TYPES.has(triggerType)) throw fail("Choose a valid promotion trigger.");
  if (!REWARD_MODES.has(rewardMode)) throw fail("Choose Guaranteed or Chance to win.");
  if (rewardMode === "CHANCE" && triggerType !== "PRODUCT_PURCHASE") {
    throw fail("Chance-based rewards are supported only for specific-product promotions.");
  }
  if (!endsAt.getTime() || endsAt <= startsAt) throw fail("Promotion end must be later than its start.");
  if (!minimumSpend.isFinite() || minimumSpend.isNegative()) {
    throw fail("Minimum spend must be a finite, non-negative amount.");
  }
  if (!Number.isInteger(minimumProductQuantity) || minimumProductQuantity < 1 || minimumProductQuantity > 10000) {
    throw fail("Minimum product quantity must be a whole number between 1 and 10,000.");
  }
  if (triggerType === "ORDER_VALUE" && !minimumSpend.greaterThan(0)) {
    throw fail("Order-value promotions require a positive minimum spend.");
  }
  if (triggerType === "PRODUCT_PURCHASE" && productIds.length === 0) {
    throw fail("Select at least one product for a product-purchase promotion.");
  }
  if (triggerType === "LOYALTY_TIER" && !loyaltyTierName) {
    throw fail("Select a loyalty tier for a loyalty promotion.");
  }
  if (rewardMode === "CHANCE") {
    if (!Number.isInteger(winProbabilityBps) || winProbabilityBps < 1 || winProbabilityBps > 9999) {
      throw fail("Chance promotions require win odds greater than 0% and less than 100%.");
    }
  } else if (winProbabilityBps !== null) {
    throw fail("Guaranteed promotions must not specify chance odds.");
  }
  if (maxAwards !== null && (!Number.isInteger(maxAwards) || maxAwards < 1 || maxAwards > 10000000)) {
    throw fail("Maximum awards must be a positive whole number.");
  }

  return {
    name,
    description: normalizeText(payload.description) || null,
    terms: normalizeText(payload.terms) || null,
    triggerType,
    minimumSpend,
    productIds,
    minimumProductQuantity,
    loyaltyTierName: triggerType === "LOYALTY_TIER" ? loyaltyTierName : null,
    rewardMode,
    winProbabilityBps: rewardMode === "CHANCE" ? winProbabilityBps : null,
    rewardTitle,
    rewardDescription: normalizeText(payload.rewardDescription) || null,
    startsAt,
    endsAt,
    isActive,
    maxAwards,
  };
};

export const listPurchaseRewardCampaigns = async (client = prisma) => {
  const campaigns = await client.purchaseRewardCampaign.findMany({
    orderBy: [{ startsAt: "desc" }, { createdAt: "desc" }],
  });
  if (!campaigns.length) return [];
  const campaignIds = campaigns.map(({ id }) => id);
  const [voucherCounts, outcomeCounts] = await Promise.all([
    client.purchaseRewardVoucher.groupBy({
      by: ["campaignId", "status"],
      where: { campaignId: { in: campaignIds } },
      _count: { _all: true },
    }),
    client.purchaseRewardOutcome.groupBy({
      by: ["campaignId", "status"],
      where: { campaignId: { in: campaignIds } },
      _count: { _all: true },
    }),
  ]);
  const countByCampaign = (rows) => rows.reduce((result, row) => {
    const counts = result.get(row.campaignId) || {};
    counts[row.status] = row._count._all;
    result.set(row.campaignId, counts);
    return result;
  }, new Map());
  const vouchersByCampaign = countByCampaign(voucherCounts);
  const outcomesByCampaign = countByCampaign(outcomeCounts);
  return campaigns.map((campaign) => ({
    ...campaign,
    voucherCounts: vouchersByCampaign.get(campaign.id) || {},
    outcomeCounts: outcomesByCampaign.get(campaign.id) || {},
  }));
};

export const savePurchaseRewardCampaign = async (payload = {}, client = prisma, actorContext = {}) => {
  const data = buildCampaignData(payload);
  let existing = null;
  if (payload.id) {
    existing = await client.purchaseRewardCampaign.findUnique({ where: { id: String(payload.id) } });
    if (!existing) throw fail("Reward promotion was not found.", "PURCHASE_REWARD_CAMPAIGN_NOT_FOUND", 404);
    if (data.maxAwards !== null && data.maxAwards < existing.awardsReserved) {
      throw fail("Maximum awards cannot be lower than rewards already reserved.");
    }
  }
  if (data.triggerType === "PRODUCT_PURCHASE") {
    const products = await client.product.findMany({
      where: { id: { in: data.productIds } },
      select: { id: true },
    });
    if (products.length !== data.productIds.length) {
      throw fail("One or more selected products no longer exist.", "PURCHASE_REWARD_PRODUCT_NOT_FOUND", 404);
    }
  }
  if (data.triggerType === "LOYALTY_TIER") {
    const tier = await client.customerLevel.findFirst({
      where: { name: data.loyaltyTierName },
      select: { id: true },
    });
    if (!tier) throw fail("The selected loyalty tier does not exist.", "PURCHASE_REWARD_TIER_NOT_FOUND", 404);
  }
  if (data.isActive) {
    const availableVouchers = await client.purchaseRewardVoucher.count({
      where: {
        campaignId: existing?.id || "__new_campaign__",
        status: "AVAILABLE",
      },
    });
    if (!existing || availableVouchers === 0) {
      throw fail("Add at least one available, encrypted reward code before activating the promotion.", "PURCHASE_REWARD_CODES_REQUIRED", 409);
    }
    if (data.maxAwards !== null && existing.awardsReserved >= data.maxAwards) {
      throw fail("Increase the award cap before reactivating this promotion.", "PURCHASE_REWARD_CAP_REACHED", 409);
    }
  }

  const campaign = existing
    ? await client.purchaseRewardCampaign.update({ where: { id: existing.id }, data })
    : await client.purchaseRewardCampaign.create({ data: { ...data, isActive: false } });
  await recordSystemAudit(actorContext, {
    action: existing ? "PURCHASE_REWARD_CAMPAIGN_UPDATED" : "PURCHASE_REWARD_CAMPAIGN_CREATED",
    entityType: "PurchaseRewardCampaign",
    entityId: campaign.id,
    beforeState: existing || {},
    afterState: data,
  }, { client });
  return campaign;
};

export const addPurchaseRewardVoucherCodes = async ({
  campaignId,
  codes,
  client = prisma,
  actorContext = {},
} = {}) => {
  if (!Array.isArray(codes) || codes.length === 0 || codes.length > MAX_CODES_PER_REQUEST) {
    throw fail(`Add between 1 and ${MAX_CODES_PER_REQUEST} reward codes per request.`);
  }
  const campaign = await client.purchaseRewardCampaign.findUnique({
    where: { id: String(campaignId || "") },
    select: { id: true, isActive: true },
  });
  if (!campaign) throw fail("Reward promotion was not found.", "PURCHASE_REWARD_CAMPAIGN_NOT_FOUND", 404);
  const uniqueCodes = new Map();
  for (const input of codes) {
    const code = String(input || "").trim();
    if (!code || code.length > MAX_CODE_LENGTH) throw fail(`Each reward code must contain 1 to ${MAX_CODE_LENGTH} characters.`);
    const fingerprint = fingerprintCode(code);
    if (!uniqueCodes.has(fingerprint)) {
      uniqueCodes.set(fingerprint, { fingerprint, encryptedCode: encryptPurchaseRewardCode(code) });
    }
  }
  if (!uniqueCodes.size) throw fail("No valid reward codes were provided.");
  const result = await client.purchaseRewardVoucher.createMany({
    data: [...uniqueCodes.values()].map((entry) => ({ campaignId: campaign.id, ...entry })),
    skipDuplicates: true,
  });
  await recordSystemAudit(actorContext, {
    action: "PURCHASE_REWARD_CODES_ADDED",
    entityType: "PurchaseRewardCampaign",
    entityId: campaign.id,
    beforeState: {},
    afterState: {
      submittedCount: codes.length,
      insertedCount: result.count,
      duplicatesSkipped: codes.length - result.count,
    },
  }, { client });
  return {
    insertedCount: result.count,
    duplicatesSkipped: codes.length - result.count,
  };
};

const getOrderItems = (order) => parseJsonArray(order?.items);
const getCheckoutKey = (orders) => String(orders[0]?.checkoutGroupId || orders[0]?.id || "");
export const getOrderPurchaseDate = (order) => {
  const timestamp = Number(order?.date);
  return Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp) : null;
};

const getAcceptedMerchandiseTotal = (orders) => orders.reduce((total, order) => {
  const lineTotal = getOrderItems(order).reduce((lineSum, item) => {
    const qty = Number(item.quantity ?? item.qty ?? 1);
    const amount = item.lineTotal ?? item.total ?? (
      Number(item.purchasedUnitPrice ?? item.price ?? item.unitPrice ?? 0) * qty
    );
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(Number(amount))) return lineSum;
    return lineSum.plus(new Prisma.Decimal(String(amount)));
  }, new Prisma.Decimal(0));
  return total.plus(lineTotal);
}, new Prisma.Decimal(0));

const getProductQuantities = (orders) => {
  const quantities = new Map();
  for (const order of orders) {
    for (const item of getOrderItems(order)) {
      const id = normalizeText(item.productId || item._id || item.id);
      const quantity = Number(item.quantity ?? item.qty ?? 1);
      if (!id || !Number.isInteger(quantity) || quantity <= 0) continue;
      quantities.set(id, (quantities.get(id) || 0) + quantity);
    }
  }
  return quantities;
};

const campaignMatchesOrders = (campaign, orders, customerTierName) => {
  if (!orders.length) return false;
  if (campaign.triggerType === "ORDER_VALUE") {
    return getAcceptedMerchandiseTotal(orders).greaterThanOrEqualTo(campaign.minimumSpend);
  }
  if (campaign.triggerType === "PRODUCT_PURCHASE") {
    const targetedIds = normalizeProductIds(campaign.productIds);
    const quantities = getProductQuantities(orders);
    return targetedIds.some((id) => (quantities.get(id) || 0) >= campaign.minimumProductQuantity);
  }
  return campaign.triggerType === "LOYALTY_TIER" &&
    normalizeTier(customerTierName) === normalizeTier(campaign.loyaltyTierName);
};

const getCampaignSnapshot = (campaign, customerTierName) => ({
  campaignName: campaign.name,
  description: campaign.description,
  terms: campaign.terms,
  triggerType: campaign.triggerType,
  minimumSpend: String(campaign.minimumSpend || 0),
  productIds: normalizeProductIds(campaign.productIds),
  minimumProductQuantity: campaign.minimumProductQuantity,
  loyaltyTierName: campaign.loyaltyTierName,
  customerTierAtPurchase: customerTierName || null,
  rewardMode: campaign.rewardMode,
  winProbabilityBps: campaign.winProbabilityBps,
  rewardTitle: campaign.rewardTitle,
  rewardDescription: campaign.rewardDescription,
  startsAt: campaign.startsAt.toISOString(),
  endsAt: campaign.endsAt.toISOString(),
  maxAwards: campaign.maxAwards,
});

const tryReserveVoucher = async (client, campaignId, eligibleAt) => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const voucher = await client.purchaseRewardVoucher.findFirst({
      where: {
        campaignId,
        status: "AVAILABLE",
        OR: [{ expiresAt: null }, { expiresAt: { gte: eligibleAt } }],
      },
      orderBy: [{ expiresAt: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    if (!voucher) return null;
    const claimed = await client.purchaseRewardVoucher.updateMany({
      where: {
        id: voucher.id,
        status: "AVAILABLE",
        OR: [{ expiresAt: null }, { expiresAt: { gte: eligibleAt } }],
      },
      data: { status: "RESERVED", assignedAt: new Date() },
    });
    if (claimed.count === 1) return voucher.id;
  }
  return null;
};

export const preparePurchaseRewardOutcomesForCheckout = async ({
  client = prisma,
  orders,
  customerTierName = "",
} = {}) => {
  if (!Array.isArray(orders) || orders.length === 0 || !orders[0]?.userId) return [];
  const eligibleAt = getOrderPurchaseDate(orders[0]);
  if (!eligibleAt) return [];
  const checkoutKey = getCheckoutKey(orders);
  if (!checkoutKey) throw fail("A stable checkout key is required for reward eligibility.", "PURCHASE_REWARD_CHECKOUT_KEY_REQUIRED", 500);
  const campaigns = await client.purchaseRewardCampaign.findMany({
    where: { isActive: true, startsAt: { lte: eligibleAt }, endsAt: { gt: eligibleAt } },
  });
  const prepared = [];
  for (const campaign of campaigns) {
    if (!campaignMatchesOrders(campaign, orders, customerTierName)) continue;
    const existing = await client.purchaseRewardOutcome.findUnique({
      where: { campaignId_checkoutKey: { campaignId: campaign.id, checkoutKey } },
      select: { id: true },
    });
    if (existing) continue;

    const snapshot = getCampaignSnapshot(campaign, customerTierName);
    let isWinner = campaign.rewardMode === "GUARANTEED" ||
      crypto.randomInt(10000) < Number(campaign.winProbabilityBps || 0);
    let reservedVoucherId = null;
    if (isWinner) {
      const capClaim = await client.purchaseRewardCampaign.updateMany({
        where: {
          id: campaign.id,
          isActive: true,
          OR: [
            { maxAwards: null },
            ...(campaign.maxAwards === null ? [] : [{ awardsReserved: { lt: campaign.maxAwards } }]),
          ],
        },
        data: { awardsReserved: { increment: 1 } },
      });
      if (capClaim.count !== 1) {
        isWinner = false;
      } else {
        reservedVoucherId = await tryReserveVoucher(client, campaign.id, eligibleAt);
        if (!reservedVoucherId) {
          await client.purchaseRewardCampaign.update({
            where: { id: campaign.id },
            data: {
              awardsReserved: { decrement: 1 },
              isActive: false,
            },
          });
          isWinner = false;
        }
      }
    }
    const outcome = await client.purchaseRewardOutcome.create({
      data: {
        campaignId: campaign.id,
        orderId: orders[0].id,
        checkoutKey,
        customerId: orders[0].userId,
        status: "PENDING_DELIVERY",
        isWinner,
        snapshot,
        qualifiedAt: eligibleAt,
      },
    });
    if (reservedVoucherId) {
      const linked = await client.purchaseRewardVoucher.updateMany({
        where: { id: reservedVoucherId, status: "RESERVED", assignedOutcomeId: null },
        data: { assignedOutcomeId: outcome.id },
      });
      if (linked.count !== 1) throw fail("Reserved reward code could not be linked to its order.", "PURCHASE_REWARD_VOUCHER_LINK_FAILED", 500);
      const available = await client.purchaseRewardVoucher.count({
        where: { campaignId: campaign.id, status: "AVAILABLE" },
      });
      if (available === 0) {
        await client.purchaseRewardCampaign.updateMany({
          where: { id: campaign.id, isActive: true },
          data: { isActive: false },
        });
      }
      const awardLimit = await client.purchaseRewardCampaign.findUnique({
        where: { id: campaign.id },
        select: { maxAwards: true, awardsReserved: true },
      });
      if (awardLimit?.maxAwards !== null && awardLimit?.awardsReserved >= awardLimit?.maxAwards) {
        await client.purchaseRewardCampaign.updateMany({
          where: { id: campaign.id, isActive: true },
          data: { isActive: false },
        });
      }
    }
    prepared.push(outcome);
  }
  return prepared;
};

const isOrderStillActive = (order) => !["cancelled", "returned"].includes(
  normalizeText(order.status).toLowerCase(),
);

const releaseReservedOutcome = async (client, outcome) => {
  if (!outcome.isWinner) return;
  const voucher = await client.purchaseRewardVoucher.findFirst({
    where: { assignedOutcomeId: outcome.id, status: "RESERVED" },
    select: { id: true },
  });
  if (voucher) {
    await client.purchaseRewardVoucher.updateMany({
      where: { id: voucher.id, status: "RESERVED" },
      data: { status: "AVAILABLE", assignedOutcomeId: null, assignedAt: null },
    });
    await client.purchaseRewardCampaign.updateMany({
      where: { id: outcome.campaignId, awardsReserved: { gt: 0 } },
      data: { awardsReserved: { decrement: 1 } },
    });
  }
};

export const reconcilePurchaseRewardsForOrderChange = async (client, orderId) => {
  const changedOrder = await client.order.findUnique({
    where: { id: orderId },
    select: { id: true, checkoutGroupId: true },
  });
  if (!changedOrder) return;
  const checkoutKey = changedOrder.checkoutGroupId || changedOrder.id;
  const groupOrders = changedOrder.checkoutGroupId
    ? await client.order.findMany({ where: { checkoutGroupId: changedOrder.checkoutGroupId } })
    : [await client.order.findUnique({ where: { id: changedOrder.id } })].filter(Boolean);
  const activeOrders = groupOrders.filter(isOrderStillActive);
  const outcomes = await client.purchaseRewardOutcome.findMany({
    where: { checkoutKey, status: { in: ["PENDING_DELIVERY", "ISSUED"] } },
  });
  for (const outcome of outcomes) {
    const snapshot = parseJsonObject(outcome.snapshot);
    if (!campaignMatchesOrders({
      triggerType: snapshot.triggerType,
      minimumSpend: new Prisma.Decimal(String(snapshot.minimumSpend || 0)),
      productIds: snapshot.productIds,
      minimumProductQuantity: Number(snapshot.minimumProductQuantity || 1),
      loyaltyTierName: snapshot.loyaltyTierName,
    }, activeOrders, snapshot.customerTierAtPurchase)) {
      if (outcome.status === "PENDING_DELIVERY") {
        await releaseReservedOutcome(client, outcome);
      } else if (outcome.isWinner) {
        await client.purchaseRewardVoucher.updateMany({
          where: { assignedOutcomeId: outcome.id, status: "ISSUED" },
          data: { status: "REVOKED" },
        });
      }
      await client.purchaseRewardOutcome.updateMany({
        where: { id: outcome.id, status: outcome.status },
        data: { status: "REVOKED", revokedAt: new Date(), resolvedAt: new Date() },
      });
    } else if (outcome.status === "PENDING_DELIVERY" && activeOrders.length &&
      !activeOrders.some((order) => order.id === outcome.orderId)) {
      await client.purchaseRewardOutcome.update({
        where: { id: outcome.id },
        data: { orderId: activeOrders[0].id },
      });
    }
  }
};

export const resolvePurchaseRewardOutcomesForOrder = async (client, orderId) => {
  const order = await client.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      checkoutGroupId: true,
      status: true,
      payment: true,
      orderType: true,
      directOrderType: true,
      amount: true,
    },
  });
  if (!order) return [];
  const checkoutKey = order.checkoutGroupId || order.id;
  const groupOrders = order.checkoutGroupId
    ? await client.order.findMany({ where: { checkoutGroupId: order.checkoutGroupId } })
    : [order];
  const activeOrders = groupOrders.filter(isOrderStillActive);
  if (activeOrders.length === 0) return [];
  for (const member of activeOrders) {
    if (String(member.status || "").toLowerCase() !== "delivered") return [];
    if (member.payment === true) continue;
    if (
      member.orderType === "DIRECT_DISTRIBUTOR" &&
      member.directOrderType === "HUB_VISIT" &&
      client.distributorCashEvent?.aggregate
    ) {
      const tender = await client.distributorCashEvent.aggregate({
        where: {
          orderId: member.id,
          eventType: HUB_SALE_TENDER_EVENT_TYPE,
          status: "RECORDED",
        },
        _sum: { amount: true },
      });
      const received = new Prisma.Decimal(String(tender._sum.amount || 0));
      const due = new Prisma.Decimal(String(member.amount || 0));
      if (received.greaterThanOrEqualTo(due)) continue;
    }
    return [];
  }

  const outcomes = await client.purchaseRewardOutcome.findMany({
    where: { checkoutKey, status: "PENDING_DELIVERY" },
  });
  const resolved = [];
  for (const outcome of outcomes) {
    if (outcome.isWinner) {
      const voucher = await client.purchaseRewardVoucher.findFirst({
        where: { assignedOutcomeId: outcome.id, status: "RESERVED" },
        select: { id: true },
      });
      if (!voucher) {
        throw fail("A winning reward is missing its reserved voucher code.", "PURCHASE_REWARD_VOUCHER_RESERVATION_MISSING", 500);
      }
      const claimed = await client.purchaseRewardVoucher.updateMany({
        where: { id: voucher.id, status: "RESERVED", assignedOutcomeId: outcome.id },
        data: { status: "ISSUED" },
      });
      if (claimed.count !== 1) {
        throw fail("The reserved reward code changed before it could be issued.", "PURCHASE_REWARD_VOUCHER_ISSUE_CONFLICT", 409);
      }
    }
    const result = await client.purchaseRewardOutcome.updateMany({
      where: { id: outcome.id, status: "PENDING_DELIVERY" },
      data: {
        status: outcome.isWinner ? "ISSUED" : "NO_WIN",
        resolvedAt: new Date(),
      },
    });
    if (result.count === 1) resolved.push(outcome.id);
  }
  return resolved;
};

export const getCustomerPurchaseRewards = async ({
  customerId,
  client = prisma,
} = {}) => {
  if (!customerId) throw fail("Customer identity is required.", "CUSTOMER_REQUIRED", 401);
  const outcomes = await client.purchaseRewardOutcome.findMany({
    where: { customerId, status: "ISSUED", isWinner: true },
    include: { voucher: { select: { encryptedCode: true, status: true } } },
    orderBy: [{ resolvedAt: "desc" }, { createdAt: "desc" }],
  });
  return outcomes.map((outcome) => {
    if (!outcome.voucher || outcome.voucher.status !== "ISSUED") {
      throw fail("An issued reward is missing its active voucher code.", "PURCHASE_REWARD_VOUCHER_ISSUED_MISSING", 500);
    }
    const snapshot = parseJsonObject(outcome.snapshot);
    return {
      id: outcome.id,
      status: outcome.status,
      rewardTitle: snapshot.rewardTitle,
      rewardDescription: snapshot.rewardDescription,
      campaignName: snapshot.campaignName,
      terms: snapshot.terms,
      resolvedAt: outcome.resolvedAt,
      code: decryptPurchaseRewardCode(outcome.voucher.encryptedCode),
    };
  });
};
