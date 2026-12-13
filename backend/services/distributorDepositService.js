import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { postJournalEntry } from "./accountingPostingEngine.js";
import { recordSystemAudit } from "./auditService.js";

const fail = (message, statusCode = 400, code = "DISTRIBUTOR_DEPOSIT_ERROR") =>
  Object.assign(new Error(message), { statusCode, code });

const parseAmount = (value, label, { allowZero = false } = {}) => {
  let amount;
  try {
    amount = new Prisma.Decimal(String(value ?? ""));
  } catch {
    throw fail(`${label} must be a valid decimal amount.`);
  }
  if (!amount.isFinite() || amount.isNegative() || (!allowZero && amount.isZero())) {
    throw fail(`${label} must be ${allowZero ? "zero or " : ""}greater than zero.`);
  }
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const validateText = (value, label, maxLength, required = false) => {
  if (value === undefined || value === null) {
    if (required) throw fail(`${label} is required.`);
    return null;
  }
  if (typeof value !== "string") throw fail(`${label} must be text.`);
  const text = value.trim();
  if (required && !text) throw fail(`${label} is required.`);
  if (text.length > maxLength) throw fail(`${label} must be ${maxLength} characters or fewer.`);
  return text || null;
};

const getTreasuryAccount = async (tx, financialAccountId) => {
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
    throw fail("Select an active NPR cash, bank, or wallet treasury account.", 404, "TREASURY_ACCOUNT_NOT_FOUND");
  }
  if (account.accountingAccountId && (
    account.accountingAccount?.accountType !== "ASSET" ||
    account.accountingAccount?.normalBalance !== "DEBIT"
  )) {
    throw fail("The selected treasury account must map to an asset account.", 409, "INVALID_TREASURY_GL_MAPPING");
  }
  return account;
};

export const requestDistributorDeposit = async ({
  distributorId,
  amount,
  notes = null,
  idempotencyKey,
  adminAccountId,
  client = prisma,
  actorContext = {},
  now = new Date(),
} = {}) => {
  if (!distributorId) throw fail("Distributor ID is required.", 400, "DISTRIBUTOR_NOT_FOUND");
  const requiredAmount = parseAmount(amount, "Security deposit amount");
  const normalizedKey = validateText(idempotencyKey, "Idempotency key", 191, true);
  const normalizedNotes = validateText(notes, "Deposit notes", 2000);
  const normalizedAdmin = validateText(adminAccountId, "Admin account ID", 191, true);
  return client.$transaction(async (tx) => {
    const key = `DISTRIBUTOR_DEPOSIT_REQUEST:${normalizedKey}`;
    const replay = await tx.distributorDeposit.findUnique({ where: { idempotencyKey: key } });
    if (replay) {
      if (replay.distributorId !== distributorId || !new Prisma.Decimal(String(replay.requiredAmount)).equals(requiredAmount)) {
        throw fail("This idempotency key was already used with different deposit details.", 409, "IDEMPOTENCY_KEY_REUSED");
      }
      return { success: true, deposit: replay, isReplay: true };
    }
    const distributor = await tx.distributor.findUnique({ where: { id: distributorId }, select: { id: true, name: true } });
    if (!distributor) throw fail("Distributor not found.", 404, "DISTRIBUTOR_NOT_FOUND");
    const active = await tx.distributorDeposit.findFirst({
      where: { distributorId, status: { in: ["PENDING", "HELD", "REFUND_PENDING"] } },
    });
    if (active) throw fail("Resolve the current distributor deposit before creating another.", 409, "ACTIVE_DEPOSIT_EXISTS");
    const deposit = await tx.distributorDeposit.create({
      data: {
        distributorId,
        status: "PENDING",
        requiredAmount,
        heldAmount: new Prisma.Decimal(0),
        refundedAmount: new Prisma.Decimal(0),
        idempotencyKey: key,
        createdByAccountId: normalizedAdmin,
        notes: normalizedNotes,
        createdAt: now,
        updatedAt: now,
      },
    });
    await tx.distributor.update({
      where: { id: distributorId },
      data: { depositStatus: "PENDING", depositAmount: requiredAmount },
    });
    await recordSystemAudit({
      ...actorContext,
      actorId: normalizedAdmin,
      actorRole: "ADMIN",
      portalSource: "ADMIN",
    }, {
      action: "DISTRIBUTOR_DEPOSIT_REQUESTED",
      entityType: "DistributorDeposit",
      entityId: deposit.id,
      beforeState: { depositStatus: "NOT_REQUIRED" },
      afterState: { status: "PENDING", requiredAmount: requiredAmount.toFixed(2) },
    }, { client: tx });
    return { success: true, deposit, isReplay: false };
  }, { isolationLevel: "Serializable" });
};

