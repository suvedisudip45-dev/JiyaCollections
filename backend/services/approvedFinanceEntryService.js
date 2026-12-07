import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { recordSystemAudit } from "./auditService.js";
import {
  allocatePaymentToDocuments,
  createAccountingDocument,
} from "./accountingSubledgerService.js";
import {
  postDirectIncomeAccounting,
  postExpenseAccounting,
} from "./accountingPostingEngine.js";
import {
  accountingDecimal,
} from "./accountingDecimal.js";
import {
  calculateOperatingExpenseVat,
  getOperatingExpenseTaxableAmount,
} from "./operatingExpenseDecimalService.js";
import {
  findDirectIncomeReplay,
} from "./directIncomeIdempotencyService.js";
import {
  findOperatingExpenseReplay,
} from "./operatingExpenseIdempotencyService.js";
import { validateTreasuryPayoutAccount } from "./treasuryAccountingService.js";

const fail = (message, statusCode = 409, code = "APPROVED_FINANCE_ENTRY_ERROR") =>
  Object.assign(new Error(message), { statusCode, code });

export const recordApprovedDirectIncome = async ({
  approval,
  reviewer,
  auditContext = {},
  client = prisma,
  treasuryValidator = validateTreasuryPayoutAccount,
  incomePoster = postDirectIncomeAccounting,
  auditWriter = recordSystemAudit,
} = {}) => {
  const { requestKey, payloadHash, payload } = approval;
  const replay = await findDirectIncomeReplay({
    client,
    idempotencyKey: requestKey,
    payloadHash,
  });
  if (replay) return { entityType: "DirectIncome", entityId: replay.income.id, isReplay: true };

  const amount = new Prisma.Decimal(String(payload.amount));
  const transactionDate = new Date(payload.date || approval.createdAt);
  if (!amount.isPositive() || Number.isNaN(transactionDate.getTime())) {
    throw fail("Approved Other Income details are invalid.", 400, "INVALID_APPROVED_INCOME");
  }
  const treasuryAccount = await client.financialAccount.findUnique({
    where: { id: payload.toAccountId },
  });
  const mappedAccount = await treasuryValidator(treasuryAccount, client);
  const credited = await client.financialAccount.updateMany({
    where: { id: payload.toAccountId, status: "ACTIVE", currency: "NPR" },
    data: { currentBalance: { increment: amount } },
  });
  if (credited.count !== 1) {
    throw fail("The selected Treasury account changed or is no longer active.", 409, "TREASURY_ACCOUNT_CHANGED");
  }
  const updatedAccount = await client.financialAccount.findUnique({
    where: { id: payload.toAccountId },
  });
  const income = await client.directIncome.create({
    data: {
      idempotencyKey: requestKey,
      requestPayloadHash: payloadHash,
      title: payload.title,
      category: "OTHER",
      amount,
      toAccountId: payload.toAccountId,
      payerName: payload.payerName,
      invoiceNumber: payload.invoiceNumber || null,
      date: transactionDate,
      notes: payload.notes || null,
      createdBy: approval.makerAccountId,
    },
  });
  const cashTransaction = await client.cashTransaction.create({
    data: {
      idempotencyKey: `DIRECT_INCOME:${requestKey}`,
      amount,
      date: transactionDate,
      type: "INFLOW",
      toAccountId: payload.toAccountId,
      category: "MISC_INFLOW",
      partyName: payload.payerName,
      invoiceNumber: payload.invoiceNumber || "",
      referenceId: income.id,
      description: `Other Income: ${payload.title} from ${payload.payerName}`,
    },
  });
  const journalEntry = await incomePoster({
    incomeId: income.id,
    category: income.category,
    title: income.title,
    amount: income.amount,
    depositAccountCode: mappedAccount.accountCode,
    payerName: payload.payerName,
    invoiceNumber: payload.invoiceNumber,
    transactionDate,
    client,
  });
  if (!journalEntry?.id) throw new Error("Other income journal was not posted.");
  await auditWriter({
    ...auditContext,
    actorId: reviewer.accountId,
    actorRole: reviewer.role,
    portalSource: "ADMIN",
  }, {
    action: "DIRECT_INCOME_APPROVED_AND_POSTED",
    entityType: "DirectIncome",
    entityId: income.id,
    afterState: {
      amount: amount.toFixed(2),
      category: "OTHER",
      toAccountId: payload.toAccountId,
      makerAccountId: approval.makerAccountId,
      reviewerAccountId: reviewer.accountId,
      approvalRequestId: approval.id,
      cashTransactionId: cashTransaction.id,
      journalEntryId: journalEntry.id,
      treasuryBalance: accountingDecimal(updatedAccount.currentBalance).toFixed(2),
    },
  }, { client });
  return {
    entityType: "DirectIncome",
    entityId: income.id,
    cashTransactionId: cashTransaction.id,
    journalEntryId: journalEntry.id,
    amount: amount.toFixed(2),
    status: "POSTED",
  };
};

