import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { getDistributorFinancialStatement } from "../services/distributorFinanceService.js";
import { getDistributorUnifiedSettlementPosition } from "../services/distributorCashSettlementService.js";
import { buildDistributorSettlementPositionReport } from "../services/distributorSettlementPositionReportingService.js";
import { resolveActiveRateCard } from "../services/distributorRateCardService.js";
import { getDistributorEarningReconciliationReport } from "../services/distributorEarningReconciliationReportService.js";
import { recordSystemAudit } from "../services/auditService.js";
import {
  evaluateDistributorGrowth,
  listDistributorGrowthRecommendations,
  reviewDistributorGrowthRecommendation,
} from "../services/distributorGrowthService.js";
import { getPagination, getPaginationMeta, paginatedResponse } from "../utils/pagination.js";
import { matchesPiiSearch } from "../utils/orderAdminSearch.js";

const sendError = (res, error, action) => {
  console.error(`${action} error:`, error);
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.statusCode ? error.message : "Unable to load distributor details.",
    ...(error.code ? { code: error.code } : {}),
  });
};

const distributorExists = async (distributorId) => {
  const distributor = await prisma.distributor.findUnique({
    where: { id: distributorId },
    select: { id: true },
  });
  return Boolean(distributor);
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

const defectivePieceCount = (items, { inspected, legacyDamaged = false } = {}) => {
  if (!inspected && !legacyDamaged) return null;
  const lines = Array.isArray(items) ? items : [];
  const hasCondition = lines.some((item) => String(item?.condition || "").trim());
  if (!hasCondition && !legacyDamaged) return 0;
  return lines.reduce((total, item) => {
    const quantity = Math.max(0, Number(item?.quantity || item?.qty || 0));
    const condition = String(item?.condition || "").trim().toUpperCase();
    return total + (["DAMAGED", "DEFECTIVE", "WRITTEN_OFF_DAMAGED"].includes(condition) ||
      (!hasCondition && legacyDamaged) ? quantity : 0);
  }, 0);
};

export const getAdminDistributorHubSales = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const distributorId = req.params.id;
    if (!(await distributorExists(distributorId))) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }

    const where = {
      distributorId,
      orderType: "DIRECT_DISTRIBUTOR",
      directOrderType: { in: ["HUB_VISIT", "PHONE_ORDER"] },
    };
    const [orders, total] = await prisma.$transaction([
      prisma.order.findMany({
        where,
        orderBy: [{ date: "desc" }, { id: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
        select: {
          id: true,
          orderReference: true,
          userId: true,
          items: true,
          amount: true,
          deliveryFee: true,
          address: true,
          status: true,
          paymentMethod: true,
          payment: true,
          date: true,
          orderType: true,
          directOrderType: true,
          directNotes: true,
          loyaltyDiscount: true,
          salesInvoices: {
            orderBy: [{ taxPoint: "desc" }, { createdAt: "desc" }],
            take: 1,
            select: {
              id: true,
              documentNumber: true,
              invoiceNumber: true,
              documentType: true,
              issueChannel: true,
              status: true,
              taxStatus: true,
              billMedium: true,
              vatRate: true,
              taxableAmount: true,
              vatAmount: true,
              totalAmount: true,
              issueDate: true,
              providerStatus: true,
              externalProvider: true,
              externalReference: true,
              adjustments: {
                orderBy: { occurredAt: "desc" },
                select: {
                  id: true,
                  adjustmentType: true,
                  status: true,
                  amount: true,
                  vatAmount: true,
                  internalReference: true,
                  externalDocumentNumber: true,
                  occurredAt: true,
                },
              },
            },
          },
          distributorCashEvents: {
            orderBy: { occurredAt: "desc" },
            select: {
              id: true,
              eventType: true,
              amount: true,
              expectedAmount: true,
              status: true,
              paymentMethod: true,
              externalReference: true,
              notes: true,
              occurredAt: true,
              verifiedAt: true,
            },
          },
          serializedUnitSales: {
            orderBy: { soldAt: "asc" },
            select: {
              id: true,
              soldAt: true,
              exchangeRequestId: true,
              inventoryUnit: {
                select: {
                  id: true,
                  unitCode: true,
                  inventorySku: {
                    select: {
                      skuCode: true,
                      size: true,
                      color: true,
                      product: { select: { id: true, name: true } },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      prisma.order.count({ where }),
    ]);

    const orderIds = orders.map(({ id }) => id);
    const [returns, exchanges, customerProfiles] = orderIds.length
      ? await Promise.all([
          prisma.customerReturn.findMany({
            where: { orderId: { in: orderIds } },
            orderBy: [{ returnDate: "desc" }, { createdAt: "desc" }],
            include: {
              events: { orderBy: { occurredAt: "asc" } },
              distributorCashEvents: {
                orderBy: { occurredAt: "desc" },
                select: {
                  id: true,
                  eventType: true,
                  amount: true,
                  expectedAmount: true,
                  status: true,
                  paymentMethod: true,
                  externalReference: true,
                  notes: true,
                  occurredAt: true,
                  verifiedAt: true,
                },
              },
              ncmAttempts: {
                orderBy: [{ operation: "asc" }, { attemptNumber: "asc" }],
                select: {
                  id: true,
                  operation: true,
                  attemptNumber: true,
                  result: true,
                  httpStatus: true,
                  errorCode: true,
                  errorMessage: true,
                  startedAt: true,
                  finishedAt: true,
                },
              },
              ncmStatusHistory: {
                orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }],
                select: {
                  id: true,
                  ncmOrderId: true,
                  leg: true,
                  source: true,
                  status: true,
                  event: true,
                  occurredAt: true,
                },
              },
            },
          }),
          prisma.orderExchangeRequest.findMany({
            where: { orderId: { in: orderIds } },
            orderBy: [{ createdAt: "desc" }, { updatedAt: "desc" }],
            include: {
              customer: { select: { id: true, name: true, firstName: true, lastName: true, phone: true, email: true } },
              events: { orderBy: { occurredAt: "asc" } },
              distributorCashEvents: {
                orderBy: { occurredAt: "desc" },
                select: {
                  id: true,
                  eventType: true,
                  amount: true,
                  expectedAmount: true,
                  status: true,
                  paymentMethod: true,
                  externalReference: true,
                  notes: true,
                  occurredAt: true,
                  verifiedAt: true,
                },
              },
              ncmAttempts: {
                orderBy: [{ operation: "asc" }, { attemptNumber: "asc" }],
                select: {
                  id: true,
                  operation: true,
                  attemptNumber: true,
                  result: true,
                  httpStatus: true,
                  errorCode: true,
                  errorMessage: true,
                  startedAt: true,
                  finishedAt: true,
                },
              },
              ncmStatusHistory: {
                orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }],
                select: {
                  id: true,
                  ncmOrderId: true,
                  leg: true,
                  source: true,
                  status: true,
                  event: true,
                  occurredAt: true,
                },
              },
            },
          }),
          prisma.user.findMany({
            where: {
              id: {
                in: [...new Set(orders.map((order) => order.userId))]
                  .filter((userId) => userId && !String(userId).startsWith("GUEST_")),
              },
            },
            select: { id: true, name: true, firstName: true, lastName: true, phone: true, email: true },
          }),
        ])
      : [[], [], []];

    const profilesById = new Map(customerProfiles.map((profile) => [profile.id, profile]));
    const returnsByOrder = new Map();
    for (const record of returns) {
      const current = returnsByOrder.get(record.orderId) || [];
      current.push({
        ...record,
        defectivePieceCount: defectivePieceCount(record.items, {
          inspected: Boolean(record.inspectedAt || record.inspectionResult),
          legacyDamaged: record.inventoryAction === "WRITTEN_OFF_DAMAGED",
        }),
      });
      returnsByOrder.set(record.orderId, current);
    }
    const exchangesByOrder = new Map();
    for (const record of exchanges) {
      const current = exchangesByOrder.get(record.orderId) || [];
      current.push({
        ...record,
        defectivePieceCount: defectivePieceCount(record.items, {
          inspected: Boolean(record.inspectedAt),
          legacyDamaged: String(record.inspectionResult || "").toUpperCase() === "DAMAGED",
        }),
      });
      exchangesByOrder.set(record.orderId, current);
    }

    const sales = orders.map((order) => {
      const address = parseJsonObject(order.address);
      const profile = profilesById.get(order.userId);
      const addressName = [
        address.firstName || "",
        address.lastName || "",
      ].filter(Boolean).join(" ").trim();
      const profileName = [
        profile?.firstName || "",
        profile?.lastName || "",
      ].filter(Boolean).join(" ").trim();
      const customer = {
        name: String(
          address.name || address.fullName || addressName ||
          profileName || profile?.name || "",
        ).trim() || null,
        phone: String(address.phone || address.mobile || profile?.phone || "").trim() || null,
        email: String(address.email || profile?.email || "").trim() || null,
        street: address.street || address.address || null,
        city: address.city || null,
        district: address.district || null,
        province: address.province || null,
      };
      return {
        ...order,
        date: String(order.date),
        address,
        items: Array.isArray(order.items) ? order.items : [],
        customer,
        returns: (returnsByOrder.get(order.id) || []).map((record) => ({
          ...record,
          customer: {
            ...customer,
            name: record.customerName || customer.name,
            phone: record.customerPhone || customer.phone,
          },
        })),
        exchanges: (exchangesByOrder.get(order.id) || []).map((record) => ({
          ...record,
          customer: {
            ...customer,
            name: record.customer?.name || record.customerName || customer.name,
            phone: record.customer?.phone || record.customerPhone || customer.phone,
            email: record.customer?.email || customer.email,
          },
        })),
      };
    });

    return res.json(paginatedResponse("sales", sales, pagination, total));
  } catch (error) {
    return sendError(res, error, "getAdminDistributorHubSales");
  }
};

export const getAdminDistributorGrowthRecommendations = async (req, res) => {
  try {
    const recommendations = await listDistributorGrowthRecommendations({
      distributorId: req.params.id,
      status: req.query.status || "PENDING",
    });
    return res.json({ success: true, recommendations });
  } catch (error) {
    return sendError(res, error, "getAdminDistributorGrowthRecommendations");
  }
};

export const evaluateAdminDistributorGrowth = async (req, res) => {
  try {
    const result = await evaluateDistributorGrowth({
      distributorId: req.params.id,
      lookbackDays: req.query.lookbackDays ? Number(req.query.lookbackDays) : 90,
      actorContext: {
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
        correlationId: req.correlationId || null,
      },
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, error, "evaluateAdminDistributorGrowth");
  }
};

export const reviewAdminDistributorGrowthRecommendation = async (req, res) => {
  try {
    const result = await reviewDistributorGrowthRecommendation({
      recommendationId: req.params.recommendationId,
      distributorId: req.params.id,
      decision: req.body?.decision,
      province: req.body?.province,
      district: req.body?.district,
      maximumStockLimit: req.body?.maximumStockLimit,
      reviewNotes: req.body?.reviewNotes,
      adminAccountId: req.auth?.accountId || req.auth?.userId || req.adminId || null,
      actorContext: {
        ipAddress: req.ip || null,
        userAgent: req.headers["user-agent"] || null,
        correlationId: req.correlationId || null,
      },
    });
    return res.json(result);
  } catch (error) {
    return sendError(res, error, "reviewAdminDistributorGrowthRecommendation");
  }
};

export const listAdminDistributors = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const query = String(req.query.q || "").trim().slice(0, 120);
    if (query.length < 2) {
      return res.json(paginatedResponse("distributors", [], pagination, 0));
    }
    const distributorRows = await prisma.distributor.findMany({
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      ...(query ? {} : { skip: pagination.skip, take: pagination.limit }),
      select: {
        id: true,
        accountId: true,
        name: true,
        phone: true,
        address: true,
        city: true,
        province: true,
        district: true,
        status: true,
        isActive: true,
        qualityRating: true,
        createdAt: true,
        updatedAt: true,
        account: { select: { email: true, lastLoginAt: true } },
        assignments: {
          take: 1,
          orderBy: [{ assignedAt: "desc" }],
          select: { assignedAt: true },
        },
        _count: { select: { assignments: true, destinationTransfers: true } },
      },
    });
    const matchingRows = query
      ? distributorRows.filter((distributor) => matchesPiiSearch([
          distributor.name,
          distributor.phone,
          distributor.city,
          distributor.district,
          distributor.account?.email,
        ], query))
      : distributorRows;
    const distributors = query
      ? matchingRows.slice(pagination.skip, pagination.skip + pagination.limit)
      : matchingRows;
    const total = query ? matchingRows.length : await prisma.distributor.count();

    return res.json(paginatedResponse("distributors", distributors, pagination, total));
  } catch (error) {
    return sendError(res, error, "listAdminDistributors");
  }
};

export const getAdminDistributorSettlementPositions = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const query = String(req.query.q || "").trim().slice(0, 120);
    const distributorRows = await prisma.distributor.findMany({
      orderBy: [{ id: "asc" }],
      select: {
        id: true,
        name: true,
        phone: true,
        city: true,
        district: true,
        province: true,
        status: true,
      },
    });
    const distributors = distributorRows.filter((distributor) => matchesPiiSearch([
      distributor.name,
      distributor.phone,
      distributor.city,
      distributor.district,
      distributor.province,
    ], query)).sort((left, right) =>
      left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
    );

    if (!distributors.length) {
      return res.json({
        success: true,
        distributors: [],
        data: [],
        totals: {
          distributorCount: 0,
          outstandingReceivable: "0.00",
          outstandingPayable: "0.00",
          companyCollects: "0.00",
          companyPays: "0.00",
          pendingRemittance: "0.00",
          legacyLogisticsPayable: "0.00",
        },
        pagination: getPaginationMeta({ ...pagination, total: 0 }),
      });
    }

    const distributorIds = distributors.map(({ id }) => id);
    const parties = await prisma.accountingParty.findMany({
      where: { partyType: "DISTRIBUTOR", sourceEntityId: { in: distributorIds } },
      select: { id: true, sourceEntityId: true },
    });
    const [documents, returns, exchanges, pendingRemittances] = await Promise.all([
      parties.length
        ? prisma.accountingDocument.findMany({
            where: {
              partyId: { in: parties.map(({ id }) => id) },
              currency: "NPR",
              status: { in: ["OPEN", "PARTIALLY_PAID"] },
              remainingAmount: { gt: 0 },
            },
            select: { partyId: true, side: true, remainingAmount: true },
          })
        : Promise.resolve([]),
      prisma.customerReturn.findMany({
        where: { distributorId: { in: distributorIds }, deliveryRoute: "DISTRIBUTOR" },
        select: { id: true, distributorId: true },
      }),
      prisma.orderExchangeRequest.findMany({
        where: { distributorId: { in: distributorIds }, deliveryRoute: "DISTRIBUTOR" },
        select: { id: true, distributorId: true },
      }),
      prisma.distributorRemittanceBatch.groupBy({
        by: ["distributorId"],
        where: { distributorId: { in: distributorIds }, status: "PENDING_REVIEW" },
        _sum: { amount: true },
      }),
    ]);

    const legacyReferences = [...returns.map(({ id }) => id), ...exchanges.map(({ id }) => id)];
    const legacyPayables = legacyReferences.length
      ? await prisma.accountPayable.findMany({
          where: {
            referenceType: { in: ["RETURN_LOGISTICS_SETTLEMENT", "EXCHANGE_LOGISTICS_SETTLEMENT"] },
            referenceId: { in: legacyReferences },
            status: { in: ["UNPAID", "PARTIALLY_PAID"] },
            remainingBalance: { gt: 0 },
          },
          select: { referenceType: true, referenceId: true, remainingBalance: true },
        })
      : [];

    const positionReport = buildDistributorSettlementPositionReport({
      distributors,
      parties,
      documents,
      returns,
      exchanges,
      legacyPayables,
      pendingRemittances: pendingRemittances.map((batch) => ({
        distributorId: batch.distributorId,
        amount: batch._sum.amount,
      })),
    });
    const allRows = positionReport.rows;
    const pageRows = allRows.slice(pagination.skip, pagination.skip + pagination.limit);

    return res.json({
      success: true,
      distributors: pageRows,
      data: pageRows,
      totals: positionReport.totals,
      pagination: getPaginationMeta({ ...pagination, total: allRows.length }),
    });
  } catch (error) {
    return sendError(res, error, "getAdminDistributorSettlementPositions");
  }
};

export const getAdminDistributorProfile = async (req, res) => {
  try {
    const distributor = await prisma.distributor.findUnique({
      where: { id: req.params.id },
      include: {
        account: {
          select: {
            id: true,
            email: true,
            phone: true,
            status: true,
            createdAt: true,
            lastLoginAt: true,
            manufacturerProfile: { select: { id: true, name: true } },
          },
        },
        locations: {
          where: { isActive: true },
          orderBy: [{ province: "asc" }, { district: "asc" }],
          select: { id: true, province: true, district: true, isActive: true },
        },
        growthRecommendations: {
          orderBy: [{ createdAt: "desc" }],
          take: 10,
          select: {
            id: true,
            recommendationType: true,
            status: true,
            currentValue: true,
            proposedValue: true,
            metricsSnapshot: true,
            reason: true,
            reviewedAt: true,
            effectiveAt: true,
            expiresAt: true,
            reviewNotes: true,
            createdAt: true,
          },
        },
        deposits: {
          orderBy: [{ createdAt: "desc" }],
          take: 10,
          select: {
            id: true,
            status: true,
            requiredAmount: true,
            heldAmount: true,
            refundedAmount: true,
            financialAccountId: true,
            receiptReference: true,
            refundReference: true,
            receivedAt: true,
            heldAt: true,
            refundedAt: true,
            notes: true,
          },
        },
        salaryPlans: {
          orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
          take: 10,
          select: {
            id: true,
            periodType: true,
            monthlyAmount: true,
            status: true,
            effectiveFrom: true,
            effectiveUntil: true,
            notes: true,
            createdAt: true,
          },
        },
        deliveryChargeNegotiations: {
          orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
          take: 10,
          select: {
            id: true,
            productId: true,
            deliveryCharge: true,
            returnCharge: true,
            stockTransferCharge: true,
            counterSaleCharge: true,
            commissionRate: true,
            commissionBasis: true,
            bonusRate: true,
            incentiveRate: true,
            vatRate: true,
            status: true,
            effectiveFrom: true,
            effectiveUntil: true,
            createdAt: true,
          },
        },
      },
    });
    if (!distributor) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }
    return res.json({ success: true, distributor });
  } catch (error) {
    return sendError(res, error, "getAdminDistributorProfile");
  }
};

export const getAdminDistributorStockSourceAccess = async (req, res) => {
  try {
    const [distributor, manufacturers] = await Promise.all([
      prisma.distributor.findUnique({
        where: { id: req.params.id },
        select: {
          id: true,
          name: true,
          allowAdminHubStockRequests: true,
          manufacturerStockAccesses: { select: { manufacturerId: true } },
        },
      }),
      prisma.manufacturer.findMany({
        orderBy: [{ name: "asc" }, { id: "asc" }],
        select: { id: true, name: true, city: true, isActive: true },
      }),
    ]);
    if (!distributor) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }

    return res.json({
      success: true,
      distributor: { id: distributor.id, name: distributor.name },
      manufacturers,
      access: {
        manufacturerIds: distributor.manufacturerStockAccesses.map(({ manufacturerId }) => manufacturerId),
        allowAdminHubStockRequests: distributor.allowAdminHubStockRequests,
      },
    });
  } catch (error) {
    return sendError(res, error, "getAdminDistributorStockSourceAccess");
  }
};