export const holdDistributorDeposit = async ({
  distributorId,
  depositId,
  financialAccountId,
  receivedAmount,
  receiptReference,
  evidenceUrl,
  notes = null,
  adminAccountId,
  client = prisma,
  journalPoster = postJournalEntry,
  actorContext = {},
  now = new Date(),
} = {}) => {
  if (!distributorId || !depositId) throw fail("Distributor and deposit IDs are required.");
  const amount = parseAmount(receivedAmount, "Received deposit amount");
  const normalizedReference = validateText(receiptReference, "Deposit receipt reference", 191, true);
  const normalizedEvidence = validateText(evidenceUrl, "Deposit evidence URL", 2000, true);
  const normalizedNotes = validateText(notes, "Deposit notes", 2000);
  const normalizedAdmin = validateText(adminAccountId, "Admin account ID", 191, true);
  return client.$transaction(async (tx) => {
    const replay = await tx.distributorDeposit.findFirst({
      where: { id: depositId, distributorId, status: "HELD" },
    });
    if (replay) {
      if (
        !new Prisma.Decimal(String(replay.heldAmount)).equals(amount) ||
        replay.receiptReference !== normalizedReference ||
        replay.financialAccountId !== financialAccountId
      ) {
        throw fail("This deposit was already held with different details.", 409, "IDEMPOTENCY_KEY_REUSED");
      }
      return { success: true, deposit: replay, isReplay: true };
    }
    const deposit = await tx.distributorDeposit.findFirst({
      where: { id: depositId, distributorId, status: "PENDING" },
    });
    if (!deposit) throw fail("This deposit request is not pending.", 409, "DEPOSIT_NOT_PENDING");
    if (!amount.equals(new Prisma.Decimal(String(deposit.requiredAmount)))) {
      throw fail("Received deposit amount must exactly match the required amount.", 409, "DEPOSIT_AMOUNT_MISMATCH");
    }
    const account = await getTreasuryAccount(tx, financialAccountId);
    const distributor = await tx.distributor.findUnique({
      where: { id: distributorId },
      select: { id: true, name: true },
    });
    if (!distributor) throw fail("Distributor not found.", 404, "DISTRIBUTOR_NOT_FOUND");
    const party = await ensureAccountingParty({
      partyType: "DISTRIBUTOR",
      sourceEntityId: distributor.id,
      displayName: distributor.name,
    }, { client: tx });
    const treasuryLine = account.accountingAccountId
      ? { accountId: account.accountingAccountId }
      : { mappingKey: String(account.accountType).toUpperCase() === "CASH" ? "CASH_ON_HAND" : "BANK" };
    const journal = await journalPoster({
      transactionDate: now,
      sourceType: "DISTRIBUTOR_DEPOSIT",
      sourceId: deposit.id,
      idempotencyKey: `DISTRIBUTOR_DEPOSIT_HOLD:${deposit.id}`,
      referenceNumber: normalizedReference,
      description: `Hold refundable security deposit for ${distributor.name}`,
      createdBy: normalizedAdmin,
      lines: [
        { ...treasuryLine, debit: amount, credit: 0, description: `Receive distributor security deposit ${deposit.id}` },
        { mappingKey: "DISTRIBUTOR_DEPOSIT_LIABILITY", debit: 0, credit: amount, accountingPartyId: party.id, description: `Distributor security deposit liability ${deposit.id}` },
      ],
      client: tx,
    });
    const treasuryUpdate = await tx.financialAccount.updateMany({
      where: { id: account.id, status: "ACTIVE" },
      data: { currentBalance: { increment: amount } },
    });
    if (treasuryUpdate.count !== 1) {
      throw fail("Treasury account changed during deposit hold.", 409, "TREASURY_BALANCE_CONFLICT");
    }
    const cashTransaction = await tx.cashTransaction.create({
      data: {
        idempotencyKey: `DISTRIBUTOR_DEPOSIT_HOLD:${deposit.id}`,
        externalPaymentReference: normalizedReference,
        amount,
        type: "INFLOW",
        toAccountId: account.id,
        category: "CAPITAL_INJECTION",
        partyName: distributor.name,
        invoiceNumber: normalizedReference,
        referenceId: deposit.id,
        description: `Refundable distributor security deposit ${deposit.id}`,
        date: now,
      },
    });
    const held = await tx.distributorDeposit.update({
      where: { id: deposit.id },
      data: {
        status: "HELD",
        heldAmount: amount,
        financialAccountId: account.id,
        receiptReference: normalizedReference,
        receiptEvidenceUrl: normalizedEvidence,
        receivedAt: now,
        heldAt: now,
        heldByAccountId: normalizedAdmin,
        journalEntryId: journal.id,
        cashTransactionId: cashTransaction.id,
        notes: normalizedNotes,
        updatedAt: now,
      },
    });
    await tx.distributor.update({
      where: { id: distributorId },
      data: { depositStatus: "HELD", depositAmount: amount },
    });
    await recordSystemAudit({
      ...actorContext,
      actorId: normalizedAdmin,
      actorRole: "ADMIN",
      portalSource: "ADMIN",
    }, {
      action: "DISTRIBUTOR_DEPOSIT_HELD",
      entityType: "DistributorDeposit",
      entityId: deposit.id,
      beforeState: { status: "PENDING" },
      afterState: { status: "HELD", heldAmount: amount.toFixed(2), journalEntryId: journal.id },
    }, { client: tx });
    return { success: true, deposit: held, isReplay: false };
  }, { isolationLevel: "Serializable" });
};

