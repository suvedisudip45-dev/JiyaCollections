import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { normalizeBalancedJournalLines } from "./accountingMoney.js";
import {
  getConfiguredNepaliFiscalPeriod,
  getNepaliCalendarYears,
} from "./nepaliFiscalCalendar.js";
import { classifySaleChannel, calculateLegacyManufacturerCommission } from "./accountingRecognitionPolicy.js";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { hasValidVatSupplierIdentity } from "./manufacturerTaxIdentity.js";
import {
  allocatePaymentToDocuments,
  createAccountingDocument,
} from "./accountingSubledgerService.js";
import { recordSystemAudit } from "./auditService.js";
import {
  accountingDecimal,
  addDecimals,
  compareDecimals,
  divideDecimals,
  multiplyDecimals,
  quantizeNprAmount,
  subtractDecimals,
} from "./accountingDecimal.js";
import {
  effectiveOrderPricingSnapshot,
  pricingSnapshotAmounts,
} from "./checkoutPricingService.js";
import {
  resolveOrderTaxPoint,
  resolveOutputVatRatePercent,
  resolveSellerTaxTreatment,
} from "./sellerTaxProfileService.js";
import {
  findIssuedVatInvoiceForCustomerReturn,
  resolveCustomerReturnVatRatePercent,
} from "./customerReturnVatService.js";
import {
  allocateExchangeSettlementOverride,
  getExchangeCustomerSettlementAmount,
} from "./exchangeCustomerSettlement.js";
import { ensureTaxDocumentOperation } from "./taxDocumentOperationService.js";
import { resolveOrderLineFinancialValues } from "./orderLinePricingService.js";

const normalizeNonNegativeAccountingAmount = (value, fieldName) => {
  const amount = quantizeNprAmount(accountingDecimal(String(value ?? 0), fieldName));
  if (amount.isNegative()) throw new Error(`${fieldName} cannot be negative.`);
  return amount;
};

const normalizeAccountingAmountWithFallback = (primary, fallback, fieldName) => {
  const primaryAmount = normalizeNonNegativeAccountingAmount(primary, fieldName);
  return primaryAmount.greaterThan(0)
    ? primaryAmount
    : normalizeNonNegativeAccountingAmount(fallback, fieldName);
};

