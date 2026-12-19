import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { postJournalEntry } from "./accountingPostingEngine.js";
import { parseNprAmountString } from "./accountingDecimal.js";
import { recordSystemAudit } from "./auditService.js";

const CONTROL_ACCOUNT_BY_OBLIGATION = {
  MANUFACTURER: {
    PAYABLE: {
      controlAccountCode: "2160",
      controlAccountType: "LIABILITY",
      sourceTypes: ["MANUFACTURER_PRODUCTION", "MANUFACTURER_DELIVERY_COGS", "MANUFACTURER_LOGISTICS"],
    },
    RECEIVABLE: {
      controlAccountCode: "2160",
      controlAccountType: "LIABILITY",
      sourceTypes: ["MANUFACTURER_DELIVERY_RETURN", "MANUFACTURER_DAMAGE_CLAIM"],
    },
  },
  DISTRIBUTOR: {
    PAYABLE: {
      controlAccountCode: "2190",
      controlAccountType: "LIABILITY",
      sourceTypes: [
        "DISTRIBUTOR_SERVICE_EARNING",
        "DISTRIBUTOR_DELIVERY_EARNING",
        "DISTRIBUTOR_TARGET_BONUS",
        "DISTRIBUTOR_SALARY_EARNING",
        "DISTRIBUTOR_DAMAGE_LOSS_CLAIM",
        "DISTRIBUTOR_CUSTOMER_REFUND",
      ],
    },
    RECEIVABLE: {
      controlAccountCode: "1190",
      controlAccountType: "ASSET",
      sourceTypes: [
        "DISTRIBUTOR_COD_SALE",
        "DISTRIBUTOR_HUB_SALE",
        "DISTRIBUTOR_HUB_SALE_RETURN",
      ],
    },
  },
};

const DAMAGE_CLAIM_CONTROL_ACCOUNT = {
  controlAccountCode: "1195",
  controlAccountType: "ASSET",
  sourceTypes: ["DISTRIBUTOR_DAMAGE_LOSS_CLAIM"],
};

const OFFSET_ACCOUNT_TYPES_BY_SIDE = {
  PAYABLE: ["ASSET", "COGS", "EXPENSE", "LIABILITY", "REVENUE"],
  RECEIVABLE: ["ASSET", "COGS", "EXPENSE", "LIABILITY", "REVENUE"],
};

const CONTROL_ACCOUNT_CODES = ["1190", "1195", "2160", "2190"];

const EXCLUDED_OFFSET_CODES = new Set([
  "1110", "1120", "1130", "1170", "1180", "1190", "1195",
  "2110", "2160", "2170", "2180", "2185", "2186", "2190", "2191", "2510",
]);

const fail = (message, statusCode = 409, code = "PARTY_OBLIGATION_ADJUSTMENT_REJECTED") => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const decimal = (value) => new Prisma.Decimal(String(value ?? "0"));

const getPolicy = (document) => {
  if (document.currency !== "NPR" || !["BILL", "INVOICE", "CREDIT_NOTE", "DEBIT_NOTE"].includes(document.documentType)) {
    return null;
  }
  const partyTypePolicy = CONTROL_ACCOUNT_BY_OBLIGATION[document.party?.partyType]?.[document.side];
  const mapping = document.party?.partyType === "DISTRIBUTOR" &&
    document.side === "RECEIVABLE" &&
    document.sourceType === "DISTRIBUTOR_DAMAGE_LOSS_CLAIM"
    ? DAMAGE_CLAIM_CONTROL_ACCOUNT
    : partyTypePolicy;
  if (!mapping?.sourceTypes.includes(document.sourceType)) return null;
  return {
    ...mapping,
    offsetAccountTypes: OFFSET_ACCOUNT_TYPES_BY_SIDE[document.side],
    controlDebitOnIncrease: document.party.partyType === "MANUFACTURER" && document.side === "RECEIVABLE"
      ? true
      : document.side === "RECEIVABLE"
        ? document.documentType !== "CREDIT_NOTE"
        : document.documentType === "CREDIT_NOTE",
  };
};

