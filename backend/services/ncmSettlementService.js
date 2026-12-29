import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import {
  postJournalEntry,
  postNcmCarrierFeeAccrualAccounting,
  postNcmRemittanceAccounting,
  reverseSettlementJournalEntry,
} from "./accountingPostingEngine.js";
import { recordSystemAudit } from "./auditService.js";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { allocatePaymentToDocuments, createAccountingDocument } from "./accountingSubledgerService.js";
import { getKathmanduDateRange } from "./adminDeliveryMonitoringService.js";
import { isNcmCodRemittanceConfirmed } from "./ncmClient.js";
import { requireExternalPaymentReference } from "../utils/externalPaymentReference.js";
import {
  accountingDecimal,
  addDecimals,
  quantizeNprAmount,
  subtractDecimals,
} from "./accountingDecimal.js";

const fail = (message, statusCode = 400, code = "NCM_SETTLEMENT_ERROR") => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const runSerializable = (client, callback) =>
  typeof client.$transaction === "function"
    ? client.$transaction(callback, { isolationLevel: "Serializable" })
    : callback(client);

const normalizeIds = (settlementIds) => {
  if (!Array.isArray(settlementIds) || settlementIds.length < 1 || settlementIds.length > 100) {
    throw fail("Select between 1 and 100 NCM settlements.", 400, "INVALID_SETTLEMENT_IDS");
  }
  const ids = settlementIds.map((id) => typeof id === "string" ? id.trim() : "");
  if (ids.some((id) => !id || id.length > 191) || new Set(ids).size !== ids.length) {
    throw fail("NCM settlement IDs must be valid and unique.", 400, "INVALID_SETTLEMENT_IDS");
  }
  return ids.sort();
};

const EXCHANGE_CANDIDATE_PREFIX = "exchange-cod:";
const STOCK_TRANSFER_CANDIDATE_PREFIX = "stock-transfer-freight:";
const RETURN_REFUND_CANDIDATE_PREFIX = "ncm-return-refund:";
const NCM_PAYMENT_STATUS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const isCurrentNcmPaymentStatus = (syncedAt, now = Date.now()) => {
  const timestamp = syncedAt ? new Date(syncedAt).getTime() : Number.NaN;
  const age = now - timestamp;
  return Number.isFinite(timestamp) && age >= 0 && age <= NCM_PAYMENT_STATUS_MAX_AGE_MS;
};
const splitSettlementIds = (ids) => ({
  settlementIds: ids.filter((id) =>
    !id.startsWith(EXCHANGE_CANDIDATE_PREFIX) &&
    !id.startsWith(STOCK_TRANSFER_CANDIDATE_PREFIX) &&
    !id.startsWith(RETURN_REFUND_CANDIDATE_PREFIX)
  ),
  exchangeIds: ids
    .filter((id) => id.startsWith(EXCHANGE_CANDIDATE_PREFIX))
    .map((id) => id.slice(EXCHANGE_CANDIDATE_PREFIX.length)),
  stockTransferShipmentIds: ids
    .filter((id) => id.startsWith(STOCK_TRANSFER_CANDIDATE_PREFIX))
    .map((id) => id.slice(STOCK_TRANSFER_CANDIDATE_PREFIX.length)),
  returnRefundDocumentIds: ids
    .filter((id) => id.startsWith(RETURN_REFUND_CANDIDATE_PREFIX))
    .map((id) => id.slice(RETURN_REFUND_CANDIDATE_PREFIX.length)),
});

const getNcmSettlementPeriod = (startDate, endDate) =>
  getKathmanduDateRange({ range: "custom", startDate, endDate });

const getReturnNcmOrderIds = async (client, orderIds) => {
  if (!orderIds.length) return new Map();
  const returns = await client.customerReturn.findMany({
    where: {
      orderId: { in: orderIds },
      deliveryRoute: "NCM",
      ncmReturnOrderId: { not: null },
      requestKey: { not: null },
    },
    select: {
      id: true,
      orderId: true,
      ncmReturnOrderId: true,
      ncmDeliveryCharge: true,
      logisticsSettlementAmount: true,
    },
  });
  return new Map(returns.map((record) => [record.orderId, record]));
};

const getSelectedNcmSettlementRecords = async (ids, period, client) => {
  if (!ids.length) return [];
  const settlements = await client.deliveryFinancialSettlement.findMany({
    where: {
      id: { in: ids },
      settlementState: { in: ["PENDING", "COD_RECEIVED", "REQUESTED"] },
      ncmSettlementBatchItems: { none: { batch: { status: { not: "REVERSED" } } } },
    },
  });
  if (settlements.length !== ids.length) {
    throw fail("One or more selected NCM deliveries are no longer available for settlement.", 409, "SETTLEMENTS_CHANGED");
  }
  const deliveries = await client.deliveryOrder.findMany({
    where: {
      id: { in: settlements.map(({ deliveryOrderId }) => deliveryOrderId) },
      state: "DELIVERED",
      ncmOrderId: { not: null },
      ncmReconciliationRequired: false,
      deliveredAt: { gte: period.start, lt: period.endExclusive },
    },
    select: {
      id: true,
      ncmPaymentStatus: true,
      ncmPaymentStatusSyncedAt: true,
    },
  });
  if (deliveries.length !== settlements.length) {
    throw fail("Every selected settlement must belong to an NCM delivery completed in the selected period.", 409, "SETTLEMENT_PERIOD_MISMATCH");
  }
  const deliveriesById = new Map(deliveries.map((delivery) => [delivery.id, delivery]));
  const unconfirmedSettlement = settlements.find((settlement) => {
    const delivery = deliveriesById.get(settlement.deliveryOrderId);
    return !accountingDecimal(String(settlement.codCollected ?? 0)).greaterThan(0) ||
      !isNcmCodRemittanceConfirmed(delivery?.ncmPaymentStatus) ||
      !isCurrentNcmPaymentStatus(delivery?.ncmPaymentStatusSyncedAt);
  });
  if (unconfirmedSettlement) {
    throw fail(
      "Refresh NCM payment status and confirm an actual COD remittance before selecting this delivery.",
      409,
      "NCM_COD_REMITTANCE_UNCONFIRMED",
    );
  }
  return settlements;
};

const getNcmExchangeCodRecords = async (ids, period, client, { strict = false } = {}) => {
  if (!ids.length) return [];
  const exchanges = await client.orderExchangeRequest.findMany({
    where: {
      id: { in: ids },
      deliveryRoute: "NCM",
      priceDifferenceSettlement: "NCM_COD_COLLECTION",
      priceDifferenceCodAmount: { gt: 0 },
      replacementStatus: "DELIVERED",
      ncmPaymentStatus: "COMPLETED",
      replacementDeliveredAt: period
        ? { gte: period.start, lt: period.endExclusive }
        : { not: null },
      ncmReplacementOrderId: { not: null },
      ncmSettlementBatchItems: { none: { batch: { status: { not: "REVERSED" } } } },
    },
    select: {
      id: true,
      orderId: true,
      ncmReturnOrderId: true,
      ncmReplacementOrderId: true,
      ncmPaymentStatus: true,
      ncmPaymentStatusSyncedAt: true,
      replacementDeliveredAt: true,
      priceDifferenceCodAmount: true,
    },
  });
  const staleExchange = exchanges.find(({ ncmPaymentStatusSyncedAt }) =>
    !isCurrentNcmPaymentStatus(ncmPaymentStatusSyncedAt)
  );
  if (strict && staleExchange) {
    throw fail(
      "The NCM exchange payment status is stale; refresh it from NCM before settlement.",
      409,
      "NCM_EXCHANGE_PAYMENT_STATUS_STALE",
    );
  }
  const currentExchanges = exchanges.filter(({ ncmPaymentStatusSyncedAt }) =>
    isCurrentNcmPaymentStatus(ncmPaymentStatusSyncedAt)
  );
  if (strict && currentExchanges.length !== ids.length) {
    throw fail("One or more selected NCM exchange waybills are no longer available for settlement.", 409, "SETTLEMENTS_CHANGED");
  }
  if (!currentExchanges.length) return [];

  const documents = await client.accountingDocument.findMany({
    where: {
      idempotencyKey: { in: currentExchanges.map(({ id }) => `NCM_COD_SALE:EXCHANGE-${id}`) },
      side: "RECEIVABLE",
      sourceType: "NCM_COD_SALE",
      status: "OPEN",
    },
  });
  const documentsBySource = new Map(documents.map((document) => [document.sourceId, document]));
  const records = [];
  for (const exchange of currentExchanges) {
    const codAmount = quantizeNprAmount(accountingDecimal(String(exchange.priceDifferenceCodAmount)));
    const document = documentsBySource.get(`EXCHANGE-${exchange.id}`);
    const isFullOpenReceivable = document &&
      document.idempotencyKey === `NCM_COD_SALE:EXCHANGE-${exchange.id}` &&
      accountingDecimal(String(document.originalAmount)).equals(codAmount) &&
      accountingDecimal(String(document.remainingAmount)).equals(codAmount) &&
      accountingDecimal(String(document.allocatedAmount || 0)).isZero();
    if (!isFullOpenReceivable) {
      if (strict) {
        throw fail("The delivered exchange COD receivable is missing or already allocated; reconcile its accounting before settlement.", 409, "NCM_EXCHANGE_COD_SUBLEDGER_MISMATCH");
      }
      continue;
    }
    records.push({ exchange, document, codAmount });
  }
  if (strict && records.length !== ids.length) {
    throw fail("One or more selected NCM exchange COD receivables are unavailable for settlement.", 409, "NCM_EXCHANGE_COD_SUBLEDGER_MISMATCH");
  }
  return records;
};

const getNcmReturnRefundRecords = async (ids, client, { strict = false } = {}) => {
  if (!ids.length) return [];
  const documents = await client.accountingDocument.findMany({
    where: {
      id: { in: ids },
      side: "RECEIVABLE",
      documentType: "CREDIT_NOTE",
      sourceType: "NCM_RETURN_REFUND",
      status: { in: ["OPEN", "PARTIALLY_PAID"] },
    },
  });
  if (strict && documents.length !== ids.length) {
    throw fail("One or more selected NCM return refunds are no longer available for offset.", 409, "NCM_RETURN_REFUNDS_CHANGED");
  }
  const returnIds = documents.map(({ sourceId }) => sourceId);
  const returns = returnIds.length
    ? await client.customerReturn.findMany({
      where: {
        id: { in: returnIds },
        deliveryRoute: "NCM",
        refundPayer: "NCM",
        refundStatus: "COMPLETED",
        lifecycleStatus: "REFUNDED",
        ncmReturnPickupOrderId: { not: null },
      },
      select: {
        id: true,
        orderId: true,
        customerName: true,
        ncmReturnPickupOrderId: true,
        completedAt: true,
      },
    })
    : [];
  const returnsById = new Map(returns.map((record) => [record.id, record]));
  const records = documents.flatMap((document) => {
    const returnRecord = returnsById.get(document.sourceId);
    const remainingAmount = accountingDecimal(String(document.remainingAmount));
    if (
      !returnRecord ||
      document.idempotencyKey !== `NCM_RETURN_REFUND:${returnRecord.id}` ||
      !remainingAmount.isFinite() ||
      !remainingAmount.greaterThan(0)
    ) return [];
    return [{ document, returnRecord, offsetAmount: quantizeNprAmount(remainingAmount) }];
  });
  if (strict && records.length !== ids.length) {
    throw fail("One or more selected NCM return refunds have not been confirmed by the carrier or have mismatched accounting.", 409, "NCM_RETURN_REFUND_SUBLEDGER_MISMATCH");
  }
  return records;
};

const getNcmBatchCodReceivables = async (batchId, ncmPartyId, client) => {
  const batchItems = await client.ncmSettlementBatchItem.findMany({
    where: { batchId },
    select: { settlementId: true, accountingDocumentId: true },
  });
  const settlementIds = batchItems.map(({ settlementId }) => settlementId).filter(Boolean);
  const settlements = settlementIds.length
    ? await client.deliveryFinancialSettlement.findMany({
      where: { id: { in: settlementIds } },
      select: { deliveryOrderId: true },
    })
    : [];
  const deliveryOrders = settlements.length
    ? await client.deliveryOrder.findMany({
      where: { id: { in: settlements.map(({ deliveryOrderId }) => deliveryOrderId) } },
      select: { orderId: true },
    })
    : [];
  const sourceIds = deliveryOrders.map(({ orderId }) => orderId);
  const documentIds = batchItems.map(({ accountingDocumentId }) => accountingDocumentId).filter(Boolean);
  const [deliveryReceivables, exchangeReceivables] = await Promise.all([
    sourceIds.length
      ? client.accountingDocument.findMany({
        where: {
          partyId: ncmPartyId,
          side: "RECEIVABLE",
          sourceType: "NCM_COD_SALE",
          sourceId: { in: sourceIds },
          status: { in: ["OPEN", "PARTIALLY_PAID"] },
        },
      })
      : [],
    documentIds.length
      ? client.accountingDocument.findMany({
        where: {
          id: { in: documentIds },
          partyId: ncmPartyId,
          side: "RECEIVABLE",
          sourceType: "NCM_COD_SALE",
          status: { in: ["OPEN", "PARTIALLY_PAID"] },
        },
      })
      : [],
  ]);
  return [...new Map(
    [...deliveryReceivables, ...exchangeReceivables].map((document) => [document.id, document]),
  ).values()];
};

