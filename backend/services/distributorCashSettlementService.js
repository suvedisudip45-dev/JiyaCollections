import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { allocatePaymentToDocuments } from "./accountingSubledgerService.js";
import { postJournalEntry, postSupplierPaymentAccounting } from "./accountingPostingEngine.js";
import { recordSystemAudit } from "./auditService.js";
import { parseNprAmountString } from "./accountingDecimal.js";
import {
  createAdminPortalNotifications,
  createPortalNotificationForProfile,
} from "./portalNotificationService.js";

const fail = (message, statusCode = 400, code = "DISTRIBUTOR_CASH_ERROR") => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const DISTRIBUTOR_RECEIVABLE_SOURCE_TYPES = [
  "DISTRIBUTOR_COD_SALE",
  "DISTRIBUTOR_HUB_SALE",
  "DISTRIBUTOR_HUB_SALE_RETURN",
];

const sumDocumentBalances = (documents) => documents.reduce(
  (sum, document) => {
    const amount = new Prisma.Decimal(String(document.remainingAmount));
    return document.documentType === "CREDIT_NOTE" ? sum.minus(amount) : sum.plus(amount);
  },
  new Prisma.Decimal(0),
);

export const buildDistributorSettlementAllocationPlan = ({
  receivableDocuments = [],
  payableDocuments = [],
  offsetAmount,
  cashAmount,
  direction,
} = {}) => {
  const plan = [];
  const allocate = (documents, side, allocationType, amount) => {
    let remaining = new Prisma.Decimal(String(amount || 0));
    for (const document of documents) {
      if (remaining.isZero()) break;
      if (document.documentType === "CREDIT_NOTE") continue;
      const available = new Prisma.Decimal(String(document.remainingAmount || 0));
      const allocated = Prisma.Decimal.min(remaining, available);
      if (allocated.greaterThan(0)) {
        plan.push({
          side,
          allocationType,
          documentId: document.id,
          documentNumber: document.documentNumber || null,
          sourceType: document.sourceType || null,
          sourceId: document.sourceId || null,
          documentType: document.documentType || null,
          amount: allocated.toFixed(2),
        });
        remaining = remaining.minus(allocated);
      }
    }
    if (remaining.greaterThan(0)) {
      throw fail(
        `Open ${side.toLowerCase()} documents cannot cover the planned ${allocationType.toLowerCase()} allocation.`,
        409,
        "SETTLEMENT_ALLOCATION_INCOMPLETE",
      );
    }
  };
  const afterOffset = (documents, side) => {
    const offsetByDocument = new Map(
      plan
        .filter((entry) => entry.side === side && entry.allocationType === "OFFSET")
        .map((entry) => [entry.documentId, new Prisma.Decimal(entry.amount)]),
    );
    return documents.map((document) => ({
      ...document,
      remainingAmount: new Prisma.Decimal(String(document.remainingAmount || 0))
        .minus(offsetByDocument.get(document.id) || 0)
        .toFixed(2),
    })).filter((document) => new Prisma.Decimal(document.remainingAmount).greaterThan(0));
  };
  const offset = new Prisma.Decimal(String(offsetAmount || 0));
  const cash = new Prisma.Decimal(String(cashAmount || 0));
  if (offset.greaterThan(0)) {
    allocate(receivableDocuments, "RECEIVABLE", "OFFSET", offset);
    allocate(payableDocuments, "PAYABLE", "OFFSET", offset);
  }
  if (cash.greaterThan(0)) {
    if (direction === "COMPANY_COLLECTS") {
      allocate(afterOffset(receivableDocuments, "RECEIVABLE"), "RECEIVABLE", "CASH", cash);
    } else if (direction === "COMPANY_PAYS") {
      allocate(afterOffset(payableDocuments, "PAYABLE"), "PAYABLE", "CASH", cash);
    } else {
      throw fail("Cash allocation requires a settlement direction.", 409, "INVALID_SETTLEMENT_DIRECTION");
    }
  }
  return plan;
};

const sumDocumentAllocations = (allocations, documentIds) => {
  const includedDocumentIds = new Set(documentIds);
  const allocationsById = new Map(allocations.map((allocation) => [allocation.id, allocation]));
  const totals = new Map();
  for (const allocation of allocations) {
    const isReversal = allocation.allocationType === "REVERSAL";
    const original = isReversal ? allocationsById.get(allocation.reversesAllocationId) : null;
    const documentId = original?.documentId || allocation.documentId;
    if (!includedDocumentIds.has(documentId)) continue;

    const total = totals.get(documentId) || {
      applied: new Prisma.Decimal(0),
      cash: new Prisma.Decimal(0),
    };
    const amount = new Prisma.Decimal(String(allocation.amount));
    const sign = isReversal ? -1 : 1;
    const originalType = original?.allocationType || allocation.allocationType;
    total.applied = total.applied.plus(amount.times(sign));
    if (originalType !== "OFFSET") {
      total.cash = total.cash.plus(amount.times(sign));
    }
    totals.set(documentId, total);
  }
  return totals;
};

const sumCashAllocationsBy = (allocations, documentIds, groupingKey) => {
  const includedDocumentIds = new Set(documentIds);
  const allocationsById = new Map(allocations.map((allocation) => [allocation.id, allocation]));
  const totals = new Map();
  for (const allocation of allocations) {
    const isReversal = allocation.allocationType === "REVERSAL";
    const original = isReversal ? allocationsById.get(allocation.reversesAllocationId) : null;
    const documentId = original?.documentId || allocation.documentId;
    if (!includedDocumentIds.has(documentId)) continue;
    const originalType = original?.allocationType || allocation.allocationType;
    if (originalType === "OFFSET") continue;
    const groupingId = original?.[groupingKey] || allocation[groupingKey];
    if (!groupingId) continue;
    const amount = new Prisma.Decimal(String(allocation.amount));
    const sign = isReversal ? -1 : 1;
    totals.set(groupingId, (totals.get(groupingId) || new Prisma.Decimal(0)).plus(amount.times(sign)));
  }
  return totals;
};

const loadDocumentAllocations = async (client, documentIds) => {
  const ids = [...new Set(documentIds.filter(Boolean))];
  if (!ids.length) return [];
  return client.accountingAllocation.findMany({
    where: { documentId: { in: ids } },
    select: {
      id: true,
      documentId: true,
      amount: true,
      allocationType: true,
      reversesAllocationId: true,
    },
  });
};

const parseMoney = (value) => {
  if (typeof value !== "string" || !/^\d{1,18}(?:\.\d{1,2})?$/.test(value.trim())) {
    throw fail("Amount must be positive with no more than two decimal places.", 400, "INVALID_AMOUNT");
  }
  let amount;
  try {
    amount = parseNprAmountString(value.trim(), "Amount", { allowZero: false });
  } catch {
    throw fail("Amount must be greater than zero.", 400, "INVALID_AMOUNT");
  }
  return amount;
};

const validateText = (value, label, maxLength, { required = false } = {}) => {
  if (value !== null && value !== undefined && typeof value !== "string") {
    throw fail(`${label} must be text.`, 400, "INVALID_INPUT");
  }
  const text = value == null ? "" : value.trim();
  if (required && !text) throw fail(`${label} is required.`, 400, "INVALID_INPUT");
  if (text.length > maxLength) throw fail(`${label} must be ${maxLength} characters or fewer.`, 400, "INVALID_INPUT");
  return text || null;
};

const runSerializable = (client, callback) =>
  typeof client.$transaction === "function"
    ? client.$transaction(callback, { isolationLevel: "Serializable" })
    : callback(client);

const ensureDistributorParty = async (tx, distributorId) => {
  const distributor = await tx.distributor.findUnique({
    where: { id: distributorId },
    select: { id: true, name: true },
  });
  if (!distributor) throw fail("Distributor profile not found.", 404, "DISTRIBUTOR_NOT_FOUND");
  const party = await ensureAccountingParty({
    partyType: "DISTRIBUTOR",
    sourceEntityId: distributor.id,
    displayName: distributor.name || `Distributor (${distributor.id.slice(-6)})`,
  }, { client: tx });
  return { distributor, party };
};

const getDistributorReceivableBalance = async (tx, partyId, sourceTypes = DISTRIBUTOR_RECEIVABLE_SOURCE_TYPES) => {
  const documents = await tx.accountingDocument.findMany({
    where: {
      partyId,
      side: "RECEIVABLE",
      sourceType: { in: sourceTypes },
      status: { in: ["OPEN", "PARTIALLY_PAID"] },
    },
    select: { documentType: true, remainingAmount: true },
  });
  return sumDocumentBalances(documents);
};

const getAvailableCollectedFunds = async (tx, distributorId, receivableDocuments = []) => {
  const codDocumentIds = receivableDocuments.map((document) => document.id).filter(Boolean);
  const sourceIds = [...new Set(receivableDocuments.flatMap((document) => [
    document.id,
    document.sourceId,
  ]).filter((value) => typeof value === "string" && value.trim()))];
  if (!sourceIds.length) return new Prisma.Decimal(0);
  const [collectionResult, pendingRemittanceResult, allocations] = await Promise.all([
    tx.distributorCashEvent.aggregate({
      where: {
        distributorId,
        eventType: "CUSTOMER_COLLECTION",
        status: { in: ["VERIFIED", "POSTED"] },
        OR: [
          { orderId: { in: sourceIds } },
          { accountingDocumentId: { in: sourceIds } },
        ],
      },
      _sum: { amount: true },
    }),
    tx.distributorRemittanceBatch.aggregate({
      where: { distributorId, status: "PENDING_REVIEW" },
      _sum: { amount: true },
    }),
    loadDocumentAllocations(tx, codDocumentIds),
  ]);
  const appliedByDocument = sumDocumentAllocations(allocations, codDocumentIds);
  const alreadyApplied = [...appliedByDocument.values()].reduce(
    (sum, total) => sum.plus(total.applied),
    new Prisma.Decimal(0),
  );
  const pendingRemittance = new Prisma.Decimal(String(pendingRemittanceResult._sum.amount || 0));
  return Prisma.Decimal.max(
    new Prisma.Decimal(String(collectionResult._sum.amount || 0))
      .minus(alreadyApplied)
      .minus(pendingRemittance),
    0,
  );
};

export const getDistributorCashPosition = async ({ distributorId, client = prisma } = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  const party = await client.accountingParty.findUnique({
    where: {
      partyType_sourceEntityId: {
        partyType: "DISTRIBUTOR",
        sourceEntityId: distributorId,
      },
    },
    select: { id: true },
  });
  if (!party) {
    return {
      outstandingReceivable: "0.00",
      pendingRemittance: "0.00",
      refundPayable: "0.00",
      verifiedCustomerCollections: "0.00",
      remittedOrPending: "0.00",
      companyReceiptRecorded: "0.00",
      cashHeldByDistributor: "0.00",
      availableToRemit: "0.00",
      availableToOffset: "0.00",
    };
  }

  const [
    receivableDocuments,
    pendingResult,
    payableResult,
    collectionResult,
    remittanceResult,
    verifiedRemittanceResult,
    settlementResult,
  ] = await Promise.all([
    client.accountingDocument.findMany({
      where: {
        partyId: party.id,
        side: "RECEIVABLE",
        sourceType: { in: DISTRIBUTOR_RECEIVABLE_SOURCE_TYPES },
        status: { in: ["OPEN", "PARTIALLY_PAID"] },
      },
      select: { id: true, sourceId: true, sourceType: true, documentType: true, remainingAmount: true },
    }),
    client.distributorRemittanceBatch.aggregate({
      where: { distributorId, status: "PENDING_REVIEW" },
      _sum: { amount: true },
    }),
    client.accountingDocument.aggregate({
      where: { partyId: party.id, side: "PAYABLE", sourceType: "DISTRIBUTOR_CUSTOMER_REFUND", status: { in: ["OPEN", "PARTIALLY_PAID"] } },
      _sum: { remainingAmount: true },
    }),
    client.distributorCashEvent.aggregate({
      where: { distributorId, eventType: "CUSTOMER_COLLECTION", status: { in: ["VERIFIED", "POSTED"] } },
      _sum: { amount: true },
    }),
    client.distributorRemittanceBatch.aggregate({
      where: { distributorId, status: { in: ["PENDING_REVIEW", "VERIFIED"] } },
      _sum: { amount: true },
    }),
    client.distributorRemittanceBatch.aggregate({
      where: { distributorId, status: "VERIFIED" },
      _sum: { amount: true },
    }),
    client.distributorBalanceSettlement.aggregate({
      where: { distributorId, direction: "COMPANY_COLLECTS", status: "POSTED" },
      _sum: { cashAmount: true },
    }),
  ]);
  const outstanding = sumDocumentBalances(receivableDocuments);
  const pending = new Prisma.Decimal(String(pendingResult._sum.amount || 0));
  const refundPayable = new Prisma.Decimal(String(payableResult._sum.remainingAmount || 0));
  const verifiedCustomerCollections = new Prisma.Decimal(String(collectionResult._sum.amount || 0));
  const settledCompanyReceipts = new Prisma.Decimal(String(settlementResult._sum.cashAmount || 0));
  const remittedOrPending = new Prisma.Decimal(String(remittanceResult._sum.amount || 0))
    .plus(settledCompanyReceipts);
  const companyReceiptRecorded = new Prisma.Decimal(String(verifiedRemittanceResult._sum.amount || 0))
    .plus(settledCompanyReceipts);
  const availableReceivable = Prisma.Decimal.max(outstanding.minus(pending), 0);
  const hubSaleReceivable = sumDocumentBalances(receivableDocuments.filter((document) =>
    ["DISTRIBUTOR_HUB_SALE", "DISTRIBUTOR_HUB_SALE_RETURN"].includes(document.sourceType),
  ));
  const allCodDocuments = await client.accountingDocument.findMany({
    where: {
      partyId: party.id,
      side: "RECEIVABLE",
      sourceType: "DISTRIBUTOR_COD_SALE",
    },
    select: { id: true },
  });
  const codDocumentIds = allCodDocuments.map((document) => document.id);
  const codAllocations = await loadDocumentAllocations(client, codDocumentIds);
  const codApplied = [...sumDocumentAllocations(codAllocations, codDocumentIds).values()]
    .reduce((sum, total) => sum.plus(total.applied), new Prisma.Decimal(0));
  const cashHeldByDistributor = Prisma.Decimal.max(
    verifiedCustomerCollections.minus(codApplied).minus(pending),
    0,
  )
    .plus(Prisma.Decimal.max(hubSaleReceivable, 0));
  const availableToRemit = Prisma.Decimal.min(availableReceivable, cashHeldByDistributor);
  return {
    outstandingReceivable: outstanding.toFixed(2),
    pendingRemittance: pending.toFixed(2),
    refundPayable: refundPayable.toFixed(2),
    verifiedCustomerCollections: verifiedCustomerCollections.toFixed(2),
    remittedOrPending: remittedOrPending.toFixed(2),
    companyReceiptRecorded: companyReceiptRecorded.toFixed(2),
    cashHeldByDistributor: cashHeldByDistributor.toFixed(2),
    availableToRemit: availableToRemit.toFixed(2),
    availableToOffset: Prisma.Decimal.min(availableReceivable, refundPayable).toFixed(2),
  };
};