export const buildObligationAdjustmentJournalLines = ({
  document,
  amount,
  controlAccountCode,
  controlDebitOnIncrease,
  offsetAllocations,
  partyId,
  reason,
}) => {
  const increase = amount.greaterThan(0);
  const controlDebit = increase === controlDebitOnIncrease;
  const absoluteAmount = amount.abs();
  const description = `Open obligation adjustment for ${document.documentNumber}. ${reason}`;
  return [
    {
      accountCode: controlAccountCode,
      debit: controlDebit ? absoluteAmount : new Prisma.Decimal(0),
      credit: controlDebit ? new Prisma.Decimal(0) : absoluteAmount,
      accountingPartyId: partyId,
      description,
    },
    ...offsetAllocations.map((allocation) => ({
      accountId: allocation.accountId,
      debit: controlDebit ? new Prisma.Decimal(0) : allocation.amount,
      credit: controlDebit ? allocation.amount : new Prisma.Decimal(0),
      accountingPartyId: partyId,
      description,
    })),
  ];
};

export const getAdjustedDocumentStatus = ({ newAmount, allocatedAmount, remainingAmount }) => {
  if (remainingAmount.isZero()) {
    return newAmount.isZero() && allocatedAmount.isZero() ? "CANCELLED" : "PAID";
  }
  return allocatedAmount.isZero() ? "OPEN" : "PARTIALLY_PAID";
};

export const getOpenPartyObligations = async ({ client = prisma } = {}) => {
  const documents = await client.accountingDocument.findMany({
    where: {
      side: { in: ["RECEIVABLE", "PAYABLE"] },
      status: { in: ["OPEN", "PARTIALLY_PAID"] },
      party: { partyType: { in: ["MANUFACTURER", "DISTRIBUTOR"] } },
    },
    include: {
      party: { select: { partyType: true, sourceEntityId: true, displayName: true } },
      adjustments: {
        orderBy: { createdAt: "desc" },
        take: 5,
        select: {
          id: true,
          amountBefore: true,
          amountAfter: true,
          remainingBefore: true,
          remainingAfter: true,
          reason: true,
          evidenceReference: true,
          adjustedByAccountId: true,
          approvedByAccountId: true,
          createdAt: true,
          journalEntry: { select: { journalNumber: true } },
          offsetLines: {
            select: {
              id: true,
              debit: true,
              credit: true,
              account: { select: { accountCode: true, accountName: true } },
            },
          },
        },
      },
    },
    orderBy: [{ dueDate: "asc" }, { issueDate: "asc" }, { createdAt: "asc" }],
    take: 300,
  });
  const [offsetAccounts, controlAccounts] = await Promise.all([
    client.account.findMany({
      where: {
        isActive: true,
        accountType: { in: [...new Set(Object.values(OFFSET_ACCOUNT_TYPES_BY_SIDE).flat())] },
        subAccounts: { none: {} },
        treasuryAccounts: { none: {} },
        NOT: { accountCode: { in: [...EXCLUDED_OFFSET_CODES] } },
      },
      select: { id: true, accountCode: true, accountName: true, accountType: true },
      orderBy: { accountCode: "asc" },
    }),
    client.account.findMany({
      where: { accountCode: { in: CONTROL_ACCOUNT_CODES } },
      select: { accountCode: true, accountType: true, isActive: true },
    }),
  ]);
  const controlAccountByCode = new Map(controlAccounts.map((account) => [account.accountCode, account]));

  return documents.map((document) => {
    const policy = getPolicy(document);
    const supportedOffsetAccounts = policy
      ? offsetAccounts.filter((account) => policy.offsetAccountTypes.includes(account.accountType))
      : [];
    const controlAccount = policy ? controlAccountByCode.get(policy.controlAccountCode) : null;
    const balanceConsistent = decimal(document.originalAmount)
      .equals(decimal(document.allocatedAmount).plus(decimal(document.remainingAmount)));
    return {
      id: document.id,
      documentNumber: document.documentNumber,
      documentType: document.documentType,
      side: document.side,
      sourceType: document.sourceType,
      sourceId: document.sourceId,
      currency: document.currency,
      originalAmount: document.originalAmount.toString(),
      allocatedAmount: document.allocatedAmount.toString(),
      remainingAmount: document.remainingAmount.toString(),
      status: document.status,
      issueDate: document.issueDate,
      dueDate: document.dueDate,
      notes: document.notes,
      party: document.party,
      adjustable: Boolean(
        policy &&
        controlAccount?.isActive &&
        controlAccount.accountType === policy.controlAccountType &&
        supportedOffsetAccounts.length > 0 &&
        balanceConsistent,
      ),
      adjustmentUnavailableReason: policy
        ? !balanceConsistent
          ? "The document balance is inconsistent and must be reconciled before adjustment."
          : !controlAccount?.isActive || controlAccount.accountType !== policy.controlAccountType
          ? `Required control account ${policy.controlAccountCode} must be active and have type ${policy.controlAccountType}.`
          : !supportedOffsetAccounts.length
            ? `No active, non-Treasury offset account is available for ${document.side.toLowerCase()} adjustments.`
            : null
        : "This source type has no approved control-account adjustment mapping.",
      offsetAccounts: supportedOffsetAccounts,
      adjustments: document.adjustments,
    };
  });
};

