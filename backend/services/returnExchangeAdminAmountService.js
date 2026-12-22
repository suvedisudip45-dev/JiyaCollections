import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { recordSystemAudit } from "./auditService.js";
import { getExchangeCustomerSettlementAmount } from "./exchangeCustomerSettlement.js";
import {
  ensureNcmExchangeReplacementCod,
  readNcmExchangeReplacementCod,
  verifyNcmCodReceiptWindow,
} from "./ncmReturnPickupService.js";
import { getNcmCustomerRecipient } from "./ncmExchangeRecipient.js";
import { isSuccessfulNcmCustomerReturnPickupStatus } from "./ncmCustomerReturnRefundStatus.js";

const fail = (message, code, statusCode = 409) =>
  Object.assign(new Error(message), { code, statusCode });

const moneyPattern = /^-?\d{1,18}(?:\.\d{1,2})?$/;
const activeCashStatuses = ["PENDING_VERIFICATION", "VERIFIED", "POSTED"];
const activeExchangeStatuses = [
  "APPROVED_FOR_DISTRIBUTOR",
  "NCM_CREATED",
  "IN_PROGRESS",
  "RETURN_PICKUP_COMPLETE",
  "RETURN_RECEIVED",
  "INSPECTED",
];
const finalReturnStatuses = [
  "REFUND_PENDING",
  "REFUNDED",
  "COMPLETED",
  "REJECTED_BY_ADMIN",
  "CLOSED_UNFULFILLED",
  "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW",
];
const returnNcmOperation = "UPDATE_EXCHANGE_COD";
const exchangeNcmUpdateLock = "COD_UPDATE_PENDING";
const ncmAttemptTimeoutMs = 2 * 60 * 1000;

const decimalAmount = (value, { allowNegative = false, label = "Amount" } = {}) => {
  const text = Prisma.Decimal.isDecimal(value)
    ? value.toString()
    : typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : typeof value === "string"
      ? value.trim()
      : "";
  if (!moneyPattern.test(text) || (!allowNegative && text.startsWith("-"))) {
    throw fail(`${label} must be a valid amount with no more than two decimal places.`, "INVALID_AMOUNT");
  }
  const amount = new Prisma.Decimal(text).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!amount.isFinite() || (!allowNegative && amount.isNegative())) {
    throw fail(`${label} must be a valid non-negative amount.`, "INVALID_AMOUNT");
  }
  return amount;
};

const reasonText = (reason) => {
  const value = String(reason || "").trim();
  if (value.length < 5 || value.length > 500) {
    throw fail("Enter an adjustment reason between 5 and 500 characters.", "ADJUSTMENT_REASON_REQUIRED");
  }
  return value;
};

const jsonObject = (value) => (
  value && typeof value === "object" && !Array.isArray(value) ? value : null
);