export const updateAdminDistributorStockSourceAccess = async (req, res) => {
  try {
    const manufacturerIds = req.body?.manufacturerIds;
    const allowAdminHubStockRequests = req.body?.allowAdminHubStockRequests;
    if (
      !Array.isArray(manufacturerIds) ||
      manufacturerIds.length > 5000 ||
      manufacturerIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 191) ||
      typeof allowAdminHubStockRequests !== "boolean"
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_STOCK_SOURCE_ACCESS",
        message: "Select valid manufacturer sources and specify whether Admin Hub requests are allowed.",
      });
    }
    const normalizedManufacturerIds = manufacturerIds.map((id) => id.trim()).sort();
    if (new Set(normalizedManufacturerIds).size !== normalizedManufacturerIds.length) {
      return res.status(400).json({
        success: false,
        code: "DUPLICATE_MANUFACTURER_SOURCE",
        message: "A manufacturer source cannot be selected more than once.",
      });
    }
    const distributorId = req.params.id;
    const access = await prisma.$transaction(async (tx) => {
      const distributor = await tx.distributor.findUnique({
        where: { id: distributorId },
        select: {
          id: true,
          allowAdminHubStockRequests: true,
          manufacturerStockAccesses: { select: { manufacturerId: true } },
        },
      });
      if (!distributor) {
        throw Object.assign(new Error("Distributor profile not found."), { statusCode: 404 });
      }

      const validManufacturers = normalizedManufacturerIds.length
        ? await tx.manufacturer.findMany({
            where: { id: { in: normalizedManufacturerIds } },
            select: { id: true },
          })
        : [];
      if (validManufacturers.length !== normalizedManufacturerIds.length) {
        throw Object.assign(new Error("One or more selected manufacturers do not exist."), {
          statusCode: 400,
          code: "INVALID_MANUFACTURER_SOURCE",
        });
      }

      const previousManufacturerIds = distributor.manufacturerStockAccesses
        .map(({ manufacturerId }) => manufacturerId)
        .sort();
      const changed = distributor.allowAdminHubStockRequests !== allowAdminHubStockRequests ||
        previousManufacturerIds.length !== normalizedManufacturerIds.length ||
        previousManufacturerIds.some((id, index) => id !== normalizedManufacturerIds[index]);

      if (changed) {
        await tx.distributorManufacturerStockAccess.deleteMany({ where: { distributorId } });
        if (normalizedManufacturerIds.length) {
          await tx.distributorManufacturerStockAccess.createMany({
            data: normalizedManufacturerIds.map((manufacturerId) => ({
              distributorId,
              manufacturerId,
              grantedByAccountId: req.auth?.accountId || null,
            })),
          });
        }
        await tx.distributor.update({
          where: { id: distributorId },
          data: { allowAdminHubStockRequests },
        });
        await recordSystemAudit({
          actorId: req.auth?.accountId || null,
          actorRole: "ADMIN",
          portalSource: "ADMIN",
          ipAddress: req.ip || null,
          userAgent: req.headers["user-agent"] || null,
          correlationId: req.correlationId || null,
        }, {
          action: "DISTRIBUTOR_STOCK_SOURCE_ACCESS_UPDATED",
          entityType: "Distributor",
          entityId: distributorId,
          beforeState: {
            manufacturerIds: previousManufacturerIds,
            allowAdminHubStockRequests: distributor.allowAdminHubStockRequests,
          },
          afterState: {
            manufacturerIds: normalizedManufacturerIds,
            allowAdminHubStockRequests,
          },
        }, { client: tx });
      }

      return {
        manufacturerIds: normalizedManufacturerIds,
        allowAdminHubStockRequests,
      };
    }, { isolationLevel: "Serializable" });

    return res.json({
      success: true,
      message: "Distributor stock source access updated.",
      access,
    });
  } catch (error) {
    return sendError(res, error, "updateAdminDistributorStockSourceAccess");
  }
};