const normalizeAccountingEventPayload = (payload) => ({
  sourceType: payload.sourceType,
  sourceId: payload.sourceId,
  effectiveAt: new Date(payload.effectiveAt).toISOString(),
  currency: payload.currency || "NPR",
  lines: (payload.lines || [])
    .map((line) => ({
      accountId: line.accountId,
      accountingPartyId: line.accountingPartyId || null,
      productId: line.productId || null,
      debit: new Prisma.Decimal(String(line.debit ?? 0)).toFixed(2),
      credit: new Prisma.Decimal(String(line.credit ?? 0)).toFixed(2),
    }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
});

const hashAccountingEventPayload = (payload) =>
  crypto.createHash("sha256")
    .update(JSON.stringify(normalizeAccountingEventPayload(payload)))
    .digest("hex");

const assertJournalIdempotencyPayloadMatches = (existingEntry, expectedPayload) => {
  const existingPayload = existingEntry.accountingEvent?.payload || {
    sourceType: existingEntry.sourceType || "MANUAL_JOURNAL",
    sourceId: existingEntry.sourceId || existingEntry.journalNumber,
    effectiveAt: existingEntry.transactionDate,
    currency: "NPR",
    lines: (existingEntry.lines || []).map((line) => ({
      accountId: line.accountId,
      accountingPartyId: line.accountingPartyId || null,
      productId: line.productId || null,
      debit: line.debit,
      credit: line.credit,
    })),
  };
  const replayPayload = {
    ...expectedPayload,
    sourceId: expectedPayload.sourceId || existingPayload.sourceId,
    effectiveAt: expectedPayload.effectiveAt || existingPayload.effectiveAt,
  };
  if (hashAccountingEventPayload(existingPayload) !== hashAccountingEventPayload(replayPayload)) {
    const conflictError = new Error(
      "This accounting idempotency key is already posted with different financial facts.",
    );
    conflictError.statusCode = 409;
    conflictError.code = "ACCOUNTING_IDEMPOTENCY_PAYLOAD_MISMATCH";
    throw conflictError;
  }
};

const parseAccountingItems = (items, sourceLabel) => {
  if (items == null || items === "") return [];
  let parsed = items;
  if (typeof items === "string") {
    try {
      parsed = JSON.parse(items);
    } catch (error) {
      throw new Error(`${sourceLabel} contains invalid order-item JSON: ${error.message}`);
    }
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${sourceLabel} requires order items to be an array.`);
  }
  return parsed;
};

// ==========================================
// 1. STANDARD CHART OF ACCOUNTS DEFINITION
// ==========================================
export const STANDARD_CHART_OF_ACCOUNTS = [
  // ASSETS (1000 - 1999)
  { accountCode: "1000", accountName: "Assets", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: null },
  { accountCode: "1100", accountName: "Current Assets", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1000" },
  { accountCode: "1110", accountName: "Cash on Hand", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1120", accountName: "Bank Accounts", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1130", accountName: "Accounts Receivable (Control)", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1140", accountName: "Merchandise Inventory", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1150", accountName: "Input VAT Receivable", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1160", accountName: "Supplier Advances & Prepaid Expenses", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1165", accountName: "VAT Tax Prepayments / Credits", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1170", accountName: "NCM COD Receivable", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1180", accountName: "Payment Gateway Clearing", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1190", accountName: "Distributor Receivable", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1195", accountName: "Distributor Damage & Loss Receivable", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1100" },
  { accountCode: "1500", accountName: "Non-Current & Fixed Assets", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1000" },
  { accountCode: "1510", accountName: "Computers & IT Equipment", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1500" },
  { accountCode: "1520", accountName: "Furniture & Store Fixtures", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1500" },
  { accountCode: "1530", accountName: "Vehicles & Delivery Fleet", accountType: "ASSET", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "1500" },
  { accountCode: "1590", accountName: "Accumulated Depreciation", accountType: "ASSET", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "1500" },

  // LIABILITIES (2000 - 2999)
  { accountCode: "2000", accountName: "Liabilities", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: null },
  { accountCode: "2100", accountName: "Current Liabilities", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2000" },
  { accountCode: "2110", accountName: "Accounts Payable (Control)", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2120", accountName: "Output VAT Payable", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2130", accountName: "Corporate Income Tax / TDS Payable", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2140", accountName: "Customer Refunds & Advances Payable", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2150", accountName: "Partner Profit Distributions Payable", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2160", accountName: "Manufacturer Payable (Control)", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2170", accountName: "Marketing Partner Payable (Control)", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2180", accountName: "NCM Carrier Payable (Control)", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2185", accountName: "NCM Remittance Variance Suspense", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2186", accountName: "NCM Exchange COD Clearing", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2190", accountName: "Distributor Payable (Control)", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2191", accountName: "Distributor Security Deposits (Liability)", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2100" },
  { accountCode: "2500", accountName: "Non-Current Liabilities & Debt", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2000" },
  { accountCode: "2510", accountName: "Bank Term Loans & Credit Facilities", accountType: "LIABILITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "2500" },

  // EQUITY (3000 - 3999)
  { accountCode: "3000", accountName: "Equity", accountType: "EQUITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: null },
  { accountCode: "3100", accountName: "Share Capital", accountType: "EQUITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "3000" },
  { accountCode: "3200", accountName: "Share Premium / Additional Paid-in Capital", accountType: "EQUITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "3000" },
  { accountCode: "3300", accountName: "Retained Earnings", accountType: "EQUITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "3000" },
  { accountCode: "3400", accountName: "Current Year Profit / Loss", accountType: "EQUITY", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "3000" },
  { accountCode: "3500", accountName: "Partner Drawings", accountType: "EQUITY", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "3000" },

  // REVENUE (4000 - 4999)
  { accountCode: "4000", accountName: "Revenue", accountType: "REVENUE", normalBalance: "CREDIT", isSystemAccount: true, parentCode: null },
  { accountCode: "4100", accountName: "Gross Sales Revenue", accountType: "REVENUE", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "4000" },
  { accountCode: "4200", accountName: "Delivery & Shipping Revenue", accountType: "REVENUE", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "4000" },
  { accountCode: "4300", accountName: "Collaboration Selling Fee Revenue", accountType: "REVENUE", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "4000" },
  { accountCode: "4500", accountName: "Sales Returns & Allowances", accountType: "REVENUE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "4000" },
  { accountCode: "4600", accountName: "Customer Discounts & Loyalty Rewards", accountType: "REVENUE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "4000" },

  // COST OF GOODS SOLD (5000 - 5999)
  { accountCode: "5000", accountName: "Cost of Sales", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: null },
  { accountCode: "5100", accountName: "Cost of Goods Sold (COGS)", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "5000" },
  { accountCode: "5200", accountName: "Inbound Freight & Customs Duties", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "5000" },
  { accountCode: "5300", accountName: "Packaging & Fulfillment Materials", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "5000" },
  { accountCode: "5400", accountName: "Purchase Returns & Supplier Credits", accountType: "EXPENSE", normalBalance: "CREDIT", isSystemAccount: true, parentCode: "5000" },
  { accountCode: "5500", accountName: "Inventory Damaged & Scrap Loss", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "5000" },

  // OPERATING EXPENSES (6000 - 6999)
  { accountCode: "6000", accountName: "Operating Expenses", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: null },
  { accountCode: "6100", accountName: "Salaries & Wages Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6200", accountName: "Office & Store Rent Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6300", accountName: "Utilities Expense (Electricity/Internet)", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6400", accountName: "Marketing & Advertising Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6410", accountName: "Manufacturer Commission Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6420", accountName: "Marketing Partner CPA Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6430", accountName: "Delivery & Carrier Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6440", accountName: "Distributor Stock Transfer Compensation Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6450", accountName: "Distributor Hub Counter Sale Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6460", accountName: "Distributor Sales Commission Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6470", accountName: "Distributor Salary Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6500", accountName: "Software & Technology Tools", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6600", accountName: "Fixed Asset Depreciation Expense", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6700", accountName: "Miscellaneous Operating Expenses", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },
  { accountCode: "6800", accountName: "Fixed Asset Disposal Loss", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "6000" },

  // FINANCE & OTHER (7000 - 8999)
  { accountCode: "7000", accountName: "Finance Costs & Other", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: null },
  { accountCode: "7100", accountName: "Loan Interest & Financing Cost", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "7000" },
  { accountCode: "7200", accountName: "Bank Fees & Gateway Commissions", accountType: "EXPENSE", normalBalance: "DEBIT", isSystemAccount: true, parentCode: "7000" },
  { accountCode: "8100", accountName: "Other Income / Asset Disposal Gains", accountType: "REVENUE", normalBalance: "CREDIT", isSystemAccount: true, parentCode: null },
];

export const STANDARD_ACCOUNT_MAPPINGS = [
  { mappingKey: "CASH_ON_HAND", accountCode: "1110" },
  { mappingKey: "BANK", accountCode: "1120" },
  { mappingKey: "CUSTOMER_RECEIVABLE_CONTROL", accountCode: "1130" },
  { mappingKey: "INVENTORY", accountCode: "1140" },
  { mappingKey: "INPUT_VAT_RECEIVABLE", accountCode: "1150" },
  { mappingKey: "NCM_COD_RECEIVABLE", accountCode: "1170" },
  { mappingKey: "PAYMENT_GATEWAY_CLEARING", accountCode: "1180" },
  { mappingKey: "DISTRIBUTOR_COD_RECEIVABLE", accountCode: "1190" },
  { mappingKey: "DISTRIBUTOR_HUB_SALE_RECEIVABLE", accountCode: "1190" },
  { mappingKey: "DISTRIBUTOR_DAMAGE_RECEIVABLE", accountCode: "1195" },
  { mappingKey: "AP_CONTROL", accountCode: "2110" },
  { mappingKey: "OUTPUT_VAT_PAYABLE", accountCode: "2120" },
  { mappingKey: "MANUFACTURER_PAYABLE", accountCode: "2160" },
  { mappingKey: "MARKETING_PARTNER_PAYABLE", accountCode: "2170" },
  { mappingKey: "NCM_CARRIER_PAYABLE", accountCode: "2180" },
  { mappingKey: "NCM_REMITTANCE_VARIANCE_PAYABLE", accountCode: "2185" },
  { mappingKey: "DISTRIBUTOR_PAYABLE", accountCode: "2190" },
  { mappingKey: "DISTRIBUTOR_DEPOSIT_LIABILITY", accountCode: "2191" },
  { mappingKey: "PRODUCT_SALES_REVENUE", accountCode: "4100" },
  { mappingKey: "DELIVERY_REVENUE", accountCode: "4200" },
  { mappingKey: "COLLABORATION_FEE_REVENUE", accountCode: "4300" },
  { mappingKey: "SALES_RETURNS", accountCode: "4500" },
  { mappingKey: "SALES_DISCOUNTS", accountCode: "4600" },
  { mappingKey: "COGS", accountCode: "5100" },
  { mappingKey: "INVENTORY_DAMAGE_LOSS", accountCode: "5500" },
  { mappingKey: "MANUFACTURER_COMMISSION_EXPENSE", accountCode: "6410" },
  { mappingKey: "MARKETING_PARTNER_CPA_EXPENSE", accountCode: "6420" },
  { mappingKey: "DELIVERY_EXPENSE", accountCode: "6430" },
  { mappingKey: "DISTRIBUTOR_NCM_TRANSFER_EXPENSE", accountCode: "6440" },
  { mappingKey: "DISTRIBUTOR_STOCK_TRANSFER_EXPENSE", accountCode: "6440" },
  { mappingKey: "DISTRIBUTOR_COUNTER_SALE_EXPENSE", accountCode: "6450" },
  { mappingKey: "DISTRIBUTOR_COMMISSION_EXPENSE", accountCode: "6460" },
  { mappingKey: "DISTRIBUTOR_SALARY_EXPENSE", accountCode: "6470" },
];

export const ensureStandardAccountMappings = async (client = prisma) => {
  const mappings = [];
  for (const item of STANDARD_ACCOUNT_MAPPINGS) {
    const account = await client.account.findUnique({ where: { accountCode: item.accountCode } });
    if (!account) throw new Error(`Required system account ${item.accountCode} is missing for mapping ${item.mappingKey}.`);
    mappings.push(await client.accountingAccountMapping.upsert({
      where: { mappingKey: item.mappingKey },
      update: {},
      create: { mappingKey: item.mappingKey, accountId: account.id },
    }));
  }
  return mappings;
};

// Ensure the system COA and account mappings exist without overwriting custom remaps.
export const ensureStandardChartOfAccounts = async (client = prisma) => {
  try {
    const count = await client.account.count();
    if (count === 0) console.log("Seeding Standard Chart of Accounts (COA)...");

    const codeToIdMap = {};
    for (const item of STANDARD_CHART_OF_ACCOUNTS.filter((a) => !a.parentCode)) {
      const account = await client.account.upsert({
        where: { accountCode: item.accountCode },
        update: {},
        create: {
          accountCode: item.accountCode,
          accountName: item.accountName,
          accountType: item.accountType,
          normalBalance: item.normalBalance,
          isSystemAccount: item.isSystemAccount,
          isActive: true,
          currentBalance: 0,
        },
      });
      codeToIdMap[item.accountCode] = account.id;
    }

    for (const item of STANDARD_CHART_OF_ACCOUNTS.filter((a) => a.parentCode)) {
      const parent = codeToIdMap[item.parentCode]
        ? { id: codeToIdMap[item.parentCode] }
        : await client.account.findUnique({ where: { accountCode: item.parentCode }, select: { id: true } });
      if (!parent) throw new Error(`Parent account ${item.parentCode} is missing for ${item.accountCode}.`);
      const account = await client.account.upsert({
        where: { accountCode: item.accountCode },
        update: { parentAccountId: parent.id, isSystemAccount: true },
        create: {
          accountCode: item.accountCode,
          accountName: item.accountName,
          accountType: item.accountType,
          normalBalance: item.normalBalance,
          parentAccountId: parent.id,
          isSystemAccount: item.isSystemAccount,
          isActive: true,
          currentBalance: 0,
        },
      });
      codeToIdMap[item.accountCode] = account.id;
    }

    await ensureStandardAccountMappings(client);
    if (count === 0) console.log("Chart of Accounts successfully seeded with standard accounts and mappings.");
    return await client.account.findMany({ orderBy: { accountCode: "asc" } });
  } catch (error) {
    console.error("Error seeding Chart of Accounts:", error);
    throw error;
  }
};

// Ensure active Fiscal Year & Accounting Period
export const ensureFiscalYearAndPeriod = async (txDate = new Date(), client = prisma) => {
  const calendars = await getNepaliCalendarYears(client);
  const calendar = await getConfiguredNepaliFiscalPeriod(txDate, calendars);

  const fiscalYear = await client.fiscalYear.upsert({
    where: { name: calendar.fiscalYearName },
    update: {},
    create: {
      name: calendar.fiscalYearName,
      startDate: calendar.fiscalYearStart,
      endDate: calendar.fiscalYearEnd,
      status: "OPEN",
    },
  });

  const period = await client.accountingPeriod.upsert({
    where: {
      fiscalYearId_periodName: {
        fiscalYearId: fiscalYear.id,
        periodName: calendar.periodName,
      },
    },
    update: {},
    create: {
      fiscalYearId: fiscalYear.id,
      periodName: calendar.periodName,
      startDate: calendar.periodStart,
      endDate: calendar.periodEnd,
      status: "OPEN",
    },
  });

  return { fiscalYear, period, fiscalYearNumber: calendar.fiscalYearNumber };
};

// Account Lookup helper
export const getAccountByCode = async (accountCode, client = prisma) => {
  const account = await client.account.findUnique({ where: { accountCode } });
  if (!account) {
    throw new Error(`GL Account code ${accountCode} not found in Chart of Accounts.`);
  }
  return account;
};

export const getAccountByMappingKey = async (mappingKey, client = prisma) => {
  const mapping = await client.accountingAccountMapping.findUnique({
    where: { mappingKey },
    include: { account: true },
  });
  if (!mapping?.account) {
    throw new Error(`Accounting account mapping ${mappingKey} is not configured.`);
  }
  return mapping.account;
};

// ==========================================
// 2. CORE DOUBLE-ENTRY POSTING ENGINE
// ==========================================

/**
 * Atomic Journal Entry Poster
 * Enforces:
 * 1. Total Debits == Total Credits (Zero Imbalance)
 * 2. At least 2 lines
 * 3. Line cannot have both DR and CR
 * 4. Period is OPEN
 * 5. Idempotency (Cannot double post the same operational event)
 */
export const postJournalEntry = async ({
  transactionDate = null,
  sourceType,
  sourceId,
  idempotencyKey,
  referenceNumber = "",
  description,
  lines = [],
  createdBy = "system",
  allowClosedPeriod = false,
  accountingEventId = null,
  afterPost = null,
  throwOnIdempotencyConflict = false,
  client = prisma,
}) => {
  const hasExplicitTransactionDate = transactionDate !== null && transactionDate !== undefined;
  const cleanDate = hasExplicitTransactionDate ? new Date(transactionDate) : new Date();
  const idempKey = idempotencyKey || (sourceType && sourceId ? `${sourceType}:${sourceId}` : null);
  const normalized = normalizeBalancedJournalLines(lines);
  let expectedEventPayload = null;

  try {
    const postWithinTransaction = async (tx) => {
      const processedLines = [];
      for (const line of normalized.lines) {
        const account = line.accountId
          ? await tx.account.findUnique({ where: { id: line.accountId } })
          : line.mappingKey
          ? await getAccountByMappingKey(line.mappingKey, tx)
          : line.accountCode
          ? await getAccountByCode(line.accountCode, tx)
          : null;
        if (!account && (line.accountId || line.mappingKey || line.accountCode)) {
          throw new Error(`GL account ${line.accountId || line.mappingKey || line.accountCode} not found.`);
        }
        if (!account) throw new Error("Journal line requires account ID, mapping key, or legacy account code.");

        processedLines.push({
          accountId: account.id,
          debit: line.debit,
          credit: line.credit,
          description: line.description || description || "",
          customerId: line.customerId || null,
          customerName: line.customerName || "",
          supplierId: line.supplierId || null,
          supplierName: line.supplierName || "",
          productId: line.productId || null,
          assetId: line.assetId || null,
          accountingPartyId: line.accountingPartyId || null,
          costCenter: line.costCenter || "",
        });
      }

      const eventSourceType = sourceType || "MANUAL_JOURNAL";
      const eventPayloadSourceId = sourceId || null;
      const eventPayload = {
        sourceType: eventSourceType,
        sourceId: eventPayloadSourceId,
        effectiveAt: hasExplicitTransactionDate ? cleanDate.toISOString() : null,
        currency: "NPR",
        lines: processedLines.map((line) => ({
          accountId: line.accountId,
          accountingPartyId: line.accountingPartyId,
          productId: line.productId,
          debit: line.debit.toFixed(2),
          credit: line.credit.toFixed(2),
        })),
      };
      expectedEventPayload = eventPayload;

      if (idempKey) {
        const existingEntry = await tx.journalEntry.findUnique({
          where: { idempotencyKey: idempKey },
          include: {
            lines: { include: { account: true } },
            accountingEvent: { select: { payload: true } },
          },
        });
        if (existingEntry?.status === "POSTED") {
          assertJournalIdempotencyPayloadMatches(existingEntry, expectedEventPayload);
          if (afterPost) await afterPost(tx, existingEntry);
          return existingEntry;
        }
      }

      const { fiscalYear, period, fiscalYearNumber } = await ensureFiscalYearAndPeriod(cleanDate, tx);
      if (!allowClosedPeriod && (fiscalYear.status === "CLOSED" || period.status === "CLOSED")) {
        throw new Error(`Cannot post accounting transaction to closed period ${period.periodName} (${fiscalYear.name}).`);
      }

      const sequence = await tx.journalSequence.upsert({
        where: { fiscalYear: fiscalYearNumber },
        create: { fiscalYear: fiscalYearNumber, nextNumber: 2 },
        update: { nextNumber: { increment: 1 } },
      });
      const journalNumber = `JE-${fiscalYearNumber}-${String(sequence.nextNumber - 1).padStart(5, "0")}`;
      const accountingEventKey = idempKey || `JOURNAL:${journalNumber}`;
      eventPayload.sourceId = sourceId || journalNumber;
      eventPayload.effectiveAt = cleanDate.toISOString();
      expectedEventPayload = eventPayload;
      let accountingEvent;
      if (accountingEventId) {
        accountingEvent = await tx.accountingEvent.findUnique({ where: { id: accountingEventId } });
        if (
          !accountingEvent ||
          accountingEvent.idempotencyKey !== accountingEventKey ||
          accountingEvent.sourceType !== eventSourceType ||
          accountingEvent.sourceId !== (sourceId || journalNumber) ||
          accountingEvent.status !== "PROCESSING"
        ) {
          throw new Error("Accounting outbox event is not claimed for this journal posting.");
        }
      } else {
        accountingEvent = await tx.accountingEvent.create({
          data: {
            idempotencyKey: accountingEventKey,
            sourceType: eventSourceType,
            sourceId: sourceId || journalNumber,
            sourceVersion: 1,
            eventType: eventSourceType,
            effectiveAt: cleanDate,
            status: "PROCESSING",
            payload: eventPayload,
            payloadHash: hashAccountingEventPayload(eventPayload),
          },
        });
      }

      const journalEntry = await tx.journalEntry.create({
        data: {
          journalNumber,
          transactionDate: cleanDate,
          fiscalYearId: fiscalYear.id,
          accountingPeriodId: period.id,
          sourceType: sourceType || "MANUAL_JOURNAL",
          sourceId: sourceId || null,
          idempotencyKey: idempKey,
          accountingEventId: accountingEvent.id,
          referenceNumber: referenceNumber || "",
          description: description || `Journal entry ${journalNumber}`,
          status: "POSTED",
          totalDebit: normalized.totalDebit,
          totalCredit: normalized.totalCredit,
          createdBy,
          postedAt: new Date(),
          lines: { create: processedLines },
        },
        include: { lines: { include: { account: true } } },
      });

      for (const line of processedLines) {
        const account = await tx.account.findUnique({ where: { id: line.accountId } });
        const delta = account.normalBalance === "DEBIT"
          ? line.debit.minus(line.credit)
          : line.credit.minus(line.debit);
        await tx.account.update({
          where: { id: line.accountId },
          data: { currentBalance: { increment: delta } },
        });
      }

      if (afterPost) await afterPost(tx, journalEntry);

      await tx.accountingEvent.update({
        where: { id: accountingEvent.id },
        data: {
          status: "POSTED",
          processedAt: new Date(),
          claimedAt: null,
          nextAttemptAt: null,
          lastError: null,
        },
      });

      return journalEntry;
    };

    return await (typeof client.$transaction === "function"
      ? client.$transaction(postWithinTransaction)
      : postWithinTransaction(client));
  } catch (error) {
    if (idempKey && error.code === "P2002") {
      if (throwOnIdempotencyConflict) {
        const conflictError = new Error(`Concurrent journal posting used the same idempotency key: ${error.message}`);
        conflictError.statusCode = 409;
        conflictError.code = "ACCOUNTING_IDEMPOTENCY_CONFLICT";
        throw conflictError;
      }
      const existingEntry = await client.journalEntry.findUnique({
        where: { idempotencyKey: idempKey },
        include: {
          lines: { include: { account: true } },
          accountingEvent: { select: { payload: true } },
        },
      });
      if (existingEntry?.status === "POSTED" && expectedEventPayload) {
        assertJournalIdempotencyPayloadMatches(existingEntry, expectedEventPayload);
        return existingEntry;
      }
    }
    throw error;
  }
};

// ==========================================
// 3. OPERATIONAL BUSINESS TRANSACTION POSTERS
// ==========================================

/**
 * Delivered Sales Order Posting (Target Domain Model)
 * Recognized at NCM DELIVERED transition.
 * DR NCM COD Receivable (1170) or Bank (1120)
 * CR Product Sales Revenue (4100): Taxable base ex-VAT
 * CR Output VAT Payable (2120): 13% Output VAT
 * CR Delivery Revenue (4200): Delivery charge ex-VAT (if applicable)
 * DR COGS (5100): Approved Unit COGS * Qty
 * DR Input VAT Receivable (1150): Split if valid manufacturer tax invoice provided
 * CR Manufacturer Payable (2160): Approved COGS
 * Previously posted direct-sale commissions are preserved for historical return reversals only.
 */
const hydrateProductionCostRecognitionMode = async (items, client) => {
  const allocations = items.flatMap((item) =>
    Array.isArray(item?.productionCostAllocations) ? item.productionCostAllocations : []
  );
  const missingRecognitionMode = allocations.filter((allocation) =>
    !Object.prototype.hasOwnProperty.call(allocation, "manufacturerPayableRecognizedAtProduction")
  );
  const missingRecoverability = allocations.filter((allocation) =>
    !Object.prototype.hasOwnProperty.call(allocation, "inputVatRecoverable") &&
    allocation.vatInvoiceVerified === true &&
    allocation.costLayerId
  );
  const layerMetadata = [...new Set([...missingRecognitionMode, ...missingRecoverability])];
  if (!layerMetadata.length) return;

  const costLayerIds = [...new Set(layerMetadata
    .map((allocation) => allocation.costLayerId)
    .filter(Boolean))];
  if (missingRecognitionMode.some((allocation) => !allocation.costLayerId)) {
    throw new Error("Production cost allocation is missing its cost-layer recognition reference; reconcile before delivery accounting.");
  }
  const costLayers = await client.manufacturerInventoryCostLayer.findMany({
    where: { id: { in: costLayerIds } },
    select: {
      id: true,
      manufacturerId: true,
      unitVatAmount: true,
      vatInvoiceVerified: true,
      inputVatRecoverable: true,
      manufacturerPayableRecognizedAtProduction: true,
    },
  });
  const costLayersById = new Map(costLayers.map((layer) => [layer.id, layer]));
  for (const allocation of layerMetadata) {
    const layer = costLayersById.get(allocation.costLayerId);
    if (!layer) {
      if (Object.prototype.hasOwnProperty.call(allocation, "manufacturerPayableRecognizedAtProduction")) {
        allocation.inputVatRecoverable = false;
        continue;
      }
      throw new Error(`Production cost layer ${allocation.costLayerId} was not found; reconcile before delivery accounting.`);
    }
    if (allocation.manufacturerId == null) allocation.manufacturerId = layer.manufacturerId;
    allocation.unitVatAmount ??= String(layer.unitVatAmount || 0);
    allocation.vatInvoiceVerified ??= layer.vatInvoiceVerified === true;
    allocation.inputVatRecoverable ??= layer.inputVatRecoverable === true;
    allocation.manufacturerPayableRecognizedAtProduction =
      layer.manufacturerPayableRecognizedAtProduction === true;
  }
};

export const postManufacturerProductionAccounting = async ({
  productionRequest,
  manufacturer,
  goodQuantity,
  inventoryValue,
  recoverableInputVat = 0,
  supplierTaxIdType = null,
  supplierTaxIdNumber = null,
  transactionDate = null,
  inputVatTaxPoint = null,
  createdBy = "system",
  client = prisma,
} = {}) => {
  if (!productionRequest?.id || !manufacturer?.id || productionRequest.manufacturerId !== manufacturer.id) {
    throw new Error("A production request and its matching manufacturer are required for accounting.");
  }
  if (!Number.isInteger(goodQuantity) || goodQuantity < 0) {
    throw new Error("Good production quantity must be a non-negative whole number.");
  }
  if (goodQuantity === 0) return null;
  const postingDate = transactionDate ? new Date(transactionDate) : new Date();
  const taxPoint = inputVatTaxPoint ? new Date(inputVatTaxPoint) : postingDate;

  const inventoryAmount = new Prisma.Decimal(String(inventoryValue))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const inputVatAmount = new Prisma.Decimal(String(recoverableInputVat || 0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const sellerTaxTreatment = await resolveSellerTaxTreatment(taxPoint, { client });
  if (
    !inventoryAmount.isFinite() || !inventoryAmount.greaterThan(0) ||
    !inputVatAmount.isFinite() || inputVatAmount.isNegative()
  ) {
    throw new Error("Production inventory and recoverable VAT amounts must be valid non-negative values.");
  }
  if (inputVatAmount.greaterThan(0) && sellerTaxTreatment.taxStatus !== "VAT_REGISTERED") {
    throw new Error("Input VAT cannot be recognized while the business is not VAT-registered.");
  }

  const manufacturerRecord = await client.manufacturer.findUnique({
    where: { id: manufacturer.id },
    select: { id: true, name: true },
  });
  if (!manufacturerRecord) throw new Error("Manufacturer was not found for production accounting.");
  const supplierTaxIdentity = { taxIdType: supplierTaxIdType, taxIdNumber: supplierTaxIdNumber };
  if (inputVatAmount.greaterThan(0) && !hasValidVatSupplierIdentity(supplierTaxIdentity)) {
    throw new Error("Input VAT cannot be recognized without a VAT supplier identity snapshot containing a 9-digit ID.");
  }
  const party = await ensureAccountingParty({
    partyType: "MANUFACTURER",
    sourceEntityId: manufacturer.id,
    displayName: manufacturerRecord.name || `Manufacturer (${manufacturer.id.slice(-6)})`,
  }, { client });

  const payableAmount = inventoryAmount.plus(inputVatAmount)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const idempotencyKey = `MANUFACTURER_PRODUCTION:${productionRequest.id}`;
  const documentHash = crypto.createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 24).toUpperCase();
  const lines = [
    {
      mappingKey: "INVENTORY",
      debit: inventoryAmount,
      credit: 0,
      description: `Accepted good production inventory for request ${productionRequest.id}`,
    },
    ...(inputVatAmount.greaterThan(0) ? [{
      mappingKey: "INPUT_VAT_RECEIVABLE",
      debit: inputVatAmount,
      credit: 0,
      description: `Verified manufacturer input VAT for production request ${productionRequest.id}`,
      supplierId: manufacturer.id,
      accountingPartyId: party.id,
    }] : []),
    {
      mappingKey: "MANUFACTURER_PAYABLE",
      debit: 0,
      credit: payableAmount,
      description: `Manufacturer payable for accepted production request ${productionRequest.id}`,
      supplierId: manufacturer.id,
      accountingPartyId: party.id,
    },
  ];

  return postJournalEntry({
    transactionDate,
    sourceType: "MANUFACTURER_PRODUCTION",
    sourceId: productionRequest.id,
    idempotencyKey,
    referenceNumber: `MFG-PROD-${productionRequest.id.slice(-6)}`,
    description: `Accepted production receipt and manufacturer payable for request ${productionRequest.id}`,
    createdBy,
    lines,
    afterPost: async (tx) => {
      await createAccountingDocument({
        documentType: "BILL",
        documentNumber: `MFG-PROD-${documentHash}`,
        partyId: party.id,
        partyTaxIdType: supplierTaxIdentity.taxIdType,
        partyTaxIdNumber: supplierTaxIdentity.taxIdNumber,
        side: "PAYABLE",
        sourceType: "MANUFACTURER_PRODUCTION",
        sourceId: productionRequest.id,
        amount: payableAmount,
        issueDate: postingDate,
        idempotencyKey,
        notes: `Manufacturer payable for accepted production request ${productionRequest.id}.`,
      }, { client: tx });
    },
    client,
  });
};

export const postManufacturerLogisticsAccounting = async ({
  shipment,
  transfer,
  freightCharge,
  transactionDate = null,
  createdBy = "system",
  client = prisma,
} = {}) => {
  const amount = new Prisma.Decimal(String(freightCharge ?? ""));
  if (!shipment?.id || !transfer?.id || !transfer?.manufacturerId || !transfer?.manufacturer?.name) {
    throw new Error("A dispatched shipment, transfer, and manufacturer are required for freight accounting.");
  }
  if (!amount.isFinite() || !amount.greaterThan(0)) {
    throw new Error("Manufacturer-paid local freight must be a valid amount greater than zero.");
  }
  const party = await ensureAccountingParty({
    partyType: "MANUFACTURER",
    sourceEntityId: transfer.manufacturerId,
    displayName: transfer.manufacturer.name,
  }, { client });
  const idempotencyKey = `MANUFACTURER_LOGISTICS:TRANSFER:${shipment.id}`;
  const documentHash = crypto.createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 24).toUpperCase();

  return postJournalEntry({
    transactionDate,
    sourceType: "MANUFACTURER_LOGISTICS",
    sourceId: shipment.id,
    idempotencyKey,
    referenceNumber: `MFG-LOG-${shipment.id.slice(-8).toUpperCase()}`,
    description: `Manufacturer-paid logistics for stock transfer ${transfer.id}`,
    createdBy,
    lines: [
      {
        mappingKey: "DELIVERY_EXPENSE",
        debit: amount,
        credit: 0,
        description: `Local logistics expense for stock transfer ${transfer.id}`,
        supplierId: transfer.manufacturerId,
        supplierName: transfer.manufacturer.name,
        accountingPartyId: party.id,
      },
      {
        mappingKey: "MANUFACTURER_PAYABLE",
        debit: 0,
        credit: amount,
        description: `Local logistics payable to ${transfer.manufacturer.name}`,
        supplierId: transfer.manufacturerId,
        accountingPartyId: party.id,
      },
    ],
    afterPost: async (tx) => createAccountingDocument({
      documentType: "BILL",
      documentNumber: `MFG-LOG-${documentHash}`,
      partyId: party.id,
      side: "PAYABLE",
      sourceType: "MANUFACTURER_LOGISTICS",
      sourceId: shipment.id,
      amount,
      issueDate: transactionDate,
      idempotencyKey,
      notes: `Manufacturer-paid local freight for stock transfer ${transfer.id}.`,
    }, { client: tx }),
    client,
  });
};

const applyAdminOrderAdvanceToInvoice = async ({
  client,
  order,
  receipt,
  invoice,
  customerParty,
  amount,
}) => {
  if (!customerParty?.id || !invoice?.id || !receipt?.cashTransactionId) {
    throw new Error("Order prepayment is missing its customer, invoice, or cash receipt link.");
  }
  const receiptAmount = accountingDecimal(receipt.amount, "Order prepayment amount");
  if (!receiptAmount.equals(amount)) {
    throw Object.assign(new Error("Order prepayment does not match the delivered order total."), {
      code: "ORDER_PREPAYMENT_AMOUNT_MISMATCH",
    });
  }

  const applicationJournal = await postJournalEntry({
    transactionDate: null,
    sourceType: "ORDER_CUSTOMER_ADVANCE_APPLICATION",
    sourceId: receipt.id,
    idempotencyKey: `ORDER_CUSTOMER_ADVANCE_APPLICATION:${receipt.id}`,
    referenceNumber: `ADV-APP-${order.orderReference}`,
    description: `Apply customer advance to delivered order ${order.orderReference}`,
    createdBy: receipt.receivedByAccountId || "system",
    lines: [
      {
        accountCode: "2140",
        debit: amount,
        credit: 0,
        description: `Apply customer advance for order ${order.orderReference}`,
        accountingPartyId: customerParty.id,
      },
      {
        mappingKey: "CUSTOMER_RECEIVABLE_CONTROL",
        debit: 0,
        credit: amount,
        description: `Settle customer receivable for order ${order.orderReference}`,
        customerId: order.userId,
        accountingPartyId: customerParty.id,
      },
    ],
    client,
  });

  const allocationKey = `ORDER_ADMIN_PAYMENT_ALLOCATION:${receipt.id}:${invoice.id}`;
  const existingAllocation = await client.accountingAllocation.findUnique({
    where: { idempotencyKey: allocationKey },
  });
  if (existingAllocation) {
    if (
      existingAllocation.documentId !== invoice.id ||
      existingAllocation.cashTransactionId !== receipt.cashTransactionId ||
      existingAllocation.journalEntryId !== applicationJournal.id ||
      !accountingDecimal(existingAllocation.amount).equals(amount)
    ) {
      throw new Error("Stored order advance allocation does not match its invoice and journal.");
    }
  } else {
    const allocation = await allocatePaymentToDocuments({
      partyId: customerParty.id,
      amount,
      journalEntryId: applicationJournal.id,
      cashTransactionId: receipt.cashTransactionId,
      allocationType: "CASH",
      targetDocumentIds: [invoice.id],
      notes: `Apply verified advance receipt ${receipt.id} to order ${order.orderReference}`,
      idempotencyKey: `ORDER_ADMIN_PAYMENT_ALLOCATION:${receipt.id}`,
    }, { client });
    if (!allocation.unallocatedAmount.isZero() || !allocation.totalAllocated.equals(amount)) {
      throw Object.assign(new Error("Order advance could not be fully allocated to its delivered-sale invoice."), {
        code: "ORDER_PREPAYMENT_ALLOCATION_FAILED",
      });
    }
  }

  await client.orderAdminPaymentReceipt.update({
    where: { id: receipt.id },
    data: {
      applicationJournalEntryId: applicationJournal.id,
      accountingDocumentId: invoice.id,
      appliedAt: new Date(),
    },
  });
};

const applyCodOrderAdvances = async ({
  client,
  orderId,
  amount,
  journalEntryId,
  accountingDocumentId,
  saleSourceId,
}) => {
  let remaining = accountingDecimal(amount, "COD advance application");
  if (!remaining.greaterThan(0)) return;
  const receipts = await client.orderAdminPaymentReceipt.findMany({
    where: { orderId },
    orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
    include: { applications: { select: { amount: true } } },
  });
  for (const receipt of receipts) {
    if (!remaining.greaterThan(0)) break;
    const alreadyApplied = (receipt.applications || []).reduce(
      (total, application) => total.plus(accountingDecimal(application.amount)),
      accountingDecimal("0"),
    );
    const available = accountingDecimal(receipt.amount).minus(alreadyApplied);
    if (!available.greaterThan(0)) continue;
    const appliedAmount = available.greaterThan(remaining) ? remaining : available;
    const idempotencyKey = `ORDER_ADMIN_PAYMENT_APPLICATION:${receipt.id}:${saleSourceId}`;
    const existing = await client.orderAdminPaymentApplication.findUnique({
      where: { idempotencyKey },
    });
    if (existing) {
      if (
        existing.orderId !== orderId ||
        existing.receiptId !== receipt.id ||
        existing.journalEntryId !== journalEntryId ||
        !accountingDecimal(existing.amount).equals(appliedAmount)
      ) {
        throw new Error("Stored COD advance application does not match its sale journal.");
      }
    } else {
      await client.orderAdminPaymentApplication.create({
        data: {
          orderId,
          receiptId: receipt.id,
          idempotencyKey,
          amount: appliedAmount,
          journalEntryId,
          accountingDocumentId,
        },
      });
    }
    remaining = remaining.minus(appliedAmount);
  }
  if (remaining.greaterThan(0)) {
    throw Object.assign(new Error("COD customer advances could not be linked to the delivered sale."), {
      code: "ORDER_PREPAYMENT_APPLICATION_FAILED",
    });
  }
};

export const postDeliveredOrderAccounting = async (orderOrParams, opts = {}) => {
  const client = opts.client || prisma;
  const order = orderOrParams.order || orderOrParams;
  const deliveryOrder = orderOrParams.deliveryOrder || opts.deliveryOrder || null;
  const fulfillmentAttempt = orderOrParams.fulfillmentAttempt || opts.fulfillmentAttempt || null;
  const saleSourceId = fulfillmentAttempt?.id || order?.id;
  if (!order || !order.id) return null;

  const acceptedPricing = effectiveOrderPricingSnapshot(order);
  const grossAmount = quantizeNprAmount(pricingSnapshotAmounts(order).finalPayableTotal);
  if (!grossAmount.greaterThan(0)) {
    throw Object.assign(new Error("Delivered sale requires a positive source order amount."), {
      code: "DELIVERED_SALE_AMOUNT_INVALID",
    });
  }

  const deliveryCharge = quantizeNprAmount(
    acceptedPricing?.totals.deliveryFee ??
      String(order.deliveryCharge ?? order.deliveryFee ?? deliveryOrder?.customerDeliveryCharge ?? 0),
  );
  if (deliveryCharge.isNegative() || deliveryCharge.greaterThan(grossAmount)) {
    throw Object.assign(new Error("Delivered sale has an invalid delivery charge relative to its source order amount."), {
      code: "DELIVERED_SALE_AMOUNT_INVALID",
    });
  }
  const productGross = grossAmount.minus(deliveryCharge);

  const taxPoint = await resolveOrderTaxPoint({
    ...order,
    deliveredAt: order.deliveredAt || deliveryOrder?.deliveredAt,
  }, { client });
  const sellerTaxTreatment = await resolveSellerTaxTreatment(taxPoint, { client });
  const vatRate = accountingDecimal(sellerTaxTreatment.vatRate ?? "0", "Output VAT rate");
  if (vatRate.isNegative() || vatRate.greaterThan(100)) {
    throw Object.assign(new Error("Delivered sale has an invalid effective VAT rate."), {
      code: "DELIVERED_SALE_TAX_RATE_INVALID",
    });
  }
  const vatDivisor = addDecimals("1", divideDecimals(vatRate, "100", {
    significantDigits: 40,
    roundingMode: Prisma.Decimal.ROUND_HALF_EVEN,
  }));
  const productTaxable = quantizeNprAmount(divideDecimals(productGross, vatDivisor, {
    significantDigits: 40,
    roundingMode: Prisma.Decimal.ROUND_HALF_EVEN,
  }));
  const productVat = quantizeNprAmount(productGross.minus(productTaxable));

  const deliveryTaxable = deliveryCharge.greaterThan(0)
    ? quantizeNprAmount(divideDecimals(deliveryCharge, vatDivisor, {
      significantDigits: 40,
      roundingMode: Prisma.Decimal.ROUND_HALF_EVEN,
    }))
    : accountingDecimal("0");
  const deliveryVat = quantizeNprAmount(deliveryCharge.minus(deliveryTaxable));
  const totalVat = addDecimals(productVat, deliveryVat);

  const items = parseAccountingItems(order.items, "Delivered-sale accounting");

  await hydrateProductionCostRecognitionMode(items, client);

  const saleChannel = classifySaleChannel(order);
  const isDirectDistributorSale = saleChannel === "DISTRIBUTOR_DIRECT";
  const isDirectManufacturerSale = saleChannel === "MANUFACTURER_DIRECT";
  const isDistributorCollectedSale = isDirectDistributorSale;
  const isSelfFulfilledDirectSale = isDirectDistributorSale || isDirectManufacturerSale;
  const manufacturerCosts = new Map();
  let directLegacyInventoryCogs = accountingDecimal("0");
  const fallbackManufacturerId = order.manufacturerId || deliveryOrder?.manufacturerId ||
    items.find((item) => item?.manufacturerId)?.manufacturerId ||
    items.flatMap((item) => item?.productionCostAllocations || [])
      .find((allocation) => allocation?.manufacturerId)?.manufacturerId || null;
  const getManufacturerCosts = (manufacturerId) => {
    const key = manufacturerId || "";
    if (!manufacturerCosts.has(key)) {
      manufacturerCosts.set(key, {
        manufacturerId: manufacturerId || null,
        productionCogs: accountingDecimal("0"),
        productionInputVat: accountingDecimal("0"),
        inventoryRecognizedCogs: accountingDecimal("0"),
        legacyGrossCogs: accountingDecimal("0"),
        legacyInputVat: accountingDecimal("0"),
        legacyDeliveryOverhead: accountingDecimal("0"),
        party: null,
      });
    }
    return manufacturerCosts.get(key);
  };
  for (const item of items) {
    const qty = accountingDecimal(String(item.quantity ?? 1), "Order item quantity");
    if (!qty.greaterThan(0)) {
      throw Object.assign(new Error("Delivered sale contains a nonpositive order item quantity."), {
        code: "DELIVERED_SALE_QUANTITY_INVALID",
      });
    }
    if (Array.isArray(item.productionCostAllocations) && item.productionCostAllocations.length > 0) {
      const allocatedQuantity = item.productionCostAllocations.reduce(
        (total, allocation) => addDecimals(
          total,
          accountingDecimal(String(allocation.quantity ?? 0), "Production allocation quantity"),
        ),
        accountingDecimal("0"),
      );
      const legacyQuantity = accountingDecimal(String(item.legacyCostQuantity ?? 0), "Legacy cost quantity");
      if (legacyQuantity.isNegative() || compareDecimals(addDecimals(allocatedQuantity, legacyQuantity), qty) !== 0) {
        throw Object.assign(new Error("Delivered sale production and legacy cost quantities do not match the fulfilled order quantity."), {
          code: "DELIVERED_SALE_QUANTITY_INVALID",
        });
      }
    }
    const manufacturerId = item.manufacturerId || fallbackManufacturerId;
    if (Array.isArray(item.productionCostAllocations)) {
      for (const allocation of item.productionCostAllocations) {
        const allocationQty = accountingDecimal(String(allocation.quantity ?? 0), "Production allocation quantity");
        const unitCogs = accountingDecimal(String(allocation.unitCogs ?? 0), "Production unit COGS");
        if (allocationQty.isNegative() || unitCogs.isNegative()) {
          throw Object.assign(new Error("Delivered sale contains a negative production quantity or unit COGS."), {
            code: "DELIVERED_SALE_COST_INVALID",
          });
        }
        const unitDeliveryCost = accountingDecimal(String(allocation.unitDeliveryCost ?? 0), "Production unit delivery cost");
        const unitVatAmount = accountingDecimal(String(allocation.unitVatAmount ?? 0), "Production unit VAT");
        if (unitDeliveryCost.isNegative() || unitVatAmount.isNegative()) {
          throw Object.assign(new Error("Delivered sale contains a negative production delivery cost or VAT amount."), {
            code: "DELIVERED_SALE_COST_INVALID",
          });
        }
        const allocationManufacturerId = Object.prototype.hasOwnProperty.call(allocation, "manufacturerId")
          ? allocation.manufacturerId
          : manufacturerId;
        const costs = getManufacturerCosts(allocationManufacturerId);
        costs.legacyDeliveryOverhead = costs.legacyDeliveryOverhead.plus(
          multiplyDecimals(unitDeliveryCost, allocationQty)
        );
        if (allocation.manufacturerPayableRecognizedAtProduction === true) {
          costs.inventoryRecognizedCogs = costs.inventoryRecognizedCogs.plus(multiplyDecimals(unitCogs, allocationQty));
        } else {
          costs.productionCogs = costs.productionCogs.plus(multiplyDecimals(unitCogs, allocationQty));
        }
        if (allocation.manufacturerPayableRecognizedAtProduction !== true && allocation.vatInvoiceVerified === true) {
          const allocationVat = multiplyDecimals(unitVatAmount, allocationQty);
          if (allocation.inputVatRecoverable === true) {
            costs.productionInputVat = costs.productionInputVat.plus(allocationVat);
          } else {
            costs.productionCogs = costs.productionCogs.plus(allocationVat);
          }
        }
      }
      const legacyQty = accountingDecimal(String(
        item.legacyCostQuantity ?? (item.productionCostAllocations.length > 0 ? 0 : qty)
      ), "Legacy cost quantity");
      const legacyUnitCost = accountingDecimal(String(
        item.legacyUnitCogsVatInclusiveAtAcceptance ??
        item.agreedUnitCogsVatInclusiveAtAcceptance ??
        item.costPrice ??
        0
      ), "Legacy unit COGS");
      const legacyUnitDeliveryCost = accountingDecimal(
        String(item.unitDeliveryCost ?? item.approvedDeliveryCost ?? 0),
        "Legacy unit delivery cost",
      );
      if (legacyQty.isNegative() || legacyUnitCost.isNegative() || legacyUnitDeliveryCost.isNegative()) {
        throw Object.assign(new Error("Delivered sale contains a negative legacy quantity or unit COGS."), {
          code: "DELIVERED_SALE_COST_INVALID",
        });
      }
      if (legacyQty.greaterThan(0)) {
        const costs = getManufacturerCosts(manufacturerId);
        const directLegacyUnitCost = item.legacyInventoryUnitCogs ?? item.costPrice;
        if (isDirectDistributorSale) {
          if (directLegacyUnitCost === undefined || directLegacyUnitCost === null || directLegacyUnitCost === "") {
            throw Object.assign(new Error("Direct distributor fulfillment is missing auditable inventory COGS."), {
              code: "DELIVERED_SALE_COST_INVALID",
            });
          }
          const directUnitCost = accountingDecimal(String(directLegacyUnitCost), "Legacy inventory unit COGS");
          if (directUnitCost.isNegative()) {
            throw Object.assign(new Error("Delivered sale contains a negative legacy inventory unit COGS."), {
              code: "DELIVERED_SALE_COST_INVALID",
            });
          }
          directLegacyInventoryCogs = directLegacyInventoryCogs.plus(
            multiplyDecimals(directUnitCost, legacyQty)
          );
        } else {
          costs.legacyGrossCogs = costs.legacyGrossCogs.plus(multiplyDecimals(legacyUnitCost, legacyQty));
        }
        costs.legacyDeliveryOverhead = costs.legacyDeliveryOverhead.plus(
          multiplyDecimals(legacyUnitDeliveryCost, legacyQty)
        );
      }
    } else {
      const unitCost = item.agreedUnitCogsVatInclusiveAtAcceptance !== undefined && item.agreedUnitCogsVatInclusiveAtAcceptance !== null
        ? accountingDecimal(String(item.agreedUnitCogsVatInclusiveAtAcceptance), "Agreed unit COGS")
        : accountingDecimal(String(item.costPrice ?? 0), "Legacy unit COGS");
      if (unitCost.isNegative()) {
        throw Object.assign(new Error("Delivered sale contains a negative unit COGS."), {
          code: "DELIVERED_SALE_COST_INVALID",
        });
      }
      const costs = getManufacturerCosts(manufacturerId);
      const directLegacyUnitCost = item.legacyInventoryUnitCogs ?? item.costPrice;
      if (isDirectDistributorSale) {
        if (directLegacyUnitCost === undefined || directLegacyUnitCost === null || directLegacyUnitCost === "") {
          throw Object.assign(new Error("Direct distributor fulfillment is missing auditable inventory COGS."), {
            code: "DELIVERED_SALE_COST_INVALID",
          });
        }
        const directUnitCost = accountingDecimal(String(directLegacyUnitCost), "Legacy inventory unit COGS");
        if (directUnitCost.isNegative()) {
          throw Object.assign(new Error("Delivered sale contains a negative legacy inventory unit COGS."), {
            code: "DELIVERED_SALE_COST_INVALID",
          });
        }
        directLegacyInventoryCogs = directLegacyInventoryCogs.plus(
          multiplyDecimals(directUnitCost, qty)
        );
      } else {
        costs.legacyGrossCogs = costs.legacyGrossCogs.plus(multiplyDecimals(unitCost, qty));
      }
      costs.legacyDeliveryOverhead = costs.legacyDeliveryOverhead.plus(
        multiplyDecimals(String(item.unitDeliveryCost ?? item.approvedDeliveryCost ?? 0), qty)
      );
    }
  }

  for (const costs of manufacturerCosts.values()) {
    costs.productionCogs = quantizeNprAmount(costs.productionCogs);
    costs.productionInputVat = quantizeNprAmount(costs.productionInputVat);
    costs.inventoryRecognizedCogs = quantizeNprAmount(costs.inventoryRecognizedCogs);
    costs.legacyGrossCogs = quantizeNprAmount(costs.legacyGrossCogs);
    costs.legacyDeliveryOverhead = quantizeNprAmount(costs.legacyDeliveryOverhead);
  }

  directLegacyInventoryCogs = quantizeNprAmount(directLegacyInventoryCogs);
  const paymentMethod = String(order.paymentMethod || "COD").toUpperCase();
  const isCod = paymentMethod === "COD";
  const orderAdminPaymentReceipts = client.orderAdminPaymentReceipt?.findMany
    ? await client.orderAdminPaymentReceipt.findMany({
        where: { orderId: order.id },
        select: {
          id: true,
          amount: true,
          tenderMethod: true,
          cashTransactionId: true,
          journalEntryId: true,
          applicationJournalEntryId: true,
          accountingDocumentId: true,
        },
      })
    : [];
  const totalAdminAdvance = orderAdminPaymentReceipts.reduce(
    (total, receipt) => total.plus(accountingDecimal(receipt.amount)),
    accountingDecimal("0"),
  );
  const verifiedAdminAdvance = totalAdminAdvance.equals(grossAmount) &&
    orderAdminPaymentReceipts.length > 0;
  const codAdvanceAmount = isCod
    ? accountingDecimal(
        fulfillmentAttempt
          ? String(order.paymentAdvanceAmount || "0")
          : totalAdminAdvance.toString(),
        "COD customer advance",
      )
    : accountingDecimal("0");
  if (codAdvanceAmount.isNegative() || codAdvanceAmount.greaterThan(grossAmount)) {
    throw Object.assign(new Error("COD customer advance exceeds the delivered sale amount."), {
      code: "ORDER_PREPAYMENT_AMOUNT_MISMATCH",
    });
  }
  const codReceivableAmount = grossAmount.minus(codAdvanceAmount);
  if (
    order.payment === true &&
    (!isCod || isSelfFulfilledDirectSale) &&
    !verifiedAdminAdvance
  ) {
    throw Object.assign(new Error("Delivered sale has a paid status without a source-linked customer receipt."), {
      code: "DELIVERED_SALE_TENDER_UNVERIFIED",
    });
  }
  const collectionDistributorId = isCod && !isDirectManufacturerSale
    ? String(order.collectionDistributorId || "").trim()
    : "";
  const tenderMappingKey = isDistributorCollectedSale
    ? "DISTRIBUTOR_HUB_SALE_RECEIVABLE"
    : isSelfFulfilledDirectSale
      ? "CUSTOMER_RECEIVABLE_CONTROL"
    : isCod
      ? collectionDistributorId ? "DISTRIBUTOR_COD_RECEIVABLE" : "NCM_COD_RECEIVABLE"
      : "CUSTOMER_RECEIVABLE_CONTROL";

  let customerParty = null;
  if (order.userId && !isDistributorCollectedSale) {
    customerParty = await ensureAccountingParty({
      partyType: "CUSTOMER",
      sourceEntityId: order.userId,
      displayName: order.customerName || `Customer (${order.userId.slice(-6)})`,
    }, { client });
  }

  let collectionDistributorParty = null;
  let hubSaleDistributorParty = null;
  let ncmParty = null;
  if (isDistributorCollectedSale) {
    if (!order.distributorId) {
      throw new Error("Distributor for hub-sale receivable was not found.");
    }
    const distributor = await client.distributor.findUnique({
      where: { id: order.distributorId },
      select: { id: true, name: true },
    });
    if (!distributor) throw new Error("Distributor for hub-sale receivable was not found.");
    hubSaleDistributorParty = await ensureAccountingParty({
      partyType: "DISTRIBUTOR",
      sourceEntityId: distributor.id,
      displayName: distributor.name || `Distributor (${distributor.id.slice(-6)})`,
    }, { client });
  } else if (collectionDistributorId) {
    const distributor = await client.distributor.findUnique({
      where: { id: collectionDistributorId },
      select: { id: true, name: true },
    });
    if (!distributor) throw new Error("Distributor for COD receivable was not found.");
    collectionDistributorParty = await ensureAccountingParty({
      partyType: "DISTRIBUTOR",
      sourceEntityId: collectionDistributorId,
      displayName: distributor.name || `Distributor (${collectionDistributorId.slice(-6)})`,
    }, { client });
  } else if (tenderMappingKey === "NCM_COD_RECEIVABLE") {
    ncmParty = await ensureAccountingParty({
      partyType: "CARRIER",
      sourceEntityId: "NCM",
      displayName: "Nepal Can Move (NCM)",
    }, { client });
  }

  for (const costs of manufacturerCosts.values()) {
    if (!costs.manufacturerId) continue;
    const mfg = await client.manufacturer.findUnique({ where: { id: costs.manufacturerId } });
    costs.party = await ensureAccountingParty({
      partyType: "MANUFACTURER",
      sourceEntityId: costs.manufacturerId,
      displayName: mfg?.name || `Manufacturer (${costs.manufacturerId.slice(-6)})`,
    }, { client });
  }
  if ([...manufacturerCosts.values()].some((costs) =>
    costs.legacyDeliveryOverhead.greaterThan(0) && !costs.party
  )) {
    throw new Error("Legacy delivery/other cost requires a manufacturer accounting party.");
  }

  const lines = [
    {
      mappingKey: tenderMappingKey,
      debit: isCod ? codReceivableAmount : grossAmount,
      credit: 0,
      description: isDistributorCollectedSale
        ? `Distributor receivable for direct sale #${order.id.slice(-6)}`
        : isCod
        ? `Outstanding COD receivable for delivered Order #${order.id.slice(-6)}`
        : `Customer receivable for delivered Order #${order.id.slice(-6)}`,
      customerId: collectionDistributorParty || hubSaleDistributorParty || ncmParty ? null : order.userId,
      accountingPartyId: hubSaleDistributorParty?.id || collectionDistributorParty?.id || ncmParty?.id || customerParty?.id,
    },
    {
      mappingKey: "PRODUCT_SALES_REVENUE",
      debit: 0,
      credit: productTaxable,
      description: `Sales Revenue ex-VAT for Order #${order.id.slice(-6)}`,
      customerId: isDistributorCollectedSale ? null : order.userId,
      accountingPartyId: isDistributorCollectedSale ? null : customerParty?.id,
    },
    {
      mappingKey: "OUTPUT_VAT_PAYABLE",
      debit: 0,
      credit: totalVat,
      description: `${vatRate.toFixed(2)}% Output VAT Collected on Order #${order.id.slice(-6)}`,
    },
  ];

  if (codAdvanceAmount.greaterThan(0)) {
    lines.push({
      accountCode: "2140",
      debit: codAdvanceAmount,
      credit: 0,
      description: `Apply verified customer prepayment to delivered COD order #${order.id.slice(-6)}`,
      accountingPartyId: customerParty?.id,
    });
  }

  if (deliveryTaxable.greaterThan(0)) {
    lines.push({
      mappingKey: "DELIVERY_REVENUE",
      debit: 0,
      credit: deliveryTaxable,
      description: `Delivery Revenue ex-VAT for Order #${order.id.slice(-6)}`,
      customerId: isDistributorCollectedSale ? null : order.userId,
    });
  }

  for (const costs of manufacturerCosts.values()) {
    const legacyCogs = costs.legacyGrossCogs.minus(costs.legacyInputVat);
    const cogs = costs.productionCogs.plus(costs.inventoryRecognizedCogs).plus(legacyCogs);
    const inputVat = costs.productionInputVat.plus(costs.legacyInputVat);
    const manufacturerPayable = costs.productionCogs.plus(costs.productionInputVat).plus(costs.legacyGrossCogs);
    if (cogs.greaterThan(0)) {
      lines.push({
        mappingKey: "COGS",
        debit: cogs,
        credit: 0,
        description: `Cost of goods sold for delivered Order #${order.id.slice(-6)}`,
        accountingPartyId: costs.party?.id,
      });
    }
    if (costs.inventoryRecognizedCogs.greaterThan(0)) {
      lines.push({
        mappingKey: "INVENTORY",
        debit: 0,
        credit: costs.inventoryRecognizedCogs,
        description: `Relieve inventory for delivered Order #${order.id.slice(-6)}`,
      });
    }
    if (inputVat.greaterThan(0)) {
      lines.push({
        mappingKey: "INPUT_VAT_RECEIVABLE",
        debit: inputVat,
        credit: 0,
        description: `Verified manufacturer input VAT for delivered Order #${order.id.slice(-6)}`,
        accountingPartyId: costs.party?.id,
      });
    }
    if (costs.legacyDeliveryOverhead.greaterThan(0)) {
      lines.push({
        mappingKey: "DELIVERY_EXPENSE",
        debit: costs.legacyDeliveryOverhead,
        credit: 0,
        description: `Legacy delivery/other cost for delivered Order #${order.id.slice(-6)}`,
        accountingPartyId: costs.party?.id,
      });
    }
    const totalManufacturerPayable = manufacturerPayable.plus(costs.legacyDeliveryOverhead);
    if (totalManufacturerPayable.greaterThan(0)) {
      lines.push({
        mappingKey: "MANUFACTURER_PAYABLE",
        debit: 0,
        credit: totalManufacturerPayable,
        description: `Manufacturer payable recognized on delivery of Order #${order.id.slice(-6)}`,
        supplierId: costs.manufacturerId,
        accountingPartyId: costs.party?.id,
      });
    }
  }

  if (directLegacyInventoryCogs.greaterThan(0)) {
    lines.push(
      {
        mappingKey: "COGS",
        debit: directLegacyInventoryCogs,
        credit: 0,
        description: `Legacy hub inventory COGS for direct Order #${order.id.slice(-6)}`,
      },
      {
        mappingKey: "INVENTORY",
        debit: 0,
        credit: directLegacyInventoryCogs,
        description: `Legacy hub inventory reduction for direct Order #${order.id.slice(-6)}`,
      },
    );
  }

  const transactionDate = order.deliveredAt || deliveryOrder?.deliveredAt || null;

  return await postJournalEntry({
    transactionDate: transactionDate ? new Date(transactionDate) : null,
    sourceType: "DELIVERY_SALE",
    sourceId: saleSourceId,
    idempotencyKey: `DELIVERY_SALE:${saleSourceId}`,
    referenceNumber: `ORD-${order.id.slice(-6)}`,
    description: `Delivered sale, revenue, VAT, and manufacturer COGS for Order #${order.id.slice(-6)}`,
    lines,
    accountingEventId: opts.accountingEventId,
    afterPost: async (tx, postedEntry) => {
      if (collectionDistributorParty || ncmParty) {
        const codInvoice = await createAccountingDocument({
          documentType: "INVOICE",
          documentNumber: collectionDistributorParty
            ? `DCO-${saleSourceId}`
            : `NCM-COD-${saleSourceId}`,
          partyId: collectionDistributorParty?.id || ncmParty.id,
          side: "RECEIVABLE",
          sourceType: collectionDistributorParty ? "DISTRIBUTOR_COD_SALE" : "NCM_COD_SALE",
          sourceId: saleSourceId,
          amount: codReceivableAmount,
          issueDate: transactionDate,
          idempotencyKey: collectionDistributorParty
            ? `DISTRIBUTOR_COD_SALE:${saleSourceId}`
            : `NCM_COD_SALE:${saleSourceId}`,
          notes: collectionDistributorParty
            ? `Remaining COD receivable from distributor for delivered order ${order.id}.`
            : `Remaining COD receivable from NCM for delivered order ${order.id}.`,
        }, { client: tx });
        if (codAdvanceAmount.greaterThan(0)) {
          await applyCodOrderAdvances({
            client: tx,
            orderId: order.id,
            amount: codAdvanceAmount,
            journalEntryId: postedEntry.id,
            accountingDocumentId: codInvoice.id,
            saleSourceId,
          });
        }
      } else if (isDistributorCollectedSale) {
        await createAccountingDocument({
          documentType: "INVOICE",
          documentNumber: `DISTRIBUTOR-HUB-${order.id}`,
          partyId: hubSaleDistributorParty.id,
          side: "RECEIVABLE",
          sourceType: "DISTRIBUTOR_HUB_SALE",
          sourceId: order.id,
          amount: grossAmount,
          issueDate: transactionDate,
          idempotencyKey: `DISTRIBUTOR_HUB_SALE:${order.id}`,
          notes: `Distributor receivable for direct distributor sale ${order.id}; customer tender is collected by the distributor.`,
        }, { client: tx });
      } else if (tenderMappingKey === "CUSTOMER_RECEIVABLE_CONTROL") {
        if (!customerParty?.id) {
          throw new Error(`Customer accounting party is required for customer receivable ${order.id}.`);
        }
        const customerInvoice = await createAccountingDocument({
          documentType: "INVOICE",
          documentNumber: `DIRECT-${order.id}`,
          partyId: customerParty.id,
          side: "RECEIVABLE",
          sourceType: "DIRECT_ORDER_RECEIVABLE",
          sourceId: order.id,
          amount: grossAmount,
          issueDate: transactionDate,
          idempotencyKey: `DIRECT_ORDER_RECEIVABLE:${order.id}`,
          notes: `Customer receivable for delivered order ${order.id}.`,
        }, { client: tx });
        if (orderAdminPaymentReceipts.length > 0) {
          for (const orderAdminPaymentReceipt of orderAdminPaymentReceipts) {
            const receiptAmount = accountingDecimal(orderAdminPaymentReceipt.amount, "Order prepayment amount");
            if (!receiptAmount.greaterThan(0)) continue;
            await applyAdminOrderAdvanceToInvoice({
              client: tx,
              order,
              receipt: orderAdminPaymentReceipt,
              invoice: customerInvoice,
              customerParty,
              amount: receiptAmount,
            });
          }
        }
      }

      for (const costs of manufacturerCosts.values()) {
        if (!costs.party) continue;
        const amount = costs.productionCogs
          .plus(costs.productionInputVat)
          .plus(costs.legacyGrossCogs)
          .plus(costs.legacyDeliveryOverhead);
        if (!amount.greaterThan(0)) continue;
        const key = `MANUFACTURER_DELIVERY_COGS:${saleSourceId}:${costs.manufacturerId}`;
        const documentHash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 24).toUpperCase();
        await createAccountingDocument({
          documentType: "BILL",
          documentNumber: `MFG-DEL-${documentHash}`,
          partyId: costs.party.id,
          side: "PAYABLE",
          sourceType: "MANUFACTURER_DELIVERY_COGS",
          sourceId: saleSourceId,
          amount,
          issueDate: transactionDate,
          idempotencyKey: key,
          notes: `Manufacturer payable for delivered order ${order.id}.`,
        }, { client: tx });
      }

      const parseSnapshot = (value) => {
        if (!value) return {};
        if (typeof value !== "string") return value;
        return JSON.parse(value);
      };
      const paperBillAssignment = await tx.orderAssignment?.findUnique?.({
        where: { orderId: order.id },
        select: {
          distributorId: true,
          paperBillStatus: true,
          paperBillRequested: true,
          billMedium: true,
          paperBillDocumentType: true,
          paperBillNumber: true,
          paperBillIssuedAt: true,
          paperBillIssuedBy: true,
        },
      });
      if (
        paperBillAssignment?.distributorId &&
        paperBillAssignment.paperBillStatus === "NOT_SELECTED"
      ) {
        const error = new Error("The distributor's customer bill choice must be recorded before delivery accounting can post.");
        error.code = "PAPER_BILL_CHOICE_REQUIRED";
        error.statusCode = 409;
        throw error;
      }
      const paperBillIssued = !fulfillmentAttempt &&
        paperBillAssignment?.paperBillStatus === "ISSUED" &&
        Boolean(paperBillAssignment.paperBillNumber);
      const requestedBillMedium = String(paperBillAssignment?.billMedium || "").toUpperCase();
      const billMedium = ["PHYSICAL", "ELECTRONIC", "NONE", "LEGACY_NO_PHYSICAL"].includes(requestedBillMedium)
        ? requestedBillMedium
        : paperBillIssued
          ? "PHYSICAL"
          : paperBillAssignment?.paperBillStatus === "NO_PHYSICAL_COPY"
            ? "LEGACY_NO_PHYSICAL"
            : order.orderType === "DIRECT_DISTRIBUTOR" &&
                String(order.directOrderType || "").toUpperCase() === "HUB_VISIT"
              ? "NOT_SELECTED"
              : "ELECTRONIC";
      const registrationDocumentType = sellerTaxTreatment.taxStatus === "VAT_REGISTERED"
        ? "VAT_TAX_INVOICE"
        : sellerTaxTreatment.taxStatus === "PAN_ONLY"
          ? "PAN_BILL"
          : "INTERNAL_SALES_RECORD";
      const expectedDocumentType = paperBillIssued
        ? paperBillAssignment.paperBillDocumentType
        : registrationDocumentType;
      const paperBillTypeMismatch = paperBillIssued &&
        paperBillAssignment.paperBillDocumentType !== registrationDocumentType;
      const internalOnly = sellerTaxTreatment.taxStatus === "UNREGISTERED" && !paperBillIssued;
      const effectiveBillMedium = internalOnly ? "NONE" : billMedium;
      const invoiceIdempotencyKey = fulfillmentAttempt
        ? `SALES_INVOICE_ATTEMPT:${fulfillmentAttempt.id}`
        : `SALES_INVOICE_ORDER:${order.id}`;
      const attemptDocumentSuffix = fulfillmentAttempt
        ? `-A${fulfillmentAttempt.attemptNumber}`
        : "";
      const salesInvoiceCreate = {
        order: { connect: { id: order.id } },
        idempotencyKey: invoiceIdempotencyKey,
        ...(fulfillmentAttempt
          ? { fulfillmentAttempt: { connect: { id: fulfillmentAttempt.id } } }
          : {}),
        documentNumber: `SYS-${order.orderReference || order.id}${attemptDocumentSuffix}`,
        documentType: expectedDocumentType,
        issueChannel: internalOnly || effectiveBillMedium === "NONE"
          ? "INTERNAL"
          : effectiveBillMedium === "ELECTRONIC"
            ? "ONLINE"
            : "PAPER",
        status: internalOnly
          ? "INTERNAL_ONLY"
          : paperBillTypeMismatch
            ? "PAPER_BILL_TYPE_MISMATCH"
            : effectiveBillMedium === "PHYSICAL" && paperBillIssued
              ? "PAPER_ISSUED"
              : effectiveBillMedium === "ELECTRONIC"
                ? "ELECTRONIC_PENDING"
                : effectiveBillMedium === "NONE" || effectiveBillMedium === "LEGACY_NO_PHYSICAL"
                ? "NO_PHYSICAL_COPY"
                : "PENDING_PAPER_DETAILS",
        billMedium: effectiveBillMedium,
        invoiceNumber: paperBillIssued ? paperBillAssignment.paperBillNumber : null,
        issueDate: paperBillIssued ? paperBillAssignment.paperBillIssuedAt : null,
        taxStatus: sellerTaxTreatment.taxStatus,
        taxTreatment: sellerTaxTreatment.taxTreatment,
        vatRate,
        taxableAmount: productTaxable.plus(deliveryTaxable),
        vatAmount: totalVat,
        totalAmount: grossAmount,
        taxPoint,
        sellerSnapshot: {
          legalName: sellerTaxTreatment.legalName,
          panNumber: sellerTaxTreatment.panNumber,
          vatNumber: sellerTaxTreatment.vatNumber,
          address: sellerTaxTreatment.address,
        },
        buyerSnapshot: parseSnapshot(order.address),
        lineSnapshots: parseItemsForAccounting(resolveOrderLineFinancialValues(order)),
        issuedBy: paperBillIssued ? paperBillAssignment.paperBillIssuedBy : null,
        providerStatus: effectiveBillMedium === "PHYSICAL" || effectiveBillMedium === "ELECTRONIC"
          ? "NOT_CONFIGURED"
          : "NOT_SUBMITTED",
      };
      let salesInvoice;
      try {
        salesInvoice = await tx.salesInvoice.upsert({
          where: { idempotencyKey: invoiceIdempotencyKey },
          create: salesInvoiceCreate,
          update: {},
        });
      } catch (error) {
        if (error && typeof error === "object") {
          const generatedInvoiceFields = Prisma.dmmf?.datamodel?.models
            ?.find((model) => model.name === "SalesInvoice")
            ?.fields.map((field) => field.name) || [];
          error.accountingDiagnostic = {
            operation: "salesInvoice.upsert",
            model: "SalesInvoice",
            createFields: Object.keys(salesInvoiceCreate),
            unknownCreateFields: Object.keys(salesInvoiceCreate)
              .filter((field) => !generatedInvoiceFields.includes(field)),
            generatedModelFields: generatedInvoiceFields,
            relationConnects: {
              order: Boolean(salesInvoiceCreate.order?.connect?.id),
              fulfillmentAttempt: Boolean(salesInvoiceCreate.fulfillmentAttempt?.connect?.id),
            },
            idempotencyKeyKind: fulfillmentAttempt ? "FULFILLMENT_ATTEMPT" : "ORDER",
            documentType: expectedDocumentType,
            billMedium: effectiveBillMedium,
            clientVersion: Prisma.prismaVersion?.client || null,
          };
        }
        throw error;
      }
      if (
        ["VAT_TAX_INVOICE", "PAN_BILL"].includes(salesInvoice.documentType) &&
        ["PHYSICAL", "ELECTRONIC"].includes(salesInvoice.billMedium)
      ) {
        await ensureTaxDocumentOperation({
          client: tx,
          salesInvoiceId: salesInvoice.id,
          operationType: "ISSUE",
          billMedium: salesInvoice.billMedium,
          createdBy: order.createdBy || null,
        });
      }
    },
    client,
  });
};

