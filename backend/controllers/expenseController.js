import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import {
  assertOperatingExpenseNotPosted,
  findOperatingExpenseReplay,
  hashOperatingExpenseRequest,
  normalizeOperatingExpenseIdempotencyKey,
} from "../services/operatingExpenseIdempotencyService.js";
import {
  findDirectIncomeReplay,
  normalizeDirectIncomeIdempotencyKey,
} from "../services/directIncomeIdempotencyService.js";
import { prisma } from "../config/db.js";
import { getPagination, paginatedResponse } from "../utils/pagination.js";
import {
  postExpenseAccounting,
} from "../services/accountingPostingEngine.js";
import {
  allocatePaymentToDocuments,
  createAccountingDocument,
} from "../services/accountingSubledgerService.js";
import { reviewOperatingExpenseInputVat } from "../services/purchaseVatService.js";
import { recordSystemAudit } from "../services/auditService.js";
import { requestAccountingActionApproval } from "../services/accountingActionApprovalService.js";
import { validateTreasuryPayoutAccount } from "../services/treasuryAccountingService.js";
import {
  resolveCalendarDateFilterInput,
  resolveCalendarDateInput,
} from "../services/nepaliFiscalCalendar.js";
import {
  accountingDecimal,
  addDecimals,
  parseNprAmountString,
  serializeAccountingValue,
} from "../services/accountingDecimal.js";
import {
  calculateOperatingExpenseVat,
  getOperatingExpenseTaxableAmount,
  normalizeExpenseAmount,
} from "../services/operatingExpenseDecimalService.js";

const serializeExpense = (expense, hasPostedJournal = true) => {
  if (!expense) return expense;
  const { idempotencyKey, requestPayloadHash, ...safeExpense } = expense;
  return serializeAccountingValue({ ...safeExpense, hasPostedJournal });
};

const serializeDirectIncome = (income) => {
  if (!income) return income;
  const { idempotencyKey, requestPayloadHash, ...safeIncome } = income;
  return serializeAccountingValue(safeIncome);
};

const normalizeLegacyIncomeAmount = (value, fieldName) => {
  let amountValue;
  try {
    amountValue = new Prisma.Decimal(String(value));
  } catch {
    throw Object.assign(new Error(`${fieldName} must be a valid decimal amount.`), { statusCode: 400 });
  }
  if (!amountValue.isFinite() || amountValue.isNegative()) {
    throw Object.assign(new Error(`${fieldName} must be a non-negative finite amount.`), { statusCode: 400 });
  }
  const normalized = amountValue.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (normalized.greaterThan("999999999999999999.99")) {
    throw Object.assign(new Error(`${fieldName} exceeds the supported amount range.`), { statusCode: 400, code: "INCOME_AMOUNT_OUT_OF_RANGE" });
  }
  return normalized;
};

const isHttpUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
};

// STANDARD BASE CATEGORIES
export const STANDARD_EXPENSE_CATEGORIES = [
  { code: "PRINTING", name: "Printing & Packaging", color: "#3b82f6" },
  { code: "SALARIES", name: "Staff Salaries & Wages", color: "#10b981" },
  { code: "RENT", name: "Office & Hub Rent", color: "#8b5cf6" },
  { code: "MARKETING", name: "Marketing & Advertising", color: "#f59e0b" },
  { code: "ELECTRICITY", name: "Electricity & Power", color: "#ec4899" },
  { code: "UTILITIES", name: "Internet & Water", color: "#06b6d4" },
  { code: "MAINTENANCE", name: "Repairs & Maintenance", color: "#64748b" },
  { code: "MISCELLANEOUS", name: "Miscellaneous Overhead", color: "#6b7280" },
];

export const STANDARD_INCOME_CATEGORIES = [
  { code: "DIRECT_SALES", name: "Direct Storefront Sales", color: "#10b981" },
  { code: "SCRAP_SALES", name: "Scrap & Fabric Waste Sales", color: "#06b6d4" },
  { code: "CUSTOM_WORK", name: "Custom Stitching / Designing", color: "#8b5cf6" },
  { code: "PRINTING_SERVICE", name: "Printing & Merch Services", color: "#3b82f6" },
  { code: "COMMISSION", name: "Affiliate & Partner Commission", color: "#f59e0b" },
  { code: "OTHER", name: "Other Direct Incomes", color: "#6b7280" },
];

// ==========================================
// 1. DYNAMIC CATEGORIES MANAGEMENT
// ==========================================
export const getFinancialCategories = async (req, res) => {
  try {
    const { type } = req.query; // EXPENSE or INCOME
    const where = { isActive: true };
    if (type) where.type = type.toUpperCase();

    const customCategories = await prisma.financialCategory.findMany({
      where,
      orderBy: { name: "asc" },
    });

    const expenseCategories = [
      ...STANDARD_EXPENSE_CATEGORIES,
      ...customCategories.filter((c) => c.type === "EXPENSE"),
    ];

    const incomeCategories = [
      ...STANDARD_INCOME_CATEGORIES,
      ...customCategories.filter((c) => c.type === "INCOME"),
    ];

    res.json({
      success: true,
      categories: {
        expense: expenseCategories,
        income: incomeCategories,
        custom: customCategories,
      },
    });
  } catch (error) {
    console.error("getFinancialCategories error:", error);
    res.json({
      success: true,
      categories: {
        expense: STANDARD_EXPENSE_CATEGORIES,
        income: STANDARD_INCOME_CATEGORIES,
        custom: [],
      },
    });
  }
};