export const getDistributorCashPositions = async ({ distributorIds = [], client = prisma } = {}) => {
  const ids = [...new Set(distributorIds.filter((id) => typeof id === "string" && id.trim()))];
  if (!ids.length) return new Map();
  const parties = await client.accountingParty.findMany({
    where: { partyType: "DISTRIBUTOR", sourceEntityId: { in: ids } },
    select: { id: true, sourceEntityId: true },
  });
  if (!parties.length) {
    return new Map(ids.map((id) => [id, {
      outstandingReceivable: "0.00",
      pendingRemittance: "0.00",
      refundPayable: "0.00",
      verifiedCustomerCollections: "0.00",
      remittedOrPending: "0.00",
      companyReceiptRecorded: "0.00",
      cashHeldByDistributor: "0.00",
      availableToRemit: "0.00",
      availableToOffset: "0.00",
    }]));
  }
  const partyIdToDistributorId = new Map(parties.map((party) => [party.id, party.sourceEntityId]));
  const [documentBalances, remittanceBatches, collectionEvents, companySettlements, codDocuments] = await Promise.all([
    client.accountingDocument.groupBy({
      by: ["partyId", "side", "sourceType", "documentType"],
      where: {
        partyId: { in: parties.map((party) => party.id) },
        status: { in: ["OPEN", "PARTIALLY_PAID"] },
        sourceType: {
          in: [
            ...DISTRIBUTOR_RECEIVABLE_SOURCE_TYPES,
            "DISTRIBUTOR_CUSTOMER_REFUND",
          ],
        },
      },
      _sum: { remainingAmount: true },
    }),
    client.distributorRemittanceBatch.groupBy({
      by: ["distributorId", "status"],
      where: { distributorId: { in: ids }, status: { in: ["PENDING_REVIEW", "VERIFIED"] } },
      _sum: { amount: true },
    }),
    client.distributorCashEvent.groupBy({
      by: ["distributorId"],
      where: {
        distributorId: { in: ids },
        eventType: "CUSTOMER_COLLECTION",
        status: { in: ["VERIFIED", "POSTED"] },
      },
      _sum: { amount: true },
    }),
    client.distributorBalanceSettlement.groupBy({
      by: ["distributorId"],
      where: {
        distributorId: { in: ids },
        direction: "COMPANY_COLLECTS",
        status: "POSTED",
      },
      _sum: { cashAmount: true },
    }),
    client.accountingDocument.findMany({
      where: {
        partyId: { in: parties.map((party) => party.id) },
        side: "RECEIVABLE",
        sourceType: "DISTRIBUTOR_COD_SALE",
      },
      select: { id: true, partyId: true },
    }),
  ]);
  const codAllocations = await loadDocumentAllocations(client, codDocuments.map((document) => document.id));
  const codAppliedByDocument = sumDocumentAllocations(
    codAllocations,
    codDocuments.map((document) => document.id),
  );
  const codDocumentToDistributorId = new Map(codDocuments.map((document) => [
    document.id,
    partyIdToDistributorId.get(document.partyId),
  ]));
  const codAppliedByDistributor = new Map();
  for (const [documentId, total] of codAppliedByDocument) {
    const distributorId = codDocumentToDistributorId.get(documentId);
    if (!distributorId) continue;
    codAppliedByDistributor.set(
      distributorId,
      (codAppliedByDistributor.get(distributorId) || new Prisma.Decimal(0)).plus(total.applied),
    );
  }
  const balances = new Map(ids.map((id) => [id, {
    outstanding: new Prisma.Decimal(0),
    hubReceivable: new Prisma.Decimal(0),
    refund: new Prisma.Decimal(0),
    pending: new Prisma.Decimal(0),
    collected: new Prisma.Decimal(0),
    remittedOrPending: new Prisma.Decimal(0),
    companyReceiptRecorded: new Prisma.Decimal(0),
  }]));
  for (const document of documentBalances) {
    const distributorId = partyIdToDistributorId.get(document.partyId);
    const balance = balances.get(distributorId);
    if (!balance) continue;
    const amount = new Prisma.Decimal(String(document._sum.remainingAmount || 0));
    if (document.side === "RECEIVABLE" && DISTRIBUTOR_RECEIVABLE_SOURCE_TYPES.includes(document.sourceType)) {
      const signedAmount = document.documentType === "CREDIT_NOTE" ? amount.negated() : amount;
      balance.outstanding = balance.outstanding.plus(signedAmount);
      if (["DISTRIBUTOR_HUB_SALE", "DISTRIBUTOR_HUB_SALE_RETURN"].includes(document.sourceType)) {
        balance.hubReceivable = balance.hubReceivable.plus(signedAmount);
      }
    } else if (document.side === "PAYABLE" && document.sourceType === "DISTRIBUTOR_CUSTOMER_REFUND") {
      balance.refund = balance.refund.plus(amount);
    }
  }
  for (const batch of remittanceBatches) {
    const balance = balances.get(batch.distributorId);
    if (!balance) continue;
    const amount = new Prisma.Decimal(String(batch._sum.amount || 0));
    balance.remittedOrPending = balance.remittedOrPending.plus(amount);
    if (batch.status === "PENDING_REVIEW") balance.pending = balance.pending.plus(amount);
    if (batch.status === "VERIFIED") {
      balance.companyReceiptRecorded = balance.companyReceiptRecorded.plus(amount);
    }
  }
  for (const event of collectionEvents) {
    const balance = balances.get(event.distributorId);
    if (balance) balance.collected = new Prisma.Decimal(String(event._sum.amount || 0));
  }
  for (const settlement of companySettlements) {
    const balance = balances.get(settlement.distributorId);
    if (!balance) continue;
    const amount = new Prisma.Decimal(String(settlement._sum.cashAmount || 0));
    balance.remittedOrPending = balance.remittedOrPending.plus(amount);
    balance.companyReceiptRecorded = balance.companyReceiptRecorded.plus(amount);
  }
  return new Map([...balances].map(([id, balance]) => {
    const availableReceivable = Prisma.Decimal.max(balance.outstanding.minus(balance.pending), 0);
    const codApplied = codAppliedByDistributor.get(id) || new Prisma.Decimal(0);
    const cashHeldByDistributor = Prisma.Decimal.max(balance.collected.minus(codApplied).minus(balance.pending), 0)
      .plus(Prisma.Decimal.max(balance.hubReceivable, 0));
    const available = Prisma.Decimal.min(availableReceivable, cashHeldByDistributor);
    return [id, {
      outstandingReceivable: balance.outstanding.toFixed(2),
      pendingRemittance: balance.pending.toFixed(2),
      refundPayable: balance.refund.toFixed(2),
      verifiedCustomerCollections: balance.collected.toFixed(2),
      remittedOrPending: balance.remittedOrPending.toFixed(2),
      companyReceiptRecorded: balance.companyReceiptRecorded.toFixed(2),
      cashHeldByDistributor: cashHeldByDistributor.toFixed(2),
      availableToRemit: available.toFixed(2),
      availableToOffset: Prisma.Decimal.min(availableReceivable, balance.refund).toFixed(2),
    }];
  }));
};

export const getDistributorCodEvidenceReport = async ({ distributorId, client = prisma } = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  const party = await client.accountingParty.findUnique({
    where: {
      partyType_sourceEntityId: {
        partyType: "DISTRIBUTOR",
        sourceEntityId: distributorId,
      },
    },
    select: { id: true },
  });
  if (!party) {
    return {
      grossCod: "0.00",
      collectedCod: "0.00",
      pendingRemittance: "0.00",
      verifiedRemittance: "0.00",
      rejectedRemittance: "0.00",
      openCodReceivable: "0.00",
      collectedButUnremitted: "0.00",
      treasuryReceiptRecorded: "0.00",
      offsetApplied: "0.00",
      variance: "0.00",
      status: "NO_COD_ACTIVITY",
      remittances: [],
    };
  }

  const [documents, collectionEvents, remittances, settlements] = await Promise.all([
    client.accountingDocument.findMany({
      where: {
        partyId: party.id,
        side: "RECEIVABLE",
        sourceType: "DISTRIBUTOR_COD_SALE",
      },
      orderBy: [{ issueDate: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        sourceId: true,
        documentNumber: true,
        originalAmount: true,
        allocatedAmount: true,
        remainingAmount: true,
        status: true,
        issueDate: true,
      },
    }),
    client.distributorCashEvent.findMany({
      where: {
        distributorId,
        eventType: "CUSTOMER_COLLECTION",
        status: { in: ["VERIFIED", "POSTED"] },
      },
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        orderId: true,
        amount: true,
        status: true,
        externalReference: true,
        evidenceUrl: true,
        occurredAt: true,
        journalEntryId: true,
        accountingDocumentId: true,
      },
    }),
    client.distributorRemittanceBatch.findMany({
      where: { distributorId },
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
      take: 100,
      select: {
        id: true,
        amount: true,
        receivedAt: true,
        reference: true,
        evidenceUrl: true,
        status: true,
        settlementScope: true,
        reviewedAt: true,
        reviewNotes: true,
        financialAccountId: true,
        financialAccount: { select: { id: true, accountName: true, accountType: true } },
        events: {
          where: { eventType: "COMPANY_REMITTANCE" },
          take: 1,
          select: { id: true, status: true, journalEntryId: true, cashTransactionId: true, accountingDocumentId: true },
        },
      },
    }),
    client.distributorBalanceSettlement.findMany({
      where: {
        distributorId,
        direction: "COMPANY_COLLECTS",
        status: "POSTED",
      },
      orderBy: [{ postedAt: "desc" }, { id: "desc" }],
      take: 100,
      select: {
        id: true,
        cashAmount: true,
        offsetAmount: true,
        reference: true,
        journalEntryId: true,
        cashTransactionId: true,
        postedAt: true,
      },
    }),
  ]);

  const codDocumentIds = documents.map((document) => document.id).filter(Boolean);
  const settlementIds = settlements.map((settlement) => settlement.id);
  const allocations = codDocumentIds.length || settlementIds.length
    ? await client.accountingAllocation.findMany({
      where: {
        OR: [
          ...(codDocumentIds.length ? [{ documentId: { in: codDocumentIds } }] : []),
          ...(settlementIds.length ? [{ settlementBatchId: { in: settlementIds } }] : []),
        ],
      },
      select: {
        id: true,
        documentId: true,
        amount: true,
        allocationType: true,
        reversesAllocationId: true,
        journalEntryId: true,
        settlementBatchId: true,
      },
    })
    : [];
  const allocationsByDocument = sumDocumentAllocations(allocations, codDocumentIds);
  const codApplied = [...allocationsByDocument.values()].reduce(
    (sum, total) => sum.plus(total.applied),
    new Prisma.Decimal(0),
  );
  const codCashApplied = [...allocationsByDocument.values()].reduce(
    (sum, total) => sum.plus(total.cash),
    new Prisma.Decimal(0),
  );
  const cashByJournal = sumCashAllocationsBy(allocations, codDocumentIds, "journalEntryId");
  const cashBySettlement = sumCashAllocationsBy(allocations, codDocumentIds, "settlementBatchId");
  const grossCod = documents.reduce(
    (sum, document) => sum.plus(new Prisma.Decimal(String(document.originalAmount || 0))),
    new Prisma.Decimal(0),
  );
  const openCodReceivable = documents.reduce(
    (sum, document) => sum.plus(new Prisma.Decimal(String(document.remainingAmount || 0))),
    new Prisma.Decimal(0),
  );
  const codSourceIds = new Set(documents.flatMap((document) => [document.id, document.sourceId]));
  const codCollectionEvents = collectionEvents.filter((event) =>
    codSourceIds.has(event.orderId) || codSourceIds.has(event.accountingDocumentId),
  );
  const collectedCod = codCollectionEvents.reduce(
    (sum, event) => sum.plus(new Prisma.Decimal(String(event.amount || 0))),
    new Prisma.Decimal(0),
  );
  const pendingRemittance = remittances
    .filter((batch) => batch.status === "PENDING_REVIEW")
    .reduce((sum, batch) => sum.plus(new Prisma.Decimal(String(batch.amount || 0))), new Prisma.Decimal(0));
  const verifiedRemittance = remittances
    .filter((batch) => batch.status === "VERIFIED")
    .reduce((sum, batch) => {
      const journalEntryId = batch.events?.[0]?.journalEntryId;
      return sum.plus(journalEntryId ? (cashByJournal.get(journalEntryId) || new Prisma.Decimal(0)) : 0);
    }, new Prisma.Decimal(0));
  const rejectedRemittance = remittances
    .filter((batch) => batch.status === "REJECTED")
    .reduce((sum, batch) => sum.plus(new Prisma.Decimal(String(batch.amount || 0))), new Prisma.Decimal(0));
  const settlementReceipt = settlements.reduce(
    (sum, settlement) => sum.plus(cashBySettlement.get(settlement.id) || new Prisma.Decimal(0)),
    new Prisma.Decimal(0),
  );
  const treasuryReceiptRecorded = codCashApplied;
  const offsetApplied = codApplied.minus(codCashApplied);
  const collectedButUnremitted = Prisma.Decimal.max(
    collectedCod.minus(pendingRemittance).minus(codApplied),
    0,
  );
  const variance = collectedButUnremitted.minus(openCodReceivable);

  const status = pendingRemittance.greaterThan(0)
    ? "PENDING_REMITTANCE_REVIEW"
    : variance.abs().greaterThan(0)
      ? "REQUIRES_RECONCILIATION"
      : grossCod.greaterThan(0)
        ? "RECONCILED"
        : "NO_COD_ACTIVITY";

  return {
    grossCod: grossCod.toFixed(2),
    collectedCod: collectedCod.toFixed(2),
    pendingRemittance: pendingRemittance.toFixed(2),
    verifiedRemittance: verifiedRemittance.toFixed(2),
    rejectedRemittance: rejectedRemittance.toFixed(2),
    offsetApplied: offsetApplied.toFixed(2),
    openCodReceivable: openCodReceivable.toFixed(2),
    collectedButUnremitted: collectedButUnremitted.toFixed(2),
    treasuryReceiptRecorded: treasuryReceiptRecorded.toFixed(2),
    settlementReceipt: settlementReceipt.toFixed(2),
    variance: variance.toFixed(2),
    status,
    codDocuments: documents,
    collectionEvents,
    remittances,
    settlements,
  };
};

