import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { postDistributorCustomerRefundAccounting } from "./accountingPostingEngine.js";
import {
  reverseDistributorCommissionEarnings,
  reverseDistributorCounterSaleEarning,
} from "./distributorServiceEarningService.js";
import { recordSystemAudit } from "./auditService.js";
import { isDistributorHubSale } from "./distributorHubSaleReturnPolicy.js";

const fail = (message, statusCode = 400, code = "DISTRIBUTOR_RETURN_REFUND_ERROR") => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const parseAmount = (value) => {
  if ((typeof value !== "number" && typeof value !== "string") || !/^\d{1,18}(?:\.\d{1,2})?$/.test(String(value).trim())) {
    throw fail("Refund amount must be positive with no more than two decimal places.", 400, "INVALID_REFUND_AMOUNT");
  }
  const amount = new Prisma.Decimal(String(value).trim());
  if (!amount.isFinite() || amount.lessThanOrEqualTo(0)) {
    throw fail("Refund amount must be greater than zero.", 400, "INVALID_REFUND_AMOUNT");
  }
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const text = (value, label, maxLength, required = false) => {
  if (typeof value !== "string" && value !== null && value !== undefined) {
    throw fail(`${label} must be text.`, 400, "INVALID_REFUND_INPUT");
  }
  const result = String(value || "").trim();
  if (required && !result) throw fail(`${label} is required.`, 400, "INVALID_REFUND_INPUT");
  if (result.length > maxLength) throw fail(`${label} must be ${maxLength} characters or fewer.`, 400, "INVALID_REFUND_INPUT");
  return result || null;
};

const validatePaymentMethod = (value) => {
  const method = String(value || "").trim().toUpperCase();
  if (!["CASH", "BANK_TRANSFER", "MOBILE_WALLET", "CARD"].includes(method)) {
    throw fail("Select a valid customer refund payment method.", 400, "INVALID_REFUND_PAYMENT_METHOD");
  }
  return method;
};

const calculateRefundVat = (returnRecord, refundAmount) => {
  const recordedVatRate = returnRecord.refundPolicySnapshot?.vatRatePercent;
  if (recordedVatRate === undefined || recordedVatRate === null || recordedVatRate === "") {
    throw fail("The original return tax-rate snapshot is missing; VAT refund cannot be inferred.", 409, "RETURN_REFUND_TAX_SNAPSHOT_REQUIRED");
  }
  const vatRate = new Prisma.Decimal(String(recordedVatRate));
  if (!vatRate.isFinite() || vatRate.isNegative() || vatRate.greaterThan(100)) {
    throw fail("The approved return has an invalid VAT rate.", 409, "RETURN_REFUND_POLICY_INVALID");
  }
  return refundAmount.minus(
    refundAmount.div(new Prisma.Decimal(1).plus(vatRate.div(100)))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
  ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const addReturnEvent = (tx, { returnId, eventType, fromStatus, toStatus, actorId, actorRole, reason, metadata, idempotencyKey }) =>
  tx.customerReturnEvent.create({
    data: {
      customerReturnId: returnId,
      eventType,
      fromStatus,
      toStatus,
      actorId: actorId || null,
      actorRole,
      reason: reason || null,
      metadata,
      idempotencyKey,
    },
  });

export const requestDistributorRefundAdjustment = async ({
  distributorId,
  returnId,
  amount,
  reason,
  idempotencyKey,
  recordedByAccountId = null,
  actorContext = {},
  client = prisma,
} = {}) => {
  if (!distributorId || !returnId) throw fail("Distributor and return IDs are required.");
  const proposedAmount = parseAmount(amount);
  const adjustmentReason = text(reason, "Refund adjustment reason", 2000, true);
  if (adjustmentReason.length < 5) {
    throw fail("Refund adjustment reason must be at least five characters.", 400, "REFUND_ADJUSTMENT_REASON_REQUIRED");
  }
  const key = text(idempotencyKey, "Idempotency key", 100, true);
  const eventKey = `RETURN:${returnId}:DISTRIBUTOR_REFUND_ADJUSTMENT:${key}`;

  return client.$transaction(async (tx) => {
    const replay = await tx.customerReturnEvent.findUnique({ where: { idempotencyKey: eventKey } });
    if (replay) {
      const metadata = replay.metadata || {};
      if (
        replay.customerReturnId !== returnId ||
        metadata.distributorId !== distributorId ||
        !new Prisma.Decimal(String(metadata.proposedAmount)).equals(proposedAmount) ||
        metadata.adjustmentReason !== adjustmentReason
      ) {
        throw fail("This idempotency key was already used for different refund adjustment details.", 409, "IDEMPOTENCY_KEY_REUSED");
      }
      return { success: true, request: replay, isReplay: true };
    }

    const returnRecord = await tx.customerReturn.findFirst({
      where: {
        id: returnId,
        distributorId,
        deliveryRoute: "DISTRIBUTOR",
        refundPayer: "DISTRIBUTOR",
        lifecycleStatus: "REFUND_PENDING",
        refundStatus: "PENDING",
      },
    });
    if (!returnRecord?.approvedAt || !returnRecord?.inspectedAt || !returnRecord?.refundPolicySnapshot) {
      throw fail("Only an approved and inspected distributor-funded return can request an adjustment.", 409, "RETURN_REFUND_NOT_READY");
    }
    if (returnRecord.orderId) {
      const order = await tx.order.findUnique({
        where: { id: returnRecord.orderId },
        select: { orderType: true, directOrderType: true },
      });
      if (isDistributorHubSale(order)) {
        throw fail("Hub-sale refunds are fixed by the approved return policy and cannot be adjusted after the goods are received.", 409, "HUB_SALE_REFUND_ADJUSTMENT_BLOCKED");
      }
    }
    const approvedAmount = new Prisma.Decimal(String(returnRecord.approvedRefundAmount || 0)).toDecimalPlaces(2);
    const returnValue = new Prisma.Decimal(String(returnRecord.totalRefundAmount || 0)).toDecimalPlaces(2);
    if (proposedAmount.greaterThan(returnValue)) {
      throw fail(`Refund cannot exceed the returned product value of NPR ${returnValue.toFixed(2)}.`, 400, "REFUND_AMOUNT_EXCEEDS_RETURN_VALUE");
    }
    if (proposedAmount.equals(approvedAmount)) {
      throw fail("The proposed refund matches the already approved amount; no adjustment is needed.", 400, "REFUND_ADJUSTMENT_NOT_REQUIRED");
    }

    const claimed = await tx.customerReturn.updateMany({
      where: {
        id: returnId,
        distributorId,
        refundPayer: "DISTRIBUTOR",
        lifecycleStatus: "REFUND_PENDING",
        refundStatus: "PENDING",
      },
      data: { lifecycleStatus: "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW" },
    });
    if (claimed.count !== 1) throw fail("This return changed while the adjustment was being requested.", 409, "RETURN_REFUND_CONFLICT");

    const request = await addReturnEvent(tx, {
      returnId,
      eventType: "DISTRIBUTOR_REFUND_ADJUSTMENT_REQUESTED",
      fromStatus: "REFUND_PENDING",
      toStatus: "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW",
      actorId: recordedByAccountId,
      actorRole: "DISTRIBUTOR",
      reason: adjustmentReason,
      metadata: {
        distributorId,
        previousApprovedAmount: approvedAmount.toFixed(2),
        proposedAmount: proposedAmount.toFixed(2),
        adjustmentReason,
      },
      idempotencyKey: eventKey,
    });
    await recordSystemAudit({
      ...actorContext,
      actorId: recordedByAccountId,
      actorRole: "DISTRIBUTOR",
      portalSource: "DISTRIBUTOR",
    }, {
      action: "DISTRIBUTOR_CUSTOMER_REFUND_ADJUSTMENT_REQUESTED",
      entityType: "CustomerReturn",
      entityId: returnId,
      beforeState: { lifecycleStatus: "REFUND_PENDING", approvedRefundAmount: approvedAmount.toFixed(2) },
      afterState: {
        lifecycleStatus: "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW",
        proposedRefundAmount: proposedAmount.toFixed(2),
        adjustmentReason,
      },
    }, { client: tx });
    return { success: true, request, isReplay: false };
  }, { isolationLevel: "Serializable" });
};

export const reviewDistributorRefundAdjustment = async ({
  returnId,
  decision,
  reviewNotes,
  reviewerAccountId = null,
  actorContext = {},
  client = prisma,
  now = new Date(),
} = {}) => {
  if (!returnId) throw fail("Return ID is required.");
  const normalizedDecision = String(decision || "").trim().toUpperCase();
  if (!["APPROVE", "REJECT"].includes(normalizedDecision)) {
    throw fail("Decision must be APPROVE or REJECT.", 400, "INVALID_REFUND_ADJUSTMENT_DECISION");
  }
  const notes = text(reviewNotes, "Admin review notes", 2000, true);
  if (notes.length < 3) throw fail("Admin review notes must be at least three characters.", 400, "REFUND_ADJUSTMENT_REVIEW_NOTES_REQUIRED");

  return client.$transaction(async (tx) => {
    const returnRecord = await tx.customerReturn.findFirst({
      where: {
        id: returnId,
        deliveryRoute: "DISTRIBUTOR",
        refundPayer: "DISTRIBUTOR",
        lifecycleStatus: "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW",
        refundStatus: "PENDING",
      },
    });
    if (!returnRecord) throw fail("This distributor refund adjustment is not awaiting Admin review.", 409, "REFUND_ADJUSTMENT_NOT_PENDING");
    const request = await tx.customerReturnEvent.findFirst({
      where: { customerReturnId: returnId, eventType: "DISTRIBUTOR_REFUND_ADJUSTMENT_REQUESTED" },
      orderBy: { occurredAt: "desc" },
    });
    if (!request) throw fail("The distributor refund adjustment request was not found.", 404, "REFUND_ADJUSTMENT_NOT_FOUND");
    const proposedAmount = new Prisma.Decimal(String(request.metadata?.proposedAmount || 0)).toDecimalPlaces(2);
    const previousApprovedAmount = new Prisma.Decimal(String(request.metadata?.previousApprovedAmount || 0)).toDecimalPlaces(2);
    const currentApprovedAmount = new Prisma.Decimal(String(returnRecord.approvedRefundAmount || 0)).toDecimalPlaces(2);
    if (
      !proposedAmount.isFinite() || !proposedAmount.greaterThan(0) ||
      !previousApprovedAmount.equals(currentApprovedAmount) ||
      proposedAmount.greaterThan(new Prisma.Decimal(String(returnRecord.totalRefundAmount || 0)))
    ) {
      throw fail("The requested adjustment no longer matches the verified return amount. Refresh and review again.", 409, "REFUND_ADJUSTMENT_STALE");
    }

    const refundVat = normalizedDecision === "APPROVE"
      ? calculateRefundVat(returnRecord, proposedAmount)
      : null;
    const updated = await tx.customerReturn.updateMany({
      where: {
        id: returnId,
        refundPayer: "DISTRIBUTOR",
        lifecycleStatus: "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW",
        refundStatus: "PENDING",
      },
      data: {
        lifecycleStatus: "REFUND_PENDING",
        ...(normalizedDecision === "APPROVE"
          ? { approvedRefundAmount: proposedAmount, vatRefunded: refundVat.toNumber() }
          : {}),
      },
    });
    if (updated.count !== 1) throw fail("Refund adjustment review changed concurrently.", 409, "RETURN_REFUND_CONFLICT");

    const eventType = normalizedDecision === "APPROVE"
      ? "DISTRIBUTOR_REFUND_ADJUSTMENT_APPROVED"
      : "DISTRIBUTOR_REFUND_ADJUSTMENT_REJECTED";
    await addReturnEvent(tx, {
      returnId,
      eventType,
      fromStatus: "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW",
      toStatus: "REFUND_PENDING",
      actorId: reviewerAccountId,
      actorRole: "ADMIN",
      reason: notes,
      metadata: {
        adjustmentRequestEventId: request.id,
        previousApprovedAmount: currentApprovedAmount.toFixed(2),
        proposedAmount: proposedAmount.toFixed(2),
        approvedAmount: normalizedDecision === "APPROVE" ? proposedAmount.toFixed(2) : currentApprovedAmount.toFixed(2),
      },
      idempotencyKey: `RETURN:${returnId}:REFUND_ADJUSTMENT_REVIEW:${request.id}`,
    });
    const auditDecision = normalizedDecision === "APPROVE" ? "APPROVED" : "REJECTED";
    await recordSystemAudit({
      ...actorContext,
      actorId: reviewerAccountId,
      actorRole: "ADMIN",
      portalSource: "ADMIN",
    }, {
      action: `DISTRIBUTOR_CUSTOMER_REFUND_ADJUSTMENT_${auditDecision}`,
      entityType: "CustomerReturn",
      entityId: returnId,
      beforeState: {
        lifecycleStatus: returnRecord.lifecycleStatus,
        approvedRefundAmount: currentApprovedAmount.toFixed(2),
      },
      afterState: {
        lifecycleStatus: "REFUND_PENDING",
        decision: auditDecision,
        approvedRefundAmount: normalizedDecision === "APPROVE" ? proposedAmount.toFixed(2) : currentApprovedAmount.toFixed(2),
        reviewNotes: notes,
      },
    }, { client: tx });
    return {
      success: true,
      decision: normalizedDecision === "APPROVE" ? "APPROVED" : "REJECTED",
      approvedRefundAmount: normalizedDecision === "APPROVE" ? proposedAmount.toFixed(2) : currentApprovedAmount.toFixed(2),
      isReplay: false,
    };
  }, { isolationLevel: "Serializable" });
};

export const submitDistributorCustomerRefund = async ({
  distributorId,
  returnId,
  amount,
  adjustmentReason,
  paymentMethod,
  externalReference,
  evidenceUrl,
  idempotencyKey,
  recordedByAccountId = null,
  client = prisma,
  now = new Date(),
} = {}) => {
  if (!distributorId || !returnId) throw fail("Distributor and return IDs are required.");
  const decAmount = parseAmount(amount);
  const reason = text(adjustmentReason, "Refund amount change reason", 2000);
  const method = validatePaymentMethod(paymentMethod);
  const reference = text(externalReference, "Payment reference", 191);
  const evidence = text(evidenceUrl, "Payment evidence URL", 2000, true);
  if (!/^https:\/\//i.test(evidence)) {
    throw fail("Payment evidence must use a secure HTTPS URL.", 400, "INVALID_REFUND_EVIDENCE");
  }
  if (method !== "CASH" && !reference) {
    throw fail("A transaction reference is required for non-cash refunds.", 400, "REFUND_REFERENCE_REQUIRED");
  }
  const key = text(idempotencyKey, "Idempotency key", 150, true);

  try {
    return await client.$transaction(async (tx) => {
      const replay = await tx.distributorCashEvent.findUnique({ where: { idempotencyKey: key } });
      if (replay) {
        if (
          replay.distributorId !== distributorId ||
          replay.customerReturnId !== returnId ||
          !new Prisma.Decimal(String(replay.amount)).equals(decAmount) ||
          replay.notes !== reason ||
          replay.paymentMethod !== method ||
          replay.externalReference !== reference ||
          replay.evidenceUrl !== evidence
        ) {
          throw fail("This idempotency key was already used for different refund details.", 409, "IDEMPOTENCY_KEY_REUSED");
        }
        return { success: true, cashEvent: replay, isReplay: true };
      }

      const pendingEvent = await tx.distributorCashEvent.findFirst({
        where: {
          customerReturnId: returnId,
          eventType: "CUSTOMER_REFUND",
          status: { in: ["PENDING_VERIFICATION", "POSTED"] },
        },
        select: { id: true },
      });
      if (pendingEvent) throw fail("A customer refund is already awaiting Admin review or has been completed.", 409, "REFUND_ALREADY_SUBMITTED");

      const returnRecord = await tx.customerReturn.findFirst({
        where: {
          id: returnId,
          distributorId,
          deliveryRoute: "DISTRIBUTOR",
          refundPayer: "DISTRIBUTOR",
          lifecycleStatus: "REFUND_PENDING",
          refundStatus: "PENDING",
        },
      });
      if (!returnRecord) {
        throw fail("This distributor return is not approved and inspected for refund.", 409, "RETURN_REFUND_NOT_READY");
      }
      if (!returnRecord.inspectedAt || !returnRecord.approvedAt || !returnRecord.approvedRefundAmount || !returnRecord.refundPolicySnapshot) {
        throw fail("Admin approval, inspection, and a refund-policy snapshot are required.", 409, "RETURN_REFUND_NOT_READY");
      }
      const approvedAmount = new Prisma.Decimal(String(returnRecord.approvedRefundAmount)).toDecimalPlaces(2);
      const returnValue = new Prisma.Decimal(String(returnRecord.totalRefundAmount || 0)).toDecimalPlaces(2);
      if (decAmount.greaterThan(returnValue)) {
        throw fail(`Refund cannot exceed the returned product value of NPR ${returnValue.toFixed(2)}.`, 400, "REFUND_AMOUNT_EXCEEDS_RETURN_VALUE");
      }
      if (!decAmount.equals(approvedAmount) || reason) {
        throw fail(
          "Payment must equal the Admin-approved refund amount. Request and receive approval for an adjustment before paying the customer.",
          409,
          "REFUND_AMOUNT_REQUIRES_ADMIN_APPROVAL",
        );
      }

      const claimed = await tx.customerReturn.updateMany({
        where: { id: returnId, distributorId, lifecycleStatus: "REFUND_PENDING", refundStatus: "PENDING" },
        data: { lifecycleStatus: "DISTRIBUTOR_REFUND_REVIEW", refundStatus: "PROCESSING" },
      });
      if (claimed.count !== 1) throw fail("Return refund status changed concurrently.", 409, "RETURN_REFUND_CONFLICT");

      const cashEvent = await tx.distributorCashEvent.create({
        data: {
          distributorId,
          customerReturnId: returnId,
          eventType: "CUSTOMER_REFUND",
          amount: decAmount,
          status: "PENDING_VERIFICATION",
          paymentMethod: method,
          externalReference: reference,
          evidenceUrl: evidence,
          idempotencyKey: key,
          occurredAt: now,
          recordedByAccountId,
          notes: reason,
        },
      });
      await addReturnEvent(tx, {
        returnId,
        eventType: "DISTRIBUTOR_REFUND_SUBMITTED",
        fromStatus: "REFUND_PENDING",
        toStatus: "DISTRIBUTOR_REFUND_REVIEW",
        actorId: recordedByAccountId,
        actorRole: "DISTRIBUTOR",
        reason: reason || reference,
        metadata: {
          cashEventId: cashEvent.id,
          approvedAmount: approvedAmount.toFixed(2),
          amount: decAmount.toFixed(2),
          amountChanged: !decAmount.equals(approvedAmount),
          adjustmentReason: reason,
          paymentMethod: method,
        },
        idempotencyKey: `RETURN:${returnId}:DISTRIBUTOR_REFUND:${key}`,
      });
      await recordSystemAudit({
        actorId: recordedByAccountId,
        actorRole: "DISTRIBUTOR",
        portalSource: "DISTRIBUTOR",
      }, {
        action: "DISTRIBUTOR_CUSTOMER_REFUND_SUBMITTED",
        entityType: "CustomerReturn",
        entityId: returnId,
        afterState: {
          cashEventId: cashEvent.id,
          approvedAmount: approvedAmount.toFixed(2),
          amount: decAmount.toFixed(2),
          adjustmentReason: reason,
          paymentMethod: method,
        },
      }, { client: tx });
      return { success: true, cashEvent, isReplay: false };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error?.code === "P2002") {
      const replay = await client.distributorCashEvent.findUnique({ where: { idempotencyKey: key } });
      if (replay) {
        if (
          replay.distributorId !== distributorId ||
          replay.customerReturnId !== returnId ||
          !new Prisma.Decimal(String(replay.amount)).equals(decAmount) ||
          replay.notes !== reason ||
          replay.paymentMethod !== method ||
          replay.externalReference !== reference ||
          replay.evidenceUrl !== evidence
        ) {
          throw fail("This idempotency key was already used for different refund details.", 409, "IDEMPOTENCY_KEY_REUSED");
        }
        return { success: true, cashEvent: replay, isReplay: true };
      }
    }
    if (error?.code === "P2034") {
      throw fail("Another refund update changed this return. Refresh and retry.", 409, "RETURN_REFUND_CONFLICT");
    }
    throw error;
  }
};

export const reviewDistributorCustomerRefund = async ({
  distributorId,
  returnId,
  decision,
  reviewNotes = null,
  reviewerAccountId = null,
  actorContext = {},
  client = prisma,
  postRefundAccounting = postDistributorCustomerRefundAccounting,
  reverseCounterSaleEarning = reverseDistributorCounterSaleEarning,
  reverseCommissionEarnings = reverseDistributorCommissionEarnings,
  now = new Date(),
} = {}) => {
  if (!distributorId || !returnId) throw fail("Distributor and return IDs are required.");
  const normalizedDecision = String(decision || "").trim().toUpperCase();
  if (!["VERIFY", "REJECT"].includes(normalizedDecision)) {
    throw fail("Decision must be VERIFY or REJECT.", 400, "INVALID_REFUND_REVIEW_DECISION");
  }
  const notes = text(reviewNotes, "Review notes", 2000);

  try {
    return await client.$transaction(async (tx) => {
      const returnRecord = await tx.customerReturn.findFirst({
        where: {
          id: returnId,
          distributorId,
          deliveryRoute: "DISTRIBUTOR",
        },
      });
      if (!returnRecord) throw fail("This distributor return was not found.", 404, "RETURN_NOT_FOUND");
      if (returnRecord.refundPayer !== "DISTRIBUTOR") {
        throw fail("This return is Admin-funded; distributor refund evidence is not permitted.", 409, "REFUND_PAYER_MISMATCH");
      }
      if (normalizedDecision === "VERIFY" && returnRecord.lifecycleStatus === "REFUNDED" && returnRecord.refundStatus === "COMPLETED") {
        const verifiedEvent = await tx.distributorCashEvent.findFirst({
          where: {
            customerReturnId: returnId,
            distributorId,
            eventType: "CUSTOMER_REFUND",
            status: "POSTED",
          },
        });
        if (verifiedEvent) {
          return {
            success: true,
            decision: "VERIFIED",
            accountingDocumentId: verifiedEvent.accountingDocumentId,
            journalEntryId: verifiedEvent.journalEntryId,
            isReplay: true,
          };
        }
      }
      if (returnRecord.lifecycleStatus !== "DISTRIBUTOR_REFUND_REVIEW" || returnRecord.refundStatus !== "PROCESSING") {
        throw fail("This return is not awaiting distributor refund review.", 409, "RETURN_REFUND_NOT_PENDING");
      }
      const event = await tx.distributorCashEvent.findFirst({
        where: {
          customerReturnId: returnId,
          distributorId,
          eventType: "CUSTOMER_REFUND",
          status: "PENDING_VERIFICATION",
        },
      });
      if (!event) throw fail("Refund payment evidence was not found.", 404, "REFUND_EVIDENCE_NOT_FOUND");
      const eventNotes = [
        event.notes ? `Distributor adjustment reason: ${event.notes}` : null,
        notes ? `Admin review: ${notes}` : null,
      ].filter(Boolean).join("\n") || null;
      const approvedAmount = new Prisma.Decimal(String(returnRecord.approvedRefundAmount || 0)).toDecimalPlaces(2);
      const refundAmount = new Prisma.Decimal(String(event.amount)).toDecimalPlaces(2);
      const returnValue = new Prisma.Decimal(String(returnRecord.totalRefundAmount || 0)).toDecimalPlaces(2);
      const order = returnRecord.orderId
        ? await tx.order.findUnique({
            where: { id: returnRecord.orderId },
            select: { orderType: true, directOrderType: true },
          })
        : null;
      const isHubSaleReturn = isDistributorHubSale(order);
      if (!refundAmount.greaterThan(0) || refundAmount.greaterThan(returnValue)) {
        throw fail("Submitted refund amount is invalid or exceeds the returned product value.", 409, "REFUND_AMOUNT_INVALID");
      }

      if (normalizedDecision === "REJECT") {
        const eventClaim = await tx.distributorCashEvent.updateMany({
          where: { id: event.id, status: "PENDING_VERIFICATION" },
          data: {
            status: "REJECTED",
            verifiedByAccountId: reviewerAccountId,
            verifiedAt: now,
            notes: eventNotes,
          },
        });
        const returnClaim = await tx.customerReturn.updateMany({
          where: { id: returnId, lifecycleStatus: "DISTRIBUTOR_REFUND_REVIEW", refundStatus: "PROCESSING" },
          data: { lifecycleStatus: "REFUND_PENDING", refundStatus: "PENDING" },
        });
        if (eventClaim.count !== 1 || returnClaim.count !== 1) {
          throw fail("Refund review changed concurrently.", 409, "RETURN_REFUND_CONFLICT");
        }
        await addReturnEvent(tx, {
          returnId,
          eventType: "DISTRIBUTOR_REFUND_REJECTED",
          fromStatus: "DISTRIBUTOR_REFUND_REVIEW",
          toStatus: "REFUND_PENDING",
          actorId: reviewerAccountId,
          actorRole: "ADMIN",
          reason: notes,
          metadata: { cashEventId: event.id, amount: refundAmount.toFixed(2), adjustmentReason: event.notes },
          idempotencyKey: `RETURN:${returnId}:DISTRIBUTOR_REFUND_REJECTED:${event.id}`,
        });
        await recordSystemAudit({
          ...actorContext,
          actorId: reviewerAccountId,
          actorRole: "ADMIN",
          portalSource: "ADMIN",
        }, {
          action: "DISTRIBUTOR_CUSTOMER_REFUND_REJECTED",
          entityType: "CustomerReturn",
          entityId: returnId,
          beforeState: { lifecycleStatus: returnRecord.lifecycleStatus, cashEventStatus: event.status },
          afterState: {
            lifecycleStatus: "REFUND_PENDING",
            cashEventStatus: "REJECTED",
            reviewNotes: notes,
            distributorAdjustmentReason: event.notes,
          },
        }, { client: tx });
        return { success: true, decision: "REJECTED", isReplay: false };
      }

      if (!refundAmount.equals(approvedAmount)) {
        throw fail(
          "Distributor payment evidence must match the refund amount approved before payment.",
          409,
          "REFUND_AMOUNT_REQUIRES_ADMIN_APPROVAL",
        );
      }
      const refundVat = calculateRefundVat(returnRecord, refundAmount);
      const verifiedReturnRecord = {
        ...returnRecord,
        approvedRefundAmount: refundAmount,
        vatRefunded: refundVat.toNumber(),
        completedAt: now,
      };
      const journal = isHubSaleReturn
        ? null
        : await postRefundAccounting({
            returnRecord: verifiedReturnRecord,
            client: tx,
          });
      const distributor = await tx.distributor.findUnique({
        where: { id: distributorId },
        select: { name: true },
      });
      if (!distributor) throw fail("Distributor profile not found while posting return accounting.", 404, "DISTRIBUTOR_NOT_FOUND");
      let document = null;
      if (isHubSaleReturn) {
        const alreadyPostedHubCredit = await tx.accountingDocument.findUnique({
          where: { idempotencyKey: `DISTRIBUTOR_HUB_SALE_RETURN:${returnId}:CREDIT_NOTE` },
          select: { id: true },
        });
        if (!alreadyPostedHubCredit) {
          throw fail("Hub-sale return receivable credit was not recorded when the goods were accepted.", 500, "HUB_SALE_RETURN_ACCOUNTING_MISSING");
        }
        document = alreadyPostedHubCredit;
      } else {
        await reverseCounterSaleEarning({
          returnRecord: verifiedReturnRecord,
          distributorName: distributor.name,
          effectiveAt: now,
          client: tx,
        });
        await reverseCommissionEarnings({
          returnRecord: verifiedReturnRecord,
          distributorName: distributor.name,
          effectiveAt: now,
          client: tx,
        });
        document = await tx.accountingDocument.findUnique({
          where: { idempotencyKey: `DISTRIBUTOR_CUSTOMER_REFUND:${returnId}` },
          select: { id: true },
        });
        if (!journal || !document) throw fail("Distributor refund accounting did not create its payable record.", 500, "REFUND_ACCOUNTING_FAILED");
      }

      const eventClaim = await tx.distributorCashEvent.updateMany({
        where: { id: event.id, status: "PENDING_VERIFICATION" },
        data: {
          status: "POSTED",
          verifiedByAccountId: reviewerAccountId,
          verifiedAt: now,
          journalEntryId: isHubSaleReturn ? null : journal.id,
          accountingDocumentId: isHubSaleReturn ? null : document.id,
          notes: eventNotes,
        },
      });
      const returnClaim = await tx.customerReturn.updateMany({
        where: { id: returnId, lifecycleStatus: "DISTRIBUTOR_REFUND_REVIEW", refundStatus: "PROCESSING" },
        data: {
          lifecycleStatus: "REFUNDED",
          refundStatus: "COMPLETED",
          completedAt: now,
          approvedRefundAmount: refundAmount,
          vatRefunded: refundVat.toNumber(),
          refundMethod: event.paymentMethod,
          ...(!isHubSaleReturn ? {
            accountingJournalEntryId: journal.id,
            taxCreditNoteNumber: `CN-${journal.journalNumber}`,
          } : {}),
        },
      });
      if (eventClaim.count !== 1 || returnClaim.count !== 1) {
        throw fail("Refund review changed concurrently.", 409, "RETURN_REFUND_CONFLICT");
      }
      if (returnRecord.orderId && !isHubSaleReturn) {
        await tx.order.updateMany({
          where: { id: returnRecord.orderId },
          data: {
            status: "Returned",
            fulfillmentStatus: "returned",
          },
        });
      }
      await addReturnEvent(tx, {
        returnId,
        eventType: "DISTRIBUTOR_REFUND_VERIFIED",
        fromStatus: "DISTRIBUTOR_REFUND_REVIEW",
        toStatus: "REFUNDED",
        actorId: reviewerAccountId,
        actorRole: "ADMIN",
        reason: notes,
        metadata: {
          cashEventId: event.id,
          accountingDocumentId: isHubSaleReturn ? null : document.id,
          journalEntryId: isHubSaleReturn ? null : journal.id,
          approvedAmount: approvedAmount.toFixed(2),
          amount: refundAmount.toFixed(2),
          adjustmentReason: event.notes,
        },
        idempotencyKey: `RETURN:${returnId}:DISTRIBUTOR_REFUND_VERIFIED`,
      });
      await recordSystemAudit({
        ...actorContext,
        actorId: reviewerAccountId,
        actorRole: "ADMIN",
        portalSource: "ADMIN",
      }, {
        action: "DISTRIBUTOR_CUSTOMER_REFUND_VERIFIED",
        entityType: "CustomerReturn",
        entityId: returnId,
        beforeState: { lifecycleStatus: returnRecord.lifecycleStatus, cashEventStatus: event.status },
        afterState: {
          lifecycleStatus: "REFUNDED",
          refundStatus: "COMPLETED",
          approvedRefundAmount: refundAmount.toFixed(2),
          vatRefunded: refundVat.toFixed(2),
          accountingDocumentId: isHubSaleReturn ? null : document.id,
          journalEntryId: isHubSaleReturn ? null : journal.id,
        },
      }, { client: tx });
      return {
        success: true,
        decision: "VERIFIED",
        accountingDocumentId: isHubSaleReturn ? null : document.id,
        journalEntryId: isHubSaleReturn ? null : journal.id,
        isReplay: false,
      };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error?.code === "P2034") {
      throw fail("Another refund review changed this return. Refresh and retry.", 409, "RETURN_REFUND_CONFLICT");
    }
    throw error;
  }
};