export const createFinancialCategory = async (req, res) => {
  try {
    const { name, type, description, color } = req.body;
    if (!name || !type) {
      return res.json({ success: false, message: "Category name and type (EXPENSE/INCOME) are required" });
    }

    const code = name.trim().toUpperCase().replace(/[^A-Z0-9]/g, "_");

    const category = await prisma.financialCategory.upsert({
      where: { code },
      update: {
        name: name.trim(),
        type: type.toUpperCase(),
        description: description?.trim() || null,
        color: color || "#6366f1",
        isActive: true,
      },
      create: {
        name: name.trim(),
        code,
        type: type.toUpperCase(),
        description: description?.trim() || null,
        color: color || "#6366f1",
        isActive: true,
      },
    });

    res.json({ success: true, message: "Financial category saved successfully", category });
  } catch (error) {
    console.error("createFinancialCategory error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const deleteFinancialCategory = async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.json({ success: false, message: "Category ID is required" });

    await prisma.financialCategory.update({
      where: { id },
      data: { isActive: false },
    });

    res.json({ success: true, message: "Category deactivated successfully" });
  } catch (error) {
    console.error("deleteFinancialCategory error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const getExpenseVendors = async (req, res) => {
  try {
    const vendors = await prisma.accountingParty.findMany({
      where: { partyType: "VENDOR", status: "ACTIVE" },
      select: { id: true, sourceEntityId: true, displayName: true, legalName: true },
      orderBy: [{ displayName: "asc" }, { id: "asc" }],
    });
    return res.status(200).json({ success: true, vendors });
  } catch (error) {
    console.error("getExpenseVendors error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "EXPENSE_VENDOR_QUERY_ERROR",
      message: error.message || "Supplier records could not be loaded.",
    });
  }
};

export const createExpenseVendor = async (req, res) => {
  try {
    const idempotencyKey = normalizeOperatingExpenseIdempotencyKey(
      req.get?.("Idempotency-Key") || req.body?.idempotencyKey,
    );
    const displayName = String(req.body?.displayName || "").trim();
    const legalName = String(req.body?.legalName || "").trim() || null;
    if (!displayName || displayName.length > 255 || (legalName && legalName.length > 255)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_EXPENSE_VENDOR",
        message: "Supplier display name is required and names must not exceed 255 characters.",
      });
    }

    const sourceEntityId = `ADMIN:${createHash("sha256").update(idempotencyKey).digest("hex")}`;
    const actorId = req.auth?.accountId || req.auth?.userId || req.auth?.id || null;
    const execute = async (tx) => {
      const existing = await tx.accountingParty.findUnique({
        where: { partyType_sourceEntityId: { partyType: "VENDOR", sourceEntityId } },
      });
      if (existing) {
        if (existing.displayName !== displayName || existing.legalName !== legalName) {
          const error = new Error("This Idempotency-Key was already used with a different supplier identity.");
          error.statusCode = 409;
          error.code = "IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { vendor: existing, replayed: true };
      }

      const vendor = await tx.accountingParty.create({
        data: {
          partyType: "VENDOR",
          sourceEntityId,
          displayName,
          legalName,
          currency: "NPR",
          status: "ACTIVE",
        },
        select: { id: true, sourceEntityId: true, displayName: true, legalName: true },
      });
      await recordSystemAudit(
        {
          actorId,
          actorRole: "ADMIN",
          portalSource: "ADMIN",
          ipAddress: req.ip,
          userAgent: req.get?.("user-agent"),
          correlationId: req.id,
        },
        {
          action: "ACCOUNTING_VENDOR_CREATED",
          entityType: "AccountingParty",
          entityId: vendor.id,
          afterState: { partyType: "VENDOR", displayName, legalName },
        },
        { client: tx },
      );
      return { vendor, replayed: false };
    };

    const result = await prisma.$transaction(execute, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    return res.status(result.replayed ? 200 : 201).json({
      success: true,
      replayed: result.replayed,
      vendor: result.vendor,
    });
  } catch (error) {
    if (error.code === "P2002") {
      const idempotencyKey = String(req.get?.("Idempotency-Key") || req.body?.idempotencyKey || "").trim();
      if (idempotencyKey) {
        const sourceEntityId = `ADMIN:${createHash("sha256").update(idempotencyKey).digest("hex")}`;
        const existing = await prisma.accountingParty.findUnique({
          where: { partyType_sourceEntityId: { partyType: "VENDOR", sourceEntityId } },
          select: { id: true, sourceEntityId: true, displayName: true, legalName: true },
        });
        if (existing) {
          const displayName = String(req.body?.displayName || "").trim();
          const legalName = String(req.body?.legalName || "").trim() || null;
          if (existing.displayName === displayName && existing.legalName === legalName) {
            return res.status(200).json({ success: true, replayed: true, vendor: existing });
          }
          return res.status(409).json({
            success: false,
            code: "IDEMPOTENCY_KEY_REUSED",
            message: "This Idempotency-Key was already used with a different supplier identity.",
          });
        }
      }
    }
    console.error("createExpenseVendor error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "EXPENSE_VENDOR_CREATE_ERROR",
      message: error.message || "Supplier record could not be created.",
    });
  }
};

// ==========================================
// 2. CREATE EXPENSE (WITH SOLVENCY & AUTO-PAYABLE)
// ==========================================
export const createExpense = async (req, res) => {
  let idempotencyKey;
  let payloadHash;
  try {
    const {
      title,
      category,
      amount,
      accountingPartyId,
      isVatBill,
      vatAmount,
      purchaseVatRate,
      supplierVatNumber,
      invoiceEvidenceUrl,
      date,
      paymentMethod,
      paymentStatus = "PAID", // PAID or PAYABLE
      paymentAccountId,
      vendorName,
      invoiceNumber,
      dueDate,
      priority = "MEDIUM",
      notes,
      calendar,
    } = req.body;

    idempotencyKey = normalizeOperatingExpenseIdempotencyKey(
      req.get?.("Idempotency-Key") || req.body?.idempotencyKey,
    );

    if (!title || !category || amount === undefined || amount === null || amount === "") {
      return res.json({ success: false, message: "Title, Category, and Amount are required." });
    }

    let expenseAmount;
    try {
      expenseAmount = normalizeExpenseAmount(amount);
    } catch (error) {
      return res.status(400).json({
        success: false,
        code: error.code || "INVALID_EXPENSE_AMOUNT",
        message: error.message || "Expense amount must be a valid decimal string.",
      });
    }
    if (!expenseAmount.isPositive()) {
      return res.json({ success: false, message: "Expense amount must be a positive number." });
    }

    const vatBill = isVatBill === true || isVatBill === "true";
    if (vatBill && (purchaseVatRate === undefined || purchaseVatRate === null || purchaseVatRate === "")) {
      return res.status(400).json({ success: false, code: "PURCHASE_VAT_RATE_REQUIRED", message: "Enter the VAT rate printed on the supplier invoice." });
    }
    let vatRate = null;
    if (vatBill) {
      try {
        vatRate = parseNprAmountString(purchaseVatRate, "Supplier invoice VAT rate", { allowZero: false });
        if (vatRate.greaterThan(100)) throw new Error("Enter the VAT rate printed on the supplier invoice.");
      } catch (error) {
        return res.status(400).json({
          success: false,
          code: "INVALID_PURCHASE_VAT_RATE",
          message: error.message || "Enter the VAT rate printed on the supplier invoice.",
        });
      }
    }
    let computedVat;
    try {
      computedVat = calculateOperatingExpenseVat({
        amount: expenseAmount.toFixed(2),
        isVatBill: vatBill,
        vatAmount,
        purchaseVatRate: vatRate?.toString(),
      });
    } catch (error) {
      return res.status(400).json({ success: false, code: "INVALID_PURCHASE_VAT_AMOUNT", message: error.message });
    }
    const supplierVatId = supplierVatNumber ? String(supplierVatNumber).trim() : "";
    const evidence = invoiceEvidenceUrl ? String(invoiceEvidenceUrl).trim() : "";
    if (supplierVatId && !/^\d{9}$/.test(supplierVatId)) {
      return res.status(400).json({ success: false, code: "INVALID_SUPPLIER_VAT_NUMBER", message: "Supplier VAT number must contain exactly 9 digits." });
    }
    if (evidence.length > 5000 || (evidence && !isHttpUrl(evidence))) {
      return res.status(400).json({ success: false, code: "INVALID_PURCHASE_VAT_EVIDENCE", message: "Supplier invoice evidence must be a valid HTTP or HTTPS URL no longer than 5,000 characters." });
    }
    const resolvedDate = date ? await resolveCalendarDateInput(date, calendar) : new Date();
    const resolvedDueDate = dueDate ? await resolveCalendarDateInput(dueDate, calendar) : null;
    const expenseDate = new Date(resolvedDate);
    if (Number.isNaN(expenseDate.getTime())) {
      return res.status(400).json({ success: false, code: "INVALID_EXPENSE_DATE", message: "Enter a valid expense and invoice date." });
    }
    const actorId = req.auth?.accountId || req.auth?.userId || req.auth?.id || null;
    const purchaseVatData = {
      supplierVatNumber: supplierVatId || null,
      invoiceEvidenceUrl: evidence || null,
      purchaseTaxableAmount: vatBill ? getOperatingExpenseTaxableAmount(expenseAmount, computedVat) : null,
      purchaseVatRate: vatBill ? vatRate : null,
      purchaseVatStatus: vatBill ? "PENDING_REVIEW" : "NOT_CLAIMED",
    };

    const normalizedPaymentStatus = String(paymentStatus).toUpperCase();
    if (!["PAID", "PAYABLE", "UNPAID"].includes(normalizedPaymentStatus)) {
      return res.status(400).json({ success: false, code: "INVALID_EXPENSE_PAYMENT_STATUS", message: "Select paid now or record the expense as payable." });
    }

    const isPaid = normalizedPaymentStatus === "PAID";
    const normalizedAccountingPartyId = String(accountingPartyId || "").trim() || null;
    const vendorParty = normalizedAccountingPartyId
      ? await prisma.accountingParty.findUnique({ where: { id: normalizedAccountingPartyId } })
      : null;
    if (
      normalizedAccountingPartyId
      && (!vendorParty || vendorParty.partyType !== "VENDOR" || vendorParty.status !== "ACTIVE")
    ) {
      return res.status(409).json({
        success: false,
        code: "INVALID_EXPENSE_VENDOR",
        message: "Select an active registered supplier.",
      });
    }
    const requiresSupplierIdentity = !isPaid || vatBill || Boolean(String(invoiceNumber || "").trim());
    if (requiresSupplierIdentity && !vendorParty) {
      return res.status(400).json({
        success: false,
        code: "SUPPLIER_IDENTITY_REQUIRED",
        message: "A registered supplier is required for payables and supplier invoice records.",
      });
    }
    const finalVendorName = vendorParty?.displayName || String(vendorName || title).trim();
    if (isPaid && !paymentAccountId) {
      return res.status(400).json({
        success: false,
        message: "Please select a mapped Bank, Cash, or Wallet Treasury account to disburse this payment from.",
      });
    }

    const normalizedPriority = priority || "MEDIUM";
    const normalizedPaymentMethod = isPaid ? paymentMethod || "CASH" : "CREDIT";
    payloadHash = hashOperatingExpenseRequest({
      title: title.trim(),
      category: category.toUpperCase(),
      amount: expenseAmount.toFixed(2),
      isVatBill: vatBill,
      vatAmount: computedVat.toFixed(2),
      purchaseVatRate: vatBill ? vatRate.toFixed(2) : null,
      supplierVatNumber: supplierVatId || null,
      invoiceEvidenceUrl: evidence || null,
      accountingPartyId: vendorParty?.id || null,
      date: date ? expenseDate.toISOString() : null,
      paymentStatus: isPaid ? "PAID" : "PAYABLE",
      paymentAccountId: isPaid ? paymentAccountId : null,
      paymentMethod: normalizedPaymentMethod,
      vendorName: finalVendorName,
      invoiceNumber: invoiceNumber ? invoiceNumber.trim() : null,
      dueDate: dueDate && resolvedDueDate ? new Date(resolvedDueDate).toISOString() : null,
      priority: isPaid ? null : normalizedPriority,
      notes: notes ? notes.trim() : null,
    });

    if (isPaid) {
      const replay = await findOperatingExpenseReplay({ client: prisma, idempotencyKey, payloadHash });
      if (replay) {
        const [cashTransaction, journalEntry] = await Promise.all([
          prisma.cashTransaction.findFirst({
            where: { referenceId: replay.expense.id, type: "OUTFLOW", category: "EXPENSE" },
            select: { id: true },
          }),
          prisma.journalEntry.findFirst({
            where: { sourceType: "EXPENSE_PAYMENT", sourceId: replay.expense.id },
            select: { id: true, status: true },
          }),
        ]);
        if (!cashTransaction || !journalEntry || journalEntry.status !== "POSTED") {
          return res.status(409).json({
            success: false,
            code: "EXPENSE_REPLAY_INCOMPLETE",
            message: "The prior expense request is incomplete in the accounting records and requires reconciliation.",
          });
        }
        return res.json({
          success: true,
          message: "This paid expense was already recorded; no additional financial entries were created.",
          expense: serializeExpense(replay.expense),
          account: replay.account,
        });
      }

      const approval = await requestAccountingActionApproval({
        actionType: "PAID_OPERATING_EXPENSE",
        requestKey: idempotencyKey,
        payload: {
          title: title.trim(),
          category: category.toUpperCase(),
          amount: expenseAmount.toFixed(2),
          isVatBill: vatBill,
          vatAmount: computedVat.toFixed(2),
          purchaseVatRate: vatBill ? vatRate.toFixed(2) : null,
          supplierVatNumber: supplierVatId || null,
          invoiceEvidenceUrl: evidence || null,
          accountingPartyId: vendorParty?.id || null,
          date: date ? expenseDate.toISOString() : null,
          paymentAccountId,
          paymentMethod: normalizedPaymentMethod,
          vendorName: finalVendorName,
          invoiceNumber: invoiceNumber ? invoiceNumber.trim() : null,
          notes: notes ? notes.trim() : null,
          requestPayloadHash: payloadHash,
        },
        actor: { accountId: actorId, role: req.auth?.role },
        auditContext: {
          ipAddress: req.ip || null,
          userAgent: req.get?.("user-agent") || null,
          correlationId: req.id || null,
        },
      });
      if (approval.approvalRequest.status === "REJECTED") {
        return res.status(409).json({
          success: false,
          code: "EXPENSE_APPROVAL_REJECTED",
          message: "This paid-expense request was rejected. Submit a new request with a new idempotency key.",
          approvalRequest: approval.approvalRequest,
        });
      }
      if (approval.approvalRequest.status === "APPROVED") {
        const approvedReplay = await findOperatingExpenseReplay({ client: prisma, idempotencyKey, payloadHash });
        if (!approvedReplay) {
          throw Object.assign(new Error("The approved paid-expense request has no completed expense record."), {
            statusCode: 409,
            code: "EXPENSE_REPLAY_INCOMPLETE",
          });
        }
        return res.json({
          success: true,
          message: "This paid expense was already approved and recorded.",
          expense: serializeExpense(approvedReplay.expense),
          account: approvedReplay.account,
        });
      }
      return res.status(approval.isReplay ? 200 : 202).json({
        success: true,
        message: approval.isReplay
          ? "This paid-expense approval request is already awaiting review."
          : "Paid-expense request submitted for independent Admin approval. Treasury and GL will update only after approval.",
        approvalRequest: serializeAccountingValue(approval.approvalRequest),
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      const replay = await findOperatingExpenseReplay({ client: tx, idempotencyKey, payloadHash });
      if (replay) return replay;

      let updatedAccount = null;
      let depositAccountCode = null;
      let payable = null;

      if (vendorParty) {
        const currentParty = await tx.accountingParty.findUnique({
          where: { id: vendorParty.id },
          select: { id: true, partyType: true, status: true, displayName: true },
        });
        if (
          !currentParty
          || currentParty.partyType !== "VENDOR"
          || currentParty.status !== "ACTIVE"
          || currentParty.displayName !== finalVendorName
        ) {
          const error = new Error("The selected supplier changed or is no longer active. Refresh and retry.");
          error.statusCode = 409;
          error.code = "EXPENSE_VENDOR_CHANGED";
          throw error;
        }
      }

      if (isPaid) {
        const treasuryAccount = await tx.financialAccount.findUnique({ where: { id: paymentAccountId } });
        depositAccountCode = (await validateTreasuryPayoutAccount(treasuryAccount, tx)).accountCode;
        const debitResult = await tx.financialAccount.updateMany({
          where: {
            id: paymentAccountId,
            status: "ACTIVE",
            currency: "NPR",
            currentBalance: { gte: expenseAmount },
          },
          data: { currentBalance: { decrement: expenseAmount } },
        });
        if (debitResult.count !== 1) {
          const current = await tx.financialAccount.findUnique({
            where: { id: paymentAccountId },
            select: { currentBalance: true, accountName: true },
          });
          const availableBalance = accountingDecimal(current?.currentBalance || "0");
          const error = new Error(
            current
              ? `Insufficient funds in ${current.accountName}. Available Rs ${availableBalance.toFixed(2)}, required Rs ${expenseAmount.toFixed(2)}.`
              : "Selected Treasury account was not found.",
          );
          error.statusCode = current ? 409 : 404;
          error.code = current ? "INSUFFICIENT_TREASURY_FUNDS" : "TREASURY_ACCOUNT_NOT_FOUND";
          throw error;
        }
        updatedAccount = await tx.financialAccount.findUnique({ where: { id: paymentAccountId } });
      } else {
        payable = await tx.accountPayable.create({
          data: {
            title: title.trim(),
            payeeName: finalVendorName,
            accountingPartyId: vendorParty.id,
            category: "OPERATING_EXPENSE",
            referenceType: "EXPENSE",
            totalAmount: expenseAmount,
            paidAmount: 0,
            remainingBalance: expenseAmount,
            dueDate: resolvedDueDate ? new Date(resolvedDueDate) : null,
            invoiceNumber: invoiceNumber ? invoiceNumber.trim() : "",
            priority: normalizedPriority,
            status: "UNPAID",
            notes: notes ? notes.trim() : null,
          },
        });
      }

      const expense = await tx.operatingExpense.create({
        data: {
          accountingPartyId: vendorParty?.id || null,
          title: title.trim(),
          category: category.toUpperCase(),
          amount: expenseAmount,
          isVatBill: vatBill,
          vatAmount: computedVat,
          ...purchaseVatData,
          date: expenseDate,
          paymentMethod: isPaid ? paymentMethod || "CASH" : "CREDIT",
          paymentStatus: isPaid ? "PAID" : "PAYABLE",
          paidAmount: isPaid ? expenseAmount : "0",
          payableAmount: isPaid ? "0" : expenseAmount,
          financialAccountId: isPaid ? paymentAccountId : null,
          payableId: payable?.id || null,
          vendorName: finalVendorName,
          invoiceNumber: invoiceNumber ? invoiceNumber.trim() : null,
          idempotencyKey,
          requestPayloadHash: payloadHash,
          notes: notes ? notes.trim() : null,
          createdBy: actorId || "ADMIN",
        },
      });

      if (payable) {
        payable = await tx.accountPayable.update({
          where: { id: payable.id },
          data: { referenceId: expense.id },
        });
      }

      const billDocument = vendorParty
        ? await createAccountingDocument({
          documentType: "BILL",
          documentNumber: `EXP-BILL-${expense.id}`,
          partyId: vendorParty.id,
          side: "PAYABLE",
          sourceType: "OPERATING_EXPENSE",
          sourceId: expense.id,
          issueDate: expenseDate,
          dueDate: resolvedDueDate ? new Date(resolvedDueDate) : null,
          amount: expenseAmount,
          idempotencyKey: `OPERATING_EXPENSE_BILL:${expense.id}`,
          notes: invoiceNumber
            ? `Supplier invoice reference: ${invoiceNumber.trim()}`
            : "Supplier bill recorded through Admin operating expenses.",
        }, { client: tx })
        : null;

      if (isPaid) {
        await tx.cashTransaction.create({
          data: {
            amount: expenseAmount,
            date: expenseDate,
            type: "OUTFLOW",
            fromAccountId: paymentAccountId,
            category: "EXPENSE",
            partyName: finalVendorName,
            invoiceNumber: invoiceNumber ? invoiceNumber.trim() : "",
            referenceId: expense.id,
            description: `Expense: ${title.trim()} (${category.toUpperCase()}) to ${finalVendorName}`,
          },
        });
      }

      const journalEntry = await postExpenseAccounting({
        expenseId: expense.id,
        category: expense.category,
        title: expense.title,
        amount: expense.amount,
        paidFromAccountCode: depositAccountCode,
        isPayable: !isPaid,
        payeeName: expense.vendorName,
        transactionDate: expense.date,
        accountingPartyId: vendorParty?.id || null,
        client: tx,
        throwOnError: true,
      });
      if (!journalEntry?.id) throw new Error("Expense journal was not created.");
      if (billDocument && isPaid) {
        const allocation = await allocatePaymentToDocuments({
          partyId: vendorParty.id,
          side: "PAYABLE",
          amount: expenseAmount,
          journalEntryId: journalEntry.id,
          allocationType: "CASH",
          targetDocumentIds: [billDocument.id],
          idempotencyKey: `OPERATING_EXPENSE_PAYMENT:${expense.id}`,
        }, { client: tx });
        if (!allocation.unallocatedAmount.isZero()) {
          throw new Error("The paid expense could not be fully allocated to its supplier bill.");
        }
      }
      await recordSystemAudit(
        {
          actorId,
          actorRole: "ADMIN",
          portalSource: "ADMIN",
          ipAddress: req.ip,
          userAgent: req.get?.("user-agent"),
          correlationId: req.id,
        },
        {
          action: "OPERATING_EXPENSE_CREATED",
          entityType: "OperatingExpense",
          entityId: expense.id,
          afterState: {
            amount: expenseAmount.toFixed(2),
            category: expense.category,
            paymentStatus: expense.paymentStatus,
            payableId: payable?.id || null,
            accountingPartyId: vendorParty?.id || null,
            accountingDocumentId: billDocument?.id || null,
            journalEntryId: journalEntry.id,
          },
        },
        { client: tx },
      );

      return { expense, payable, account: updatedAccount };
    });

    if (result.replayed) {
      return res.json({
        success: true,
        message: "This expense was already recorded; no additional financial entries were created.",
        expense: serializeExpense(result.expense),
        ...(result.account ? { account: result.account } : { payable: result.payable }),
      });
    }

    if (result.account) {
      return res.json({
        success: true,
        message: `Expense of Rs ${expenseAmount.toFixed(2)} paid from ${result.account.accountName} successfully!`,
        expense: serializeExpense(result.expense),
        account: result.account,
      });
    }
    return res.json({
      success: true,
      message: `Expense recorded as Accounts Payable liability (Pay Later) due on ${dueDate || "upcoming"}.`,
      expense: serializeExpense(result.expense),
      payable: result.payable,
    });
  } catch (error) {
    console.error("createExpense error:", error);
    if (error.code === "P2002" && idempotencyKey && payloadHash) {
      try {
        const replay = await findOperatingExpenseReplay({ client: prisma, idempotencyKey, payloadHash });
        if (replay) {
          return res.json({
            success: true,
            message: "This expense was already recorded; no additional financial entries were created.",
            expense: serializeExpense(replay.expense),
            ...(replay.account ? { account: replay.account } : { payable: replay.payable }),
          });
        }
      } catch (replayError) {
        return res.status(replayError.statusCode || 500).json({
          success: false,
          code: replayError.code || "EXPENSE_ERROR",
          message: replayError.message || "Expense replay could not be resolved.",
        });
      }
    }
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "EXPENSE_ERROR",
      message: error.message || "Expense could not be recorded.",
    });
  }
};

