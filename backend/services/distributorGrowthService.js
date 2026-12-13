import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { recordSystemAudit } from "./auditService.js";
import { getLocationLookupData } from "./locationLookupService.js";

const fail = (message, statusCode = 400, code = "DISTRIBUTOR_GROWTH_ERROR") =>
  Object.assign(new Error(message), { statusCode, code });

const normalizeText = (value) => String(value || "").trim();

export const evaluateDistributorGrowth = async ({
  distributorId,
  lookbackDays = 90,
  client = prisma,
  now = new Date(),
  actorContext = {},
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  const from = new Date(now.getTime() - lookbackDays * 24 * 60 * 60 * 1000);

  const [
    distributor,
    assignments,
    pendingRemittances,
    openDiscrepancies,
  ] = await Promise.all([
    client.distributor.findUnique({
      where: { id: distributorId },
      select: {
        id: true,
        name: true,
        qualityRating: true,
        ratingCount: true,
        initialStockLimit: true,
        maximumStockLimit: true,
        isActive: true,
        status: true,
      },
    }),
    client.orderAssignment.findMany({
      where: { distributorId, assignedAt: { gte: from, lte: now } },
      select: { status: true, deliveredAt: true, returnedAt: true },
    }),
    client.distributorRemittanceBatch.count({
      where: { distributorId, status: "PENDING_REVIEW" },
    }),
    client.inventoryDiscrepancy.count({
      where: { distributorId, status: { in: ["OPEN", "UNDER_REVIEW"] } },
    }),
  ]);
  if (!distributor) throw fail("Distributor not found.", 404, "DISTRIBUTOR_NOT_FOUND");

  let stockUsage = 0;
  if (client.inventoryLocation?.findMany && client.inventoryBalance?.aggregate) {
    const locations = await client.inventoryLocation.findMany({
      where: { distributorId, kind: "DISTRIBUTOR", isActive: true },
      select: { id: true },
    });
    if (locations.length) {
      const usage = await client.inventoryBalance.aggregate({
        where: { locationId: { in: locations.map((location) => location.id) } },
        _sum: { quantityOnHand: true, reservedQuantity: true },
      });
      stockUsage = Number(usage._sum.quantityOnHand || 0) + Number(usage._sum.reservedQuantity || 0);
    }
  }

  const terminal = assignments.filter((assignment) =>
    ["delivered", "returned"].includes(String(assignment.status || "").toLowerCase())
  );
  const delivered = assignments.filter((assignment) =>
    String(assignment.status || "").toLowerCase() === "delivered" ||
    Boolean(assignment.deliveredAt)
  ).length;
  const returned = assignments.filter((assignment) =>
    String(assignment.status || "").toLowerCase() === "returned" ||
    Boolean(assignment.returnedAt)
  ).length;
  const completedOrReturned = delivered + returned;
  const successRate = terminal.length
    ? (delivered / terminal.length) * 100
    : completedOrReturned
      ? (delivered / completedOrReturned) * 100
      : 0;
  const returnRate = delivered + returned > 0 ? (returned / (delivered + returned)) * 100 : 0;
  const rating = Number(distributor.qualityRating || 0);

  const eligible = distributor.isActive &&
    distributor.status === "ACTIVE" &&
    delivered >= 30 &&
    successRate >= 95 &&
    returnRate <= 5 &&
    rating >= 4 &&
    pendingRemittances === 0 &&
    openDiscrepancies === 0;

  const metricsSnapshot = {
    lookbackDays,
    delivered,
    returned,
    successRate: Number(successRate.toFixed(2)),
    returnRate: Number(returnRate.toFixed(2)),
    qualityRating: rating,
    ratingCount: Number(distributor.ratingCount || 0),
    pendingRemittances,
    openDiscrepancies,
    stockUsage,
  };
  const recommendations = [];

  if (eligible) {
    const currentLimit = Number(distributor.maximumStockLimit || 0);
    const usageTarget = stockUsage > 0 ? stockUsage * 2 : Number(distributor.initialStockLimit || 0) * 2;
    const baseTarget = Math.max(currentLimit, usageTarget);
    const proposedLimit = baseTarget > 0
      ? Math.ceil(baseTarget / 25) * 25
      : 50;
    if (proposedLimit > currentLimit) {
      const monthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
      const idempotencyKey = `DISTRIBUTOR_GROWTH_STOCK_LIMIT:${distributorId}:${monthKey}`;
      const existing = await client.distributorGrowthRecommendation.findUnique({
        where: { idempotencyKey },
      });
      if (existing) recommendations.push(existing);
      else {
        const recommendation = await client.distributorGrowthRecommendation.create({
          data: {
            distributorId,
            recommendationType: "STOCK_LIMIT",
            status: "PENDING",
            currentValue: { maximumStockLimit: currentLimit },
            proposedValue: { maximumStockLimit: proposedLimit },
            metricsSnapshot,
            reason: `${delivered} deliveries in ${lookbackDays} days, ${successRate.toFixed(2)}% success, ${returnRate.toFixed(2)}% returns, rating ${rating.toFixed(2)}, no pending remittances or open discrepancies.`,
            idempotencyKey,
            expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
          },
        });
        recommendations.push(recommendation);
      }
    }

    const territoryKey = `DISTRIBUTOR_GROWTH_TERRITORY:${distributorId}:${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const territoryExisting = await client.distributorGrowthRecommendation.findUnique({
      where: { idempotencyKey: territoryKey },
    });
    if (territoryExisting) recommendations.push(territoryExisting);
    else {
      const territory = await client.distributorGrowthRecommendation.create({
        data: {
          distributorId,
          recommendationType: "TERRITORY",
          status: "PENDING",
          currentValue: { province: null, district: null },
          proposedValue: { province: null, district: null, action: "ADMIN_SELECT_VERIFIED_DISTRICT" },
          metricsSnapshot,
          reason: `Distributor meets growth thresholds; Admin may add one verified province/district with no geographic inference.`,
          idempotencyKey: territoryKey,
          expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
        },
      });
      recommendations.push(territory);
    }
  }

  return {
    eligible,
    metrics: metricsSnapshot,
    recommendations,
  };
};

export const listDistributorGrowthRecommendations = async ({
  distributorId = null,
  status = "PENDING",
  client = prisma,
} = {}) => client.distributorGrowthRecommendation.findMany({
  where: {
    ...(distributorId ? { distributorId } : {}),
    ...(status && status !== "all" ? { status } : {}),
  },
  orderBy: [{ createdAt: "desc" }],
  include: { distributor: { select: { id: true, name: true, maximumStockLimit: true, initialStockLimit: true } } },
});

export const reviewDistributorGrowthRecommendation = async ({
  recommendationId,
  distributorId,
  decision,
  province = null,
  district = null,
  maximumStockLimit = null,
  reviewNotes = null,
  adminAccountId,
  client = prisma,
  actorContext = {},
  now = new Date(),
} = {}) => {
  if (!recommendationId || !distributorId) throw fail("Distributor and recommendation IDs are required.");
  const normalizedDecision = normalizeText(decision).toUpperCase();
  if (!["APPROVE", "REJECT"].includes(normalizedDecision)) {
    throw fail("Decision must be APPROVE or REJECT.");
  }
  if (!normalizeText(adminAccountId)) throw fail("Admin account ID is required.", 400, "ADMIN_ACTOR_REQUIRED");

  return client.$transaction(async (tx) => {
    const recommendation = await tx.distributorGrowthRecommendation.findFirst({
      where: { id: recommendationId, distributorId },
    });
    if (!recommendation) throw fail("Growth recommendation not found.", 404, "GROWTH_RECOMMENDATION_NOT_FOUND");
    if (recommendation.status !== "PENDING") throw fail("This recommendation has already been reviewed.", 409, "GROWTH_RECOMMENDATION_CLOSED");
    if (recommendation.expiresAt && recommendation.expiresAt < now) throw fail("This recommendation has expired.", 409, "GROWTH_RECOMMENDATION_EXPIRED");

    if (normalizedDecision === "REJECT") {
      const rejected = await tx.distributorGrowthRecommendation.update({
        where: { id: recommendation.id },
        data: {
          status: "REJECTED",
          reviewedByAccountId: adminAccountId,
          reviewedAt: now,
          reviewNotes: normalizeText(reviewNotes).slice(0, 2000) || null,
        },
      });
      await recordSystemAudit({
        ...actorContext,
        actorId: adminAccountId,
        actorRole: "ADMIN",
        portalSource: "ADMIN",
      }, {
        action: "DISTRIBUTOR_GROWTH_RECOMMENDATION_REJECTED",
        entityType: "DistributorGrowthRecommendation",
        entityId: recommendation.id,
        beforeState: { status: "PENDING" },
        afterState: { status: "REJECTED" },
      }, { client: tx });
      return { success: true, recommendation: rejected };
    }

    if (recommendation.recommendationType === "STOCK_LIMIT") {
      const proposedLimit = Number(recommendation.proposedValue?.maximumStockLimit || 0);
      const finalLimit = maximumStockLimit === null ? proposedLimit : Number(maximumStockLimit);
      if (!Number.isSafeInteger(finalLimit) || finalLimit < 0) throw fail("Maximum stock limit must be a non-negative whole number.");
      const approved = await tx.distributor.update({
        where: { id: distributorId },
        data: {
          maximumStockLimit: finalLimit,
          stockLimitUpdatedAt: now,
          stockLimitUpdatedBy: adminAccountId,
        },
      });
      const updated = await tx.distributorGrowthRecommendation.update({
        where: { id: recommendation.id },
        data: {
          status: "APPROVED",
          proposedValue: { maximumStockLimit: finalLimit },
          reviewedByAccountId: adminAccountId,
          reviewedAt: now,
          effectiveAt: now,
          reviewNotes: normalizeText(reviewNotes).slice(0, 2000) || null,
        },
      });
      await recordSystemAudit({
        ...actorContext,
        actorId: adminAccountId,
        actorRole: "ADMIN",
        portalSource: "ADMIN",
      }, {
        action: "DISTRIBUTOR_STOCK_LIMIT_APPROVED",
        entityType: "Distributor",
        entityId: distributorId,
        beforeState: { maximumStockLimit: recommendation.currentValue?.maximumStockLimit || 0 },
        afterState: { maximumStockLimit: approved.maximumStockLimit },
      }, { client: tx });
      return { success: true, recommendation: updated, distributor: approved };
    }

    if (recommendation.recommendationType === "TERRITORY") {
      const normalizedProvince = normalizeText(province);
      const normalizedDistrict = normalizeText(district);
      if (!normalizedProvince || !normalizedDistrict) throw fail("Province and district are required to approve territory expansion.");
      const lookup = await getLocationLookupData({ province: normalizedProvince, district: normalizedDistrict }, tx);
      const exactProvinceName = lookup.provinces.find((entry) =>
        normalizeText(entry).toLocaleLowerCase() === normalizedProvince.toLocaleLowerCase()
      );
      const exactDistrict = lookup.districts.find((entry) =>
        normalizeText(entry.name).toLocaleLowerCase() === normalizedDistrict.toLocaleLowerCase() &&
        normalizeText(entry.province).toLocaleLowerCase() === normalizeText(exactProvinceName).toLocaleLowerCase()
      );
      if (!exactProvinceName || !exactDistrict) throw fail("Select a verified province and district.", 400, "INVALID_TERRITORY");
      await tx.distributorLocation.upsert({
        where: {
          distributorId_province_district: {
            distributorId,
            province: exactProvinceName,
            district: exactDistrict.name,
          },
        },
        create: { distributorId, province: exactProvinceName, district: exactDistrict.name, isActive: true },
        update: { isActive: true },
      });
      const updated = await tx.distributorGrowthRecommendation.update({
        where: { id: recommendation.id },
        data: {
          status: "APPROVED",
          proposedValue: { province: exactProvinceName, district: exactDistrict.name },
          reviewedByAccountId: adminAccountId,
          reviewedAt: now,
          effectiveAt: now,
          reviewNotes: normalizeText(reviewNotes).slice(0, 2000) || null,
        },
      });
      await recordSystemAudit({
        ...actorContext,
        actorId: adminAccountId,
        actorRole: "ADMIN",
        portalSource: "ADMIN",
      }, {
        action: "DISTRIBUTOR_TERRITORY_APPROVED",
        entityType: "Distributor",
        entityId: distributorId,
        beforeState: { province: null, district: null },
        afterState: { province: exactProvinceName, district: exactDistrict.name },
      }, { client: tx });
      return { success: true, recommendation: updated };
    }

    throw fail("Unsupported growth recommendation type.");
  }, { isolationLevel: "Serializable" });
};