export const getAdminDistributorLoginHistory = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const distributor = await prisma.distributor.findUnique({
      where: { id: req.params.id },
      select: { accountId: true },
    });
    if (!distributor) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }
    if (!distributor.accountId) {
      return res.json(paginatedResponse("logins", [], pagination, 0));
    }

    const where = {
      accountId: distributor.accountId,
      action: { in: ["LOGIN_SUCCESS", "LOGIN_FAILED", "LOGIN_BLOCKED", "LOGIN_REJECTED"] },
    };
    const [logins, total] = await prisma.$transaction([
      prisma.authAuditLog.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
        select: {
          id: true,
          action: true,
          role: true,
          portal: true,
          status: true,
          failureReason: true,
          ipAddress: true,
          userAgent: true,
          createdAt: true,
        },
      }),
      prisma.authAuditLog.count({ where }),
    ]);
    return res.json(paginatedResponse("logins", logins, pagination, total));
  } catch (error) {
    return sendError(res, error, "getAdminDistributorLoginHistory");
  }
};

export const getAdminDistributorInventory = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const distributorId = req.params.id;
    if (!(await distributorExists(distributorId))) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }
    const [locations, defectiveStock] = await Promise.all([
      prisma.inventoryLocation.findMany({
        where: { distributorId, kind: "DISTRIBUTOR", inventoryOwner: "PLATFORM", isActive: true },
        select: { id: true },
      }),
      prisma.inventoryBalance.aggregate({
        where: {
          location: {
            distributorId,
            kind: "DAMAGED",
            inventoryOwner: "PLATFORM",
            isActive: true,
          },
        },
        _sum: { quantityOnHand: true },
      }),
    ]);
    const defectivePieces = Number(defectiveStock._sum.quantityOnHand || 0);
    const locationIds = locations.map(({ id }) => id);
    if (locationIds.length === 0) {
      return res.json({
        ...paginatedResponse("inventory", [], pagination, 0),
        totals: {
          unitsOnHand: 0,
          availableUnits: 0,
          defectivePieces,
          estimatedRetailValue: 0,
          estimatedCostValue: 0,
        },
      });
    }

    const where = {
      locationId: { in: locationIds },
      inventorySku: { isActive: true, product: { published: true } },
    };
    const [balances, total, totals] = await Promise.all([
      prisma.inventoryBalance.findMany({
        where,
        orderBy: [
          { inventorySku: { product: { name: "asc" } } },
          { inventorySku: { size: "asc" } },
          { inventorySku: { color: "asc" } },
        ],
        skip: pagination.skip,
        take: pagination.limit,
        include: {
          inventorySku: {
            include: {
              product: {
                select: { id: true, name: true, image: true, price: true, costPrice: true },
              },
            },
          },
        },
      }),
      prisma.inventoryBalance.count({ where }),
      prisma.$queryRaw(Prisma.sql`
        SELECT
          COALESCE(SUM(b.quantityOnHand), 0) AS unitsOnHand,
          COALESCE(SUM(GREATEST(b.quantityOnHand - b.reservedQuantity, 0)), 0) AS availableUnits,
          COALESCE(SUM(b.quantityOnHand * p.price), 0) AS estimatedRetailValue,
          COALESCE(SUM(b.quantityOnHand * p.costPrice), 0) AS estimatedCostValue
        FROM InventoryBalance b
        INNER JOIN InventoryLocation l ON l.id = b.locationId
        INNER JOIN InventorySku s ON s.id = b.inventorySkuId
        INNER JOIN Product p ON p.id = s.productId
        WHERE l.distributorId = ${distributorId}
          AND l.kind = 'DISTRIBUTOR'
          AND l.inventoryOwner = 'PLATFORM'
          AND l.isActive = 1
          AND s.isActive = 1
          AND p.published = 1
      `),
    ]);

    const inventory = balances.map((balance) => {
      const quantity = balance.quantityOnHand;
      const product = balance.inventorySku.product;
      return {
        inventorySkuId: balance.inventorySkuId,
        productId: balance.inventorySku.productId,
        productName: product.name,
        product,
        size: balance.inventorySku.size,
        color: balance.inventorySku.color,
        quantity,
        reservedQty: balance.reservedQuantity,
        availableQty: Math.max(0, quantity - balance.reservedQuantity),
        estimatedRetailValue: Number((quantity * product.price).toFixed(2)),
        estimatedCostValue: Number((quantity * product.costPrice).toFixed(2)),
        valuationBasis: "CURRENT_PRODUCT_PRICES",
      };
    });
    const totalsRow = totals[0] || {};
    return res.json({
      ...paginatedResponse("inventory", inventory, pagination, total),
      totals: {
        unitsOnHand: Number(totalsRow.unitsOnHand || 0),
        availableUnits: Number(totalsRow.availableUnits || 0),
        defectivePieces,
        estimatedRetailValue: Number(Number(totalsRow.estimatedRetailValue || 0).toFixed(2)),
        estimatedCostValue: Number(Number(totalsRow.estimatedCostValue || 0).toFixed(2)),
        valuationBasis: "CURRENT_PRODUCT_PRICES",
      },
    });
  } catch (error) {
    return sendError(res, error, "getAdminDistributorInventory");
  }
};