// ==========================================
// 3. GET EXPENSES (WITH FILTERS & SEARCH)
// ==========================================
export const getExpenses = async (req, res) => {
  try {
    const { category, paymentStatus, startDate, endDate, search, calendar } = req.query;
    const pagination = getPagination(req.query);
    const dateRange = await resolveCalendarDateFilterInput(startDate, endDate, calendar);

    const where = {};

    if (category && category !== "ALL") {
      where.category = category.toUpperCase();
    }

    if (paymentStatus && paymentStatus !== "ALL") {
      where.paymentStatus = paymentStatus.toUpperCase();
    }

    if (startDate || endDate) {
      where.date = {};
      if (dateRange.startDate) where.date.gte = dateRange.startDate;
      if (dateRange.endDate) where.date.lte = dateRange.endDate;
    }

    if (search) {
      const term = search.trim();
      where.OR = [
        { title: { contains: term } },
        { vendorName: { contains: term } },
        { invoiceNumber: { contains: term } },
        { notes: { contains: term } },
      ];
    }

    const [expenses, total, aggregate, verifiedVatAggregate, pendingVatAggregate] = await Promise.all([
      prisma.operatingExpense.findMany({
        where,
        orderBy: { date: "desc" },
        take: pagination.limit,
        skip: pagination.skip,
      }),
      prisma.operatingExpense.count({ where }),
      prisma.operatingExpense.aggregate({ where, _sum: { amount: true, vatAmount: true } }),
      prisma.operatingExpense.aggregate({
        where: { ...where, purchaseVatStatus: "VERIFIED" },
        _sum: { vatAmount: true },
      }),
      prisma.operatingExpense.aggregate({
        where: { ...where, purchaseVatStatus: "PENDING_REVIEW" },
        _sum: { vatAmount: true },
      }),
    ]);
    const postedJournalSources = expenses.length
      ? await prisma.journalEntry.findMany({
        where: {
          sourceType: "EXPENSE_PAYMENT",
          sourceId: { in: expenses.map((expense) => expense.id) },
        },
        select: { sourceId: true },
      })
      : [];
    const postedJournalSourceIds = new Set(postedJournalSources.map((entry) => entry.sourceId));

    res.json({
      success: true,
      ...paginatedResponse(
        "expenses",
        expenses.map((expense) => serializeExpense(expense, postedJournalSourceIds.has(expense.id))),
        pagination,
        total,
      ),
      metrics: {
        totalAmount: String(aggregate._sum.amount || "0"),
        totalVatClaimable: String(verifiedVatAggregate._sum.vatAmount || "0"),
        totalVatPendingReview: String(pendingVatAggregate._sum.vatAmount || "0"),
      },
    });
  } catch (error) {
    console.error("getExpenses error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "EXPENSE_QUERY_ERROR",
      message: error.message || "Expenses could not be loaded.",
    });
  }
};

