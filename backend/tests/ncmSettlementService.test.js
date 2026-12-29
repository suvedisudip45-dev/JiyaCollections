import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import {
  confirmNcmSettlementBatch,
  listNcmSettlementBatches,
  listNcmSettlementCandidates,
  resolveNcmSettlementVariance,
  summarizeNcmSettlementTotals,
  validateNcmSettlementSelection,
} from "../services/ncmSettlementService.js";

const confirmWithEvidence = (options) => confirmNcmSettlementBatch({
  evidenceUrl: "https://example.com/ncm-bank-evidence.jpg",
  ...options,
});

const makeHarness = ({
  settlements,
  exchangeRequests = [],
  exchangeDocuments = [],
  returnRefundDocuments = [],
  returnRecords = [],
  deliveryNcmCharges = {},
  existingCash = null,
  failClaim = false,
  priorBatchStatus = null,
} = {}) => {
  const state = {
    settlements: structuredClone(settlements || []),
    exchangeRequests: structuredClone(exchangeRequests),
    documents: [
      ...(settlements || []).map((settlement, index) => ({
      id: `ncm-cod-doc-${index + 1}`,
      partyId: "ncm-party",
      side: "RECEIVABLE",
      sourceType: "NCM_COD_SALE",
      sourceId: `order-${settlement.id}`,
      originalAmount: settlement.codCollected || 0,
      allocatedAmount: 0,
      remainingAmount: settlement.codCollected || 0,
      status: "OPEN",
      issueDate: new Date("2026-10-01T00:00:00.000Z"),
      idempotencyKey: `NCM_COD_SALE:${settlement.id}`,
      })),
      ...structuredClone(exchangeDocuments),
      ...structuredClone(returnRefundDocuments),
    ],
    returnRecords: structuredClone(returnRecords),
    deliveryNcmCharges: structuredClone(deliveryNcmCharges),
    cash: existingCash,
    priorBatchStatus,
    cashCreates: [],
    balanceIncrements: [],
    journals: [],
    allocations: [],
    batchCreates: [],
    options: null,
  };
  const tx = {
    deliveryOrder: {
      findMany: async ({ where }) => where.id.in.map((id) => ({
        id,
        orderId: `order-${state.settlements.find((settlement) => settlement.deliveryOrderId === id)?.id}`,
        ncmDeliveryCharge: state.deliveryNcmCharges[id] ?? null,
        ncmPaymentStatus: "COMPLETED",
        ncmPaymentStatusSyncedAt: new Date(),
      })),
    },
    accountingParty: {
      upsert: async () => ({ id: "ncm-party" }),
    },
    accountingDocument: {
      findMany: async ({ where }) => state.documents.filter((document) =>
        (!where.partyId || document.partyId === where.partyId) &&
        document.side === where.side &&
        (where.sourceType?.in ? where.sourceType.in.includes(document.sourceType) : document.sourceType === where.sourceType) &&
        (!where.sourceId?.in || where.sourceId.in.includes(document.sourceId)) &&
      (!where.id?.in || where.id.in.includes(document.id)) &&
      (!where.idempotencyKey?.in || where.idempotencyKey.in.includes(document.idempotencyKey)) &&
      (Array.isArray(where.status?.in) ? where.status.in.includes(document.status) : !where.status || where.status === document.status)
      ),
      upsert: async ({ create }) => {
        let document = state.documents.find((item) => item.idempotencyKey === create.idempotencyKey);
        if (!document) {
          document = { id: `document-${state.documents.length + 1}`, ...create };
          state.documents.push(document);
        }
        return document;
      },
      updateMany: async ({ where, data }) => {
        const document = state.documents.find((item) =>
          where.id === item.id &&
          Number(item.allocatedAmount) === Number(where.allocatedAmount) &&
          Number(item.remainingAmount) === Number(where.remainingAmount) &&
          item.status === where.status
        );
        if (!document) return { count: 0 };
        Object.assign(document, data);
        return { count: 1 };
      },
    },
    accountingAllocation: {
      findUnique: async ({ where }) => state.allocations.find((allocation) => allocation.idempotencyKey === where.idempotencyKey) || null,
      create: async ({ data }) => {
        const allocation = { id: `allocation-${state.allocations.length + 1}`, ...data };
        state.allocations.push(allocation);
        return allocation;
      },
    },
    cashTransaction: {
      findUnique: async ({ where }) => state.cash?.idempotencyKey === where.idempotencyKey ? state.cash : null,
      create: async ({ data }) => {
        state.cash = { id: "cash-1", ...data };
        state.cashCreates.push(data);
        return state.cash;
      },
    },
    ncmSettlementBatch: {
      create: async ({ data }) => {
        state.batchCreates.push(data);
        return { id: "batch-1", ...data };
      },
      findFirst: async ({ where }) => state.cash?.id === where.cashTransactionId
        ? { status: state.priorBatchStatus || state.batchCreates.at(-1)?.status || "SETTLED" }
        : null,
    },
    financialAccount: {
      findUnique: async () => ({
        id: "treasury-1",
        accountName: "NPR Bank",
        accountType: "BANK",
        currency: "NPR",
        status: "ACTIVE",
        accountingAccount: { id: "gl-bank", accountCode: "1120", accountType: "ASSET", normalBalance: "DEBIT" },
      }),
      updateMany: async ({ data }) => {
        state.balanceIncrements.push(data.currentBalance.increment);
        return { count: 1 };
      },
    },
    deliveryFinancialSettlement: {
      findMany: async ({ where }) => state.settlements.filter((row) => where.id.in.includes(row.id)),
      updateMany: async ({ where, data }) => {
        if (failClaim && data.settlementState === "SETTLED" && where.id) return { count: 0 };
        const selected = state.settlements.filter((row) =>
          (where.id === row.id || where.id?.in?.includes(row.id)) &&
          (!where.settlementState || row.settlementState === where.settlementState) &&
          (!("journalEntryId" in where) || row.journalEntryId === where.journalEntryId)
        );
        selected.forEach((row) => Object.assign(row, data));
        return { count: selected.length };
      },
    },
    customerReturn: {
      findMany: async ({ where }) => state.returnRecords.filter((record) =>
        where.id.in.includes(record.id) &&
        record.deliveryRoute === where.deliveryRoute &&
        record.refundPayer === where.refundPayer &&
        record.refundStatus === where.refundStatus &&
        record.lifecycleStatus === where.lifecycleStatus &&
        record.ncmReturnPickupOrderId != null
      ),
    },
    orderExchangeRequest: {
      findMany: async ({ where }) => state.exchangeRequests.filter((exchange) =>
        (!where.id?.in || where.id.in.includes(exchange.id)) &&
        (!where.deliveryRoute || where.deliveryRoute === exchange.deliveryRoute) &&
        (!where.priceDifferenceSettlement || where.priceDifferenceSettlement === exchange.priceDifferenceSettlement) &&
        (!where.replacementStatus || where.replacementStatus === exchange.replacementStatus) &&
        (!where.ncmReplacementOrderId?.not || exchange.ncmReplacementOrderId != null) &&
        (!where.replacementDeliveredAt?.gte || exchange.replacementDeliveredAt >= where.replacementDeliveredAt.gte) &&
        (!where.replacementDeliveredAt?.lt || exchange.replacementDeliveredAt < where.replacementDeliveredAt.lt)
      ),
    },
  };
  const client = {
    cashTransaction: tx.cashTransaction,
    $transaction: async (callback, options) => {
      state.options = options;
      return callback(tx);
    },
  };
  return { client, transactionClient: tx, state };
};

const sampleSettlements = () => [
  { id: "set-1", deliveryOrderId: "delivery-set-1", settlementState: "REQUESTED", codExpected: 1000, codCollected: 1000, deliveryFeeExpected: 100, deliveryFeeActual: 90, otherAdjustments: 0, journalEntryId: null },
  { id: "set-2", deliveryOrderId: "delivery-set-2", settlementState: "PENDING", codExpected: 500, codCollected: 500, deliveryFeeExpected: 50, deliveryFeeActual: 45, otherAdjustments: 0, journalEntryId: null },
];