export const getAdminDistributorReturns = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    if (!(await distributorExists(req.params.id))) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }
    const where = { distributorId: req.params.id };
    const [returns, total] = await prisma.$transaction([
      prisma.customerReturn.findMany({
        where,
        orderBy: [{ returnDate: "desc" }, { createdAt: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
        include: {
          events: {
            orderBy: { occurredAt: "desc" },
            take: 5,
          },
        },
      }),
      prisma.customerReturn.count({ where }),
    ]);
    return res.json(paginatedResponse("returns", returns, pagination, total));
  } catch (error) {
    return sendError(res, error, "getAdminDistributorReturns");
  }
};

export const getAdminDistributorExchanges = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    if (!(await distributorExists(req.params.id))) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }
    const where = { distributorId: req.params.id };
    const [exchanges, total] = await prisma.$transaction([
      prisma.orderExchangeRequest.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { updatedAt: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
        include: {
          customer: { select: { id: true, name: true, phone: true, email: true } },
          order: { select: { id: true, orderReference: true, date: true, status: true, amount: true, paymentMethod: true, payment: true } },
          events: {
            orderBy: { occurredAt: "desc" },
            take: 5,
          },
        },
      }),
      prisma.orderExchangeRequest.count({ where }),
    ]);
    const serializedExchanges = exchanges.map((exchange) => ({
      ...exchange,
      order: exchange.order ? { ...exchange.order, date: String(exchange.order.date) } : null,
    }));
    return res.json(paginatedResponse("exchanges", serializedExchanges, pagination, total));
  } catch (error) {
    return sendError(res, error, "getAdminDistributorExchanges");
  }
};

