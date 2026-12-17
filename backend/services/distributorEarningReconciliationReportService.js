import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";

const parseSnapshot = (value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const isPositive = (value) => new Prisma.Decimal(String(value ?? 0)).greaterThan(0);
const DELIVERED_ASSIGNMENT_STATUSES = ["delivered", "Delivered", "DELIVERED"];
const PARTIAL_ASSIGNMENT_STATUSES = ["partially_delivered", "Partially Delivered", "PARTIALLY_DELIVERED"];
const AMOUNT_FIELDS = [
  "deliveryCharge",
  "incentiveAmount",
  "commissionAmount",
  "commissionEligibleAmount",
  "costAmount",
  "commissionRateSnapshot",
  "otherCharges",
  "vatRate",
  "vatAmount",
];
const snapshotMismatches = (earning, snapshot) => {
  const mismatches = [];
  for (const field of AMOUNT_FIELDS) {
    if (snapshot[field] == null) continue;
    if (!new Prisma.Decimal(String(snapshot[field])).equals(new Prisma.Decimal(String(earning[field] ?? 0)))) {
      mismatches.push(field);
    }
  }
  if (
    snapshot.commissionBasis != null &&
    String(snapshot.commissionBasis).toUpperCase() !== String(earning.commissionBasis || "").toUpperCase()
  ) {
    mismatches.push("commissionBasis");
  }
  return mismatches;
};
const isSnapshotComplete = (earning, snapshot) => {
  if (!snapshot || Object.keys(snapshot).length === 0) return false;
  if (["DELIVERY", "COUNTER_SALE"].includes(earning.serviceType)) {
    const basis = String(snapshot.commissionBasis || earning.commissionBasis || "").toUpperCase();
    if (!["NET_SALES", "GROSS_PROFIT", "NET_PROFIT"].includes(basis)) return false;
    if (snapshot.commissionRateSnapshot == null || snapshot.commissionEligibleAmount == null) return false;
    if (["GROSS_PROFIT", "NET_PROFIT"].includes(basis) && (
      snapshot.cogsSource === undefined ||
      snapshot.costAmount === undefined ||
      snapshot.cogsSource === "UNAVAILABLE"
    )) return false;
  }
  return true;
};

export const getDistributorEarningReconciliationReport = async ({
  distributorId,
  limit = 1000,
  client = prisma,
} = {}) => {
  if (!distributorId) {
    throw Object.assign(new Error("Distributor ID is required."), { statusCode: 400, code: "DISTRIBUTOR_REQUIRED" });
  }
  const safeLimit = Math.min(5000, Math.max(100, Math.floor(Number(limit) || 1000)));
  const requiredModels = [
    client.distributorServiceEarning?.findMany,
    client.orderAssignment?.findMany,
    client.distributorDeliveryFulfillmentAttempt?.findMany,
    client.order?.findMany,
    client.deliveryOrder?.findMany,
    client.accountingDocument?.findMany,
    client.journalEntry?.findMany,
  ];
  if (requiredModels.some((method) => typeof method !== "function")) {
    throw Object.assign(new Error("Historical earning reconciliation sources are unavailable."), {
      statusCode: 503,
      code: "EARNING_RECONCILIATION_UNAVAILABLE",
    });
  }

  const earnings = await client.distributorServiceEarning.findMany({
    where: { distributorId },
    orderBy: [{ effectiveAt: "asc" }, { id: "asc" }],
    take: safeLimit + 1,
  });
  const earningsTruncated = earnings.length > safeLimit;
  const scanned = earnings.slice(0, safeLimit);
  const assignments = await client.orderAssignment.findMany({
    where: {
      distributorId,
      status: { in: [...DELIVERED_ASSIGNMENT_STATUSES, ...PARTIAL_ASSIGNMENT_STATUSES] },
    },
    orderBy: [{ assignedAt: "asc" }, { id: "asc" }],
    take: safeLimit + 1,
    select: { id: true, orderId: true, status: true, deliveryType: true },
  });
  const assignmentsTruncated = assignments.length > safeLimit;
  const scannedAssignments = assignments.slice(0, safeLimit);
  const assignmentIds = scannedAssignments.map((assignment) => assignment.id);
  const orderIds = [...new Set(scannedAssignments.map((assignment) => assignment.orderId))];
  const [attempts, orders, deliveryOrders] = await Promise.all([
    assignmentIds.length
      ? client.distributorDeliveryFulfillmentAttempt.findMany({
          where: { assignmentId: { in: assignmentIds } },
          orderBy: [{ effectiveAt: "asc" }, { id: "asc" }],
          take: safeLimit + 1,
          select: { id: true, assignmentId: true, orderId: true, attemptNumber: true },
        })
      : [],
    orderIds.length
      ? client.order.findMany({
          where: { id: { in: orderIds } },
          select: { id: true, orderType: true, directOrderType: true },
        })
      : [],
    orderIds.length
      ? client.deliveryOrder.findMany({
          where: { orderId: { in: orderIds } },
          select: { orderId: true, state: true, ncmOrderId: true },
        })
      : [],
  ]);
  const attemptsTruncated = attempts.length > safeLimit;
  const scannedAttempts = attempts.slice(0, safeLimit);
  const attemptsByAssignment = new Map();
  for (const attempt of scannedAttempts) {
    const list = attemptsByAssignment.get(attempt.assignmentId) || [];
    list.push(attempt);
    attemptsByAssignment.set(attempt.assignmentId, list);
  }
  const ordersById = new Map(orders.map((order) => [order.id, order]));
  const deliveryOrdersByOrderId = new Map(deliveryOrders.map((delivery) => [delivery.orderId, delivery]));
  const expectedSources = [];
  const sourceCases = [];
  for (const assignment of scannedAssignments) {
    const order = ordersById.get(assignment.orderId);
    const assignmentAttempts = attemptsByAssignment.get(assignment.id) || [];
    if (!order) {
      sourceCases.push({
        sourceKey: `missing-order:${assignment.id}`,
        earningId: null,
        orderId: assignment.orderId,
        assignmentId: assignment.id,
        serviceType: "DELIVERY",
        payableAmount: "0.00",
        accountingDocumentId: null,
        journalEntryId: null,
        reasons: ["DELIVERY_ORDER_SOURCE_MISSING"],
        remediation: "Verify the assignment's order reference before attempting any earning or accounting backfill.",
      });
      continue;
    }
    if (order.directOrderType === "HUB_VISIT") continue;
    const deliveryOrder = deliveryOrdersByOrderId.get(assignment.orderId);
    if (assignment.deliveryType === "NCM") {
      if (String(deliveryOrder?.state || "").toUpperCase() !== "DELIVERED") continue;
      expectedSources.push({
        idempotencyKey: `DISTRIBUTOR_STOCK_TRANSFER_EARNING:${assignment.orderId}`,
        orderId: assignment.orderId,
        assignmentId: assignment.id,
        attemptId: null,
        attemptNumber: null,
        serviceType: "STOCK_TRANSFER",
        missingReason: "NCM_STOCK_TRANSFER_EARNING_MISSING",
        remediation: "Verify the confirmed NCM delivery, delivered product quantities, and effective approved unit rate. Use an audited financial adjustment after confirming no existing earning or journal covers this delivery.",
      });
      continue;
    }
    if (deliveryOrder && (
      deliveryOrder.ncmOrderId != null ||
      String(deliveryOrder.state || "").toUpperCase() !== "CANCELLED"
    )) {
      continue;
    }
    if (attemptsTruncated && assignmentAttempts.length === 0) continue;
    if (PARTIAL_ASSIGNMENT_STATUSES.includes(assignment.status) && assignmentAttempts.length === 0) {
      sourceCases.push({
        sourceKey: `missing-attempt-history:${assignment.id}`,
        earningId: null,
        orderId: assignment.orderId,
        assignmentId: assignment.id,
        serviceType: "DELIVERY",
        payableAmount: "0.00",
        accountingDocumentId: null,
        journalEntryId: null,
        reasons: ["PARTIAL_DELIVERY_ATTEMPT_HISTORY_MISSING"],
        remediation: "Reconcile the delivered quantities and cash evidence from source records. Do not infer or rewrite an earning snapshot.",
      });
      continue;
    }
    if (assignmentAttempts.length) {
      for (const attempt of assignmentAttempts) {
        expectedSources.push({
          idempotencyKey: `DISTRIBUTOR_DELIVERY_EARNING:${assignment.id}:ATTEMPT:${attempt.id}`,
          orderId: assignment.orderId,
          assignmentId: assignment.id,
          attemptId: attempt.id,
          attemptNumber: attempt.attemptNumber,
        });
      }
    } else if (DELIVERED_ASSIGNMENT_STATUSES.includes(assignment.status)) {
      expectedSources.push({
        idempotencyKey: `DISTRIBUTOR_DELIVERY_EARNING:${assignment.id}`,
        orderId: assignment.orderId,
        assignmentId: assignment.id,
        attemptId: null,
        attemptNumber: null,
      });
    }
  }
  const candidatesTruncated = expectedSources.length > safeLimit;
  const scannedSources = expectedSources.slice(0, safeLimit);
  const foundSourceEarnings = scannedSources.length
    ? await client.distributorServiceEarning.findMany({
        where: {
          distributorId,
          idempotencyKey: { in: scannedSources.map((source) => source.idempotencyKey) },
        },
        select: { idempotencyKey: true },
      })
    : [];
  const foundSourceKeys = new Set(foundSourceEarnings.map((earning) => earning.idempotencyKey));
  for (const source of scannedSources) {
    if (foundSourceKeys.has(source.idempotencyKey)) continue;
    sourceCases.push({
      sourceKey: source.idempotencyKey,
      earningId: null,
      orderId: source.orderId,
      assignmentId: source.assignmentId,
      fulfillmentAttemptId: source.attemptId,
      attemptNumber: source.attemptNumber,
      serviceType: source.serviceType || "DELIVERY",
      payableAmount: "0.00",
      accountingDocumentId: null,
      journalEntryId: null,
      reasons: [source.missingReason || "DELIVERY_EARNING_MISSING"],
      remediation: source.remediation || "Review delivery evidence, the effective rate card, and consumed-cost records. Use the audited reconciliation workflow; do not infer a posted amount.",
    });
  }

  const documentIds = [...new Set(scanned.map((earning) => earning.accountingDocumentId).filter(Boolean))];
  const journalIds = [...new Set(scanned.map((earning) => earning.journalEntryId).filter(Boolean))];
  const [documents, journals] = await Promise.all([
    documentIds.length
      ? client.accountingDocument.findMany({
        where: { id: { in: documentIds } },
        select: { id: true, sourceId: true, sourceType: true, originalAmount: true, side: true },
      })
      : [],
    journalIds.length
      ? client.journalEntry.findMany({
          where: { id: { in: journalIds } },
          select: {
            id: true,
            sourceId: true,
            sourceType: true,
            idempotencyKey: true,
            status: true,
            totalDebit: true,
            totalCredit: true,
          },
        })
      : [],
  ]);
  const documentsById = new Map(documents.map((document) => [document.id, document]));
  const journalsById = new Map(journals.map((journal) => [journal.id, journal]));

  const cases = [...sourceCases];
  for (const earning of scanned) {
    const snapshot = parseSnapshot(earning.snapshot);
    const reasons = [];
    if (!isSnapshotComplete(earning, snapshot)) reasons.push("EARNING_SNAPSHOT_INCOMPLETE");
    if (isPositive(earning.payableAmount)) {
      if (!earning.accountingDocumentId) reasons.push("PAYABLE_DOCUMENT_MISSING");
      else if (!documentsById.has(earning.accountingDocumentId)) reasons.push("PAYABLE_DOCUMENT_NOT_FOUND");
      if (!earning.journalEntryId) reasons.push("JOURNAL_ENTRY_MISSING");
      else if (!journalsById.has(earning.journalEntryId)) reasons.push("JOURNAL_ENTRY_NOT_FOUND");
    }
    const componentsTotal = [
      earning.deliveryCharge,
      earning.incentiveAmount,
      earning.commissionAmount,
      earning.otherCharges,
      earning.vatAmount,
    ].reduce(
      (total, amount) => total.plus(new Prisma.Decimal(String(amount ?? 0))),
      new Prisma.Decimal(0),
    );
    if (!componentsTotal.equals(new Prisma.Decimal(String(earning.payableAmount)))) {
      reasons.push("EARNING_PAYABLE_COMPONENTS_MISMATCH");
    }
    const mismatchedSnapshotFields = snapshotMismatches(earning, snapshot);
    if (mismatchedSnapshotFields.length) reasons.push("EARNING_SNAPSHOT_VALUE_MISMATCH");
    const document = earning.accountingDocumentId
      ? documentsById.get(earning.accountingDocumentId)
      : null;
    if (document && (
      document.sourceId !== earning.id ||
      document.sourceType !== "DISTRIBUTOR_SERVICE_EARNING" ||
      document.side !== "PAYABLE" ||
      !new Prisma.Decimal(String(document.originalAmount)).equals(new Prisma.Decimal(String(earning.payableAmount)))
    )) {
      reasons.push("PAYABLE_DOCUMENT_SOURCE_OR_AMOUNT_MISMATCH");
    }
    const journal = earning.journalEntryId ? journalsById.get(earning.journalEntryId) : null;
    if (journal && (
      journal.sourceId !== earning.id ||
      journal.sourceType !== "DISTRIBUTOR_SERVICE_EARNING" ||
      journal.idempotencyKey !== earning.idempotencyKey
    )) {
      reasons.push("JOURNAL_ENTRY_SOURCE_MISMATCH");
    }
    if (journal && (
      !["POSTED", "REVERSED"].includes(String(journal.status || "").toUpperCase()) ||
      !new Prisma.Decimal(String(journal.totalDebit || 0))
        .equals(new Prisma.Decimal(String(journal.totalCredit || 0)))
    )) {
      reasons.push("JOURNAL_STATUS_OR_BALANCE_INVALID");
    }
    if (!reasons.length) continue;
    cases.push({
      earningId: earning.id,
      orderId: earning.orderId,
      assignmentId: earning.assignmentId,
      serviceType: earning.serviceType,
      effectiveAt: earning.effectiveAt,
      payableAmount: String(earning.payableAmount),
      accountingDocumentId: earning.accountingDocumentId,
      journalEntryId: earning.journalEntryId,
      commissionBasis: earning.commissionBasis,
      snapshot,
      mismatchedSnapshotFields,
      reasons,
      remediation: reasons.includes("EARNING_SNAPSHOT_INCOMPLETE")
        ? "Review the original order, rate-card history, and cost evidence. Preserve the posted snapshot; record any approved financial adjustment as a separate journal/document."
        : "Use the audited settlement reconciliation workflow to link or backfill verified earning documents before payout.",
    });
  }
  return {
    distributorId,
    scannedCount: scanned.length,
    scannedDeliveryAssignments: scannedAssignments.length,
    scannedDeliveryAttempts: scannedAttempts.length,
    exceptionCount: cases.length,
    truncated: earningsTruncated || assignmentsTruncated || attemptsTruncated || candidatesTruncated,
    cases,
  };
};