export const listDistributorSettlementOffsets = async ({ distributorId, take = 50, client = prisma } = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  if (!Number.isInteger(Number(take)) || Number(take) < 1 || Number(take) > 100) {
    throw fail("Settlement offset page size must be from 1 to 100.", 400, "INVALID_PAGE_SIZE");
  }
  return client.distributorSettlementOffset.findMany({
    where: { distributorId },
    orderBy: [{ approvedAt: "desc" }, { id: "desc" }],
    take: Number(take),
    select: {
      id: true,
      amount: true,
      approvedAt: true,
      approvedByAccountId: true,
      notes: true,
      journalEntryId: true,
      idempotencyKey: true,
    },
  });
};

export const netDistributorRefundPayable = async ({
  distributorId,
  amount,
  idempotencyKey,
  reviewerAccountId = null,
  notes = null,
  actorContext = {},
  client = prisma,
  journalPoster = postJournalEntry,
  allocationService = allocatePaymentToDocuments,
  now = new Date(),
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  const offsetAmount = parseMoney(amount);
  const normalizedKey = validateText(idempotencyKey, "Idempotency key", 120, { required: true });
  const reviewNotes = validateText(notes, "Netting notes", 2000);
  const offsetKey = `DISTRIBUTOR_SETTLEMENT_NETTING:${normalizedKey}`;
  const journalKey = offsetKey;

  try {
    return await runSerializable(client, async (tx) => {
      const replay = await tx.distributorSettlementOffset.findUnique({
        where: { idempotencyKey: offsetKey },
      });
      if (replay) {
        if (
          replay.distributorId !== distributorId ||
          !new Prisma.Decimal(String(replay.amount)).equals(offsetAmount)
        ) {
          throw fail("This idempotency key was already used with different settlement details.", 409, "IDEMPOTENCY_KEY_REUSED");
        }
        return { success: true, offset: replay, isReplay: true };
      }

      const { party } = await ensureDistributorParty(tx, distributorId);
      const [receivableDocuments, payableResult, pendingResult] = await Promise.all([
        tx.accountingDocument.findMany({
          where: {
            partyId: party.id,
            side: "RECEIVABLE",
            sourceType: { in: DISTRIBUTOR_RECEIVABLE_SOURCE_TYPES },
            status: { in: ["OPEN", "PARTIALLY_PAID"] },
          },
          select: { documentType: true, remainingAmount: true },
        }),
        tx.accountingDocument.aggregate({
          where: {
            partyId: party.id,
            side: "PAYABLE",
            sourceType: "DISTRIBUTOR_CUSTOMER_REFUND",
            status: { in: ["OPEN", "PARTIALLY_PAID"] },
          },
          _sum: { remainingAmount: true },
        }),
        tx.distributorRemittanceBatch.aggregate({
          where: { distributorId, status: "PENDING_REVIEW" },
          _sum: { amount: true },
        }),
      ]);
      const receivable = sumDocumentBalances(receivableDocuments);
      const payable = new Prisma.Decimal(String(payableResult._sum.remainingAmount || 0));
      const pendingRemittance = new Prisma.Decimal(String(pendingResult._sum.amount || 0));
      const availableReceivable = Prisma.Decimal.max(receivable.minus(pendingRemittance), 0);
      const availableToOffset = Prisma.Decimal.min(availableReceivable, payable);
      if (offsetAmount.greaterThan(availableToOffset)) {
        throw fail(
          `Offset exceeds the available verified balances of NPR ${availableToOffset.toFixed(2)}.`,
          409,
          "OFFSET_EXCEEDS_AVAILABLE_BALANCE",
        );
      }

      const journal = await journalPoster({
        transactionDate: now,
        sourceType: "DISTRIBUTOR_SETTLEMENT_NETTING",
        sourceId: normalizedKey,
        idempotencyKey: journalKey,
        referenceNumber: `NET-${distributorId.slice(-8)}`,
        description: `Admin-approved offset of distributor receivable and refund payable`,
        createdBy: reviewerAccountId || "admin",
        lines: [
          {
            accountCode: "2190",
            debit: offsetAmount.toNumber(),
            credit: 0,
            accountingPartyId: party.id,
            description: "Clear verified payable for distributor-funded customer refund",
          },
          {
            accountCode: "1190",
            debit: 0,
            credit: offsetAmount.toNumber(),
            accountingPartyId: party.id,
            description: "Apply distributor receivable against approved refund payable",
          },
        ],
      }, { client: tx });
      if (!journal) throw fail("Settlement offset journal could not be posted.", 500, "OFFSET_ACCOUNTING_FAILED");

      const [receivableAllocation, payableAllocation] = await Promise.all([
        allocationService({
          partyId: party.id,
          side: "RECEIVABLE",
          amount: offsetAmount,
          journalEntryId: journal.id,
          sourceTypes: ["DISTRIBUTOR_COD_SALE", "DISTRIBUTOR_HUB_SALE"],
          notes: `Admin-approved offset against distributor refund payable. ${reviewNotes || ""}`.trim(),
          idempotencyKey: `${offsetKey}:AR`,
        }, { client: tx }),
        allocationService({
          partyId: party.id,
          side: "PAYABLE",
          amount: offsetAmount,
          journalEntryId: journal.id,
          sourceTypes: ["DISTRIBUTOR_CUSTOMER_REFUND"],
          notes: `Admin-approved offset against distributor receivable. ${reviewNotes || ""}`.trim(),
          idempotencyKey: `${offsetKey}:AP`,
        }, { client: tx }),
      ]);
      if (
        !receivableAllocation.unallocatedAmount.equals(0) ||
        !payableAllocation.unallocatedAmount.equals(0)
      ) {
        throw fail("The offset could not be fully allocated to both distributor balances.", 409, "OFFSET_ALLOCATION_INCOMPLETE");
      }

      const offset = await tx.distributorSettlementOffset.create({
        data: {
          distributorId,
          amount: offsetAmount,
          journalEntryId: journal.id,
          idempotencyKey: offsetKey,
          approvedByAccountId: reviewerAccountId,
          approvedAt: now,
          notes: reviewNotes,
        },
      });
      await recordSystemAudit({
        ...actorContext,
        actorId: reviewerAccountId,
        actorRole: "ADMIN",
        portalSource: "ADMIN",
      }, {
        action: "DISTRIBUTOR_REFUND_RECEIVABLE_NETTING_APPROVED",
        entityType: "DistributorSettlementOffset",
        entityId: offset.id,
        beforeState: {
          openCodReceivable: receivable.toFixed(2),
          openRefundPayable: payable.toFixed(2),
          pendingRemittance: pendingRemittance.toFixed(2),
        },
        afterState: {
          amount: offsetAmount.toFixed(2),
          journalEntryId: journal.id,
          notes: reviewNotes,
        },
      }, { client: tx });
      return { success: true, offset, journalEntryId: journal.id, isReplay: false };
    });
  } catch (error) {
    if (error?.code === "P2034") {
      throw fail("Distributor balances changed while approving the offset. Refresh and retry.", 409, "OFFSET_CONCURRENCY_CONFLICT");
    }
    if (error?.code === "P2002") {
      const replay = await client.distributorSettlementOffset.findUnique({
        where: { idempotencyKey: offsetKey },
      });
      if (replay) {
        if (
          replay.distributorId !== distributorId ||
          !new Prisma.Decimal(String(replay.amount)).equals(offsetAmount)
        ) {
          throw fail("This idempotency key was already used with different settlement details.", 409, "IDEMPOTENCY_KEY_REUSED");
        }
        return { success: true, offset: replay, isReplay: true };
      }
    }
    throw error;
  }
};

export const listDistributorRemittances = async ({ distributorId, take = 50, cursor = null, client = prisma } = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  const pageSize = Number(take);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw fail("Remittance page size must be from 1 to 100.", 400, "INVALID_PAGE_SIZE");
  }
  return client.distributorRemittanceBatch.findMany({
    where: { distributorId },
    orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
    ...(cursor ? { cursor: { id: String(cursor) }, skip: 1 } : {}),
    take: pageSize,
    select: {
      id: true,
      amount: true,
      receivedAt: true,
      reference: true,
      evidenceUrl: true,
      status: true,
      settlementScope: true,
      reviewedAt: true,
      reviewNotes: true,
      financialAccount: { select: { id: true, accountName: true } },
      events: {
        where: { eventType: "COMPANY_REMITTANCE" },
        take: 1,
        select: { id: true, status: true, journalEntryId: true, cashTransactionId: true },
      },
    },
  });
};