export const calculateAdjustedReturnRefund = ({
  returnRecord,
  amount,
  reason,
  adminId,
  now = new Date(),
}) => {
  const approvedAmount = decimalAmount(amount, { label: "Approved refund amount" });
  const policy = jsonObject(returnRecord.refundPolicySnapshot);
  if (!policy) {
    throw fail("The return's refund policy snapshot is unavailable; the refund cannot be adjusted safely.", "RETURN_REFUND_POLICY_UNAVAILABLE");
  }
  if (policy.exchangeSettlement) {
    throw fail("This return was converted from an exchange and must be adjusted through the exchange resolution workflow.", "EXCHANGE_CONVERTED_RETURN_ADJUSTMENT_REQUIRED");
  }

  const returnedValue = decimalAmount(
    policy.returnedProductValue ?? returnRecord.totalRefundAmount,
    { label: "Returned product value" },
  );

  const vatRate = decimalAmount(policy.vatRatePercent ?? 0, { label: "VAT refund rate" });
  if (vatRate.greaterThan(100)) {
    throw fail("The return's VAT refund rate is invalid.", "RETURN_REFUND_POLICY_UNAVAILABLE");
  }
  const originalDeliveryFeeRefunded = decimalAmount(
    policy.originalDeliveryFeeRefunded ?? 0,
    { label: "Original delivery fee refund" },
  );
  const vatDivisor = new Prisma.Decimal(1).plus(vatRate.div(100));
  const vatRefunded = approvedAmount.minus(
    approvedAmount.div(vatDivisor).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
  );
  const customerReturnCharge = Prisma.Decimal.max(
    returnedValue.plus(originalDeliveryFeeRefunded).minus(approvedAmount),
    0,
  ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const overRefundAmount = Prisma.Decimal.max(
    approvedAmount.minus(returnedValue.plus(originalDeliveryFeeRefunded)),
    0,
  ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const adjustmentReason = reasonText(reason);

  return {
    approvedRefundAmount: approvedAmount,
    vatRefunded: Number(vatRefunded.toFixed(2)),
    refundPolicySnapshot: {
      ...policy,
      customerReturnCharge: customerReturnCharge.toFixed(2),
      overRefundAmount: overRefundAmount.toFixed(2),
      approvedRefundAmount: approvedAmount.toFixed(2),
      adminOverride: {
        previousApprovedRefundAmount: String(
          returnRecord.approvedRefundAmount ?? policy.approvedRefundAmount ?? returnRecord.totalRefundAmount,
        ),
        approvedRefundAmount: approvedAmount.toFixed(2),
        reason: adjustmentReason,
        adminId,
        updatedAt: now.toISOString(),
      },
    },
  };
};

export const validateExchangeSettlementAmount = ({
  amount,
  priceDifference,
  customerExchangeCharge,
}) => {
  const requestedAmount = decimalAmount(amount, { allowNegative: true, label: "Exchange settlement amount" });
  const baseSettlement = new Prisma.Decimal(String(priceDifference ?? 0))
    .plus(String(customerExchangeCharge ?? 0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const lowerBound = Prisma.Decimal.min(baseSettlement, 0);
  const upperBound = Prisma.Decimal.max(baseSettlement, 0);
  if (requestedAmount.lessThan(lowerBound) || requestedAmount.greaterThan(upperBound)) {
    throw fail(
      `The exchange settlement must be between ${lowerBound.toFixed(2)} and ${upperBound.toFixed(2)}.`,
      "EXCHANGE_SETTLEMENT_OUT_OF_RANGE",
    );
  }
  return requestedAmount;
};

const addReturnEvent = (tx, { returnId, status, adminId, reason, metadata }) =>
  tx.customerReturnEvent.create({
    data: {
      customerReturnId: returnId,
      eventType: "ADMIN_REFUND_AMOUNT_ADJUSTED",
      fromStatus: status,
      toStatus: status,
      actorId: adminId,
      actorRole: "ADMIN",
      reason,
      metadata,
      idempotencyKey: `RETURN:${returnId}:ADMIN_REFUND_AMOUNT:${randomUUID()}`,
    },
  });

const addExchangeEvent = (tx, { requestId, status, adminId, reason, eventType, metadata, idempotencyKey }) =>
  tx.orderExchangeEvent.create({
    data: {
      exchangeRequestId: requestId,
      eventType,
      fromStatus: status,
      toStatus: status,
      actorId: adminId,
      actorRole: "ADMIN",
      reason,
      metadata,
      idempotencyKey,
    },
  });

const assertRefundNotSettled = async (tx, returnRecord) => {
  if (
    returnRecord.accountingJournalEntryId ||
    returnRecord.inventoryAccountingJournalEntryId ||
    returnRecord.completedAt ||
    finalReturnStatuses.includes(returnRecord.lifecycleStatus) ||
    returnRecord.refundStatus !== "PENDING"
  ) {
    throw fail("The customer refund can only be adjusted before inspection accounting or payment begins.", "RETURN_REFUND_ADJUSTMENT_LOCKED");
  }
  const [payable, refundEvent, journal] = await Promise.all([
    tx.accountPayable.findFirst({
      where: { referenceType: "CUSTOMER_REFUND", referenceId: returnRecord.id },
      select: { id: true, status: true, paidAmount: true, remainingBalance: true },
    }),
    tx.distributorCashEvent.findFirst({
      where: {
        customerReturnId: returnRecord.id,
        eventType: "CUSTOMER_REFUND",
        status: { in: activeCashStatuses },
      },
      select: { id: true },
    }),
    tx.journalEntry.findFirst({
      where: { sourceType: "SALES_RETURN", sourceId: returnRecord.id },
      select: { id: true },
    }),
  ]);
  if (
    refundEvent ||
    journal ||
    (payable && (
      String(payable.status).toUpperCase() !== "UNPAID" ||
      new Prisma.Decimal(String(payable.paidAmount || 0)).greaterThan(0) ||
      new Prisma.Decimal(String(payable.remainingBalance || 0)).lessThanOrEqualTo(0)
    ))
  ) {
    throw fail("The customer refund already has accounting or payment activity and cannot be changed.", "RETURN_REFUND_ADJUSTMENT_LOCKED");
  }
};

export const updateCustomerReturnApprovedRefund = async ({
  returnId,
  amount,
  reason,
  adminId,
  actorContext,
}) => {
  if (!returnId || !adminId) throw fail("A return and Admin identity are required.", "RETURN_REFUND_ADJUSTMENT_INPUT_INVALID");
  const adjustmentReason = reasonText(reason);
  const requestedAmount = decimalAmount(amount, { label: "Approved refund amount" });

  return prisma.$transaction(async (tx) => {
    const current = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (!current) throw fail("Customer return not found.", "RETURN_NOT_FOUND", 404);
    if (!current.approvedAt) throw fail("Approve the return before adjusting its refund amount.", "RETURN_NOT_APPROVED");
    await assertRefundNotSettled(tx, current);
    if (current.refundPayer === "NCM" && current.ncmReturnPickupOrderId) {
      const pickupStatus = await tx.ncmStatusHistory.findFirst({
        where: {
          customerReturnId: returnId,
          contextType: "CUSTOMER_RETURN",
          leg: "PICKUP",
          ncmOrderId: Number(current.ncmReturnPickupOrderId),
        },
        orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
        select: { status: true, event: true },
      });
      if (isSuccessfulNcmCustomerReturnPickupStatus(pickupStatus?.status, pickupStatus?.event)) {
        throw fail("The NCM pickup status indicates the customer refund has been paid; its amount can no longer be changed.", "RETURN_REFUND_ADJUSTMENT_LOCKED");
      }
    }
    const update = calculateAdjustedReturnRefund({
      returnRecord: current,
      amount: requestedAmount,
      reason: adjustmentReason,
      adminId,
    });
    if (
      current.approvedRefundAmount !== null &&
      current.approvedRefundAmount !== undefined &&
      new Prisma.Decimal(String(current.approvedRefundAmount)).equals(requestedAmount)
    ) {
      return current;
    }
    const updatedCount = await tx.customerReturn.updateMany({
      where: {
        id: returnId,
        refundStatus: "PENDING",
        approvedRefundAmount: current.approvedRefundAmount,
        lifecycleStatus: current.lifecycleStatus,
      },
      data: update,
    });
    if (updatedCount.count !== 1) {
      throw fail("The return changed while its refund amount was being adjusted. Refresh and retry.", "RETURN_REFUND_ADJUSTMENT_CONFLICT");
    }

    await addReturnEvent(tx, {
      returnId,
      status: current.lifecycleStatus,
      adminId,
      reason: adjustmentReason,
      metadata: {
        previousApprovedRefundAmount: String(
          current.approvedRefundAmount ?? current.refundPolicySnapshot?.approvedRefundAmount ?? current.totalRefundAmount,
        ),
        approvedRefundAmount: update.approvedRefundAmount.toFixed(2),
        vatRefunded: update.vatRefunded,
        ncmReturnWaybillCod: current.refundPayer === "NCM"
          ? {
              pickup: current.ncmReturnPickupCodCharge == null ? null : String(current.ncmReturnPickupCodCharge),
              dropoff: current.ncmReturnDropoffCodCharge == null ? null : String(current.ncmReturnDropoffCodCharge),
            }
          : "UNCHANGED_ZERO",
      },
    });
    await recordSystemAudit(actorContext, {
      action: "CUSTOMER_RETURN_REFUND_AMOUNT_ADJUSTED",
      entityType: "CustomerReturn",
      entityId: returnId,
      beforeState: {
        approvedRefundAmount: String(current.approvedRefundAmount ?? current.totalRefundAmount),
        vatRefunded: current.vatRefunded,
      },
      afterState: {
        approvedRefundAmount: update.approvedRefundAmount.toFixed(2),
        vatRefunded: update.vatRefunded,
        reason: adjustmentReason,
      },
    }, { client: tx });
    const saved = await tx.customerReturn.findUnique({ where: { id: returnId } });
    if (saved && saved.refundPayer !== "NCM") {
      const payable = await tx.accountPayable.findFirst({
        where: { referenceType: "CUSTOMER_REFUND", referenceId: returnId, status: "UNPAID" },
        select: { id: true, paidAmount: true, remainingBalance: true },
      });
      if (
        payable &&
        new Prisma.Decimal(String(payable.paidAmount || 0)).isZero() &&
        new Prisma.Decimal(String(payable.remainingBalance || 0)).greaterThan(0)
      ) {
        await tx.accountPayable.update({
          where: { id: payable.id },
          data: {
            totalAmount: update.approvedRefundAmount,
            remainingBalance: update.approvedRefundAmount,
          },
        });
      }
    }
    return saved;
  }, { isolationLevel: "Serializable" });
};

const exchangeSettlementType = (amount) => (
  amount.isPositive()
    ? "DISTRIBUTOR_COD"
    : amount.isNegative()
      ? "DISTRIBUTOR_PAYABLE"
      : "NOT_APPLICABLE"
);

const assertExchangeNotSettled = async (tx, request) => {
  if (
    request.exchangeJournalEntryId ||
    request.status === "COMPLETED" ||
    request.replacementDeliveredAt ||
    request.replacementStatus === "DELIVERED"
  ) {
    throw fail("An exchange amount cannot be changed after replacement delivery or accounting.", "EXCHANGE_SETTLEMENT_ADJUSTMENT_LOCKED");
  }
  const [cashEvent, exchangeJournal, ncmSettlement] = await Promise.all([
    tx.distributorCashEvent.findFirst({
      where: {
        orderExchangeRequestId: request.id,
        eventType: { in: ["EXCHANGE_UPGRADE_COLLECTION", "EXCHANGE_DOWNGRADE_REFUND"] },
        status: { in: activeCashStatuses },
      },
      select: { id: true },
    }),
    tx.journalEntry.findFirst({
      where: {
        idempotencyKey: {
          in: [
            `ORDER_EXCHANGE:${request.id}`,
            `NCM_EXCHANGE_COD_RECEIVABLE:${request.id}`,
          ],
        },
      },
      select: { id: true },
    }),
    tx.ncmSettlementBatchItem.findFirst({
      where: { exchangeRequestId: request.id },
      select: { id: true },
    }),
  ]);
  if (cashEvent || exchangeJournal || ncmSettlement) {
    throw fail("The exchange already has payment, accounting, or NCM settlement activity and cannot be changed.", "EXCHANGE_SETTLEMENT_ADJUSTMENT_LOCKED");
  }
};

const validateExchangeAdjustmentTarget = (request, amount) => {
  if (request.deliveryRoute === "NCM") {
    const target = decimalAmount(amount, { label: "NCM replacement COD" });
    const settlement = new Prisma.Decimal(String(request.priceDifference ?? 0))
      .plus(String(request.customerExchangeCharge ?? 0))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const maxCod = Prisma.Decimal.max(settlement, 0);
    if (target.greaterThan(maxCod)) {
      throw fail(`NCM replacement COD cannot exceed the approved customer balance of ${maxCod.toFixed(2)}.`, "NCM_EXCHANGE_COD_EXCEEDS_APPROVED_SETTLEMENT");
    }
    return target;
  }
  return validateExchangeSettlementAmount({
    amount,
    priceDifference: request.priceDifference,
    customerExchangeCharge: request.customerExchangeCharge,
  });
};

const getNcmUpdateAttempt = (tx, requestId) => tx.returnExchangeNcmAttempt.findFirst({
  where: { exchangeRequestId: requestId, operation: returnNcmOperation },
  orderBy: { attemptNumber: "desc" },
});

const startNcmCodUpdate = async ({ requestId, amount, reason, adminId, now }) =>
  prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({
      where: { id: requestId },
      include: { order: true },
    });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    const requestedAmount = validateExchangeAdjustmentTarget(request, amount);
    await assertExchangeNotSettled(tx, request);
    if (!activeExchangeStatuses.includes(request.status) || !request.ncmReplacementOrderId) {
      throw fail("An active NCM exchange replacement waybill is required before adjusting its COD.", "NCM_EXCHANGE_COD_NOT_EDITABLE");
    }
    const latestAttempt = await getNcmUpdateAttempt(tx, requestId);
    let previousVerificationStatus = request.ncmReplacementVerificationStatus;
    if (previousVerificationStatus === exchangeNcmUpdateLock) {
      if (!latestAttempt) {
        throw fail("The NCM COD update lock has no attempt record; reconcile the exchange before editing it.", "NCM_EXCHANGE_COD_UPDATE_LOCKED");
      }
      if (
        latestAttempt.result === "STARTED" &&
        now.getTime() - new Date(latestAttempt.startedAt).getTime() < ncmAttemptTimeoutMs
      ) {
        throw fail("An NCM COD update is already in progress. Wait for it to finish before retrying.", "NCM_EXCHANGE_COD_UPDATE_IN_PROGRESS");
      }
      if (
        latestAttempt.result === "UNKNOWN" &&
        now.getTime() - new Date(latestAttempt.startedAt).getTime() < ncmAttemptTimeoutMs
      ) {
        throw fail("The previous NCM COD update is still being reconciled. Wait two minutes before retrying.", "NCM_EXCHANGE_COD_UPDATE_IN_PROGRESS");
      }
      if (!["STARTED", "UNKNOWN"].includes(latestAttempt.result)) {
        throw fail("The prior NCM COD update is unresolved. Reconcile the waybill before making another change.", "NCM_EXCHANGE_COD_UPDATE_LOCKED");
      }
      previousVerificationStatus = latestAttempt.requestJson?.previousVerificationStatus || "PENDING";
      const claimedAttempt = await tx.returnExchangeNcmAttempt.updateMany({
        where: { id: latestAttempt.id, result: latestAttempt.result },
        data: { result: "RETRIED", finishedAt: now },
      });
      if (claimedAttempt.count !== 1) {
        throw fail("Another Admin is already retrying this NCM COD update.", "NCM_EXCHANGE_COD_UPDATE_IN_PROGRESS");
      }
    }
    if (previousVerificationStatus !== "VERIFIED") {
      throw fail("Verify the NCM replacement waybill before adjusting its COD.", "NCM_EXCHANGE_REPLACEMENT_NOT_VERIFIED");
    }

    const maxAttempt = await tx.returnExchangeNcmAttempt.aggregate({
      where: { exchangeRequestId: requestId, operation: returnNcmOperation },
      _max: { attemptNumber: true },
    });
    const attemptNumber = (maxAttempt._max.attemptNumber || 0) + 1;
    const attemptId = randomUUID();
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: {
        id: requestId,
        status: request.status,
        ncmReplacementOrderId: request.ncmReplacementOrderId,
        ncmReplacementVerificationStatus: request.ncmReplacementVerificationStatus,
        replacementDeliveredAt: null,
        OR: [{ replacementStatus: null }, { replacementStatus: { not: "DELIVERED" } }],
      },
      data: { ncmReplacementVerificationStatus: exchangeNcmUpdateLock },
    });
    if (claimed.count !== 1) {
      throw fail("The exchange changed while its NCM COD update was being started. Refresh and retry.", "NCM_EXCHANGE_COD_UPDATE_CONFLICT");
    }
    const attempt = await tx.returnExchangeNcmAttempt.create({
      data: {
        id: attemptId,
        exchangeRequestId: requestId,
        operation: returnNcmOperation,
        idempotencyKey: `EXCHANGE:${requestId}:UPDATE_COD:${attemptNumber}`,
        attemptNumber,
        requestUrl: "/api/v2/vendor/order/redirect",
        requestJson: {
          ncmOrderId: request.ncmReplacementOrderId,
          cod_charge: requestedAmount.toFixed(2),
          previousVerificationStatus,
          reason,
        },
        result: "STARTED",
        startedAt: now,
      },
    });
    await addExchangeEvent(tx, {
      requestId,
      status: request.status,
      adminId,
      reason,
      eventType: "NCM_EXCHANGE_COD_UPDATE_STARTED",
      metadata: {
        attemptId,
        ncmReplacementOrderId: request.ncmReplacementOrderId,
        previousCod: String(request.priceDifferenceCodAmount),
        requestedCod: requestedAmount.toFixed(2),
      },
      idempotencyKey: `EXCHANGE:${requestId}:UPDATE_COD:${attemptNumber}:STARTED`,
    });
    return { request, attempt, requestedAmount, previousVerificationStatus };
  });