/**
 * Confirmed Delivery Return Posting
 * Reverses revenue, VAT, and manufacturer AP after physical inspection.
 */
export const postConfirmedDeliveryReturnAccounting = async ({ returnRecord, deliveryOrder, client = prisma }) => {
  if (!returnRecord || !returnRecord.id) return null;

  const returnId = returnRecord.id;
  const orderId = returnRecord.orderId;
  const order = await client.order.findUnique({ where: { id: orderId } });
  if (!order) return null;

  const grossAmount = new Prisma.Decimal(String(order.amount || 0));
  const deliveryCharge = new Prisma.Decimal(String(order.deliveryCharge || 0));
  const productGross = grossAmount.minus(deliveryCharge);

  const taxPoint = await resolveOrderTaxPoint({
    ...order,
    deliveredAt: order.deliveredAt || deliveryOrder?.deliveredAt,
  }, { client });
  const vatRate = new Prisma.Decimal(
    await resolveCustomerReturnVatRatePercent(client, orderId),
  );
  const vatDivisor = new Prisma.Decimal(1).plus(vatRate.div(100));
  const productTaxable = productGross.div(vatDivisor).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const productVat = productGross.minus(productTaxable);
  const deliveryTaxable = deliveryCharge.greaterThan(0)
    ? deliveryCharge.div(vatDivisor).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    : new Prisma.Decimal(0);
  const deliveryVat = deliveryCharge.minus(deliveryTaxable);
  const totalVat = productVat.plus(deliveryVat);

  const items = parseAccountingItems(order.items, "Customer-return accounting");
  await hydrateProductionCostRecognitionMode(items, client);

  let totalAgreedCogs = new Prisma.Decimal(0);
  let directLegacyInventoryCogs = new Prisma.Decimal(0);
  let productionLayerCogs = new Prisma.Decimal(0);
  let productionLayerInputVat = new Prisma.Decimal(0);
  let productionInventoryRecognizedCogs = new Prisma.Decimal(0);
  let legacyManufacturerCogs = new Prisma.Decimal(0);
  const saleChannel = classifySaleChannel(order);
  const isDirectDistributorSale = saleChannel === "DISTRIBUTOR_DIRECT";
  const isDirectManufacturerSale = saleChannel === "MANUFACTURER_DIRECT";
  const isSelfFulfilledDirectSale = isDirectDistributorSale || isDirectManufacturerSale;
  for (const item of items) {
    const qty = new Prisma.Decimal(String(item.quantity || 1));
    if (Array.isArray(item.productionCostAllocations)) {
      for (const allocation of item.productionCostAllocations) {
        const allocatedQuantity = new Prisma.Decimal(String(allocation.quantity || 0));
        const allocationCogs = new Prisma.Decimal(String(allocation.unitCogs || 0)).mul(allocatedQuantity);
        if (allocation.manufacturerPayableRecognizedAtProduction === true) {
          productionInventoryRecognizedCogs = productionInventoryRecognizedCogs.plus(allocationCogs);
        } else {
          productionLayerCogs = productionLayerCogs.plus(allocationCogs);
        }
        if (allocation.manufacturerPayableRecognizedAtProduction !== true && allocation.vatInvoiceVerified === true) {
          const allocationVat = new Prisma.Decimal(String(allocation.unitVatAmount || 0)).mul(allocatedQuantity);
          if (allocation.inputVatRecoverable === true) {
            productionLayerInputVat = productionLayerInputVat.plus(allocationVat);
          } else {
            productionLayerCogs = productionLayerCogs.plus(allocationVat);
          }
        }
      }
      const legacyQuantity = new Prisma.Decimal(String(item.legacyCostQuantity ?? qty));
      const legacyUnitCost = new Prisma.Decimal(String(
        item.legacyUnitCogsVatInclusiveAtAcceptance ??
        item.agreedUnitCogsVatInclusiveAtAcceptance ??
        item.costPrice ??
        0
      ));
      if (isDirectDistributorSale && item.costPrice !== undefined && item.costPrice !== null) {
        directLegacyInventoryCogs = directLegacyInventoryCogs.plus(
          new Prisma.Decimal(String(item.costPrice)).mul(legacyQuantity)
        );
      } else {
        legacyManufacturerCogs = legacyManufacturerCogs.plus(legacyUnitCost.mul(legacyQuantity));
      }
    } else {
      const unitCost = item.agreedUnitCogsVatInclusiveAtAcceptance !== undefined && item.agreedUnitCogsVatInclusiveAtAcceptance !== null
        ? new Prisma.Decimal(String(item.agreedUnitCogsVatInclusiveAtAcceptance))
        : (item.costPrice ? new Prisma.Decimal(String(item.costPrice)) : new Prisma.Decimal(0));
      if (isDirectDistributorSale && item.costPrice !== undefined && item.costPrice !== null) {
        directLegacyInventoryCogs = directLegacyInventoryCogs.plus(
          new Prisma.Decimal(String(item.costPrice)).mul(qty)
        );
      } else {
        legacyManufacturerCogs = legacyManufacturerCogs.plus(unitCost.mul(qty));
      }
    }
  }
  directLegacyInventoryCogs = directLegacyInventoryCogs.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  productionLayerCogs = productionLayerCogs.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  productionLayerInputVat = productionLayerInputVat.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  productionInventoryRecognizedCogs = productionInventoryRecognizedCogs.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  legacyManufacturerCogs = legacyManufacturerCogs.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  totalAgreedCogs = productionLayerCogs
    .plus(productionInventoryRecognizedCogs)
    .plus(legacyManufacturerCogs)
    .plus(directLegacyInventoryCogs)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

  const isDirect = classifySaleChannel(order) === "MANUFACTURER_DIRECT";
  let commissionAmount = new Prisma.Decimal(0);
  if (isDirect && totalAgreedCogs.greaterThan(0)) {
    // Reverse commissions already posted for legacy direct orders when they are returned.
    const commissionRate = normalizeNonNegativeAccountingAmount(
      items[0]?.agreedCommissionRateAtAcceptance ?? 0,
      "Legacy manufacturer commission rate",
    );
    if (commissionRate.greaterThan(0)) {
      const comm = calculateLegacyManufacturerCommission({
        productRevenueExVat: productTaxable.toString(),
        agreedCogsVatInclusive: totalAgreedCogs.toString(),
        recoverableInputVat: "0",
        commissionRatePercent: commissionRate,
      });
      commissionAmount = new Prisma.Decimal(comm.commissionAmount);
    }
  }

  const paymentMethod = String(order.paymentMethod || "COD").toUpperCase();
  const isCod = paymentMethod === "COD";
  const codAdvanceApplications = isCod && !isSelfFulfilledDirectSale && client.orderAdminPaymentApplication?.findMany
    ? await client.orderAdminPaymentApplication.findMany({
        where: {
          orderId,
          OR: [
            { reversalReturnId: null },
            { reversalReturnId: returnId },
          ],
        },
        select: { id: true, amount: true, reversalReturnId: true },
      })
    : [];
  const codAdvanceAmount = codAdvanceApplications.reduce(
    (total, application) => total.plus(accountingDecimal(application.amount)),
    accountingDecimal("0"),
  );
  if (codAdvanceAmount.greaterThan(grossAmount)) {
    throw Object.assign(new Error("Applied COD advances exceed the returned sale amount."), {
      code: "ORDER_PREPAYMENT_AMOUNT_MISMATCH",
    });
  }
  const codReceivableToClear = grossAmount.minus(codAdvanceAmount);
  const customerAdvanceParty = codAdvanceAmount.greaterThan(0) && order.userId
    ? await ensureAccountingParty({
        partyType: "CUSTOMER",
        sourceEntityId: order.userId,
        displayName: order.customerName || `Customer (${order.userId.slice(-6)})`,
      }, { client })
    : null;
  const tenderMappingKey = isSelfFulfilledDirectSale
    ? order.payment !== true
      ? "CUSTOMER_RECEIVABLE_CONTROL"
      : ["CASH", "COD"].includes(paymentMethod)
        ? "CASH_ON_HAND"
        : "BANK"
    : saleChannel === "ADMIN_DIRECT" && !isCod && order.payment !== true
      ? "CUSTOMER_RECEIVABLE_CONTROL"
      : isCod ? "NCM_COD_RECEIVABLE" : "BANK";

  const manufacturerId = returnRecord.manufacturerId || order.manufacturerId ||
    items.find((item) => item?.manufacturerId)?.manufacturerId ||
    items.flatMap((item) => item?.productionCostAllocations || [])
      .find((allocation) => allocation?.manufacturerId)?.manufacturerId || null;
  let manufacturerParty = null;
  if (manufacturerId) {
    const mfg = await client.manufacturer.findUnique({ where: { id: manufacturerId } });
    manufacturerParty = await ensureAccountingParty({
      partyType: "MANUFACTURER",
      sourceEntityId: manufacturerId,
      displayName: mfg?.name || `Manufacturer (${manufacturerId.slice(-6)})`,
    }, { client });
  }

  const lines = [
    {
      mappingKey: "SALES_RETURNS",
      debit: productTaxable.plus(deliveryTaxable),
      credit: 0,
      description: `Sales Return ex-VAT reversal for Order #${order.id.slice(-6)}`,
    },
    {
      mappingKey: "OUTPUT_VAT_PAYABLE",
      debit: totalVat,
      credit: 0,
      description: `Output VAT adjustment for return of Order #${order.id.slice(-6)}`,
    },
    {
      mappingKey: tenderMappingKey,
      debit: 0,
      credit: isCod ? codReceivableToClear : grossAmount,
      description: `Clear COD/Payment receivable for returned Order #${order.id.slice(-6)}`,
    },
  ];

  if (codAdvanceAmount.greaterThan(0)) {
    lines.push({
      accountCode: "2140",
      debit: 0,
      credit: codAdvanceAmount,
      description: `Restore customer advance for returned COD order #${order.id.slice(-6)}`,
      accountingPartyId: customerAdvanceParty?.id,
    });
  }

  if (legacyManufacturerCogs.greaterThan(0)) {
    lines.push(
      {
        mappingKey: "MANUFACTURER_PAYABLE",
        debit: legacyManufacturerCogs,
        credit: 0,
        description: `Reverse Manufacturer AP for returned Order #${order.id.slice(-6)}`,
        accountingPartyId: manufacturerParty?.id,
      },
      {
        mappingKey: "COGS",
        debit: 0,
        credit: legacyManufacturerCogs,
        description: `Reverse COGS for returned Order #${order.id.slice(-6)}`,
        accountingPartyId: manufacturerParty?.id,
      }
    );
  }

  if (directLegacyInventoryCogs.greaterThan(0)) {
    lines.push(
      {
        mappingKey: "INVENTORY",
        debit: directLegacyInventoryCogs,
        credit: 0,
        description: `Restore legacy hub inventory for returned Order #${order.id.slice(-6)}`,
      },
      {
        mappingKey: "COGS",
        debit: 0,
        credit: directLegacyInventoryCogs,
        description: `Reverse legacy hub inventory COGS for returned Order #${order.id.slice(-6)}`,
      },
    );
  }

  if (productionLayerCogs.greaterThan(0)) {
    lines.push(
      {
        mappingKey: "MANUFACTURER_PAYABLE",
        debit: productionLayerCogs.plus(productionLayerInputVat),
        credit: 0,
        description: `Reverse manufacturer payable for returned production-batch goods on Order #${order.id.slice(-6)}`,
        supplierId: manufacturerId,
        accountingPartyId: manufacturerParty?.id,
      },
      {
        mappingKey: "COGS",
        debit: 0,
        credit: productionLayerCogs,
        description: `Reverse production-batch COGS for returned Order #${order.id.slice(-6)}`,
        accountingPartyId: manufacturerParty?.id,
      },
      ...(productionLayerInputVat.greaterThan(0) ? [{
        mappingKey: "INPUT_VAT_RECEIVABLE",
        debit: 0,
        credit: productionLayerInputVat,
        description: `Reverse recoverable manufacturer input VAT for returned Order #${order.id.slice(-6)}`,
        supplierId: manufacturerId,
        accountingPartyId: manufacturerParty?.id,
      }] : [])
    );
  }
  if (productionInventoryRecognizedCogs.greaterThan(0)) {
    lines.push(
      {
        mappingKey: "INVENTORY",
        debit: productionInventoryRecognizedCogs,
        credit: 0,
        description: `Restore previously recognized production-batch inventory for returned Order #${order.id.slice(-6)}`,
      },
      {
        mappingKey: "COGS",
        debit: 0,
        credit: productionInventoryRecognizedCogs,
        description: `Reverse COGS for returned production-batch inventory on Order #${order.id.slice(-6)}`,
        accountingPartyId: manufacturerParty?.id,
      },
    );
  }

  if (commissionAmount.greaterThan(0)) {
    lines.push(
      {
        mappingKey: "MANUFACTURER_PAYABLE",
        debit: commissionAmount,
        credit: 0,
        description: `Reverse Manufacturer Commission AP for returned Order #${order.id.slice(-6)}`,
        accountingPartyId: manufacturerParty?.id,
      },
      {
        mappingKey: "MANUFACTURER_COMMISSION_EXPENSE",
        debit: 0,
        credit: commissionAmount,
        description: `Reverse Manufacturer Commission Expense for returned Order #${order.id.slice(-6)}`,
        accountingPartyId: manufacturerParty?.id,
      }
    );
  }

  const supplierCreditAmount = legacyManufacturerCogs
    .plus(productionLayerCogs)
    .plus(productionLayerInputVat)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  return await postJournalEntry({
    transactionDate: null,
    sourceType: "DELIVERY_RETURN",
    sourceId: returnId,
    idempotencyKey: `DELIVERY_RETURN:${returnId}`,
    referenceNumber: `RET-${returnId.slice(-6)}`,
    description: `Confirmed delivery return and financial reversal for Order #${order.id.slice(-6)}`,
    lines,
    afterPost: async (tx, postedEntry) => {
      if (codAdvanceApplications.length > 0) {
        const updatedApplications = await tx.orderAdminPaymentApplication.updateMany({
          where: {
            id: { in: codAdvanceApplications.map((application) => application.id) },
            OR: [
              { reversalReturnId: null },
              { reversalReturnId: returnId },
            ],
          },
          data: {
            reversalJournalEntryId: postedEntry.id,
            reversalReturnId: returnId,
            reversedAt: new Date(),
          },
        });
        if (updatedApplications.count !== codAdvanceApplications.length) {
          throw Object.assign(new Error("COD advance applications changed during return posting."), {
            code: "ORDER_PREPAYMENT_REVERSAL_CONFLICT",
          });
        }
      }
      if (!manufacturerParty || !supplierCreditAmount.greaterThan(0)) return;
      const deliveryBill = await tx.accountingDocument.findFirst({
        where: {
          partyId: manufacturerParty.id,
          side: "PAYABLE",
          sourceType: "MANUFACTURER_DELIVERY_COGS",
          sourceId: order.id,
        },
        select: { id: true },
      });
      if (!deliveryBill) return;
      const key = `MANUFACTURER_DELIVERY_RETURN:${returnId}:${manufacturerId}`;
      const documentHash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 24).toUpperCase();
      await createAccountingDocument({
        documentType: "CREDIT_NOTE",
        documentNumber: `MFG-RET-${documentHash}`,
        partyId: manufacturerParty.id,
        side: "RECEIVABLE",
        sourceType: "MANUFACTURER_DELIVERY_RETURN",
        sourceId: returnId,
        amount: supplierCreditAmount,
        issueDate: new Date(),
        idempotencyKey: key,
        notes: `Supplier credit for manufacturer payable reversed on returned order ${order.id}.`,
      }, { client: tx });
    },
    client,
  });
};