export const refundDistributorDeposit = async ({
  distributorId,
  depositId,
  financialAccountId,
  refundAmount,
  refundReference,
  evidenceUrl,
  notes = null,
  adminAccountId,
  client = prisma,
  journalPoster = postJournalEntry,
  actorContext = {},
  now = new Date(),
} = {}) => {
  if (!distributorId || !depositId) throw fail("Distributor and deposit IDs are required.");
  const amount = parseAmount(refundAmount, "Refunded deposit amount");
  const normalizedReference = validateText(refundReference, "Refund transfer reference", 191, true);
  const normalizedEvidence = validateText(evidenceUrl, "Refund evidence URL", 2000, true);
  const normalizedNotes = validateText(notes, "Refund notes", 2000);
  const normalizedAdmin = validateText(adminAccountId, "Admin account ID", 191, true);
  return client.$transaction(async (tx) => {
    const replay = await tx.distributorDeposit.findFirst({
      where: { id: depositId, distributorId, status: "REFUNDED" },
    });
    if (replay) {
      if (!new Prisma.Decimal(String(replay.refundedAmount)).equals(amount) || replay.refundReference !== normalizedReference) {
        throw fail("This deposit refund was already posted with different details.", 409, "IDEMPOTENCY_KEY_REUSED");
      }
      return { success: true, deposit: replay, isReplay: true };
    }
    const deposit = await tx.distributorDeposit.findFirst({
      where: { id: depositId, distributorId, status: "HELD" },
    });
    if (!deposit) throw fail("Only a held deposit can be refunded.", 409, "DEPOSIT_NOT_HELD");
    const heldAmount = new Prisma.Decimal(String(deposit.heldAmount));
    const refundedBefore = new Prisma.Decimal(String(deposit.refundedAmount || 0));
    if (amount.greaterThan(heldAmount.minus(refundedBefore))) {
      throw fail("Refund amount exceeds the remaining held deposit.", 409, "DEPOSIT_REFUND_EXCEEDS_BALANCE");
    }
    const account = await getTreasuryAccount(tx, financialAccountId);
    const balance = new Prisma.Decimal(String(account.currentBalance || 0));
    if (balance.lessThan(amount)) throw fail("Treasury balance is insufficient for the deposit refund.", 409, "TREASURY_BALANCE_INSUFFICIENT");
    const distributor = await tx.distributor.findUnique({ where: { id: distributorId }, select: { id: true, name: true } });
    if (!distributor) throw fail("Distributor not found.", 404, "DISTRIBUTOR_NOT_FOUND");
    const party = await ensureAccountingParty({
      partyType: "DISTRIBUTOR",
      sourceEntityId: distributor.id,
      displayName: distributor.name,
    }, { client: tx });
    const treasuryLine = account.accountingAccountId
      ? { accountId: account.accountingAccountId }
      : { mappingKey: String(account.accountType).toUpperCase() === "CASH" ? "CASH_ON_HAND" : "BANK" };
    const journal = await journalPoster({
      transactionDate: now,
      sourceType: "DISTRIBUTOR_DEPOSIT_REFUND",
      sourceId: deposit.id,
      idempotencyKey: `DISTRIBUTOR_DEPOSIT_REFUND:${deposit.id}`,
      referenceNumber: normalizedReference,
      description: `Refund refundable security deposit to ${distributor.name}`,
      createdBy: normalizedAdmin,
      lines: [
        { mappingKey: "DISTRIBUTOR_DEPOSIT_LIABILITY", debit: amount, credit: 0, accountingPartyId: party.id, description: `Clear distributor security deposit liability ${deposit.id}` },
        { ...treasuryLine, debit: 0, credit: amount, description: `Refund distributor security deposit ${deposit.id}` },
      ],
      client: tx,
    });
    const treasuryUpdate = await tx.financialAccount.updateMany({
      where: { id: account.id, status: "ACTIVE", currentBalance: { gte: amount } },
      data: { currentBalance: { decrement: amount } },
    });
    if (treasuryUpdate.count !== 1) {
      throw fail("Treasury balance changed during deposit refund.", 409, "TREASURY_BALANCE_CONFLICT");
    }
    const cashTransaction = await tx.cashTransaction.create({
      data: {
        idempotencyKey: `DISTRIBUTOR_DEPOSIT_REFUND:${deposit.id}`,
        externalPaymentReference: normalizedReference,
        amount,
        type: "OUTFLOW",
        fromAccountId: account.id,
        category: "REFUND",
        partyName: distributor.name,
        invoiceNumber: normalizedReference,
        referenceId: deposit.id,
        description: `Refund of distributor security deposit ${deposit.id}`,
        date: now,
      },
    });
    const fullyRefunded = amount.equals(heldAmount.minus(refundedBefore));
    const refunded = await tx.distributorDeposit.update({
      where: { id: deposit.id },
      data: {
        status: fullyRefunded ? "REFUNDED" : "HELD",
        refundedAmount: refundedBefore.plus(amount),
        financialAccountId: account.id,
        refundReference: normalizedReference,
        refundEvidenceUrl: normalizedEvidence,
        refundRequestedAt: now,
        refundedAt: now,
        refundedByAccountId: normalizedAdmin,
        refundJournalEntryId: journal.id,
        refundCashTransactionId: cashTransaction.id,
        notes: normalizedNotes,
        updatedAt: now,
      },
    });
    await tx.distributor.update({
      where: { id: distributorId },
      data: { depositStatus: fullyRefunded ? "REFUNDED" : "HELD", depositAmount: heldAmount.minus(refundedBefore).minus(amount) },
    });
    await recordSystemAudit({
      ...actorContext,
      actorId: normalizedAdmin,
      actorRole: "ADMIN",
      portalSource: "ADMIN",
    }, {
      action: "DISTRIBUTOR_DEPOSIT_REFUND",
      entityType: "DistributorDeposit",
      entityId: deposit.id,
      beforeState: { status: "HELD", heldAmount: heldAmount.toFixed(2) },
      afterState: { status: fullyRefunded ? "REFUNDED" : "HELD", refundAmount: amount.toFixed(2), journalEntryId: journal.id },
    }, { client: tx });
    return { success: true, deposit: refunded, isReplay: false };
  }, { isolationLevel: "Serializable" });
};
