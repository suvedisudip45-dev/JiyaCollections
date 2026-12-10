import { prisma } from "../config/db.js";
import {
  reconcileCustomerReturnNcmStatus,
} from "./customerReturnWorkflowService.js";
import {
  reconcileCustomerExchange,
} from "./orderExchangeService.js";

const ACTIVE_RETURN_STATUSES = ["NCM_RETURN_INITIATED", "RETURN_IN_TRANSIT"];
const ACTIVE_EXCHANGE_STATUSES = [
  "NCM_CREATED",
  "IN_PROGRESS",
  "RETURN_PICKUP_COMPLETE",
  "RETURN_RECEIVED",
  "INSPECTED",
];

export const reconcileActiveNcmReturnExchange = async ({ limit = 25 } = {}) => {
  const boundedLimit = Math.min(25, Math.max(1, Number.parseInt(String(limit), 10) || 25));
  const staleMinutes = Math.min(
    1440,
    Math.max(1, Number.parseInt(String(process.env.NCM_RETURN_EXCHANGE_RECONCILIATION_STALE_MINUTES || "15"), 10) || 15),
  );
  const staleBefore = new Date(Date.now() - staleMinutes * 60 * 1000);
  const [returns, exchanges] = await Promise.all([
    prisma.customerReturn.findMany({
      where: {
        deliveryRoute: "NCM",
        ncmReturnOrderId: { not: null },
        lifecycleStatus: { in: ACTIVE_RETURN_STATUSES },
        updatedAt: { lt: staleBefore },
      },
      select: { id: true, updatedAt: true },
      orderBy: { updatedAt: "asc" },
      take: boundedLimit,
    }),
    prisma.orderExchangeRequest.findMany({
      where: {
        deliveryRoute: "NCM",
        ncmReturnOrderId: { not: null },
        ncmReplacementOrderId: { not: null },
        status: { in: ACTIVE_EXCHANGE_STATUSES },
        updatedAt: { lt: staleBefore },
      },
      select: { id: true, updatedAt: true },
      orderBy: { updatedAt: "asc" },
      take: boundedLimit,
    }),
  ]);
  const candidates = [
    ...returns.map((record) => ({ type: "RETURN", id: record.id, updatedAt: record.updatedAt })),
    ...exchanges.map((record) => ({ type: "EXCHANGE", id: record.id, updatedAt: record.updatedAt })),
  ]
    .sort((left, right) => left.updatedAt.getTime() - right.updatedAt.getTime())
    .slice(0, boundedLimit);

  const results = [];
  for (const candidate of candidates) {
    try {
      const result = candidate.type === "RETURN"
        ? await reconcileCustomerReturnNcmStatus({ returnId: candidate.id })
        : await reconcileCustomerExchange(candidate.id);
      results.push({
        type: candidate.type,
        id: candidate.id,
        success: true,
        partial: result.partial,
        processedStatusCount: result.processedStatusCount,
        skippedStatusCount: result.skippedStatusCount,
      });
    } catch (error) {
      results.push({
        type: candidate.type,
        id: candidate.id,
        success: false,
        code: error.code || "NCM_RECONCILIATION_FAILED",
        message: error.message,
      });
    }
  }

  return {
    limit: boundedLimit,
    staleMinutes,
    processed: results.length,
    succeeded: results.filter((result) => result.success).length,
    failed: results.filter((result) => !result.success).length,
    partial: results.filter((result) => result.partial).length,
    results,
  };
};