const makeVarianceHarness = ({ varianceAmount, suspenseRemaining = "0.00", receivableRemaining = "100.00" }) => {
  const state = {
    batch: {
      id: "batch-variance",
      idempotencyKey: "NCM_COD_BATCH:hash",
      varianceAmount: String(varianceAmount),
      status: "VARIANCE_OPEN",
    },
    resolutions: [],
    allocations: [],
    journals: [],
    cashTransactions: [],
  };
  const documents = [
    {
      id: "ncm-cod-receivable",
      partyId: "ncm-party",
      side: "RECEIVABLE",
      sourceType: "NCM_COD_SALE",
      sourceId: "order-1",
      remainingAmount: receivableRemaining,
      allocatedAmount: "0.00",
      status: "OPEN",
      idempotencyKey: "NCM_COD_SALE:order-1",
    },
    ...(Number(varianceAmount) > 0 ? [{
      id: "ncm-variance-suspense",
      partyId: "ncm-party",
      side: "PAYABLE",
      sourceType: "NCM_REMITTANCE_VARIANCE",
      sourceId: "hash",
      remainingAmount: suspenseRemaining,
      allocatedAmount: "0.00",
      status: "OPEN",
      idempotencyKey: "NCM_REMITTANCE_VARIANCE:hash",
    }] : []),
  ];
  const tx = {
    ncmSettlementVarianceResolution: {
      findUnique: async ({ where }) => state.resolutions.find((item) => item.idempotencyKey === where.idempotencyKey) || null,
      aggregate: async () => ({
        _sum: { amount: state.resolutions.reduce((sum, item) => sum + Number(item.amount), 0).toFixed(2) },
      }),
      create: async ({ data }) => {
        const resolution = { id: `resolution-${state.resolutions.length + 1}`, ...data };
        state.resolutions.push(resolution);
        return resolution;
      },
    },
    ncmSettlementBatch: {
      findUnique: async () => state.batch,
      updateMany: async ({ data }) => {
        Object.assign(state.batch, data);
        return { count: 1 };
      },
    },
    ncmSettlementBatchItem: {
      findMany: async () => [{ settlementId: "settlement-1" }],
    },
    deliveryFinancialSettlement: {
      findMany: async () => [{ deliveryOrderId: "delivery-1" }],
    },
    deliveryOrder: {
      findMany: async () => [{ orderId: "order-1" }],
    },
    accountingParty: {
      findUnique: async () => ({ id: "ncm-party" }),
    },
    accountingDocument: {
      findUnique: async ({ where }) => documents.find((document) => document.idempotencyKey === where.idempotencyKey) || null,
      findMany: async ({ where }) => documents.filter((document) =>
        document.partyId === where.partyId &&
        document.side === where.side &&
        (Array.isArray(where.sourceType?.in)
          ? where.sourceType.in.includes(document.sourceType)
          : document.sourceType === where.sourceType) &&
        (!where.sourceId?.in || where.sourceId.in.includes(document.sourceId)) &&
        where.status.in.includes(document.status)
      ),
    },
    financialAccount: {
      findUnique: async () => ({
        id: "treasury-1",
        accountName: "NPR Bank",
        accountType: "BANK",
        currency: "NPR",
        status: "ACTIVE",
        currentBalance: "1000.00",
        accountingAccount: { accountCode: "1120", accountType: "ASSET", normalBalance: "DEBIT" },
      }),
      updateMany: async () => ({ count: 1 }),
    },
    cashTransaction: {
      create: async ({ data }) => {
        const cash = { id: `cash-${state.cashTransactions.length + 1}`, ...data };
        state.cashTransactions.push(cash);
        return cash;
      },
    },
  };
  const client = {
    ...tx,
    $transaction: async (callback, options) => {
      state.transactionOptions = options;
      return callback(tx);
    },
  };
  const documentAllocator = async (input) => {
    state.allocations.push(input);
    const doc = input.side === "PAYABLE" ? documents.find(({ side }) => side === "PAYABLE") : documents.find(({ side }) => side === "RECEIVABLE");
    return {
      unallocatedAmount: "0.00",
      allocations: doc ? [{ documentId: doc.id }] : [],
    };
  };
  return { client, transactionClient: tx, state, documentAllocator };
};

test("NCM settlement candidates are date-filtered and paginated for manual selection", async () => {
  let deliveryFilter;
  const result = await listNcmSettlementCandidates({
    startDate: "2026-10-01",
    endDate: "2026-10-02",
    page: 2,
    limit: 1,
  }, {
    deliveryOrder: {
      findMany: async ({ where }) => {
        deliveryFilter = where;
        return [
          { id: "delivery-a", orderId: "order-a", ncmOrderId: 101, ncmPaymentStatus: "COMPLETED", ncmReconciliationRequired: false, lastSyncedAt: new Date(), deliveredAt: new Date("2026-10-02T10:00:00Z") },
          { id: "delivery-b", orderId: "order-b", ncmOrderId: 102, ncmPaymentStatus: "COMPLETED", ncmReconciliationRequired: false, lastSyncedAt: new Date(), deliveredAt: new Date("2026-10-01T10:00:00Z") },
        ];
      },
    },
    deliveryFinancialSettlement: {
      findMany: async () => [
        { id: "settlement-a", deliveryOrderId: "delivery-a", settlementState: "PENDING", codExpected: 1000, deliveryFeeExpected: 100 },
        { id: "settlement-b", deliveryOrderId: "delivery-b", settlementState: "REQUESTED", codCollected: 500, deliveryFeeActual: 40, ncmTicketId: 22 },
      ],
    },
    orderExchangeRequest: { findMany: async () => [] },
    accountingDocument: { findMany: async () => [] },
    customerReturn: {
      findMany: async () => [{
        id: "return-b",
        orderId: "order-b",
        ncmReturnOrderId: 501,
      }],
    },
  });

  assert.equal(deliveryFilter.state, "DELIVERED");
  assert.equal(deliveryFilter.ncmPaymentStatus, undefined);
  assert.ok(deliveryFilter.deliveredAt.gte instanceof Date);
  assert.ok(deliveryFilter.deliveredAt.lt instanceof Date);
  assert.deepEqual(result.candidates.map(({ id }) => id), ["settlement-b"]);
  assert.equal(result.candidates[0].calculatedNetDeposit, "460.00");
  assert.equal(result.candidates[0].returnRequestId, "return-b");
  assert.equal(result.candidates[0].returnNcmOrderId, 501);
  assert.deepEqual(result.pagination, { page: 2, limit: 1, total: 2, pages: 2 });
});

test("NCM settlement candidates use the recorded NCM delivery charge when the settlement fee is blank", async () => {
  const result = await listNcmSettlementCandidates({
    startDate: "2026-10-01",
    endDate: "2026-10-02",
  }, {
    deliveryOrder: {
      findMany: async () => [{
        id: "delivery-ncm-fee",
        orderId: "order-ncm-fee",
        ncmOrderId: 110,
        ncmPaymentStatus: "COMPLETED",
        ncmReconciliationRequired: false,
        ncmDeliveryCharge: "72.50",
        ncmPaymentStatusSyncedAt: new Date(),
        deliveredAt: new Date("2026-10-01T10:00:00Z"),
      }],
    },
    deliveryFinancialSettlement: {
      findMany: async () => [{
        id: "settlement-ncm-fee",
        deliveryOrderId: "delivery-ncm-fee",
        settlementState: "PENDING",
        codExpected: 1000,
        codCollected: 1000,
        deliveryFeeExpected: 100,
        deliveryFeeActual: 0,
        deliveryFeeDiscount: 0,
      }],
    },
    orderExchangeRequest: { findMany: async () => [] },
    accountingDocument: { findMany: async () => [] },
    customerReturn: { findMany: async () => [] },
  });

  assert.equal(result.candidates[0].carrierFee, "72.50");
  assert.equal(result.candidates[0].calculatedNetDeposit, "927.50");
});