// UPDATE Expense
export const updateExpense = async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.json({ success: false, message: "Expense ID is required." });

    const existing = await prisma.operatingExpense.findUnique({ where: { id } });
    if (!existing) return res.json({ success: false, message: "Expense record not found." });
    await assertOperatingExpenseNotPosted(prisma, id);

    const {
      title,
      category,
      amount,
      isVatBill,
      vatAmount,
      purchaseVatRate,
      supplierVatNumber,
      invoiceEvidenceUrl,
      date,
      paymentMethod,
      vendorName,
      invoiceNumber,
      notes,
      calendar,
    } = req.body;

    let expenseAmount;
    try {
      expenseAmount = amount !== undefined
        ? normalizeExpenseAmount(amount)
        : accountingDecimal(existing.amount);
    } catch (error) {
      return res.status(400).json({
        success: false,
        code: error.code || "INVALID_EXPENSE_AMOUNT",
        message: error.message || "Expense amount must be a valid decimal string.",
      });
    }
    const resolvedDate = date ? await resolveCalendarDateInput(date, calendar) : null;
    const vatBill = isVatBill !== undefined ? isVatBill === true || isVatBill === "true" : existing.isVatBill;
    const selectedVatRate = purchaseVatRate === undefined || purchaseVatRate === ""
      ? existing.purchaseVatRate
      : purchaseVatRate;
    if (vatBill && (selectedVatRate === undefined || selectedVatRate === null || selectedVatRate === "")) {
      return res.status(400).json({ success: false, code: "PURCHASE_VAT_RATE_REQUIRED", message: "Enter the VAT rate printed on the supplier invoice." });
    }
    let vatRate = null;
    if (vatBill) {
      try {
        vatRate = parseNprAmountString(
          String(selectedVatRate),
          "Supplier invoice VAT rate",
          { allowZero: false },
        );
        if (vatRate.greaterThan(100)) throw new Error("Enter the VAT rate printed on the supplier invoice.");
      } catch (error) {
        return res.status(400).json({
          success: false,
          code: "INVALID_PURCHASE_VAT_RATE",
          message: error.message || "Enter the VAT rate printed on the supplier invoice.",
        });
      }
    }
    let computedVat;
    try {
      computedVat = calculateOperatingExpenseVat({
        amount: expenseAmount,
        isVatBill: vatBill,
        vatAmount,
        purchaseVatRate: vatRate?.toString(),
      });
    } catch (error) {
      return res.status(400).json({ success: false, code: "INVALID_PURCHASE_VAT_AMOUNT", message: error.message });
    }
    if (existing.purchaseVatStatus === "VERIFIED") {
      const taxFieldsChanged =
        !expenseAmount.equals(existing.amount) ||
        vatBill !== existing.isVatBill ||
        !computedVat.equals(existing.vatAmount) ||
        (category !== undefined && String(category || "").trim().toUpperCase() !== existing.category) ||
        (date && new Date(date).getTime() !== existing.date.getTime()) ||
        (vendorName !== undefined && String(vendorName || "").trim() !== String(existing.vendorName || "")) ||
        (invoiceNumber !== undefined && String(invoiceNumber || "").trim() !== String(existing.invoiceNumber || "")) ||
        (supplierVatNumber !== undefined && String(supplierVatNumber || "").trim() !== String(existing.supplierVatNumber || "")) ||
        (invoiceEvidenceUrl !== undefined && String(invoiceEvidenceUrl || "").trim() !== String(existing.invoiceEvidenceUrl || "")) ||
        (purchaseVatRate !== undefined &&
          !accountingDecimal(String(purchaseVatRate)).equals(existing.purchaseVatRate));
      if (taxFieldsChanged) {
        return res.status(409).json({ success: false, code: "VERIFIED_PURCHASE_VAT_IMMUTABLE", message: "A verified supplier VAT record cannot be edited. Record a correction through an accountant-reviewed adjustment." });
      }
    }
    const supplierVatId = supplierVatNumber !== undefined
      ? String(supplierVatNumber || "").trim()
      : String(existing.supplierVatNumber || "");
    const evidence = invoiceEvidenceUrl !== undefined
      ? String(invoiceEvidenceUrl || "").trim()
      : String(existing.invoiceEvidenceUrl || "");
    if (supplierVatId && !/^\d{9}$/.test(supplierVatId)) {
      return res.status(400).json({ success: false, code: "INVALID_SUPPLIER_VAT_NUMBER", message: "Supplier VAT number must contain exactly 9 digits." });
    }
    if (evidence.length > 5000 || (evidence && !isHttpUrl(evidence))) {
      return res.status(400).json({ success: false, code: "INVALID_PURCHASE_VAT_EVIDENCE", message: "Supplier invoice evidence must be a valid HTTP or HTTPS URL no longer than 5,000 characters." });
    }
    const updated = await prisma.operatingExpense.update({
      where: { id },
      data: {
        ...(title && { title: title.trim() }),
        ...(category && { category: category.toUpperCase() }),
        amount: expenseAmount,
        isVatBill: vatBill,
        vatAmount: computedVat,
        supplierVatNumber: supplierVatId || null,
        invoiceEvidenceUrl: evidence || null,
        purchaseTaxableAmount: vatBill ? getOperatingExpenseTaxableAmount(expenseAmount, computedVat) : null,
        purchaseVatRate: vatBill ? vatRate : null,
        purchaseVatStatus: existing.purchaseVatStatus === "REJECTED" && vatBill
          ? "PENDING_REVIEW"
          : vatBill ? existing.purchaseVatStatus === "NOT_CLAIMED" ? "PENDING_REVIEW" : existing.purchaseVatStatus : "NOT_CLAIMED",
        ...(existing.purchaseVatStatus === "REJECTED" ? {
          purchaseVatVerifiedAt: null,
          purchaseVatVerifiedBy: null,
          purchaseVatReviewReason: null,
          purchaseVatJournalEntryId: null,
        } : {}),
        ...(resolvedDate && { date: new Date(resolvedDate) }),
        ...(paymentMethod && { paymentMethod }),
        ...(vendorName !== undefined && { vendorName: vendorName ? vendorName.trim() : null }),
        ...(invoiceNumber !== undefined && { invoiceNumber: invoiceNumber ? invoiceNumber.trim() : null }),
        ...(notes !== undefined && { notes: notes ? notes.trim() : null }),
      },
    });

    res.json({ success: true, message: "Expense updated successfully!", expense: updated });
  } catch (error) {
    console.error("updateExpense error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "EXPENSE_ERROR",
      message: error.message || "Expense could not be updated.",
    });
  }
};