export const validateNcmSettlementSelection = async ({
  settlementIds,
  startDate,
  endDate,
} = {}, client = prisma) => {
  const ids = normalizeIds(settlementIds);
  const period = getNcmSettlementPeriod(startDate, endDate);
  const {
    settlementIds: regularIds,
    exchangeIds,
    stockTransferShipmentIds,
    returnRefundDocumentIds,
  } = splitSettlementIds(ids);
  if (stockTransferShipmentIds.length) {
    throw fail(
      "Stock-transfer carrier freight is a logistics payable, not a customer COD remittance. Reconcile it in stock-transfer freight settlement.",
      409,
      "STOCK_TRANSFER_FREIGHT_NOT_COD",
    );
  }
  if (returnRefundDocumentIds.length) {
    throw fail(
      "NCM return refund credits can only be offset against an actual COD remittance, not requested as a carrier transfer.",
      409,
      "NCM_RETURN_OFFSET_NOT_COD_REQUEST",
    );
  }
  const [settlements, exchangeRecords] = await Promise.all([
    getSelectedNcmSettlementRecords(regularIds, period, client),
    getNcmExchangeCodRecords(exchangeIds, period, client, { strict: true }),
  ]);
  return {
    ids,
    settlementIds: regularIds,
    exchangeIds,
    settlements,
    exchangeRequests: exchangeRecords.map(({ exchange }) => exchange),
    period,
  };
};

const optionalText = (value, label, maxLength) => {
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw fail(`${label} must be text.`, 400, "INVALID_SETTLEMENT_INPUT");
  }
  const text = String(value || "").trim();
  if (text.length > maxLength) throw fail(`${label} must be ${maxLength} characters or fewer.`, 400, "INVALID_SETTLEMENT_INPUT");
  return text || null;
};

const getSettlementCod = (settlement) => {
  return accountingDecimal(String(settlement.codCollected ?? 0));
};

const getSettlementFee = (settlement, ncmDeliveryCharge = null) => {
  const actual = accountingDecimal(String(settlement.deliveryFeeActual ?? 0));
  const discount = accountingDecimal(String(settlement.deliveryFeeDiscount ?? 0));
  const expected = accountingDecimal(String(settlement.deliveryFeeExpected ?? 0));
  if (!actual.isZero() || !discount.isZero()) return actual;
  if (ncmDeliveryCharge !== null && ncmDeliveryCharge !== undefined) {
    return accountingDecimal(String(ncmDeliveryCharge));
  }
  return expected.greaterThan(0) ? expected : actual;
};

export const summarizeNcmSettlementTotals = ({
  settlements = [],
  deliveries = [],
  batches = [],
} = {}) => {
  const sumField = (rows, field) => rows.reduce(
    (total, row) => addDecimals(
      total,
      quantizeNprAmount(accountingDecimal(String(row[field] ?? 0))),
    ),
    accountingDecimal("0"),
  );
  const totalDeliveryChargeExpected = quantizeNprAmount(sumField(deliveries, "customerDeliveryCharge"));
  const totalCarrierFees = quantizeNprAmount(sumField(settlements, "deliveryFeeActual"));
  const totalCarrierDiscounts = quantizeNprAmount(sumField(settlements, "deliveryFeeDiscount"));
  const totalDeliveryChargePaid = quantizeNprAmount(sumField(
    settlements.filter((item) => item.settlementState === "SETTLED"),
    "deliveryFeeActual",
  ));
  const codExpected = quantizeNprAmount(sumField(settlements, "codExpected"));
  const codReportedCollected = quantizeNprAmount(sumField(settlements, "codCollected"));
  const codSettledGross = quantizeNprAmount(sumField(batches, "totalCod"));
  const pendingSettlements = settlements.filter((item) =>
    ["PENDING", "COD_RECEIVED", "REQUESTED"].includes(item.settlementState)
  );
  const codOpenExpected = quantizeNprAmount(sumField(pendingSettlements, "codExpected"));
  const carrierFeeOutstanding = subtractDecimals(totalCarrierFees, totalDeliveryChargePaid);
  const legacyCodOutstanding = subtractDecimals(codExpected, codReportedCollected);
  const codSettledGrossText = codSettledGross.toFixed(2);
  return {
    totalDeliveryChargeExpected: totalDeliveryChargeExpected.toFixed(2),
    totalCarrierDiscounts: totalCarrierDiscounts.toFixed(2),
    totalDeliveryChargePaid: totalDeliveryChargePaid.toFixed(2),
    deliveryChargeToPay: quantizeNprAmount(
      carrierFeeOutstanding.greaterThan(0) ? carrierFeeOutstanding : accountingDecimal("0"),
    ).toFixed(2),
    codExpected: codExpected.toFixed(2),
    codSettledGross: codSettledGrossText,
    codOpenExpected: codOpenExpected.toFixed(2),
    codReceived: codReportedCollected.toFixed(2),
    codToReceive: quantizeNprAmount(
      legacyCodOutstanding.greaterThan(0) ? legacyCodOutstanding : accountingDecimal("0"),
    ).toFixed(2),
    pendingSettlements: pendingSettlements.length,
    settledCount: settlements.filter((item) => item.settlementState === "SETTLED").length,
  };
};