const finishNcmCodUpdateFailure = async ({ started, error, reason, adminId, actorContext }) => {
  const isUnknown = error.redirectAttempted === true && error.redirectOutcome !== "REJECTED";
  const result = isUnknown ? "UNKNOWN" : "FAILED";
  const finishedAt = new Date();
  const errorMessage = String(error.message || error).slice(0, 4000);
  await prisma.$transaction(async (tx) => {
    await tx.returnExchangeNcmAttempt.update({
      where: { id: started.attempt.id },
      data: {
        result,
        finishedAt,
        httpStatus: Number.isInteger(Number(error.httpStatus)) ? Number(error.httpStatus) : null,
        responseJson: error.response || null,
        errorCode: error.code || "NCM_EXCHANGE_COD_UPDATE_FAILED",
        errorMessage,
      },
    });
    await tx.orderExchangeRequest.updateMany({
      where: {
        id: started.request.id,
        ncmReplacementVerificationStatus: exchangeNcmUpdateLock,
      },
      data: {
        ncmReplacementVerificationStatus: isUnknown
          ? exchangeNcmUpdateLock
          : started.previousVerificationStatus,
        ...(isUnknown ? { ncmSubmissionError: `NCM_EXCHANGE_COD_UPDATE_UNKNOWN: ${errorMessage}` } : {}),
      },
    });
    await addExchangeEvent(tx, {
      requestId: started.request.id,
      status: started.request.status,
      adminId,
      reason,
      eventType: isUnknown ? "NCM_EXCHANGE_COD_UPDATE_UNKNOWN" : "NCM_EXCHANGE_COD_UPDATE_FAILED",
      metadata: {
        attemptId: started.attempt.id,
        requestedCod: started.requestedAmount.toFixed(2),
        result,
        errorCode: error.code || null,
        errorMessage,
      },
      idempotencyKey: `EXCHANGE:${started.request.id}:UPDATE_COD:${started.attempt.attemptNumber}:${result}`,
    });
    await recordSystemAudit(actorContext, {
      action: isUnknown ? "NCM_EXCHANGE_COD_UPDATE_UNKNOWN" : "NCM_EXCHANGE_COD_UPDATE_FAILED",
      entityType: "OrderExchangeRequest",
      entityId: started.request.id,
      status: isUnknown ? "UNKNOWN" : "FAILED",
      failureReason: errorMessage,
      beforeState: { priceDifferenceCodAmount: String(started.request.priceDifferenceCodAmount) },
      afterState: { requestedCod: started.requestedAmount.toFixed(2), result },
    }, { client: tx });
  });
};