export const getAdminDistributorFinance = async (req, res) => {
  try {
    const [statement, fullSettlementPosition] = await Promise.all([
      getDistributorFinancialStatement({
        distributorId: req.params.id,
        withVat: req.query.withVat !== "false",
        startDate: req.query.startDate || null,
        endDate: req.query.endDate || null,
      }),
      getDistributorUnifiedSettlementPosition({ distributorId: req.params.id }),
    ]);
    const { receivableDocuments, payableDocuments, ...settlementPosition } = fullSettlementPosition;
    return res.json({
      success: true,
      distributor: statement.distributor,
      rateCard: statement.rateCard,
      vatMode: statement.vatMode,
      summary: statement.summary,
      settlementPosition,
    });
  } catch (error) {
    return sendError(res, error, "getAdminDistributorFinance");
  }
};

export const getAdminDistributorEarningReconciliationReport = async (req, res) => {
  try {
    const distributorId = req.params.id;
    if (!(await distributorExists(distributorId))) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }
    const report = await getDistributorEarningReconciliationReport({
      distributorId,
      limit: req.query.limit ? Number(req.query.limit) : 1000,
    });
    return res.json({ success: true, report });
  } catch (error) {
    return sendError(res, error, "getAdminDistributorEarningReconciliationReport");
  }
};