export const settleDistributorRefundPayable = async ({
  distributorId,
  accountingDocumentId,
  financialAccountId,
  amount,
  idempotencyKey,
  reviewerAccountId = null,
  reason = null,
  actorContext = {},
  client = prisma,
  paymentAccountingPoster = postSupplierPaymentAccounting,
  now = new Date(),
} = {}) => {
  if (!distributorId || !accountingDocumentId || !financialAccountId) {
    throw fail("Distributor, payable, and treasury account are required.");
  }
  const payoutAmount = parseMoney(amount);
  const normalizedKey = validateText(idempotencyKey, "Idempotency key", 150, { required: true });
  const payoutReason = validateText(reason, "Refund payout reason", 2000);

  try {
    return await runSerializable(client, async (tx) => {
      const eventKey = `DISTRIBUTOR_REFUND_PAYOUT:${normalizedKey}`;
      const replay = await tx.distributorCashEvent.findUnique({ where: { idempotencyKey: eventKey } });
      if (replay) {
        if (
          replay.distributorId !== distributorId ||
          replay.accountingDocumentId !== accountingDocumentId ||
          !new Prisma.Decimal(String(replay.amount)).equals(payoutAmount)
        ) {
          throw fail("This payout idempotency key was already used with different details.", 409, "IDEMPOTENCY_KEY_REUSED");
        }
        return { success: true, cashEvent: replay, isReplay: true };
      }

      const { distributor, party } = await ensureDistributorParty(tx, distributorId);
      const document = await tx.accountingDocument.findFirst({
        where: {
          id: accountingDocumentId,
          partyId: party.id,
          side: "PAYABLE",
          sourceType: "DISTRIBUTOR_CUSTOMER_REFUND",
          status: { in: ["OPEN", "PARTIALLY_PAID"] },
        },
      });
      if (!document) throw fail("Open verified distributor refund payable was not found.", 404, "REFUND_PAYABLE_NOT_FOUND");
      const exchangeSourcePrefix = "EXCHANGE-";
      const isExchangeRefund = document.sourceId.startsWith(exchangeSourcePrefix);
      const exchangeRequestId = isExchangeRefund
        ? document.sourceId.slice(exchangeSourcePrefix.length)
        : null;
      if (isExchangeRefund && !exchangeRequestId) {
        throw fail("The exchange refund payable has an invalid source.", 409, "INVALID_REFUND_SOURCE");
      }
      if (payoutAmount.greaterThan(new Prisma.Decimal(String(document.remainingAmount)))) {
        throw fail("Payout exceeds the remaining distributor refund payable.", 409, "PAYOUT_EXCEEDS_PAYABLE");
      }

      const account = await tx.financialAccount.findUnique({
        where: { id: financialAccountId },
        include: { accountingAccount: { select: { accountType: true, normalBalance: true } } },
      });
      if (
        !account ||
        account.status !== "ACTIVE" ||
        account.currency !== "NPR" ||
        !["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase())
      ) {
        throw fail("Selected active NPR treasury account was not found.", 404, "TREASURY_ACCOUNT_NOT_FOUND");
      }
      if (account.accountingAccountId && (
        account.accountingAccount?.accountType !== "ASSET" ||
        account.accountingAccount?.normalBalance !== "DEBIT"
      )) {
        throw fail("The selected treasury account must map to a debit-balance asset account.", 409, "INVALID_TREASURY_GL_MAPPING");
      }
      if (Number(account.currentBalance) < payoutAmount.toNumber()) {
        throw fail("The selected treasury account does not have enough available balance.", 409, "INSUFFICIENT_TREASURY_BALANCE");
      }

      const journal = await paymentAccountingPoster({
        payableId: document.id,
        payeeName: distributor.name,
        amount: payoutAmount.toNumber(),
        settlementAmount: payoutAmount.toNumber(),
        fromAccountType: String(account.accountType).toUpperCase(),
        cashAccountId: account.accountingAccountId || null,
        accountingPartyId: party.id,
        payableAccountCode: "2190",
        referenceNumber: `DREF-${document.id}`,
        idempotencyKey: eventKey,
        client: tx,
      });
      if (!journal) throw fail("Distributor refund payout accounting could not be posted.", 500, "REFUND_PAYOUT_ACCOUNTING_FAILED");

      const allocation = await allocatePaymentToDocuments({
        partyId: party.id,
        side: "PAYABLE",
        amount: payoutAmount,
        journalEntryId: journal.id,
        targetDocumentIds: [document.id],
        idempotencyKey: eventKey,
        notes: `Settle distributor refund payable ${document.documentNumber}.`,
      }, { client: tx });
      if (!allocation.unallocatedAmount.equals(0)) {
        throw fail("Payout could not be fully allocated to the selected refund payable.", 409, "PAYOUT_ALLOCATION_INCOMPLETE");
      }

      const balanceUpdate = await tx.financialAccount.updateMany({
        where: { id: account.id, status: "ACTIVE", currentBalance: { gte: payoutAmount.toNumber() } },
        data: { currentBalance: { decrement: payoutAmount.toNumber() } },
      });
      if (balanceUpdate.count !== 1) {
        throw fail("Treasury balance changed during payout. Refresh and retry.", 409, "TREASURY_BALANCE_CONFLICT");
      }
      const cashTransaction = await tx.cashTransaction.create({
        data: {
          idempotencyKey: eventKey,
          amount: payoutAmount.toNumber(),
          type: "OUTFLOW",
          fromAccountId: account.id,
          category: "REFUND",
          partyName: distributor.name,
          invoiceNumber: document.documentNumber,
          referenceId: document.sourceId,
          description: `Payout against verified distributor refund ${document.documentNumber}`,
          date: now,
        },
      });
      const cashEvent = await tx.distributorCashEvent.create({
        data: {
          distributorId,
          ...(isExchangeRefund
            ? { orderExchangeRequestId: exchangeRequestId }
            : { customerReturnId: document.sourceId }),
          accountingDocumentId: document.id,
          eventType: "DISTRIBUTOR_REFUND_REIMBURSEMENT",
          amount: payoutAmount,
          status: "POSTED",
          paymentMethod: String(account.accountType).toUpperCase(),
          idempotencyKey: eventKey,
          occurredAt: now,
          recordedByAccountId: reviewerAccountId,
          verifiedByAccountId: reviewerAccountId,
          verifiedAt: now,
          journalEntryId: journal.id,
          cashTransactionId: cashTransaction.id,
          notes: payoutReason || "Admin payout against verified distributor customer-refund payable.",
        },
      });
      await recordSystemAudit({
        ...actorContext,
        actorId: reviewerAccountId,
        actorRole: "ADMIN",
        portalSource: "ADMIN",
      }, {
        action: "DISTRIBUTOR_REFUND_PAYABLE_SETTLED",
        entityType: "AccountingDocument",
        entityId: document.id,
        beforeState: { remainingAmount: document.remainingAmount.toString() },
        afterState: {
          amount: payoutAmount.toFixed(2),
          reason: payoutReason,
          journalEntryId: journal.id,
          cashTransactionId: cashTransaction.id,
          cashEventId: cashEvent.id,
        },
      }, { client: tx });
      return { success: true, cashEvent, isReplay: false };
    });
  } catch (error) {
    if (error?.code === "P2034") {
      throw fail("Another payout changed this payable or treasury balance. Refresh and retry.", 409, "PAYOUT_CONFLICT");
    }
    if (String(error?.message || "").includes("changed during payment allocation")) {
      throw fail("Another payout changed this payable. Refresh and retry.", 409, "PAYOUT_CONFLICT");
    }
    if (error?.code === "P2002") {
      const replay = await client.distributorCashEvent.findUnique({
        where: { idempotencyKey: `DISTRIBUTOR_REFUND_PAYOUT:${normalizedKey}` },
      });
      if (
        replay &&
        replay.distributorId === distributorId &&
        replay.accountingDocumentId === accountingDocumentId &&
        new Prisma.Decimal(String(replay.amount)).equals(payoutAmount)
      ) {
        return { success: true, cashEvent: replay, isReplay: true };
      }
    }
    throw error;
  }
};

export const submitDistributorRemittance = async ({
  distributorId,
  amount,
  reference,
  evidenceUrl = null,
  settlementScope = "ALL_RECEIVABLES",
  idempotencyKey,
  recordedByAccountId = null,
  client = prisma,
  now = new Date(),
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  const decAmount = parseMoney(amount);
  const normalizedReference = validateText(reference, "Transfer reference", 191, { required: true });
  const normalizedEvidenceUrl = validateText(evidenceUrl, "Evidence URL", 2000, { required: true });
  if (!/^https:\/\//i.test(normalizedEvidenceUrl)) {
    throw fail("Evidence URL must use HTTPS.", 400, "INVALID_EVIDENCE_URL");
  }
  const normalizedScope = String(settlementScope || "").trim().toUpperCase();
  if (!["ALL_RECEIVABLES", "ONLINE_COD"].includes(normalizedScope)) {
    throw fail("Remittance scope must be ALL_RECEIVABLES or ONLINE_COD.", 400, "INVALID_REMITTANCE_SCOPE");
  }
  const normalizedKey = validateText(idempotencyKey, "Idempotency key", 160, { required: true });
  if (typeof recordedByAccountId !== "string" || !recordedByAccountId.trim()) {
    throw fail("An authenticated remittance actor is required.", 401, "REMITTANCE_ACTOR_REQUIRED");
  }

  try {
    return await client.$transaction(async (tx) => {
      const replay = await tx.distributorRemittanceBatch.findUnique({
        where: { idempotencyKey: normalizedKey },
      });
      if (replay) {
        if (
          replay.distributorId !== distributorId ||
          !new Prisma.Decimal(String(replay.amount)).equals(decAmount) ||
          replay.reference !== normalizedReference ||
          (replay.settlementScope || "ALL_RECEIVABLES") !== normalizedScope
        ) {
          throw fail("This idempotency key was already used with different remittance details.", 409, "IDEMPOTENCY_KEY_REUSED");
        }
        return { success: true, remittance: replay, isReplay: true };
      }

      const { party } = await ensureDistributorParty(tx, distributorId);
      const [outstanding, pendingResult] = await Promise.all([
        getDistributorReceivableBalance(tx, party.id),
        tx.distributorRemittanceBatch.aggregate({
          where: { distributorId, status: "PENDING_REVIEW" },
          _sum: { amount: true },
        }),
      ]);
      const pending = new Prisma.Decimal(String(pendingResult._sum.amount || 0));
      const availableReceivable = Prisma.Decimal.max(outstanding.minus(pending), 0);
      const receivableDocuments = await tx.accountingDocument.findMany({
        where: {
          partyId: party.id,
          side: "RECEIVABLE",
          sourceType: { in: DISTRIBUTOR_RECEIVABLE_SOURCE_TYPES },
          status: { in: ["OPEN", "PARTIALLY_PAID"] },
          remainingAmount: { gt: 0 },
        },
        select: { id: true, sourceId: true, sourceType: true, documentType: true, remainingAmount: true },
      });
      const codDocuments = receivableDocuments.filter((document) => document.sourceType === "DISTRIBUTOR_COD_SALE");
      const onlineCodReceivable = sumDocumentBalances(codDocuments);
      const hubSaleBalance = sumDocumentBalances(receivableDocuments.filter((document) =>
        ["DISTRIBUTOR_HUB_SALE", "DISTRIBUTOR_HUB_SALE_RETURN"].includes(document.sourceType),
      ));
      const availableCollected = await getAvailableCollectedFunds(tx, distributorId, codDocuments);
      const scopedReceivable = normalizedScope === "ONLINE_COD"
        ? Prisma.Decimal.max(onlineCodReceivable.minus(pending), 0)
        : availableReceivable;
      const availableForRemittance = normalizedScope === "ONLINE_COD"
        ? Prisma.Decimal.min(availableCollected, scopedReceivable)
        : availableCollected.plus(Prisma.Decimal.max(hubSaleBalance, 0));
      if (decAmount.greaterThan(availableForRemittance)) {
        throw fail(
          normalizedScope === "ONLINE_COD"
            ? `Remittance exceeds verified online COD collections and open COD receivables of NPR ${availableForRemittance.toFixed(2)}.`
            : `Remittance exceeds verified COD collections and open hub-sale receivables of NPR ${availableForRemittance.toFixed(2)}.`,
          409,
          "REMITTANCE_EXCEEDS_COLLECTED_FUNDS",
        );
      }
      if (decAmount.greaterThan(scopedReceivable)) {
        throw fail(
          `Remittance exceeds the available receivable for this scope of NPR ${scopedReceivable.toFixed(2)}.`,
          409,
          "REMITTANCE_EXCEEDS_RECEIVABLE",
        );
      }

      const batch = await tx.distributorRemittanceBatch.create({
        data: {
          distributorId,
          amount: decAmount,
          settlementScope: normalizedScope,
          reference: normalizedReference,
          evidenceUrl: normalizedEvidenceUrl,
          status: "PENDING_REVIEW",
          idempotencyKey: normalizedKey,
          recordedByAccountId,
          receivedAt: now,
        },
      });
      await tx.distributorCashEvent.create({
        data: {
          distributorId,
          remittanceBatchId: batch.id,
          eventType: "COMPANY_REMITTANCE",
          amount: decAmount,
          status: "PENDING_VERIFICATION",
          externalReference: normalizedReference,
          evidenceUrl: normalizedEvidenceUrl,
          idempotencyKey: `DISTRIBUTOR_REMITTANCE:${normalizedKey}`,
          occurredAt: now,
          recordedByAccountId,
        },
      });
      await recordSystemAudit({
        actorId: recordedByAccountId,
        actorRole: "DISTRIBUTOR",
        portalSource: "DISTRIBUTOR",
      }, {
        action: "DISTRIBUTOR_COD_REMITTANCE_SUBMITTED",
        entityType: "DistributorRemittanceBatch",
        entityId: batch.id,
        afterState: { amount: decAmount.toFixed(2), reference: normalizedReference },
      }, { client: tx });
      return { success: true, remittance: batch, isReplay: false };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error?.code === "P2002") {
      const replay = await client.distributorRemittanceBatch.findUnique({
        where: { idempotencyKey: normalizedKey },
      });
      if (replay) {
        if (
          replay.distributorId !== distributorId ||
          !new Prisma.Decimal(String(replay.amount)).equals(decAmount) ||
          replay.reference !== normalizedReference ||
          (replay.settlementScope || "ALL_RECEIVABLES") !== normalizedScope
        ) {
          throw fail("This idempotency key was already used with different remittance details.", 409, "IDEMPOTENCY_KEY_REUSED");
        }
        return { success: true, remittance: replay, isReplay: true };
      }
    }
    if (error?.code === "P2034") {
      throw fail("Another remittance changed this balance. Refresh the statement and retry.", 409, "REMITTANCE_CONCURRENCY_CONFLICT");
    }
    if (String(error?.message || "").includes("changed during payment allocation")) {
      throw fail("Another remittance changed the receivable allocation. Refresh and retry.", 409, "REMITTANCE_CONCURRENCY_CONFLICT");
    }
    throw error;
  }
};

export const reviewDistributorRemittance = async ({
  distributorId,
  batchId,
  decision,
  financialAccountId = null,
  reviewNotes = null,
  reviewerAccountId = null,
  actorContext = {},
  client = prisma,
  now = new Date(),
} = {}) => {
  if (!distributorId || !batchId) throw fail("Distributor and remittance IDs are required.");
  const normalizedDecision = String(decision || "").trim().toUpperCase();
  if (!["VERIFY", "REJECT"].includes(normalizedDecision)) {
    throw fail("Decision must be VERIFY or REJECT.", 400, "INVALID_REMITTANCE_DECISION");
  }
  const notes = validateText(reviewNotes, "Review notes", 2000);
  if (normalizedDecision === "VERIFY" && !financialAccountId) {
    throw fail("A company treasury account is required to verify the deposit.", 400, "TREASURY_ACCOUNT_REQUIRED");
  }

  try {
    return await client.$transaction(async (tx) => {
      const batch = await tx.distributorRemittanceBatch.findFirst({
        where: { id: batchId, distributorId },
      });
      if (!batch) throw fail("Distributor remittance was not found.", 404, "REMITTANCE_NOT_FOUND");
      if (batch.status === "VERIFIED") {
        if (normalizedDecision !== "VERIFY" || batch.financialAccountId !== financialAccountId) {
          throw fail("This remittance has already been verified.", 409, "REMITTANCE_ALREADY_REVIEWED");
        }
        return { success: true, remittance: batch, isReplay: true };
      }
      if (batch.status === "REJECTED") {
        if (normalizedDecision !== "REJECT") throw fail("This remittance has already been rejected.", 409, "REMITTANCE_ALREADY_REVIEWED");
        return { success: true, remittance: batch, isReplay: true };
      }
      if (batch.status !== "PENDING_REVIEW") {
        throw fail("Remittance is not awaiting review.", 409, "REMITTANCE_NOT_PENDING");
      }

      const settlementScope = batch.settlementScope || "ALL_RECEIVABLES";
      if (!["ALL_RECEIVABLES", "ONLINE_COD"].includes(settlementScope)) {
        throw fail("Remittance has an unsupported settlement scope.", 409, "INVALID_REMITTANCE_SCOPE");
      }

      const { distributor, party } = await ensureDistributorParty(tx, distributorId);
      if (normalizedDecision === "REJECT") {
        const claimed = await tx.distributorRemittanceBatch.updateMany({
          where: { id: batch.id, distributorId, status: "PENDING_REVIEW" },
          data: {
            status: "REJECTED",
            reviewedByAccountId: reviewerAccountId,
            reviewedAt: now,
            reviewNotes: notes,
          },
        });
        if (claimed.count !== 1) throw fail("Remittance status changed concurrently.", 409, "REMITTANCE_CONCURRENCY_CONFLICT");
        await tx.distributorCashEvent.updateMany({
          where: { remittanceBatchId: batch.id, eventType: "COMPANY_REMITTANCE", status: "PENDING_VERIFICATION" },
          data: { status: "REJECTED", verifiedByAccountId: reviewerAccountId, verifiedAt: now },
        });
        await recordSystemAudit({
          ...actorContext,
          actorId: reviewerAccountId,
          actorRole: "ADMIN",
          portalSource: "ADMIN",
        }, {
          action: "DISTRIBUTOR_COD_REMITTANCE_REJECTED",
          entityType: "DistributorRemittanceBatch",
          entityId: batch.id,
          beforeState: { status: batch.status },
          afterState: { status: "REJECTED", reviewNotes: notes },
        }, { client: tx });
        const rejected = await tx.distributorRemittanceBatch.findUnique({ where: { id: batch.id } });
        return { success: true, remittance: rejected, isReplay: false };
      }

      const account = await tx.financialAccount.findUnique({
        where: { id: financialAccountId },
        include: { accountingAccount: { select: { accountType: true, normalBalance: true } } },
      });
      if (
        !account ||
        account.status !== "ACTIVE" ||
        account.currency !== "NPR" ||
        !["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase())
      ) {
        throw fail("Selected active NPR treasury account was not found.", 404, "TREASURY_ACCOUNT_NOT_FOUND");
      }
      if (
        account.accountingAccountId &&
        (account.accountingAccount?.accountType !== "ASSET" || account.accountingAccount?.normalBalance !== "DEBIT")
      ) {
        throw fail("The selected treasury account must map to a debit-balance asset account.", 409, "INVALID_TREASURY_GL_MAPPING");
      }

      const batchAmount = new Prisma.Decimal(String(batch.amount));
      const sourceTypes = settlementScope === "ONLINE_COD"
        ? ["DISTRIBUTOR_COD_SALE"]
        : ["DISTRIBUTOR_COD_SALE", "DISTRIBUTOR_HUB_SALE"];
      const receivableBalance = await getDistributorReceivableBalance(tx, party.id, sourceTypes);
      if (batchAmount.greaterThan(receivableBalance)) {
        throw fail("Verified remittance exceeds the distributor's open receivable.", 409, "REMITTANCE_EXCEEDS_RECEIVABLE");
      }

      const bankLine = account.accountingAccountId
        ? { accountId: account.accountingAccountId, debit: batchAmount, credit: 0 }
        : { mappingKey: "BANK", debit: batchAmount, credit: 0 };
      const journal = await postJournalEntry({
        transactionDate: now,
        sourceType: "DISTRIBUTOR_REMITTANCE",
        sourceId: batch.id,
        idempotencyKey: `DISTRIBUTOR_REMITTANCE:${batch.id}`,
        referenceNumber: batch.reference || batch.id,
        description: `Verified distributor remittance from ${distributor.name}`,
        lines: [
          {
            ...bankLine,
            description: `Bank receipt for distributor remittance ${batch.id}`,
          },
          {
            mappingKey: "DISTRIBUTOR_COD_RECEIVABLE",
            debit: 0,
            credit: batchAmount,
            accountingPartyId: party.id,
            description: `Clear distributor receivable for remittance ${batch.id}`,
          },
        ],
        client: tx,
      });

      const allocation = await allocatePaymentToDocuments({
        partyId: party.id,
        side: "RECEIVABLE",
        amount: batchAmount,
        journalEntryId: journal.id,
        sourceTypes,
        idempotencyKey: `DISTRIBUTOR_REMITTANCE:${batch.id}`,
        notes: `Apply verified distributor remittance ${batch.id}.`,
      }, { client: tx });
      if (!allocation.unallocatedAmount.equals(0)) {
        throw fail("Remittance could not be fully allocated to distributor receivables.", 409, "REMITTANCE_ALLOCATION_INCOMPLETE");
      }

      await tx.financialAccount.update({
        where: { id: account.id },
        data: { currentBalance: { increment: batchAmount } },
      });
      const cashTransaction = await tx.cashTransaction.create({
        data: {
          idempotencyKey: `DISTRIBUTOR_REMITTANCE:${batch.id}`,
          amount: batchAmount,
          type: "INFLOW",
          toAccountId: account.id,
          category: "SALES",
          partyName: distributor.name,
          invoiceNumber: batch.reference || "",
          referenceId: batch.id,
          description: `Verified distributor remittance ${batch.id}`,
        },
      });
      const claimed = await tx.distributorRemittanceBatch.updateMany({
        where: { id: batch.id, distributorId, status: "PENDING_REVIEW" },
        data: {
          status: "VERIFIED",
          financialAccountId: account.id,
          reviewedByAccountId: reviewerAccountId,
          reviewedAt: now,
          reviewNotes: notes,
        },
      });
      if (claimed.count !== 1) throw fail("Remittance status changed concurrently.", 409, "REMITTANCE_CONCURRENCY_CONFLICT");
      const cashEvents = await tx.distributorCashEvent.updateMany({
        where: { remittanceBatchId: batch.id, eventType: "COMPANY_REMITTANCE", status: "PENDING_VERIFICATION" },
        data: {
          status: "POSTED",
          verifiedByAccountId: reviewerAccountId,
          verifiedAt: now,
          journalEntryId: journal.id,
          cashTransactionId: cashTransaction.id,
          notes,
        },
      });
      if (cashEvents.count !== 1) throw fail("Remittance evidence event is missing or already processed.", 409, "REMITTANCE_EVENT_CONFLICT");

      await recordSystemAudit({
        ...actorContext,
        actorId: reviewerAccountId,
        actorRole: "ADMIN",
        portalSource: "ADMIN",
      }, {
        action: "DISTRIBUTOR_COD_REMITTANCE_VERIFIED",
        entityType: "DistributorRemittanceBatch",
        entityId: batch.id,
        beforeState: { status: batch.status },
        afterState: {
          status: "VERIFIED",
          amount: batchAmount.toFixed(2),
          financialAccountId: account.id,
          journalEntryId: journal.id,
          cashTransactionId: cashTransaction.id,
        },
      }, { client: tx });

      const verified = await tx.distributorRemittanceBatch.findUnique({ where: { id: batch.id } });
      return { success: true, remittance: verified, journalEntryId: journal.id, isReplay: false };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error?.code === "P2034") {
      throw fail("Another remittance review changed this balance. Refresh and retry.", 409, "REMITTANCE_CONCURRENCY_CONFLICT");
    }
    throw error;
  }
};

const emptyUnifiedPosition = () => ({
  currency: "NPR",
  outstandingReceivable: "0.00",
  outstandingPayable: "0.00",
  netBalance: "0.00",
  companyCollects: "0.00",
  companyPays: "0.00",
  pendingRemittance: "0.00",
  pendingSettlementRequests: 0,
  excludedLegacyLogisticsPayableTotal: "0.00",
  excludedLegacyLogisticsPayables: [],
  unifiedSettlementBlocked: false,
  receivableDocuments: [],
  payableDocuments: [],
});

const listLegacyDistributorLogisticsPayables = async (client, distributorId) => {
  const [returns, exchanges] = await Promise.all([
    client.customerReturn.findMany({
      where: { distributorId, deliveryRoute: "DISTRIBUTOR" },
      select: { id: true },
    }),
    client.orderExchangeRequest.findMany({
      where: { distributorId, deliveryRoute: "DISTRIBUTOR" },
      select: { id: true },
    }),
  ]);
  const references = [
    ...(returns.length ? [{
      referenceType: "RETURN_LOGISTICS_SETTLEMENT",
      referenceId: { in: returns.map(({ id }) => id) },
    }] : []),
    ...(exchanges.length ? [{
      referenceType: "EXCHANGE_LOGISTICS_SETTLEMENT",
      referenceId: { in: exchanges.map(({ id }) => id) },
    }] : []),
  ];
  if (!references.length) return [];

  const payables = await client.accountPayable.findMany({
    where: {
      OR: references,
      status: { in: ["UNPAID", "PARTIALLY_PAID"] },
      remainingBalance: { gt: 0 },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      title: true,
      referenceType: true,
      referenceId: true,
      remainingBalance: true,
    },
  });
  return payables.map((payable) => ({
    ...payable,
    remainingBalance: new Prisma.Decimal(String(payable.remainingBalance)).toFixed(2),
  }));
};

export const getDistributorUnifiedSettlementPosition = async ({
  distributorId,
  client = prisma,
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  const party = await client.accountingParty.findUnique({
    where: {
      partyType_sourceEntityId: {
        partyType: "DISTRIBUTOR",
        sourceEntityId: distributorId,
      },
    },
    select: { id: true },
  });
  if (!party) {
    const [pendingRemittanceResult, pendingRequests, legacyLogisticsPayables] = await Promise.all([
      client.distributorRemittanceBatch.aggregate({
        where: { distributorId, status: "PENDING_REVIEW" },
        _sum: { amount: true },
      }),
      client.distributorSettlementRequest.findMany({
        where: { distributorId, status: { in: ["PENDING", "PARTIALLY_PAID"] } },
        select: { amount: true, paidAmount: true },
      }),
      listLegacyDistributorLogisticsPayables(client, distributorId),
    ]);
    const excludedLegacyLogisticsPayableTotal = sumDocumentBalances(
      legacyLogisticsPayables.map((payable) => ({ remainingAmount: payable.remainingBalance })),
    );
    const netBalance = excludedLegacyLogisticsPayableTotal.negated();
    return {
      ...emptyUnifiedPosition(),
      outstandingPayable: excludedLegacyLogisticsPayableTotal.toFixed(2),
      netBalance: netBalance.toFixed(2),
      companyPays: excludedLegacyLogisticsPayableTotal.toFixed(2),
      pendingRemittance: new Prisma.Decimal(String(pendingRemittanceResult._sum.amount || 0)).toFixed(2),
      pendingSettlementRequests: pendingRequests.length,
      excludedLegacyLogisticsPayableTotal: excludedLegacyLogisticsPayableTotal.toFixed(2),
      excludedLegacyLogisticsPayables: legacyLogisticsPayables,
      unifiedSettlementBlocked: legacyLogisticsPayables.length > 0,
    };
  }

  const [documents, pendingRemittanceResult, pendingRequests, legacyLogisticsPayables] = await Promise.all([
    client.accountingDocument.findMany({
      where: {
        partyId: party.id,
        currency: "NPR",
        side: { in: ["RECEIVABLE", "PAYABLE"] },
        status: { in: ["OPEN", "PARTIALLY_PAID"] },
        remainingAmount: { gt: 0 },
      },
      orderBy: [{ dueDate: "asc" }, { issueDate: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        documentType: true,
        documentNumber: true,
        side: true,
        sourceType: true,
        sourceId: true,
        issueDate: true,
        dueDate: true,
        originalAmount: true,
        allocatedAmount: true,
        remainingAmount: true,
        status: true,
        notes: true,
      },
    }),
    client.distributorRemittanceBatch.aggregate({
      where: { distributorId, status: "PENDING_REVIEW" },
      _sum: { amount: true },
    }),
    client.distributorSettlementRequest.findMany({
      where: { distributorId, status: { in: ["PENDING", "PARTIALLY_PAID"] } },
      select: { amount: true, paidAmount: true },
    }),
    listLegacyDistributorLogisticsPayables(client, distributorId),
  ]);
  const receivableDocuments = documents.filter((document) => document.side === "RECEIVABLE");
  const payableDocuments = documents.filter((document) => document.side === "PAYABLE");
  const receivable = sumDocumentBalances(receivableDocuments);
  const payable = sumDocumentBalances(payableDocuments);
  const pendingRemittance = new Prisma.Decimal(String(pendingRemittanceResult._sum.amount || 0));
  const excludedLegacyLogisticsPayableTotal = sumDocumentBalances(
    legacyLogisticsPayables.map((legacyPayable) => ({ remainingAmount: legacyPayable.remainingBalance })),
  );
  const totalPayable = payable.plus(excludedLegacyLogisticsPayableTotal);
  const netBalance = receivable.minus(totalPayable);

  return {
    currency: "NPR",
    outstandingReceivable: receivable.toFixed(2),
    outstandingPayable: totalPayable.toFixed(2),
    netBalance: netBalance.toFixed(2),
    companyCollects: Prisma.Decimal.max(netBalance, 0).toFixed(2),
    companyPays: Prisma.Decimal.max(netBalance.negated(), 0).toFixed(2),
    pendingRemittance: pendingRemittance.toFixed(2),
    pendingSettlementRequests: pendingRequests.length,
    excludedLegacyLogisticsPayableTotal: excludedLegacyLogisticsPayableTotal.toFixed(2),
    excludedLegacyLogisticsPayables: legacyLogisticsPayables,
    unifiedSettlementBlocked: legacyLogisticsPayables.length > 0,
    receivableDocuments,
    payableDocuments,
  };
};

export const listDistributorBalanceSettlements = async ({
  distributorId,
  take = 50,
  client = prisma,
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  const pageSize = Number(take);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw fail("Settlement page size must be from 1 to 100.", 400, "INVALID_PAGE_SIZE");
  }
  return client.distributorBalanceSettlement.findMany({
    where: { distributorId, status: "POSTED" },
    orderBy: [{ postedAt: "desc" }, { id: "desc" }],
    take: pageSize,
    include: {
      financialAccount: { select: { id: true, accountName: true, accountType: true } },
      allocations: {
        orderBy: [{ allocatedAt: "asc" }, { id: "asc" }],
        include: {
          document: {
            select: {
              id: true,
              documentNumber: true,
              side: true,
              sourceType: true,
              sourceId: true,
              remainingAmount: true,
            },
          },
        },
      },
    },
  });
};

const parseSettlementCashAmount = (value) => {
  if (typeof value !== "string" || !/^\d{1,18}(?:\.\d{1,2})?$/.test(value.trim())) {
    throw fail("Settlement cash amount must be zero or a positive amount with no more than two decimals.", 400, "INVALID_AMOUNT");
  }
  try {
    return parseNprAmountString(value.trim(), "Settlement cash amount", { allowZero: true });
  } catch {
    throw fail("Settlement cash amount must be zero or a positive amount with no more than two decimals.", 400, "INVALID_AMOUNT");
  }
};

export const postDistributorBalanceSettlement = async ({
  distributorId,
  cashAmount,
  reference = null,
  setoffAgreementReference = null,
  setoffConfirmed = false,
  financialAccountId = null,
  transferConfirmed = false,
  idempotencyKey,
  notes,
  allocationPlan = null,
  adminAccountId = null,
  actorContext = {},
  client = prisma,
  journalPoster = postJournalEntry,
  allocationService = allocatePaymentToDocuments,
  now = new Date(),
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.");
  const cash = parseSettlementCashAmount(cashAmount);
  const postingAdminAccountId = validateText(adminAccountId, "Admin account ID", 191, { required: true });
  const normalizedKey = validateText(idempotencyKey, "Idempotency key", 150, { required: true });
  const normalizedReference = validateText(reference, "Transfer reference", 191);
  const agreementReference = validateText(setoffAgreementReference, "Set-off agreement reference", 191);
  const settlementNotes = validateText(notes, "Settlement reason", 2000, { required: true });
  if (cash.greaterThan(0) && (!normalizedReference || !financialAccountId || transferConfirmed !== true)) {
    throw fail(
      "A transfer reference, active NPR treasury account, and confirmation that cash has moved are required.",
      400,
      "CASH_SETTLEMENT_DETAILS_REQUIRED",
    );
  }

  const settlementKey = `DISTRIBUTOR_BALANCE_SETTLEMENT:${normalizedKey}`;
  try {
    return await runSerializable(client, async (tx) => {
      const replay = await tx.distributorBalanceSettlement.findUnique({
        where: { idempotencyKey: settlementKey },
      });
      if (replay) {
        if (
          replay.distributorId !== distributorId ||
          !new Prisma.Decimal(String(replay.cashAmount)).equals(cash) ||
          replay.reference !== normalizedReference ||
          replay.setoffAgreementReference !== agreementReference ||
          replay.setoffConfirmed !== (setoffConfirmed === true) ||
          replay.financialAccountId !== financialAccountId ||
          replay.notes !== settlementNotes
        ) {
          throw fail("This idempotency key was already used with different settlement details.", 409, "IDEMPOTENCY_KEY_REUSED");
        }
        return { success: true, settlement: replay, isReplay: true };
      }

      if (tx.$queryRaw) {
        await tx.$queryRaw`SELECT id FROM Distributor WHERE id = ${distributorId} FOR UPDATE`;
      }
      if (tx.distributorSettlementRequestToken?.findFirst) {
        const activeRequest = await tx.distributorSettlementRequestToken.findFirst({
          where: {
            distributorId,
            status: { in: ["REQUESTED", "EVIDENCE_SUBMITTED", "PAYMENT_SENT"] },
          },
          select: { id: true, idempotencyKey: true },
        });
        if (activeRequest && activeRequest.idempotencyKey !== normalizedKey) {
          throw fail("Resolve the distributor's active net-balance request before posting a separate settlement.", 409, "ACTIVE_SETTLEMENT_REQUEST");
        }
      }

      const { distributor, party } = await ensureDistributorParty(tx, distributorId);
      const [documents, pendingRemittance, pendingRequests, legacyLogisticsPayables] = await Promise.all([
        tx.accountingDocument.findMany({
          where: {
            partyId: party.id,
            currency: "NPR",
            side: { in: ["RECEIVABLE", "PAYABLE"] },
            status: { in: ["OPEN", "PARTIALLY_PAID"] },
            remainingAmount: { gt: 0 },
          },
          orderBy: [{ dueDate: "asc" }, { issueDate: "asc" }, { createdAt: "asc" }],
        }),
        tx.distributorRemittanceBatch.aggregate({
          where: { distributorId, status: "PENDING_REVIEW" },
          _sum: { amount: true },
        }),
        tx.distributorSettlementRequest.count({
          where: { distributorId, status: { in: ["PENDING", "PARTIALLY_PAID"] } },
        }),
        listLegacyDistributorLogisticsPayables(tx, distributorId),
      ]);
      if (legacyLogisticsPayables.length > 0) {
        const total = sumDocumentBalances(
          legacyLogisticsPayables.map((legacyPayable) => ({ remainingAmount: legacyPayable.remainingBalance })),
        );
        throw fail(
          `Settle the ${legacyLogisticsPayables.length} outstanding return/exchange logistics payable(s) totaling NPR ${total.toFixed(2)} through the existing Accounts Payable workflow before posting a unified settlement.`,
          409,
          "UNLEDGERED_DISTRIBUTOR_PAYABLE",
        );
      }
      const pendingAmount = new Prisma.Decimal(String(pendingRemittance._sum.amount || 0));
      if (pendingAmount.greaterThan(0)) {
        throw fail(
          "Review or reject pending distributor remittances before creating a net settlement.",
          409,
          "PENDING_REMITTANCE_REVIEW",
        );
      }
      if (pendingRequests > 0) {
        throw fail(
          "Resolve the distributor's existing settlement request before creating a unified settlement.",
          409,
          "PENDING_SETTLEMENT_REQUEST",
        );
      }

      const receivableDocuments = documents.filter((document) => document.side === "RECEIVABLE");
      const payableDocuments = documents.filter((document) => document.side === "PAYABLE");
      const receivable = sumDocumentBalances(receivableDocuments);
      const payable = sumDocumentBalances(payableDocuments);
      if (receivable.isZero() && payable.isZero()) {
        throw fail("There are no open distributor balances to settle.", 409, "NO_OPEN_BALANCE");
      }

      const offsetAmount = Prisma.Decimal.min(receivable, payable);
      if (offsetAmount.greaterThan(0) && (!agreementReference || setoffConfirmed !== true)) {
        throw fail(
          "A documented set-off agreement reference and Admin confirmation of set-off authority are required before offsetting the distributor's receivable and payable.",
          409,
          "SETOFF_AUTHORITY_REQUIRED",
        );
      }
      const netBalance = receivable.minus(payable);
      const maximumCashAmount = netBalance.abs();
      if (cash.greaterThan(maximumCashAmount)) {
        throw fail(
          `Cash settlement cannot exceed the net balance of NPR ${maximumCashAmount.toFixed(2)}.`,
          409,
          "SETTLEMENT_EXCEEDS_NET_BALANCE",
        );
      }
      if (cash.isZero() && offsetAmount.isZero()) {
        throw fail("Enter a positive settlement amount or settle an equal receivable and payable balance.", 400, "EMPTY_SETTLEMENT");
      }

      let account = null;
      if (cash.greaterThan(0)) {
        account = await tx.financialAccount.findUnique({
          where: { id: financialAccountId },
          include: { accountingAccount: { select: { accountType: true, normalBalance: true } } },
        });
        if (
          !account ||
          account.status !== "ACTIVE" ||
          account.currency !== "NPR" ||
          !["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase())
        ) {
          throw fail("Selected active NPR treasury account was not found.", 404, "TREASURY_ACCOUNT_NOT_FOUND");
        }
        if (account.accountingAccountId && (
          account.accountingAccount?.accountType !== "ASSET" ||
          account.accountingAccount?.normalBalance !== "DEBIT"
        )) {
          throw fail("The selected treasury account must map to a debit-balance asset account.", 409, "INVALID_TREASURY_GL_MAPPING");
        }
      }

      const direction = netBalance.greaterThan(0)
        ? "COMPANY_COLLECTS"
        : netBalance.lessThan(0)
          ? "COMPANY_PAYS"
          : "OFFSET_ONLY";
      if (direction === "COMPANY_COLLECTS" && cash.greaterThan(0)) {
        if (receivableDocuments.some((document) =>
          !DISTRIBUTOR_RECEIVABLE_SOURCE_TYPES.includes(document.sourceType)
        )) {
          throw fail(
            "Cash collection is blocked because the distributor balance includes unsupported receivable sources.",
            409,
            "UNSUPPORTED_COLLECTION_SOURCE",
          );
        }
        const codDocuments = receivableDocuments.filter((document) => document.sourceType === "DISTRIBUTOR_COD_SALE");
        const hubSaleBalance = sumDocumentBalances(receivableDocuments.filter((document) =>
          ["DISTRIBUTOR_HUB_SALE", "DISTRIBUTOR_HUB_SALE_RETURN"].includes(document.sourceType),
        ));
        const availableCollected = await getAvailableCollectedFunds(tx, distributorId, codDocuments);
        const availableForCollection = availableCollected.plus(Prisma.Decimal.max(hubSaleBalance, 0));
        if (cash.greaterThan(availableForCollection)) {
          throw fail(
            `Cash collection exceeds verified COD collections and open hub-sale receivables of NPR ${availableForCollection.toFixed(2)}.`,
            409,
            "SETTLEMENT_EXCEEDS_VERIFIED_COLLECTIONS",
          );
        }
      }
      const settlementAllocationPlan = allocationPlan || buildDistributorSettlementAllocationPlan({
        receivableDocuments,
        payableDocuments,
        offsetAmount,
        cashAmount: cash,
        direction,
      });
      const requiredAllocations = [
        { side: "RECEIVABLE", allocationType: "OFFSET", amount: offsetAmount },
        { side: "PAYABLE", allocationType: "OFFSET", amount: offsetAmount },
        ...(direction === "COMPANY_COLLECTS"
          ? [{ side: "RECEIVABLE", allocationType: "CASH", amount: cash }]
          : direction === "COMPANY_PAYS"
            ? [{ side: "PAYABLE", allocationType: "CASH", amount: cash }]
            : []),
      ];
      const normalizedPlan = Array.isArray(settlementAllocationPlan)
        ? settlementAllocationPlan.map((entry) => ({
            side: String(entry?.side || "").toUpperCase(),
            allocationType: String(entry?.allocationType || "").toUpperCase(),
            documentId: String(entry?.documentId || "").trim(),
            amount: new Prisma.Decimal(String(entry?.amount || 0)),
          }))
        : [];
      if (normalizedPlan.some((entry) =>
        !["RECEIVABLE", "PAYABLE"].includes(entry.side) ||
        !["CASH", "OFFSET"].includes(entry.allocationType) ||
        !entry.documentId ||
        !entry.amount.isFinite() ||
        !entry.amount.greaterThan(0)
      )) {
        throw fail("Settlement allocation plan contains invalid document allocations.", 409, "INVALID_SETTLEMENT_ALLOCATION_PLAN");
      }
      for (const required of requiredAllocations) {
        const plannedAmount = normalizedPlan
          .filter((entry) => entry.side === required.side && entry.allocationType === required.allocationType)
          .reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0));
        if (!plannedAmount.equals(required.amount)) {
          throw fail("Settlement allocation plan does not match the cash and offset amounts.", 409, "INVALID_SETTLEMENT_ALLOCATION_PLAN");
        }
      }
      if (normalizedPlan.some((entry) => !requiredAllocations.some((required) =>
        required.side === entry.side && required.allocationType === entry.allocationType
      ))) {
        throw fail("Settlement allocation plan contains an unexpected allocation leg.", 409, "INVALID_SETTLEMENT_ALLOCATION_PLAN");
      }
      const receivableApplied = offsetAmount.plus(direction === "COMPANY_COLLECTS" ? cash : 0);
      const payableApplied = offsetAmount.plus(direction === "COMPANY_PAYS" ? cash : 0);
      const batch = await tx.distributorBalanceSettlement.create({
        data: {
          distributorId,
          direction,
          status: "POSTED",
          receivableApplied,
          payableApplied,
          cashAmount: cash,
          offsetAmount,
          reference: normalizedReference,
          setoffAgreementReference: agreementReference,
          setoffConfirmed: setoffConfirmed === true,
          setoffConfirmedAt: offsetAmount.greaterThan(0) ? now : null,
          setoffConfirmedByAccountId: offsetAmount.greaterThan(0) ? postingAdminAccountId : null,
          financialAccountId: account?.id || null,
          idempotencyKey: settlementKey,
          createdByAccountId: postingAdminAccountId,
          transferConfirmedAt: cash.greaterThan(0) ? now : null,
          transferConfirmedByAccountId: cash.greaterThan(0) ? postingAdminAccountId : null,
          postedAt: now,
          notes: settlementNotes,
        },
      });

      const journalLines = [];
      if (offsetAmount.greaterThan(0)) {
        journalLines.push(
          {
            mappingKey: "DISTRIBUTOR_PAYABLE",
            debit: offsetAmount,
            credit: 0,
            accountingPartyId: party.id,
            description: `Set-off payable for distributor settlement ${batch.id}`,
          },
          {
            mappingKey: "DISTRIBUTOR_COD_RECEIVABLE",
            debit: 0,
            credit: offsetAmount,
            accountingPartyId: party.id,
            description: `Set-off receivable for distributor settlement ${batch.id}`,
          },
        );
      }
      if (cash.greaterThan(0)) {
        const treasuryLine = account.accountingAccountId
          ? { accountId: account.accountingAccountId }
          : { mappingKey: String(account.accountType).toUpperCase() === "CASH" ? "CASH_ON_HAND" : "BANK" };
        if (direction === "COMPANY_COLLECTS") {
          journalLines.push(
            { ...treasuryLine, debit: cash, credit: 0, description: `Distributor settlement receipt ${batch.id}` },
            {
              mappingKey: "DISTRIBUTOR_COD_RECEIVABLE",
              debit: 0,
              credit: cash,
              accountingPartyId: party.id,
              description: `Clear distributor receivable for settlement ${batch.id}`,
            },
          );
        } else {
          journalLines.push(
            {
              mappingKey: "DISTRIBUTOR_PAYABLE",
              debit: cash,
              credit: 0,
              accountingPartyId: party.id,
              description: `Settle distributor payable for batch ${batch.id}`,
            },
            { ...treasuryLine, debit: 0, credit: cash, description: `Distributor settlement payment ${batch.id}` },
          );
        }
      }
      const journal = await journalPoster({
        transactionDate: now,
        sourceType: "DISTRIBUTOR_BALANCE_SETTLEMENT",
        sourceId: batch.id,
        idempotencyKey: settlementKey,
        referenceNumber: normalizedReference || `DIST-SET-${batch.id.slice(-8)}`,
        description: `Unified balance settlement with ${distributor.name}`,
        createdBy: postingAdminAccountId,
        lines: journalLines,
        client: tx,
      });
      if (!journal?.id) throw fail("Distributor settlement journal could not be posted.", 500, "SETTLEMENT_ACCOUNTING_FAILED");

      const allocate = async (side, amount, allocationType) => {
        if (amount.isZero()) return;
        const legs = normalizedPlan.filter((entry) =>
          entry.side === side && entry.allocationType === allocationType
        );
        for (const leg of legs) {
          const result = await allocationService({
            partyId: party.id,
            side,
            amount: leg.amount,
            journalEntryId: journal.id,
            settlementBatchId: batch.id,
            allocationType,
            targetDocumentIds: [leg.documentId],
            notes: `${allocationType === "OFFSET" ? "Approved balance offset" : "Cash settlement"} for ${batch.id}. ${settlementNotes}`,
            idempotencyKey: `${settlementKey}:${side}:${allocationType}:${leg.documentId}`,
          }, { client: tx });
          if (!result.unallocatedAmount.equals(0)) {
            throw fail(`Settlement could not be allocated to distributor ${side.toLowerCase()} document ${leg.documentId}.`, 409, "SETTLEMENT_ALLOCATION_INCOMPLETE");
          }
        }
      };

      await allocate("RECEIVABLE", offsetAmount, "OFFSET");
      await allocate("PAYABLE", offsetAmount, "OFFSET");
      if (direction === "COMPANY_COLLECTS") await allocate("RECEIVABLE", cash, "CASH");
      if (direction === "COMPANY_PAYS") await allocate("PAYABLE", cash, "CASH");

      let cashTransaction = null;
      if (cash.greaterThan(0)) {
        const inflow = direction === "COMPANY_COLLECTS";
        const treasuryUpdate = await tx.financialAccount.updateMany({
          where: {
            id: account.id,
            status: "ACTIVE",
            ...(inflow ? {} : { currentBalance: { gte: cash } }),
          },
          data: { currentBalance: inflow ? { increment: cash } : { decrement: cash } },
        });
        if (treasuryUpdate.count !== 1) {
          throw fail(
            inflow ? "Treasury account changed during settlement. Refresh and retry." : "Treasury balance is insufficient or changed during settlement.",
            409,
            "TREASURY_BALANCE_CONFLICT",
          );
        }
        cashTransaction = await tx.cashTransaction.create({
          data: {
            idempotencyKey: settlementKey,
            externalPaymentReference: normalizedReference,
            amount: cash,
            type: inflow ? "INFLOW" : "OUTFLOW",
            ...(inflow ? { toAccountId: account.id } : { fromAccountId: account.id }),
            category: inflow ? "SALES" : "SUPPLIER_PAYMENT",
            partyName: distributor.name,
            invoiceNumber: normalizedReference,
            referenceId: batch.id,
            description: `Distributor ${inflow ? "receipt" : "payout"} settlement ${batch.id}`,
            date: now,
          },
        });
        await tx.distributorCashEvent.create({
          data: {
            distributorId,
            settlementBatchId: batch.id,
            eventType: "DISTRIBUTOR_BALANCE_SETTLEMENT",
            amount: cash,
            status: "POSTED",
            paymentMethod: String(account.accountType).toUpperCase(),
            externalReference: normalizedReference,
            idempotencyKey: `${settlementKey}:CASH_EVENT`,
            occurredAt: now,
            recordedByAccountId: postingAdminAccountId,
            verifiedByAccountId: postingAdminAccountId,
            verifiedAt: now,
            journalEntryId: journal.id,
            cashTransactionId: cashTransaction.id,
            notes: settlementNotes,
          },
        });
      }

      const settlement = await tx.distributorBalanceSettlement.update({
        where: { id: batch.id },
        data: {
          journalEntryId: journal.id,
          cashTransactionId: cashTransaction?.id || null,
        },
      });
      await recordSystemAudit({
        ...actorContext,
        actorId: postingAdminAccountId,
        actorRole: "ADMIN",
        portalSource: "ADMIN",
      }, {
        action: "DISTRIBUTOR_BALANCE_SETTLEMENT_POSTED",
        entityType: "DistributorBalanceSettlement",
        entityId: batch.id,
        beforeState: {
          outstandingReceivable: receivable.toFixed(2),
          outstandingPayable: payable.toFixed(2),
          netBalance: netBalance.toFixed(2),
        },
        afterState: {
          direction,
          receivableApplied: receivableApplied.toFixed(2),
          payableApplied: payableApplied.toFixed(2),
          cashAmount: cash.toFixed(2),
          offsetAmount: offsetAmount.toFixed(2),
          transferConfirmed: cash.greaterThan(0),
          setoffAgreementReference: agreementReference,
          setoffConfirmed: setoffConfirmed === true,
          journalEntryId: journal.id,
          cashTransactionId: cashTransaction?.id || null,
          notes: settlementNotes,
        },
      }, { client: tx });

      return { success: true, settlement, journalEntryId: journal.id, isReplay: false };
    });
  } catch (error) {
    if (error?.code === "P2034") {
      throw fail("Distributor balances changed while posting settlement. Refresh and retry.", 409, "SETTLEMENT_CONCURRENCY_CONFLICT");
    }
    if (error?.code === "P2002") {
      const replay = await client.distributorBalanceSettlement.findUnique({
        where: { idempotencyKey: settlementKey },
      });
      if (replay) {
        if (
          replay.distributorId !== distributorId ||
          !new Prisma.Decimal(String(replay.cashAmount)).equals(cash) ||
          replay.reference !== normalizedReference ||
          replay.setoffAgreementReference !== agreementReference ||
          replay.setoffConfirmed !== (setoffConfirmed === true) ||
          replay.financialAccountId !== financialAccountId ||
          replay.notes !== settlementNotes
        ) {
          throw fail("This idempotency key was already used with different settlement details.", 409, "IDEMPOTENCY_KEY_REUSED");
        }
        return { success: true, settlement: replay, isReplay: true };
      }
    }
    throw error;
  }
};

      const activeSettlementRequestStatuses = ["REQUESTED", "EVIDENCE_SUBMITTED", "PAYMENT_SENT"];

      export const listDistributorSettlementRequestTokens = async ({
        distributorId,
        take = 50,
        client = prisma,
      } = {}) => {
        if (!distributorId) throw fail("Distributor ID is required.");
        const pageSize = Number(take);
        if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
          throw fail("Settlement request page size must be from 1 to 100.", 400, "INVALID_PAGE_SIZE");
        }
        return client.distributorSettlementRequestToken.findMany({
          where: { distributorId },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: pageSize,
          include: {
            financialAccount: { select: { id: true, accountName: true, accountType: true } },
            settlement: {
              select: {
                id: true,
                direction: true,
                cashAmount: true,
                offsetAmount: true,
                journalEntryId: true,
                cashTransactionId: true,
                postedAt: true,
              },
            },
          },
        });
      };

      export const createDistributorSettlementRequestToken = async ({
        distributorId,
        requestedAmount,
        setoffAgreementReference = null,
        setoffConfirmed = false,
        notes = null,
        idempotencyKey,
        adminAccountId = null,
        client = prisma,
        now = new Date(),
      } = {}) => {
        if (!distributorId) throw fail("Distributor ID is required.");
        const amount = parseMoney(requestedAmount);
        const creatorAdminAccountId = validateText(adminAccountId, "Admin account ID", 191, { required: true });
        const normalizedKey = validateText(idempotencyKey, "Idempotency key", 150, { required: true });
        const agreementReference = validateText(setoffAgreementReference, "Set-off agreement reference", 191);
        const requestNotes = validateText(notes, "Settlement request note", 2000);
        const tokenKey = `DISTRIBUTOR_SETTLEMENT_REQUEST:${normalizedKey}`;

        return client.$transaction(async (tx) => {
          const replay = await tx.distributorSettlementRequestToken.findUnique({
            where: { idempotencyKey: tokenKey },
          });
          if (replay) {
            if (
              replay.distributorId !== distributorId ||
              !new Prisma.Decimal(String(replay.requestedAmount)).equals(amount) ||
              replay.setoffAgreementReference !== agreementReference ||
              replay.setoffConfirmed !== (setoffConfirmed === true) ||
              replay.requestNotes !== requestNotes
            ) {
              throw fail("This request key was already used with different settlement details.", 409, "IDEMPOTENCY_KEY_REUSED");
            }
            return { success: true, request: replay, isReplay: true };
          }

          if (tx.$queryRaw) {
            await tx.$queryRaw`SELECT id FROM Distributor WHERE id = ${distributorId} FOR UPDATE`;
          }
          const position = await getDistributorUnifiedSettlementPosition({ distributorId, client: tx });
          if (position.unifiedSettlementBlocked) {
            throw fail(
              "Resolve the outstanding return/exchange logistics payables through Accounts Payable before issuing a settlement request.",
              409,
              "UNLEDGERED_DISTRIBUTOR_PAYABLE",
            );
          }
          if (new Prisma.Decimal(position.pendingRemittance).greaterThan(0)) {
            throw fail("Review the pending distributor remittance before issuing a settlement request.", 409, "PENDING_REMITTANCE_REVIEW");
          }
          if (Number(position.pendingSettlementRequests) > 0) {
            throw fail("Resolve the existing distributor payout request before issuing a settlement request.", 409, "PENDING_SETTLEMENT_REQUEST");
          }

          const netBalance = new Prisma.Decimal(position.netBalance);
          if (netBalance.isZero()) {
            throw fail("There is no net distributor balance to request.", 409, "NO_NET_BALANCE");
          }
          if (amount.greaterThan(netBalance.abs())) {
            throw fail(`The request cannot exceed the current net balance of NPR ${netBalance.abs().toFixed(2)}.`, 409, "REQUEST_EXCEEDS_NET_BALANCE");
          }
          if (netBalance.greaterThan(0)) {
            const receivableDocuments = position.receivableDocuments || [];
            if (
              receivableDocuments.length === 0 ||
              receivableDocuments.some((document) =>
                !DISTRIBUTOR_RECEIVABLE_SOURCE_TYPES.includes(document.sourceType)
              )
            ) {
              throw fail(
                "A company-collection request is blocked because its receivable sources include unsupported documents.",
                409,
                "UNSUPPORTED_COLLECTION_SOURCE",
              );
            }
            const codDocuments = receivableDocuments.filter((document) => document.sourceType === "DISTRIBUTOR_COD_SALE");
            const hubSaleBalance = sumDocumentBalances(receivableDocuments.filter((document) =>
              ["DISTRIBUTOR_HUB_SALE", "DISTRIBUTOR_HUB_SALE_RETURN"].includes(document.sourceType),
            ));
            const availableCollected = await getAvailableCollectedFunds(
              tx,
              distributorId,
              codDocuments,
            );
            const availableForRequest = availableCollected.plus(Prisma.Decimal.max(hubSaleBalance, 0));
            if (amount.greaterThan(availableForRequest)) {
              throw fail(
                `The request exceeds verified COD collections and open hub-sale receivables of NPR ${availableForRequest.toFixed(2)}.`,
                409,
                "SETTLEMENT_EXCEEDS_VERIFIED_COLLECTIONS",
              );
            }
          }
          const offsetAmount = Prisma.Decimal.min(
            new Prisma.Decimal(position.outstandingReceivable),
            new Prisma.Decimal(position.outstandingPayable),
          );
          if (offsetAmount.greaterThan(0) && (!agreementReference || setoffConfirmed !== true)) {
            throw fail(
              "A set-off agreement reference and Admin confirmation are required when the net request includes both receivables and payables.",
              409,
              "SETOFF_AUTHORITY_REQUIRED",
            );
          }
          const active = await tx.distributorSettlementRequestToken.findFirst({
            where: { distributorId, status: { in: activeSettlementRequestStatuses } },
            select: { id: true },
          });
          if (active) {
            throw fail("A distributor settlement request is already in progress.", 409, "ACTIVE_SETTLEMENT_REQUEST");
          }

          const allocationPlan = buildDistributorSettlementAllocationPlan({
            receivableDocuments: position.receivableDocuments || [],
            payableDocuments: position.payableDocuments || [],
            offsetAmount,
            cashAmount: amount,
            direction: netBalance.greaterThan(0) ? "COMPANY_COLLECTS" : "COMPANY_PAYS",
          });
          const request = await tx.distributorSettlementRequestToken.create({
            data: {
              distributorId,
              direction: netBalance.greaterThan(0) ? "COMPANY_COLLECTS" : "COMPANY_PAYS",
              status: "REQUESTED",
              requestedAmount: amount,
              idempotencyKey: tokenKey,
              requestNotes,
              allocationPlan,
              setoffAgreementReference: agreementReference,
              setoffConfirmed: setoffConfirmed === true,
              createdByAccountId: creatorAdminAccountId,
              createdAt: now,
            },
          });
          await recordSystemAudit({
            actorId: creatorAdminAccountId,
            actorRole: "ADMIN",
            portalSource: "ADMIN",
          }, {
            action: "DISTRIBUTOR_SETTLEMENT_REQUEST_CREATED",
            entityType: "DistributorSettlementRequestToken",
            entityId: request.id,
            beforeState: {
              outstandingReceivable: position.outstandingReceivable,
              outstandingPayable: position.outstandingPayable,
              netBalance: position.netBalance,
            },
            afterState: {
              direction: request.direction,
              requestedAmount: amount.toFixed(2),
              setoffAgreementReference: agreementReference,
              notes: requestNotes,
            },
          }, { client: tx });
          await createPortalNotificationForProfile(tx, {
            profileType: "distributor",
            profileId: distributorId,
            recipientRole: "DISTRIBUTOR",
            category: "DISTRIBUTOR_SETTLEMENT",
            title: "New settlement request",
            message: `Admin created a ${request.direction === "COMPANY_PAYS" ? "payout" : "collection"} request for NPR ${amount.toFixed(2)}.`,
            href: "/distributor/finance",
            entityType: "DistributorSettlementRequestToken",
            entityId: request.id,
            dedupeKey: `DISTRIBUTOR_SETTLEMENT_REQUEST:${request.id}`,
          });
          return { success: true, request, isReplay: false };
        }, { isolationLevel: "Serializable" });
      };

      export const submitDistributorSettlementRequestEvidence = async ({
        distributorId,
        requestId,
        transferReference,
        evidenceUrl,
        distributorAccountId = null,
        client = prisma,
        now = new Date(),
      } = {}) => {
        if (!distributorId || !requestId) throw fail("Distributor and settlement request IDs are required.");
        const evidenceSubmittedByAccountId = validateText(
          distributorAccountId,
          "Distributor account ID",
          191,
          { required: true },
        );
        const reference = validateText(transferReference, "Transfer reference", 191, { required: true });
        const evidence = validateText(evidenceUrl, "Evidence URL", 2000, { required: true });
        return runSerializable(client, async (tx) => {
          const request = await tx.distributorSettlementRequestToken.findFirst({
            where: { id: requestId, distributorId, direction: "COMPANY_COLLECTS", status: "REQUESTED" },
          });
          if (!request) throw fail("This collection request is not open for transfer evidence.", 409, "SETTLEMENT_REQUEST_NOT_OPEN");
          const updated = await tx.distributorSettlementRequestToken.updateMany({
            where: { id: request.id, status: "REQUESTED" },
            data: {
              status: "EVIDENCE_SUBMITTED",
              transferReference: reference,
              evidenceUrl: evidence,
              evidenceSubmittedAt: now,
              evidenceSubmittedByAccountId,
            },
          });
          if (updated.count !== 1) throw fail("This request changed while submitting evidence. Refresh and retry.", 409, "SETTLEMENT_REQUEST_CONFLICT");
          await createAdminPortalNotifications(tx, {
            category: "DISTRIBUTOR_SETTLEMENT",
            title: "Distributor submitted settlement evidence",
            message: `A distributor submitted transfer evidence for settlement request ${request.id}.`,
            href: `/distributors/${encodeURIComponent(distributorId)}`,
            entityType: "DistributorSettlementRequestToken",
            entityId: request.id,
            dedupeKey: `DISTRIBUTOR_SETTLEMENT_EVIDENCE:${request.id}`,
          });
          return {
            success: true,
            request: await tx.distributorSettlementRequestToken.findUnique({ where: { id: request.id } }),
          };
        });
      };

      export const reviewDistributorSettlementRequestToken = async ({
        distributorId,
        requestId,
        decision,
        actualReceivedAmount,
        financialAccountId = null,
        reviewNotes = null,
        adminAccountId = null,
        actorContext = {},
        client = prisma,
        journalPoster = postJournalEntry,
        allocationService = allocatePaymentToDocuments,
        now = new Date(),
      } = {}) => {
        if (!distributorId || !requestId) throw fail("Distributor and settlement request IDs are required.");
        const normalizedDecision = String(decision || "").trim().toUpperCase();
        const notes = validateText(reviewNotes, "Review note", 2000);
        const reviewerAdminAccountId = validateText(adminAccountId, "Admin account ID", 191, { required: true });

        return runSerializable(client, async (tx) => {
          const request = await tx.distributorSettlementRequestToken.findFirst({
            where: { id: requestId, distributorId, direction: "COMPANY_COLLECTS" },
          });
          if (!request) throw fail("This settlement request was not found.", 404, "SETTLEMENT_REQUEST_NOT_FOUND");

          if (request.status === "POSTED" && normalizedDecision === "VERIFY") {
            const receivedAmount = parseMoney(actualReceivedAmount);
            if (
              !receivedAmount.equals(new Prisma.Decimal(String(request.requestedAmount))) ||
              request.financialAccountId !== financialAccountId ||
              request.reviewNotes !== notes
            ) {
              throw fail("This request was already posted with different verification details.", 409, "IDEMPOTENCY_KEY_REUSED");
            }
            const settlement = await tx.distributorBalanceSettlement.findUnique({
              where: { id: request.settlementId },
            });
            return { success: true, request, settlement, isReplay: true };
          }
          if (request.status === "REJECTED" && normalizedDecision === "REJECT" && request.reviewNotes === notes) {
            return { success: true, request, isReplay: true };
          }
          if (request.status !== "EVIDENCE_SUBMITTED") {
            throw fail("This request has no submitted transfer evidence awaiting review.", 409, "SETTLEMENT_EVIDENCE_NOT_PENDING");
          }

          if (normalizedDecision === "REJECT") {
            if (!notes) throw fail("A review reason is required to reject transfer evidence.", 400, "REVIEW_NOTE_REQUIRED");
            const updated = await tx.distributorSettlementRequestToken.updateMany({
              where: { id: request.id, distributorId, status: "EVIDENCE_SUBMITTED" },
              data: {
                status: "REJECTED",
                reviewedAt: now,
                reviewedByAccountId: reviewerAdminAccountId,
                reviewNotes: notes,
              },
            });
            if (updated.count !== 1) throw fail("This request changed while it was being reviewed.", 409, "SETTLEMENT_REQUEST_CONFLICT");
            await recordSystemAudit({
              ...actorContext,
              actorId: reviewerAdminAccountId,
              actorRole: "ADMIN",
              portalSource: "ADMIN",
            }, {
              action: "DISTRIBUTOR_SETTLEMENT_EVIDENCE_REJECTED",
              entityType: "DistributorSettlementRequestToken",
              entityId: request.id,
              beforeState: { status: request.status },
              afterState: { status: "REJECTED", reviewNotes: notes },
            }, { client: tx });
            await createPortalNotificationForProfile(tx, {
              profileType: "distributor",
              profileId: distributorId,
              recipientRole: "DISTRIBUTOR",
              category: "DISTRIBUTOR_SETTLEMENT",
              title: "Settlement evidence declined",
              message: `Admin declined the evidence for settlement request ${request.id}. Review the reason and resubmit.`,
              href: "/distributor/finance",
              entityType: "DistributorSettlementRequestToken",
              entityId: request.id,
              dedupeKey: `DISTRIBUTOR_SETTLEMENT_REVIEWED:${request.id}:REJECTED`,
            });
            return {
              success: true,
              request: await tx.distributorSettlementRequestToken.findUnique({ where: { id: request.id } }),
              isReplay: false,
            };
          }
          if (normalizedDecision !== "VERIFY") {
            throw fail("Decision must be VERIFY or REJECT.", 400, "INVALID_SETTLEMENT_DECISION");
          }
          if (!financialAccountId) throw fail("Select the active NPR treasury account that received the transfer.", 400, "TREASURY_ACCOUNT_REQUIRED");
          const receivedAmount = parseMoney(actualReceivedAmount);
          if (!receivedAmount.equals(new Prisma.Decimal(String(request.requestedAmount)))) {
            throw fail(
              "The confirmed amount must exactly match the request; partial or mismatched receipts cannot be posted through this workflow.",
              409,
              "ACTUAL_RECEIPT_AMOUNT_MISMATCH",
            );
          }

          const posted = await postDistributorBalanceSettlement({
            distributorId,
            cashAmount: receivedAmount.toFixed(2),
            reference: request.transferReference,
            setoffAgreementReference: request.setoffAgreementReference,
            setoffConfirmed: request.setoffConfirmed,
            financialAccountId,
            transferConfirmed: true,
            idempotencyKey: request.idempotencyKey,
            notes: request.requestNotes || `Verified distributor settlement request ${request.id}.`,
            allocationPlan: request.allocationPlan,
            adminAccountId: reviewerAdminAccountId,
            actorContext,
            client: tx,
            journalPoster,
            allocationService,
            now,
          });
          const updatedRequest = await tx.distributorSettlementRequestToken.update({
            where: { id: request.id },
            data: {
              status: "POSTED",
              financialAccountId,
              settlementId: posted.settlement.id,
              reviewedAt: now,
              reviewedByAccountId: reviewerAdminAccountId,
              reviewNotes: notes,
            },
          });
          await createPortalNotificationForProfile(tx, {
            profileType: "distributor",
            profileId: distributorId,
            recipientRole: "DISTRIBUTOR",
            category: "DISTRIBUTOR_SETTLEMENT",
            title: "Settlement evidence verified",
            message: `Admin verified settlement request ${request.id} and recorded the transfer.`,
            href: "/distributor/finance",
            entityType: "DistributorSettlementRequestToken",
            entityId: request.id,
            dedupeKey: `DISTRIBUTOR_SETTLEMENT_REVIEWED:${request.id}:POSTED`,
          });
          return {
            success: true,
            request: updatedRequest,
            settlement: posted.settlement,
            isReplay: posted.isReplay,
          };
        });
      };

      export const recordDistributorSettlementPayout = async ({
        distributorId,
        requestId,
        transferReference,
        evidenceUrl,
        financialAccountId,
        adminAccountId = null,
        reason = null,
        actorContext = {},
        client = prisma,
        journalPoster = postJournalEntry,
        allocationService = allocatePaymentToDocuments,
        now = new Date(),
      } = {}) => {
        if (!distributorId || !requestId) throw fail("Distributor and settlement request IDs are required.");
        const reference = validateText(transferReference, "Transfer reference", 191, { required: true });
        const evidence = validateText(evidenceUrl, "Evidence URL", 2000, { required: true });
        const payoutReason = validateText(reason, "Settlement payout reason", 2000);
        if (!financialAccountId) throw fail("Select the active NPR treasury account used for the payment.", 400, "TREASURY_ACCOUNT_REQUIRED");
        return runSerializable(client, async (tx) => {
          const request = await tx.distributorSettlementRequestToken.findFirst({
            where: { id: requestId, distributorId, direction: "COMPANY_PAYS", status: "REQUESTED" },
          });
          if (!request) throw fail("This payout request is not open for Admin transfer evidence.", 409, "SETTLEMENT_REQUEST_NOT_OPEN");

          const posted = await postDistributorBalanceSettlement({
            distributorId,
            cashAmount: String(request.requestedAmount),
            reference,
            setoffAgreementReference: request.setoffAgreementReference,
            setoffConfirmed: request.setoffConfirmed,
            financialAccountId,
            transferConfirmed: true,
            idempotencyKey: request.idempotencyKey,
            notes: payoutReason || request.requestNotes || `Admin payout for distributor settlement request ${request.id}.`,
            allocationPlan: request.allocationPlan,
            adminAccountId,
            actorContext,
            client: tx,
            journalPoster,
            allocationService,
            now,
          });
          await tx.distributorSettlementRequestToken.update({
            where: { id: request.id },
            data: {
              status: "PAYMENT_SENT",
              transferReference: reference,
              evidenceUrl: evidence,
              financialAccountId,
              transferSentAt: now,
              transferSentByAccountId: adminAccountId,
              settlementId: posted.settlement.id,
            },
          });
          await createPortalNotificationForProfile(tx, {
            profileType: "distributor",
            profileId: distributorId,
            recipientRole: "DISTRIBUTOR",
            category: "DISTRIBUTOR_SETTLEMENT",
            title: "Settlement payment sent",
            message: `Admin sent payment for settlement request ${request.id}. Confirm receipt in your finance workspace.`,
            href: "/distributor/finance",
            entityType: "DistributorSettlementRequestToken",
            entityId: request.id,
            dedupeKey: `DISTRIBUTOR_SETTLEMENT_PAYOUT_SENT:${request.id}`,
          });
          return {
            success: true,
            request: await tx.distributorSettlementRequestToken.findUnique({ where: { id: request.id } }),
            settlement: posted.settlement,
            isReplay: posted.isReplay,
          };
        });
      };

      export const acknowledgeDistributorSettlementPayout = async ({
        distributorId,
        requestId,
        distributorAccountId = null,
        client = prisma,
        now = new Date(),
      } = {}) => {
        if (!distributorId || !requestId) throw fail("Distributor and settlement request IDs are required.");
        const updated = await client.distributorSettlementRequestToken.updateMany({
          where: { id: requestId, distributorId, direction: "COMPANY_PAYS", status: "PAYMENT_SENT" },
          data: {
            status: "ACKNOWLEDGED",
            acknowledgedAt: now,
            acknowledgedByAccountId: distributorAccountId,
          },
        });
        if (updated.count !== 1) {
          const existing = await client.distributorSettlementRequestToken.findFirst({
            where: { id: requestId, distributorId, direction: "COMPANY_PAYS", status: "ACKNOWLEDGED" },
          });
          if (existing) return { success: true, request: existing, isReplay: true };
          throw fail("This payout is not awaiting your acknowledgment.", 409, "SETTLEMENT_ACK_NOT_PENDING");
        }
        return {
          success: true,
          request: await client.distributorSettlementRequestToken.findUnique({ where: { id: requestId } }),
          isReplay: false,
        };
      };