/**
 * Marketing Partner CPA Redemption Posting
 * Accrues CPA expense and partner payable on verified benefit redemption.
 */
export const postMarketingCpaRedemptionAccounting = async ({ redemption, campaign, partner, client = prisma }) => {
  if (!redemption || !redemption.id) return null;
  const cpaRateSnapshot = redemption.cpaRateSnapshot;
  const sourceRate = cpaRateSnapshot !== undefined && cpaRateSnapshot !== null
    ? cpaRateSnapshot
    : campaign?.cpaRate || redemption.cpaRate || 0;
  const cpaRate = new Prisma.Decimal(String(sourceRate));
  if (cpaRate.lessThanOrEqualTo(0)) return null;

  const partnerId = partner?.id || campaign?.marketingPartnerId || redemption.partnerId;
  if (!partnerId) throw new Error("Marketing CPA posting requires a marketing partner.");
  const resolvedPartner = partner || await client.marketingPartner.findUnique({ where: { id: partnerId } });
  const partnerParty = await ensureAccountingParty({
    partyType: "MARKETING_PARTNER",
    sourceEntityId: partnerId,
    displayName: resolvedPartner?.name || `Marketing Partner (${partnerId.slice(-6)})`,
  }, { client });
  const redemptionDate = redemption.redeemedAt ? new Date(redemption.redeemedAt) : new Date();

  const lines = [
    {
      mappingKey: "MARKETING_PARTNER_CPA_EXPENSE",
      debit: cpaRate,
      credit: 0,
      description: `Marketing CPA expense for card benefit redemption #${redemption.id.slice(-6)}`,
      accountingPartyId: partnerParty?.id,
    },
    {
      mappingKey: "MARKETING_PARTNER_PAYABLE",
      debit: 0,
      credit: cpaRate,
      description: `Marketing CPA payable for partner ${partner?.name || partnerId}`,
      accountingPartyId: partnerParty?.id,
    },
  ];

  return await postJournalEntry({
    transactionDate: redemptionDate,
    sourceType: "MARKETING_CPA",
    sourceId: redemption.id,
    idempotencyKey: `MARKETING_CPA:${redemption.id}`,
    referenceNumber: `CPA-${redemption.id.slice(-6)}`,
    description: `Marketing CPA accrual for benefit redemption on card ${redemption.cardId || ""}`,
    lines,
    client,
    afterPost: async (tx) => createAccountingDocument({
      documentType: "BILL",
      documentNumber: `CPA-${redemption.id}`,
      partyId: partnerParty.id,
      side: "PAYABLE",
      sourceType: "MARKETING_CPA",
      sourceId: redemption.id,
      issueDate: redemptionDate,
      currency: "NPR",
      amount: cpaRate,
      notes: `Marketing CPA accrual for benefit redemption ${redemption.id}`,
      idempotencyKey: `MARKETING_CPA_DOCUMENT:${redemption.id}`,
    }, { client: tx }),
  });
};

export const postCollaborationFeeInvoiceAccounting = async ({ invoice, partner, client = prisma }) => {
  if (!invoice?.id || !partner?.id) return null;
  const totalAmount = new Prisma.Decimal(String(invoice.totalAmount || 0));
  if (totalAmount.isZero()) return null;

  const partnerParty = await ensureAccountingParty({
    partyType: "MARKETING_PARTNER",
    sourceEntityId: partner.id,
    displayName: partner.name || `Marketing Partner (${partner.id.slice(-6)})`,
  }, { client });
  const netAmount = new Prisma.Decimal(String(invoice.netAmount || 0));
  const vatAmount = new Prisma.Decimal(String(invoice.vatAmount || 0));
  const lines = [{
    mappingKey: "CUSTOMER_RECEIVABLE_CONTROL",
    debit: totalAmount.isPositive() ? totalAmount : 0,
    credit: totalAmount.isNegative() ? totalAmount.abs() : 0,
    description: `${totalAmount.isNegative() ? "Collaboration fee credit" : "Collaboration fee receivable"} for ${invoice.invoiceNumber}`,
    accountingPartyId: partnerParty.id,
  }];

  for (const [mappingKey, amount, description] of [
    ["COLLABORATION_FEE_REVENUE", netAmount, `Collaboration selling fee revenue for ${invoice.invoiceNumber}`],
    ["OUTPUT_VAT_PAYABLE", vatAmount, `Output VAT on collaboration fees for ${invoice.invoiceNumber}`],
  ]) {
    if (amount.isZero()) continue;
    lines.push({
      mappingKey,
      debit: amount.isNegative() ? amount.abs() : 0,
      credit: amount.isPositive() ? amount : 0,
      description,
      accountingPartyId: partnerParty.id,
    });
  }

  return postJournalEntry({
    transactionDate: invoice.issuedAt || new Date(),
    sourceType: "COLLABORATION_FEE_INVOICE",
    sourceId: invoice.id,
    idempotencyKey: `COLLABORATION_FEE_INVOICE:${invoice.id}`,
    referenceNumber: invoice.invoiceNumber,
    description: `${totalAmount.isNegative() ? "Monthly collaboration fee credit note" : "Monthly collaboration fee invoice"} for ${partner.name}`,
    lines,
    client,
  });
};

/**
 * NCM Carrier Settlement Posting
 * Bank remittance clears COD receivable and recognizes carrier fee expense.
 */
/**
 * @deprecated Legacy remittance poster. Production NCM settlement confirmation uses
 * postNcmRemittanceAccounting through ncmSettlementService. Retained only for
 * historical/test compatibility; do not mount or call for new settlement batches.
 */
export const postNcmSettlementAccounting = async ({ settlement, client = prisma }) => {
  if (!settlement || !settlement.id) return null;

  const codCollected = new Prisma.Decimal(String(settlement.codCollected || 0));
  const feeActual = new Prisma.Decimal(String(settlement.deliveryFeeActual || 0));
  const netRemitted = codCollected.minus(feeActual);

  if (codCollected.lessThanOrEqualTo(0) && feeActual.lessThanOrEqualTo(0)) return null;

  const lines = [];
  if (netRemitted.greaterThan(0)) {
    lines.push({
      mappingKey: "BANK",
      debit: netRemitted,
      credit: 0,
      description: `Bank deposit from NCM COD remittance for ticket #${settlement.ncmTicketId || settlement.id.slice(-6)}`,
    });
  }
  if (feeActual.greaterThan(0)) {
    lines.push({
      mappingKey: "DELIVERY_EXPENSE",
      debit: feeActual,
      credit: 0,
      description: `NCM carrier delivery fee expense for settlement #${settlement.id.slice(-6)}`,
    });
  }
  if (codCollected.greaterThan(0)) {
    lines.push({
      mappingKey: "NCM_COD_RECEIVABLE",
      debit: 0,
      credit: codCollected,
      description: `Clear NCM COD Receivable for ticket #${settlement.ncmTicketId || settlement.id.slice(-6)}`,
    });
  }

  return await postJournalEntry({
    transactionDate: settlement.settledAt ? new Date(settlement.settledAt) : new Date(),
    sourceType: "NCM_SETTLEMENT",
    sourceId: settlement.id,
    idempotencyKey: `NCM_SETTLEMENT:${settlement.id}`,
    referenceNumber: `NCM-${settlement.ncmTicketId || settlement.id.slice(-6)}`,
    description: `NCM COD bank remittance and carrier fee settlement`,
    lines,
    client,
  });
};

export const postNcmCarrierFeeAccrualAccounting = async ({
  settlementId,
  feeAmount,
  ncmPartyId,
  createdBy = "ADMIN",
  transactionDate = null,
}, { client = prisma } = {}) => {
  const fee = new Prisma.Decimal(String(feeAmount || 0));
  if (!fee.isFinite() || fee.isNegative()) {
    throw new Error("NCM carrier fee must be a non-negative amount.");
  }
  if (fee.isZero()) return null;
  if (!settlementId || !ncmPartyId) {
    throw new Error("NCM settlement and carrier party are required to accrue carrier fees.");
  }
  return postJournalEntry({
    transactionDate,
    sourceType: "NCM_CARRIER_FEE_ACCRUAL",
    sourceId: settlementId,
    idempotencyKey: `NCM_CARRIER_FEE_ACCRUAL:${settlementId}`,
    referenceNumber: `NCM-FEE-${String(settlementId).slice(-8)}`,
    description: "Accrue NCM carrier fee deducted from COD remittance.",
    createdBy,
    lines: [
      {
        mappingKey: "DELIVERY_EXPENSE",
        debit: fee,
        credit: 0,
        description: "NCM carrier fee expense accrued at remittance.",
        accountingPartyId: ncmPartyId,
      },
      {
        mappingKey: "NCM_CARRIER_PAYABLE",
        debit: 0,
        credit: fee,
        description: "NCM carrier fee payable accrued before net settlement.",
        accountingPartyId: ncmPartyId,
      },
    ],
    client,
  });
};

/**
 * 1. Sales Invoice & Order Accounting
 * DR Accounts Receivable / Cash: Total MRP Amount
 * CR Sales Revenue: Taxable Base Amount (Ex-13% VAT)
 * CR Output VAT: 13% Embedded VAT
 * DR Cost of Goods Sold (COGS): Direct Product Cost
 * CR Merchandise Inventory: Direct Product Cost
 */
export const postSalesOrderAccounting = async (order, opts = {}) => {
  try {
    if (!order || !order.id) return null;
    const grossAmount = quantizeNprAmount(String(order.amount ?? 0));
    if (!grossAmount.greaterThan(0)) return null;

    const client = opts.client || prisma;
    const dateVal = await resolveOrderTaxPoint(order, { client });
    const vatRate = await resolveOutputVatRatePercent(dateVal, { client });
    const vatDecimal = accountingDecimal(vatRate, "Output VAT rate");
    const vatDivisor = addDecimals("1", divideDecimals(vatDecimal, "100", {
      significantDigits: 40,
      roundingMode: Prisma.Decimal.ROUND_HALF_EVEN,
    }));
    const taxableRevenue = quantizeNprAmount(divideDecimals(grossAmount, vatDivisor, {
      significantDigits: 40,
      roundingMode: Prisma.Decimal.ROUND_HALF_EVEN,
    }));
    const outputVat = quantizeNprAmount(grossAmount.minus(taxableRevenue));

    // Calculate Direct Product COGS from order items
    const items = parseAccountingItems(order.items, "Sales-order accounting");

    let totalCOGS = accountingDecimal("0");
    for (const item of items) {
      const pId = item.productId || item._id || item.id;
      const qty = accountingDecimal(String(item.quantity ?? 1), "Order item quantity");
      if (!qty.greaterThan(0)) {
        throw Object.assign(new Error("Sales order contains a nonpositive item quantity."), {
          code: "SALES_ORDER_QUANTITY_INVALID",
        });
      }
      if (pId) {
        const product = await client.product.findUnique({ where: { id: pId }, select: { costPrice: true } });
        const unitCost = accountingDecimal(String(product?.costPrice ?? 0), "Product unit cost");
        if (unitCost.isNegative()) {
          throw Object.assign(new Error("Sales order contains a negative product unit cost."), {
            code: "SALES_ORDER_COST_INVALID",
          });
        }
        totalCOGS = totalCOGS.plus(multiplyDecimals(unitCost, qty));
      }
    }
    totalCOGS = quantizeNprAmount(totalCOGS);

    const isPrepaid = order.payment === true || order.paymentMethod !== "COD";
    const arOrCashAccount = isPrepaid ? "1120" : "1130"; // 1120 Bank if online, 1130 AR if COD

    const lines = [
      // Revenue Leg
      {
        accountCode: arOrCashAccount,
        debit: grossAmount,
        credit: accountingDecimal("0"),
        description: `Receivable/Payment for Order #${order.id.slice(-6)}`,
        customerId: order.userId,
      },
      {
        accountCode: "4100",
        debit: accountingDecimal("0"),
        credit: taxableRevenue,
        description: `Taxable Sales Revenue for Order #${order.id.slice(-6)}`,
        customerId: order.userId,
      },
      {
        accountCode: "2120",
        debit: accountingDecimal("0"),
        credit: outputVat,
        description: `${vatRate.toFixed(2)}% Output VAT Collected for Order #${order.id.slice(-6)}`,
      },
    ];

    // Inventory Perpetual Leg
    if (totalCOGS.greaterThan(0)) {
      lines.push(
        {
          accountCode: "5100",
          debit: totalCOGS,
          credit: accountingDecimal("0"),
          description: `COGS for Order #${order.id.slice(-6)}`,
        },
        {
          accountCode: "1140",
          debit: accountingDecimal("0"),
          credit: totalCOGS,
          description: `Inventory reduction for Order #${order.id.slice(-6)}`,
        }
      );
    }

    return await postJournalEntry({
      transactionDate: dateVal,
      sourceType: "SALES_INVOICE",
      sourceId: order.id,
      idempotencyKey: `SALES_INVOICE:${order.id}`,
      referenceNumber: `ORD-${order.id.slice(-6)}`,
      description: `Sales Revenue & COGS recognition for Order #${order.id.slice(-6)} (${order.paymentMethod})`,
      lines,
      client,
    });
  } catch (error) {
    console.error("Error in postSalesOrderAccounting:", error);
    throw error;
  }
};

/**
 * 2. Customer Payment Received (Clearing Accounts Receivable)
 * DR Cash/Bank (1110/1120)
 * CR Accounts Receivable (1130)
 */
export const postCustomerPaymentAccounting = async (paramsOrOrder) => {
  try {
    const orderId = paramsOrOrder.orderId || paramsOrOrder.id;
    const customerName = paramsOrOrder.customerName || (paramsOrOrder.userId ? `Customer (${paramsOrOrder.userId.slice(-6)})` : "Customer");
    const accountingPartyId = paramsOrOrder.accountingPartyId || null;
    const postingAmount = (value) => quantizeNprAmount(
      accountingDecimal(typeof value === "number" ? String(value) : value ?? "0"),
    );
    const amt = postingAmount(paramsOrOrder.amount);
    const settlementAmount = paramsOrOrder.settlementAmount === undefined || paramsOrOrder.settlementAmount === null
      ? amt
      : postingAmount(paramsOrOrder.settlementAmount);
    const discountAmount = postingAmount(paramsOrOrder.discountAmount);
    const fineAmount = postingAmount(paramsOrOrder.fineAmount);
    const depositAccountType = paramsOrOrder.depositAccountType || "BANK";
    const depositAccountCode = paramsOrOrder.depositAccountCode || (depositAccountType === "CASH" ? "1110" : "1120");
    const referenceNumber = paramsOrOrder.referenceNumber;
    const idempotencyKey = paramsOrOrder.idempotencyKey || `CUSTOMER_PAYMENT:${orderId}:${amt}`;
    const client = paramsOrOrder.client || prisma;

    if (compareDecimals(amt, "0") <= 0) return null;
    if (
      compareDecimals(settlementAmount, "0") <= 0 ||
      compareDecimals(discountAmount, "0") < 0 ||
      compareDecimals(fineAmount, "0") < 0 ||
      !addDecimals(amt, discountAmount).equals(addDecimals(settlementAmount, fineAmount))
    ) {
      throw new Error("Customer payment amounts must balance exactly at the NPR posting boundary.");
    }

    return await postJournalEntry({
      transactionDate: paramsOrOrder.transactionDate || null,
      sourceType: "CUSTOMER_PAYMENT",
      sourceId: orderId,
      idempotencyKey,
      referenceNumber: referenceNumber || `PAY-${orderId ? orderId.slice(-6) : Date.now()}`,
      description: `Customer payment received from ${customerName || "Customer"}`,
      lines: [
        {
          accountCode: depositAccountCode,
          debit: amt,
          credit: 0,
          description: `Cash/Bank receipt for Order #${orderId ? orderId.slice(-6) : ""}`,
        },
        ...(compareDecimals(discountAmount, "0") > 0 ? [{
          accountCode: "6700",
          debit: discountAmount,
          credit: 0,
          description: `Discount allowed on receivable from ${customerName}`,
        }] : []),
        {
          accountCode: "1130",
          debit: 0,
          credit: settlementAmount,
          description: `Clear Accounts Receivable for Order #${orderId ? orderId.slice(-6) : ""}`,
          customerName,
          ...(accountingPartyId ? { accountingPartyId } : {}),
        },
        ...(compareDecimals(fineAmount, "0") > 0 ? [{
          accountCode: "8100",
          debit: 0,
          credit: fineAmount,
          description: `Fine income on receivable from ${customerName}`,
        }] : []),
      ],
      client,
    });
  } catch (error) {
    console.error("Error in postCustomerPaymentAccounting:", error);
    throw error;
  }
};

/**
 * 3. Inbound Supplier Shipment / Inventory Purchase
 * DR Merchandise Inventory (1140): Ex-VAT Base Cost
 * DR Input VAT Receivable (1150): 13% Tax
 * CR Bank (1120) [paidAmount] and/or CR Accounts Payable (2110) [payableAmount]
 */
export const postInboundShipmentAccounting = async (shipmentOrParams, opts = {}) => {
  try {
    const shipmentId = shipmentOrParams.shipmentId || shipmentOrParams.id;
    const batchNumber = shipmentOrParams.batchNumber || `BATCH-${Date.now().toString().slice(-4)}`;
    const carrier = shipmentOrParams.carrier || "Freight Carrier";
    const supplierName = shipmentOrParams.supplierName || opts.supplierName || "Supplier";
    const freight = normalizeNonNegativeAccountingAmount(
      shipmentOrParams.totalFreightCost ?? 0,
      "Inbound freight cost",
    );
    const taxes = normalizeNonNegativeAccountingAmount(
      shipmentOrParams.customsOrTaxes ?? 0,
      "Inbound customs or taxes",
    );
    const itemsCost = normalizeAccountingAmountWithFallback(
      shipmentOrParams.totalItemsCost,
      shipmentOrParams.itemsTotalCost,
      "Inbound items cost",
    );
    const totalBatchCost = quantizeNprAmount(addDecimals(freight, taxes, itemsCost));

    if (totalBatchCost.isZero()) return null;

    let paidAmount = normalizeAccountingAmountWithFallback(
      shipmentOrParams.paidAmount,
      opts.paidAmount,
      "Inbound paid amount",
    );
    let payableAmount = normalizeAccountingAmountWithFallback(
      shipmentOrParams.payableAmount,
      opts.payableAmount,
      "Inbound payable amount",
    );

    // If neither explicitly provided, infer from paidFromAccountId or isCredit
    if (paidAmount.isZero() && payableAmount.isZero()) {
      if (shipmentOrParams.paidFromAccountId && (shipmentOrParams.isCredit === false || opts.recordAsPayable === false)) {
        paidAmount = totalBatchCost;
      } else {
        payableAmount = totalBatchCost;
      }
    }

    const lines = [
      {
        accountCode: "1140",
        debit: quantizeNprAmount(addDecimals(freight, itemsCost)),
        credit: 0,
        description: `Inventory & Freight landed cost for Batch ${batchNumber} (${supplierName})`,
        supplierName,
      },
    ];

    if (taxes.greaterThan(0)) {
      lines.push({
        accountCode: "1150",
        debit: taxes,
        credit: 0,
        description: `Input VAT / Customs Duty for Batch ${batchNumber}`,
      });
    }

    // Split credits between Bank (paidAmount) and Accounts Payable (payableAmount)
    if (paidAmount.greaterThan(0)) {
      lines.push({
        accountCode: "1120",
        debit: 0,
        credit: paidAmount,
        description: `Upfront payment to ${supplierName} / ${carrier} for Batch ${batchNumber}`,
        supplierName,
      });
    }

    if (payableAmount.greaterThan(0)) {
      lines.push({
        accountCode: "2110",
        debit: 0,
        credit: payableAmount,
        description: `Accounts Payable liability owed to ${supplierName} for Batch ${batchNumber}`,
        supplierName,
      });
    }

    return await postJournalEntry({
      transactionDate: shipmentOrParams.shipmentDate ? new Date(shipmentOrParams.shipmentDate) : new Date(),
      sourceType: "PURCHASE_BILL",
      sourceId: shipmentId || batchNumber,
      idempotencyKey: `PURCHASE_BILL:${shipmentId || batchNumber}`,
      referenceNumber: batchNumber,
      description: `Inbound inventory purchase & freight landed cost for ${batchNumber} (${supplierName})`,
      lines,
      client: opts.client || prisma,
    });
  } catch (error) {
    console.error("Error in postInboundShipmentAccounting:", error);
    throw error;
  }
};

/**
 * 4. Supplier Payable Settlement
 * DR Accounts Payable (2110)
 * CR Bank Accounts (1120) / Cash (1110)
 */