test("NCM settlement candidates show delivered return and exchange logistics payables outside COD remittance", async () => {
  const deliveredAt = new Date("2026-10-02T10:00:00Z");
  const result = await listNcmSettlementCandidates({
    startDate: "2026-10-01",
    endDate: "2026-10-03",
  }, {
    deliveryOrder: { findMany: async () => [] },
    deliveryFinancialSettlement: { findMany: async () => [] },
    orderExchangeRequest: {
      findMany: async ({ where }) => where.id?.in
        ? [{
          id: "exchange-payable",
          orderId: "order-exchange-payable",
          customerName: "Exchange Customer",
          ncmReturnOrderId: 7001,
          ncmReplacementOrderId: 7002,
          ncmTotalCharge: "230.00",
          ncmChargeSource: "NCM_ORDER_DETAIL",
          returnPickupCompletedAt: deliveredAt,
          replacementDeliveredAt: deliveredAt,
        }]
        : [],
    },
    customerReturn: {
      findMany: async ({ where }) => where.id?.in
        ? [{
          id: "return-payable",
          orderId: "order-return-payable",
          customerName: "Return Customer",
          ncmReturnOrderId: 7003,
          ncmReturnPickupOrderId: 7004,
          ncmDeliveryCharge: "85.00",
          ncmChargeSource: "NCM_ORDER_DETAIL",
          returnPickupCompletedAt: deliveredAt,
        }]
        : [],
    },
    accountingDocument: { findMany: async () => [] },
    accountPayable: {
      findMany: async () => [
        {
          id: "return-payable-row",
          title: "Return logistics",
          referenceType: "RETURN_LOGISTICS_SETTLEMENT",
          referenceId: "return-payable",
          totalAmount: "85.00",
          remainingBalance: "85.00",
          status: "UNPAID",
        },
        {
          id: "exchange-payable-row",
          title: "Exchange logistics",
          referenceType: "EXCHANGE_LOGISTICS_SETTLEMENT",
          referenceId: "exchange-payable",
          totalAmount: "230.00",
          remainingBalance: "130.00",
          status: "PARTIALLY_PAID",
        },
      ],
    },
  });

  assert.equal(result.candidates.length, 2);
  const byType = new Map(result.candidates.map((candidate) => [candidate.candidateType, candidate]));
  assert.equal(byType.get("RETURN_LOGISTICS_PAYABLE").ncmOrderId, 7004);
  assert.equal(byType.get("RETURN_LOGISTICS_PAYABLE").carrierFee, "85.00");
  assert.equal(byType.get("RETURN_LOGISTICS_PAYABLE").eligible, false);
  assert.equal(byType.get("EXCHANGE_LOGISTICS_PAYABLE").carrierFee, "130.00");
  assert.equal(byType.get("EXCHANGE_LOGISTICS_PAYABLE").logisticsCharge, "230.00");
  assert.equal(byType.get("EXCHANGE_LOGISTICS_PAYABLE").eligible, false);
});

test("delivered NCM COD is ineligible until fresh NCM remittance confirmation", async () => {
  const result = await listNcmSettlementCandidates({
    startDate: "2026-10-01",
    endDate: "2026-10-02",
  }, {
    deliveryOrder: {
      findMany: async () => [
        {
          id: "delivery-stale-payment",
          orderId: "order-stale-payment",
          ncmOrderId: 108,
          ncmPaymentStatus: "COMPLETED",
          ncmReconciliationRequired: false,
          ncmPaymentStatusSyncedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
          deliveredAt: new Date("2026-10-02T10:00:00Z"),
        },
        {
          id: "delivery-pending-payment",
          orderId: "order-pending-payment",
          ncmOrderId: 109,
          ncmPaymentStatus: "COD TRANSFER PENDING",
          ncmReconciliationRequired: false,
          ncmPaymentStatusSyncedAt: new Date(),
          deliveredAt: new Date("2026-10-02T09:00:00Z"),
        },
        {
          id: "delivery-confirmed-payment",
          orderId: "order-confirmed-payment",
          ncmOrderId: 110,
          ncmPaymentStatus: "COMPLETED",
          ncmReconciliationRequired: false,
          ncmPaymentStatusSyncedAt: new Date(),
          deliveredAt: new Date("2026-10-02T08:00:00Z"),
        },
      ],
    },
    deliveryFinancialSettlement: {
      findMany: async () => [
        {
          id: "settlement-stale-payment",
          deliveryOrderId: "delivery-stale-payment",
          settlementState: "COD_RECEIVED",
          codExpected: 3550,
          codCollected: 3550,
          deliveryFeeActual: 199,
        },
        {
          id: "settlement-pending-payment",
          deliveryOrderId: "delivery-pending-payment",
          settlementState: "COD_RECEIVED",
          codExpected: 3550,
          codCollected: 3550,
          deliveryFeeActual: 149,
        },
        {
          id: "settlement-confirmed-payment",
          deliveryOrderId: "delivery-confirmed-payment",
          settlementState: "COD_RECEIVED",
          codExpected: 3550,
          codCollected: 3550,
          deliveryFeeActual: 149,
        },
      ],
    },
    orderExchangeRequest: { findMany: async () => [] },
    accountingDocument: { findMany: async () => [] },
    customerReturn: { findMany: async () => [] },
  });

  assert.equal(result.candidates.length, 3);
  assert.equal(result.candidates.find(({ id }) => id === "settlement-stale-payment").eligible, false);
  assert.equal(result.candidates.find(({ id }) => id === "settlement-stale-payment").candidateType, "DELIVERY_COD_PENDING_PAYMENT");
  assert.equal(result.candidates.find(({ id }) => id === "settlement-pending-payment").eligible, false);
  assert.equal(result.candidates.find(({ id }) => id === "settlement-pending-payment").candidateType, "DELIVERY_COD_PENDING_PAYMENT");
  assert.equal(result.candidates.find(({ id }) => id === "settlement-confirmed-payment").eligible, true);
  assert.equal(result.candidates.find(({ id }) => id === "settlement-confirmed-payment").candidateType, "DELIVERY_COD");
  assert.ok(result.candidates.every((candidate) => candidate.settlementState === "COD_RECEIVED"));
  assert.equal(result.candidates.find(({ id }) => id === "settlement-stale-payment").ncmPaymentStatus, "PAYMENT_STATUS_SYNC_STALE");
  assert.equal(result.candidates.find(({ id }) => id === "settlement-pending-payment").ncmPaymentStatus, "COD TRANSFER PENDING");
});

test("NCM settlement selection requires a fresh completed carrier payment status", async () => {
  let deliveryFilter;
  const selection = await validateNcmSettlementSelection({
    settlementIds: ["settlement-delivered"],
    startDate: "2026-10-01",
    endDate: "2026-10-02",
  }, {
    deliveryFinancialSettlement: {
      findMany: async () => [{
        id: "settlement-delivered",
        deliveryOrderId: "delivery-delivered",
        settlementState: "COD_RECEIVED",
        codCollected: 100,
      }],
    },
    deliveryOrder: {
      findMany: async ({ where }) => {
        deliveryFilter = where;
        return [{
          id: "delivery-delivered",
          ncmPaymentStatus: "COMPLETED",
          ncmPaymentStatusSyncedAt: new Date(),
        }];
      },
    },
  });

  assert.deepEqual(selection.settlementIds, ["settlement-delivered"]);
  assert.equal(deliveryFilter.state, "DELIVERED");
  assert.equal(deliveryFilter.ncmReconciliationRequired, false);
  assert.equal(deliveryFilter.ncmPaymentStatus, undefined);
});

test("NCM settlement selection rejects stale, pending, or uncollected COD", async () => {
  const cases = [
    {
      id: "pending-transfer",
      codCollected: 100,
      ncmPaymentStatus: "COD TRANSFER PENDING",
    },
    {
      id: "stale-completed",
      codCollected: 100,
      ncmPaymentStatus: "COMPLETED",
      ncmPaymentStatusSyncedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    },
    {
      id: "expected-only",
      codCollected: 0,
      ncmPaymentStatus: "COMPLETED",
    },
  ];
  for (const scenario of cases) {
    await assert.rejects(
      validateNcmSettlementSelection({
        settlementIds: [scenario.id],
        startDate: "2026-10-01",
        endDate: "2026-10-02",
      }, {
        deliveryFinancialSettlement: {
          findMany: async () => [{
            id: scenario.id,
            deliveryOrderId: `delivery-${scenario.id}`,
            settlementState: "PENDING",
            codExpected: 100,
            codCollected: scenario.codCollected,
          }],
        },
        deliveryOrder: {
          findMany: async () => [{
            id: `delivery-${scenario.id}`,
            ncmPaymentStatus: scenario.ncmPaymentStatus,
            ncmPaymentStatusSyncedAt: scenario.ncmPaymentStatusSyncedAt || new Date(),
          }],
        },
      }),
      (error) => error.code === "NCM_COD_REMITTANCE_UNCONFIRMED",
    );
  }
});