export const recordApprovedPaidOperatingExpense = async ({
  approval,
  reviewer,
  auditContext = {},
  client = prisma,
  treasuryValidator = validateTreasuryPayoutAccount,
  expensePoster = postExpenseAccounting,
  documentCreator = createAccountingDocument,
  paymentAllocator = allocatePaymentToDocuments,
  auditWriter = recordSystemAudit,
} = {}) => {
  const { requestKey, payload } = approval;
  const replay = await findOperatingExpenseReplay({
    client,
    idempotencyKey: requestKey,
    payloadHash: payload.requestPayloadHash,
  });
  if (replay) {
    const [cashTransaction, journalEntry] = await Promise.all([
      client.cashTransaction.findUnique({
        where: { idempotencyKey: `OPERATING_EXPENSE_PAYMENT:${requestKey}` },
      }),
      client.journalEntry.findFirst({
        where: { sourceType: "EXPENSE_PAYMENT", sourceId: replay.expense.id },
        select: { id: true, status: true },
      }),
    ]);
    if (!cashTransaction || !journalEntry || journalEntry.status !== "POSTED") {
      throw fail("The prior paid-expense records are incomplete and require reconciliation.", 409, "EXPENSE_REPLAY_INCOMPLETE");
    }
    return {
      entityType: "OperatingExpense",
      entityId: replay.expense.id,
      journalEntryId: journalEntry.id,
      isReplay: true,
    };
  }

  const amount = new Prisma.Decimal(String(payload.amount));
  const vatAmount = calculateOperatingExpenseVat({
    amount,
    isVatBill: payload.isVatBill,
    vatAmount: payload.vatAmount,
    purchaseVatRate: payload.purchaseVatRate,
  });
  const transactionDate = new Date(payload.date || approval.createdAt);
  if (!amount.isPositive() || Number.isNaN(transactionDate.getTime())) {
    throw fail("Approved paid-expense details are invalid.", 400, "INVALID_APPROVED_EXPENSE");
  }
  const vendorParty = payload.accountingPartyId
    ? await client.accountingParty.findUnique({ where: { id: payload.accountingPartyId } })
    : null;
  if (
    payload.accountingPartyId
    && (
      !vendorParty
      || vendorParty.partyType !== "VENDOR"
      || vendorParty.status !== "ACTIVE"
      || vendorParty.displayName !== payload.vendorName
    )
  ) {
    throw fail("The selected supplier is no longer active.", 409, "EXPENSE_VENDOR_CHANGED");
  }
  const vendorName = vendorParty?.displayName || payload.vendorName;
  const treasuryAccount = await client.financialAccount.findUnique({
    where: { id: payload.paymentAccountId },
  });
  const mappedAccount = await treasuryValidator(treasuryAccount, client);
  const availableBalance = accountingDecimal(treasuryAccount.currentBalance || "0")
    .minus(accountingDecimal(treasuryAccount.reservedBalance || "0"));
  if (availableBalance.lessThan(amount)) {
    throw fail(
      `Insufficient unreserved funds in ${treasuryAccount.accountName}. Available Rs ${availableBalance.toFixed(2)}, required Rs ${amount.toFixed(2)}.`,
      409,
      "INSUFFICIENT_TREASURY_FUNDS",
    );
  }
  const debited = await client.financialAccount.updateMany({
    where: {
      id: payload.paymentAccountId,
      status: "ACTIVE",
      currency: "NPR",
      currentBalance: { gte: amount },
    },
    data: { currentBalance: { decrement: amount } },
  });
  if (debited.count !== 1) {
    throw fail("Treasury balance is insufficient or changed before approval execution.", 409, "INSUFFICIENT_TREASURY_FUNDS");
  }
  const updatedAccount = await client.financialAccount.findUnique({
    where: { id: payload.paymentAccountId },
  });
  const expense = await client.operatingExpense.create({
    data: {
      accountingPartyId: vendorParty?.id || null,
      title: payload.title,
      category: payload.category,
      amount,
      isVatBill: payload.isVatBill,
      vatAmount,
      supplierVatNumber: payload.supplierVatNumber || null,
      invoiceEvidenceUrl: payload.invoiceEvidenceUrl || null,
      purchaseTaxableAmount: payload.isVatBill ? getOperatingExpenseTaxableAmount(amount, vatAmount) : null,
      purchaseVatRate: payload.isVatBill ? payload.purchaseVatRate : null,
      purchaseVatStatus: payload.isVatBill ? "PENDING_REVIEW" : "NOT_CLAIMED",
      date: transactionDate,
      paymentMethod: payload.paymentMethod,
      paymentStatus: "PAID",
      paidAmount: amount,
      payableAmount: "0",
      financialAccountId: payload.paymentAccountId,
      payableId: null,
      vendorName,
      invoiceNumber: payload.invoiceNumber || null,
      idempotencyKey: requestKey,
      requestPayloadHash: payload.requestPayloadHash,
      notes: payload.notes || null,
      createdBy: approval.makerAccountId,
    },
  });
  const billDocument = vendorParty
    ? await documentCreator({
      documentType: "BILL",
      documentNumber: `EXP-BILL-${expense.id}`,
      partyId: vendorParty.id,
      side: "PAYABLE",
      sourceType: "OPERATING_EXPENSE",
      sourceId: expense.id,
      issueDate: transactionDate,
      amount,
      idempotencyKey: `OPERATING_EXPENSE_BILL:${expense.id}`,
      notes: payload.invoiceNumber
        ? `Supplier invoice reference: ${payload.invoiceNumber}`
        : "Supplier bill recorded through Admin operating expenses.",
    }, { client })
    : null;
  const cashTransaction = await client.cashTransaction.create({
    data: {
      idempotencyKey: `OPERATING_EXPENSE_PAYMENT:${requestKey}`,
      amount,
      date: transactionDate,
      type: "OUTFLOW",
      fromAccountId: payload.paymentAccountId,
      category: "EXPENSE",
      partyName: vendorName,
      invoiceNumber: payload.invoiceNumber || "",
      referenceId: expense.id,
      description: `Expense: ${payload.title} (${payload.category}) to ${vendorName}`,
    },
  });
  const journalEntry = await expensePoster({
    expenseId: expense.id,
    category: expense.category,
    title: expense.title,
    amount: expense.amount,
    paidFromAccountCode: mappedAccount.accountCode,
    isPayable: false,
    payeeName: expense.vendorName,
    transactionDate,
    accountingPartyId: vendorParty?.id || null,
    client,
    throwOnError: true,
  });
  if (!journalEntry?.id) throw new Error("Expense journal was not posted.");
  if (billDocument) {
    const allocation = await paymentAllocator({
      partyId: vendorParty.id,
      side: "PAYABLE",
      amount,
      journalEntryId: journalEntry.id,
      allocationType: "CASH",
      targetDocumentIds: [billDocument.id],
      idempotencyKey: `OPERATING_EXPENSE_PAYMENT:${expense.id}`,
    }, { client });
    if (!allocation.unallocatedAmount.isZero()) {
      throw new Error("The paid expense could not be fully allocated to its supplier bill.");
    }
  }
  await auditWriter({
    ...auditContext,
    actorId: reviewer.accountId,
    actorRole: reviewer.role,
    portalSource: "ADMIN",
  }, {
    action: "OPERATING_EXPENSE_APPROVED_AND_PAID",
    entityType: "OperatingExpense",
    entityId: expense.id,
    afterState: {
      amount: amount.toFixed(2),
      category: expense.category,
      paymentStatus: expense.paymentStatus,
      accountingPartyId: vendorParty?.id || null,
      accountingDocumentId: billDocument?.id || null,
      cashTransactionId: cashTransaction.id,
      journalEntryId: journalEntry.id,
      approvalRequestId: approval.id,
      makerAccountId: approval.makerAccountId,
      reviewerAccountId: reviewer.accountId,
      treasuryBalance: accountingDecimal(updatedAccount.currentBalance).toFixed(2),
    },
  }, { client });
  return {
    entityType: "OperatingExpense",
    entityId: expense.id,
    journalEntryId: journalEntry.id,
    amount: amount.toFixed(2),
    status: "PAID",
  };
};