export const listNcmSettlementCandidates = async ({
  startDate,
  endDate,
  page = 1,
  limit = 25,
} = {}, client = prisma) => {
  const range = getNcmSettlementPeriod(startDate, endDate);
  const parsedPage = Number(page);
  const parsedLimit = Number(limit);
  if (!Number.isSafeInteger(parsedPage) || parsedPage < 1 || !Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    throw fail("Settlement candidate page and limit are invalid.", 400, "INVALID_SETTLEMENT_FILTER");
  }
  const deliveries = await client.deliveryOrder.findMany({
    where: {
      state: "DELIVERED",
      ncmOrderId: { not: null },
      deliveredAt: { gte: range.start, lt: range.endExclusive },
    },
    select: {
      id: true,
      orderId: true,
      ncmOrderId: true,
      ncmPaymentStatus: true,
      ncmReconciliationRequired: true,
      ncmDeliveryCharge: true,
      ncmPaymentStatusSyncedAt: true,
      deliveredAt: true,
    },
    orderBy: [{ deliveredAt: "desc" }, { id: "desc" }],
  });
  const deliveryIds = deliveries.map(({ id }) => id);
  const [settlements, exchangeRequests, returnRecordsByOrderId, stockShipments, returnRefundDocuments, logisticsPayables] = await Promise.all([
    client.deliveryFinancialSettlement.findMany({
    where: {
      deliveryOrderId: { in: deliveryIds },
      settlementState: { in: ["PENDING", "COD_RECEIVED", "REQUESTED"] },
      ncmSettlementBatchItems: { none: { batch: { status: { not: "REVERSED" } } } },
    },
    }),
    client.orderExchangeRequest.findMany({
      where: {
        deliveryRoute: "NCM",
        priceDifferenceSettlement: "NCM_COD_COLLECTION",
        priceDifferenceCodAmount: { gt: 0 },
        replacementStatus: "DELIVERED",
        replacementDeliveredAt: { gte: range.start, lt: range.endExclusive },
        ncmReplacementOrderId: { not: null },
        ncmSettlementBatchItems: { none: { batch: { status: { not: "REVERSED" } } } },
      },
      select: {
        id: true,
        orderId: true,
        ncmReturnOrderId: true,
        ncmReplacementOrderId: true,
        ncmPaymentStatus: true,
        ncmPaymentStatusSyncedAt: true,
        replacementDeliveredAt: true,
        priceDifferenceCodAmount: true,
        priceDifference: true,
        customerExchangeCharge: true,
      },
    }),
    getReturnNcmOrderIds(client, deliveries.map(({ orderId }) => orderId)),
    typeof client.stockTransferShipment?.findMany === "function"
      ? client.stockTransferShipment.findMany({
          where: {
            ncmOrderId: { not: null },
            deliveredAt: { gte: range.start, lt: range.endExclusive },
            freightSettlementStatus: { not: "SETTLED" },
          },
          select: {
            id: true,
            stockTransferId: true,
            ncmOrderId: true,
            deliveredAt: true,
            freightCharge: true,
            freightPaidAmount: true,
            freightSettlementStatus: true,
            stockTransfer: {
              select: {
                transferKind: true,
                distributor: { select: { id: true, name: true } },
                manufacturer: { select: { id: true, name: true } },
              },
            },
          },
          orderBy: [{ deliveredAt: "desc" }, { id: "desc" }],
        })
      : [],
    typeof client.accountingDocument?.findMany === "function"
      ? client.accountingDocument.findMany({
        where: {
          side: "RECEIVABLE",
          documentType: "CREDIT_NOTE",
          sourceType: "NCM_RETURN_REFUND",
          status: { in: ["OPEN", "PARTIALLY_PAID"] },
        },
        orderBy: [{ issueDate: "asc" }, { id: "asc" }],
      })
      : [],
    typeof client.accountPayable?.findMany === "function"
      ? client.accountPayable.findMany({
        where: {
          referenceType: { in: ["RETURN_LOGISTICS_SETTLEMENT", "EXCHANGE_LOGISTICS_SETTLEMENT"] },
          status: { in: ["UNPAID", "PARTIALLY_PAID"] },
          remainingBalance: { gt: 0 },
        },
        select: {
          id: true,
          referenceType: true,
          referenceId: true,
          totalAmount: true,
          remainingBalance: true,
          status: true,
        },
      })
      : [],
  ]);
  const settlementsByDeliveryId = new Map(settlements.map((settlement) => [settlement.deliveryOrderId, settlement]));
  const candidates = deliveries.flatMap((delivery) => {
    const settlement = settlementsByDeliveryId.get(delivery.id);
    if (!settlement) return [];
    const returnRecord = returnRecordsByOrderId.get(delivery.orderId);
    const cod = quantizeNprAmount(getSettlementCod(settlement));
    const expectedCod = quantizeNprAmount(accountingDecimal(String(settlement.codExpected ?? 0)));
    const fee = quantizeNprAmount(getSettlementFee(settlement, delivery.ncmDeliveryCharge));
    const paymentStatus = String(delivery.ncmPaymentStatus || "").toUpperCase();
    const syncIsCurrent = isCurrentNcmPaymentStatus(delivery.ncmPaymentStatusSyncedAt);
    const deliveryEligible = delivery.ncmReconciliationRequired !== true &&
      isNcmCodRemittanceConfirmed(paymentStatus) &&
      syncIsCurrent &&
      cod.greaterThan(0);
    return [{
      id: settlement.id,
      candidateType: deliveryEligible ? "DELIVERY_COD" : "DELIVERY_COD_PENDING_PAYMENT",
      deliveryOrderId: delivery.id,
      orderId: delivery.orderId,
      returnRequestId: returnRecord?.id || null,
      returnNcmOrderId: returnRecord?.ncmReturnOrderId || null,
      ncmOrderId: delivery.ncmOrderId,
      deliveredAt: delivery.deliveredAt,
      settlementState: settlement.settlementState,
      ncmTicketId: settlement.ncmTicketId,
      codAmount: cod.toFixed(2),
      expectedCodAmount: expectedCod.toFixed(2),
      carrierFee: fee.toFixed(2),
      calculatedNetDeposit: quantizeNprAmount(subtractDecimals(cod, fee)).toFixed(2),
      eligible: deliveryEligible,
      ncmPaymentStatus: delivery.ncmReconciliationRequired === true
        ? "RECONCILIATION_REQUIRED"
        : !syncIsCurrent
          ? "PAYMENT_STATUS_SYNC_STALE"
          : (delivery.ncmPaymentStatus || "NOT_REPORTED"),
      returnCarrierCharge: returnRecord?.ncmDeliveryCharge == null ? null : quantizeNprAmount(accountingDecimal(String(returnRecord.ncmDeliveryCharge))).toFixed(2),
    }];
  });
  for (const shipment of stockShipments) {
    const freight = quantizeNprAmount(accountingDecimal(String(shipment.freightCharge ?? 0)));
    const paid = quantizeNprAmount(accountingDecimal(String(shipment.freightPaidAmount ?? 0)));
    const outstanding = quantizeNprAmount(Prisma.Decimal.max(freight.minus(paid), 0));
    if (outstanding.isZero()) continue;
    const transfer = shipment.stockTransfer;
    candidates.push({
      id: `${STOCK_TRANSFER_CANDIDATE_PREFIX}${shipment.id}`,
      candidateType: "STOCK_TRANSFER_FREIGHT",
      deliveryOrderId: null,
      stockTransferId: shipment.stockTransferId,
      shipmentId: shipment.id,
      orderId: shipment.stockTransferId,
      ncmOrderId: shipment.ncmOrderId,
      deliveredAt: shipment.deliveredAt,
      settlementState: shipment.freightSettlementStatus,
      ncmTicketId: null,
      codAmount: "0.00",
      carrierFee: outstanding.toFixed(2),
      calculatedNetDeposit: "0.00",
      transferKind: transfer?.transferKind || null,
      distributorName: transfer?.distributor?.name || null,
      manufacturerName: transfer?.manufacturer?.name || null,
    });
  }
  const exchangeDocuments = exchangeRequests.length
    ? await client.accountingDocument.findMany({
      where: {
        idempotencyKey: { in: exchangeRequests.map(({ id }) => `NCM_COD_SALE:EXCHANGE-${id}`) },
        side: "RECEIVABLE",
        sourceType: "NCM_COD_SALE",
        status: "OPEN",
      },
    })
    : [];
  const exchangeDocumentsBySource = new Map(exchangeDocuments.map((document) => [document.sourceId, document]));
  for (const exchange of exchangeRequests) {
    const codAmount = quantizeNprAmount(accountingDecimal(String(exchange.priceDifferenceCodAmount)));
    const paymentStatus = String(exchange.ncmPaymentStatus || "").toUpperCase();
    const paymentSyncIsCurrent = isCurrentNcmPaymentStatus(exchange.ncmPaymentStatusSyncedAt);
    const paymentEligible = paymentStatus === "COMPLETED" && paymentSyncIsCurrent;
    const document = exchangeDocumentsBySource.get(`EXCHANGE-${exchange.id}`);
    if (
      !document ||
      document.idempotencyKey !== `NCM_COD_SALE:EXCHANGE-${exchange.id}` ||
      !accountingDecimal(String(document.originalAmount)).equals(codAmount) ||
      !accountingDecimal(String(document.remainingAmount)).equals(codAmount) ||
      !accountingDecimal(String(document.allocatedAmount || 0)).isZero()
    ) continue;
    candidates.push({
      id: `${EXCHANGE_CANDIDATE_PREFIX}${exchange.id}`,
      candidateType: paymentEligible ? "EXCHANGE_COD" : "EXCHANGE_COD_PENDING_PAYMENT",
      deliveryOrderId: null,
      orderId: exchange.orderId,
      exchangeRequestId: exchange.id,
      returnNcmOrderId: exchange.ncmReturnOrderId,
      replacementNcmOrderId: exchange.ncmReplacementOrderId,
      ncmOrderId: exchange.ncmReplacementOrderId,
      deliveredAt: exchange.replacementDeliveredAt,
      settlementState: "COD_RECEIVABLE",
      ncmTicketId: null,
      codAmount: codAmount.toFixed(2),
      carrierFee: "0.00",
      calculatedNetDeposit: codAmount.toFixed(2),
      eligible: paymentEligible,
      ncmPaymentStatus: !paymentStatus
        ? "NOT_REPORTED"
        : !paymentSyncIsCurrent
          ? "PAYMENT_STATUS_SYNC_STALE"
          : exchange.ncmPaymentStatus,
      priceDifference: quantizeNprAmount(accountingDecimal(String(exchange.priceDifference || 0))).toFixed(2),
      exchangeCharge: quantizeNprAmount(accountingDecimal(String(exchange.customerExchangeCharge || 0))).toFixed(2),
    });
  }
  const returnPayableIds = logisticsPayables
    .filter(({ referenceType }) => referenceType === "RETURN_LOGISTICS_SETTLEMENT")
    .map(({ referenceId }) => referenceId)
    .filter(Boolean);
  const exchangePayableIds = logisticsPayables
    .filter(({ referenceType }) => referenceType === "EXCHANGE_LOGISTICS_SETTLEMENT")
    .map(({ referenceId }) => referenceId)
    .filter(Boolean);
  const [returnPayableRequests, exchangePayableRequests] = await Promise.all([
    returnPayableIds.length && typeof client.customerReturn?.findMany === "function"
      ? client.customerReturn.findMany({
        where: { id: { in: returnPayableIds }, deliveryRoute: "NCM" },
        select: {
          id: true,
          orderId: true,
          ncmReturnOrderId: true,
          ncmReturnPickupOrderId: true,
          ncmReturnDropoffOrderId: true,
          ncmChargeSource: true,
          returnPickupCompletedAt: true,
          completedAt: true,
        },
      })
      : [],
    exchangePayableIds.length && typeof client.orderExchangeRequest?.findMany === "function"
      ? client.orderExchangeRequest.findMany({
        where: { id: { in: exchangePayableIds }, deliveryRoute: "NCM" },
        select: {
          id: true,
          orderId: true,
          ncmReturnOrderId: true,
          ncmReplacementOrderId: true,
          ncmChargeSource: true,
          returnPickupCompletedAt: true,
          replacementDeliveredAt: true,
          completedAt: true,
        },
      })
      : [],
  ]);
  const returnPayableRequestsById = new Map(returnPayableRequests.map((record) => [record.id, record]));
  const exchangePayableRequestsById = new Map(exchangePayableRequests.map((record) => [record.id, record]));
  for (const payable of logisticsPayables) {
    const isReturn = payable.referenceType === "RETURN_LOGISTICS_SETTLEMENT";
    const request = isReturn
      ? returnPayableRequestsById.get(payable.referenceId)
      : exchangePayableRequestsById.get(payable.referenceId);
    if (!request || request.ncmChargeSource !== "NCM_ORDER_DETAIL") continue;
    const deliveredAt = isReturn
      ? request.returnPickupCompletedAt || request.completedAt
      : request.replacementDeliveredAt || request.returnPickupCompletedAt || request.completedAt;
    if (!deliveredAt || deliveredAt < range.start || deliveredAt >= range.endExclusive) continue;
    const outstanding = quantizeNprAmount(accountingDecimal(String(payable.remainingBalance)));
    if (!outstanding.greaterThan(0)) continue;
    const returnNcmOrderId = isReturn
      ? request.ncmReturnPickupOrderId || request.ncmReturnDropoffOrderId || request.ncmReturnOrderId
      : request.ncmReturnOrderId;
    candidates.push({
      id: `ncm-logistics-payable:${payable.id}`,
      candidateType: isReturn ? "RETURN_LOGISTICS_PAYABLE" : "EXCHANGE_LOGISTICS_PAYABLE",
      deliveryOrderId: null,
      orderId: request.orderId,
      returnRequestId: isReturn ? request.id : null,
      exchangeRequestId: isReturn ? null : request.id,
      returnNcmOrderId,
      replacementNcmOrderId: isReturn ? null : request.ncmReplacementOrderId,
      ncmOrderId: isReturn
        ? returnNcmOrderId
        : request.ncmReplacementOrderId || request.ncmReturnOrderId,
      deliveredAt,
      settlementState: payable.status,
      codAmount: "0.00",
      carrierFee: outstanding.toFixed(2),
      logisticsCharge: quantizeNprAmount(accountingDecimal(String(payable.totalAmount))).toFixed(2),
      calculatedNetDeposit: "0.00",
      eligible: false,
      ncmPaymentStatus: "SEPARATE_ACCOUNTS_PAYABLE",
    });
  }
  const returnRefundRecords = returnRefundDocuments.length && typeof client.customerReturn?.findMany === "function"
    ? await getNcmReturnRefundRecords(
      returnRefundDocuments.map(({ id }) => id),
      client,
    )
    : [];
  for (const { document, returnRecord, offsetAmount } of returnRefundRecords) {
    const amount = offsetAmount.toFixed(2);
    candidates.push({
      id: `${RETURN_REFUND_CANDIDATE_PREFIX}${document.id}`,
      candidateType: "NCM_RETURN_REFUND_OFFSET",
      deliveryOrderId: null,
      orderId: returnRecord.orderId,
      returnRequestId: returnRecord.id,
      ncmOrderId: returnRecord.ncmReturnPickupOrderId,
      deliveredAt: returnRecord.completedAt || document.issueDate,
      settlementState: "REFUND_CREDIT_OPEN",
      ncmTicketId: null,
      codAmount: "0.00",
      carrierFee: "0.00",
      returnRefundOffset: amount,
      calculatedNetDeposit: `-${amount}`,
      eligible: true,
      ncmPaymentStatus: "REFUND_CONFIRMED",
      customerName: returnRecord.customerName,
    });
  }
  candidates.sort((left, right) =>
    new Date(right.deliveredAt).getTime() - new Date(left.deliveredAt).getTime() ||
    String(left.id).localeCompare(String(right.id))
  );
  const offset = (parsedPage - 1) * parsedLimit;
  const pageRows = candidates.slice(offset, offset + parsedLimit);
  return {
    success: true,
    candidates: pageRows,
    pagination: {
      page: parsedPage,
      limit: parsedLimit,
      total: candidates.length,
      pages: Math.ceil(candidates.length / parsedLimit),
    },
  };
};

export const listNcmSettlementBatches = async (client = prisma) => {
  const batches = await client.ncmSettlementBatch.findMany({
    orderBy: { settledAt: "desc" },
    take: 50,
    include: {
      _count: { select: { items: true } },
      varianceResolutions: { orderBy: { createdAt: "desc" }, take: 20 },
    },
  });
  const batchIds = batches.map(({ id }) => id);
  const resolvedByBatch = batchIds.length
    ? await client.ncmSettlementVarianceResolution.groupBy({
      by: ["batchId"],
      where: { batchId: { in: batchIds }, reversedAt: null },
      _sum: { amount: true },
    })
    : [];
  const resolvedAmounts = new Map(
    resolvedByBatch.map(({ batchId, _sum }) => [
      batchId,
      new Prisma.Decimal(String(_sum.amount || 0)),
    ]),
  );
  return {
    success: true,
    batches: batches.map((batch) => {
      const resolved = resolvedAmounts.get(batch.id) || new Prisma.Decimal(0);
      return {
        ...batch,
        varianceResolutions: batch.varianceResolutions.reverse(),
        resolvedVarianceAmount: resolved.toFixed(2),
        remainingVarianceAmount: batch.status === "REVERSED" ? "0.00" : Prisma.Decimal.max(
          new Prisma.Decimal(String(batch.varianceAmount)).abs().minus(resolved),
          0,
        ).toFixed(2),
      };
    }),
  };
};