const normalizeOffsetAllocations = (rawOffsetAllocations, adjustmentAmount) => {
  if (!Array.isArray(rawOffsetAllocations) || rawOffsetAllocations.length < 1 || rawOffsetAllocations.length > 20) {
    throw fail("Provide between 1 and 20 offset-account allocations.", 400, "INVALID_OFFSET_ALLOCATIONS");
  }
  const seenAccountIds = new Set();
  const allocations = rawOffsetAllocations.map((allocation) => {
    if (!allocation || typeof allocation !== "object" || Array.isArray(allocation)) {
      throw fail("Each offset allocation must include an account and amount.", 400, "INVALID_OFFSET_ALLOCATIONS");
    }
    const accountId = String(allocation.accountId || "").trim();
    if (!accountId || accountId.length > 191 || seenAccountIds.has(accountId)) {
      throw fail("Offset accounts must be provided once each.", 400, "INVALID_OFFSET_ALLOCATIONS");
    }
    seenAccountIds.add(accountId);
    return {
      accountId,
      amount: parseNprAmountString(String(allocation.amount ?? ""), "Offset allocation amount", { allowZero: false }),
    };
  });
  const allocatedTotal = allocations.reduce((total, allocation) => total.plus(allocation.amount), new Prisma.Decimal(0));
  if (!allocatedTotal.equals(adjustmentAmount.abs())) {
    throw fail("Offset-account allocations must add up exactly to the absolute adjustment amount.", 400, "OFFSET_ALLOCATION_TOTAL_MISMATCH");
  }
  return allocations;
};