// DELETE Expense
export const deleteExpense = async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.json({ success: false, message: "Expense ID is required." });

    const expense = await prisma.operatingExpense.findUnique({ where: { id } });
    if (!expense) return res.status(404).json({ success: false, message: "Expense record not found." });
    await assertOperatingExpenseNotPosted(prisma, id);
    if (expense.purchaseVatStatus === "VERIFIED") {
      return res.status(409).json({ success: false, code: "VERIFIED_PURCHASE_VAT_IMMUTABLE", message: "A verified supplier VAT record cannot be deleted; record an accountant-reviewed correction instead." });
    }
    await prisma.operatingExpense.delete({ where: { id } });
    res.json({ success: true, message: "Expense record deleted successfully." });
  } catch (error) {
    console.error("deleteExpense error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const reviewExpenseInputVat = async (req, res) => {
  try {
    const actorId = req.auth?.accountId || req.auth?.userId || null;
    const record = await reviewOperatingExpenseInputVat({
      expenseId: req.params.id,
      decision: req.body?.decision,
      reason: req.body?.reason,
      reviewedBy: actorId,
      afterReview: (before, after, tx) => recordSystemAudit(
        { actorId, actorRole: "ADMIN", portalSource: "ADMIN" },
        {
          action: after.purchaseVatStatus === "VERIFIED"
            ? "PURCHASE_INPUT_VAT_VERIFIED"
            : "PURCHASE_INPUT_VAT_REJECTED",
          entityType: "OperatingExpense",
          entityId: after.id,
          beforeState: { purchaseVatStatus: before.purchaseVatStatus },
          afterState: {
            purchaseVatStatus: after.purchaseVatStatus,
            supplierVatNumber: after.supplierVatNumber,
            invoiceNumber: after.invoiceNumber,
            vatAmount: after.vatAmount,
            purchaseVatJournalEntryId: after.purchaseVatJournalEntryId,
            reason: after.purchaseVatReviewReason,
          },
        },
        { client: tx },
      ),
    });
    return res.status(200).json({
      success: true,
      message: `Supplier input VAT ${record.purchaseVatStatus.toLowerCase()}.`,
      expense: serializeExpense(record),
    });
  } catch (error) {
    console.error("reviewExpenseInputVat error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "PURCHASE_VAT_REVIEW_ERROR",
      message: error.message || "Failed to review supplier input VAT.",
    });
  }
};