export const resolveNcmSettlementVariance = async ({
  batchId,
  action,
  amount,
  financialAccountId = null,
  reference = null,
  notes,
  idempotencyKey,
  createdBy = "ADMIN",
  client = prisma,
  journalPoster = postJournalEntry,
  documentAllocator = allocatePaymentToDocuments,
  now = new Date(),
} = {}) => {
  const normalizedAction = String(action || "").trim().toUpperCase();
  if (!["COLLECT_SHORTFALL", "WRITE_OFF_SHORTFALL", "REFUND_OVERPAYMENT", "APPLY_OVERPAYMENT"].includes(normalizedAction)) {
    throw fail("Choose a supported NCM variance resolution action.", 400, "INVALID_VARIANCE_ACTION");
  }
  if (typeof batchId !== "string" || !batchId.trim()) {
    throw fail("NCM settlement batch is required.", 400, "INVALID_BATCH_ID");
  }
  if (typeof idempotencyKey !== "string" || !/^[\w:-]{8,150}$/.test(idempotencyKey)) {
    throw fail("A valid idempotency key is required.", 400, "INVALID_IDEMPOTENCY_KEY");
  }
  const amountText = String(amount ?? "").trim();
  if (!/^\d{1,18}(?:\.\d{1,2})?$/.test(amountText)) {
    throw fail("Resolution amount must be positive with at most two decimal places.", 400, "INVALID_RESOLUTION_AMOUNT");
  }
  const resolutionAmount = new Prisma.Decimal(amountText);
  if (!resolutionAmount.isFinite() || !resolutionAmount.greaterThan(0)) {
    throw fail("Resolution amount must be greater than zero.", 400, "INVALID_RESOLUTION_AMOUNT");
  }
  const normalizedReference = optionalText(reference, "Resolution reference", 191);
  const resolutionNotes = optionalText(notes, "Resolution notes", 2000);
  if (!normalizedReference || !resolutionNotes) {
    throw fail("A supporting reference and resolution explanation are required.", 400, "RESOLUTION_EVIDENCE_REQUIRED");
  }
  if (["COLLECT_SHORTFALL", "REFUND_OVERPAYMENT"].includes(normalizedAction) &&
      (typeof financialAccountId !== "string" || !financialAccountId.trim())) {
    throw fail("Select an active NPR treasury account.", 400, "TREASURY_ACCOUNT_REQUIRED");
  }

  try {
    return await runSerializable(client, async (tx) => {
      const replay = await tx.ncmSettlementVarianceResolution.findUnique({
        where: { idempotencyKey },
      });
      if (replay) {
        if (replay.batchId !== batchId || replay.action !== normalizedAction ||
            !new Prisma.Decimal(String(replay.amount)).equals(resolutionAmount) ||
            replay.reference !== normalizedReference ||
            replay.financialAccountId !== (financialAccountId || null) ||
            replay.notes !== resolutionNotes) {
          throw fail("This resolution key was already used with different details.", 409, "RESOLUTION_IDEMPOTENCY_CONFLICT");
        }
        return { success: true, resolution: replay, alreadyProcessed: true };
      }

      const batch = await tx.ncmSettlementBatch.findUnique({ where: { id: batchId } });
      if (!batch || new Prisma.Decimal(String(batch.varianceAmount)).isZero()) {
        throw fail("This NCM batch has no open variance to resolve.", 409, "NO_OPEN_VARIANCE");
      }
      if (!["VARIANCE_OPEN", "VARIANCE_PARTIALLY_RESOLVED"].includes(batch.status)) {
        throw fail("This NCM batch is not open for variance resolution.", 409, "NCM_BATCH_NOT_OPEN");
      }
      const variance = new Prisma.Decimal(String(batch.varianceAmount));
      const isShortfall = variance.isNegative();
      const actionMatchesVariance = isShortfall
        ? ["COLLECT_SHORTFALL", "WRITE_OFF_SHORTFALL"].includes(normalizedAction)
        : ["REFUND_OVERPAYMENT", "APPLY_OVERPAYMENT"].includes(normalizedAction);
      if (!actionMatchesVariance) {
        throw fail("The selected action does not match the direction of this NCM variance.", 409, "VARIANCE_ACTION_MISMATCH");
      }

      const prior = await tx.ncmSettlementVarianceResolution.aggregate({
        where: { batchId, reversedAt: null },
        _sum: { amount: true },
      });
      const amountAlreadyResolved = new Prisma.Decimal(String(prior._sum.amount || 0));
      const varianceRemaining = variance.abs().minus(amountAlreadyResolved);
      if (!varianceRemaining.greaterThan(0) || resolutionAmount.greaterThan(varianceRemaining)) {
        throw fail(`Resolution amount exceeds the remaining NCM variance of NPR ${Prisma.Decimal.max(varianceRemaining, 0).toFixed(2)}.`, 409, "RESOLUTION_EXCEEDS_VARIANCE");
      }

      const ncmParty = await tx.accountingParty.findUnique({
        where: { partyType_sourceEntityId: { partyType: "CARRIER", sourceEntityId: "NCM" } },
      });
      if (!ncmParty) throw fail("NCM accounting party is missing; reconcile accounting setup first.", 409, "NCM_PARTY_MISSING");

      let sourceDocument = null;
      let targetDocumentId = null;
      if (isShortfall) {
        const receivables = await getNcmBatchCodReceivables(batchId, ncmParty.id, tx);
        const openBalance = receivables.reduce(
          (sum, document) => sum.plus(new Prisma.Decimal(String(document.remainingAmount))),
          new Prisma.Decimal(0),
        );
        if (resolutionAmount.greaterThan(openBalance)) {
          throw fail(`Resolution exceeds the remaining NCM COD receivable of NPR ${openBalance.toFixed(2)}.`, 409, "COLLECTION_EXCEEDS_RECEIVABLE");
        }
      } else {
        const batchHash = batch.idempotencyKey.replace(/^NCM_COD_BATCH:/, "");
        sourceDocument = await tx.accountingDocument.findUnique({
          where: { idempotencyKey: `NCM_REMITTANCE_VARIANCE:${batchHash}` },
        });
        if (!sourceDocument || sourceDocument.side !== "PAYABLE" ||
            !["OPEN", "PARTIALLY_PAID"].includes(sourceDocument.status) ||
            resolutionAmount.greaterThan(new Prisma.Decimal(String(sourceDocument.remainingAmount)))) {
          throw fail("Overpayment suspense balance is missing or smaller than the requested resolution.", 409, "SUSPENSE_BALANCE_INSUFFICIENT");
        }
      }

      const isWriteOff = normalizedAction === "WRITE_OFF_SHORTFALL";
      const needsCashAccount = !["APPLY_OVERPAYMENT", "WRITE_OFF_SHORTFALL"].includes(normalizedAction);
      const account = needsCashAccount
        ? await tx.financialAccount.findUnique({
          where: { id: financialAccountId },
          include: { accountingAccount: { select: { id: true, accountCode: true, accountType: true, normalBalance: true } } },
        })
        : null;
      if (needsCashAccount && (
        !account ||
        account.status !== "ACTIVE" ||
        account.currency !== "NPR" ||
        !["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase()) ||
        !account.accountingAccount ||
        account.accountingAccount.accountType !== "ASSET" ||
        account.accountingAccount.normalBalance !== "DEBIT"
      )) {
        throw fail("Select an active NPR cash, bank, or wallet account mapped to a debit-balance asset.", 409, "INVALID_TREASURY_ACCOUNT");
      }
      if (normalizedAction === "REFUND_OVERPAYMENT" &&
          new Prisma.Decimal(String(account.currentBalance))
            .minus(new Prisma.Decimal(String(account.reservedBalance || 0)))
            .lessThan(resolutionAmount)) {
        throw fail("The selected treasury account does not have enough unreserved balance for this NCM refund.", 409, "INSUFFICIENT_TREASURY_BALANCE");
      }

      const amountFixed = resolutionAmount.toFixed(2);
      const isCollection = normalizedAction === "COLLECT_SHORTFALL";
      const isRefund = normalizedAction === "REFUND_OVERPAYMENT";
      const sourceId = `NCM_VARIANCE:${batch.id}`;
      const lines = isCollection
        ? [
          { accountCode: account.accountingAccount.accountCode, debit: resolutionAmount, credit: 0 },
          { accountCode: "1170", debit: 0, credit: resolutionAmount, accountingPartyId: ncmParty.id },
        ]
        : isRefund
          ? [
            { accountCode: "2185", debit: resolutionAmount, credit: 0, accountingPartyId: ncmParty.id },
            { accountCode: account.accountingAccount.accountCode, debit: 0, credit: resolutionAmount },
          ]
          : isWriteOff
            ? [
              { accountCode: "6700", debit: resolutionAmount, credit: 0 },
              { accountCode: "1170", debit: 0, credit: resolutionAmount, accountingPartyId: ncmParty.id },
            ]
          : [
            { accountCode: "2185", debit: resolutionAmount, credit: 0, accountingPartyId: ncmParty.id },
            { accountCode: "1170", debit: 0, credit: resolutionAmount, accountingPartyId: ncmParty.id },
          ];
      const journal = await journalPoster({
        transactionDate: now,
        sourceType: "NCM_VARIANCE_RESOLUTION",
        sourceId,
        idempotencyKey,
        referenceNumber: normalizedReference,
        description: `${normalizedAction.replace(/_/g, " ")} for NCM settlement batch ${batch.id}: ${resolutionNotes}`,
        lines,
        createdBy,
        client: tx,
      });
      if (!journal?.id) throw fail("NCM variance resolution journal could not be posted.", 500, "NCM_ACCOUNTING_FAILED");

      if (isShortfall) {
        const receivables = await getNcmBatchCodReceivables(batchId, ncmParty.id, tx);
        const allocation = await documentAllocator({
          partyId: ncmParty.id,
          side: "RECEIVABLE",
          amount: resolutionAmount,
          allocationType: isWriteOff ? "OFFSET" : null,
          journalEntryId: journal.id,
          targetDocumentIds: receivables.map(({ id }) => id),
          sourceTypes: ["NCM_COD_SALE"],
          idempotencyKey: `${idempotencyKey}:COLLECT`,
          notes: `${isWriteOff ? "Write off" : "Collect"} NCM shortfall for batch ${batch.id}. ${resolutionNotes}`,
        }, { client: tx });
        if (!new Prisma.Decimal(String(allocation.unallocatedAmount)).isZero()) {
          throw fail("NCM shortfall could not be fully allocated to its COD receivables.", 409, "COLLECTION_ALLOCATION_INCOMPLETE");
        }
      } else {
        const suspenseAllocation = await documentAllocator({
          partyId: ncmParty.id,
          side: "PAYABLE",
          amount: resolutionAmount,
          journalEntryId: journal.id,
          allocationType: isRefund ? "CASH" : "OFFSET",
          targetDocumentIds: [sourceDocument.id],
          sourceTypes: ["NCM_REMITTANCE_VARIANCE"],
          idempotencyKey: `${idempotencyKey}:SUSPENSE`,
          notes: `${normalizedAction} of NCM overpayment for batch ${batch.id}. ${resolutionNotes}`,
        }, { client: tx });
        if (!new Prisma.Decimal(String(suspenseAllocation.unallocatedAmount)).isZero()) {
          throw fail("NCM overpayment could not be fully applied to its suspense document.", 409, "SUSPENSE_ALLOCATION_INCOMPLETE");
        }
        if (!isRefund) {
          const allocation = await documentAllocator({
            partyId: ncmParty.id,
            side: "RECEIVABLE",
            amount: resolutionAmount,
            journalEntryId: journal.id,
            allocationType: "OFFSET",
            sourceTypes: ["NCM_COD_SALE"],
            idempotencyKey: `${idempotencyKey}:COD`,
            notes: `Apply NCM overpayment from batch ${batch.id} to open COD receivables. ${resolutionNotes}`,
          }, { client: tx });
          if (!new Prisma.Decimal(String(allocation.unallocatedAmount)).isZero()) {
            throw fail("NCM overpayment cannot be applied because eligible COD receivables are insufficient.", 409, "COD_OFFSET_ALLOCATION_INCOMPLETE");
          }
          targetDocumentId = allocation.allocations?.[0]?.documentId || null;
        }
      }

      let cashTransaction = null;
      if (needsCashAccount) {
        const balanceDelta = isCollection ? resolutionAmount : resolutionAmount.negated();
        const balanceUpdate = await tx.financialAccount.updateMany({
          where: { id: account.id, status: "ACTIVE", currency: "NPR" },
          data: { currentBalance: { increment: balanceDelta.toFixed(2) } },
        });
        if (balanceUpdate.count !== 1) throw fail("Treasury account changed during resolution.", 409, "TREASURY_ACCOUNT_CONFLICT");
        cashTransaction = await tx.cashTransaction.create({
          data: {
            idempotencyKey,
            amount: resolutionAmount.toFixed(2),
            type: isCollection ? "INFLOW" : "OUTFLOW",
            ...(isCollection ? { toAccountId: account.id } : { fromAccountId: account.id }),
            category: isCollection ? "COD_REMITTANCE" : "REFUND",
            partyName: "Nepal Can Move (NCM)",
            invoiceNumber: normalizedReference,
            referenceId: sourceId,
            description: `${normalizedAction.replace(/_/g, " ")} for NCM settlement batch ${batch.id}. ${resolutionNotes}`,
            date: now,
          },
        });
      }

      const resolution = await tx.ncmSettlementVarianceResolution.create({
        data: {
          batchId,
          action: normalizedAction,
          amount: resolutionAmount,
          sourceDocumentId: sourceDocument?.id || null,
          targetDocumentId,
          financialAccountId: account?.id || null,
          journalEntryId: journal.id,
          cashTransactionId: cashTransaction?.id || null,
          idempotencyKey,
          reference: normalizedReference,
          notes: resolutionNotes,
          createdBy,
        },
      });
      const totalResolved = amountAlreadyResolved.plus(resolutionAmount);
      const newStatus = totalResolved.greaterThanOrEqualTo(variance.abs())
        ? "VARIANCE_RESOLVED"
        : "VARIANCE_PARTIALLY_RESOLVED";
      const batchUpdate = await tx.ncmSettlementBatch.updateMany({
        where: { id: batchId, status: { in: ["VARIANCE_OPEN", "VARIANCE_PARTIALLY_RESOLVED"] } },
        data: { status: newStatus },
      });
      if (batchUpdate.count !== 1) {
        throw fail("NCM batch status changed while recording the resolution.", 409, "RESOLUTION_CONCURRENCY_CONFLICT");
      }
      return {
        success: true,
        resolution,
        remainingVarianceAmount: Prisma.Decimal.max(variance.abs().minus(totalResolved), 0).toFixed(2),
      };
    });
  } catch (error) {
    if (error?.code === "P2034") {
      throw fail("NCM variance changed concurrently. Refresh the batch and retry.", 409, "RESOLUTION_CONCURRENCY_CONFLICT");
    }
    if (error?.code === "P2002") {
      const replay = await client.ncmSettlementVarianceResolution.findUnique({ where: { idempotencyKey } });
      if (replay &&
          replay.batchId === batchId &&
          replay.action === normalizedAction &&
          new Prisma.Decimal(String(replay.amount)).equals(resolutionAmount) &&
          replay.reference === normalizedReference &&
          replay.financialAccountId === (financialAccountId || null) &&
          replay.notes === resolutionNotes) {
        return { success: true, resolution: replay, alreadyProcessed: true };
      }
    }
    throw error;
  }
};

export const correctNcmSettlementBatch = async ({
  batchId,
  correctionMode,
  correctionReason,
  evidenceReference,
  cashTransactionId = null,
  actorAccountId,
  actorEmail,
  actorContext = {},
  client = prisma,
  reverseJournal = reverseSettlementJournalEntry,
  writeAudit = recordSystemAudit,
  now = new Date(),
} = {}) => {
  if (typeof batchId !== "string" || !batchId.trim()) {
    throw fail("NCM settlement batch is required.", 400, "INVALID_BATCH_ID");
  }
  if (!["VOID_NOT_EXECUTED", "RETURNED_FUNDS"].includes(correctionMode)) {
    throw fail("Choose whether the NCM transfer was not executed or the funds were returned.", 400, "SETTLEMENT_CORRECTION_MODE_REQUIRED");
  }
  const reason = typeof correctionReason === "string" ? correctionReason.trim() : "";
  if (reason.length < 3) {
    throw fail("A correction reason of at least three characters is required.", 400, "SETTLEMENT_CORRECTION_REASON_REQUIRED");
  }
  const proofReference = requireExternalPaymentReference(evidenceReference);
  if (!actorAccountId) {
    throw fail("An authenticated Admin account is required to correct an NCM settlement.", 401, "SETTLEMENT_CORRECTION_ACTOR_REQUIRED");
  }

  const execute = async (tx) => {
    let batch = await tx.ncmSettlementBatch.findUnique({
      where: { id: batchId },
      include: {
        items: { include: { settlement: true, exchangeRequest: true, accountingDocument: true } },
        varianceResolutions: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!batch) {
      const settlement = await tx.deliveryFinancialSettlement.findFirst({
        where: { OR: [{ id: batchId }, { deliveryOrderId: batchId }] },
        select: { id: true },
      });
      if (settlement) {
        const batchItem = await tx.ncmSettlementBatchItem.findFirst({
          where: {
            settlementId: settlement.id,
            batch: { status: { not: "REVERSED" } },
          },
          orderBy: { createdAt: "desc" },
          select: { batchId: true },
        });
        if (batchItem) {
          batch = await tx.ncmSettlementBatch.findUnique({
            where: { id: batchItem.batchId },
            include: {
              items: { include: { settlement: true, exchangeRequest: true, accountingDocument: true } },
              varianceResolutions: { orderBy: { createdAt: "asc" } },
            },
          });
        }
      }
    }
    if (!batch) throw fail("NCM settlement batch was not found.", 404, "NCM_BATCH_NOT_FOUND");
    if (!["SETTLED", "VARIANCE_OPEN", "VARIANCE_PARTIALLY_RESOLVED", "VARIANCE_RESOLVED"].includes(batch.status)) {
      throw fail("Only an unreversed NCM settlement batch can be corrected.", 409, "NCM_BATCH_NOT_CORRECTABLE");
    }

    const settlementItems = batch.items.filter(({ settlementId }) => settlementId);
    const exchangeItems = batch.items.filter(({ exchangeRequestId }) => exchangeRequestId);
    const returnRefundItems = batch.items.filter(({ returnRefundOffsetAmount }) =>
      returnRefundOffsetAmount != null && new Prisma.Decimal(String(returnRefundOffsetAmount)).greaterThan(0)
    );
    const settlementIds = settlementItems.map(({ settlementId }) => settlementId);
    const validReturnRefundItems = returnRefundItems.every(({ accountingDocument, returnRefundOffsetAmount }) =>
      accountingDocument &&
      accountingDocument.documentType === "CREDIT_NOTE" &&
      accountingDocument.side === "RECEIVABLE" &&
      accountingDocument.sourceType === "NCM_RETURN_REFUND" &&
      accountingDocument.idempotencyKey === `NCM_RETURN_REFUND:${accountingDocument.sourceId}` &&
      new Prisma.Decimal(String(returnRefundOffsetAmount)).lessThanOrEqualTo(accountingDocument.originalAmount)
    );
    const confirmedReturns = returnRefundItems.length
      ? await tx.customerReturn.findMany({
        where: {
          id: { in: returnRefundItems.map(({ accountingDocument }) => accountingDocument?.sourceId).filter(Boolean) },
          refundPayer: "NCM",
          refundStatus: "COMPLETED",
          lifecycleStatus: "REFUNDED",
        },
        select: { id: true },
      })
      : [];
    const existing = await tx.settlementReversion.findFirst({
      where: {
        reversionType: "NCM_COD",
        originalRecordId: { in: [batch.id, ...settlementIds] },
      },
    });
    if (existing) throw fail("This NCM settlement batch has already been corrected.", 409, "SETTLEMENT_ALREADY_CORRECTED");
    if (
      !batch.items.length ||
      settlementItems.some((item) =>
      !item.priorSettlementState ||
      !["PENDING", "COD_RECEIVED", "REQUESTED"].includes(item.priorSettlementState) ||
      item.settlement?.settlementState !== "SETTLED" ||
      item.settlement?.journalEntryId !== batch.journalEntryId
      ) ||
      exchangeItems.some((item) => {
       const request = item.exchangeRequest;
       const document = item.accountingDocument;
       return !request ||
         request.deliveryRoute !== "NCM" ||
         request.replacementStatus !== "DELIVERED" ||
         !document ||
         document.side !== "RECEIVABLE" ||
         document.sourceType !== "NCM_COD_SALE" ||
         document.sourceId !== `EXCHANGE-${request.id}` ||
         !new Prisma.Decimal(String(document.originalAmount)).equals(item.codAmount) ||
         !new Prisma.Decimal(String(item.codAmount || 0)).greaterThan(0);
      }) ||
      !validReturnRefundItems ||
      confirmedReturns.length !== returnRefundItems.length
    ) {
      throw fail("The original NCM delivery states are missing or changed; reconcile the batch before correcting it.", 409, "NCM_BATCH_SOURCE_STATE_MISMATCH");
    }

    const batchKey = batch.idempotencyKey;
    const batchHash = typeof batchKey === "string" && batchKey.startsWith("NCM_COD_BATCH:")
      ? batchKey.slice("NCM_COD_BATCH:".length)
      : "";
    if (!batchHash || !batch.cashTransactionId || !batch.journalEntryId) {
      throw fail("The NCM batch is missing its original cash or journal reference.", 409, "NCM_BATCH_ACCOUNTING_REFERENCE_MISSING");
    }

    const originalCash = await tx.cashTransaction.findUnique({ where: { id: batch.cashTransactionId } });
    const depositAmount = new Prisma.Decimal(String(batch.actualNetDeposit));
    if (
      !originalCash ||
      (cashTransactionId && originalCash.id !== cashTransactionId) ||
      originalCash.type !== "INFLOW" ||
      originalCash.category !== "COD_REMITTANCE" ||
      originalCash.toAccountId !== batch.financialAccountId ||
      originalCash.idempotencyKey !== batchKey ||
      originalCash.referenceId !== batchKey ||
      !new Prisma.Decimal(String(originalCash.amount)).equals(depositAmount) ||
      !depositAmount.isFinite() ||
      !depositAmount.greaterThan(0)
    ) {
      throw fail("The NCM batch cash transaction does not match the recorded remittance.", 409, "NCM_BATCH_CASH_MISMATCH");
    }
    if (correctionMode === "VOID_NOT_EXECUTED" && (batch.reference || originalCash.invoiceNumber)) {
      throw fail("This batch has a recorded bank reference; use returned-funds correction instead of voiding it as unexecuted.", 409, "NCM_CONFIRMED_REMITTANCE_CANNOT_BE_VOIDED");
    }

    const sourceJournals = [];
    const baseJournal = await tx.journalEntry.findUnique({ where: { id: batch.journalEntryId } });
    const expectedBaseSourceId = `NCM-REMIT-${batchHash}`;
    if (
      !baseJournal ||
      baseJournal.sourceType !== "PAYMENT" ||
      baseJournal.sourceId !== expectedBaseSourceId ||
      baseJournal.status !== "POSTED"
    ) {
      throw fail("The posted NCM remittance journal is missing or does not match this batch.", 409, "NCM_BATCH_JOURNAL_MISMATCH");
    }
    sourceJournals.push({
      id: baseJournal.id,
      sourceType: "PAYMENT",
      sourceId: expectedBaseSourceId,
    });

    const feeAmount = new Prisma.Decimal(String(batch.totalCarrierFee || 0));
    const feeJournals = await tx.journalEntry.findMany({
      where: {
        sourceType: "NCM_CARRIER_FEE_ACCRUAL",
        sourceId: batchHash,
        status: "POSTED",
      },
      select: { id: true, sourceType: true, sourceId: true, status: true },
    });
    if ((feeAmount.greaterThan(0) && feeJournals.length !== 1) || feeJournals.length > 1) {
      throw fail("The NCM carrier-fee journal is missing or ambiguous; reconcile the batch before correcting it.", 409, "NCM_FEE_JOURNAL_MISMATCH");
    }
    sourceJournals.push(...feeJournals.map((journal) => ({
      id: journal.id,
      sourceType: "NCM_CARRIER_FEE_ACCRUAL",
      sourceId: batchHash,
    })));

    const documentsToCancel = [];
    if (feeAmount.greaterThan(0)) {
      const feeDocument = await tx.accountingDocument.findUnique({
        where: { idempotencyKey: `NCM_CARRIER_FEE:${batchHash}` },
      });
      if (
        !feeDocument ||
        feeDocument.side !== "PAYABLE" ||
        feeDocument.sourceType !== "NCM_CARRIER_FEE" ||
        feeDocument.sourceId !== batchHash ||
        !new Prisma.Decimal(String(feeDocument.originalAmount)).equals(feeAmount)
      ) {
        throw fail("The NCM carrier-fee payable is missing or does not match this batch.", 409, "NCM_FEE_DOCUMENT_MISMATCH");
      }
      documentsToCancel.push(feeDocument);
    }

    const varianceAmount = new Prisma.Decimal(String(batch.varianceAmount || 0));
    if (varianceAmount.greaterThan(0)) {
      const varianceDocument = await tx.accountingDocument.findUnique({
        where: { idempotencyKey: `NCM_REMITTANCE_VARIANCE:${batchHash}` },
      });
      if (
        !varianceDocument ||
        varianceDocument.side !== "PAYABLE" ||
        varianceDocument.sourceType !== "NCM_REMITTANCE_VARIANCE" ||
        varianceDocument.sourceId !== batchHash ||
        !new Prisma.Decimal(String(varianceDocument.originalAmount)).equals(varianceAmount)
      ) {
        throw fail("The NCM overpayment suspense payable is missing or does not match this batch.", 409, "NCM_VARIANCE_DOCUMENT_MISMATCH");
      }
      documentsToCancel.push(varianceDocument);
    }

    const resolutions = batch.varianceResolutions || [];
    for (const resolution of resolutions) {
      if (resolution.reversedAt) {
        throw fail("An NCM variance resolution was already corrected; reconcile the full batch history before proceeding.", 409, "NCM_RESOLUTION_ALREADY_CORRECTED");
      }
      const journal = await tx.journalEntry.findUnique({ where: { id: resolution.journalEntryId } });
      if (
        !journal ||
        journal.sourceType !== "NCM_VARIANCE_RESOLUTION" ||
        journal.sourceId !== `NCM_VARIANCE:${batch.id}` ||
        journal.status !== "POSTED"
      ) {
        throw fail("An NCM variance resolution journal is missing or does not match the batch.", 409, "NCM_RESOLUTION_JOURNAL_MISMATCH");
      }
      sourceJournals.push({
        id: journal.id,
        sourceType: "NCM_VARIANCE_RESOLUTION",
        sourceId: `NCM_VARIANCE:${batch.id}`,
      });
    }

    const sourceJournalIds = [...new Set(sourceJournals.map(({ id }) => id))];
    if (sourceJournalIds.length !== sourceJournals.length) {
      throw fail("The NCM batch links duplicate source journals; reconcile it before correcting.", 409, "NCM_DUPLICATE_SOURCE_JOURNAL");
    }

    const cashEntries = [{ original: originalCash, correctionType: "OUTFLOW", accountId: originalCash.toAccountId }];
    for (const resolution of resolutions) {
      const isCollection = resolution.action === "COLLECT_SHORTFALL";
      const isRefund = resolution.action === "REFUND_OVERPAYMENT";
      if (!isCollection && !isRefund) {
        if (resolution.action !== "APPLY_OVERPAYMENT" || resolution.cashTransactionId) {
          throw fail("An NCM variance resolution has an unsupported cash effect.", 409, "NCM_RESOLUTION_CASH_MISMATCH");
        }
        continue;
      }
      if (!resolution.cashTransactionId || !resolution.financialAccountId) {
        throw fail("An NCM cash variance resolution is missing its treasury reference.", 409, "NCM_RESOLUTION_CASH_MISMATCH");
      }
      const cash = await tx.cashTransaction.findUnique({ where: { id: resolution.cashTransactionId } });
      const expectedType = isCollection ? "INFLOW" : "OUTFLOW";
      const linkedAccountId = isCollection ? cash?.toAccountId : cash?.fromAccountId;
      const resolutionAmount = new Prisma.Decimal(String(resolution.amount));
      if (
        !cash ||
        cash.type !== expectedType ||
        cash.idempotencyKey !== resolution.idempotencyKey ||
        cash.referenceId !== `NCM_VARIANCE:${batch.id}` ||
        linkedAccountId !== resolution.financialAccountId ||
        !new Prisma.Decimal(String(cash.amount)).equals(resolutionAmount) ||
        !resolutionAmount.isFinite() ||
        !resolutionAmount.greaterThan(0)
      ) {
        throw fail("An NCM variance cash transaction does not match its resolution record.", 409, "NCM_RESOLUTION_CASH_MISMATCH");
      }
      cashEntries.push({
        original: cash,
        correctionType: isCollection ? "OUTFLOW" : "INFLOW",
        accountId: resolution.financialAccountId,
      });
    }

    const journalReversals = [];
    const reversalJournalBySourceId = new Map();
    for (const source of sourceJournals) {
      const reversal = await reverseJournal({
        journalEntryId: source.id,
        expectedSourceType: source.sourceType,
        expectedSourceId: source.sourceId,
        reversalReason: reason,
        reversedBy: actorAccountId,
        actorContext,
        client: tx,
      });
      journalReversals.push({ sourceJournalEntryId: source.id, reversalJournalEntryId: reversal.id });
      reversalJournalBySourceId.set(source.id, reversal.id);
    }

    const allocationRows = await tx.accountingAllocation.findMany({
      where: { journalEntryId: { in: sourceJournalIds } },
      select: {
        id: true,
        documentId: true,
        journalEntryId: true,
        settlementBatchId: true,
        allocationType: true,
        amount: true,
      },
    });
    const documentsToCancelById = new Map(documentsToCancel.map((document) => [document.id, document]));
    const cancellationAllocations = documentsToCancel.length
      ? await tx.accountingAllocation.findMany({
        where: { documentId: { in: documentsToCancel.map(({ id }) => id) } },
        select: { id: true, documentId: true },
      })
      : [];
    const sourceAllocationIds = new Set(allocationRows.map(({ id }) => id));
    if (cancellationAllocations.some(({ id }) => !sourceAllocationIds.has(id))) {
      throw fail("An NCM fee or suspense document has allocations outside this batch; reconcile it before correction.", 409, "NCM_DOCUMENT_HAS_EXTERNAL_ALLOCATIONS");
    }
    const allocationsByDocument = new Map();
    for (const allocation of allocationRows) {
      const amount = new Prisma.Decimal(String(allocation.amount));
      if (!amount.isFinite() || !amount.greaterThan(0)) {
        throw fail("An NCM source allocation has an invalid amount; reconcile the subledger before correcting.", 409, "NCM_ALLOCATION_MISMATCH");
      }
      const current = allocationsByDocument.get(allocation.documentId) || new Prisma.Decimal(0);
      allocationsByDocument.set(allocation.documentId, current.plus(amount));
    }
    const documentIds = [...new Set([
      ...allocationsByDocument.keys(),
      ...documentsToCancelById.keys(),
    ])];
    const documents = documentIds.length
      ? await tx.accountingDocument.findMany({ where: { id: { in: documentIds } } })
      : [];
    if (documents.length !== documentIds.length) {
      throw fail("An NCM source accounting document is missing; reconcile the subledger before correcting.", 409, "NCM_ALLOCATION_DOCUMENT_MISSING");
    }
    for (const document of documents) {
      const amount = allocationsByDocument.get(document.id) || new Prisma.Decimal(0);
      const allocated = new Prisma.Decimal(String(document.allocatedAmount));
      const remaining = new Prisma.Decimal(String(document.remainingAmount));
      const original = new Prisma.Decimal(String(document.originalAmount));
      const nextAllocated = allocated.minus(amount);
      const nextRemaining = remaining.plus(amount);
      const cancelDocument = documentsToCancelById.has(document.id);
      if (
        !["OPEN", "PARTIALLY_PAID", "PAID"].includes(document.status) ||
        !nextAllocated.isFinite() ||
        nextAllocated.isNegative() ||
        nextRemaining.greaterThan(original) ||
        (cancelDocument && (!nextAllocated.isZero() || !nextRemaining.equals(original)))
      ) {
        throw fail("An NCM source document no longer matches its allocation history; reconcile the subledger before correcting.", 409, "NCM_ALLOCATION_MISMATCH");
      }
      const nextStatus = cancelDocument ? "CANCELLED" : nextAllocated.isZero() ? "OPEN" : "PARTIALLY_PAID";
      const changed = await tx.accountingDocument.updateMany({
        where: {
          id: document.id,
          allocatedAmount: document.allocatedAmount,
          remainingAmount: document.remainingAmount,
          status: document.status,
        },
        data: {
          allocatedAmount: cancelDocument ? new Prisma.Decimal(0) : nextAllocated,
          remainingAmount: cancelDocument ? new Prisma.Decimal(0) : nextRemaining,
          status: nextStatus,
        },
      });
      if (changed.count !== 1) {
        throw fail("An NCM source document changed while reversing its allocations.", 409, "NCM_ALLOCATION_CONFLICT");
      }
    }
    for (const allocation of allocationRows) {
      const reversalJournalEntryId = reversalJournalBySourceId.get(allocation.journalEntryId);
      if (!reversalJournalEntryId) {
        throw fail("An NCM allocation has no matching reversal journal.", 409, "NCM_ALLOCATION_JOURNAL_MISSING");
      }
      await tx.accountingAllocation.create({
        data: {
          documentId: allocation.documentId,
          journalEntryId: reversalJournalEntryId,
          settlementBatchId: allocation.settlementBatchId,
          allocationType: allocation.allocationType,
          amount: new Prisma.Decimal(String(allocation.amount)).negated(),
          allocatedAt: now,
          notes: `Reversal of NCM settlement allocation ${allocation.id}. ${reason}`,
          idempotencyKey: `NCM_CORRECTION:${batch.id}:ALLOC:${allocation.id}`,
        },
      });
    }

    const cashReversals = [];
    const deltasByAccount = new Map();
    for (const entry of cashEntries) {
      const amount = new Prisma.Decimal(String(entry.original.amount));
      const delta = entry.correctionType === "INFLOW" ? amount : amount.negated();
      const currentDelta = deltasByAccount.get(entry.accountId) || new Prisma.Decimal(0);
      deltasByAccount.set(entry.accountId, currentDelta.plus(delta));
      const isInflow = entry.correctionType === "INFLOW";
      const reversal = await tx.cashTransaction.create({
        data: {
          idempotencyKey: `NCM_SETTLEMENT_CORRECTION:${batch.id}:${entry.original.id}`,
          externalPaymentReference: proofReference,
          amount,
          type: entry.correctionType,
          ...(isInflow ? { toAccountId: entry.accountId } : { fromAccountId: entry.accountId }),
          category: "REFUND",
          referenceId: batch.id,
          partyName: "Nepal Can Move (NCM)",
          description: `${correctionMode === "VOID_NOT_EXECUTED" ? "VOID" : "RETURNED FUNDS"}: NCM batch ${batch.id} correction. Evidence: ${proofReference}. Reason: ${reason}`,
          date: now,
        },
      });
      cashReversals.push({ originalCashTransactionId: entry.original.id, reversalCashTransactionId: reversal.id });
    }

    const accountIds = [...deltasByAccount.keys()];
    const accounts = accountIds.length
      ? await tx.financialAccount.findMany({
        where: { id: { in: accountIds } },
        select: { id: true, accountName: true, currency: true, currentBalance: true, reservedBalance: true },
      })
      : [];
    if (accounts.length !== accountIds.length) {
      throw fail("A treasury account linked to the NCM batch no longer exists.", 409, "NCM_TREASURY_ACCOUNT_MISSING");
    }
    for (const account of accounts) {
      if (account.currency !== "NPR") {
        throw fail("The NCM correction is linked to a non-NPR treasury account.", 409, "NCM_TREASURY_ACCOUNT_CURRENCY_MISMATCH");
      }
      const delta = deltasByAccount.get(account.id);
      const update = delta.isNegative()
        ? {
          where: {
            id: account.id,
            currency: "NPR",
            reservedBalance: account.reservedBalance,
            currentBalance: {
              gte: new Prisma.Decimal(String(account.reservedBalance || 0)).plus(delta.abs()),
            },
          },
          data: { currentBalance: { decrement: delta.abs() } },
        }
        : {
          where: {
            id: account.id,
            currency: "NPR",
            reservedBalance: account.reservedBalance,
          },
          data: { currentBalance: { increment: delta } },
        };
      if (delta.isZero()) continue;
      const changed = await tx.financialAccount.updateMany(update);
      if (changed.count !== 1) {
        throw fail("The treasury balance changed or contains reserved funds needed for this NCM correction.", 409, "NCM_TREASURY_BALANCE_CONFLICT");
      }
    }

    const resolutionReversals = [];
    for (const resolution of resolutions) {
      const reversalJournalEntryId = reversalJournalBySourceId.get(resolution.journalEntryId);
      const reversalCashTransactionId = cashReversals.find(
        ({ originalCashTransactionId }) => originalCashTransactionId === resolution.cashTransactionId,
      )?.reversalCashTransactionId || null;
      const changed = await tx.ncmSettlementVarianceResolution.updateMany({
        where: { id: resolution.id, reversedAt: null },
        data: {
          reversedAt: now,
          reversedByAccountId: actorAccountId,
          reversalJournalEntryId,
          reversalCashTransactionId,
        },
      });
      if (changed.count !== 1) {
        throw fail("An NCM variance resolution changed while reversing the batch.", 409, "NCM_RESOLUTION_CONFLICT");
      }
      resolutionReversals.push({
        resolutionId: resolution.id,
        reversalJournalEntryId,
        reversalCashTransactionId,
      });
    }

    for (const item of settlementItems) {
      const changed = await tx.deliveryFinancialSettlement.updateMany({
        where: {
          id: item.settlementId,
          settlementState: "SETTLED",
          journalEntryId: batch.journalEntryId,
        },
        data: {
          settlementState: item.priorSettlementState,
          journalEntryId: null,
        },
      });
      if (changed.count !== 1) {
        throw fail("An NCM delivery settlement changed while correcting its batch.", 409, "NCM_SETTLEMENT_CONFLICT");
      }
    }
    const batchUpdate = await tx.ncmSettlementBatch.updateMany({
      where: { id: batch.id, status: batch.status, journalEntryId: batch.journalEntryId },
      data: { status: "REVERSED" },
    });
    if (batchUpdate.count !== 1) {
      throw fail("NCM batch status changed while correcting the batch.", 409, "NCM_BATCH_CONFLICT");
    }

    const originalStates = [
      ...settlementItems.map((item) => ({
        settlementId: item.settlementId,
        status: item.priorSettlementState,
      })),
      ...exchangeItems.map((item) => ({
        exchangeRequestId: item.exchangeRequestId,
        status: "COD_RECEIVABLE",
      })),
    ];
    await tx.settlementReversion.create({
      data: {
        reversionType: "NCM_COD",
        originalRecordId: batch.id,
        cashTransactionId: originalCash.id,
        reversalTransactionId: cashReversals[0]?.reversalCashTransactionId || null,
        reversalJournalEntryId: reversalJournalBySourceId.get(baseJournal.id),
        originalAmount: depositAmount,
        partyName: "Nepal Can Move (NCM)",
        accountId: batch.financialAccountId,
        accountName: accounts.find(({ id }) => id === batch.financialAccountId)?.accountName || null,
        priorStatus: batch.status,
        restoredStatus: "REVERSED",
        priorPaidAmount: depositAmount,
        priorRemainingBalance: "0.00",
        revertedByAdminId: actorAccountId,
        revertedByEmail: actorEmail || null,
        revertReason: reason,
        correctionMode,
        evidenceReference: proofReference,
      },
    });

    await writeAudit({ ...actorContext, actorId: actorAccountId }, {
      action: "NCM_SETTLEMENT_BATCH_CORRECTED",
      entityType: "NcmSettlementBatch",
      entityId: batch.id,
      beforeState: {
        status: batch.status,
        settlementStates: settlementItems.map(({ settlementId, settlement }) => ({
          settlementId,
          status: settlement?.settlementState,
        })),
        originalCashTransactionId: originalCash.id,
        sourceJournalEntryIds: sourceJournalIds,
      },
      afterState: {
        status: "REVERSED",
        correctionMode,
        evidenceReference: proofReference,
        reason,
        restoredSettlementStates: originalStates,
        cashReversals,
        journalReversals,
        resolutionReversals,
        reversedAllocationCount: allocationRows.length,
        cancelledDocumentIds: [...documentsToCancelById.keys()],
      },
    }, { client: tx });

    return {
      batchId: batch.id,
      status: "REVERSED",
      correctionMode,
      reversalTransactionId: cashReversals[0]?.reversalCashTransactionId || null,
      reversalJournalEntryId: reversalJournalBySourceId.get(baseJournal.id),
      restoredSettlementStates: originalStates,
    };
  };

  try {
    return typeof client.$transaction === "function"
      ? await client.$transaction(execute, { isolationLevel: "Serializable" })
      : await execute(client);
  } catch (error) {
    if (error?.code === "P2034") {
      throw fail("NCM settlement changed concurrently. Refresh the batch and retry.", 409, "NCM_BATCH_CONFLICT");
    }
    if (error?.code === "P2002") {
      throw fail("This NCM settlement batch has already been corrected.", 409, "SETTLEMENT_ALREADY_CORRECTED");
    }
    throw error;
  }
};

export const confirmNcmSettlementBatch = async ({
  settlementIds,
  financialAccountId,
  reference = null,
  evidenceUrl = null,
  notes = null,
  expectedNetDeposit = null,
  actualNetDeposit = null,
  varianceType = null,
  varianceReason = null,
  periodStart = null,
  periodEnd = null,
  ncmTicketId = null,
  createdBy = "ADMIN",
  client = prisma,
  settlementPoster = postNcmRemittanceAccounting,
  carrierFeeAccrualPoster = postNcmCarrierFeeAccrualAccounting,
  partyResolver = ensureAccountingParty,
  documentCreator = createAccountingDocument,
  documentAllocator = allocatePaymentToDocuments,
  now = new Date(),
} = {}) => {
  const ids = normalizeIds(settlementIds);
  const {
    settlementIds: regularIds,
    exchangeIds,
    returnRefundDocumentIds,
  } = splitSettlementIds(ids);
  if (typeof financialAccountId !== "string" || !financialAccountId.trim()) {
    throw fail("Select an active NPR treasury account.", 400, "TREASURY_ACCOUNT_REQUIRED");
  }
  const receiptReference = optionalText(reference, "Bank reference", 191);
  const evidenceUrlText = optionalText(evidenceUrl, "Bank evidence URL", 2048);
  if (!evidenceUrlText) {
    throw fail("A bank evidence URL is required for NCM remittance confirmation.", 400, "NCM_BANK_EVIDENCE_REQUIRED");
  }
  try {
    const evidence = new URL(evidenceUrlText);
    if (evidence.protocol !== "https:" || evidence.username || evidence.password) {
      throw new Error("invalid");
    }
  } catch {
    throw fail("Bank evidence must be a valid HTTPS URL.", 400, "NCM_BANK_EVIDENCE_INVALID");
  }
  const settlementNotes = optionalText(notes, "Settlement notes", 2000);
  if (!receiptReference) {
    throw fail("A bank reference is required for NCM remittance confirmation.", 400, "NCM_BANK_REFERENCE_REQUIRED");
  }
  const expectedDepositText = expectedNetDeposit == null ? null : String(expectedNetDeposit).trim();
  if (expectedDepositText !== null && !/^\d{1,18}(?:\.\d{1,2})?$/.test(expectedDepositText)) {
    throw fail("Expected net deposit must be a positive amount with at most two decimal places.", 400, "INVALID_NET_DEPOSIT");
  }
  const expectedDeposit = expectedDepositText === null
    ? null
    : quantizeNprAmount(accountingDecimal(expectedDepositText));
  if (expectedDeposit && !expectedDeposit.greaterThan(0)) {
    throw fail("Expected net deposit must be a positive amount.", 400, "INVALID_NET_DEPOSIT");
  }
  const actualDepositText = typeof actualNetDeposit === "string" ? actualNetDeposit.trim() : null;
  if (actualDepositText === null || !/^\d{1,18}(?:\.\d{1,2})?$/.test(actualDepositText)) {
    throw fail("Enter the actual NCM deposit; an expected amount cannot substitute for a received amount.", 400, "INVALID_NET_DEPOSIT");
  }
  const requestedActualDeposit = quantizeNprAmount(accountingDecimal(actualDepositText));
  if (requestedActualDeposit.isNegative() || requestedActualDeposit.isZero()) {
    throw fail("Actual NCM deposit must be greater than zero to close a remittance batch.", 400, "INVALID_NET_DEPOSIT");
  }
  let batchHash = crypto.createHash("sha256").update(ids.join("|")).digest("hex");
  let batchKey = `NCM_COD_BATCH:${batchHash}`;
  const varianceCategory = optionalText(varianceType, "Variance type", 40);
  const varianceDescription = optionalText(varianceReason, "Variance explanation", 2000);
  if (
    varianceCategory &&
    !["DISCOUNT_OR_PROMOTION", "PENALTY_OR_FINE", "OTHER"].includes(varianceCategory)
  ) {
    throw fail("Select a supported NCM variance type.", 400, "INVALID_VARIANCE_TYPE");
  }
  if (ncmTicketId != null && (!Number.isSafeInteger(ncmTicketId) || ncmTicketId < 1)) {
    throw fail("NCM ticket ID must be a positive whole number.", 400, "INVALID_NCM_TICKET_ID");
  }
  let selectionPeriod = null;
  if (periodStart != null || periodEnd != null) {
    if (periodStart == null || periodEnd == null) {
      throw fail("Both settlement period dates are required.", 400, "INVALID_SETTLEMENT_PERIOD");
    }
    selectionPeriod = getNcmSettlementPeriod(periodStart, periodEnd);
  }
  const periodStartDate = selectionPeriod?.start || null;
  const periodEndDate = selectionPeriod
    ? new Date(selectionPeriod.endExclusive.getTime() - 1)
    : null;

  try {
    return await runSerializable(client, async (tx) => {
      let retryNumber = 0;
      while (true) {
        const replay = await tx.cashTransaction.findUnique({ where: { idempotencyKey: batchKey } });
        if (!replay) break;
        const priorBatch = await tx.ncmSettlementBatch.findFirst({
          where: { cashTransactionId: replay.id },
          select: { status: true },
        });
        if (!priorBatch) {
          throw fail("An NCM remittance transaction exists without its source batch; reconcile it before processing.", 409, "NCM_BATCH_SOURCE_MISSING");
        }
        if (priorBatch.status !== "REVERSED") {
          if (
            replay.toAccountId !== financialAccountId ||
            replay.referenceId !== batchKey ||
            !accountingDecimal(replay.amount).equals(requestedActualDeposit)
          ) {
            throw fail("These NCM settlements were already processed with different treasury details.", 409, "NCM_SETTLEMENT_ALREADY_PROCESSED");
          }
          return { success: true, transactionId: replay.id, netDeposit: replay.amount, alreadyProcessed: true };
        }
        retryNumber += 1;
        batchHash = crypto.createHash("sha256").update(`${ids.join("|")}|retry:${retryNumber}`).digest("hex");
        batchKey = `NCM_COD_BATCH:${batchHash}`;
      }

      const account = await tx.financialAccount.findUnique({
        where: { id: financialAccountId },
        include: { accountingAccount: { select: { id: true, accountCode: true, accountType: true, normalBalance: true } } },
      });
      if (
        !account ||
        account.status !== "ACTIVE" ||
        account.currency !== "NPR" ||
        !["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase()) ||
        !account.accountingAccount ||
        account.accountingAccount.accountType !== "ASSET" ||
        account.accountingAccount.normalBalance !== "DEBIT"
      ) {
        throw fail("Select an active NPR cash, bank, or wallet account mapped to a debit-balance asset.", 409, "INVALID_TREASURY_ACCOUNT");
      }

      const [settlements, exchangeRecords, returnRefundRecords] = await Promise.all([
        regularIds.length
          ? tx.deliveryFinancialSettlement.findMany({
            where: { id: { in: regularIds } },
            orderBy: { id: "asc" },
          })
          : [],
        getNcmExchangeCodRecords(exchangeIds, selectionPeriod, tx, { strict: true }),
        getNcmReturnRefundRecords(returnRefundDocumentIds, tx, { strict: true }),
      ]);
      if (settlements.length !== regularIds.length) {
        throw fail("One or more selected NCM settlements no longer exist. Refresh and retry.", 409, "SETTLEMENTS_CHANGED");
      }
      if (settlements.some((settlement) => !["PENDING", "COD_RECEIVED", "REQUESTED"].includes(settlement.settlementState))) {
        throw fail("One or more selected NCM settlements are not open for remittance.", 409, "SETTLEMENTS_NOT_OPEN");
      }
      const priorSettlementStates = new Map(
        settlements.map(({ id, settlementState }) => [id, settlementState]),
      );
      if (selectionPeriod) {
        await getSelectedNcmSettlementRecords(regularIds, selectionPeriod, tx);
      }
      const deliveryOrders = settlements.length
        ? await tx.deliveryOrder.findMany({
          where: {
            id: { in: settlements.map(({ deliveryOrderId }) => deliveryOrderId) },
            state: "DELIVERED",
            ncmOrderId: { not: null },
            ncmReconciliationRequired: false,
          },
          select: {
            id: true,
            orderId: true,
            ncmDeliveryCharge: true,
            ncmPaymentStatus: true,
            ncmPaymentStatusSyncedAt: true,
          },
        })
        : [];
      if (deliveryOrders.length !== settlements.length) {
        throw fail("One or more NCM delivery orders are missing; reconcile them before remittance.", 409, "NCM_DELIVERY_LINK_MISSING");
      }
      const deliveryOrdersById = new Map(deliveryOrders.map((delivery) => [delivery.id, delivery]));
      const unconfirmedSettlement = settlements.find((settlement) => {
        const delivery = deliveryOrdersById.get(settlement.deliveryOrderId);
        return !accountingDecimal(String(settlement.codCollected ?? 0)).greaterThan(0) ||
          !isNcmCodRemittanceConfirmed(delivery?.ncmPaymentStatus) ||
          !isCurrentNcmPaymentStatus(delivery?.ncmPaymentStatusSyncedAt);
      });
      if (unconfirmedSettlement) {
        throw fail(
          "Refresh NCM payment status and confirm an actual COD remittance before processing this batch.",
          409,
          "NCM_COD_REMITTANCE_UNCONFIRMED",
        );
      }
      let totalCod = accountingDecimal("0");
      let totalFee = accountingDecimal("0");
      for (const settlement of settlements) {
        const cod = quantizeNprAmount(getSettlementCod(settlement));
        const fee = quantizeNprAmount(getSettlementFee(
          settlement,
          deliveryOrdersById.get(settlement.deliveryOrderId)?.ncmDeliveryCharge,
        ));
        if (cod.lessThanOrEqualTo(0) || fee.isNegative()) {
          throw fail("A selected NCM settlement has invalid COD or carrier-fee values.", 409, "INVALID_SETTLEMENT_AMOUNT");
        }
        totalCod = addDecimals(totalCod, cod);
        totalFee = addDecimals(totalFee, fee);
      }
      for (const { codAmount } of exchangeRecords) {
        totalCod = addDecimals(totalCod, codAmount);
      }
      if (returnRefundRecords.length && !settlements.length && !exchangeRecords.length) {
        throw fail("Select at least one NCM COD waybill together with return refund credits.", 409, "NCM_RETURN_OFFSET_REQUIRES_COD");
      }
      const totalReturnRefundOffset = quantizeNprAmount(returnRefundRecords.reduce(
        (sum, { offsetAmount }) => addDecimals(sum, offsetAmount),
        accountingDecimal("0"),
      ));
      const expectedNet = quantizeNprAmount(
        subtractDecimals(subtractDecimals(totalCod, totalFee), totalReturnRefundOffset),
      );
      if (!expectedNet.greaterThan(0)) {
        throw fail(
          "The selected COD waybills cannot cover carrier fees and return refund offsets with a positive deposit. Select fewer refund credits or include more open NCM COD waybills.",
          409,
          "NON_POSITIVE_NET_REMITTANCE",
        );
      }
      const actualDeposit = requestedActualDeposit;
      if (expectedDeposit && !expectedDeposit.equals(actualDeposit)) {
        throw fail(`Receipt must match the reconciled net remittance of NPR ${expectedNet.toFixed(2)}.`, 409, "NET_REMITTANCE_MISMATCH");
      }
      const varianceAmount = quantizeNprAmount(subtractDecimals(actualDeposit, expectedNet));
      if (!varianceAmount.isZero() && (!varianceCategory || !varianceDescription)) {
        throw fail("Select a variance type and explain the NCM amount difference.", 400, "VARIANCE_EXPLANATION_REQUIRED");
      }

      const ncmParty = await partyResolver({
        partyType: "CARRIER",
        sourceEntityId: "NCM",
        displayName: "Nepal Can Move (NCM)",
      }, { client: tx });
      const sourceIds = [
        ...deliveryOrders.map(({ orderId }) => orderId),
        ...exchangeRecords.map(({ exchange }) => `EXCHANGE-${exchange.id}`),
      ];
      const receivableDocuments = await tx.accountingDocument.findMany({
        where: {
          partyId: ncmParty.id,
          side: "RECEIVABLE",
          sourceType: "NCM_COD_SALE",
          sourceId: { in: sourceIds },
          status: { in: ["OPEN", "PARTIALLY_PAID"] },
        },
      });
      const openNcmCod = quantizeNprAmount(receivableDocuments.reduce(
        (sum, document) => addDecimals(sum, accountingDecimal(String(document.remainingAmount))),
        accountingDecimal("0"),
      ));
      if (openNcmCod.lessThan(totalCod)) {
        throw fail("NCM COD sale documents are missing or already allocated. Reconcile delivery accounting before settlement.", 409, "NCM_COD_SUBLEDGER_MISMATCH");
      }

      const settledAt = now;
      for (const settlement of settlements) {
        const claim = await tx.deliveryFinancialSettlement.updateMany({
          where: {
            id: settlement.id,
            settlementState: settlement.settlementState,
          },
          data: {
            settlementState: "SETTLED",
            settledAt,
          },
        });
        if (claim.count !== 1) {
          throw fail("An NCM settlement changed while processing. Refresh and retry.", 409, "SETTLEMENT_CONCURRENCY_CONFLICT");
        }
      }

      let carrierFeeDocument = null;
      if (totalFee.greaterThan(0)) {
        const feeJournal = await carrierFeeAccrualPoster({
          settlementId: batchHash,
          feeAmount: totalFee.toFixed(2),
          ncmPartyId: ncmParty.id,
          createdBy,
          transactionDate: settledAt,
        }, { client: tx });
        if (!feeJournal?.id) {
          throw fail("NCM carrier fee accrual journal could not be posted.", 500, "NCM_FEE_ACCOUNTING_FAILED");
        }
        carrierFeeDocument = await documentCreator({
          documentType: "BILL",
          documentNumber: `NCM-FEE-${batchHash.slice(0, 24)}`,
          partyId: ncmParty.id,
          side: "PAYABLE",
          sourceType: "NCM_CARRIER_FEE",
          sourceId: batchHash,
          issueDate: settledAt,
          amount: totalFee.toFixed(2),
          idempotencyKey: `NCM_CARRIER_FEE:${batchHash}`,
          notes: `NCM fee deducted from COD remittance; accrual journal ${feeJournal.id}.`,
        }, { client: tx });
      }

      const journal = await settlementPoster({
        settlementId: batchHash,
        codCollected: totalCod.toFixed(2),
        deliveryFeeActual: totalFee.toFixed(2),
        returnRefundOffset: totalReturnRefundOffset.toFixed(2),
        actualNetDeposit: actualDeposit.toFixed(2),
        transactionDate: settledAt,
        cashAccountCode: account.accountingAccount.accountCode,
        destinationAccountName: account.accountName,
        createdBy,
        ncmPartyId: ncmParty.id,
      }, { client: tx });
      if (!journal?.id) throw fail("NCM remittance journal could not be posted.", 500, "NCM_ACCOUNTING_FAILED");

      const receivableAllocationAmount = varianceAmount.isNegative()
        ? subtractDecimals(addDecimals(totalCod, varianceAmount), totalReturnRefundOffset)
        : subtractDecimals(totalCod, totalReturnRefundOffset);
      const receivableAllocation = await documentAllocator({
        partyId: ncmParty.id,
        side: "RECEIVABLE",
        amount: receivableAllocationAmount,
        journalEntryId: journal.id,
        allocationType: "CASH",
        targetDocumentIds: receivableDocuments.map(({ id }) => id),
        sourceTypes: ["NCM_COD_SALE"],
        idempotencyKey: `${batchKey}:COD`,
        notes: `NCM remittance cash and carrier-fee allocation for batch ${batchHash}`,
      }, { client: tx });
      if (accountingDecimal(String(receivableAllocation.unallocatedAmount)).greaterThan(0)) {
        throw fail("NCM remittance could not be fully allocated to delivered COD invoices.", 409, "NCM_COD_ALLOCATION_INCOMPLETE");
      }
      if (totalReturnRefundOffset.greaterThan(0)) {
        const saleOffsetAllocation = await documentAllocator({
          partyId: ncmParty.id,
          side: "RECEIVABLE",
          amount: totalReturnRefundOffset,
          journalEntryId: journal.id,
          allocationType: "OFFSET",
          targetDocumentIds: receivableDocuments.map(({ id }) => id),
          sourceTypes: ["NCM_COD_SALE"],
          idempotencyKey: `${batchKey}:RETURN_OFFSET_SALES`,
          notes: `Apply NCM customer return refund credits against COD invoices in batch ${batchHash}`,
        }, { client: tx });
        if (accountingDecimal(String(saleOffsetAllocation.unallocatedAmount)).greaterThan(0)) {
          throw fail("NCM return refund credits could not be matched to the selected COD invoices.", 409, "NCM_RETURN_OFFSET_ALLOCATION_INCOMPLETE");
        }
        const returnCreditAllocation = await documentAllocator({
          partyId: ncmParty.id,
          side: "RECEIVABLE",
          amount: totalReturnRefundOffset,
          journalEntryId: journal.id,
          allocationType: "OFFSET",
          targetDocumentIds: returnRefundRecords.map(({ document }) => document.id),
          sourceTypes: ["NCM_RETURN_REFUND"],
          idempotencyKey: `${batchKey}:RETURN_OFFSET_CREDITS`,
          notes: `Apply NCM return refund credits in remittance batch ${batchHash}`,
        }, { client: tx });
        if (accountingDecimal(String(returnCreditAllocation.unallocatedAmount)).greaterThan(0)) {
          throw fail("NCM return refund credits could not be fully allocated to this remittance.", 409, "NCM_RETURN_CREDIT_ALLOCATION_INCOMPLETE");
        }
      }
      if (carrierFeeDocument) {
        const feeAllocation = await documentAllocator({
          partyId: ncmParty.id,
          side: "PAYABLE",
          amount: totalFee,
          journalEntryId: journal.id,
          targetDocumentIds: [carrierFeeDocument.id],
          sourceTypes: ["NCM_CARRIER_FEE"],
          idempotencyKey: `${batchKey}:FEE`,
          notes: `NCM carrier fee netted against remittance ${batchHash}`,
        }, { client: tx });
        if (accountingDecimal(String(feeAllocation.unallocatedAmount)).greaterThan(0)) {
          throw fail("NCM carrier fee could not be fully allocated to its payable document.", 409, "NCM_FEE_ALLOCATION_INCOMPLETE");
        }
      }

      if (varianceAmount.greaterThan(0)) {
        await documentCreator({
          documentType: "BILL",
          documentNumber: `NCM-VAR-${batchHash.slice(0, 24)}`,
          partyId: ncmParty.id,
          side: "PAYABLE",
          sourceType: "NCM_REMITTANCE_VARIANCE",
          sourceId: batchHash,
          issueDate: settledAt,
          amount: varianceAmount.toFixed(2),
          idempotencyKey: `NCM_REMITTANCE_VARIANCE:${batchHash}`,
          notes: `NCM remittance overpayment held in suspense. ${varianceDescription}`,
        }, { client: tx });
      }

      if (settlements.length) {
        const journalLink = await tx.deliveryFinancialSettlement.updateMany({
          where: { id: { in: regularIds }, settlementState: "SETTLED", journalEntryId: null },
          data: { journalEntryId: journal.id },
        });
        if (journalLink.count !== settlements.length) {
          throw fail("NCM settlement journal could not be linked to every order.", 409, "SETTLEMENT_JOURNAL_LINK_FAILED");
        }
      }

      const balanceUpdate = await tx.financialAccount.updateMany({
        where: { id: account.id, status: "ACTIVE", currency: "NPR" },
        data: { currentBalance: { increment: actualDeposit.toFixed(2) } },
      });
      if (balanceUpdate.count !== 1) {
        throw fail("Treasury account changed while posting the remittance.", 409, "TREASURY_ACCOUNT_CONFLICT");
      }

      const cashTransaction = await tx.cashTransaction.create({
        data: {
          idempotencyKey: batchKey,
          amount: actualDeposit.toFixed(2),
          type: "INFLOW",
          toAccountId: account.id,
          category: "COD_REMITTANCE",
          partyName: "Nepal Can Move (NCM)",
          invoiceNumber: receiptReference || "",
          referenceId: batchKey,
          description: `NCM remittance: received NPR ${actualDeposit.toFixed(2)}; expected NPR ${expectedNet.toFixed(2)}${varianceDescription ? `; variance ${varianceAmount.toFixed(2)} (${varianceDescription})` : ""}${settlementNotes ? ` - ${settlementNotes}` : ""}`,
          date: settledAt,
        },
      });

      const batch = await tx.ncmSettlementBatch.create({
        data: {
          idempotencyKey: batchKey,
          periodStart: periodStartDate,
          periodEnd: periodEndDate,
          status: varianceAmount.isZero() ? "SETTLED" : "VARIANCE_OPEN",
          ncmTicketId,
          totalCod: totalCod.toFixed(2),
          totalCarrierFee: totalFee.toFixed(2),
          totalReturnRefundOffset: totalReturnRefundOffset.toFixed(2),
          expectedNetDeposit: expectedNet.toFixed(2),
          actualNetDeposit: actualDeposit.toFixed(2),
          varianceAmount: varianceAmount.toFixed(2),
          varianceType: varianceCategory,
          varianceReason: varianceDescription,
          reference: receiptReference,
          evidenceUrl: evidenceUrlText,
          notes: settlementNotes,
          financialAccountId: account.id,
          journalEntryId: journal.id,
          cashTransactionId: cashTransaction.id,
          createdBy,
          settledAt,
          items: {
            create: [
              ...settlements.map(({ id, settlementState }) => ({
                settlementId: id,
                priorSettlementState: priorSettlementStates.get(id) || settlementState,
              })),
              ...exchangeRecords.map(({ exchange, document, codAmount }) => ({
                exchangeRequestId: exchange.id,
                accountingDocumentId: document.id,
                codAmount: codAmount.toFixed(2),
              })),
              ...returnRefundRecords.map(({ document, offsetAmount }) => ({
                accountingDocumentId: document.id,
                returnRefundOffsetAmount: offsetAmount.toFixed(2),
              })),
            ],
          },
        },
      });

      return {
        success: true,
        alreadyProcessed: false,
        transactionId: cashTransaction.id,
        journalEntryId: journal.id,
        batchId: batch.id,
        netDeposit: actualDeposit.toFixed(2),
        expectedNetDeposit: expectedNet.toFixed(2),
        varianceAmount: varianceAmount.toFixed(2),
        totalCod: totalCod.toFixed(2),
        totalFee: totalFee.toFixed(2),
        totalReturnRefundOffset: totalReturnRefundOffset.toFixed(2),
        settledCount: settlements.length + exchangeRecords.length + returnRefundRecords.length,
      };
    });
  } catch (error) {
    if (error?.code === "P2034") {
      throw fail("NCM settlement changed concurrently. Refresh the reconciliation list and retry.", 409, "SETTLEMENT_CONCURRENCY_CONFLICT");
    }
    if (error?.code === "P2002") {
      const replay = await client.cashTransaction.findUnique({ where: { idempotencyKey: batchKey } });
      if (replay && replay.toAccountId === financialAccountId && replay.referenceId === batchKey) {
        return { success: true, transactionId: replay.id, netDeposit: replay.amount, alreadyProcessed: true };
      }
    }
    throw error;
  }
};
