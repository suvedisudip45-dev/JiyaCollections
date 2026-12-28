import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { recordSystemAudit } from "./auditService.js";

const fail = (message, statusCode = 400, code = "INVALID_PAYOUT") =>
  Object.assign(new Error(message), { statusCode, code });

const money = (value, label) => {
  const raw = String(value ?? "").trim();
  if (!/^\d{1,18}(?:\.\d{1,2})?$/.test(raw)) {
    throw fail(`${label} must be a positive amount with no more than two decimal places.`, 400, "INVALID_AMOUNT");
  }
  let amount;
  try {
    amount = new Prisma.Decimal(raw);
  } catch {
    throw fail(`${label} must be a valid decimal amount.`, 400, "INVALID_AMOUNT");
  }
  if (!amount.isFinite() || amount.lessThanOrEqualTo(0)) {
    throw fail(`${label} must be greater than zero.`, 400, "INVALID_AMOUNT");
  }
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const requiredText = (value, label, maxLength = 191) => {
  const normalized = String(value || "").trim();
  if (!normalized || normalized.length > maxLength) {
    throw fail(`${label} is required and must be ${maxLength} characters or fewer.`);
  }
  return normalized;
};

const requiredActor = (value, label, code) => {
  const normalized = String(value || "").trim();
  if (!normalized) throw fail(label, 401, code);
  return normalized;
};

export const assertIndependentPayoutReviewer = ({
  initiatedByAccountId,
  reviewerAccountId,
  action = "APPROVAL",
} = {}) => {
  const isFailureReview = String(action).toUpperCase() === "FAILURE";
  const reviewerId = requiredActor(
    reviewerAccountId,
    isFailureReview
      ? "An authenticated Admin reviewer is required to fail a payout."
      : "An authenticated Admin checker is required to confirm a payout.",
    isFailureReview ? "PAYOUT_REVIEWER_REQUIRED" : "PAYOUT_CHECKER_REQUIRED",
  );
  const makerId = String(initiatedByAccountId || "").trim();
  if (!makerId) {
    throw fail(
      isFailureReview
        ? "Payout maker identity is missing; it cannot be reviewed."
        : "Payout maker identity is missing; the payout cannot be approved.",
      409,
      "PAYOUT_MAKER_MISSING",
    );
  }
  if (makerId === reviewerId) {
    throw fail(
      isFailureReview
        ? "A payout initiator cannot reject or fail their own payout request."
        : "The Admin who initiated a payout cannot confirm it.",
      403,
      isFailureReview ? "PAYOUT_SELF_REVIEW" : "PAYOUT_SELF_APPROVAL",
    );
  }
  return reviewerId;
};

export const assertCustomerRefundPayoutHasNoAdjustments = ({
  referenceType,
  amount,
  settlementAmount,
  adjustmentType = "NONE",
  adjustmentAmount = 0,
} = {}) => {
  if (!["CUSTOMER_REFUND", "CUSTOMER_EXCHANGE_REFUND"].includes(referenceType)) return;

  const cashAmount = new Prisma.Decimal(String(amount ?? 0));
  const clearedAmount = new Prisma.Decimal(String(settlementAmount ?? 0));
  const adjustment = new Prisma.Decimal(String(adjustmentAmount ?? 0));
  if (
    String(adjustmentType || "NONE").toUpperCase() !== "NONE" ||
    !adjustment.isZero() ||
    !cashAmount.equals(clearedAmount)
  ) {
    throw fail(
      "Customer refunds must be paid at the approved amount without a discount or fine. Adjust the approved refund through the return workflow before payout.",
      400,
      "CUSTOMER_REFUND_PAYOUT_ADJUSTMENT_UNSUPPORTED",
    );
  }
};

const assertReplayMatches = (existing, input) => {
  if (
    existing.targetType !== input.targetType ||
    existing.targetId !== input.targetId ||
    existing.financialAccountId !== input.financialAccountId ||
    !new Prisma.Decimal(String(existing.amount)).equals(input.amount) ||
    !new Prisma.Decimal(String(existing.settlementAmount)).equals(input.settlementAmount) ||
    existing.adjustmentType !== input.adjustmentType ||
    !new Prisma.Decimal(String(existing.adjustmentAmount ?? 0)).equals(input.adjustmentAmount) ||
    (existing.externalPaymentReference || null) !== input.externalPaymentReference ||
    (existing.notes || null) !== input.notes
  ) {
    throw fail("This payout idempotency key was already used with different details.", 409, "IDEMPOTENCY_KEY_REUSED");
  }
};

export const initiateFinancialPayout = async ({
  targetType,
  targetId,
  amount,
  settlementAmount = amount,
  adjustmentType = "NONE",
  adjustmentAmount = 0,
  financialAccountId,
  idempotencyKey,
  externalPaymentReference = null,
  initiatedByAccountId = null,
  notes = null,
  validateTarget,
  client = prisma,
  writeAudit = recordSystemAudit,
} = {}) => {
  const normalizedTargetType = requiredText(targetType, "Payout target type", 32).toUpperCase();
  if (!["MANUFACTURER_SETTLEMENT", "MANUFACTURER_PAYABLE", "DISTRIBUTOR_SETTLEMENT", "ACCOUNT_PAYABLE", "MARKETING_CPA_PAYABLE"].includes(normalizedTargetType)) {
    throw fail("Payout target type is not supported.");
  }
  const normalizedTargetId = requiredText(targetId, "Payout target ID");
  const normalizedAccountId = requiredText(financialAccountId, "Source Treasury account ID");
  const key = requiredText(idempotencyKey, "Payout idempotency key");
  const makerAccountId = requiredActor(
    initiatedByAccountId,
    "An authenticated Admin initiator is required to create a payout.",
    "PAYOUT_MAKER_REQUIRED",
  );
  const payoutAmount = money(amount, "Payout amount");
  const payableReduction = money(settlementAmount, "Settlement amount");
  const adjustment = adjustmentType == null ? "NONE" : String(adjustmentType).trim().toUpperCase();
  if (!["NONE", "DISCOUNT", "FINE"].includes(adjustment)) {
    throw fail("Payout adjustment type is invalid.");
  }
  let adjustmentValue = new Prisma.Decimal(0);
  if (adjustmentAmount !== undefined && adjustmentAmount !== null && String(adjustmentAmount).trim() !== "") {
    const rawAdjustment = String(adjustmentAmount).trim();
    if (!/^\d{1,18}(?:\.\d{1,2})?$/.test(rawAdjustment)) {
      throw fail("Payout adjustment amount must be a valid currency value with no more than two decimal places.", 400, "INVALID_AMOUNT");
    }
    try {
      adjustmentValue = new Prisma.Decimal(rawAdjustment);
    } catch {
      throw fail("Payout adjustment amount must be a valid decimal amount.", 400, "INVALID_AMOUNT");
    }
  }
  if (!adjustmentValue.isFinite() || adjustmentValue.isNegative() ||
      (adjustment === "NONE" && !adjustmentValue.isZero()) ||
      (adjustment !== "NONE" && adjustmentValue.isZero())) {
    throw fail("Payout adjustment amount does not match the selected adjustment type.");
  }
  const expectedSettlementAmount = adjustment === "DISCOUNT"
    ? payoutAmount.plus(adjustmentValue)
    : adjustment === "FINE"
      ? payoutAmount.minus(adjustmentValue)
      : payoutAmount;
  if (expectedSettlementAmount.lessThanOrEqualTo(0) || !expectedSettlementAmount.equals(payableReduction)) {
    throw fail("Settlement amount must match the payout and approved adjustment.");
  }
  const normalizedReference = externalPaymentReference == null
    ? null
    : String(externalPaymentReference).trim().slice(0, 191) || null;
  const normalizedNotes = notes == null ? null : String(notes).trim().slice(0, 2000) || null;

  const payoutInput = {
    targetType: normalizedTargetType,
    targetId: normalizedTargetId,
    financialAccountId: normalizedAccountId,
    amount: payoutAmount,
    settlementAmount: payableReduction,
    adjustmentType: adjustment,
    adjustmentAmount: adjustmentValue,
    externalPaymentReference: normalizedReference,
    notes: normalizedNotes,
  };
  const execute = async (tx) => {
    const existing = await tx.financialPayout.findUnique({ where: { idempotencyKey: key } });
    if (existing) {
      assertReplayMatches(existing, payoutInput);
      return { success: true, payout: existing, isReplay: true };
    }

    if (typeof validateTarget !== "function") {
      throw fail("Payout target validation is required.", 500, "PAYOUT_VALIDATOR_REQUIRED");
    }
    const target = await validateTarget(tx, {
      targetType: normalizedTargetType,
      targetId: normalizedTargetId,
      amount: payoutAmount,
      settlementAmount: payableReduction,
      adjustmentType: adjustment,
      adjustmentAmount: adjustmentValue,
    });
    const targetAvailable = new Prisma.Decimal(String(target?.availableAmount ?? 0));
    if (payableReduction.greaterThan(targetAvailable)) {
      throw fail(
        `Net settlement of Rs ${payableReduction.toFixed(2)} exceeds the verified outstanding payable of Rs ${Prisma.Decimal.max(targetAvailable, 0).toFixed(2)} after other initiated payouts.`,
        409,
        "PAYOUT_EXCEEDS_PAYABLE",
      );
    }

    const account = await tx.financialAccount.findUnique({ where: { id: normalizedAccountId } });
    if (!account || account.status !== "ACTIVE" || !["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase())) {
      throw fail("An active cash, bank, or wallet account is required.", 409, "INVALID_TREASURY_ACCOUNT");
    }
    const currentBalance = new Prisma.Decimal(String(account.currentBalance));
    const reservedBalance = new Prisma.Decimal(String(account.reservedBalance || 0));
    if (currentBalance.minus(reservedBalance).lessThan(payoutAmount)) {
      throw fail("Unreserved Treasury balance is insufficient for this payout.", 409, "INSUFFICIENT_AVAILABLE_FUNDS");
    }
    const reservation = await tx.financialAccount.updateMany({
      where: {
        id: account.id,
        status: "ACTIVE",
        currentBalance: account.currentBalance,
        reservedBalance: account.reservedBalance || new Prisma.Decimal(0),
      },
      data: { reservedBalance: { increment: payoutAmount } },
    });
    if (reservation.count !== 1) {
      throw fail("Treasury balance or existing reservations changed. Refresh and retry.", 409, "PAYOUT_RESERVATION_CONFLICT");
    }

    const payout = await tx.financialPayout.create({
      data: {
        id: randomUUID(),
        idempotencyKey: key,
        targetType: normalizedTargetType,
        targetId: normalizedTargetId,
        financialAccountId: account.id,
        amount: payoutAmount,
        settlementAmount: payableReduction,
        adjustmentType: adjustment,
        adjustmentAmount: adjustmentValue,
        status: "INITIATED",
        externalPaymentReference: normalizedReference,
        initiatedByAccountId: makerAccountId,
        notes: normalizedNotes,
      },
    });
    await writeAudit(
      { actorId: makerAccountId, actorRole: "ADMIN", portalSource: "ADMIN" },
      {
        action: "FINANCIAL_PAYOUT_INITIATED",
        entityType: "FinancialPayout",
        entityId: payout.id,
        afterState: {
          targetType: normalizedTargetType,
          targetId: normalizedTargetId,
          amount: payoutAmount.toFixed(2),
          settlementAmount: payableReduction.toFixed(2),
          financialAccountId: account.id,
          status: payout.status,
        },
      },
      { client: tx },
    );
    return { success: true, payout, isReplay: false };
  };
  for (let attempt = 0; ; attempt += 1) {
    try {
      return typeof client.$transaction === "function"
        ? await client.$transaction(execute, { isolationLevel: "Serializable" })
        : await execute(client);
    } catch (error) {
      if (!["P2002", "P2034", "PAYOUT_RESERVATION_CONFLICT"].includes(error?.code)) {
        throw error;
      }
      const existing = await client.financialPayout.findUnique({ where: { idempotencyKey: key } });
      if (existing) {
        assertReplayMatches(existing, payoutInput);
        return { success: true, payout: existing, isReplay: true };
      }
      if (error.code !== "P2034" || attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
};

export const confirmFinancialPayout = async ({
  payoutId,
  bankEvidenceReference,
  confirmedByAccountId = null,
  actualAmount,
  adjustmentType,
  adjustmentAmount,
  settlementNotes,
  validateSettlement,
  finalizePayout,
  client = prisma,
  writeAudit = recordSystemAudit,
} = {}) => {
  const id = requiredText(payoutId, "Payout ID");
  const evidenceReference = requiredText(bankEvidenceReference, "Bank transfer evidence reference");
  const checkerAccountId = requiredActor(
    confirmedByAccountId,
    "An authenticated Admin checker is required to confirm a payout.",
    "PAYOUT_CHECKER_REQUIRED",
  );
  if (typeof finalizePayout !== "function") {
    throw fail("Payout settlement handler is required.", 500, "PAYOUT_FINALIZER_REQUIRED");
  }
  const execute = async (tx) => {
    let payout = await tx.financialPayout.findUnique({ where: { id } });
    if (!payout) throw fail("Payout was not found.", 404, "PAYOUT_NOT_FOUND");
    if (payout.status !== "INITIATED") {
      throw fail("Only an initiated payout can be confirmed as settled.", 409, "PAYOUT_NOT_INITIATED");
    }
    assertIndependentPayoutReviewer({
      initiatedByAccountId: payout.initiatedByAccountId,
      reviewerAccountId: checkerAccountId,
    });
    const hasConfirmedAmounts = actualAmount !== undefined ||
      adjustmentType !== undefined ||
      adjustmentAmount !== undefined;
    let previousSettlementDetails = null;
    if (hasConfirmedAmounts) {
      if (!["ACCOUNT_PAYABLE", "MANUFACTURER_PAYABLE"].includes(payout.targetType)) {
        throw fail("Confirmed amounts and adjustments are not supported for this payout type.", 400, "PAYOUT_ADJUSTMENT_UNSUPPORTED");
      }
      previousSettlementDetails = {
        amount: String(payout.amount),
        settlementAmount: String(payout.settlementAmount),
        adjustmentType: payout.adjustmentType,
        adjustmentAmount: String(payout.adjustmentAmount || 0),
      };

      const confirmedAmount = actualAmount === undefined
        ? new Prisma.Decimal(String(payout.amount))
        : money(actualAmount, "Actual payout amount");
      const confirmedAdjustmentType = adjustmentType === undefined
        ? String(payout.adjustmentType || "NONE").toUpperCase()
        : String(adjustmentType || "NONE").trim().toUpperCase();
      const adjustmentRaw = adjustmentAmount === undefined
        ? String(payout.adjustmentAmount || "0")
        : String(adjustmentAmount ?? "").trim() || "0";
      if (!/^\d{1,18}(?:\.\d{1,2})?$/.test(adjustmentRaw)) {
        throw fail("Adjustment amount must be a valid currency value with no more than two decimal places.", 400, "INVALID_AMOUNT");
      }
      let confirmedAdjustment;
      try {
        confirmedAdjustment = new Prisma.Decimal(adjustmentRaw);
      } catch {
        throw fail("Adjustment amount must be a valid decimal amount.", 400, "INVALID_AMOUNT");
      }
      if (!confirmedAdjustment.isFinite() || confirmedAdjustment.isNegative() ||
          !["NONE", "DISCOUNT", "FINE"].includes(confirmedAdjustmentType) ||
          (confirmedAdjustmentType === "NONE" && !confirmedAdjustment.isZero()) ||
          (confirmedAdjustmentType !== "NONE" && confirmedAdjustment.isZero())) {
        throw fail("Choose a valid discount or fine amount, or select no adjustment.", 400, "INVALID_PAYOUT_ADJUSTMENT");
      }
      const confirmedSettlementAmount = confirmedAdjustmentType === "DISCOUNT"
        ? confirmedAmount.plus(confirmedAdjustment)
        : confirmedAdjustmentType === "FINE"
          ? confirmedAmount.minus(confirmedAdjustment)
          : confirmedAmount;
      if (!confirmedSettlementAmount.isFinite() || !confirmedSettlementAmount.greaterThan(0)) {
        throw fail("The actual payout and adjustment must settle a positive payable amount.", 400, "INVALID_PAYOUT_ADJUSTMENT");
      }
      const detailsChanged =
        !confirmedAmount.equals(payout.amount) ||
        !confirmedSettlementAmount.equals(payout.settlementAmount) ||
        confirmedAdjustmentType !== String(payout.adjustmentType || "NONE").toUpperCase() ||
        !confirmedAdjustment.equals(payout.adjustmentAmount || 0);
      if (settlementNotes !== undefined && settlementNotes !== null &&
          (typeof settlementNotes !== "string" || settlementNotes.trim().length > 2000)) {
        throw fail("Confirmation reason must be text with no more than 2,000 characters.", 400, "INVALID_PAYOUT_CONFIRMATION_REASON");
      }
      const confirmationReason = settlementNotes == null ? "" : String(settlementNotes).trim();
      if (detailsChanged && confirmationReason.length < 3) {
        throw fail("Explain the confirmed payout amount or adjustment difference.", 400, "PAYOUT_ADJUSTMENT_REASON_REQUIRED");
      }
      if (typeof validateSettlement !== "function") {
        throw fail("Confirmed payable balance validation is required.", 500, "PAYOUT_VALIDATOR_REQUIRED");
      }
      const target = await validateSettlement(tx, {
        payout,
        amount: confirmedAmount,
        settlementAmount: confirmedSettlementAmount,
        adjustmentType: confirmedAdjustmentType,
        adjustmentAmount: confirmedAdjustment,
      });
      const availableAmount = new Prisma.Decimal(String(target?.availableAmount ?? 0));
      if (confirmedSettlementAmount.greaterThan(availableAmount)) {
        throw fail(
          `Net settlement of Rs ${confirmedSettlementAmount.toFixed(2)} exceeds the verified outstanding payable of Rs ${availableAmount.toFixed(2)} after other initiated payouts.`,
          409,
          "PAYOUT_EXCEEDS_PAYABLE",
        );
      }

      const treasury = await tx.financialAccount.findUnique({ where: { id: payout.financialAccountId } });
      if (!treasury || treasury.status !== "ACTIVE") {
        throw fail("The payout Treasury account is no longer active.", 409, "INVALID_TREASURY_ACCOUNT");
      }
      const currentBalance = new Prisma.Decimal(String(treasury.currentBalance));
      const reservedBalance = new Prisma.Decimal(String(treasury.reservedBalance || 0));
      const availableBeforeThisPayout = currentBalance.minus(reservedBalance.minus(payout.amount));
      if (availableBeforeThisPayout.lessThan(confirmedAmount)) {
        throw fail("Unreserved Treasury balance is insufficient for the confirmed payout amount.", 409, "INSUFFICIENT_AVAILABLE_FUNDS");
      }

      const reservationDelta = confirmedAmount.minus(payout.amount);
      if (!reservationDelta.isZero()) {
        const reservationUpdate = await tx.financialAccount.updateMany({
          where: {
            id: treasury.id,
            status: "ACTIVE",
            currentBalance: treasury.currentBalance,
            reservedBalance: treasury.reservedBalance || new Prisma.Decimal(0),
          },
          data: reservationDelta.isPositive()
            ? { reservedBalance: { increment: reservationDelta } }
            : { reservedBalance: { decrement: reservationDelta.abs() } },
        });
        if (reservationUpdate.count !== 1) {
          throw fail("Treasury reservation changed before payout confirmation. Refresh and retry.", 409, "PAYOUT_RESERVATION_CONFLICT");
        }
      }

      const confirmationData = {
        amount: confirmedAmount,
        settlementAmount: confirmedSettlementAmount,
        adjustmentType: confirmedAdjustmentType,
        adjustmentAmount: confirmedAdjustment,
        ...(confirmationReason ? {
          notes: [payout.notes, `Confirmation adjustment: ${confirmationReason}`].filter(Boolean).join("\n"),
        } : {}),
      };
      const payoutUpdate = await tx.financialPayout.updateMany({
        where: {
          id: payout.id,
          status: "INITIATED",
          amount: payout.amount,
          settlementAmount: payout.settlementAmount,
        },
        data: confirmationData,
      });
      if (payoutUpdate.count !== 1) {
        throw fail("Payout changed while confirming its actual amount.", 409, "PAYOUT_STATE_CONFLICT");
      }
      payout = { ...payout, ...confirmationData };
    }

    const reservation = await tx.financialAccount.updateMany({
      where: { id: payout.financialAccountId, reservedBalance: { gte: payout.amount } },
      data: { reservedBalance: { decrement: payout.amount } },
    });
    if (reservation.count !== 1) {
      throw fail("Payout reservation is missing; settlement was rolled back.", 409, "PAYOUT_RESERVATION_MISSING");
    }
    const evidence = await finalizePayout(tx, { ...payout, bankEvidenceReference: evidenceReference });
    const settledAt = new Date();
    const updated = await tx.financialPayout.updateMany({
      where: { id: payout.id, status: "INITIATED" },
      data: {
        status: "SETTLED",
        bankEvidenceReference: evidenceReference,
        confirmedByAccountId: checkerAccountId,
        settledAt,
      },
    });
    if (updated.count !== 1) {
      throw fail("Payout state changed during confirmation; settlement was rolled back.", 409, "PAYOUT_STATE_CONFLICT");
    }
    await writeAudit(
      { actorId: checkerAccountId, actorRole: "ADMIN", portalSource: "ADMIN" },
      {
        action: "FINANCIAL_PAYOUT_SETTLED",
        entityType: "FinancialPayout",
        entityId: payout.id,
        beforeState: {
          status: payout.status,
          ...(previousSettlementDetails || {}),
        },
        afterState: {
          status: "SETTLED",
          bankEvidenceReference: evidenceReference,
          amount: String(payout.amount),
          settlementAmount: String(payout.settlementAmount),
          adjustmentType: payout.adjustmentType,
          adjustmentAmount: String(payout.adjustmentAmount || 0),
        },
      },
      { client: tx },
    );
    return {
      success: true,
      payout: { ...payout, status: "SETTLED", bankEvidenceReference: evidenceReference, settledAt },
      settlement: evidence,
    };
  };
  return typeof client.$transaction === "function"
    ? client.$transaction(execute, { isolationLevel: "Serializable" })
    : execute(client);
};

export const failFinancialPayout = async ({
  payoutId,
  expectedTargetType = null,
  failureReason,
  failedByAccountId = null,
  client = prisma,
  writeAudit = recordSystemAudit,
} = {}) => {
  const id = requiredText(payoutId, "Payout ID");
  const reason = requiredText(failureReason, "Payout failure reason", 2000);
  const reviewerAccountId = requiredActor(
    failedByAccountId,
    "An authenticated Admin reviewer is required to fail a payout.",
    "PAYOUT_REVIEWER_REQUIRED",
  );
  const execute = async (tx) => {
    const payout = await tx.financialPayout.findUnique({ where: { id } });
    if (!payout) throw fail("Payout was not found.", 404, "PAYOUT_NOT_FOUND");
    if (expectedTargetType && payout.targetType !== expectedTargetType) {
      throw fail("Payout target type does not match this operation.", 409, "PAYOUT_TARGET_MISMATCH");
    }
    if (payout.status !== "INITIATED") {
      throw fail("Only an initiated payout can be marked failed.", 409, "PAYOUT_NOT_INITIATED");
    }
    assertIndependentPayoutReviewer({
      initiatedByAccountId: payout.initiatedByAccountId,
      reviewerAccountId,
      action: "FAILURE",
    });
    const reservation = await tx.financialAccount.updateMany({
      where: { id: payout.financialAccountId, reservedBalance: { gte: payout.amount } },
      data: { reservedBalance: { decrement: payout.amount } },
    });
    if (reservation.count !== 1) {
      throw fail("Payout reservation is missing; failure was not recorded.", 409, "PAYOUT_RESERVATION_MISSING");
    }
    const failedAt = new Date();
    const updated = await tx.financialPayout.updateMany({
      where: { id: payout.id, status: "INITIATED" },
      data: { status: "FAILED", failureReason: reason, failedByAccountId: reviewerAccountId, failedAt },
    });
    if (updated.count !== 1) {
      throw fail("Payout state changed before failure could be recorded.", 409, "PAYOUT_STATE_CONFLICT");
    }
    await writeAudit(
      { actorId: reviewerAccountId, actorRole: "ADMIN", portalSource: "ADMIN" },
      {
        action: "FINANCIAL_PAYOUT_FAILED",
        entityType: "FinancialPayout",
        entityId: payout.id,
        beforeState: { status: payout.status },
        afterState: { status: "FAILED", failureReason: reason },
      },
      { client: tx },
    );
    return { success: true, payout: { ...payout, status: "FAILED", failureReason: reason, failedAt } };
  };
  return typeof client.$transaction === "function"
    ? client.$transaction(execute, { isolationLevel: "Serializable" })
    : execute(client);
};