export const getAdminDistributorFinanceTransactions = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const distributorId = req.params.id;
    if (!(await distributorExists(distributorId))) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }

    const [rateCard, deliveryCountRows, deliveryAttemptCount, returns, settlements, ncmTransferEarnings, counterSaleEarnings, rows] = await Promise.all([
      resolveActiveRateCard({ distributorId }),
      prisma.$queryRaw(Prisma.sql`
        SELECT COUNT(*) AS total
        FROM OrderAssignment a
        LEFT JOIN \`Order\` o ON o.id = a.orderId
        WHERE a.distributorId = ${distributorId}
          AND a.status IN ('delivered', 'Delivered', 'partially_delivered', 'Partially Delivered')
          AND (o.id IS NULL OR NOT (o.orderType = 'DIRECT_DISTRIBUTOR' AND o.directOrderType = 'HUB_VISIT'))
          AND NOT EXISTS (
            SELECT 1 FROM DistributorServiceEarning e
            WHERE e.assignmentId = a.id AND e.serviceType = 'DELIVERY'
              AND JSON_EXTRACT(e.snapshot, '$.fulfillmentAttemptId') IS NOT NULL
          )
      `),
      prisma.distributorDeliveryFulfillmentAttempt?.count
        ? prisma.distributorDeliveryFulfillmentAttempt.count({ where: { assignment: { distributorId } } })
        : Promise.resolve(0),
      prisma.orderAssignment.count({ where: { distributorId, status: { in: ["returned", "Returned"] } } }),
      prisma.distributorSettlementRequest.count({ where: { distributorId } }),
      prisma.distributorServiceEarning.count({ where: { distributorId, serviceType: { in: ["NCM_TRANSFER", "STOCK_TRANSFER"] } } }),
      prisma.distributorServiceEarning.count({ where: { distributorId, serviceType: { in: ["COUNTER_SALE", "COUNTER_SALE_REVERSAL"] } } }),
      prisma.$queryRaw(Prisma.sql`
        SELECT *
        FROM (
          SELECT
            'DELIVERY' AS transactionType,
            a.id AS sourceId,
            a.orderId AS referenceId,
            COALESCE(a.deliveredAt, a.assignedAt) AS transactionDate,
            COALESCE(o.amount, 0) AS orderAmount,
            COALESCE(o.paymentMethod, 'COD') AS paymentMethod,
            0 AS settlementAmount,
            NULL AS status,
            NULL AS notes,
            NULL AS financialAccountId
          FROM OrderAssignment a
          LEFT JOIN \`Order\` o ON o.id = a.orderId
          WHERE a.distributorId = ${distributorId}
            AND a.status IN ('delivered', 'Delivered', 'partially_delivered', 'Partially Delivered')
            AND (o.id IS NULL OR NOT (o.orderType = 'DIRECT_DISTRIBUTOR' AND o.directOrderType = 'HUB_VISIT'))
            AND NOT EXISTS (
              SELECT 1 FROM DistributorServiceEarning e
              WHERE e.assignmentId = a.id AND e.serviceType = 'DELIVERY'
                AND JSON_EXTRACT(e.snapshot, '$.fulfillmentAttemptId') IS NOT NULL
            )
          UNION ALL
          SELECT
            'DELIVERY_ATTEMPT' AS transactionType,
            e.id AS sourceId,
            e.orderId AS referenceId,
            e.effectiveAt AS transactionDate,
            0 AS orderAmount,
            'N/A' AS paymentMethod,
            e.payableAmount AS settlementAmount,
            NULL AS status,
            NULL AS notes,
            NULL AS financialAccountId
          FROM DistributorServiceEarning e
          WHERE e.distributorId = ${distributorId}
            AND e.serviceType = 'DELIVERY'
            AND JSON_EXTRACT(e.snapshot, '$.fulfillmentAttemptId') IS NOT NULL
          UNION ALL
          SELECT
            'RETURN' AS transactionType,
            e.assignmentId AS sourceId,
            e.orderId AS referenceId,
            e.effectiveAt AS transactionDate,
            0 AS orderAmount,
            'N/A' AS paymentMethod,
            e.payableAmount AS settlementAmount,
            NULL AS status,
            NULL AS notes,
            NULL AS financialAccountId
          FROM DistributorServiceEarning e
          WHERE e.distributorId = ${distributorId}
            AND e.serviceType = 'RETURN'
          UNION ALL
          SELECT
            'RETURN' AS transactionType,
            a.id AS sourceId,
            a.orderId AS referenceId,
            COALESCE(a.returnedAt, a.assignedAt) AS transactionDate,
            0 AS orderAmount,
            'N/A' AS paymentMethod,
            0 AS settlementAmount,
            NULL AS status,
            NULL AS notes,
            NULL AS financialAccountId
          FROM OrderAssignment a
          JOIN \`Order\` o ON o.id = a.orderId
          WHERE a.distributorId = ${distributorId}
            AND a.deliveryType IN ('SELF_DELIVERY', 'self_delivery')
            AND a.status IN ('returned', 'Returned')
            AND o.orderType = 'ONLINE_STORE'
            AND COALESCE(o.directOrderType, '') = ''
            AND NOT EXISTS (
              SELECT 1 FROM DistributorServiceEarning e
              WHERE e.assignmentId = a.id AND e.serviceType = 'RETURN'
            )
            AND NOT EXISTS (
              SELECT 1 FROM DeliveryOrder d WHERE d.orderId = a.orderId
            )
          UNION ALL
          SELECT
            'STOCK_TRANSFER' AS transactionType,
            e.id AS sourceId,
            e.orderId AS referenceId,
            e.effectiveAt AS transactionDate,
            0 AS orderAmount,
            'N/A' AS paymentMethod,
            e.payableAmount AS settlementAmount,
            NULL AS status,
            NULL AS notes,
            NULL AS financialAccountId
          FROM DistributorServiceEarning e
          WHERE e.distributorId = ${distributorId}
            AND e.serviceType IN ('NCM_TRANSFER', 'STOCK_TRANSFER')
          UNION ALL
          SELECT
            e.serviceType AS transactionType,
            e.id AS sourceId,
            e.orderId AS referenceId,
            e.effectiveAt AS transactionDate,
            0 AS orderAmount,
            'N/A' AS paymentMethod,
            e.payableAmount AS settlementAmount,
            NULL AS status,
            NULL AS notes,
            NULL AS financialAccountId
          FROM DistributorServiceEarning e
          WHERE e.distributorId = ${distributorId}
            AND e.serviceType IN ('COUNTER_SALE', 'COUNTER_SALE_REVERSAL')
          UNION ALL
          SELECT
            'SETTLEMENT' AS transactionType,
            s.id AS sourceId,
            s.id AS referenceId,
            COALESCE(s.settledAt, s.requestedAt) AS transactionDate,
            0 AS orderAmount,
            'N/A' AS paymentMethod,
            s.amount AS settlementAmount,
            s.status AS status,
            s.notes AS notes,
            s.financialAccountId AS financialAccountId
          FROM DistributorSettlementRequest s
          WHERE s.distributorId = ${distributorId}
        ) AS distributorTransactions
        ORDER BY transactionDate DESC, sourceId DESC
        LIMIT ${pagination.limit} OFFSET ${pagination.skip}
      `),
    ]);

    const earningAssignmentIds = rows
      .filter((row) => row.transactionType === "DELIVERY")
      .map((row) => row.sourceId);
    const earningAttemptIds = rows
      .filter((row) => row.transactionType === "DELIVERY_ATTEMPT")
      .map((row) => row.sourceId);
    const savedEarnings = (earningAssignmentIds.length || earningAttemptIds.length) && prisma.distributorServiceEarning
      ? await prisma.distributorServiceEarning.findMany({
          where: {
            distributorId,
            serviceType: "DELIVERY",
            OR: [
              ...(earningAssignmentIds.length ? [{ assignmentId: { in: earningAssignmentIds } }] : []),
              ...(earningAttemptIds.length ? [{ id: { in: earningAttemptIds } }] : []),
            ],
          },
        })
      : [];
    const savedEarningsByAssignment = new Map(savedEarnings.map((earning) => [earning.assignmentId, earning]));
    const savedEarningsById = new Map(savedEarnings.map((earning) => [earning.id, earning]));
    const returnAssignmentIds = rows
      .filter((row) => row.transactionType === "RETURN")
      .map((row) => row.sourceId);
    const savedReturnEarnings = returnAssignmentIds.length && prisma.distributorServiceEarning
      ? await prisma.distributorServiceEarning.findMany({
          where: {
            distributorId,
            serviceType: "RETURN",
            assignmentId: { in: returnAssignmentIds },
          },
        })
      : [];
    const savedReturnEarningsByAssignment = new Map(savedReturnEarnings.map((earning) => [earning.assignmentId, earning]));
    const commission = 0;
    const transactions = rows.map((row) => {
      if (row.transactionType === "STOCK_TRANSFER") {
        const amount = Number(row.settlementAmount || 0);
        return {
          id: `tx-stock-transfer-${row.sourceId}`,
          type: "STOCK_TRANSFER",
          earningId: row.sourceId,
          referenceId: row.referenceId,
          date: row.transactionDate,
          description: `Delivered product stock-transfer fee for Order ${String(row.referenceId).slice(0, 8)}`,
          grossAmount: amount,
          incentiveAmount: 0,
          discountChargeAmount: 0,
          netAmount: amount,
          orderAmount: 0,
          paymentMethod: "N/A",
          isRateSnapshotted: true,
        };

      }
      if (row.transactionType === "COUNTER_SALE" || row.transactionType === "COUNTER_SALE_REVERSAL") {
        const amount = Number(row.settlementAmount || 0);
        const isReversal = row.transactionType === "COUNTER_SALE_REVERSAL";
        return {
          id: `tx-${isReversal ? "counter-return" : "counter-sale"}-${row.sourceId}`,
          type: row.transactionType,
          earningId: row.sourceId,
          referenceId: row.referenceId,
          date: row.transactionDate,
          description: `${isReversal ? "Hub counter sale return reversal" : "Hub counter sale earning"} for Order ${String(row.referenceId).slice(0, 8)}`,
          grossAmount: amount,
          incentiveAmount: 0,
          discountChargeAmount: 0,
          netAmount: amount,
          orderAmount: 0,
          paymentMethod: "N/A",
          isRateSnapshotted: true,
        };
      }
      if (row.transactionType === "DELIVERY") {
        const earning = savedEarningsByAssignment.get(row.sourceId);
        if (earning) {
          return {
            id: `tx-del-${earning.id}`,
            type: "DELIVERY",
            referenceId: earning.orderId,
            date: earning.effectiveAt,
            description: `Self-delivery completed for Order ${String(earning.orderId).slice(0, 8)}`,
            grossAmount: Number(earning.deliveryCharge),
            incentiveAmount: Number(earning.incentiveAmount),
            commissionAmount: Number(earning.commissionAmount),
            commissionBasis: earning.commissionBasis || "NET_SALES",
            commissionEligibleAmount: Number(earning.commissionEligibleAmount || 0),
            costAmount: Number(earning.costAmount || 0),
            discountChargeAmount: 0,
            netAmount: Number(earning.payableAmount),
            orderAmount: Number(row.orderAmount || 0),
            paymentMethod: row.paymentMethod,
            isRateSnapshotted: true,
            rateCardId: earning.rateCardId,
          };
        }
        if (row.transactionType === "DELIVERY_ATTEMPT") {
          const earning = savedEarningsById.get(row.sourceId);
          if (!earning) {
            return {
              id: `tx-del-attempt-${row.sourceId}`,
              type: "DELIVERY",
              referenceId: row.referenceId,
              date: row.transactionDate,
              description: `Delivery attempt for Order ${String(row.referenceId).slice(0, 8)} (earning snapshot unavailable)`,
              grossAmount: Number(row.settlementAmount || 0),
              netAmount: Number(row.settlementAmount || 0),
              isRateSnapshotted: false,
            };
          }
          return {
            id: `tx-del-${earning.id}`,
            type: "DELIVERY",
            referenceId: earning.orderId,
            date: earning.effectiveAt,
            description: `Delivery attempt ${earning.snapshot?.attemptNumber || ""} for Order ${String(earning.orderId).slice(0, 8)}`.trim(),
            grossAmount: Number(earning.deliveryCharge),
            incentiveAmount: Number(earning.incentiveAmount),
            commissionAmount: Number(earning.commissionAmount),
            commissionBasis: earning.commissionBasis || "NET_SALES",
            commissionEligibleAmount: Number(earning.commissionEligibleAmount || 0),
            costAmount: Number(earning.costAmount || 0),
            discountChargeAmount: 0,
            netAmount: Number(earning.payableAmount),
            orderAmount: Number(earning.snapshot?.netSalesAmount || 0),
            paymentMethod: "COD",
            quantity: earning.snapshot?.deliveredQuantity || null,
            fulfillmentAttemptId: earning.snapshot?.fulfillmentAttemptId || null,
            earningId: earning.id,
            assignmentId: earning.assignmentId,
            accountingDocumentId: earning.accountingDocumentId,
            journalEntryId: earning.journalEntryId,
            isRateSnapshotted: Boolean(earning.snapshot && Object.keys(earning.snapshot).length),
            rateCardId: earning.rateCardId,
          };
        }
        const bonus = 0;
        return {
          id: `tx-del-${row.sourceId}`,
          type: "DELIVERY",
          referenceId: row.referenceId,
          date: row.transactionDate,
          description: `Self-delivery completed for Order ${String(row.referenceId).slice(0, 8)}`,
          grossAmount: Number(rateCard.deliveryCharge.toFixed(2)),
          incentiveAmount: Number(bonus.toFixed(2)),
          commissionAmount: Number(commission.toFixed(2)),
          discountChargeAmount: 0,
          netAmount: Number((rateCard.deliveryCharge + bonus + commission).toFixed(2)),
          orderAmount: Number(row.orderAmount || 0),
          paymentMethod: row.paymentMethod,
        };
      }
      if (row.transactionType === "RETURN") {
        const earning = savedReturnEarningsByAssignment.get(row.sourceId);
        const returnFee = Number(earning?.otherCharges ?? rateCard.returnCharge);
        return {
          id: `tx-ret-${earning?.id || row.sourceId}`,
          type: "RETURN",
          referenceId: row.referenceId,
          date: earning?.effectiveAt || row.transactionDate,
          description: `Customer return QA processed for Order ${String(row.referenceId).slice(0, 8)}`,
          grossAmount: Number(returnFee.toFixed(2)),
          incentiveAmount: 0,
          discountChargeAmount: 0,
          netAmount: Number(earning?.payableAmount ?? returnFee),
          orderAmount: 0,
          paymentMethod: "N/A",
          earningId: earning?.id,
          accountingDocumentId: earning?.accountingDocumentId,
          journalEntryId: earning?.journalEntryId,
          isRateSnapshotted: Boolean(earning?.snapshot && Object.keys(earning.snapshot).length),
          rateCardId: earning?.rateCardId,
        };
      }
      const settlementAmount = Number(row.settlementAmount || 0);
      return {
        id: `tx-set-${row.sourceId}`,
        type: "SETTLEMENT",
        referenceId: row.referenceId,
        date: row.transactionDate,
        description: row.status === "SETTLED" ? "Settlement Payout Executed" : "Settlement Payout Requested (Pending)",
        grossAmount: -settlementAmount,
        incentiveAmount: 0,
        discountChargeAmount: 0,
        netAmount: -settlementAmount,
        status: row.status,
        notes: row.notes || null,
        financialAccountId: row.financialAccountId || null,
      };
    });
    const deliveries = Number(deliveryCountRows[0]?.total || 0) + deliveryAttemptCount;
    return res.json(paginatedResponse("transactions", transactions, pagination, deliveries + returns + settlements + ncmTransferEarnings + counterSaleEarnings));
  } catch (error) {
    return sendError(res, error, "getAdminDistributorFinanceTransactions");
  }
};