test("NCM settlement selection allows multiple delivered COD waybills", async () => {
  const selection = await validateNcmSettlementSelection({
    settlementIds: ["settlement-one", "settlement-two"],
    startDate: "2026-10-01",
    endDate: "2026-10-02",
  }, {
    deliveryFinancialSettlement: {
      findMany: async ({ where }) => where.id.in.map((id) => ({
        id,
        deliveryOrderId: `delivery-${id}`,
        settlementState: "COD_RECEIVED",
        codCollected: 100,
      })),
    },
    deliveryOrder: {
      findMany: async ({ where }) => where.id.in.map((id) => ({
        id,
        ncmPaymentStatus: "COMPLETED",
        ncmPaymentStatusSyncedAt: new Date(),
      })),
    },
  });

  assert.deepEqual(selection.settlementIds, ["settlement-one", "settlement-two"]);
  assert.equal(selection.settlements.length, 2);
});

test("NCM settlement candidates include stock-transfer freight as a logistics payable, not COD", async () => {
  const result = await listNcmSettlementCandidates({
    startDate: "2026-10-01",
    endDate: "2026-10-02",
  }, {
    deliveryOrder: { findMany: async () => [] },
    deliveryFinancialSettlement: { findMany: async () => [] },
    orderExchangeRequest: { findMany: async () => [] },
    stockTransferShipment: {
      findMany: async () => [{
        id: "shipment-1",
        stockTransferId: "transfer-1",
        ncmOrderId: "99887",
        deliveredAt: new Date("2026-10-02T10:00:00Z"),
        freightCharge: "300.00",
        freightPaidAmount: "0.00",
        freightSettlementStatus: "PENDING_ADMIN_SETTLEMENT",
        stockTransfer: {
          transferKind: "ADMIN_TO_DISTRIBUTOR",
          distributor: { id: "dist-1", name: "Hub One" },
          manufacturer: null,
        },
      }],
    },
    accountingDocument: { findMany: async () => [] },
    customerReturn: { findMany: async () => [] },
  });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].candidateType, "STOCK_TRANSFER_FREIGHT");
  assert.equal(result.candidates[0].codAmount, "0.00");
  assert.equal(result.candidates[0].carrierFee, "300.00");
});

test("NCM settlement candidates include delivered exchange COD receivables by replacement waybill", async () => {
  const exchangeDate = new Date("2026-10-02T10:00:00Z");
  const result = await listNcmSettlementCandidates({
    startDate: "2026-10-01",
    endDate: "2026-10-02",
  }, {
    deliveryOrder: { findMany: async () => [] },
    deliveryFinancialSettlement: { findMany: async () => [] },
    orderExchangeRequest: {
      findMany: async () => [{
        id: "exchange-1",
        orderId: "order-1",
        ncmReturnOrderId: 98764,
        ncmReplacementOrderId: 98765,
        ncmPaymentStatus: "COMPLETED",
        ncmPaymentStatusSyncedAt: new Date(),
        replacementDeliveredAt: exchangeDate,
        priceDifferenceCodAmount: "200.00",
      }],
    },
    accountingDocument: {
      findMany: async () => [{
        id: "exchange-doc-1",
        idempotencyKey: "NCM_COD_SALE:EXCHANGE-exchange-1",
        sourceId: "EXCHANGE-exchange-1",
        originalAmount: "200.00",
        allocatedAmount: "0.00",
        remainingAmount: "200.00",
      }],
    },
  });

  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].candidateType, "EXCHANGE_COD");
  assert.equal(result.candidates[0].id, "exchange-cod:exchange-1");
  assert.equal(result.candidates[0].ncmOrderId, 98765);
  assert.equal(result.candidates[0].exchangeRequestId, "exchange-1");
  assert.equal(result.candidates[0].returnNcmOrderId, 98764);
  assert.equal(result.candidates[0].replacementNcmOrderId, 98765);
  assert.equal(result.candidates[0].codAmount, "200.00");
  assert.equal(result.candidates[0].calculatedNetDeposit, "200.00");
});

test("NCM settlement candidates include only completed pickup-confirmed return refund credits", async () => {
  const refundDocuments = [
    {
      id: "refund-credit-1",
      sourceId: "return-completed",
      sourceType: "NCM_RETURN_REFUND",
      side: "RECEIVABLE",
      documentType: "CREDIT_NOTE",
      status: "OPEN",
      idempotencyKey: "NCM_RETURN_REFUND:return-completed",
      originalAmount: "125.00",
      allocatedAmount: "25.00",
      remainingAmount: "100.00",
      issueDate: new Date("2026-10-02T10:00:00Z"),
    },
    {
      id: "refund-credit-2",
      sourceId: "return-pending",
      sourceType: "NCM_RETURN_REFUND",
      side: "RECEIVABLE",
      documentType: "CREDIT_NOTE",
      status: "OPEN",
      idempotencyKey: "NCM_RETURN_REFUND:return-pending",
      originalAmount: "80.00",
      allocatedAmount: "0.00",
      remainingAmount: "80.00",
      issueDate: new Date("2026-10-02T10:00:00Z"),
    },
  ];
  const returns = [
    {
      id: "return-completed",
      orderId: "order-1",
      customerName: "Customer One",
      refundPayer: "NCM",
      refundStatus: "COMPLETED",
      lifecycleStatus: "REFUNDED",
      ncmReturnPickupOrderId: 456,
      completedAt: new Date("2026-10-03T10:00:00Z"),
    },
    {
      id: "return-pending",
      orderId: "order-2",
      customerName: "Customer Two",
      refundPayer: "NCM",
      refundStatus: "PENDING",
      lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
      ncmReturnPickupOrderId: 457,
      completedAt: null,
    },
  ];
  const result = await listNcmSettlementCandidates({
    startDate: "2026-10-01",
    endDate: "2026-10-04",
  }, {
    deliveryOrder: { findMany: async () => [] },
    deliveryFinancialSettlement: { findMany: async () => [] },
    orderExchangeRequest: { findMany: async () => [] },
    accountingDocument: { findMany: async () => refundDocuments },
    customerReturn: {
      findMany: async ({ where }) => returns.filter((record) =>
        record.refundPayer === where.refundPayer &&
        record.refundStatus === where.refundStatus &&
        record.lifecycleStatus === where.lifecycleStatus &&
        record.ncmReturnPickupOrderId != null
      ),
    },
  });

  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].candidateType, "NCM_RETURN_REFUND_OFFSET");
  assert.equal(result.candidates[0].returnRequestId, "return-completed");
  assert.equal(result.candidates[0].returnRefundOffset, "100.00");
  assert.equal(result.candidates[0].ncmOrderId, 456);
});