// GET Expense Summary Breakdown
export const getExpenseSummary = async (req, res) => {
  try {
    const { startDate, endDate, calendar } = req.query;
    const dateRange = await resolveCalendarDateFilterInput(startDate, endDate, calendar);

    const where = {};
    if (startDate || endDate) {
      where.date = {};
      if (dateRange.startDate) where.date.gte = dateRange.startDate;
      if (dateRange.endDate) where.date.lte = dateRange.endDate;
    }

    const allExpenses = await prisma.operatingExpense.findMany({ where });
    const byCategory = {};
    let grandTotal = new Prisma.Decimal(0);
    let pendingVatReview = new Prisma.Decimal(0);
    let totalVatClaimable = new Prisma.Decimal(0);
    let totalPaid = new Prisma.Decimal(0);
    let totalPayable = new Prisma.Decimal(0);

    for (const exp of allExpenses) {
      const cat = (exp.category || "MISCELLANEOUS").toUpperCase();
      const amountValue = accountingDecimal(exp.amount || "0");
      const vatValue = accountingDecimal(exp.vatAmount || "0");
      byCategory[cat] = addDecimals(byCategory[cat] || "0", amountValue);
      grandTotal = addDecimals(grandTotal, amountValue);
      if (exp.purchaseVatStatus === "VERIFIED") {
        totalVatClaimable = addDecimals(totalVatClaimable, vatValue);
      } else if (exp.purchaseVatStatus === "PENDING_REVIEW") {
        pendingVatReview = addDecimals(pendingVatReview, vatValue);
      }
      totalPaid = addDecimals(totalPaid, accountingDecimal(exp.paidAmount || "0"));
      totalPayable = addDecimals(totalPayable, accountingDecimal(exp.payableAmount || "0"));
    }

    res.json({
      success: true,
      grandTotal: grandTotal.toFixed(2),
      totalPaid: totalPaid.toFixed(2),
      totalPayable: totalPayable.toFixed(2),
      totalVatClaimable: totalVatClaimable.toFixed(2),
      pendingVatReview: pendingVatReview.toFixed(2),
      byCategory: Object.fromEntries(
        Object.entries(byCategory).map(([category, value]) => [category, value.toFixed(2)]),
      ),
      count: allExpenses.length,
    });
  } catch (error) {
    console.error("getExpenseSummary error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "EXPENSE_QUERY_ERROR",
      message: error.message || "Expense summary could not be loaded.",
    });
  }
};