export const applyOpenPartyObligationAdjustment = async ({
  approvalId,
  documentId,
  adjustmentAmount: rawAdjustmentAmount,
  expectedOriginalAmount: rawExpectedOriginalAmount,
  expectedAllocatedAmount: rawExpectedAllocatedAmount,
  expectedRemainingAmount: rawExpectedRemainingAmount,
  offsetAllocations: rawOffsetAllocations,
  reason,
  evidenceReference,
  adjustedByAccountId,
  approvedByAccountId,
  auditContext = {},
  client = prisma,
} = {}) => {
  const delta = parseNprAmountString(String(rawAdjustmentAmount ?? ""), "Adjustment amount", {
    allowNegative: true,
    allowZero: false,
  });
  const expectedOriginalAmount = parseNprAmountString(String(rawExpectedOriginalAmount ?? ""), "Expected current amount", { allowZero: false });
  const expectedAllocatedAmount = parseNprAmountString(String(rawExpectedAllocatedAmount ?? ""), "Expected allocated amount", { allowZero: true });
  const expectedRemainingAmount = parseNprAmountString(String(rawExpectedRemainingAmount ?? ""), "Expected remaining amount", { allowZero: false });
  const offsetAllocations = normalizeOffsetAllocations(rawOffsetAllocations, delta);
  const normalizedReason = String(reason || "").trim();
  const normalizedEvidence = String(evidenceReference || "").trim();
  if (normalizedReason.length < 3 || normalizedReason.length > 2000) {
    throw fail("Provide an adjustment reason of 3 to 2000 characters.", 400, "ADJUSTMENT_REASON_REQUIRED");
  }
  if (!normalizedEvidence || normalizedEvidence.length > 191) {
    throw fail("Provide an evidence reference of 1 to 191 characters.", 400, "ADJUSTMENT_EVIDENCE_REQUIRED");
  }
  if (!approvalId || !documentId || !adjustedByAccountId || !approvedByAccountId) {
    throw fail("Adjustment approval, document, account, and Admin references are required.", 400);
  }

  const document = await client.accountingDocument.findUnique({
    where: { id: documentId },
    include: { party: true },
  });
  if (!document) throw fail("Accounting document was not found.", 404, "ACCOUNTING_DOCUMENT_NOT_FOUND");
  const policy = getPolicy(document);
  if (!policy) throw fail("This obligation source is not eligible for Admin amount adjustment.", 409, "UNSUPPORTED_OBLIGATION_SOURCE");
  if (!["OPEN", "PARTIALLY_PAID"].includes(document.status)) {
    throw fail("Only open or partially paid obligations can be adjusted.", 409, "OBLIGATION_NOT_OPEN");
  }
  if (
    !decimal(document.originalAmount).equals(expectedOriginalAmount) ||
    !decimal(document.allocatedAmount).equals(expectedAllocatedAmount) ||
    !decimal(document.remainingAmount).equals(expectedRemainingAmount)
  ) {
    throw fail("The obligation changed after this request was submitted. Refresh and submit a new adjustment.", 409, "OBLIGATION_CHANGED");
  }

  const originalAmount = decimal(document.originalAmount);
  const allocatedAmount = decimal(document.allocatedAmount);
  const remainingAmount = decimal(document.remainingAmount);
  if (!originalAmount.equals(allocatedAmount.plus(remainingAmount))) {
    throw fail("The obligation balance does not reconcile to allocated and remaining amounts; reconcile it before adjusting.", 409, "OBLIGATION_BALANCE_INCONSISTENT");
  }
  const newAmount = parseNprAmountString(originalAmount.plus(delta).toFixed(2), "Adjusted obligation amount", { allowZero: true });
  if (newAmount.lessThan(allocatedAmount)) {
    throw fail("The new amount cannot be less than the amount already allocated or paid.", 400, "ADJUSTMENT_BELOW_ALLOCATED_AMOUNT");
  }

  const controlAccount = await client.account.findUnique({
    where: { accountCode: policy.controlAccountCode },
    select: { id: true, accountCode: true, accountType: true, isActive: true },
  });
  if (!controlAccount || !controlAccount.isActive || controlAccount.accountType !== policy.controlAccountType) {
    throw fail(
      `Required control account ${policy.controlAccountCode} must be active and have type ${policy.controlAccountType}.`,
      409,
      "OBLIGATION_CONTROL_ACCOUNT_UNAVAILABLE",
    );
  }
  const offsetAccounts = await client.account.findMany({
    where: {
      id: { in: offsetAllocations.map((allocation) => allocation.accountId) },
      isActive: true,
      accountType: { in: policy.offsetAccountTypes },
      subAccounts: { none: {} },
      treasuryAccounts: { none: {} },
      NOT: { accountCode: { in: [...EXCLUDED_OFFSET_CODES] } },
    },
    select: { id: true, accountCode: true, accountName: true, accountType: true },
  });
  const offsetAccountById = new Map(offsetAccounts.map((account) => [account.id, account]));
  if (offsetAccounts.length !== offsetAllocations.length) {
    throw fail("Every offset account must be active, postable, non-Treasury, and compatible with this obligation.", 400, "INVALID_ADJUSTMENT_ACCOUNT");
  }
  const resolvedOffsetAllocations = offsetAllocations.map((allocation) => ({
    ...allocation,
    account: offsetAccountById.get(allocation.accountId),
  }));

  const updatedRemaining = newAmount.minus(allocatedAmount);
  const updatedStatus = getAdjustedDocumentStatus({
    newAmount,
    allocatedAmount,
    remainingAmount: updatedRemaining,
  });
  const changed = await client.accountingDocument.updateMany({
    where: {
      id: document.id,
      originalAmount: document.originalAmount,
      allocatedAmount: document.allocatedAmount,
      remainingAmount: document.remainingAmount,
      status: document.status,
    },
    data: {
      originalAmount: newAmount,
      remainingAmount: updatedRemaining,
      status: updatedStatus,
    },
  });
  if (changed.count !== 1) {
    throw fail("The obligation changed during adjustment. Refresh and submit a new request.", 409, "OBLIGATION_CHANGED");
  }

  const adjustmentId = randomUUID();
  const adjustmentAmount = delta.abs();
  const journalLines = buildObligationAdjustmentJournalLines({
    document,
    amount: delta,
    controlAccountCode: controlAccount.accountCode,
    controlDebitOnIncrease: policy.controlDebitOnIncrease,
    offsetAllocations: resolvedOffsetAllocations,
    partyId: document.partyId,
    reason: normalizedReason,
  });
  const journalEntry = await postJournalEntry({
    transactionDate: new Date(),
    sourceType: "PARTY_OPEN_OBLIGATION_ADJUSTMENT",
    sourceId: adjustmentId,
    idempotencyKey: `PARTY_OPEN_OBLIGATION_ADJUSTMENT:${approvalId}`,
    referenceNumber: `OBL-${document.documentNumber}`,
    description: `Admin-approved open obligation adjustment for ${document.party.displayName} (${document.documentNumber})`,
    createdBy: approvedByAccountId,
    lines: journalLines,
    client,
  });
  const adjustment = await client.accountingDocumentAdjustment.create({
    data: {
      id: adjustmentId,
      approvalId,
      documentId: document.id,
      journalEntryId: journalEntry.id,
      amountBefore: originalAmount,
      amountAfter: newAmount,
      remainingBefore: remainingAmount,
      remainingAfter: updatedRemaining,
      reason: normalizedReason,
      evidenceReference: normalizedEvidence,
      adjustedByAccountId,
      approvedByAccountId,
      offsetLines: {
        create: journalLines.slice(1).map((line) => ({
          accountId: line.accountId,
          debit: line.debit,
          credit: line.credit,
        })),
      },
    },
    include: {
      offsetLines: {
        include: { account: { select: { accountCode: true, accountName: true } } },
      },
    },
  });
  await recordSystemAudit({
    ...auditContext,
    actorId: approvedByAccountId,
    actorRole: "ADMIN",
    portalSource: "ADMIN",
  }, {
    action: "PARTY_OPEN_OBLIGATION_ADJUSTED",
    entityType: "AccountingDocument",
    entityId: document.id,
    beforeState: {
      originalAmount: originalAmount.toFixed(2),
      allocatedAmount: allocatedAmount.toFixed(2),
      remainingAmount: remainingAmount.toFixed(2),
      status: document.status,
    },
    afterState: {
      originalAmount: newAmount.toFixed(2),
      allocatedAmount: allocatedAmount.toFixed(2),
      remainingAmount: updatedRemaining.toFixed(2),
      status: updatedStatus,
      adjustmentId: adjustment.id,
      journalEntryId: journalEntry.id,
      adjustmentAmount: adjustmentAmount.toFixed(2),
      direction: delta.isPositive() ? "INCREASE" : "DECREASE",
      offsetAllocations: adjustment.offsetLines.map((line) => ({
        accountCode: line.account.accountCode,
        debit: line.debit.toFixed(2),
        credit: line.credit.toFixed(2),
      })),
      reason: normalizedReason,
      evidenceReference: normalizedEvidence,
    },
  }, { client });

  return {
    adjustmentId: adjustment.id,
    documentId: document.id,
    journalEntryId: journalEntry.id,
    journalNumber: journalEntry.journalNumber,
    amountBefore: originalAmount.toFixed(2),
    amountAfter: newAmount.toFixed(2),
    remainingBefore: remainingAmount.toFixed(2),
    remainingAfter: updatedRemaining.toFixed(2),
    status: updatedStatus,
  };
};