test("NCM exchange COD candidates require a current completed payment status", async () => {
  const now = Date.now();
  const requests = [
    { id: "missing-sync", ncmPaymentStatus: "COMPLETED", ncmPaymentStatusSyncedAt: null },
    { id: "stale-sync", ncmPaymentStatus: "COMPLETED", ncmPaymentStatusSyncedAt: new Date(now - 25 * 60 * 60 * 1000) },
    { id: "future-sync", ncmPaymentStatus: "COMPLETED", ncmPaymentStatusSyncedAt: new Date(now + 60 * 1000) },
    { id: "pending-payment", ncmPaymentStatus: "PENDING", ncmPaymentStatusSyncedAt: new Date(now) },
  ];
  const result = await listNcmSettlementCandidates({
    startDate: "2026-10-01",
    endDate: "2026-10-02",
  }, {
    deliveryOrder: { findMany: async () => [] },
    deliveryFinancialSettlement: { findMany: async () => [] },
    orderExchangeRequest: {
      findMany: async () => requests.map((request) => ({
        ...request,
        orderId: "order-1",
        ncmReturnOrderId: null,
        ncmReplacementOrderId: 98765,
        replacementDeliveredAt: new Date("2026-10-02T10:00:00Z"),
        priceDifferenceCodAmount: "200.00",
      })),
    },
    accountingDocument: {
      findMany: async () => requests.map(({ id }) => ({
        id: `doc-${id}`,
        idempotencyKey: `NCM_COD_SALE:EXCHANGE-${id}`,
        sourceId: `EXCHANGE-${id}`,
        originalAmount: "200.00",
        allocatedAmount: "0.00",
        remainingAmount: "200.00",
      })),
    },
  });

  const candidates = new Map(result.candidates.map((candidate) => [candidate.exchangeRequestId, candidate]));
  assert.equal(candidates.get("missing-sync").eligible, false);
  assert.equal(candidates.get("missing-sync").ncmPaymentStatus, "PAYMENT_STATUS_SYNC_STALE");
  assert.equal(candidates.get("stale-sync").eligible, false);
  assert.equal(candidates.get("future-sync").eligible, false);
  assert.equal(candidates.get("pending-payment").eligible, false);
});

test("NCM exchange settlement selection rejects stale payment status", async () => {
  await assert.rejects(
    validateNcmSettlementSelection({
      settlementIds: ["exchange-cod:exchange-stale"],
      startDate: "2026-10-01",
      endDate: "2026-10-02",
    }, {
      orderExchangeRequest: {
        findMany: async () => [{
          id: "exchange-stale",
          ncmPaymentStatusSyncedAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
        }],
      },
    }),
    { code: "NCM_EXCHANGE_PAYMENT_STATUS_STALE" },
  );
});

test("NCM batch history bounds resolution details but derives remaining variance from all resolutions", async () => {
  let resolutionQuery;
  let batchQuery;
  const result = await listNcmSettlementBatches({
    ncmSettlementBatch: {
      findMany: async (query) => {
        batchQuery = query;
        return [{
          id: "batch-history",
          varianceAmount: "-100.00",
          varianceResolutions: [
            { id: "latest-resolution", amount: "20.00", createdAt: new Date("2026-11-07T00:00:00Z") },
          ],
          _count: { items: 2 },
        }];
      },
    },
    ncmSettlementVarianceResolution: {
      groupBy: async (query) => {
        resolutionQuery = query;
        return [{ batchId: "batch-history", _sum: { amount: "75.00" } }];
      },
    },
  });

  assert.equal(batchQuery.take, 50);
  assert.equal(batchQuery.include.varianceResolutions.take, 20);
  assert.equal(resolutionQuery.by[0], "batchId");
  assert.equal(resolutionQuery.where.reversedAt, null);
  assert.equal(result.batches[0].resolvedVarianceAmount, "75.00");
  assert.equal(result.batches[0].remainingVarianceAmount, "25.00");
  assert.equal(result.batches[0].varianceResolutions[0].id, "latest-resolution");
});

test("NCM settlement posts a net receipt once for one waybill", async () => {
  const harness = makeHarness({ settlements: sampleSettlements() });
  let carrierFeeInput;
  const result = await confirmWithEvidence({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "910.00",
    reference: "BANK-REF-01",
    notes: "Statement 10/27",
    client: harness.client,
    settlementPoster: async (settlement, { client }) => {
      assert.ok(client);
      assert.equal(settlement.transactionDate.toISOString(), "2026-10-27T04:00:00.000Z");
      harness.state.journals.push(settlement);
      return { id: "journal-1" };
    },
    carrierFeeAccrualPoster: async (input) => {
      carrierFeeInput = input;
      return { id: "fee-journal-1" };
    },
    now: new Date("2026-10-27T04:00:00.000Z"),
  });

  assert.equal(result.netDeposit, "910.00");
  assert.equal(result.totalCod, "1000.00");
  assert.equal(result.totalFee, "90.00");
  assert.equal(result.settledCount, 1);
  assert.equal(harness.state.cashCreates.length, 1);
  assert.equal(harness.state.cashCreates[0].amount, "910.00");
  assert.equal(harness.state.balanceIncrements[0], "910.00");
  assert.deepEqual(harness.state.settlements.map((row) => [row.settlementState, row.journalEntryId]), [
    ["SETTLED", "journal-1"],
    ["PENDING", null],
  ]);
  assert.equal(harness.state.journals[0].cashAccountCode, "1120");
  assert.equal(carrierFeeInput.transactionDate.toISOString(), "2026-10-27T04:00:00.000Z");
  assert.equal(Number(harness.state.documents.find((document) => document.side === "PAYABLE").originalAmount), 90);
  assert.equal(harness.state.documents.filter((document) => document.status === "PAID").length, 2);
  assert.equal(harness.state.batchCreates[0].items.create.length, 1);
  assert.deepEqual(harness.state.batchCreates[0].items.create.map(({ priorSettlementState }) => priorSettlementState), [
    "REQUESTED",
  ]);
  assert.equal(harness.state.batchCreates[0].status, "SETTLED");
  assert.equal(harness.state.options.isolationLevel, "Serializable");
});