export const getAdminDistributorSettlements = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    if (!(await distributorExists(req.params.id))) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }
    const where = { distributorId: req.params.id };
    if (req.query.status && req.query.status !== "all") where.status = String(req.query.status).toUpperCase();
    const [settlements, total] = await prisma.$transaction([
      prisma.distributorSettlementRequest.findMany({
        where,
        orderBy: [{ requestedAt: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
      }),
      prisma.distributorSettlementRequest.count({ where }),
    ]);
    return res.json(paginatedResponse("settlements", settlements, pagination, total));
  } catch (error) {
    return sendError(res, error, "getAdminDistributorSettlements");
  }
};

export const getAdminDistributorSettlementActivity = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const distributorId = req.params.id;
    if (!(await distributorExists(distributorId))) {
      return res.status(404).json({ success: false, message: "Distributor profile not found." });
    }

    const status = req.query.status && req.query.status !== "all"
      ? String(req.query.status).toUpperCase()
      : null;
    const legacyStatus = status ? Prisma.sql`AND status = ${status}` : Prisma.empty;
    const requestStatus = status ? Prisma.sql`AND status = ${status}` : Prisma.empty;
    const settlementStatus = status ? Prisma.sql`AND s.status = ${status}` : Prisma.empty;
    const [countRows, activityRows] = await Promise.all([
      prisma.$queryRaw(Prisma.sql`
        SELECT
          (SELECT COUNT(*) FROM DistributorSettlementRequest
            WHERE distributorId = ${distributorId} ${legacyStatus}) +
          (SELECT COUNT(*) FROM DistributorSettlementRequestToken
            WHERE distributorId = ${distributorId} ${requestStatus}) +
          (SELECT COUNT(*) FROM DistributorBalanceSettlement s
            WHERE s.distributorId = ${distributorId}
              ${settlementStatus}
              AND NOT EXISTS (
                SELECT 1 FROM DistributorSettlementRequestToken t WHERE t.settlementId = s.id
              )
          ) AS total
      `),
      prisma.$queryRaw(Prisma.sql`
        SELECT activityType, sourceId, occurredAt
        FROM (
          SELECT 'EARNINGS_REQUEST' AS activityType, id AS sourceId, requestedAt AS occurredAt
          FROM DistributorSettlementRequest
          WHERE distributorId = ${distributorId} ${legacyStatus}
          UNION ALL
          SELECT 'NET_BALANCE_REQUEST' AS activityType, id AS sourceId, createdAt AS occurredAt
          FROM DistributorSettlementRequestToken
          WHERE distributorId = ${distributorId} ${requestStatus}
          UNION ALL
          SELECT 'NET_BALANCE_SETTLEMENT' AS activityType, s.id AS sourceId, s.postedAt AS occurredAt
          FROM DistributorBalanceSettlement s
          WHERE s.distributorId = ${distributorId} ${settlementStatus}
            AND NOT EXISTS (
              SELECT 1 FROM DistributorSettlementRequestToken t WHERE t.settlementId = s.id
            )
        ) AS settlementActivity
        ORDER BY occurredAt DESC, sourceId DESC
        LIMIT ${pagination.limit} OFFSET ${pagination.skip}
      `),
    ]);

    const idsByType = Object.fromEntries(
      ["EARNINGS_REQUEST", "NET_BALANCE_REQUEST", "NET_BALANCE_SETTLEMENT"]
        .map((type) => [type, activityRows.filter((row) => row.activityType === type).map((row) => row.sourceId)]),
    );
    const [legacyRequests, netRequests, balanceSettlements] = await Promise.all([
      idsByType.EARNINGS_REQUEST.length
        ? prisma.distributorSettlementRequest.findMany({ where: { id: { in: idsByType.EARNINGS_REQUEST } } })
        : [],
      idsByType.NET_BALANCE_REQUEST.length
        ? prisma.distributorSettlementRequestToken.findMany({
            where: { id: { in: idsByType.NET_BALANCE_REQUEST } },
            include: {
              financialAccount: { select: { id: true, accountName: true, accountType: true } },
              settlement: {
                select: {
                  id: true,
                  direction: true,
                  setoffAgreementReference: true,
                  cashAmount: true,
                  offsetAmount: true,
                  receivableApplied: true,
                  payableApplied: true,
                  journalEntryId: true,
                  cashTransactionId: true,
                  postedAt: true,
                },
              },
            },
          })
        : [],
      idsByType.NET_BALANCE_SETTLEMENT.length
        ? prisma.distributorBalanceSettlement.findMany({
            where: { id: { in: idsByType.NET_BALANCE_SETTLEMENT } },
            include: {
              journalEntry: { select: { id: true, journalNumber: true, postedAt: true } },
              cashTransaction: { select: { id: true, date: true, type: true, amount: true, externalPaymentReference: true } },
            },
          })
        : [],
    ]);

    const legacyIds = legacyRequests.map((request) => request.id);
    const legacyReferenceToRequestId = new Map();
    for (const request of legacyRequests) {
      legacyReferenceToRequestId.set(request.id, request.id);
      if (request.metadata?.accountPayableId) {
        legacyReferenceToRequestId.set(request.metadata.accountPayableId, request.id);
      }
    }
    const legacyReferences = [...legacyReferenceToRequestId.keys()];
    const [payouts, cashTransactions, journalEntries] = legacyIds.length
      ? await Promise.all([
          prisma.financialPayout.findMany({
            where: { targetType: "DISTRIBUTOR_SETTLEMENT", targetId: { in: legacyIds } },
            select: {
              id: true,
              targetId: true,
              amount: true,
              settlementAmount: true,
              status: true,
              externalPaymentReference: true,
              bankEvidenceReference: true,
              initiatedAt: true,
              settledAt: true,
              financialAccount: { select: { id: true, accountName: true, accountType: true } },
            },
          }),
          prisma.cashTransaction.findMany({
            where: { referenceId: { in: legacyReferences } },
            select: { id: true, referenceId: true, date: true, type: true, amount: true, externalPaymentReference: true },
          }),
          prisma.journalEntry.findMany({
            where: { sourceId: { in: legacyReferences }, sourceType: "SUPPLIER_PAYMENT" },
            select: { id: true, sourceId: true, journalNumber: true, postedAt: true },
          }),
        ])
      : [[], [], []];
    const payoutsByRequest = new Map(legacyIds.map((id) => [id, []]));
    const cashByRequest = new Map(legacyIds.map((id) => [id, []]));
    const journalsByRequest = new Map(legacyIds.map((id) => [id, []]));
    for (const payout of payouts) payoutsByRequest.get(payout.targetId)?.push(payout);
    for (const transaction of cashTransactions) {
      cashByRequest.get(legacyReferenceToRequestId.get(transaction.referenceId))?.push(transaction);
    }
    for (const journal of journalEntries) {
      journalsByRequest.get(legacyReferenceToRequestId.get(journal.sourceId))?.push(journal);
    }

    const legacyById = new Map(legacyRequests.map((request) => [request.id, {
      ...request,
      activityType: "EARNINGS_REQUEST",
      requestedAmount: Number(request.amount),
      paidAmount: Number(request.paidAmount || 0),
      remainingAmount: Math.max(0, Number(request.amount) - Number(request.paidAmount || 0)),
      payouts: payoutsByRequest.get(request.id) || [],
      cashTransactions: cashByRequest.get(request.id) || [],
      journalEntries: journalsByRequest.get(request.id) || [],
    }]));
    const netRequestById = new Map(netRequests.map((request) => [request.id, {
      ...request,
      activityType: "NET_BALANCE_REQUEST",
      requestedAmount: Number(request.requestedAmount),
      paidAmount: Number(request.settlement?.cashAmount || 0),
      remainingAmount: request.settlement ? 0 : Number(request.requestedAmount),
    }]));
    const balanceSettlementById = new Map(balanceSettlements.map((settlement) => [settlement.id, {
      ...settlement,
      activityType: "NET_BALANCE_SETTLEMENT",
      requestedAmount: Number(settlement.cashAmount),
      paidAmount: Number(settlement.cashAmount),
      remainingAmount: 0,
    }]));
    const activities = activityRows.map((row) => ({
      ...({ EARNINGS_REQUEST: legacyById, NET_BALANCE_REQUEST: netRequestById, NET_BALANCE_SETTLEMENT: balanceSettlementById }[row.activityType].get(row.sourceId)),
      id: `${row.activityType}:${row.sourceId}`,
      sourceId: row.sourceId,
      occurredAt: row.occurredAt,
    }));

    return res.json({
      success: true,
      activities,
      pagination: getPaginationMeta({ ...pagination, total: Number(countRows[0]?.total || 0) }),
    });
  } catch (error) {
    return sendError(res, error, "getAdminDistributorSettlementActivity");
  }
};