const reconcileNcmCodUpdateFromLabel = async ({
  request,
  attempt,
  requestedAmount,
  expectedRecipient,
  reason,
  adminId,
  actorContext,
  statusError,
}) => {
  if (!attempt || !["STARTED", "UNKNOWN"].includes(attempt.result)) {
    throw statusError;
  }
  const attemptAgeMs = Date.now() - new Date(attempt.startedAt).getTime();
  if (attemptAgeMs < ncmAttemptTimeoutMs) {
    throw fail("The previous NCM COD update is still being reconciled. Wait two minutes before retrying.", "NCM_EXCHANGE_COD_UPDATE_IN_PROGRESS");
  }
  const attemptedAmount = decimalAmount(attempt.requestJson?.cod_charge, { label: "Previous NCM replacement COD" });
  if (!attemptedAmount.equals(requestedAmount)) {
    throw fail(
      `The waybill is already dispatched. Re-submit the previous attempted COD of ${attemptedAmount.toFixed(2)} only to reconcile its carrier label.`,
      "NCM_EXCHANGE_COD_UPDATE_LOCKED",
    );
  }
  const previousVerificationStatus = attempt.requestJson?.previousVerificationStatus;
  if (previousVerificationStatus !== "VERIFIED") {
    throw fail("The prior replacement verification state is unavailable; reconcile the exchange manually.", "NCM_EXCHANGE_COD_UPDATE_LOCKED");
  }

  const { cod } = await readNcmExchangeReplacementCod({
    ncmOrderId: request.ncmReplacementOrderId,
    expectedRecipient,
  });
  const actualCod = decimalAmount(cod, { label: "Carrier-verified replacement COD" });
  validateExchangeAdjustmentTarget(request, actualCod.toFixed(2));

  return prisma.$transaction(async (tx) => {
    const current = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    if (!current) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    await assertExchangeNotSettled(tx, current);
    if (
      current.ncmReplacementVerificationStatus !== exchangeNcmUpdateLock ||
      !activeExchangeStatuses.includes(current.status)
    ) {
      throw fail("The exchange changed while its NCM COD update was being reconciled.", "NCM_EXCHANGE_COD_UPDATE_CONFLICT");
    }

    const changed = await tx.orderExchangeRequest.updateMany({
      where: {
        id: current.id,
        ncmReplacementVerificationStatus: exchangeNcmUpdateLock,
        status: { in: activeExchangeStatuses },
      },
      data: {
        priceDifferenceCodAmount: actualCod,
        ncmReplacementVerificationStatus: previousVerificationStatus,
        ncmSubmissionError: null,
      },
    });
    if (changed.count !== 1) {
      throw fail("The exchange changed while its NCM COD update was being reconciled.", "NCM_EXCHANGE_COD_UPDATE_CONFLICT");
    }

    const reconciliation = {
      reconciledFromLabel: true,
      attemptedCod: attemptedAmount.toFixed(2),
      verifiedCod: actualCod.toFixed(2),
      dispatchedStatus: statusError.message,
    };
    await tx.returnExchangeNcmAttempt.update({
      where: { id: attempt.id },
      data: {
        result: "RECONCILED",
        finishedAt: new Date(),
        responseJson: reconciliation,
        errorCode: actualCod.equals(attemptedAmount) ? null : "NCM_COD_UPDATE_TARGET_NOT_APPLIED",
        errorMessage: actualCod.equals(attemptedAmount)
          ? null
          : `The carrier label shows COD ${actualCod.toFixed(2)} rather than the attempted ${attemptedAmount.toFixed(2)}; the verified carrier amount was recorded.`,
      },
    });
    await addExchangeEvent(tx, {
      requestId: current.id,
      status: current.status,
      adminId,
      reason,
      eventType: "NCM_EXCHANGE_COD_UPDATE_RECONCILED",
      metadata: {
        attemptId: attempt.id,
        previousCod: String(current.priceDifferenceCodAmount),
        attemptedCod: attemptedAmount.toFixed(2),
        verifiedCod: actualCod.toFixed(2),
      },
      idempotencyKey: `EXCHANGE:${current.id}:UPDATE_COD:${attempt.attemptNumber}:RECONCILED`,
    });
    await recordSystemAudit(actorContext, {
      action: "NCM_EXCHANGE_COD_UPDATE_RECONCILED",
      entityType: "OrderExchangeRequest",
      entityId: current.id,
      beforeState: { priceDifferenceCodAmount: String(current.priceDifferenceCodAmount) },
      afterState: {
        priceDifferenceCodAmount: actualCod.toFixed(2),
        attemptedCod: attemptedAmount.toFixed(2),
        reason,
      },
    }, { client: tx });
    return tx.orderExchangeRequest.findUnique({ where: { id: current.id } });
  });
};