test("NCM settlement posts one remittance batch for multiple delivery waybills", async () => {
  const harness = makeHarness({ settlements: sampleSettlements() });
  const result = await confirmWithEvidence({
    settlementIds: ["set-1", "set-2"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "1365.00",
    reference: "BANK-REF-BULK",
    notes: "Combined NCM bank remittance",
    client: harness.client,
    settlementPoster: async (settlement, { client }) => {
      assert.ok(client);
      harness.state.journals.push(settlement);
      return { id: "bulk-journal" };
    },
    carrierFeeAccrualPoster: async () => ({ id: "bulk-fee-journal" }),
    documentAllocator: async () => ({ unallocatedAmount: "0.00" }),
    now: new Date("2026-10-27T04:00:00.000Z"),
  });

  assert.equal(result.netDeposit, "1365.00");
  assert.equal(result.totalCod, "1500.00");
  assert.equal(result.totalFee, "135.00");
  assert.equal(result.settledCount, 2);
  assert.deepEqual(harness.state.settlements.map(({ settlementState, journalEntryId }) => [
    settlementState,
    journalEntryId,
  ]), [
    ["SETTLED", "bulk-journal"],
    ["SETTLED", "bulk-journal"],
  ]);
  assert.equal(harness.state.batchCreates[0].items.create.length, 2);
  assert.equal(harness.state.cashCreates.length, 1);
});

test("NCM settlement confirmation supports a bulk batch of delivery and exchange COD waybills", async () => {
  const exchangeDate = new Date("2026-10-02T10:00:00Z");
  const harness = makeHarness({
    settlements: [{
      ...sampleSettlements()[0],
      codExpected: 1000,
      codCollected: 1000,
      deliveryFeeActual: 100,
    }],
    exchangeRequests: [{
      id: "exchange-1",
      orderId: "order-exchange",
      deliveryRoute: "NCM",
      priceDifferenceSettlement: "NCM_COD_COLLECTION",
      priceDifferenceCodAmount: "200.00",
      ncmPaymentStatus: "COMPLETED",
      ncmPaymentStatusSyncedAt: new Date(),
      replacementStatus: "DELIVERED",
      replacementDeliveredAt: exchangeDate,
      ncmReplacementOrderId: 98765,
    }],
    exchangeDocuments: [{
      id: "exchange-doc-1",
      partyId: "ncm-party",
      side: "RECEIVABLE",
      sourceType: "NCM_COD_SALE",
      sourceId: "EXCHANGE-exchange-1",
      originalAmount: "200.00",
      allocatedAmount: "0.00",
      remainingAmount: "200.00",
      status: "OPEN",
      idempotencyKey: "NCM_COD_SALE:EXCHANGE-exchange-1",
    }],
  });
  const result = await confirmWithEvidence({
    settlementIds: ["set-1", "exchange-cod:exchange-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "1100.00",
    reference: "NCM-STATEMENT-02",
    notes: "Regular delivery plus exchange replacement waybill.",
    periodStart: "2026-10-01",
    periodEnd: "2026-10-03",
    client: harness.client,
    settlementPoster: async () => ({ id: "mixed-journal" }),
    carrierFeeAccrualPoster: async () => ({ id: "mixed-fee-journal" }),
    documentAllocator: async () => ({ unallocatedAmount: "0.00" }),
  });
  assert.equal(result.settledCount, 2);
  assert.equal(result.totalCod, "1200.00");
  assert.equal(harness.state.batchCreates[0].items.create.length, 2);
  assert.equal(harness.state.settlements[0].settlementState, "SETTLED");
});

test("NCM settlement confirmation deducts the actual NCM charge when the settlement fee is blank", async () => {
  const harness = makeHarness({
    settlements: [{
      ...sampleSettlements()[0],
      codExpected: 1000,
      codCollected: 1000,
      deliveryFeeExpected: 100,
      deliveryFeeActual: 0,
      deliveryFeeDiscount: 0,
    }],
    deliveryNcmCharges: { "delivery-set-1": "72.50" },
  });
  const result = await confirmWithEvidence({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "927.50",
    reference: "NCM-CHARGE-72-50",
    notes: "Use the carrier-reported NCM charge.",
    client: harness.client,
    settlementPoster: async (settlement) => {
      harness.state.journals.push(settlement);
      return { id: "ncm-charge-journal" };
    },
    carrierFeeAccrualPoster: async () => ({ id: "ncm-charge-fee-journal" }),
    documentAllocator: async () => ({ unallocatedAmount: "0.00" }),
  });

  assert.equal(result.totalFee, "72.50");
  assert.equal(result.netDeposit, "927.50");
  assert.equal(harness.state.journals[0].deliveryFeeActual, "72.50");
});

test("NCM remittance applies confirmed return refund credits against COD exactly once", async () => {
  const harness = makeHarness({
    settlements: [sampleSettlements()[0]],
    returnRefundDocuments: [{
      id: "return-credit-1",
      partyId: "ncm-party",
      side: "RECEIVABLE",
      documentType: "CREDIT_NOTE",
      sourceType: "NCM_RETURN_REFUND",
      sourceId: "return-1",
      originalAmount: "200.00",
      allocatedAmount: "0.00",
      remainingAmount: "200.00",
      status: "OPEN",
      idempotencyKey: "NCM_RETURN_REFUND:return-1",
    }],
    returnRecords: [{
      id: "return-1",
      orderId: "order-1",
      customerName: "Customer",
      deliveryRoute: "NCM",
      refundPayer: "NCM",
      refundStatus: "COMPLETED",
      lifecycleStatus: "REFUNDED",
      ncmReturnPickupOrderId: 45678,
      completedAt: new Date("2026-10-10T00:00:00Z"),
    }],
  });
  const allocations = [];
  let postedSettlement;
  const result = await confirmWithEvidence({
    settlementIds: ["set-1", "ncm-return-refund:return-credit-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "710.00",
    reference: "NCM-RETURN-OFFSET",
    notes: "COD remittance net of NCM-paid return refund.",
    client: harness.client,
    settlementPoster: async (settlement) => {
      postedSettlement = settlement;
      return { id: "offset-journal" };
    },
    carrierFeeAccrualPoster: async () => ({ id: "fee-journal" }),
    documentAllocator: async (input) => {
      allocations.push(input);
      return { unallocatedAmount: "0.00" };
    },
  });

  assert.equal(result.expectedNetDeposit, "710.00");
  assert.equal(result.totalReturnRefundOffset, "200.00");
  assert.equal(postedSettlement.returnRefundOffset, "200.00");
  assert.equal(harness.state.batchCreates[0].totalReturnRefundOffset, "200.00");
  assert.deepEqual(harness.state.batchCreates[0].items.create.at(-1), {
    accountingDocumentId: "return-credit-1",
    returnRefundOffsetAmount: "200.00",
  });
  assert.deepEqual(allocations.map(({ allocationType, amount, sourceTypes }) => ({
    allocationType,
    amount: String(amount),
    sourceTypes,
  })), [
    { allocationType: "CASH", amount: "800", sourceTypes: ["NCM_COD_SALE"] },
    { allocationType: "OFFSET", amount: "200", sourceTypes: ["NCM_COD_SALE"] },
    { allocationType: "OFFSET", amount: "200", sourceTypes: ["NCM_RETURN_REFUND"] },
    { allocationType: undefined, amount: "90", sourceTypes: ["NCM_CARRIER_FEE"] },
  ]);
});

test("NCM batch refuses to substitute the expected remittance for an actual deposit", async () => {
  const harness = makeHarness({ settlements: sampleSettlements() });
  await assert.rejects(() => confirmWithEvidence({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    reference: "BANK-REF-NO-DEPOSIT",
    client: harness.client,
  }), (error) => error.code === "INVALID_NET_DEPOSIT");
  assert.equal(harness.state.cashCreates.length, 0);
  assert.equal(harness.state.batchCreates.length, 0);
});

test("NCM batch requires uploaded bank evidence before recording remittance", async () => {
  const harness = makeHarness({ settlements: sampleSettlements() });
  await assert.rejects(() => confirmNcmSettlementBatch({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "910.00",
    reference: "BANK-REF-EVIDENCE",
    client: harness.client,
  }), (error) => error.code === "NCM_BANK_EVIDENCE_REQUIRED");
  assert.equal(harness.state.cashCreates.length, 0);
});

test("NCM batch requires a bank reference before recording remittance", async () => {
  const harness = makeHarness({ settlements: sampleSettlements() });
  await assert.rejects(() => confirmNcmSettlementBatch({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "910.00",
    evidenceUrl: "https://example.com/ncm-bank-evidence.jpg",
    client: harness.client,
  }), (error) => error.code === "NCM_BANK_REFERENCE_REQUIRED");
  assert.equal(harness.state.cashCreates.length, 0);
});

test("NCM remittance aggregation preserves fractional collected COD as decimal strings", async () => {
  const harness = makeHarness({
    settlements: [{
      id: "fractional",
      deliveryOrderId: "delivery-fractional",
      settlementState: "PENDING",
      codExpected: 100.35,
      codCollected: 100.35,
      deliveryFeeExpected: 5.1,
      deliveryFeeActual: 5.1,
      deliveryFeeDiscount: 0,
      journalEntryId: null,
    }],
  });
  const result = await confirmWithEvidence({
    settlementIds: ["fractional"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "95.25",
    reference: "BANK-REF-FRACTIONAL",
    client: harness.client,
    settlementPoster: async (settlement) => {
      assert.equal(settlement.codCollected, "100.35");
      assert.equal(settlement.deliveryFeeActual, "5.10");
      return { id: "fractional-journal" };
    },
    carrierFeeAccrualPoster: async () => ({ id: "fractional-fee-journal" }),
  });

  assert.equal(result.netDeposit, "95.25");
  assert.equal(harness.state.cashCreates[0].amount, "95.25");
  assert.equal(harness.state.batchCreates[0].totalCod, "100.35");
});

test("NCM settlement execution supports the approval service transaction client", async () => {
  const harness = makeHarness({ settlements: sampleSettlements() });
  const result = await confirmWithEvidence({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "910.00",
    reference: "NCM-OUTER-TX",
    notes: "Approved NCM remittance.",
    client: harness.transactionClient,
    settlementPoster: async () => ({ id: "approval-journal" }),
    carrierFeeAccrualPoster: async () => ({ id: "approval-fee-journal" }),
  });

  assert.equal(result.success, true);
  assert.equal(harness.state.options, null);
});

test("NCM discount reduces the carrier fee deduction without changing COD collected", async () => {
  const harness = makeHarness({
    settlements: [{
      id: "discounted",
      deliveryOrderId: "delivery-discounted",
      settlementState: "PENDING",
      codExpected: 1535,
      codCollected: 1535,
      deliveryFeeExpected: 199,
      deliveryFeeActual: 159.2,
      deliveryFeeDiscount: 39.8,
      otherAdjustments: 0,
      journalEntryId: null,
    }],
  });
  const result = await confirmWithEvidence({
    settlementIds: ["discounted"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "1375.80",
    reference: "BANK-REF-DISCOUNT",
    client: harness.client,
    settlementPoster: async (settlement) => {
      harness.state.journals.push(settlement);
      return { id: "discount-journal" };
    },
    carrierFeeAccrualPoster: async ({ feeAmount }) => {
      assert.equal(feeAmount, "159.20");
      return { id: "discount-fee-journal" };
    },
  });

  assert.equal(result.totalCod, "1535.00");
  assert.equal(result.totalFee, "159.20");
  assert.equal(result.netDeposit, "1375.80");
});

test("NCM waybill settlement idempotency returns prior receipt and does not post cash twice", async () => {
  const firstHarness = makeHarness({ settlements: sampleSettlements() });
  const options = {
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "910.00",
    reference: "BANK-REF-IDEMPOTENCY",
    client: firstHarness.client,
    settlementPoster: async () => ({ id: "journal-1" }),
    carrierFeeAccrualPoster: async () => ({ id: "fee-journal-1" }),
  };
  const first = await confirmWithEvidence(options);
  const replay = await confirmWithEvidence(options);
  assert.equal(first.alreadyProcessed, false);
  assert.equal(replay.alreadyProcessed, true);
  assert.equal(firstHarness.state.cashCreates.length, 1);
  await assert.rejects(() => confirmWithEvidence({
    ...options,
    actualNetDeposit: "909.99",
  }), (error) => error.code === "NCM_SETTLEMENT_ALREADY_PROCESSED");
});

test("NCM waybill settlement can be recorded again after its prior batch was corrected", async () => {
  const ids = ["set-1"];
  const originalKey = `NCM_COD_BATCH:${crypto.createHash("sha256").update(ids.join("|")).digest("hex")}`;
  const harness = makeHarness({
    settlements: sampleSettlements(),
    priorBatchStatus: "REVERSED",
    existingCash: {
      id: "cash-prior-batch",
      idempotencyKey: originalKey,
      referenceId: originalKey,
      toAccountId: "treasury-1",
      amount: "910.00",
    },
  });
  const result = await confirmWithEvidence({
    settlementIds: ids,
    financialAccountId: "treasury-1",
    actualNetDeposit: "910.00",
    reference: "BANK-REF-RETRY",
    client: harness.client,
    settlementPoster: async () => ({ id: "journal-retry" }),
    carrierFeeAccrualPoster: async () => ({ id: "fee-journal-retry" }),
  });

  assert.equal(result.alreadyProcessed, false);
  assert.notEqual(harness.state.batchCreates[0].idempotencyKey, originalKey);
  assert.equal(harness.state.cashCreates.length, 1);
});

test("NCM batch rejects non-open rows and fees that exceed remittance", async () => {
  const closed = makeHarness({ settlements: [{ ...sampleSettlements()[0], settlementState: "SETTLED" }] });
  await assert.rejects(() => confirmWithEvidence({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "1365.00",
    reference: "BANK-REF-CLOSED",
    client: closed.client,
  }), (error) => error.code === "SETTLEMENTS_NOT_OPEN");

  const excessiveFee = makeHarness({
    settlements: [{ ...sampleSettlements()[0], codCollected: 50, deliveryFeeActual: 50, codExpected: 50 }],
  });
  await assert.rejects(() => confirmWithEvidence({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "1.00",
    reference: "BANK-REF-FEE",
    client: excessiveFee.client,
  }), (error) => error.code === "NON_POSITIVE_NET_REMITTANCE");
});

test("NCM settlement summary returns exact gross COD and fee totals as decimal strings", () => {
  const summary = summarizeNcmSettlementTotals({
    settlements: [
      { codExpected: 100.1, deliveryFeeActual: 2.25, deliveryFeeDiscount: 0.25, settlementState: "PENDING" },
      { codExpected: 200.2, codCollected: 200.2, deliveryFeeActual: 4.5, deliveryFeeDiscount: 0, settlementState: "SETTLED" },
    ],
    deliveries: [{ customerDeliveryCharge: 10.1 }],
    batches: [{ totalCod: "200.20" }],
  });

  assert.equal(summary.totalDeliveryChargeExpected, "10.10");
  assert.equal(summary.totalCarrierDiscounts, "0.25");
  assert.equal(summary.totalDeliveryChargePaid, "4.50");
  assert.equal(summary.deliveryChargeToPay, "2.25");
  assert.equal(summary.codExpected, "300.30");
  assert.equal(summary.codSettledGross, "200.20");
  assert.equal(summary.codOpenExpected, "100.10");
  assert.equal(summary.codReceived, "200.20");
  assert.equal(summary.codToReceive, "100.10");
  assert.equal(summarizeNcmSettlementTotals({
    deliveries: [{ customerDeliveryCharge: 1.005 }],
  }).totalDeliveryChargeExpected, "1.00");
  assert.equal(summarizeNcmSettlementTotals({
    deliveries: [{ customerDeliveryCharge: 0.005 }, { customerDeliveryCharge: 0.005 }],
  }).totalDeliveryChargeExpected, "0.00");
});

test("NCM shortfall collection posts cash and allocates only against its open COD receivables", async () => {
  const harness = makeVarianceHarness({ varianceAmount: "-100.00", receivableRemaining: "100.00" });
  const resolutionInput = {
    batchId: "batch-variance",
    action: "COLLECT_SHORTFALL",
    amount: "30.00",
    financialAccountId: "treasury-1",
    reference: "BANK-RECEIPT-30",
    notes: "NCM paid the remaining portion",
    idempotencyKey: "ncm-shortfall-collect-001",
    client: harness.client,
    documentAllocator: harness.documentAllocator,
    journalPoster: async (journal) => {
      harness.state.journals.push(journal);
      return { id: "journal-collect" };
    },
  };
  const result = await resolveNcmSettlementVariance(resolutionInput);
  const replay = await resolveNcmSettlementVariance(resolutionInput);

  assert.equal(result.remainingVarianceAmount, "70.00");
  assert.equal(replay.alreadyProcessed, true);
  assert.equal(harness.state.batch.status, "VARIANCE_PARTIALLY_RESOLVED");
  assert.equal(harness.state.cashTransactions[0].type, "INFLOW");
  assert.equal(harness.state.cashTransactions.length, 1);
  assert.equal(harness.state.cashTransactions[0].amount, "30.00");
  assert.deepEqual(harness.state.journals[0].lines.map((line) => [line.accountCode, Number(line.debit), Number(line.credit)]), [
    ["1120", 30, 0],
    ["1170", 0, 30],
  ]);
  assert.equal(harness.state.allocations[0].side, "RECEIVABLE");
  assert.deepEqual(harness.state.allocations[0].targetDocumentIds, ["ncm-cod-receivable"]);
  assert.equal(harness.state.transactionOptions.isolationLevel, "Serializable");
});

test("NCM shortfall write-off clears COD receivable to operating expense without cash movement", async () => {
  const harness = makeVarianceHarness({ varianceAmount: "-39.00", receivableRemaining: "39.00" });
  const result = await resolveNcmSettlementVariance({
    batchId: "batch-variance",
    action: "WRITE_OFF_SHORTFALL",
    amount: "39.00",
    reference: "NCM-PENALTY-39",
    notes: "Documented NCM penalty confirmed against the carrier statement.",
    idempotencyKey: "ncm-shortfall-writeoff-001",
    client: harness.client,
    documentAllocator: harness.documentAllocator,
    journalPoster: async (journal) => {
      harness.state.journals.push(journal);
      return { id: "journal-writeoff" };
    },
  });

  assert.equal(result.remainingVarianceAmount, "0.00");
  assert.equal(harness.state.batch.status, "VARIANCE_RESOLVED");
  assert.equal(harness.state.cashTransactions.length, 0);
  assert.deepEqual(harness.state.journals[0].lines.map((line) => [line.accountCode, Number(line.debit), Number(line.credit)]), [
    ["6700", 39, 0],
    ["1170", 0, 39],
  ]);
  assert.equal(harness.state.allocations[0].side, "RECEIVABLE");
  assert.equal(harness.state.allocations[0].allocationType, "OFFSET");
});

test("NCM variance resolution supports the approval service transaction client", async () => {
  const harness = makeVarianceHarness({ varianceAmount: "-100.00", receivableRemaining: "100.00" });
  const result = await resolveNcmSettlementVariance({
    batchId: "batch-variance",
    action: "COLLECT_SHORTFALL",
    amount: "50.00",
    financialAccountId: "treasury-1",
    idempotencyKey: "approval-transaction-resolution",
    reference: "NCM-OUTER-TX",
    notes: "Approved shortfall collection.",
    client: harness.transactionClient,
    documentAllocator: harness.documentAllocator,
    journalPoster: async () => ({ id: "approval-resolution-journal" }),
  });

  assert.equal(result.success, true);
  assert.equal(harness.state.transactionOptions, undefined);
});

test("NCM overpayment can be applied to open COD receivables without cash movement", async () => {
  const harness = makeVarianceHarness({ varianceAmount: "100.00", suspenseRemaining: "100.00" });
  const result = await resolveNcmSettlementVariance({
    batchId: "batch-variance",
    action: "APPLY_OVERPAYMENT",
    amount: "25.00",
    reference: "NCM-STATEMENT-25",
    notes: "Apply NCM overpayment to the next open COD balance",
    idempotencyKey: "ncm-overpayment-apply-001",
    client: harness.client,
    documentAllocator: harness.documentAllocator,
    journalPoster: async (journal) => {
      harness.state.journals.push(journal);
      return { id: "journal-apply" };
    },
  });

  assert.equal(result.remainingVarianceAmount, "75.00");
  assert.equal(harness.state.batch.status, "VARIANCE_PARTIALLY_RESOLVED");
  assert.equal(harness.state.cashTransactions.length, 0);
  assert.deepEqual(harness.state.journals[0].lines.map((line) => [line.accountCode, Number(line.debit), Number(line.credit)]), [
    ["2185", 25, 0],
    ["1170", 0, 25],
  ]);
  assert.deepEqual(harness.state.allocations.map(({ side, allocationType }) => [side, allocationType]), [
    ["PAYABLE", "OFFSET"],
    ["RECEIVABLE", "OFFSET"],
  ]);
});

test("NCM overpayment refund posts a treasury outflow and clears suspense", async () => {
  const harness = makeVarianceHarness({ varianceAmount: "100.00", suspenseRemaining: "100.00" });
  const result = await resolveNcmSettlementVariance({
    batchId: "batch-variance",
    action: "REFUND_OVERPAYMENT",
    amount: "40.00",
    financialAccountId: "treasury-1",
    reference: "BANK-REFUND-40",
    notes: "Refund NCM overpayment",
    idempotencyKey: "ncm-overpayment-refund-001",
    client: harness.client,
    documentAllocator: harness.documentAllocator,
    journalPoster: async (journal) => {
      harness.state.journals.push(journal);
      return { id: "journal-refund" };
    },
  });

  assert.equal(result.remainingVarianceAmount, "60.00");
  assert.equal(harness.state.cashTransactions[0].type, "OUTFLOW");
  assert.equal(harness.state.cashTransactions[0].fromAccountId, "treasury-1");
  assert.deepEqual(harness.state.journals[0].lines.map((line) => [line.accountCode, Number(line.debit), Number(line.credit)]), [
    ["2185", 40, 0],
    ["1120", 0, 40],
  ]);
  assert.equal(harness.state.allocations[0].allocationType, "CASH");
});

test("NCM variance resolution rejects actions that do not match the batch variance", async () => {
  const harness = makeVarianceHarness({ varianceAmount: "-100.00" });
  await assert.rejects(() => resolveNcmSettlementVariance({
    batchId: "batch-variance",
    action: "REFUND_OVERPAYMENT",
    amount: "10.00",
    financialAccountId: "treasury-1",
    reference: "REF-10",
    notes: "Wrong action",
    idempotencyKey: "ncm-wrong-action-001",
    client: harness.client,
    documentAllocator: harness.documentAllocator,
    journalPoster: async () => {
      throw new Error("Journal must not be posted");
    },
  }), (error) => error.code === "VARIANCE_ACTION_MISMATCH");
});

test("NCM waybill short payment is posted as an open receivable variance", async () => {
  const harness = makeHarness({ settlements: sampleSettlements() });
  const result = await confirmWithEvidence({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "890.00",
    reference: "BANK-REF-SHORT",
    varianceType: "PENALTY_OR_FINE",
    varianceReason: "NCM deducted a documented late pickup penalty.",
    client: harness.client,
    settlementPoster: async (settlement) => {
      harness.state.journals.push(settlement);
      return { id: "short-payment-journal" };
    },
    carrierFeeAccrualPoster: async () => ({ id: "fee-journal" }),
  });

  assert.equal(result.expectedNetDeposit, "910.00");
  assert.equal(result.netDeposit, "890.00");
  assert.equal(result.varianceAmount, "-20.00");
  assert.equal(harness.state.cashCreates[0].amount, "890.00");
  assert.equal(
    harness.state.allocations
      .filter((allocation) => allocation.documentId === "ncm-cod-doc-1")
      .reduce((total, allocation) => total + Number(allocation.amount), 0),
    980,
  );
  assert.equal(Number(harness.state.documents.find((document) => document.id === "ncm-cod-doc-1").remainingAmount), 20);
  assert.equal(harness.state.batchCreates[0].status, "VARIANCE_OPEN");
  assert.equal(harness.state.batchCreates[0].varianceAmount, "-20.00");
  assert.equal(harness.state.batchCreates[0].varianceReason, "NCM deducted a documented late pickup penalty.");
});

test("NCM waybill overpayment is held as an open payable suspense document", async () => {
  const harness = makeHarness({ settlements: sampleSettlements() });
  const result = await confirmWithEvidence({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "950.00",
    reference: "BANK-REF-OVER",
    varianceType: "OTHER",
    varianceReason: "NCM transferred an extra amount pending statement clarification.",
    client: harness.client,
    settlementPoster: async () => ({ id: "overpayment-journal" }),
    carrierFeeAccrualPoster: async () => ({ id: "fee-journal" }),
  });

  assert.equal(result.varianceAmount, "40.00");
  const varianceDocument = harness.state.documents.find((document) => document.sourceType === "NCM_REMITTANCE_VARIANCE");
  assert.equal(varianceDocument.side, "PAYABLE");
  assert.equal(Number(varianceDocument.originalAmount), 40);
  assert.equal(harness.state.batchCreates[0].status, "VARIANCE_OPEN");
});

test("NCM variance requires an explanation and settlement claims remain concurrency-safe", async () => {
  const unexplainedVariance = makeHarness({ settlements: sampleSettlements() });
  await assert.rejects(() => confirmWithEvidence({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "800.00",
    reference: "BANK-REF-VARIANCE",
    client: unexplainedVariance.client,
  }), (error) => error.code === "VARIANCE_EXPLANATION_REQUIRED");

  const concurrent = makeHarness({ settlements: sampleSettlements(), failClaim: true });
  let journalCalls = 0;
  await assert.rejects(() => confirmWithEvidence({
    settlementIds: ["set-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "910.00",
    reference: "BANK-REF-CONCURRENT",
    client: concurrent.client,
    settlementPoster: async () => { journalCalls += 1; return { id: "journal-1" }; },
  }), (error) => error.code === "SETTLEMENT_CONCURRENCY_CONFLICT");
  assert.equal(journalCalls, 0);
  assert.equal(concurrent.state.cashCreates.length, 0);
});

test("NCM batch rejects duplicate and oversized ID selections", async () => {
  const harness = makeHarness({ settlements: sampleSettlements() });
  await assert.rejects(() => confirmWithEvidence({
    settlementIds: ["set-1", "set-1"],
    financialAccountId: "treasury-1",
    reference: "BANK-REF-DUPLICATE",
    client: harness.client,
  }), (error) => error.code === "INVALID_SETTLEMENT_IDS");
  await assert.rejects(() => confirmWithEvidence({
    settlementIds: Array.from({ length: 101 }, (_, index) => `set-${index}`),
    financialAccountId: "treasury-1",
    client: harness.client,
  }), (error) => error.code === "INVALID_SETTLEMENT_IDS");
});