// ==========================================
// 4. DIRECT & MISCELLANEOUS INCOME GATEWAY
// ==========================================
export const createDirectIncome = async (req, res) => {
  try {
    const { title, category, amount, toAccountId, payerName, invoiceNumber, date, notes, calendar } = req.body;

    const incomeTitle = typeof title === "string" ? title.trim() : "";
    const incomeCategory = String(category || "OTHER").trim().toUpperCase();
    if (!incomeTitle || amount === undefined || amount === null || amount === "" || !toAccountId) {
      return res.status(400).json({ success: false, message: "Title, Amount, and Deposit Account are required." });
    }

    const incomeAmount = normalizeLegacyIncomeAmount(amount, "Income amount");
    if (!incomeAmount.isPositive()) {
      return res.status(400).json({ success: false, message: "Income amount must be a positive number." });
    }
    if (incomeCategory !== "OTHER") {
      return res.status(400).json({
        success: false,
        code: "UNSUPPORTED_MANUAL_INCOME_CATEGORY",
        message: "This form is only for Other Income confirmed by finance as not requiring output VAT. Record sales, scrap disposals, and VAT-bearing services through their tax-aware accounting workflows.",
      });
    }
    const idempotencyKey = normalizeDirectIncomeIdempotencyKey(
      req.get?.("Idempotency-Key") || req.body?.idempotencyKey,
    );

    const resolvedDate = date ? await resolveCalendarDateInput(date, calendar) : new Date();
    const incomeDate = new Date(resolvedDate);
    if (Number.isNaN(incomeDate.getTime())) {
      return res.status(400).json({ success: false, code: "INVALID_INCOME_DATE", message: "Enter a valid income date." });
    }
    const finalPayerName = typeof payerName === "string" && payerName.trim()
      ? payerName.trim()
      : "Other income source";
    const finalInvoiceNumber = typeof invoiceNumber === "string" ? invoiceNumber.trim() : "";
    const finalNotes = typeof notes === "string" ? notes.trim() : "";
    const actorId = req.auth?.accountId || req.auth?.userId || req.auth?.id;
    if (!actorId) {
      return res.status(401).json({ success: false, code: "AUTHENTICATED_ACTOR_REQUIRED", message: "An authenticated finance account is required." });
    }
    const approval = await requestAccountingActionApproval({
      actionType: "DIRECT_INCOME_RECEIPT",
      requestKey: idempotencyKey,
      payload: {
        title: incomeTitle,
        amount: incomeAmount.toFixed(2),
        toAccountId,
        payerName: finalPayerName,
        invoiceNumber: finalInvoiceNumber || null,
        date: date ? incomeDate.toISOString() : null,
        notes: finalNotes || null,
      },
      actor: { accountId: actorId, role: req.auth?.role },
      auditContext: {
        ipAddress: req.ip || null,
        userAgent: req.get?.("user-agent") || null,
        correlationId: req.id || null,
      },
    });
    if (approval.approvalRequest.status === "APPROVED") {
      const replay = await findDirectIncomeReplay({
        client: prisma,
        idempotencyKey,
        payloadHash: approval.approvalRequest.payloadHash,
      });
      if (!replay) {
        throw Object.assign(new Error("The approved Other Income request has no completed accounting records."), {
          statusCode: 409,
          code: "INCOME_REPLAY_INCOMPLETE",
        });
      }
      return res.json({
        success: true,
        message: "This Other Income receipt was already approved and recorded.",
        income: serializeDirectIncome(replay.income),
        account: replay.account,
      });
    }
    if (approval.approvalRequest.status === "REJECTED") {
      return res.status(409).json({
        success: false,
        code: "INCOME_APPROVAL_REJECTED",
        message: "This Other Income request was rejected. Submit a new request with a new idempotency key.",
        approvalRequest: approval.approvalRequest,
      });
    }
    return res.status(approval.isReplay ? 200 : 202).json({
      success: true,
      message: approval.isReplay
        ? "This Other Income approval request is already awaiting review."
        : "Other Income request submitted for independent Admin approval. Treasury and GL will update only after approval.",
      approvalRequest: serializeAccountingValue(approval.approvalRequest),
    });
  } catch (error) {
    console.error("createDirectIncome error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "INCOME_ERROR",
      message: error.message || "Income could not be recorded.",
    });
  }
};