const updateNcmExchangeCod = async ({ requestId, amount, reason, adminId, actorContext }) => {
  const request = await prisma.orderExchangeRequest.findUnique({
    where: { id: requestId },
    include: { order: true },
  });
  if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
  const requestedAmount = validateExchangeAdjustmentTarget(request, amount);
  await assertExchangeNotSettled(prisma, request);
  if (!activeExchangeStatuses.includes(request.status) || !request.ncmReplacementOrderId) {
    throw fail("An active NCM exchange replacement waybill is required before adjusting its COD.", "NCM_EXCHANGE_COD_NOT_EDITABLE");
  }
  if (
    request.ncmReplacementVerificationStatus !== "VERIFIED" &&
    request.ncmReplacementVerificationStatus !== exchangeNcmUpdateLock
  ) {
    throw fail("Verify the NCM replacement waybill before adjusting its COD.", "NCM_EXCHANGE_REPLACEMENT_NOT_VERIFIED");
  }

  const expectedRecipient = getNcmCustomerRecipient(request.order);
  const reasonValue = reasonText(reason);
  let latestAttempt = null;
  if (request.ncmReplacementVerificationStatus === exchangeNcmUpdateLock) {
    latestAttempt = await prisma.returnExchangeNcmAttempt.findFirst({
      where: { exchangeRequestId: requestId, operation: returnNcmOperation },
      orderBy: { attemptNumber: "desc" },
    });
  }
  try {
    await verifyNcmCodReceiptWindow({ ncmOrderId: request.ncmReplacementOrderId });
  } catch (error) {
    if (
      error.code === "NCM_COD_RECEIPT_LOCKED" &&
      request.ncmReplacementVerificationStatus === exchangeNcmUpdateLock
    ) {
      return reconcileNcmCodUpdateFromLabel({
        request,
        attempt: latestAttempt,
        requestedAmount,
        expectedRecipient,
        reason: reasonValue,
        adminId,
        actorContext,
        statusError: error,
      });
    }
    throw error;
  }
  const started = await startNcmCodUpdate({
    requestId,
    amount: requestedAmount.toFixed(2),
    reason: reasonValue,
    adminId,
    now: new Date(),
  });
  let carrierResult;
  try {
    carrierResult = await ensureNcmExchangeReplacementCod({
      ncmOrderId: started.request.ncmReplacementOrderId,
      expectedCod: started.requestedAmount.toFixed(2),
      expectedRecipient,
    });
  } catch (error) {
    await finishNcmCodUpdateFailure({ started, error, reason: reasonValue, adminId, actorContext });
    throw error;
  }

  const finalized = await prisma.$transaction(async (tx) => {
    const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    if (
      !current ||
      current.ncmReplacementVerificationStatus !== exchangeNcmUpdateLock ||
      current.replacementDeliveredAt ||
      current.replacementStatus === "DELIVERED" ||
      current.status === "COMPLETED"
    ) {
      const errorMessage = "The NCM waybill changed state after the carrier COD update; reconcile it before continuing.";
      await tx.returnExchangeNcmAttempt.update({
        where: { id: started.attempt.id },
        data: {
          result: "UNKNOWN",
          finishedAt: new Date(),
          responseJson: { verifiedCod: carrierResult.verifiedLabel?.cod_charge ?? null },
          errorCode: "NCM_EXCHANGE_COD_UPDATE_CONFLICT",
          errorMessage,
        },
      });
      await addExchangeEvent(tx, {
        requestId,
        status: current?.status || started.request.status,
        adminId,
        reason: reasonValue,
        eventType: "NCM_EXCHANGE_COD_UPDATE_UNKNOWN",
        metadata: { attemptId: started.attempt.id, requestedCod: started.requestedAmount.toFixed(2), errorMessage },
        idempotencyKey: `EXCHANGE:${requestId}:UPDATE_COD:${started.attempt.attemptNumber}:CONFLICT`,
      });
      return { conflict: true };
    }

    const changed = await tx.orderExchangeRequest.updateMany({
      where: {
        id: requestId,
        ncmReplacementVerificationStatus: exchangeNcmUpdateLock,
        replacementDeliveredAt: null,
        OR: [{ replacementStatus: null }, { replacementStatus: { not: "DELIVERED" } }],
        status: { in: activeExchangeStatuses },
      },
      data: {
        priceDifferenceCodAmount: started.requestedAmount,
        ncmReplacementVerificationStatus: started.previousVerificationStatus,
        ncmSubmissionError: null,
      },
    });
    if (changed.count !== 1) {
      const errorMessage = "The exchange changed while the verified NCM COD update was being saved.";
      await tx.returnExchangeNcmAttempt.update({
        where: { id: started.attempt.id },
        data: {
          result: "UNKNOWN",
          finishedAt: new Date(),
          responseJson: { verifiedCod: carrierResult.verifiedLabel?.cod_charge ?? null },
          errorCode: "NCM_EXCHANGE_COD_UPDATE_CONFLICT",
          errorMessage,
        },
      });
      return { conflict: true };
    }
    await tx.returnExchangeNcmAttempt.update({
      where: { id: started.attempt.id },
      data: {
        result: "SUCCEEDED",
        finishedAt: new Date(),
        httpStatus: carrierResult.httpStatus || 200,
        responseJson: {
          skipped: Boolean(carrierResult.skipped),
          verifiedCod: carrierResult.verifiedLabel?.cod_charge ?? null,
        },
      },
    });
    await addExchangeEvent(tx, {
      requestId,
      status: current.status,
      adminId,
      reason: reasonValue,
      eventType: "NCM_EXCHANGE_COD_UPDATED",
      metadata: {
        attemptId: started.attempt.id,
        ncmReplacementOrderId: started.request.ncmReplacementOrderId,
        previousCod: String(current.priceDifferenceCodAmount),
        updatedCod: started.requestedAmount.toFixed(2),
      },
      idempotencyKey: `EXCHANGE:${requestId}:UPDATE_COD:${started.attempt.attemptNumber}:SUCCEEDED`,
    });
    await recordSystemAudit(actorContext, {
      action: "NCM_EXCHANGE_COD_UPDATED",
      entityType: "OrderExchangeRequest",
      entityId: requestId,
      beforeState: { priceDifferenceCodAmount: String(current.priceDifferenceCodAmount) },
      afterState: { priceDifferenceCodAmount: started.requestedAmount.toFixed(2), reason: reasonValue },
    }, { client: tx });
    return { request: await tx.orderExchangeRequest.findUnique({ where: { id: requestId } }) };
  });
  if (finalized.conflict) {
    throw fail("The carrier COD was updated but the exchange changed before it could be saved. Reconcile the NCM waybill before further changes.", "NCM_EXCHANGE_COD_UPDATE_CONFLICT", 409);
  }
  return finalized.request;
};