export const postSupplierPaymentAccounting = async ({
  payableId,
  payeeName,
  amount,
  settlementAmount,
  discountAmount = 0,
  fineAmount = 0,
  fromAccountType = "BANK",
  referenceNumber,
  payableAccountCode = "2110",
  cashAccountCode,
  cashAccountId = null,
  supplierId = null,
  accountingPartyId = null,
  idempotencyKey,
  transactionDate = null,
  client = prisma,
}) => {
  try {
    const amt = new Prisma.Decimal(String(amount ?? 0));
    const discount = new Prisma.Decimal(String(discountAmount ?? 0));
    const fine = new Prisma.Decimal(String(fineAmount ?? 0));
    const settled = settlementAmount === undefined || settlementAmount === null
      ? amt.plus(discount).minus(fine)
      : new Prisma.Decimal(String(settlementAmount));
    if (
      !amt.isFinite() || !amt.isPositive() ||
      !discount.isFinite() || discount.isNegative() ||
      !fine.isFinite() || fine.isNegative() ||
      !settled.isFinite() || !settled.isPositive()
    ) return null;

    const cashBankCode = cashAccountCode || (fromAccountType === "CASH" ? "1110" : "1120");

    return await postJournalEntry({
      transactionDate,
      sourceType: "SUPPLIER_PAYMENT",
      sourceId: payableId,
      idempotencyKey: idempotencyKey || `SUPPLIER_PAYMENT:${payableId}:${Date.now()}`,
      referenceNumber: referenceNumber || `SETTLE-${payableId ? payableId.slice(-6) : ""}`,
      description: `Payable settlement paid to ${payeeName}`,
      lines: [
        {
          accountCode: payableAccountCode,
          debit: settled,
          credit: 0,
          description: `Settle Accounts Payable for ${payeeName}`,
          ...(supplierId ? { supplierId } : {}),
          supplierName: payeeName,
          ...(accountingPartyId ? { accountingPartyId } : {}),
        },
        ...(fine.isPositive() ? [{
          accountCode: "6700",
          debit: fine,
          credit: 0,
          description: `Fine expense on payable to ${payeeName}`,
        }] : []),
        {
          ...(cashAccountId ? { accountId: cashAccountId } : { accountCode: cashBankCode }),
          debit: 0,
          credit: amt,
          description: `Disbursed from liquid account to ${payeeName}`,
        },
        ...(discount.isPositive() ? [{
          accountCode: "8100",
          debit: 0,
          credit: discount,
          description: `Discount received on payable to ${payeeName}`,
        }] : []),
      ],
      client,
    });
  } catch (error) {
    console.error("Error in postSupplierPaymentAccounting:", error);
    throw error;
  }
};

export const postMarketingCpaPayablePaymentAccounting = async ({
  payoutId,
  document,
  amount,
  cashAccountId,
  transactionDate = null,
  client = prisma,
}) => {
  const paymentAmount = new Prisma.Decimal(String(amount ?? 0));
  if (!payoutId || !document?.id || !document.partyId || !cashAccountId) {
    throw new Error("Marketing CPA payment requires a payout, payable document, partner, and mapped Treasury account.");
  }
  if (!paymentAmount.isFinite() || paymentAmount.lessThanOrEqualTo(0)) {
    throw new Error("Marketing CPA payment amount must be positive.");
  }

  return postJournalEntry({
    transactionDate,
    sourceType: "MARKETING_CPA_PAYMENT",
    sourceId: payoutId,
    idempotencyKey: `MARKETING_CPA_PAYMENT:${payoutId}`,
    referenceNumber: `CPA-PAY-${payoutId.slice(-8).toUpperCase()}`,
    description: `Cash payment against Marketing CPA payable ${document.documentNumber}`,
    lines: [
      {
        accountCode: "2170",
        debit: paymentAmount,
        credit: 0,
        description: `Reduce Marketing CPA payable ${document.documentNumber}`,
        accountingPartyId: document.partyId,
      },
      {
        accountId: cashAccountId,
        debit: 0,
        credit: paymentAmount,
        description: `Marketing CPA payment from Treasury`,
      },
    ],
    client,
  });
};

export const postDistributorSettlementRequestAccounting = async ({
  settlement,
  distributorName,
  client = prisma,
}) => {
  const amount = normalizeNonNegativeAccountingAmount(
    settlement?.amount ?? 0,
    "Distributor settlement amount",
  );
  if (!settlement?.id || !amount.isPositive()) {
    throw new Error("A valid distributor settlement request and positive amount are required for accounting.");
  }
  return postJournalEntry({
    transactionDate: settlement.requestedAt || new Date(),
    sourceType: "DISTRIBUTOR_SETTLEMENT_REQUEST",
    sourceId: settlement.id,
    idempotencyKey: `DISTRIBUTOR_SETTLEMENT_REQUEST:${settlement.id}`,
    referenceNumber: `DIST-SET-${settlement.id.slice(-8)}`,
    description: `Distributor delivery services payable to ${distributorName}`,
    lines: [
      {
        accountCode: "6430",
        debit: amount,
        credit: 0,
        description: `Distributor settlement service expense for ${distributorName}`,
        supplierName: distributorName,
      },
      {
        accountCode: "2110",
        debit: 0,
        credit: amount,
        description: `Distributor settlement payable to ${distributorName}`,
        supplierName: distributorName,
      },
    ],
    client,
  });
};

/**
 * 5. Customer Return (RMA) & Sales Reversal
 * DR Sales Returns (4500): Gross refund, or the ex-VAT base when VAT is reversed
 * DR Output VAT Adjustment (2120): Issued-invoice VAT only
 * CR Cash/Bank (1110/1120) or Customer Refund Payable (2140)
 * (If restocked): DR Merchandise Inventory (1140), CR COGS (5100)
 */
export const buildCustomerReturnAccountingLines = ({
  returnId,
  customerName,
  totalRefund,
  vat,
  isPayable,
  refundMethod,
  treasuryGlAccountId,
  restockedInventoryCost,
  damagedInventoryCost,
  customerRefundPayableAmount = totalRefund,
  ncmReturnPickupCodCharge = null,
  ncmPartyId = null,
  customerReceivableAmount = 0,
  distributorRefundPayableAmount = 0,
  distributorCollectionReceivableAmount = 0,
  customerId = null,
  distributorPartyId = null,
  distributorName = "",
}) => {
  const refundAmount = normalizeNonNegativeAccountingAmount(totalRefund, "Customer return refund");
  const vatAmount = normalizeNonNegativeAccountingAmount(vat, "Customer return VAT");
  if (vatAmount.isNegative() || vatAmount.greaterThan(refundAmount)) {
    throw new Error("Customer return VAT adjustment must be between zero and the refund amount.");
  }
  const netReturn = quantizeNprAmount(refundAmount.minus(vatAmount));
  const creditAccount = isPayable
    ? "2140"
    : refundMethod === "BANK_TRANSFER"
      ? "1120"
      : refundMethod === "CASH"
        ? "1110"
        : refundMethod === "NCM"
          ? "1170"
          : "2140";
  const isNcmRefund = refundMethod === "NCM";
  const refundAmountDecimal = refundAmount;
  const ncmExpectedRefund = isNcmRefund
    ? (ncmReturnPickupCodCharge === null || ncmReturnPickupCodCharge === undefined
      ? refundAmountDecimal
      : new Prisma.Decimal(String(ncmReturnPickupCodCharge)).abs()
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP))
    : new Prisma.Decimal(0);
  if (!ncmExpectedRefund.isFinite() || ncmExpectedRefund.isNegative()) {
    throw new Error("NCM pickup COD must be a valid amount for return accounting.");
  }
  const ncmRefundVariance = isNcmRefund
    ? refundAmountDecimal.minus(ncmExpectedRefund).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    : new Prisma.Decimal(0);
  const lines = [
    {
      accountCode: "4500",
      debit: netReturn,
      credit: 0,
      description: `Sales Return ex-VAT for RMA #${returnId ? returnId.slice(-6) : ""}`,
      customerName,
    },
    {
      accountCode: "2120",
      debit: vatAmount,
      credit: 0,
      description: `Output VAT adjustment for RMA #${returnId ? returnId.slice(-6) : ""}`,
    },
    ...(isNcmRefund && ncmExpectedRefund.greaterThan(0) ? [{
      mappingKey: "NCM_COD_RECEIVABLE",
      debit: 0,
      credit: ncmExpectedRefund,
      description: `NCM pickup-waybill refund amount for RMA #${returnId ? returnId.slice(-6) : ""}`,
      accountingPartyId: ncmPartyId,
    }] : []),
    ...(isNcmRefund && ncmRefundVariance.isNegative() ? [{
      mappingKey: "NCM_COD_RECEIVABLE",
      debit: ncmRefundVariance.abs(),
      credit: 0,
      description: `NCM refund shortfall pending reconciliation for RMA #${returnId ? returnId.slice(-6) : ""}`,
      accountingPartyId: ncmPartyId,
    }] : []),
    ...(isNcmRefund && ncmRefundVariance.isPositive() ? [{
      mappingKey: "NCM_REMITTANCE_VARIANCE_PAYABLE",
      debit: 0,
      credit: ncmRefundVariance,
      description: `NCM refund overpayment held in suspense for RMA #${returnId ? returnId.slice(-6) : ""}`,
      accountingPartyId: ncmPartyId,
    }] : []),
    ...(!isNcmRefund && normalizeNonNegativeAccountingAmount(
      customerRefundPayableAmount,
      "Customer refund payable",
    ).greaterThan(0) ? [{
      ...(treasuryGlAccountId ? { accountId: treasuryGlAccountId } : { accountCode: creditAccount }),
      debit: 0,
      credit: normalizeNonNegativeAccountingAmount(
        customerRefundPayableAmount,
        "Customer refund payable",
      ),
      description: `Refund payout/credit to ${customerName}`,
      customerId,
      customerName,
    }] : []),
    ...(normalizeNonNegativeAccountingAmount(
      customerReceivableAmount,
      "Customer receivable",
    ).greaterThan(0) ? [{
      accountCode: "1130",
      debit: normalizeNonNegativeAccountingAmount(
        customerReceivableAmount,
        "Customer receivable",
      ),
      credit: 0,
      description: `Exchange cancellation balance receivable from ${customerName}`,
      customerId,
      customerName,
    }] : []),
    ...(normalizeNonNegativeAccountingAmount(
      distributorRefundPayableAmount,
      "Distributor refund payable",
    ).greaterThan(0) ? [{
      accountCode: "2190",
      debit: 0,
      credit: normalizeNonNegativeAccountingAmount(
        distributorRefundPayableAmount,
        "Distributor refund payable",
      ),
      description: `Exchange cancellation refund reimbursement payable to ${distributorName}`,
      accountingPartyId: distributorPartyId,
    }] : []),
    ...(normalizeNonNegativeAccountingAmount(
      distributorCollectionReceivableAmount,
      "Distributor collection receivable",
    ).greaterThan(0) ? [{
      accountCode: "1190",
      debit: normalizeNonNegativeAccountingAmount(
        distributorCollectionReceivableAmount,
        "Distributor collection receivable",
      ),
      credit: 0,
      description: `Exchange cancellation collection receivable from ${distributorName}`,
      accountingPartyId: distributorPartyId,
    }] : []),
  ];

  const restockCost = normalizeNonNegativeAccountingAmount(
    restockedInventoryCost,
    "Restocked inventory cost",
  );
  if (restockCost.greaterThan(0)) {
    lines.push(
      {
        accountCode: "1140",
        debit: restockCost,
        credit: 0,
        description: `Restock inventory for RMA #${returnId ? returnId.slice(-6) : ""}`,
      },
      {
        accountCode: "5100",
        debit: 0,
        credit: restockCost,
        description: `Reverse COGS for restocked item in RMA #${returnId ? returnId.slice(-6) : ""}`,
      },
    );
  }
  const damagedCost = normalizeNonNegativeAccountingAmount(
    damagedInventoryCost,
    "Damaged inventory cost",
  );
  if (damagedCost.greaterThan(0)) {
    lines.push(
      {
        accountCode: "5500",
        debit: damagedCost,
        credit: 0,
        description: `Scrap loss for damaged return RMA #${returnId ? returnId.slice(-6) : ""}`,
      },
      {
        accountCode: "5100",
        debit: 0,
        credit: damagedCost,
        description: `Relieve sold COGS for damaged return RMA #${returnId ? returnId.slice(-6) : ""}`,
      },
    );
  }
  return lines;
};

export const resolveCustomerReturnTreasuryGlAccountId = async (client, financialAccountId) => {
  const selectedTreasuryAccount = await client.financialAccount.findUnique({
    where: { id: financialAccountId },
  });
  const treasuryGlAccountId = selectedTreasuryAccount?.accountId || null;
  if (!treasuryGlAccountId) {
    throw new Error("The selected refund treasury account is not linked to a General Ledger account.");
  }
  return treasuryGlAccountId;
};