export const getDirectIncomes = async (req, res) => {
  try {
    const { category, startDate, endDate, search, calendar } = req.query;
    const pagination = getPagination(req.query);
    const dateRange = await resolveCalendarDateFilterInput(startDate, endDate, calendar);

    const where = {};

    if (category && category !== "ALL") {
      where.category = category.toUpperCase();
    }

    if (startDate || endDate) {
      where.date = {};
      if (dateRange.startDate) where.date.gte = dateRange.startDate;
      if (dateRange.endDate) where.date.lte = dateRange.endDate;
    }

    if (search) {
      const term = search.trim();
      where.OR = [
        { title: { contains: term } },
        { payerName: { contains: term } },
        { invoiceNumber: { contains: term } },
        { notes: { contains: term } },
      ];
    }

    const [incomes, total, aggregate] = await Promise.all([
      prisma.directIncome.findMany({
        where,
        orderBy: { date: "desc" },
        take: pagination.limit,
        skip: pagination.skip,
      }),
      prisma.directIncome.count({ where }),
      prisma.directIncome.aggregate({ where, _sum: { amount: true } }),
    ]);

    const totalAmount = Number(aggregate._sum.amount || 0);

    res.json({
      success: true,
      ...paginatedResponse("incomes", incomes.map(serializeDirectIncome), pagination, total),
      metrics: { totalAmount },
    });
  } catch (error) {
    console.error("getDirectIncomes error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "INCOME_QUERY_ERROR",
      message: error.message || "Income records could not be loaded.",
    });
  }
};