const updateDistributorExchangeSettlement = async ({ requestId, amount, reason, adminId, actorContext }) =>
  prisma.$transaction(async (tx) => {
    const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    if (!current) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (current.deliveryRoute !== "DISTRIBUTOR" || !activeExchangeStatuses.includes(current.status)) {
      throw fail("Only an active distributor self-delivery exchange can have its settlement adjusted.", "EXCHANGE_SETTLEMENT_NOT_EDITABLE");
    }
    await assertExchangeNotSettled(tx, current);
    const requestedAmount = validateExchangeAdjustmentTarget(current, amount);
    const beforeAmount = getExchangeCustomerSettlementAmount(current);
    if (beforeAmount.equals(requestedAmount)) return current;

    const updatedCount = await tx.orderExchangeRequest.updateMany({
      where: {
        id: requestId,
        status: current.status,
        deliveryRoute: "DISTRIBUTOR",
        replacementDeliveredAt: null,
        exchangeJournalEntryId: null,
        customerSettlementAmountOverride: current.customerSettlementAmountOverride,
      },
      data: {
        customerSettlementAmountOverride: requestedAmount,
        priceDifferenceSettlement: exchangeSettlementType(requestedAmount),
      },
    });
    if (updatedCount.count !== 1) {
      throw fail("The exchange changed while its settlement amount was being adjusted. Refresh and retry.", "EXCHANGE_SETTLEMENT_ADJUSTMENT_CONFLICT");
    }
    const reasonValue = reasonText(reason);
    await addExchangeEvent(tx, {
      requestId,
      status: current.status,
      adminId,
      reason: reasonValue,
      eventType: "DISTRIBUTOR_EXCHANGE_SETTLEMENT_ADJUSTED",
      metadata: {
        previousAmount: beforeAmount.toFixed(2),
        updatedAmount: requestedAmount.toFixed(2),
      },
      idempotencyKey: `EXCHANGE:${requestId}:DISTRIBUTOR_SETTLEMENT:${randomUUID()}`,
    });
    await recordSystemAudit(actorContext, {
      action: "DISTRIBUTOR_EXCHANGE_SETTLEMENT_ADJUSTED",
      entityType: "OrderExchangeRequest",
      entityId: requestId,
      beforeState: { customerSettlementAmount: beforeAmount.toFixed(2) },
      afterState: { customerSettlementAmount: requestedAmount.toFixed(2), reason: reasonValue },
    }, { client: tx });
    return tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
  });

export const updateCustomerExchangeSettlementAmount = async ({
  requestId,
  amount,
  reason,
  adminId,
  actorContext,
}) => {
  if (!requestId || !adminId) throw fail("An exchange and Admin identity are required.", "EXCHANGE_SETTLEMENT_INPUT_INVALID");
  const reasonValue = reasonText(reason);
  const request = await prisma.orderExchangeRequest.findUnique({
    where: { id: requestId },
    select: { id: true, deliveryRoute: true },
  });
  if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
  if (request.deliveryRoute === "NCM") {
    return updateNcmExchangeCod({ requestId, amount, reason: reasonValue, adminId, actorContext });
  }
  return updateDistributorExchangeSettlement({
    requestId,
    amount,
    reason: reasonValue,
    adminId,
    actorContext,
  });
};