export const buildDistributorReturnInventoryAccountingLines = ({ returnId, items = [] } = {}) => {
  if (!returnId) throw new Error("Distributor return inventory accounting requires a return ID.");
  let restockedCost = new Prisma.Decimal(0);
  let damagedCost = new Prisma.Decimal(0);

  for (const item of parseItemsForAccounting(items)) {
    const condition = String(item.condition || "").trim().toUpperCase();
    if (!["RESTOCKABLE", "DAMAGED"].includes(condition)) {
      throw new Error(`Unsupported distributor return condition: ${condition || "missing"}.`);
    }
    const quantity = new Prisma.Decimal(String(item.quantity ?? 0));
    if (item.unitCostPrice === undefined || item.unitCostPrice === null || String(item.unitCostPrice).trim() === "") {
      throw new Error("Distributor return accounting requires the original unit cost.");
    }
    const unitCost = new Prisma.Decimal(String(item.unitCostPrice));
    if (!quantity.isFinite() || quantity.lessThanOrEqualTo(0)) {
      throw new Error("Distributor return accounting requires a positive item quantity.");
    }
    if (!unitCost.isFinite() || unitCost.isNegative()) {
      throw new Error("Distributor return accounting requires a valid non-negative unit cost.");
    }
    const itemCost = unitCost.mul(quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (condition === "RESTOCKABLE") restockedCost = restockedCost.plus(itemCost);
    else damagedCost = damagedCost.plus(itemCost);
  }

  restockedCost = restockedCost.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  damagedCost = damagedCost.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const totalCost = restockedCost.plus(damagedCost);
  if (totalCost.isZero()) return [];

  const lines = [];
  if (restockedCost.greaterThan(0)) {
    lines.push({
      mappingKey: "INVENTORY",
      debit: restockedCost,
      credit: 0,
      description: `Restock returned inventory for RMA #${returnId.slice(-6)}`,
    });
  }
  if (damagedCost.greaterThan(0)) {
    lines.push({
      accountCode: "5500",
      debit: damagedCost,
      credit: 0,
      description: `Write off defective returned goods for RMA #${returnId.slice(-6)}`,
    });
  }
  lines.push({
    mappingKey: "COGS",
    debit: 0,
    credit: totalCost,
    description: `Reverse sold COGS for inspected return RMA #${returnId.slice(-6)}`,
  });
  return lines;
};

export const postDistributorReturnInventoryAccounting = async ({
  returnRecord,
  client = prisma,
} = {}) => {
  if (!returnRecord?.id) {
    throw new Error("Distributor return inventory accounting requires a persisted return.");
  }
  const lines = buildDistributorReturnInventoryAccountingLines({
    returnId: returnRecord.id,
    items: returnRecord.items,
  });
  if (!lines.length) return null;

  const transactionDate = returnRecord.inspectedAt;
  if (!transactionDate || Number.isNaN(new Date(transactionDate).getTime())) {
    throw new Error("Distributor return inventory accounting requires a valid inspection date.");
  }
  return postJournalEntry({
    transactionDate: new Date(transactionDate),
    sourceType: "DISTRIBUTOR_RETURN_INVENTORY",
    sourceId: returnRecord.id,
    idempotencyKey: `DISTRIBUTOR_RETURN_INVENTORY:${returnRecord.id}`,
    referenceNumber: `RMA-${returnRecord.id.slice(-6)}`,
    description: `Inventory and cost adjustment for inspected distributor return RMA #${returnRecord.id.slice(-6)}`,
    lines,
    client,
  });
};

export const postDistributorHubSaleReturnAccounting = async ({
  returnRecord,
  client = prisma,
} = {}) => {
  if (!returnRecord?.id || !returnRecord.orderId) {
    throw new Error("Hub-sale return accounting requires a persisted return and order.");
  }
  const order = await client.order.findUnique({
    where: { id: returnRecord.orderId },
    select: { id: true, orderType: true, directOrderType: true, distributorId: true },
  });
  if (
    order?.orderType !== "DIRECT_DISTRIBUTOR" ||
    String(order.directOrderType || "").toUpperCase() !== "HUB_VISIT"
  ) return null;
  if (!order.distributorId || order.distributorId !== returnRecord.distributorId) {
    throw new Error("Hub-sale return does not match the original distributor.");
  }

  const refundAmount = new Prisma.Decimal(String(
    returnRecord.approvedRefundAmount ?? returnRecord.totalRefundAmount ?? 0,
  )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!refundAmount.isFinite() || refundAmount.isNegative()) {
    throw new Error("Hub-sale return refund amount must be non-negative.");
  }
  if (refundAmount.isZero()) return null;

  const vatRate = new Prisma.Decimal(
    await resolveCustomerReturnVatRatePercent(client, returnRecord.orderId),
  );
  const refundDivisor = new Prisma.Decimal(1).plus(vatRate.div(100));
  const vat = refundAmount.minus(
    refundAmount.div(refundDivisor).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
  ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!vat.isFinite() || vat.isNegative() || vat.greaterThan(refundAmount)) {
    throw new Error("Hub-sale return VAT credit exceeds its approved refund amount.");
  }
  const salesReturn = refundAmount.minus(vat);
  const distributor = await client.distributor.findUnique({
    where: { id: order.distributorId },
    select: { id: true, name: true },
  });
  if (!distributor) throw new Error("Distributor for hub-sale return accounting was not found.");
  const party = await ensureAccountingParty({
    partyType: "DISTRIBUTOR",
    sourceEntityId: distributor.id,
    displayName: distributor.name || `Distributor (${distributor.id.slice(-6)})`,
  }, { client });
  const transactionDate = returnRecord.inspectedAt || new Date();
  const lines = [
    ...(salesReturn.greaterThan(0) ? [{
      mappingKey: "SALES_RETURNS",
      debit: salesReturn,
      credit: 0,
      description: `Reverse hub-sale revenue for return ${returnRecord.id}`,
    }] : []),
    ...(vat.greaterThan(0) ? [{
      mappingKey: "OUTPUT_VAT_PAYABLE",
      debit: vat,
      credit: 0,
      description: `Reverse output VAT for hub-sale return ${returnRecord.id}`,
    }] : []),
    {
      mappingKey: "DISTRIBUTOR_HUB_SALE_RECEIVABLE",
      debit: 0,
      credit: refundAmount,
      description: `Reduce distributor receivable for returned hub sale ${order.id}`,
      accountingPartyId: party.id,
    },
  ];
  const journal = await postJournalEntry({
    transactionDate,
    sourceType: "DISTRIBUTOR_HUB_SALE_RETURN",
    sourceId: returnRecord.id,
    idempotencyKey: `DISTRIBUTOR_HUB_SALE_RETURN:${returnRecord.id}`,
    referenceNumber: `DIST-HUB-RETURN-${String(returnRecord.id).slice(-8)}`,
    description: `Hub-sale return and distributor receivable credit for ${order.id}`,
    lines,
    client,
  });
  const creditNote = await createAccountingDocument({
    documentType: "CREDIT_NOTE",
    documentNumber: `DISTRIBUTOR-HUB-RETURN-${returnRecord.id}`,
    partyId: party.id,
    side: "RECEIVABLE",
    sourceType: "DISTRIBUTOR_HUB_SALE_RETURN",
    sourceId: returnRecord.id,
    issueDate: transactionDate,
    amount: refundAmount,
    idempotencyKey: `DISTRIBUTOR_HUB_SALE_RETURN:${returnRecord.id}:CREDIT_NOTE`,
    notes: `Credit distributor receivable for hub-sale return ${returnRecord.id}.`,
  }, { client });
  await recordSalesInvoiceReturnAdjustment({
    client,
    orderId: order.id,
    returnId: returnRecord.id,
    totalRefund: refundAmount,
    vat,
    journalNumber: journal.journalNumber || journal.id,
    occurredAt: transactionDate,
  });
  return { journalEntry: journal, creditNote };
};

const recordSalesInvoiceReturnAdjustment = async ({
  client,
  orderId,
  returnId,
  totalRefund,
  vat,
  journalNumber,
  occurredAt,
}) => {
  const findInvoice = client.salesInvoice?.findFirst || client.salesInvoice?.findUnique;
  if (!orderId || !findInvoice || !client.salesInvoiceAdjustment?.upsert) return;
  const issuedVatInvoice = vat > 0
    ? await findIssuedVatInvoiceForCustomerReturn(client, orderId)
    : null;
  const invoice = issuedVatInvoice || await findInvoice({
    where: { orderId },
    orderBy: [{ taxPoint: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      status: true,
      totalAmount: true,
      documentType: true,
      billMedium: true,
      invoiceNumber: true,
      issueDate: true,
      providerStatus: true,
    },
  });
  if (!invoice) return;
  const statutoryBillIssued = (
    invoice.billMedium === "PHYSICAL" &&
    ["PAPER_ISSUED", "PAPER_BILL_TYPE_MISMATCH"].includes(invoice.status) &&
    Boolean(invoice.invoiceNumber && invoice.issueDate)
  ) || (
    invoice.billMedium === "ELECTRONIC" &&
    invoice.status === "ELECTRONIC_ISSUED" &&
    invoice.providerStatus === "SUCCEEDED"
  );
  const adjustmentIdempotencyKey = `CUSTOMER_RETURN:${returnId}`;
  const creditNoteNumber = `CN-${journalNumber}`;
  const adjustment = await client.salesInvoiceAdjustment.upsert({
    where: { idempotencyKey: adjustmentIdempotencyKey },
    create: {
      salesInvoiceId: invoice.id,
      sourceType: "CUSTOMER_RETURN",
      sourceId: String(returnId),
      idempotencyKey: adjustmentIdempotencyKey,
      adjustmentType: "CREDIT_NOTE",
      status: statutoryBillIssued ? "CREDIT_NOTE_REQUIRED" : "REVERSED",
      amount: new Prisma.Decimal(String(totalRefund)),
      vatAmount: new Prisma.Decimal(String(vat)),
      internalReference: journalNumber,
      externalDocumentNumber: creditNoteNumber,
      occurredAt,
    },
    update: {},
  });
  if (
    statutoryBillIssued &&
    ["VAT_TAX_INVOICE", "PAN_BILL"].includes(invoice.documentType) &&
    ["PHYSICAL", "ELECTRONIC"].includes(invoice.billMedium)
  ) {
    await ensureTaxDocumentOperation({
      client,
      salesInvoiceId: invoice.id,
      salesInvoiceAdjustmentId: adjustment.id,
      operationType: "REVERSAL",
      billMedium: invoice.billMedium,
    });
  }
  const assignment = await client.orderAssignment?.findUnique?.({
    where: { orderId },
    select: { id: true, paperBillNumber: true, paperBillStatus: true },
  });
  if (!assignment?.paperBillNumber || assignment.paperBillStatus === "VOIDED") return;
  const prior = await client.salesInvoiceAdjustment.aggregate({
    where: {
      salesInvoiceId: invoice.id,
      sourceType: "CUSTOMER_RETURN",
      idempotencyKey: { not: adjustmentIdempotencyKey },
    },
    _sum: { amount: true },
  });
  const cumulativeRefund = new Prisma.Decimal(String(prior._sum.amount || 0))
    .plus(totalRefund);
  const fullyCredited = cumulativeRefund.greaterThanOrEqualTo(invoice.totalAmount);
  await client.orderAssignment.update({
    where: { id: assignment.id },
    data: {
      paperBillStatus: fullyCredited ? "CREDITED" : "PARTIALLY_CREDITED",
      paperBillAdjustedAt: occurredAt,
      paperBillAdjustmentReason: `Customer return adjustment ${creditNoteNumber}`.slice(0, 500),
    },
  });
  await client.salesInvoice.update({
    where: { id: invoice.id },
    data: { status: fullyCredited ? "CREDITED" : "PARTIALLY_CREDITED" },
  });
};

const recordSalesInvoiceExchangeDocuments = async ({
  client,
  order,
  exchangeRequest,
  originalGross,
  originalAmounts,
  replacementAmounts,
  exchangeChargeAmounts,
  accountingReplacementGross,
  accountingExchangeCharge,
  replacementVatRate,
  occurredAt,
}) => {
  if (!client.salesInvoice?.findFirst || !client.salesInvoiceAdjustment?.upsert) return;
  const originalInvoice = await client.salesInvoice.findFirst({
    where: { orderId: order.id },
    orderBy: [{ taxPoint: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      status: true,
      documentType: true,
      billMedium: true,
      buyerSnapshot: true,
      sellerSnapshot: true,
    },
  });
  if (!originalInvoice) {
    throw new Error(`Exchange ${exchangeRequest.id} has no source sales invoice to reverse.`);
  }
  const medium = ["PHYSICAL", "ELECTRONIC", "NONE", "LEGACY_NO_PHYSICAL"].includes(originalInvoice.billMedium)
    ? originalInvoice.billMedium
    : ["PAPER_ISSUED", "PAPER_BILL_TYPE_MISMATCH"].includes(originalInvoice.status)
      ? "PHYSICAL"
      : "LEGACY_NO_PHYSICAL";
  const adjustment = await client.salesInvoiceAdjustment.upsert({
    where: { idempotencyKey: `ORDER_EXCHANGE:${exchangeRequest.id}:REVERSAL` },
    create: {
      salesInvoiceId: originalInvoice.id,
      sourceType: "ORDER_EXCHANGE",
      sourceId: String(exchangeRequest.id),
      idempotencyKey: `ORDER_EXCHANGE:${exchangeRequest.id}:REVERSAL`,
      adjustmentType: "CREDIT_NOTE",
      status: ["PHYSICAL", "ELECTRONIC"].includes(medium)
        ? "CREDIT_NOTE_REQUIRED"
        : "REVERSED",
      amount: originalGross,
      vatAmount: originalAmounts.vat,
      internalReference: exchangeRequest.exchangeJournalEntryId || null,
      occurredAt,
    },
    update: {},
  });
  if (
    ["VAT_TAX_INVOICE", "PAN_BILL"].includes(originalInvoice.documentType) &&
    ["PHYSICAL", "ELECTRONIC"].includes(medium)
  ) {
    await ensureTaxDocumentOperation({
      client,
      salesInvoiceId: originalInvoice.id,
      salesInvoiceAdjustmentId: adjustment.id,
      operationType: "REVERSAL",
      billMedium: medium,
    });
  }

  const sellerTaxTreatment = await resolveSellerTaxTreatment(occurredAt, { client });
  const documentType = sellerTaxTreatment.taxStatus === "VAT_REGISTERED"
    ? "VAT_TAX_INVOICE"
    : sellerTaxTreatment.taxStatus === "PAN_ONLY"
      ? "PAN_BILL"
      : "INTERNAL_SALES_RECORD";
  const replacementMedium = sellerTaxTreatment.taxStatus === "UNREGISTERED" ? "NONE" : medium;
  const replacementNumber = replacementMedium === "PHYSICAL"
    ? String(exchangeRequest.replacementPaperBillNumber || "").trim() || null
    : null;
  const invoiceStatus = replacementMedium === "PHYSICAL"
    ? replacementNumber ? "PAPER_ISSUED" : "PENDING_PAPER_DETAILS"
    : replacementMedium === "ELECTRONIC"
      ? "ELECTRONIC_PENDING"
      : replacementMedium === "NONE"
        ? "NO_PHYSICAL_COPY"
        : "NO_PHYSICAL_COPY";
  const providerStatus = ["PHYSICAL", "ELECTRONIC"].includes(replacementMedium)
    ? "NOT_CONFIGURED"
    : "NOT_SUBMITTED";
  const documentHash = crypto.createHash("sha256")
    .update(`ORDER_EXCHANGE:${exchangeRequest.id}`)
    .digest("hex")
    .slice(0, 16)
    .toUpperCase();
  const replacementInvoice = await client.salesInvoice.upsert({
    where: { idempotencyKey: `SALES_INVOICE_EXCHANGE:${exchangeRequest.id}` },
    create: {
      order: { connect: { id: order.id } },
      idempotencyKey: `SALES_INVOICE_EXCHANGE:${exchangeRequest.id}`,
      documentNumber: `SYS-${String(order.orderReference || order.id).slice(0, 35)}-EX-${documentHash}`,
      invoiceNumber: replacementNumber,
      documentType,
      issueChannel: replacementMedium === "ELECTRONIC"
        ? "ONLINE"
        : replacementMedium === "NONE"
          ? "INTERNAL"
          : "PAPER",
      status: sellerTaxTreatment.taxStatus === "UNREGISTERED" ? "INTERNAL_ONLY" : invoiceStatus,
      billMedium: replacementMedium,
      taxStatus: sellerTaxTreatment.taxStatus,
      taxTreatment: sellerTaxTreatment.taxTreatment,
      vatRate: replacementVatRate,
      taxableAmount: replacementAmounts.net.plus(exchangeChargeAmounts.net),
      vatAmount: replacementAmounts.vat.plus(exchangeChargeAmounts.vat),
      totalAmount: accountingReplacementGross.plus(accountingExchangeCharge),
      taxPoint: occurredAt,
      issueDate: replacementNumber ? exchangeRequest.replacementPaperBillIssuedAt || occurredAt : null,
      sellerSnapshot: {
        legalName: sellerTaxTreatment.legalName,
        panNumber: sellerTaxTreatment.panNumber,
        vatNumber: sellerTaxTreatment.vatNumber,
        address: sellerTaxTreatment.address,
      },
      buyerSnapshot: originalInvoice.buyerSnapshot,
      lineSnapshots: [
        ...parseItemsForAccounting(exchangeRequest.replacementItems),
        ...(accountingExchangeCharge.greaterThan(0) ? [{
          lineType: "EXCHANGE_CHARGE",
          description: "Customer exchange charge",
          grossAmount: accountingExchangeCharge.toFixed(2),
          taxableAmount: exchangeChargeAmounts.net.toFixed(2),
          vatAmount: exchangeChargeAmounts.vat.toFixed(2),
        }] : []),
      ],
      issuedBy: replacementNumber ? exchangeRequest.replacementPaperBillIssuedBy || null : null,
      providerStatus,
    },
    update: {},
  });
  if (
    ["VAT_TAX_INVOICE", "PAN_BILL"].includes(replacementInvoice.documentType) &&
    ["PHYSICAL", "ELECTRONIC"].includes(replacementInvoice.billMedium)
  ) {
    await ensureTaxDocumentOperation({
      client,
      salesInvoiceId: replacementInvoice.id,
      operationType: "ISSUE",
      billMedium: replacementInvoice.billMedium,
    });
  }
};

export const postCustomerReturnAccounting = async (returnOrParams, opts = {}) => {
  try {
    const client = opts.client || prisma;
    const returnId = returnOrParams.returnId || returnOrParams.id;
    const customerName = returnOrParams.customerName || "Customer";
    const totalRefund = quantizeNprAmount(accountingDecimal(
      String(returnOrParams.totalRefundAmount ?? returnOrParams.refundAmount ?? 0),
      "Customer return refund",
    ));
    const exchangeSettlement = opts.exchangeSettlement || returnOrParams.exchangeSettlement || null;
    if (totalRefund.isNegative()) {
      throw new Error("Customer return refund amount must be a non-negative finite amount.");
    }

    const vatRatePercent = accountingDecimal(
      String(await resolveCustomerReturnVatRatePercent(client, returnOrParams.orderId)),
      "Customer return VAT rate",
    );
    const vatDivisor = addDecimals("1", divideDecimals(vatRatePercent, "100", {
      significantDigits: 80,
      roundingMode: Prisma.Decimal.ROUND_HALF_EVEN,
    }));
    const taxableRefund = quantizeNprAmount(divideDecimals(totalRefund, vatDivisor, {
      significantDigits: 80,
      roundingMode: Prisma.Decimal.ROUND_HALF_EVEN,
    }));
    const vat = quantizeNprAmount(totalRefund.minus(taxableRefund));
    if (vat.isNegative() || vat.greaterThan(totalRefund)) {
      throw new Error("Customer return VAT adjustment must be between zero and the refund amount.");
    }
    const isPayable = opts.recordAsPayable !== undefined ? opts.recordAsPayable : returnOrParams.refundMethod === "PAYABLE";
    const refundMethod = returnOrParams.refundMethod || (isPayable ? "PAYABLE" : "CASH");
    const selectedTreasuryAccountId = opts.refundFromAccountId || returnOrParams.refundFromAccountId;
    let treasuryGlAccountId = null;
    if (!isPayable && selectedTreasuryAccountId) {
      treasuryGlAccountId = await resolveCustomerReturnTreasuryGlAccountId(client, selectedTreasuryAccountId);
    }
    let ncmPartyId = null;
    if (refundMethod === "NCM") {
      const ncmParty = await ensureAccountingParty({
        partyType: "CARRIER",
        sourceEntityId: "NCM",
        displayName: "Nepal Can Move (NCM)",
      }, { client });
      ncmPartyId = ncmParty.id;
    }
    let settlementParties = { distributorPartyId: null, distributorName: "" };
    if (exchangeSettlement?.distributorId) {
      const distributor = await client.distributor.findUnique({
        where: { id: exchangeSettlement.distributorId },
        select: { id: true, name: true },
      });
      if (!distributor) throw new Error("The exchange settlement distributor could not be found.");
      const party = await ensureAccountingParty({
        partyType: "DISTRIBUTOR",
        sourceEntityId: distributor.id,
        displayName: distributor.name || `Distributor (${distributor.id.slice(-6)})`,
      }, { client });
      settlementParties = { distributorPartyId: party.id, distributorName: distributor.name || "Distributor" };
    }
    const settlementAmounts = exchangeSettlement
      ? {
          customerRefundPayableAmount: quantizeNprAmount(accountingDecimal(
            String(exchangeSettlement.customerPayableAmount ?? 0),
            "Customer refund payable",
          )),
          customerReceivableAmount: quantizeNprAmount(accountingDecimal(
            String(exchangeSettlement.customerReceivableAmount ?? 0),
            "Customer receivable",
          )),
          distributorRefundPayableAmount: quantizeNprAmount(accountingDecimal(
            String(exchangeSettlement.distributorPayableAmount ?? 0),
            "Distributor refund payable",
          )),
          distributorCollectionReceivableAmount: quantizeNprAmount(accountingDecimal(
            String(exchangeSettlement.distributorReceivableAmount ?? 0),
            "Distributor collection receivable",
          )),
        }
      : { customerRefundPayableAmount: totalRefund };
    if (exchangeSettlement && Object.values(settlementAmounts).some((amount) => amount.isNegative())) {
      throw new Error("Exchange cancellation settlement amounts must be finite and non-negative.");
    }
    if (
      exchangeSettlement &&
      (
        settlementAmounts.distributorRefundPayableAmount.greaterThan(0) ||
        settlementAmounts.distributorCollectionReceivableAmount.greaterThan(0)
      ) &&
      !exchangeSettlement.distributorId
    ) {
      throw new Error("A distributor is required to settle verified exchange cash.");
    }
    const settlementDebits = addDecimals(
      totalRefund,
      settlementAmounts.customerReceivableAmount || "0",
      settlementAmounts.distributorCollectionReceivableAmount || "0",
    );
    const settlementCredits = addDecimals(
      settlementAmounts.customerRefundPayableAmount || "0",
      settlementAmounts.distributorRefundPayableAmount || "0",
    );
    if (exchangeSettlement && !settlementDebits.equals(settlementCredits)) {
      throw new Error("Exchange cancellation refund and collection adjustments do not balance.");
    }
    const restockedInventoryCost = quantizeNprAmount(accountingDecimal(
      String(returnOrParams.restockedInventoryCost ?? 0),
      "Restocked inventory cost",
    ));
    const damagedInventoryCost = quantizeNprAmount(accountingDecimal(
      String(returnOrParams.damagedInventoryCost ?? 0),
      "Damaged inventory cost",
    ));
    const lines = buildCustomerReturnAccountingLines({
      returnId,
      customerName,
      totalRefund,
      vat,
      isPayable,
      refundMethod,
      treasuryGlAccountId,
      restockedInventoryCost,
      damagedInventoryCost,
      ncmReturnPickupCodCharge: returnOrParams.ncmReturnPickupCodCharge,
      ncmPartyId,
      ...settlementAmounts,
      ...settlementParties,
      customerId: returnOrParams.userId || null,
    });
    const hasInventoryAdjustment = restockedInventoryCost.greaterThan(0)
      || damagedInventoryCost.greaterThan(0);
    const hasExchangeSettlement = Boolean(exchangeSettlement?.exchangeRequestId);
    const hasNcmRefundVariance = refundMethod === "NCM"
      && returnOrParams.ncmReturnPickupCodCharge != null
      && !new Prisma.Decimal(String(totalRefund))
        .minus(new Prisma.Decimal(String(returnOrParams.ncmReturnPickupCodCharge)).abs())
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
        .isZero();
    if (totalRefund.isZero() && !hasInventoryAdjustment && !hasExchangeSettlement && !hasNcmRefundVariance) return null;

    return await postJournalEntry({
      transactionDate: new Date(returnOrParams.inspectedAt || returnOrParams.completedAt || new Date()),
      sourceType: "SALES_RETURN",
      sourceId: returnId,
      idempotencyKey: `SALES_RETURN:${returnId}`,
      referenceNumber: `RMA-${returnId ? returnId.slice(-6) : ""}`,
      description: `Customer Return RMA refund and revenue reversal for ${customerName}${hasNcmRefundVariance ? "; NCM COD variance posted for reconciliation" : ""}`,
      lines,
      client,
      afterPost: async (tx, postedEntry) => {
        if (totalRefund.greaterThan(0)) {
          await recordSalesInvoiceReturnAdjustment({
            client: tx,
            orderId: returnOrParams.orderId,
            returnId,
            totalRefund,
            vat,
            journalNumber: postedEntry.journalNumber,
            occurredAt: new Date(returnOrParams.inspectedAt || returnOrParams.completedAt || new Date()),
          });
        }
        if (!exchangeSettlement?.exchangeRequestId) return;
        const sourceId = `EXCHANGE-${exchangeSettlement.exchangeRequestId}`;
        if (settlementAmounts.distributorCollectionReceivableAmount > 0) {
          const document = await createAccountingDocument({
            documentType: "INVOICE",
            documentNumber: `DEX-CANCEL-${crypto.createHash("sha256").update(sourceId).digest("hex").slice(0, 20).toUpperCase()}`,
            partyId: settlementParties.distributorPartyId,
            side: "RECEIVABLE",
            sourceType: "DISTRIBUTOR_COD_SALE",
            sourceId,
            amount: settlementAmounts.distributorCollectionReceivableAmount,
            issueDate: new Date(returnOrParams.inspectedAt || new Date()),
            idempotencyKey: `DISTRIBUTOR_COD_SALE:${sourceId}`,
            notes: `Verified exchange collection retained by distributor after exchange ${exchangeSettlement.exchangeRequestId} was converted to a return.`,
          }, { client: tx });
          await tx.distributorCashEvent.updateMany({
            where: { id: exchangeSettlement.cashEventId, orderExchangeRequestId: exchangeSettlement.exchangeRequestId },
            data: { status: "POSTED", accountingDocumentId: document.id, journalEntryId: postedEntry.id },
          });
        }
        if (settlementAmounts.distributorRefundPayableAmount > 0) {
          const document = await createAccountingDocument({
            documentType: "BILL",
            documentNumber: `DREF-CANCEL-${crypto.createHash("sha256").update(sourceId).digest("hex").slice(0, 20).toUpperCase()}`,
            partyId: settlementParties.distributorPartyId,
            side: "PAYABLE",
            sourceType: "DISTRIBUTOR_CUSTOMER_REFUND",
            sourceId,
            amount: settlementAmounts.distributorRefundPayableAmount,
            issueDate: new Date(returnOrParams.inspectedAt || new Date()),
            idempotencyKey: `DISTRIBUTOR_CUSTOMER_REFUND:${sourceId}`,
            notes: `Verified distributor-paid exchange refund retained after exchange ${exchangeSettlement.exchangeRequestId} was converted to a return.`,
          }, { client: tx });
          await tx.distributorCashEvent.updateMany({
            where: { id: exchangeSettlement.cashEventId, orderExchangeRequestId: exchangeSettlement.exchangeRequestId },
            data: { status: "POSTED", accountingDocumentId: document.id, journalEntryId: postedEntry.id },
          });
        }
        if (settlementAmounts.customerReceivableAmount > 0) {
          const customer = await tx.user.findUnique({
            where: { id: returnOrParams.userId },
            select: { id: true, name: true },
          });
          if (!customer) throw new Error("The customer for the exchange cancellation receivable could not be found.");
          const party = await ensureAccountingParty({
            partyType: "CUSTOMER",
            sourceEntityId: customer.id,
            displayName: customer.name || "Customer",
          }, { client: tx });
          await createAccountingDocument({
            documentType: "INVOICE",
            documentNumber: `CEX-AR-${crypto.createHash("sha256").update(sourceId).digest("hex").slice(0, 20).toUpperCase()}`,
            partyId: party.id,
            side: "RECEIVABLE",
            sourceType: "CUSTOMER_EXCHANGE_EXCEPTION_RECEIVABLE",
            sourceId,
            amount: settlementAmounts.customerReceivableAmount,
            issueDate: new Date(returnOrParams.inspectedAt || new Date()),
            idempotencyKey: `CUSTOMER_EXCHANGE_EXCEPTION_RECEIVABLE:${sourceId}`,
            notes: `Admin-reviewed excess exchange refund over the approved return amount for exchange ${exchangeSettlement.exchangeRequestId}.`,
          }, { client: tx });
        }
      },
    });
  } catch (error) {
    console.error("Error in postCustomerReturnAccounting:", error);
    throw error;
  }
};

export const postDistributorCustomerRefundAccounting = async ({
  returnRecord,
  client = prisma,
} = {}) => {
  if (!returnRecord?.id || !returnRecord.distributorId) {
    throw new Error("Distributor refund accounting requires a return and distributor.");
  }
  if (returnRecord.refundPayer !== "DISTRIBUTOR") {
    throw new Error("Only a distributor-funded return can create a distributor refund payable.");
  }
  const totalRefund = new Prisma.Decimal(String(
    returnRecord.approvedRefundAmount ?? returnRecord.totalRefundAmount ?? 0,
  )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (totalRefund.lessThanOrEqualTo(0)) throw new Error("Approved distributor refund must be greater than zero.");
  const vat = new Prisma.Decimal(String(returnRecord.vatRefunded || 0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (vat.isNegative() || vat.greaterThan(totalRefund)) {
    throw new Error("Approved distributor refund VAT is invalid.");
  }
  const netReturn = totalRefund.minus(vat);
  const distributor = await client.distributor.findUnique({
    where: { id: returnRecord.distributorId },
    select: { id: true, name: true },
  });
  if (!distributor) throw new Error("Distributor for return refund payable was not found.");
  const distributorParty = await ensureAccountingParty({
    partyType: "DISTRIBUTOR",
    sourceEntityId: distributor.id,
    displayName: distributor.name || `Distributor (${distributor.id.slice(-6)})`,
  }, { client });

  const lines = [
    {
      mappingKey: "SALES_RETURNS",
      debit: netReturn,
      credit: 0,
      description: `Sales return for distributor-refunded RMA #${returnRecord.id.slice(-6)}`,
      accountingPartyId: distributorParty.id,
    },
    {
      mappingKey: "OUTPUT_VAT_PAYABLE",
      debit: vat,
      credit: 0,
      description: `Output VAT reversal for distributor-refunded RMA #${returnRecord.id.slice(-6)}`,
    },
    {
      mappingKey: "DISTRIBUTOR_PAYABLE",
      debit: 0,
      credit: totalRefund,
      description: `Customer refund reimbursement payable to ${distributor.name}`,
      accountingPartyId: distributorParty.id,
    },
  ];
  const transactionDate = returnRecord.completedAt || returnRecord.inspectedAt || new Date();
  return postJournalEntry({
    transactionDate: new Date(transactionDate),
    sourceType: "DISTRIBUTOR_CUSTOMER_REFUND",
    sourceId: returnRecord.id,
    idempotencyKey: `DISTRIBUTOR_CUSTOMER_REFUND:${returnRecord.id}`,
    referenceNumber: `RMA-${returnRecord.id.slice(-6)}`,
    description: `Verified customer refund paid by distributor for RMA #${returnRecord.id.slice(-6)}`,
    lines,
    client,
    afterPost: async (tx, postedEntry) => {
      await createAccountingDocument({
        documentType: "BILL",
        documentNumber: `DREF-${returnRecord.id}`,
        partyId: distributorParty.id,
        side: "PAYABLE",
        sourceType: "DISTRIBUTOR_CUSTOMER_REFUND",
        sourceId: returnRecord.id,
        amount: totalRefund,
        issueDate: transactionDate,
        idempotencyKey: `DISTRIBUTOR_CUSTOMER_REFUND:${returnRecord.id}`,
        notes: `Admin-verified customer refund paid by distributor for RMA ${returnRecord.id}.`,
      }, { client: tx });
      await recordSalesInvoiceReturnAdjustment({
        client: tx,
        orderId: returnRecord.orderId,
        returnId: returnRecord.id,
        totalRefund,
        vat,
        journalNumber: postedEntry.journalNumber,
        occurredAt: new Date(transactionDate),
      });
    },
  });
};

export const postNcmExchangeCodReceivable = async ({
  exchangeRequest,
  transactionDate = null,
  client = prisma,
} = {}) => {
  if (!exchangeRequest?.id) {
    throw new Error("NCM exchange COD accounting requires a persisted exchange request.");
  }
  if (
    exchangeRequest.deliveryRoute !== "NCM" ||
    exchangeRequest.priceDifferenceSettlement !== "NCM_COD_COLLECTION" ||
    !exchangeRequest.replacementDeliveredAt ||
    !exchangeRequest.ncmReplacementOrderId
  ) {
    return null;
  }
  if (!exchangeRequest.orderId) {
    throw new Error("NCM exchange COD accounting requires a linked customer order.");
  }
  const codAmount = new Prisma.Decimal(String(
    exchangeRequest.priceDifferenceCodAmount ?? exchangeRequest.priceDifference ?? 0,
  )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!codAmount.isFinite() || codAmount.isNegative()) {
    throw new Error("NCM exchange COD must be a valid non-negative amount.");
  }
  if (codAmount.isZero()) return null;
  const approvedSettlementAmount = getExchangeCustomerSettlementAmount(exchangeRequest);
  if (!approvedSettlementAmount.isPositive() || codAmount.greaterThan(approvedSettlementAmount)) {
    throw new Error("NCM exchange COD cannot exceed the approved net customer exchange amount.");
  }

  const ncmParty = await ensureAccountingParty({
    partyType: "CARRIER",
    sourceEntityId: "NCM",
    displayName: "Nepal Can Move (NCM)",
  }, { client });
  const sourceId = `EXCHANGE-${exchangeRequest.id}`;
  const documentNumber = `NCM-EXC-${crypto.createHash("sha256").update(exchangeRequest.id).digest("hex").slice(0, 24).toUpperCase()}`;
  return postJournalEntry({
    transactionDate,
    sourceType: "NCM_EXCHANGE_COD_RECEIVABLE",
    sourceId,
    idempotencyKey: `NCM_EXCHANGE_COD_RECEIVABLE:${exchangeRequest.id}`,
    referenceNumber: `NCM-${exchangeRequest.ncmReplacementOrderId}`,
    description: `NCM exchange COD receivable for replacement waybill ${exchangeRequest.ncmReplacementOrderId}.`,
    createdBy: "SYSTEM",
    lines: [
      {
        mappingKey: "NCM_COD_RECEIVABLE",
        debit: codAmount,
        credit: 0,
        description: `NCM exchange collection for Order #${exchangeRequest.orderId.slice(-6)}`,
        accountingPartyId: ncmParty.id,
      },
      {
        accountCode: "2186",
        debit: 0,
        credit: codAmount,
        description: `NCM exchange COD pending exchange accounting for ${exchangeRequest.id}`,
        accountingPartyId: ncmParty.id,
      },
    ],
    client,
    afterPost: async (tx) => {
      await createAccountingDocument({
        documentType: "INVOICE",
        documentNumber,
        partyId: ncmParty.id,
        side: "RECEIVABLE",
        sourceType: "NCM_COD_SALE",
        sourceId,
        amount: codAmount,
        issueDate: transactionDate,
        idempotencyKey: `NCM_COD_SALE:${sourceId}`,
        notes: `NCM exchange collection for delivered replacement waybill ${exchangeRequest.ncmReplacementOrderId}.`,
      }, { client: tx });
    },
  });
};

export const postOrderExchangeAccounting = async ({ exchangeRequest, client = prisma } = {}) => {
  if (!exchangeRequest?.id || !exchangeRequest.orderId) {
    throw new Error("Order exchange accounting requires a persisted exchange request.");
  }
  const order = await client.order.findUnique({
    where: { id: exchangeRequest.orderId },
    select: { id: true, userId: true, date: true },
  });
  if (!order) throw new Error("The original order for this exchange could not be found.");

  const returnedItems = parseItemsForAccounting(exchangeRequest.items);
  const replacementItems = parseItemsForAccounting(exchangeRequest.replacementItems);
  if (!returnedItems.length || !replacementItems.length) {
    throw new Error("Exchange accounting requires returned and replacement item snapshots.");
  }
  const totalOf = (items) => items.reduce(
    (total, item) => total.plus(
      new Prisma.Decimal(String(item.unitPrice ?? 0)).mul(
        accountingDecimal(String(item.quantity ?? 0), "Exchange item quantity"),
      ),
    ),
    new Prisma.Decimal(0),
  ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const originalGross = totalOf(returnedItems);
  const replacementGross = totalOf(replacementItems);
  const itemPriceDifference = replacementGross.minus(originalGross)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const customerExchangeCharge = new Prisma.Decimal(String(exchangeRequest.customerExchangeCharge || 0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!customerExchangeCharge.isFinite() || customerExchangeCharge.isNegative()) {
    throw new Error("Customer exchange charge must be a non-negative amount.");
  }
  const hasSettlementOverride = exchangeRequest.customerSettlementAmountOverride !== null &&
    exchangeRequest.customerSettlementAmountOverride !== undefined;
  const expectedSettlementAmount = hasSettlementOverride
    ? getExchangeCustomerSettlementAmount(exchangeRequest)
    : itemPriceDifference.plus(customerExchangeCharge).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const recordedOriginal = new Prisma.Decimal(String(exchangeRequest.originalTotalValue || 0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const recordedReplacement = new Prisma.Decimal(String(exchangeRequest.replacementTotalValue || 0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (
    (!recordedOriginal.isZero() && !recordedOriginal.equals(originalGross)) ||
    (!recordedReplacement.isZero() && !recordedReplacement.equals(replacementGross))
  ) {
    throw new Error("Exchange value snapshots do not match the recorded item prices.");
  }

  const transactionDate = new Date();
  const originalDate = await resolveOrderTaxPoint(order, { client });
  if (Number.isNaN(originalDate.getTime())) throw new Error("The original order date is invalid for VAT reversal.");
  const [originalVatRate, replacementVatRate] = await Promise.all([
    resolveOutputVatRatePercent(originalDate, { client }),
    resolveOutputVatRatePercent(transactionDate, { client }),
  ]);
  const vatForGross = (gross, rate) => {
    const net = gross.div(new Prisma.Decimal(1).plus(rate.div(100)))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    return { net, vat: gross.minus(net) };
  };
  const originalAmounts = vatForGross(originalGross, originalVatRate);
  const legacyNcmUpgradeCollection = exchangeRequest.deliveryRoute === "NCM" &&
    itemPriceDifference.isPositive() &&
    await client.distributorCashEvent?.findFirst?.({
      where: {
        orderExchangeRequestId: exchangeRequest.id,
        eventType: "EXCHANGE_UPGRADE_COLLECTION",
        status: { in: ["VERIFIED", "POSTED"] },
      },
      select: { id: true },
    });
  const recordedCodAmount = new Prisma.Decimal(String(
    exchangeRequest.priceDifferenceCodAmount ?? expectedSettlementAmount,
  )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const ncmSettlementWaived = exchangeRequest.deliveryRoute === "NCM" &&
    expectedSettlementAmount.isPositive() &&
    !legacyNcmUpgradeCollection;
  if (
    ncmSettlementWaived &&
    (recordedCodAmount.isNegative() || recordedCodAmount.greaterThan(expectedSettlementAmount))
  ) {
    throw new Error("Recorded NCM exchange COD must be between zero and the approved net customer exchange amount.");
  }
  let accountingProductDifference = itemPriceDifference;
  let accountingExchangeCharge = customerExchangeCharge;
  if (ncmSettlementWaived) {
    ({
      accountingProductDifference,
      accountingExchangeCharge,
    } = allocateExchangeSettlementOverride({
      itemPriceDifference,
      customerExchangeCharge,
      settlementAmount: recordedCodAmount,
    }));
  } else if (hasSettlementOverride) {
    ({
      accountingProductDifference,
      accountingExchangeCharge,
    } = allocateExchangeSettlementOverride({
      itemPriceDifference,
      customerExchangeCharge,
      settlementAmount: expectedSettlementAmount,
    }));
  }
  if (
    accountingExchangeCharge.isNegative() ||
    accountingExchangeCharge.greaterThan(customerExchangeCharge)
  ) {
    throw new Error("Recorded NCM exchange COD produces an invalid exchange charge allocation.");
  }
  const accountingReplacementGross = originalGross.plus(accountingProductDifference);
  const replacementAmounts = vatForGross(accountingReplacementGross, replacementVatRate);
  const exchangeChargeAmounts = vatForGross(accountingExchangeCharge, replacementVatRate);
  const revenueChange = replacementAmounts.net.minus(originalAmounts.net)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const exchangeChargeRevenue = exchangeChargeAmounts.net;
  const vatChange = replacementAmounts.vat.minus(originalAmounts.vat).plus(exchangeChargeAmounts.vat)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const grossChange = accountingProductDifference.plus(accountingExchangeCharge)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const hasGrossIncrease = grossChange.greaterThan(0);
  const hasGrossDecrease = grossChange.lessThan(0);

  const lines = [];
  const exchangeItemKey = (item) => JSON.stringify([
    String(item.productId || ""),
    String(item.size || "Standard").trim().replace(/\s+/g, " ").toLowerCase(),
    String(item.color || "Standard").trim().replace(/\s+/g, " ").toLowerCase(),
  ]);
  const addSignedLine = (mappingKey, amount, description, productId = null, customerId = null, customerName = "") => {
    const value = new Prisma.Decimal(String(amount)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (value.isZero()) return;
    lines.push({
      mappingKey,
      debit: value.isNegative() ? value.abs() : new Prisma.Decimal(0),
      credit: value.isPositive() ? value : new Prisma.Decimal(0),
      description,
      productId,
      customerId,
      customerName,
    });
  };
  const customer = await client.user.findUnique({
    where: { id: order.userId },
    select: { name: true },
  });
  const customerName = customer?.name || "Customer";
  if (revenueChange.greaterThan(0)) {
    lines.push({
      mappingKey: "PRODUCT_SALES_REVENUE",
      debit: 0,
      credit: revenueChange,
      description: `Exchange product revenue increase for Order #${order.id.slice(-6)}`,
      customerId: order.userId,
      customerName,
    });
  } else if (revenueChange.lessThan(0)) {
    lines.push({
      mappingKey: "SALES_RETURNS",
      debit: revenueChange.abs(),
      credit: 0,
      description: `Exchange price reduction for Order #${order.id.slice(-6)}`,
      customerId: order.userId,
      customerName,
    });
  }
  if (exchangeChargeRevenue.isPositive()) {
    lines.push({
      mappingKey: "DELIVERY_REVENUE",
      debit: 0,
      credit: exchangeChargeRevenue,
      description: `Customer exchange charge revenue for Order #${order.id.slice(-6)}`,
      customerId: order.userId,
      customerName,
    });
  }
  addSignedLine(
    "OUTPUT_VAT_PAYABLE",
    vatChange,
    `Exchange VAT change for Order #${order.id.slice(-6)}`,
    null,
    order.userId,
    customerName,
  );

  let distributorParty = null;
  const isDistributorRoute = exchangeRequest.deliveryRoute === "DISTRIBUTOR";
  const settlementDistributorId = isDistributorRoute
    ? exchangeRequest.distributorId
    : exchangeRequest.settlementDistributorId;
  const distributorCollectsDifference = isDistributorRoute || hasGrossDecrease || Boolean(legacyNcmUpgradeCollection);
  if ((hasGrossIncrease || hasGrossDecrease) && distributorCollectsDifference) {
    if (!settlementDistributorId) {
      throw new Error("A distributor must be assigned to settle an exchange price difference.");
    }
    const distributor = await client.distributor.findUnique({
      where: { id: settlementDistributorId },
      select: { id: true, name: true },
    });
    if (!distributor) throw new Error("The distributor for this exchange accounting entry could not be found.");
    distributorParty = await ensureAccountingParty({
      partyType: "DISTRIBUTOR",
      sourceEntityId: distributor.id,
      displayName: distributor.name || `Distributor (${distributor.id.slice(-6)})`,
    }, { client });
  }
  const ncmCodReceivableWasPosted = exchangeRequest.deliveryRoute === "NCM" &&
    hasGrossIncrease &&
    !distributorParty &&
    Boolean(await client.journalEntry?.findUnique?.({
      where: { idempotencyKey: `NCM_EXCHANGE_COD_RECEIVABLE:${exchangeRequest.id}` },
      select: { id: true },
    }));
  if (
    ncmCodReceivableWasPosted &&
    !new Prisma.Decimal(String(exchangeRequest.priceDifferenceCodAmount || 0))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
      .equals(grossChange)
  ) {
    throw new Error("Posted NCM exchange COD does not match the final exchange accounting value.");
  }
  const ncmPartyForClearing = ncmCodReceivableWasPosted
    ? await ensureAccountingParty({
        partyType: "CARRIER",
        sourceEntityId: "NCM",
        displayName: "Nepal Can Move (NCM)",
      }, { client })
    : null;

  if (hasGrossIncrease && distributorParty) {
    lines.push({
      mappingKey: "DISTRIBUTOR_COD_RECEIVABLE",
      debit: grossChange,
      credit: 0,
      description: `Distributor-collected exchange amount for Order #${order.id.slice(-6)}`,
      accountingPartyId: distributorParty?.id || null,
      customerId: order.userId,
      customerName,
    });
  } else if (hasGrossIncrease && ncmPartyForClearing) {
    lines.push({
      accountCode: "2186",
      debit: grossChange,
      credit: 0,
      description: `Clear delivered NCM exchange upgrade COD for Order #${order.id.slice(-6)}`,
      accountingPartyId: ncmPartyForClearing.id,
      customerId: order.userId,
      customerName,
    });
  } else if (hasGrossIncrease) {
    lines.push({
      mappingKey: "NCM_COD_RECEIVABLE",
      debit: grossChange,
      credit: 0,
      description: `Exchange COD receivable for Order #${order.id.slice(-6)}`,
      customerId: order.userId,
      customerName,
    });
  } else if (hasGrossDecrease && distributorParty) {
    lines.push({
      mappingKey: "DISTRIBUTOR_PAYABLE",
      debit: 0,
      credit: grossChange.abs(),
      description: `Distributor-funded exchange net refund for ${customerName}`,
      accountingPartyId: distributorParty.id,
      customerId: order.userId,
      customerName,
    });
  } else if (hasGrossDecrease) {
    lines.push({
      accountCode: "2140",
      debit: 0,
      credit: grossChange.abs(),
      description: `Customer exchange downgrade refund payable for ${customerName}`,
      customerId: order.userId,
      customerName,
    });
  }

  const events = await client.orderExchangeEvent.findMany({
    where: {
      exchangeRequestId: exchangeRequest.id,
      eventType: "DISTRIBUTOR_RETURN_INSPECTED",
    },
    select: { metadata: true },
    orderBy: { occurredAt: "desc" },
  });
  const inspectedItems = events.flatMap((event) =>
    Array.isArray(event.metadata?.inspectedItems) ? event.metadata.inspectedItems : []
  );
  const inspectionByKey = new Map(inspectedItems.map((item) => [
    exchangeItemKey(item),
    String(item.condition || "").toUpperCase(),
  ]));
  const inspectionResult = String(exchangeRequest.inspectionResult || "").toUpperCase();
  const fallbackCondition = inspectionResult === "RESTOCKABLE"
    ? "GOOD"
    : inspectionResult;
  let hasScrap = false;
  for (const item of returnedItems) {
    const condition = String(item.condition || inspectionByKey.get(exchangeItemKey(item)) || "")
      .toUpperCase()
      || fallbackCondition;
    if (!["GOOD", "RESTOCKABLE", "DAMAGED"].includes(condition)) continue;
    const unitCost = item.unitCostPrice;
    if (unitCost === null || unitCost === undefined || !new Prisma.Decimal(String(unitCost)).isFinite()) {
      throw new Error(`The original cost snapshot is missing for returned product ${item.name || item.productId}.`);
    }
    const cost = new Prisma.Decimal(String(unitCost))
      .mul(accountingDecimal(String(item.quantity ?? 0), "Exchange item quantity"))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (cost.isNegative()) throw new Error("Exchange item cost snapshots cannot be negative.");
    if (condition === "DAMAGED") {
      hasScrap = hasScrap || cost.greaterThan(0);
      lines.push(
        {
          accountCode: "5500",
          debit: cost,
          credit: 0,
          description: `Damaged exchange return scrap loss for ${item.name || item.productId}`,
          productId: item.productId,
        },
        {
          mappingKey: "COGS",
          debit: 0,
          credit: cost,
          description: `Relieve sold COGS for damaged exchange return ${item.name || item.productId}`,
          productId: item.productId,
        },
      );
    } else {
      lines.push(
        {
          mappingKey: "INVENTORY",
          debit: cost,
          credit: 0,
          description: `Restock exchange return ${item.name || item.productId}`,
          productId: item.productId,
        },
        {
          mappingKey: "COGS",
          debit: 0,
          credit: cost,
          description: `Reverse COGS for exchange return ${item.name || item.productId}`,
          productId: item.productId,
        },
      );
    }
  }
  for (const item of replacementItems) {
    const unitCost = item.unitCostPrice;
    if (unitCost === null || unitCost === undefined || !new Prisma.Decimal(String(unitCost)).isFinite()) {
      throw new Error(`The replacement catalog cost snapshot is missing for ${item.name || item.productId}.`);
    }
    const cost = new Prisma.Decimal(String(unitCost))
      .mul(accountingDecimal(String(item.quantity ?? 0), "Exchange item quantity"))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (cost.isNegative()) throw new Error("Exchange item cost snapshots cannot be negative.");
    lines.push(
      {
        mappingKey: "COGS",
        debit: cost,
        credit: 0,
        description: `Recognize replacement COGS for ${item.name || item.productId}`,
        productId: item.productId,
      },
      {
        mappingKey: "INVENTORY",
        debit: 0,
        credit: cost,
        description: `Relieve replacement inventory for ${item.name || item.productId}`,
        productId: item.productId,
      },
    );
  }

  const totalDebits = lines.reduce((total, line) => total.plus(line.debit || 0), new Prisma.Decimal(0));
  const totalCredits = lines.reduce((total, line) => total.plus(line.credit || 0), new Prisma.Decimal(0));
  if (totalDebits.isZero() && totalCredits.isZero()) return null;

  const sourceId = `EXCHANGE-${exchangeRequest.id}`;
  const refundAmount = hasGrossDecrease ? grossChange.abs() : new Prisma.Decimal(0);
  const entry = await postJournalEntry({
    transactionDate,
    sourceType: "ORDER_EXCHANGE",
    sourceId,
    idempotencyKey: `ORDER_EXCHANGE:${exchangeRequest.id}`,
    referenceNumber: `ORD-${order.id.slice(-6)}`,
    description: `Return and exchange accounting for Order #${order.id.slice(-6)}`,
    createdBy: "SYSTEM",
    lines,
    client,
    afterPost: async (tx, postedEntry) => {
      if (hasGrossIncrease && distributorParty) {
        const document = await createAccountingDocument({
          documentType: "INVOICE",
          documentNumber: `DEX-${crypto.createHash("sha256").update(exchangeRequest.id).digest("hex").slice(0, 24).toUpperCase()}`,
          partyId: distributorParty.id,
          side: "RECEIVABLE",
          sourceType: "DISTRIBUTOR_COD_SALE",
          sourceId,
          amount: grossChange,
          issueDate: transactionDate,
          idempotencyKey: `DISTRIBUTOR_COD_SALE:${sourceId}`,
          notes: `Distributor-collected exchange amount for Order ${order.id}.`,
        }, { client: tx });
        await tx.distributorCashEvent.updateMany({
          where: {
            orderExchangeRequestId: exchangeRequest.id,
            eventType: "EXCHANGE_UPGRADE_COLLECTION",
            status: { in: ["PENDING_VERIFICATION", "VERIFIED"] },
          },
          data: { accountingDocumentId: document.id, journalEntryId: postedEntry.id },
        });
      } else if (hasGrossIncrease) {
        const ncmParty = await ensureAccountingParty({
          partyType: "CARRIER",
          sourceEntityId: "NCM",
          displayName: "Nepal Can Move (NCM)",
        }, { client: tx });
        await createAccountingDocument({
          documentType: "INVOICE",
          documentNumber: `NCM-EXC-${crypto.createHash("sha256").update(exchangeRequest.id).digest("hex").slice(0, 24).toUpperCase()}`,
          partyId: ncmParty.id,
          side: "RECEIVABLE",
          sourceType: "NCM_COD_SALE",
          sourceId,
          amount: grossChange,
          issueDate: transactionDate,
          idempotencyKey: `NCM_COD_SALE:${sourceId}`,
          notes: `NCM exchange collection for replacement waybill ${exchangeRequest.ncmReplacementOrderId || "pending"}.`,
        }, { client: tx });
      }
      if (hasGrossDecrease && distributorParty) {
        const document = await createAccountingDocument({
          documentType: "BILL",
          documentNumber: `DEXR-${crypto.createHash("sha256").update(exchangeRequest.id).digest("hex").slice(0, 23).toUpperCase()}`,
          partyId: distributorParty.id,
          side: "PAYABLE",
          sourceType: "DISTRIBUTOR_CUSTOMER_REFUND",
          sourceId,
          amount: refundAmount,
          issueDate: transactionDate,
          idempotencyKey: `DISTRIBUTOR_CUSTOMER_REFUND:${sourceId}`,
          notes: `Distributor-paid customer exchange net refund for Order ${order.id}.`,
        }, { client: tx });
        await tx.distributorCashEvent.updateMany({
          where: {
            orderExchangeRequestId: exchangeRequest.id,
            eventType: "EXCHANGE_DOWNGRADE_REFUND",
            status: { in: ["PENDING_VERIFICATION", "VERIFIED"] },
          },
          data: { accountingDocumentId: document.id, journalEntryId: postedEntry.id },
        });
      }
      if (hasGrossDecrease && !distributorParty) {
        const existingPayable = await tx.accountPayable.findFirst({
          where: { referenceType: "CUSTOMER_EXCHANGE_REFUND", referenceId: exchangeRequest.id },
          select: { id: true },
        });
        if (!existingPayable) {
          await tx.accountPayable.create({
            data: {
              title: `Customer exchange refund #${exchangeRequest.id.slice(0, 8)}`,
              payeeName: customerName,
              category: "OPERATING_EXPENSE",
              referenceType: "CUSTOMER_EXCHANGE_REFUND",
              referenceId: exchangeRequest.id,
              totalAmount: refundAmount,
              paidAmount: 0,
              remainingBalance: refundAmount,
              status: "UNPAID",
              priority: "HIGH",
              notes: `NCM-route exchange downgrade refund for Order ${order.id}.`,
            },
          });
        }
      }
      await recordSalesInvoiceExchangeDocuments({
        client: tx,
        order,
        exchangeRequest,
        originalGross,
        originalAmounts,
        replacementAmounts,
        exchangeChargeAmounts,
        accountingReplacementGross,
        accountingExchangeCharge,
        replacementVatRate,
        occurredAt: transactionDate,
      });
      return postedEntry;
    },
  });

  await client.orderExchangeRequest.update({
    where: { id: exchangeRequest.id },
    data: {
      exchangeJournalEntryId: entry.id,
      ...(hasScrap ? { scrapJournalEntryId: entry.id } : {}),
    },
  });
  return entry;
};

const parseItemsForAccounting = (items) => {
  return parseAccountingItems(items, "Accounting source");
};

/**
 * Direct expense posting (flexible signature accepting entity object or named params)
 * DR Relevant Operating Expense (6100-6700)
 * CR Bank/Cash (1120/1110) or Accounts Payable (2110)
 */
export const postDirectExpenseAccounting = async (params) => {
  return postExpenseAccounting({
    expenseId: params.expenseId,
    category: params.category || "EXPENSE",
    title: params.description || params.title || "Operating Expense",
    amount: params.amount,
    paidFromAccountCode: params.paidFromAccountCode,
    paidAmount: params.paidAmount,
    payableAmount: params.payableAmount,
    idempotencyKey: params.idempotencyKey,
    referenceNumber: params.referenceNumber,
    isPayable: params.isPayable,
    payeeName: params.payeeName || "Vendor",
    supplierId: params.supplierId,
    accountingPartyId: params.accountingPartyId,
    client: params.client || prisma,
    throwOnError: params.throwOnError === true,
  });
};

export const postTreasuryMovementAccounting = async ({
  movementType,
  category,
  amount,
  sourceId,
  idempotencyKey,
  referenceNumber,
  fromAccountCode,
  toAccountCode,
  description,
  partyName,
  client = prisma,
  transactionDate = null,
}) => {
  const normalizedType = String(movementType || "").toUpperCase();
  const normalizedCategory = String(category || "").toUpperCase();
  const value = normalizeNonNegativeAccountingAmount(amount, "Treasury movement amount");
  if (!value.isPositive()) throw new Error("Treasury movement amount must be positive.");
  if (!sourceId || !idempotencyKey || !referenceNumber) {
    throw new Error("Treasury movement posting requires a stable source, idempotency key, and payload reference.");
  }

  let lines;
  if (normalizedType === "TRANSFER") {
    if (!fromAccountCode || !toAccountCode) {
      throw new Error("Internal Treasury transfers require mapped source and destination GL accounts.");
    }
    lines = [
      { accountCode: toAccountCode, debit: value, credit: 0, description: description || "Treasury transfer received" },
      { accountCode: fromAccountCode, debit: 0, credit: value, description: description || "Treasury transfer sent" },
    ];
  } else if (normalizedType === "INFLOW" && normalizedCategory === "MISC_INFLOW") {
    if (!toAccountCode) throw new Error("Other receipts require a mapped Treasury GL account.");
    lines = [
      { accountCode: toAccountCode, debit: value, credit: 0, description: description || "Other non-sales receipt" },
      { accountCode: "8100", debit: 0, credit: value, description: description || "Other income" },
    ];
  } else if (normalizedType === "OUTFLOW" && normalizedCategory === "EXPENSE") {
    if (!fromAccountCode) throw new Error("Direct expenses require a mapped Treasury GL account.");
    lines = [
      { accountCode: getOperatingExpenseAccountCode("MISCELLANEOUS"), debit: value, credit: 0, description: description || "Direct operating expense" },
      { accountCode: fromAccountCode, debit: 0, credit: value, description: description || "Direct operating expense paid" },
    ];
  } else if (normalizedType === "OUTFLOW" && normalizedCategory === "DRAWINGS") {
    if (!fromAccountCode) throw new Error("Drawings require a mapped Treasury GL account.");
    lines = [
      { accountCode: "3500", debit: value, credit: 0, description: description || `Owner / partner drawings${partyName ? `: ${partyName}` : ""}` },
      { accountCode: fromAccountCode, debit: 0, credit: value, description: description || "Drawings paid" },
    ];
  } else {
    throw new Error("This direct Treasury movement category is not supported. Use its dedicated finance workflow.");
  }

  return postJournalEntry({
    transactionDate,
    sourceType: normalizedType === "TRANSFER" ? "INTERNAL_TREASURY_TRANSFER" : "DIRECT_CASH_ENTRY",
    sourceId,
    idempotencyKey,
    referenceNumber,
    description: description || `Treasury ${normalizedType.toLowerCase()} - ${normalizedCategory}`,
    lines,
    client,
    throwOnIdempotencyConflict: true,
  });
};

/**
 * 6. Operating / Monthly Expenses
 * DR Relevant Operating Expense (6100 - 6700)
 * CR Bank/Cash (1120/1110) or Accounts Payable (2110)
 */
export const postExpenseAccounting = async ({
  expenseId,
  category,
  title,
  amount,
  paidFromAccountType = "BANK",
  paidFromAccountCode,
  paidAmount,
  payableAmount,
  idempotencyKey,
  referenceNumber,
  isPayable = false,
  payeeName,
  supplierId = null,
  accountingPartyId = null,
  transactionDate = null,
  client = prisma,
  throwOnError = false,
}) => {
  try {
    const amt = quantizeNprAmount(accountingDecimal(amount ?? "0", "Expense amount"));
    if (!amt.isFinite() || !amt.isPositive()) {
      if (throwOnError) throw new Error("Expense amount must be positive before posting.");
      return null;
    }
    const sourceId = String(expenseId || "").trim();
    if (!sourceId) throw new Error("Expense posting requires a stable source expense ID.");

    const expenseCode = getOperatingExpenseAccountCode(category);

    const hasSplitAmounts = paidAmount !== undefined || payableAmount !== undefined;
    const paid = quantizeNprAmount(accountingDecimal(
      hasSplitAmounts ? paidAmount ?? "0" : isPayable ? "0" : amt,
      "Expense paid amount",
    ));
    const payable = quantizeNprAmount(accountingDecimal(
      hasSplitAmounts ? payableAmount ?? "0" : isPayable ? amt : "0",
      "Expense payable amount",
    ));
    if (
      !paid.isFinite() ||
      !payable.isFinite() ||
      paid.isNegative() ||
      payable.isNegative() ||
      !paid.plus(payable).equals(amt)
    ) {
      throw new Error("Expense paid and payable portions must be non-negative and equal the total expense.");
    }
    const stableIdempotencyKey = idempotencyKey || `EXPENSE:${sourceId}`;
    const stableReferenceNumber = referenceNumber || null;
    const existingEntry = await client.journalEntry.findUnique({
      where: { idempotencyKey: stableIdempotencyKey },
      include: { lines: { include: { account: true } } },
    });
    const normalizedPaymentDate = transactionDate
      ? new Date(transactionDate)
      : existingEntry?.transactionDate
        ? new Date(existingEntry.transactionDate)
        : new Date();
    const postingPayloadHash = crypto.createHash("sha256").update(JSON.stringify({
      sourceId,
      category: String(category || "").trim().toUpperCase(),
      title: String(title || ""),
      amount: amt.toFixed(2),
      paidAmount: paid.toFixed(2),
      payableAmount: payable.toFixed(2),
      paidFromAccountCode: paid.isPositive()
        ? paidFromAccountCode || (paidFromAccountType === "CASH" ? "1110" : "1120")
        : null,
      payeeName: String(payeeName || ""),
      supplierId: supplierId || null,
      accountingPartyId: accountingPartyId || null,
      transactionDate: normalizedPaymentDate.toISOString(),
    })).digest("hex");
    const resolvedReferenceNumber = stableReferenceNumber || postingPayloadHash;
    if (existingEntry) {
      if (
        existingEntry.status !== "POSTED" ||
        existingEntry.sourceType !== "EXPENSE_PAYMENT" ||
        existingEntry.sourceId !== sourceId ||
        existingEntry.referenceNumber !== resolvedReferenceNumber
      ) {
        const conflict = new Error("Expense idempotency key was reused with different posting details.");
        conflict.statusCode = 409;
        conflict.code = "IDEMPOTENCY_KEY_REUSED";
        throw conflict;
      }
      return existingEntry;
    }

    const lines = [{
      accountCode: expenseCode,
      debit: amt,
      credit: 0,
      description: title || `Expense: ${category}`,
      ...(supplierId ? { supplierId } : {}),
      ...(payeeName ? { supplierName: payeeName } : {}),
      ...(accountingPartyId ? { accountingPartyId } : {}),
    }];
    if (paid.isPositive()) {
      lines.push({
        accountCode: paidFromAccountCode || (paidFromAccountType === "CASH" ? "1110" : "1120"),
        debit: 0,
        credit: paid,
        description: "Paid from mapped Treasury account",
        ...(supplierId ? { supplierId } : {}),
        supplierName: payeeName,
        ...(accountingPartyId ? { accountingPartyId } : {}),
      });
    }
    if (payable.isPositive()) {
      lines.push({
        accountCode: "2110",
        debit: 0,
        credit: payable,
        description: `Recorded as liability to ${payeeName || "Vendor"}`,
        ...(supplierId ? { supplierId } : {}),
        supplierName: payeeName,
        ...(accountingPartyId ? { accountingPartyId } : {}),
      });
    }

    return await postJournalEntry({
      transactionDate: normalizedPaymentDate,
      sourceType: "EXPENSE_PAYMENT",
      sourceId,
      idempotencyKey: stableIdempotencyKey,
      referenceNumber: resolvedReferenceNumber,
      description: title || `Operating expense: ${category}`,
      lines,
      client,
      throwOnIdempotencyConflict: true,
    });
  } catch (error) {
    console.error("Error in postExpenseAccounting:", error);
    if (throwOnError) throw error;
    return null;
  }
};

export const postDirectIncomeAccounting = async ({
  incomeId,
  category,
  title,
  amount,
  depositAccountCode,
  payerName,
  invoiceNumber,
  transactionDate = null,
  client = prisma,
}) => {
  const normalizedCategory = String(category || "").trim().toUpperCase();
  if (normalizedCategory !== "OTHER") {
    throw new Error("Manual income posting supports Other Income only. Record sales, scrap disposals, and services through their tax-aware accounting workflows.");
  }
  if (!incomeId) throw new Error("Direct income posting requires a saved income record.");
  if (!depositAccountCode) throw new Error("Direct income posting requires the mapped Treasury GL account.");

  const amt = new Prisma.Decimal(String(amount));
  if (!amt.isFinite() || !amt.isPositive()) {
    throw new Error("Direct income amount must be positive.");
  }

  return postJournalEntry({
    transactionDate,
    sourceType: "DIRECT_INCOME",
    sourceId: incomeId,
    idempotencyKey: `DIRECT_INCOME:${incomeId}`,
    referenceNumber: invoiceNumber || `INC-${incomeId.slice(-6)}`,
    description: `Other income: ${title || "Income"} from ${payerName || "Payer"}`,
    lines: [
      {
        accountCode: depositAccountCode,
        debit: amt,
        credit: 0,
        description: `Other income receipt${invoiceNumber ? ` (${invoiceNumber})` : ""}`,
      },
      {
        accountCode: "8100",
        debit: 0,
        credit: amt,
        description: `Other income: ${title || "Income"}`,
      },
    ],
    client,
  });
};

export const getOperatingExpenseAccountCode = (category) => {
  const cat = String(category || "").toUpperCase();
  if (cat.includes("SALAR")) return "6100";
  if (cat.includes("RENT")) return "6200";
  if (cat.includes("UTILIT")) return "6300";
  if (cat.includes("MARKET") || cat.includes("ADS")) return "6400";
  if (cat.includes("SOFTWARE") || cat.includes("TOOL")) return "6500";
  if (cat.includes("DELIVERY") || cat.includes("COURIER")) return "6430";
  return "6700";
};

/**
 * 7. Fixed Asset Purchase - flexible for direct entity arg or named params with partial payment split
 */
export const postFixedAssetPurchaseAccounting = async (assetOrParams, opts = {}) => {
  const asset = assetOrParams;
  const vendorName = asset.vendorName || opts.vendorName || "Asset Vendor";
  try {
    const cost = normalizeAccountingAmountWithFallback(
      asset.purchaseCost,
      asset.cost,
      "Fixed asset purchase cost",
    );
    if (!cost.isPositive()) return null;

    let assetCode = "1510";
    if (asset.category === "FURNITURE_FIXTURES") assetCode = "1520";
    else if (asset.category === "VEHICLES") assetCode = "1530";

    let paidAmount = normalizeAccountingAmountWithFallback(
      asset.paidAmount,
      opts.paidAmount,
      "Fixed asset paid amount",
    );
    let payableAmount = normalizeAccountingAmountWithFallback(
      asset.payableAmount,
      opts.payableAmount,
      "Fixed asset payable amount",
    );

    if (paidAmount.isZero() && payableAmount.isZero()) {
      if (asset.paidFromAccountId && !opts.recordAsPayable && !asset.isPayable) {
        paidAmount = cost;
      } else {
        payableAmount = cost;
      }
    }

    const lines = [
      {
        accountCode: assetCode,
        debit: cost,
        credit: 0,
        description: `Capitalized Asset: ${asset.assetName} (${vendorName})`,
        assetId: asset.id,
        supplierName: vendorName,
      },
    ];

    if (paidAmount.greaterThan(0)) {
      lines.push({
        accountCode: opts.cashAccountCode || "1120",
        debit: 0,
        credit: paidAmount,
        description: `Paid from mapped Treasury account for ${asset.assetName}`,
        supplierName: vendorName,
      });
    }

    if (payableAmount.greaterThan(0)) {
      lines.push({
        accountCode: "2110",
        debit: 0,
        credit: payableAmount,
        description: `Asset liability payable to ${vendorName}`,
        supplierName: vendorName,
      });
    }

    const result = await postJournalEntry({
      transactionDate: asset.purchaseDate ? new Date(asset.purchaseDate) : new Date(),
      sourceType: "ASSET_PURCHASE",
      sourceId: asset.id,
      idempotencyKey: `ASSET_PURCHASE:${asset.id}`,
      referenceNumber: asset.assetTag || asset.id,
      description: `Fixed Asset Acquisition: ${asset.assetName} (${asset.assetTag || asset.id}) from ${vendorName}`,
      lines,
      client: opts.client || prisma,
    });
    return result;
  } catch (error) {
    console.error("Error in postFixedAssetPurchaseAccounting:", error);
    throw error;
  }
};

export const postFixedAssetDisposalAccounting = async (asset, params, options = {}) => {
  const cost = normalizeNonNegativeAccountingAmount(asset.purchaseCost ?? 0, "Fixed asset cost");
  const accumulatedDepreciation = normalizeNonNegativeAccountingAmount(
    asset.accumulatedDepreciation ?? 0,
    "Accumulated depreciation",
  );
  const bookValue = normalizeNonNegativeAccountingAmount(
    asset.currentBookValue ?? 0,
    "Fixed asset book value",
  );
  const recoveredAmount = normalizeNonNegativeAccountingAmount(
    params.recoveredAmount ?? 0,
    "Fixed asset disposal proceeds",
  );
  const categoryAccountCode = asset.category === "FURNITURE_FIXTURES"
    ? "1520"
    : asset.category === "VEHICLES" ? "1530" : "1510";
  const balanceDifference = quantizeNprAmount(
    subtractDecimals(subtractDecimals(cost, accumulatedDepreciation), bookValue),
  );
  if (!cost.isPositive() || !balanceDifference.isZero()) {
    const error = new Error(`Asset ${asset.assetTag} gross cost, accumulated depreciation, and book value do not reconcile.`);
    error.statusCode = 409;
    error.code = "FIXED_ASSET_BOOK_RECONCILIATION_REQUIRED";
    throw error;
  }

  const lines = [];
  if (accumulatedDepreciation.greaterThan(0)) {
    lines.push({
      accountCode: "1590",
      debit: accumulatedDepreciation,
      credit: 0,
      description: `Remove accumulated depreciation for ${asset.assetName}`,
      assetId: asset.id,
    });
  }
  if (recoveredAmount.greaterThan(0)) {
    lines.push({
      accountCode: options.cashAccountCode,
      debit: recoveredAmount,
      credit: 0,
      description: `Disposal proceeds received for ${asset.assetName}`,
      assetId: asset.id,
    });
  }
  if (bookValue.greaterThan(recoveredAmount)) {
    lines.push({
      accountCode: "6800",
      debit: quantizeNprAmount(subtractDecimals(bookValue, recoveredAmount)),
      credit: 0,
      description: `Loss on disposal of ${asset.assetName}`,
      assetId: asset.id,
    });
  } else if (recoveredAmount.greaterThan(bookValue)) {
    lines.push({
      accountCode: "8100",
      debit: 0,
      credit: quantizeNprAmount(subtractDecimals(recoveredAmount, bookValue)),
      description: `Gain on disposal of ${asset.assetName}`,
      assetId: asset.id,
    });
  }
  lines.push({
    accountCode: categoryAccountCode,
    debit: 0,
    credit: cost,
    description: `Derecognize ${asset.assetName} (${asset.assetTag})`,
    assetId: asset.id,
  });

  return postJournalEntry({
    transactionDate: params.disposalDate,
    sourceType: "ASSET_DISPOSAL",
    sourceId: asset.id,
    idempotencyKey: params.idempotencyKey,
    referenceNumber: params.payloadHash,
    description: `${params.status}: ${params.damageNotes || `Disposal of ${asset.assetName}`}`,
    lines,
    client: options.client || prisma,
    throwOnIdempotencyConflict: true,
  });
};

/**
 * 8. Fixed Asset Depreciation Run - accepts { totalDepreciation, count, date } or { periodName, totalDepreciation }
 * DR Depreciation Expense (6600)
 * CR Accumulated Depreciation (1590)
 */
export const postDepreciationAccounting = async (params) => {
  try {
    const depAmt = normalizeNonNegativeAccountingAmount(
      params.totalDepreciation ?? 0,
      "Depreciation amount",
    );
    if (!depAmt.isPositive()) return;

    const periodName = params.periodName ||
      (params.date ? `${new Date(params.date).getFullYear()}-${String(new Date(params.date).getMonth() + 1).padStart(2, "0")}` : `BATCH-${Date.now()}`);
    const assetEntries = Array.isArray(params.assetEntries) ? params.assetEntries : [];
    const lines = assetEntries.length
      ? assetEntries.flatMap((assetEntry) => {
        const assetDepreciation = normalizeNonNegativeAccountingAmount(
          assetEntry.depreciationAmount,
          "Asset depreciation amount",
        );
        return [
        {
          accountCode: "6600",
          debit: assetDepreciation,
          credit: 0,
          description: `Financial depreciation for ${assetEntry.assetName} (${assetEntry.assetTag})`,
          assetId: assetEntry.assetId,
        },
        {
          accountCode: "1590",
          debit: 0,
          credit: assetDepreciation,
          description: `Accumulated financial depreciation for ${assetEntry.assetName} (${assetEntry.assetTag})`,
          assetId: assetEntry.assetId,
        },
        ];
      })
      : [
        {
          accountCode: "6600",
          debit: depAmt,
          credit: 0,
          description: `Depreciation expense for ${periodName}`,
        },
        {
          accountCode: "1590",
          debit: 0,
          credit: depAmt,
          description: `Accumulated depreciation for ${periodName}`,
        },
      ];

    const result = await postJournalEntry({
      transactionDate: params.date ? new Date(params.date) : new Date(),
      sourceType: "ASSET_DEPRECIATION",
      sourceId: params.sourceId || `DEP-${periodName}`,
      idempotencyKey: params.idempotencyKey || `ASSET_DEPRECIATION:${periodName}:${depAmt}`,
      referenceNumber: `DEP-${periodName}`,
      description: `Fixed Asset Depreciation batch for period ${periodName} (${params.count || 1} assets)`,
      lines,
      client: params.client || prisma,
      throwOnIdempotencyConflict: params.throwOnError === true,
    });
    return result;
  } catch (error) {
    console.error("Error in postDepreciationAccounting:", error);
    if (params.throwOnError) throw error;
  }
};

/**
 * 9. Loan Disbursement - flexible: accepts full entity or named params
 * DR Mapped Treasury GL account
 * CR Bank Term Loans & Borrowings (2510)
 */
export const postLoanDisbursementAccounting = async (loanOrParams, options = {}) => {
  try {
    const principal = normalizeAccountingAmountWithFallback(
      loanOrParams.principalAmount,
      loanOrParams.principal,
      "Loan disbursement principal",
    );
    const lenderName = loanOrParams.investorName || loanOrParams.lenderName || "Lender";
    const loanId = loanOrParams.id || loanOrParams.loanId || `LOAN-${Date.now()}`;
    if (!principal.isPositive()) {
      if (options.throwOnError) throw new Error("Loan disbursement principal must be positive.");
      return null;
    }

    const result = await postJournalEntry({
      transactionDate: options.transactionDate || loanOrParams.startDate || new Date(),
      sourceType: "LOAN_DISBURSEMENT",
      sourceId: loanId,
      idempotencyKey: `LOAN_DISBURSEMENT:${loanId}`,
      referenceNumber: `LOAN-${loanId.slice(-6)}`,
      description: `Loan facility disbursement from ${lenderName} (Rs ${principal.toFixed(2)} at ${loanOrParams.interestRate || 0}% APR)`,
      lines: [
        {
          accountCode: options.cashAccountCode || "1120",
          debit: principal,
          credit: 0,
          description: `Loan funds received into bank from ${lenderName}`,
        },
        {
          accountCode: "2510",
          debit: 0,
          credit: principal,
          description: `Borrowing liability created to ${lenderName}`,
        },
      ],
      client: options.client || prisma,
    });
    return result;
  } catch (error) {
    console.error("Error in postLoanDisbursementAccounting:", error);
    if (options.throwOnError) throw error;
  }
};

/**
 * 10. Loan Repayment (Principal + Interest Split) - flexible signature
 * DR Bank Term Loans (2510): Principal Portion
 * DR Loan Interest Expense (7100): Interest Expense Portion
 * CR Mapped Treasury GL account: Total Repayment
 */
export const postLoanRepaymentAccounting = async (params, options = {}) => {
  try {
    // Support both: ({ liability, amount, principalPortion, interestPortion }) and ({ liabilityId, lenderName, totalAmount, principalPortion, interestPortion })
    const liability = params.liability || {};
    const total = normalizeAccountingAmountWithFallback(
      params.amount,
      params.totalAmount,
      "Loan repayment total",
    );
    const p = normalizeNonNegativeAccountingAmount(
      params.principalPortion ?? total,
      "Loan repayment principal",
    );
    const i = normalizeNonNegativeAccountingAmount(
      params.interestPortion ?? 0,
      "Loan repayment interest",
    );
    const lenderName = liability.investorName || params.lenderName || "Lender";
    const liabilityId = liability.id || params.liabilityId || `REPAY-${Date.now()}`;

    if (
      !total.isPositive() ||
      !p.plus(i).equals(total)
    ) {
      if (options.throwOnError) throw new Error("Loan repayment principal and interest must be non-negative and equal the total payment.");
      return null;
    }

    const lines = [
      {
        accountCode: "2510",
        debit: p,
        credit: 0,
        description: `Principal reduction on loan to ${lenderName}`,
      },
    ];

    if (i > 0) {
      lines.push({
        accountCode: "7100",
        debit: i,
        credit: 0,
        description: `Finance interest expense on loan to ${lenderName}`,
      });
    }

    lines.push({
      accountCode: options.cashAccountCode || "1120",
      debit: 0,
      credit: total,
      description: `Loan repayment disbursed from Treasury to ${lenderName}`,
    });

    if (options.throwOnError && !options.idempotencyKey) {
      throw new Error("A stable idempotency key is required for strict loan repayment posting.");
    }
    const idempotencyKey = options.idempotencyKey || `LOAN_REPAYMENT:${liabilityId}:${total}:${Date.now()}`;
    const result = await postJournalEntry({
      transactionDate: options.transactionDate || new Date(),
      sourceType: "LOAN_REPAYMENT",
      sourceId: liabilityId,
      idempotencyKey,
      referenceNumber: `EMI-${liabilityId.slice(-6)}`,
      description: `Loan EMI repayment to ${lenderName} (Principal: Rs ${p}, Interest: Rs ${i})`,
      lines,
      client: options.client || prisma,
    });
    return result;
  } catch (error) {
    console.error("Error in postLoanRepaymentAccounting:", error);
    if (options.throwOnError) throw error;
  }
};

/**
 * 11. Primary Share Issuance (Equity Capital Injection) - flexible signature
 * DR Bank Accounts (1120): Investment Inflow
 * CR Share Capital (3100): Share Capital Issued
 */
export const postShareIssuanceAccounting = async (params, options = {}) => {
  try {
    // Support: ({ investorPartner, valuationRecord, invAmt, depositAccountId }) and ({ investorName, investmentAmount, roundName })
    const investorName = params.investorName ||
      (params.investorPartner ? params.investorPartner.partnerName : "Investor");
    const amount = normalizeAccountingAmountWithFallback(
      params.invAmt,
      params.investmentAmount,
      "Share issuance amount",
    );
    const roundName = params.roundName ||
      (params.valuationRecord ? params.valuationRecord.id : "EQUITY-ROUND");
    const sourceId = (params.valuationRecord ? params.valuationRecord.id : null) ||
      params.sourceId || `EQ-${Date.now()}`;
    if (!amount.isPositive()) return;

    const result = await postJournalEntry({
      transactionDate: params.transactionDate || new Date(),
      sourceType: "CAPITAL_INJECTION",
      sourceId,
      idempotencyKey: params.idempotencyKey || `CAPITAL_INJECTION:${sourceId}`,
      referenceNumber: params.referenceNumber || roundName || "EQUITY-ROUND",
      description: `Primary Share Issuance: ${investorName} invested Rs ${amount.toFixed(2)}`,
      lines: [
        {
          accountCode: params.cashAccountCode || "1120",
          debit: amount,
          credit: 0,
          description: `Capital inflow from ${investorName}`,
        },
        {
          accountCode: "3100",
          debit: 0,
          credit: amount,
          description: `Share Capital equity issued in ${roundName}`,
        },
      ],
      client: options.client || params.client || prisma,
      throwOnIdempotencyConflict: options.throwOnIdempotencyConflict === true || params.throwOnError === true,
    });
    return result;
  } catch (error) {
    console.error("Error in postShareIssuanceAccounting:", error);
    if (options.throwOnError === true || params.throwOnError === true) throw error;
  }
};

/**
 * 11b. Share Buyback (Company Repurchases Shares)
 * DR Share Capital (3100): Face Value Retired
 * CR Bank Accounts (1120): Buyback Payout
 */
export const postShareBuybackAccounting = async (params, options = {}) => {
  try {
    const total = normalizeAccountingAmountWithFallback(
      params.totalTransactionValue,
      params.totalAmount,
      "Share buyback amount",
    );
    if (!total.isPositive()) return;
    const sellerName = params.seller ? params.seller.partnerName : (params.sellerName || "Shareholder");
    const sourceId = params.sourceId || `BUYBACK-${params.seller ? params.seller.id : Date.now()}`;

    const result = await postJournalEntry({
      transactionDate: params.transactionDate || new Date(),
      sourceType: "SHARE_BUYBACK",
      sourceId,
      idempotencyKey: params.idempotencyKey || `SHARE_BUYBACK:${sourceId}`,
      referenceNumber: params.referenceNumber || sourceId,
      description: `Company Share Buyback: Repurchased from ${sellerName}`,
      lines: [
        {
          accountCode: "3100",
          debit: total,
          credit: 0,
          description: `Share capital retired - bought back from ${sellerName}`,
        },
        {
          accountCode: params.cashAccountCode || "1120",
          debit: 0,
          credit: total,
          description: `Buyback payout to ${sellerName}`,
        },
      ],
      client: options.client || params.client || prisma,
      throwOnIdempotencyConflict: options.throwOnIdempotencyConflict === true || params.throwOnError === true,
    });
    return result;
  } catch (error) {
    console.error("Error in postShareBuybackAccounting:", error);
    if (options.throwOnError === true || params.throwOnError === true) throw error;
  }
};

/**
 * 11c. Partner Profit Distribution Accounting
 * DR Partner Drawings (3500)
 * CR Bank Accounts (1120) or Partner Profit Distributions Payable (2150)
 */
export const postProfitDistributionAccounting = async ({
  distributionId,
  partnerId,
  partnerName,
  amount,
  fiscalYear = "FY",
  isImmediatePayout = false,
  cashAccountCode = "1120",
  createdBy = "system",
  client = prisma,
}) => {
  try {
    const distAmount = normalizeNonNegativeAccountingAmount(amount ?? 0, "Profit distribution amount");
    if (!distAmount.isPositive()) return null;

    const lines = [
      {
        accountCode: "3500",
        debit: distAmount,
        credit: 0,
        description: `Profit distribution dividend declared for ${partnerName} (${fiscalYear})`,
      },
      {
        accountCode: isImmediatePayout ? cashAccountCode : "2150",
        debit: 0,
        credit: distAmount,
        description: isImmediatePayout
          ? `Dividend paid out to ${partnerName}`
          : `Dividend payable accrued for ${partnerName}`,
      },
    ];

    return await postJournalEntry({
      transactionDate: null,
      sourceType: "PROFIT_DISTRIBUTION",
      sourceId: `${distributionId}-${partnerId}`,
      idempotencyKey: `PROFIT_DISTRIBUTION:${distributionId}:${partnerId}`,
      referenceNumber: `DIST-${String(distributionId).slice(-6)}`,
      description: `Profit Distribution to ${partnerName} - Rs ${distAmount.toFixed(2)} (${fiscalYear})`,
      lines,
      createdBy,
      client,
    });
  } catch (error) {
    console.error("Error in postProfitDistributionAccounting:", error);
    throw error;
  }
};

/**
 * 12. Reversal Engine
 * Reverses a posted journal entry atomically with reciprocal DR/CR.
 */
export const assertManualJournalReversible = (journalEntry) => {
  if (journalEntry?.sourceType !== "MANUAL_JOURNAL") {
    const error = new Error("Source-backed journal entries must be corrected through their originating business workflow.");
    error.statusCode = 409;
    error.code = "SOURCE_JOURNAL_REVERSAL_FORBIDDEN";
    throw error;
  }
};

export const reverseJournalEntryById = async ({
  journalEntryId,
  reversalReason,
  reversedBy,
  actorContext = {},
  client = prisma,
}) => {
  const reason = String(reversalReason || "").trim();
  if (reason.length < 3) {
    const error = new Error("A reversal reason of at least three characters is required.");
    error.statusCode = 400;
    error.code = "REVERSAL_REASON_REQUIRED";
    throw error;
  }
  if (!reversedBy) {
    const error = new Error("An authenticated actor is required to reverse a journal entry.");
    error.statusCode = 401;
    error.code = "REVERSAL_ACTOR_REQUIRED";
    throw error;
  }

  const reverseWithinTransaction = async (tx) => {
    const original = await tx.journalEntry.findUnique({
      where: { id: journalEntryId },
      include: { lines: true },
    });

    if (!original) throw new Error("Journal entry not found.");
    if (original.status === "REVERSED") throw new Error("Journal entry is already reversed.");
    assertManualJournalReversible(original);

    const reversedLines = original.lines.map((line) => ({
      accountId: line.accountId,
      debit: line.credit,
      credit: line.debit,
      description: `Reversal of ${original.journalNumber}: ${line.description || ""}`,
      customerId: line.customerId,
      customerName: line.customerName,
      supplierId: line.supplierId,
      supplierName: line.supplierName,
      productId: line.productId,
      assetId: line.assetId,
    }));

    const reversalResult = await postJournalEntry({
      transactionDate: null,
      sourceType: "REVERSAL",
      sourceId: `REV-${original.id}`,
      idempotencyKey: `REVERSAL:${original.id}`,
      referenceNumber: `REV-${original.journalNumber}`,
      description: `Reversal of ${original.journalNumber}. Reason: ${reason}`,
      lines: reversedLines,
      createdBy: reversedBy,
      allowClosedPeriod: true,
      client: tx,
    });
    const marked = await tx.journalEntry.updateMany({
      where: { id: original.id, status: "POSTED" },
      data: {
        status: "REVERSED",
        reversedEntryId: reversalResult.id,
        reversalReason: reason,
      },
    });
    if (marked.count !== 1) {
      const error = new Error("Journal entry changed while reversal was being processed. Refresh and retry.");
      error.statusCode = 409;
      error.code = "JOURNAL_REVERSAL_CONFLICT";
      throw error;
    }

    await recordSystemAudit({
      ...actorContext,
      actorId: reversedBy,
      actorRole: actorContext.actorRole || "ADMIN",
      portalSource: actorContext.portalSource || "ADMIN",
    }, {
      action: "MANUAL_JOURNAL_REVERSED",
      entityType: "JournalEntry",
      entityId: original.id,
      beforeState: { status: original.status },
      afterState: {
        status: "REVERSED",
        reversalEntryId: reversalResult.id,
        reversalReason: reason,
      },
    }, { client: tx });

    return reversalResult;
  };
  return client === prisma
    ? prisma.$transaction(reverseWithinTransaction, { isolationLevel: "Serializable" })
    : reverseWithinTransaction(client);
};

/**
 * reverseJournalEntry - convenience alias accepting (journalEntryId, reason) args
 */
export const reverseJournalEntry = async (
  journalEntryId,
  reversalReason = "Reversal",
  reversedBy,
  actorContext = {}
) => {
  return reverseJournalEntryById({ journalEntryId, reversalReason, reversedBy, actorContext });
};

export const reverseSettlementJournalEntry = async ({
  journalEntryId,
  expectedSourceType,
  expectedSourceId,
  reversalReason,
  reversedBy,
  actorContext = {},
  client = prisma,
}) => {
  const reason = String(reversalReason || "").trim();
  if (reason.length < 3) {
    throw Object.assign(new Error("A settlement correction reason of at least three characters is required."), {
      statusCode: 400,
      code: "SETTLEMENT_CORRECTION_REASON_REQUIRED",
    });
  }
  if (!reversedBy) {
    throw Object.assign(new Error("An authenticated actor is required to correct a settlement journal."), {
      statusCode: 401,
      code: "SETTLEMENT_CORRECTION_ACTOR_REQUIRED",
    });
  }
  const isNcmRemittanceJournal = expectedSourceType === "PAYMENT" &&
    typeof expectedSourceId === "string" &&
    expectedSourceId.startsWith("NCM-REMIT-");
  if (
    !["SUPPLIER_PAYMENT", "CUSTOMER_PAYMENT", "MARKETING_CPA_PAYMENT", "NCM_CARRIER_FEE_ACCRUAL", "NCM_VARIANCE_RESOLUTION"].includes(expectedSourceType) &&
    !isNcmRemittanceJournal
  ) {
    throw Object.assign(new Error("This settlement source does not support this correction workflow."), {
      statusCode: 400,
      code: "SETTLEMENT_CORRECTION_SOURCE_UNSUPPORTED",
    });
  }

  const execute = async (tx) => {
    const original = await tx.journalEntry.findUnique({
      where: { id: journalEntryId },
      include: { lines: true },
    });
    if (!original) {
      throw Object.assign(new Error("The posted settlement journal was not found."), {
        statusCode: 409,
        code: "SETTLEMENT_JOURNAL_NOT_FOUND",
      });
    }
    if (original.sourceType !== expectedSourceType || original.sourceId !== expectedSourceId) {
      throw Object.assign(new Error("The settlement journal does not match the source transaction."), {
        statusCode: 409,
        code: "SETTLEMENT_JOURNAL_SOURCE_MISMATCH",
      });
    }
    if (original.status !== "POSTED") {
      throw Object.assign(new Error("Only a posted, unreversed settlement journal can be corrected."), {
        statusCode: 409,
        code: "SETTLEMENT_JOURNAL_NOT_POSTED",
      });
    }

    const reversal = await postJournalEntry({
      transactionDate: null,
      sourceType: "SETTLEMENT_CORRECTION",
      sourceId: original.id,
      idempotencyKey: `SETTLEMENT_CORRECTION:${original.id}`,
      referenceNumber: `CORR-${original.journalNumber}`,
      description: `Settlement correction of ${original.journalNumber}. Reason: ${reason}`,
      createdBy: reversedBy,
      allowClosedPeriod: true,
      lines: original.lines.map((line) => ({
        accountId: line.accountId,
        debit: line.credit,
        credit: line.debit,
        description: `Settlement correction of ${original.journalNumber}: ${line.description || ""}`,
        customerId: line.customerId,
        customerName: line.customerName,
        supplierId: line.supplierId,
        supplierName: line.supplierName,
        productId: line.productId,
        assetId: line.assetId,
        accountingPartyId: line.accountingPartyId,
        costCenter: line.costCenter,
      })),
      client: tx,
    });

    const changed = await tx.journalEntry.updateMany({
      where: { id: original.id, status: "POSTED" },
      data: {
        status: "REVERSED",
        reversedEntryId: reversal.id,
        reversalReason: reason,
      },
    });
    if (changed.count !== 1) {
      throw Object.assign(new Error("Settlement journal changed during correction; refresh and retry."), {
        statusCode: 409,
        code: "SETTLEMENT_JOURNAL_CONFLICT",
      });
    }

    await recordSystemAudit({
      ...actorContext,
      actorId: reversedBy,
      actorRole: actorContext.actorRole || "ADMIN",
      portalSource: actorContext.portalSource || "ADMIN",
    }, {
      action: "SETTLEMENT_SOURCE_JOURNAL_REVERSED",
      entityType: "JournalEntry",
      entityId: original.id,
      beforeState: { status: original.status },
      afterState: {
        status: "REVERSED",
        reversalEntryId: reversal.id,
        reversalReason: reason,
        sourceType: original.sourceType,
        sourceId: original.sourceId,
      },
    }, { client: tx });

    return reversal;
  };

  return typeof client.$transaction === "function"
    ? client.$transaction(execute, { isolationLevel: "Serializable" })
    : execute(client);
};

/**
 * postSupplierPaymentAccounting - flexible signature
 * Accepts (payable, { amount, fromAccountId }) from financialController
 */
export const postSupplierPaymentAccountingFromPayable = async (payable, opts = {}) => {
  return postSupplierPaymentAccounting({
    payableId: payable.id,
    payeeName: payable.payeeName,
    amount: opts.amount,
  });
};

/**
 * postNcmRemittanceAccounting - double-entry posting when NCM delivers COD funds to Bank/Cash
 * DR 1120 Bank (or 1110 Cash) for Net Liquid Received
 * DR 6430 Delivery & Courier Charges Expense for NCM Carrier Service Fee
 * CR 1170 NCM COD Receivable for Total COD Collected
 */
export const postNcmRemittanceAccounting = async ({
  settlementId,
  codCollected,
  deliveryFeeActual = 0,
  returnRefundOffset = 0,
  actualNetDeposit = null,
  transactionDate = null,
  isCash = false,
  cashAccountCode,
  destinationAccountName = "Bank Account",
  createdBy = "admin",
  ncmPartyId = null,
}, { client = prisma } = {}) => {
  const codDecimal = new Prisma.Decimal(codCollected || 0);
  const feeDecimal = new Prisma.Decimal(deliveryFeeActual || 0);
  const returnRefundOffsetDecimal = new Prisma.Decimal(returnRefundOffset || 0);
  const receivableClearedDecimal = codDecimal.minus(returnRefundOffsetDecimal);
  const expectedNetDecimal = receivableClearedDecimal.minus(feeDecimal);
  const actualNetDecimal = actualNetDeposit === null || actualNetDeposit === undefined
    ? expectedNetDecimal
    : new Prisma.Decimal(String(actualNetDeposit));

  if (
    !codDecimal.isFinite() ||
    codDecimal.lte(0) ||
    !feeDecimal.isFinite() ||
    feeDecimal.isNegative() ||
    !returnRefundOffsetDecimal.isFinite() ||
    returnRefundOffsetDecimal.isNegative() ||
    returnRefundOffsetDecimal.greaterThan(codDecimal)
  ) {
    throw new Error("COD collected amount must be greater than zero for remittance posting.");
  }
  if (expectedNetDecimal.isNegative()) {
    throw new Error("Carrier fee cannot exceed NCM COD collected in a remittance posting.");
  }
  if (!actualNetDecimal.isFinite() || actualNetDecimal.isNegative()) {
    throw new Error("Actual NCM remittance deposit cannot be negative.");
  }

  const lines = [];
  if (actualNetDecimal.greaterThan(0)) {
    lines.push({
      accountCode: cashAccountCode || (isCash ? "1110" : "1120"),
      debit: actualNetDecimal,
      credit: 0,
      description: `NCM COD remittance received into ${destinationAccountName}`,
    });
  }

  if (feeDecimal.greaterThan(0)) {
    lines.push({
      mappingKey: "NCM_CARRIER_PAYABLE",
      debit: feeDecimal,
      credit: 0,
      description: `Clear NCM carrier fee payable from COD remittance`,
      ...(ncmPartyId ? { accountingPartyId: ncmPartyId } : {}),
    });
  }

  const variance = actualNetDecimal.minus(expectedNetDecimal);
  if (variance.isNegative()) {
    lines.push({
      mappingKey: "NCM_COD_RECEIVABLE",
      debit: variance.abs(),
      credit: 0,
      description: "Unpaid NCM settlement variance retained as COD receivable suspense.",
      ...(ncmPartyId ? { accountingPartyId: ncmPartyId } : {}),
    });
  } else if (variance.greaterThan(0)) {
    lines.push({
      mappingKey: "NCM_REMITTANCE_VARIANCE_PAYABLE",
      debit: 0,
      credit: variance,
      description: "NCM remittance overpayment held in suspense pending reconciliation.",
      ...(ncmPartyId ? { accountingPartyId: ncmPartyId } : {}),
    });
  }

  if (receivableClearedDecimal.greaterThan(0)) {
    lines.push({
      mappingKey: "NCM_COD_RECEIVABLE",
      debit: 0,
      credit: receivableClearedDecimal,
      description: `NCM COD collection settled after return-refund offsets`,
      ...(ncmPartyId ? { accountingPartyId: ncmPartyId } : {}),
    });
  }

  return await postJournalEntry({
    transactionDate,
    sourceType: "PAYMENT",
    sourceId: `NCM-REMIT-${settlementId}`,
    idempotencyKey: `NCM_REMITTANCE:${settlementId}`,
    referenceNumber: `NCM-REMIT-${String(settlementId).slice(-6)}`,
    description: `NCM COD remittance settlement of Rs ${actualNetDecimal.toString()}`,
    lines,
    createdBy,
    client,
  });
};
