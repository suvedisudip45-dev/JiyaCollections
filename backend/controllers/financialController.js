import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import {
  postFixedAssetPurchaseAccounting,
  postShareIssuanceAccounting,
  postSupplierPaymentAccounting,
  postCustomerPaymentAccounting,
  postTreasuryMovementAccounting,
  postDirectExpenseAccounting,
} from "../services/accountingPostingEngine.js";
import {
  allocatePaymentToDocuments,
  createAccountingDocument,
} from "../services/accountingSubledgerService.js";
import { ensureCustomerReturnAccountingForSettlement } from "../services/customerRefundAccountingService.js";
import { requestAccountingActionApproval } from "../services/accountingActionApprovalService.js";
import {
  buildFixedAssetDepreciationProposal,
  getFixedAssetDepreciationPreview as buildFixedAssetDepreciationPreview,
  runFixedAssetDepreciationBatch,
} from "../services/fixedAssetDepreciationService.js";
import {
  calculatePostedProfitability,
  calculateFinancialDashboardRevenue,
  calculateFinancialDashboardProductCosts,
  calculateInventoryValuationAtCost,
  calculateManufacturerLogisticsExpenseDetails,
} from "../services/financialDashboardCosting.js";
import { loadPlatformInventoryValuationSources } from "../services/inventoryValuationSourceService.js";
import { getPostedFinanceSnapshot } from "../services/accountingReportingService.js";
import { getDeliveryAccountingOutboxStatus } from "../services/accountingOutboxService.js";
import {
  calculateCorporateIncomeTaxProjection,
  getCorporateTaxPolicyForDate,
} from "../services/corporateIncomeTaxService.js";
import {
  confirmAdminDistributorSettlement,
  failAdminDistributorSettlement,
  initiateAdminDistributorSettlement,
} from "../services/distributorFinanceService.js";
import {
  assertCustomerRefundPayoutHasNoAdjustments,
  assertIndependentPayoutReviewer,
  confirmFinancialPayout,
  failFinancialPayout,
  initiateFinancialPayout,
} from "../services/financialPayoutService.js";
import { finalizeMarketingCpaPayablePayout } from "../services/marketingCpaSettlementService.js";
import { recordSystemAudit } from "../services/auditService.js";
import { requireExternalPaymentReference } from "../utils/externalPaymentReference.js";
import { allocateManufacturerPaymentToDocuments } from "../services/manufacturerSettlementService.js";
import { recordLoanDisbursement } from "../services/loanAccountingService.js";
import { recordPeerShareTransfer } from "../services/peerShareTransferService.js";
import { calculatePrimaryShareIssuance } from "../services/shareIssuanceMath.js";
import { buildProfitDistributionEstimate } from "../services/profitDistributionEstimateService.js";
import {
  normalizeStockReturnExpenseReference,
  validateTreasuryPayoutAccount,
} from "../services/treasuryAccountingService.js";
import { getPagination, paginatedResponse } from "../utils/pagination.js";
import {
  accountingDecimal,
  addDecimals,
  compareDecimals,
  multiplyDecimals,
  parseNprAmountString,
  quantizeNprAmount,
  subtractDecimals,
  serializeAccountingDecimal,
  serializeAccountingValue,
} from "../services/accountingDecimal.js";
import { pricingSnapshotAmounts } from "../services/checkoutPricingService.js";
import {
  applyReceivableCollection,
  classifyReceivableCollectionReplay,
  parseReceivableCollectionAmounts,
  readCollectionHistory,
} from "../services/receivableCollectionService.js";
import {
  buildExpenseLinkedPayableReport,
  isExpenseLinkedPayable,
} from "../services/expensePayableReportingService.js";
import {
  calculateManufacturerDirectReceivableBalance,
  calculateManufacturerDirectReceivableTotal,
  buildNonExpensePartyReport,
  summarizePayablesAndReceivables,
} from "../services/nonExpensePartyReportingService.js";
import {
  buildAllManufacturersSummary,
  buildSingleManufacturerSummary,
  serializeManufacturerSummaryTransactions,
} from "../services/manufacturerSummaryReportingService.js";
import {
  getConfiguredNepaliDateRange,
  getConfiguredNepaliFiscalPeriod,
  getConfiguredNepaliMonthRange,
  getKathmanduDateRange,
  resolveCalendarDateInput,
  resolveCalendarDateRangeInput,
} from "../services/nepaliFiscalCalendar.js";

const getFinancialDateRange = async (query = {}) => {
  if (query.calendar && String(query.calendar).trim().toUpperCase() !== "BS") {
    const error = new Error("Financial report dates must use the BS calendar.");
    error.statusCode = 400;
    error.code = "INVALID_CALENDAR";
    throw error;
  }
  if (query.startDate || query.endDate) {
    return getConfiguredNepaliDateRange(query.startDate, query.endDate);
  }
  if (query.month) {
    const match = /^(\d{4})-(\d{2})$/.exec(query.month);
    if (!match) {
      const error = new Error("month must be in BS YYYY-MM format.");
      error.statusCode = 400;
      error.code = "INVALID_MONTH";
      throw error;
    }
    return getConfiguredNepaliMonthRange(Number(match[1]), Number(match[2]));
  }

  const { periodStart, periodEnd } = await getConfiguredNepaliFiscalPeriod(new Date());
  return {
    startDate: periodStart,
    endDate: new Date(Math.min(periodEnd.getTime(), Date.now())),
  };
};

const getPostedManufacturerPayable = async (manufacturerId, manufacturerName) => {
  const payableAccount = await prisma.account.findUnique({
    where: { accountCode: "2160" },
    select: { id: true },
  });

  if (!payableAccount) return { recognized: "0", paid: "0", outstanding: "0" };

  const lines = await prisma.journalLine.findMany({
    where: { accountId: payableAccount.id },
    select: {
      debit: true,
      credit: true,
      supplierId: true,
      supplierName: true,
      accountingParty: { select: { partyType: true, sourceEntityId: true } },
      journalEntry: { select: { sourceType: true, sourceId: true } },
    },
  });

  let recognized = accountingDecimal("0");
  let paid = accountingDecimal("0");
  const normalizedName = String(manufacturerName || "").trim().toLowerCase();
  const isManufacturerLine = (line) =>
    line.supplierId === manufacturerId ||
    (line.accountingParty?.partyType === "MANUFACTURER" && line.accountingParty.sourceEntityId === manufacturerId) ||
    String(line.supplierName || "").trim().toLowerCase() === normalizedName;

  for (const line of lines) {
    const sourceType = line.journalEntry?.sourceType;

    if (["MANUFACTURER_PRODUCTION", "MANUFACTURER_LOGISTICS", "DELIVERY_SALE", "DELIVERY_RETURN"].includes(sourceType) && isManufacturerLine(line)) {
      recognized = addDecimals(
        recognized,
        subtractDecimals(line.credit || "0", line.debit || "0"),
      );
    }

    if (sourceType === "SUPPLIER_PAYMENT" && (
      isManufacturerLine(line) ||
      line.journalEntry?.sourceId === `MFG-COGS-${manufacturerId}`
    )) {
      paid = addDecimals(
        paid,
        subtractDecimals(line.debit || "0", line.credit || "0"),
      );
    }
  }

  const outstanding = compareDecimals(recognized, paid) > 0
    ? subtractDecimals(recognized, paid)
    : accountingDecimal("0");
  return {
    recognized: serializeAccountingDecimal(recognized),
    paid: serializeAccountingDecimal(paid),
    outstanding: serializeAccountingDecimal(outstanding),
  };
};

const getPlatformInventoryValuation = async (products) => {
  const { balances, layerBalances } = await loadPlatformInventoryValuationSources(prisma);
  return calculateInventoryValuationAtCost({ balances, ledgerEntries: layerBalances, products });
};

const getCorporateTaxContext = (query = {}) => {
  const fields = ["userId", "taxpayerId", "taxpayerType", "province", "district", "locationId"];
  return fields.reduce((context, field) => {
    const value = typeof query[field] === "string" ? query[field].trim() : "";
    if (value) context[field] = value;
    return context;
  }, {});
};

// Helper to get current Year-Month
const getCurrentYearMonth = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
};

const parseOrderItems = (items) => {
  if (!items) return [];
  if (Array.isArray(items)) return items;
  if (typeof items === "string") {
    try {
      const parsed = JSON.parse(items);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};

const getKathmanduDateOnly = (value) => {
  const text = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    const error = new Error("Custom report dates must be valid dates.");
    error.statusCode = 400;
    error.code = "INVALID_AD_DATE";
    throw error;
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type) => parts.find((entry) => entry.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
};

const shiftDateOnly = (dateOnly, days) => {
  const date = new Date(`${dateOnly}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const getDateWindow = (query) => {
  const rawRange = String(query?.range || "month").toLowerCase();
  const today = getKathmanduDateOnly(new Date());
  const [year, month] = today.split("-").map(Number);
  const firstOfCurrentMonth = `${year}-${String(month).padStart(2, "0")}-01`;
  let startDate = firstOfCurrentMonth;
  const firstOfNextMonth = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
  let endDate = shiftDateOnly(firstOfNextMonth, -1);

  if (rawRange === "day") {
    startDate = today;
    endDate = today;
  } else if (rawRange === "week") {
    startDate = shiftDateOnly(today, -6);
    endDate = today;
  } else if (rawRange === "quarter") {
    const quarterStart = new Date(Date.UTC(year, month - 3, 1));
    startDate = quarterStart.toISOString().slice(0, 10);
    const nextMonth = new Date(Date.UTC(year, month, 1));
    endDate = shiftDateOnly(nextMonth.toISOString().slice(0, 10), -1);
  } else if (rawRange === "year") {
    startDate = `${year}-01-01`;
    endDate = `${year}-12-31`;
  } else if (rawRange === "custom") {
    startDate = query?.startDate ? getKathmanduDateOnly(query.startDate) : firstOfCurrentMonth;
    endDate = query?.endDate ? getKathmanduDateOnly(query.endDate) : today;
  }

  const { startDate: start, endDateExclusive } = getKathmanduDateRange(startDate, endDate);
  const end = new Date(endDateExclusive.getTime() - 1);

  return {
    start,
    end,
    endExclusive: endDateExclusive,
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  };
};

export const getManufacturerFinancialSummary = async (req, res) => {
  try {
    const manufactureIdFromToken = req.manufacturerId;
    const manufacturerId = manufactureIdFromToken || req.query?.manufacturerId || req.body?.manufacturerId;

    const { start, end, endExclusive } = getDateWindow(req.query);
    const startTs = BigInt(start.getTime());
    const endExclusiveTs = BigInt(endExclusive.getTime());

    if (manufacturerId) {
      // 1. Single Manufacturer Scope (Manufacturer portal or Admin scoped filter)
      const [
        orders,
        manufacturer,
        inventoryRows,
        allProducts,
        mfgTransactions,
        allDirectOrders,
        directReceivableRecord,
      ] = await Promise.all([
        prisma.order.findMany({
          where: {
            manufacturerId,
            date: { gte: startTs, lt: endExclusiveTs },
          },
          orderBy: { date: "desc" },
        }),
        prisma.manufacturer.findUnique({
          where: { id: manufacturerId },
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            city: true,
          },
        }),
        prisma.manufacturerInventory.findMany({
          where: { manufacturerId },
          select: { productId: true, agreedCostPrice: true, proposedCostPrice: true },
        }),
        prisma.product.findMany({
          select: { id: true, costPrice: true },
        }),
        prisma.cashTransaction.findMany({
          where: {
            OR: [
              { referenceId: manufacturerId },
              { partyName: manufacturerId },
            ],
            category: { in: ["SUPPLIER_PAYMENT", "SALES", "EXPENSE", "COD_REMITTANCE"] },
            date: { gte: start, lt: endExclusive },
          },
          include: {
            fromAccount: { select: { accountName: true, accountType: true } },
            toAccount: { select: { accountName: true, accountType: true } },
          },
          orderBy: { date: "desc" },
        }),
        prisma.order.findMany({
          where: {
            manufacturerId,
            status: { notIn: ["Cancelled"] },
            orderType: "DIRECT_MANUFACTURER",
            directOrderType: { in: ["PHONE_ORDER", "HUB_VISIT"] },
          },
        }),
        prisma.accountReceivable.findFirst({
          where: {
            referenceType: "MANUFACTURER_DIRECT",
            referenceId: manufacturerId,
          },
          select: { receivedAmount: true },
        }),
      ]);

      const currentDirectReceivable = calculateManufacturerDirectReceivableBalance({
        manufacturerId,
        orders: allDirectOrders,
        products: allProducts,
        manufacturerInventories: inventoryRows,
        receivedAmount: directReceivableRecord?.receivedAmount ?? "0",
      }).outstanding;

      const payableAccount = await prisma.account.findUnique({
        where: { accountCode: "2160" },
        select: { id: true },
      });
      const postedPayableLines = payableAccount
        ? await prisma.journalLine.findMany({
          where: { accountId: payableAccount.id },
          select: {
            debit: true,
            credit: true,
            supplierId: true,
            supplierName: true,
            accountingParty: { select: { partyType: true, sourceEntityId: true } },
            journalEntry: { select: { sourceType: true, sourceId: true } },
          },
        })
        : [];
      const manufacturerReport = buildSingleManufacturerSummary({
        manufacturerId,
        manufacturer,
        orders,
        inventoryRows,
        products: allProducts,
        transactions: mfgTransactions,
        postedPayableLines,
        isAdminView: req.auth?.role === "ADMIN",
        currentDirectReceivable,
      });

      return res.json({
        success: true,
        range: req.query?.range || "month",
        startDate: start.toISOString(),
        endDate: end.toISOString(),
        data: manufacturerReport,
      });
    }

    // 2. Aggregate / System-wide Scope for Admin (All Manufacturers)
    const [orders, manufacturers, inventoryRows, allProducts, supplierPayments, apRecords] = await Promise.all([
      prisma.order.findMany({
        where: {
          date: { gte: startTs, lt: endExclusiveTs },
        },
        orderBy: { date: "desc" },
      }),
      prisma.manufacturer.findMany({
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          city: true,
          isActive: true,
        },
        orderBy: { name: "asc" },
      }),
      prisma.manufacturerInventory.findMany({
        select: { manufacturerId: true, productId: true, agreedCostPrice: true, proposedCostPrice: true },
      }),
      prisma.product.findMany({
        select: { id: true, costPrice: true },
      }),
      prisma.cashTransaction.findMany({
        where: { category: { in: ["SUPPLIER_PAYMENT", "SALES", "COD_REMITTANCE", "EXPENSE"] } },
        include: {
          fromAccount: { select: { accountName: true, accountType: true } },
          toAccount: { select: { accountName: true, accountType: true } },
        },
        orderBy: { date: "desc" },
        take: 50,
      }),
      prisma.accountPayable.findMany({
        where: { referenceType: "MANUFACTURER_COGS" },
        select: { referenceId: true, paidAmount: true },
      }),
    ]);

    const manufacturerIds = manufacturers.map(({ id }) => id);
    const [allDirectOrders, directReceivableRecords] = await Promise.all([
      prisma.order.findMany({
        where: {
          status: { notIn: ["Cancelled"] },
          orderType: "DIRECT_MANUFACTURER",
          directOrderType: { in: ["PHONE_ORDER", "HUB_VISIT"] },
        },
      }),
      manufacturerIds.length
        ? prisma.accountReceivable.findMany({
          where: {
            referenceType: "MANUFACTURER_DIRECT",
            referenceId: { in: manufacturerIds },
          },
          orderBy: { createdAt: "asc" },
          select: { referenceId: true, receivedAmount: true },
        })
        : Promise.resolve([]),
    ]);
    const directReceivableByManufacturer = new Map();
    for (const record of directReceivableRecords) {
      if (!directReceivableByManufacturer.has(record.referenceId)) {
        directReceivableByManufacturer.set(record.referenceId, record.receivedAmount);
      }
    }
    const currentReceivableByManufacturer = new Map();
    for (const manufacturer of manufacturers) {
      const directReceivable = calculateManufacturerDirectReceivableBalance({
        manufacturerId: manufacturer.id,
        orders: allDirectOrders,
        products: allProducts,
        manufacturerInventories: inventoryRows,
        receivedAmount: directReceivableByManufacturer.get(manufacturer.id) ?? "0",
      });
      currentReceivableByManufacturer.set(
        manufacturer.id,
        directReceivable.outstanding,
      );
    }

    const payableAccount = await prisma.account.findUnique({ where: { accountCode: "2160" }, select: { id: true } });
    const payableLines = payableAccount
      ? await prisma.journalLine.findMany({
        where: { accountId: payableAccount.id },
        select: {
          debit: true,
          credit: true,
          supplierId: true,
          supplierName: true,
          accountingParty: { select: { partyType: true, sourceEntityId: true } },
          journalEntry: { select: { sourceType: true, sourceId: true } },
        },
      })
      : [];

    const report = buildAllManufacturersSummary({
      orders,
      manufacturers,
      inventoryRows,
      products: allProducts,
      supplierPayments,
      apRecords,
      postedPayableLines: payableLines,
      currentReceivableByManufacturer,
    });

    return res.json({
      success: true,
      range: req.query?.range || "month",
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      data: {
        ...report,
        transactions: serializeManufacturerSummaryTransactions(supplierPayments),
      },
    });
  } catch (error) {
    console.error("getManufacturerFinancialSummary error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to load manufacturer financial summary.",
      ...(error.code ? { code: error.code } : {}),
    });
  }
};



// ==========================================
// 1. EXECUTIVE FINANCIAL ANALYTICS & DASHBOARD
// ==========================================
export const getFinancialAnalyticsDashboard = async (req, res) => {
  try {
    const { startDate, endDate } = await getFinancialDateRange(req.query);
    const requestedPeriod = req.query.month || `${req.query.startDate || startDate.toISOString()} – ${req.query.endDate || endDate.toISOString()}`;
    const startTimestamp = BigInt(startDate.getTime());
    const endTimestamp = BigInt(endDate.getTime());
    const [postedAccounting, accountingPostingStatus] = await Promise.all([
      getPostedFinanceSnapshot({ startDate, endDate }),
      getDeliveryAccountingOutboxStatus(),
    ]);

    // Fetch all financial data in parallel
    const [
      orders,
      products,
      operatingExpensesList,
      accounts,
      fixedAssets,
      partners,
      liabilities,
      customerReturns,
      supplierReturns,
      payables,
      receivables,
      localLogisticsShipments,
      ncmFreightBills,
    ] = await Promise.all([
      prisma.order.findMany({
        where: {
          date: { gte: startTimestamp, lte: endTimestamp },
          status: { notIn: ["Cancelled"] },
        },
      }),
      prisma.product.findMany(),
      prisma.operatingExpense.findMany({
        where: {
          date: { gte: startDate, lte: endDate },
        },
      }),
      prisma.financialAccount.findMany({ where: { status: "ACTIVE" } }),
      prisma.fixedAsset.findMany(),
      prisma.partnerEquity.findMany({ where: { status: "ACTIVE" } }),
      prisma.investorLiability.findMany({ where: { status: "ACTIVE" } }),
      prisma.customerReturn.findMany({
        where: {
          returnDate: { gte: startDate, lte: endDate },
          refundStatus: "COMPLETED",
        },
      }),
      prisma.supplierReturn.findMany({
        where: {
          returnDate: { gte: startDate, lte: endDate },
          status: "COMPLETED",
        },
      }),
      prisma.accountPayable.findMany({
        where: { status: { in: ["UNPAID", "PARTIALLY_PAID"] } },
      }),
      prisma.accountReceivable.findMany({
        where: { status: { in: ["UNPAID", "PARTIALLY_RECEIVED"] } },
      }),
      prisma.stockTransferShipment.findMany({
        where: {
          bookingMode: "MANUAL",
          freightCharge: { gt: 0 },
          dispatchedAt: { gte: startDate, lte: endDate },
        },
        select: {
          id: true,
          stockTransferId: true,
          bookingMode: true,
          deliveryPartner: true,
          trackingNumber: true,
          externalReference: true,
          freightCharge: true,
          freightSettlementStatus: true,
          freightPaidAmount: true,
          dispatchedAt: true,
          stockTransfer: {
            select: {
              id: true,
              manufacturer: { select: { name: true } },
              distributor: { select: { name: true } },
            },
          },
        },
      }),
      prisma.accountingDocument.findMany({
        where: {
          sourceType: "ADMIN_STOCK_TRANSFER_NCM_FREIGHT",
          side: "PAYABLE",
          documentType: "BILL",
          issueDate: { gte: startDate, lte: endDate },
        },
        select: { sourceId: true, originalAmount: true, issueDate: true },
      }),
    ]);
    const ncmFreightShipmentIds = [...new Set(ncmFreightBills.map((bill) => bill.sourceId).filter(Boolean))];
    const ncmFreightShipments = ncmFreightShipmentIds.length
      ? await prisma.stockTransferShipment.findMany({
        where: { id: { in: ncmFreightShipmentIds } },
        select: {
          id: true,
          stockTransferId: true,
          trackingNumber: true,
          externalReference: true,
          freightSettlementStatus: true,
          freightPaidAmount: true,
          stockTransfer: {
            select: {
              id: true,
              manufacturer: { select: { name: true } },
              distributor: { select: { name: true } },
            },
          },
        },
      })
      : [];
    const ncmFreightShipmentsById = new Map(ncmFreightShipments.map((shipment) => [shipment.id, shipment]));
    const confirmedNcmFreightShipments = ncmFreightBills.map((bill) => {
      const shipment = ncmFreightShipmentsById.get(bill.sourceId) || {};
      return {
        ...shipment,
        id: bill.sourceId,
        bookingMode: "NCM",
        accountingSource: "ADMIN_STOCK_TRANSFER_NCM_FREIGHT",
        freightCharge: bill.originalAmount,
        dispatchedAt: bill.issueDate,
        deliveryPartner: "Nepal Can Move (NCM)",
        freightSettlementStatus: shipment.freightSettlementStatus || "PENDING_ADMIN_SETTLEMENT",
        freightPaidAmount: shipment.freightPaidAmount || 0,
      };
    });

    const orderedProductIds = [...new Set(orders.flatMap((order) =>
      parseOrderItems(order.items)
        .map((item) => item.productId || item._id || item.id)
        .filter(Boolean)
    ))];
    const [productionCostLayers, approvedManufacturerInventories] = orderedProductIds.length
      ? await Promise.all([
        prisma.manufacturerInventoryCostLayer.findMany({
          where: { productId: { in: orderedProductIds }, createdAt: { lte: endDate } },
          select: {
            id: true,
            productionRequestId: true,
            productId: true,
            producedQuantity: true,
            unitCogs: true,
            unitDeliveryCost: true,
            productionRequest: {
              select: {
                approvedUnitCogs: true,
                approvedDeliveryCost: true,
              },
            },
          },
        }),
        prisma.manufacturerInventory.findMany({
          where: {
            productId: { in: orderedProductIds },
            priceStatus: "APPROVED",
            agreedCostPrice: { not: null },
          },
          select: {
            productId: true,
            quantity: true,
            agreedCostPrice: true,
            priceStatus: true,
          },
        }),
      ])
      : [[], []];

    // Keep operational order totals separate from the posted-ledger revenue and VAT basis.
    const productCosts = calculateFinancialDashboardProductCosts({
      orders,
      costLayers: productionCostLayers,
      manufacturerInventories: approvedManufacturerInventories,
      products,
    });
    const localLogisticsExpenses = calculateManufacturerLogisticsExpenseDetails({
      shipments: [...localLogisticsShipments, ...confirmedNcmFreightShipments],
    });
    const periodDirectCOGS = productCosts.directCOGS;
    const deliveryAndOtherOverheads = localLogisticsExpenses.total;
    const unitsSoldPeriod = productCosts.unitsSold;
    const operatingExpenseDetails = operatingExpensesList.map((expense) => ({
      id: expense.id,
      date: expense.date,
      title: expense.title,
      category: (expense.category || "MISCELLANEOUS").toUpperCase(),
      amount: Number(expense.amount || 0),
      vendorName: expense.vendorName || null,
      invoiceNumber: expense.invoiceNumber || null,
      paymentStatus: expense.paymentStatus || null,
      notes: expense.notes || null,
    }));
    const marketingExpenseDetails = operatingExpenseDetails.filter((expense) => expense.category === "MARKETING");
    const fixedExpenseDetails = operatingExpenseDetails.filter((expense) => expense.category !== "MARKETING");

    // Customer Returns adjustments in period
    const taxableRevenue = Number(postedAccounting.incomeStatement.netRevenue || 0);
    const outputVatCollected = Number(postedAccounting.vat.outputVat || 0);

    const recognizedProductCOGS = periodDirectCOGS;
    const {
      grossRevenueIncVat: grossPeriodRevenueIncVat,
      customerRefunds: totalCustomerRefunds,
      netRevenueIncVat,
    } = calculateFinancialDashboardRevenue({ orders, customerReturns });

    // Categorized Operating Expenses
    let marketingSpend = 0;
    let officeRent = 0;
    let electricity = 0;
    let salaries = 0;
    let utilities = 0;
    let miscExpenses = 0;
    let maintenance = 0;
    let softwareTools = 0;
    let operatingExpenseVatClaimable = 0;

    operatingExpensesList.forEach((exp) => {
      const amt = Number(exp.amount || 0);
      const vat = Number(exp.vatAmount || 0);
      const cat = (exp.category || "MISCELLANEOUS").toUpperCase();

      if (cat === "MARKETING") marketingSpend += amt;
      else if (cat === "RENT") officeRent += amt;
      else if (cat === "ELECTRICITY") electricity += amt;
      else if (cat === "SALARIES") salaries += amt;
      else if (cat === "UTILITIES") utilities += amt;
      else if (cat === "MAINTENANCE") maintenance += amt;
      else miscExpenses += amt;

      if (exp.purchaseVatStatus === "VERIFIED") {
        operatingExpenseVatClaimable += vat;
      }
    });

    const totalFixedOverheads = officeRent + electricity + utilities + salaries + miscExpenses + maintenance;
    const totalOperatingExpenses = totalFixedOverheads + marketingSpend + deliveryAndOtherOverheads;
    const totalVariableCosts = recognizedProductCOGS + deliveryAndOtherOverheads + marketingSpend;

    const depreciationEstimate = buildFixedAssetDepreciationProposal({
      assets: fixedAssets,
      periodName: requestedPeriod,
      periodStart: startDate,
      periodEnd: endDate,
      transactionDate: endDate,
    });
    const monthlyDepreciation = depreciationEstimate.financialDepreciationTotal;
    let damagedAssetLoss = 0;
    fixedAssets.forEach((asset) => {
      if (asset.status === "DAMAGED" || asset.status === "WRITTEN_OFF") {
        damagedAssetLoss += Number(asset.scrapLossAmount || asset.currentBookValue || 0);
      }
    });

    const profitability = calculatePostedProfitability(postedAccounting);
    const {
      grossProfit,
      grossProfitMargin,
      operatingProfitEBITDA,
      netProfitBeforeTax,
      netProfitMargin,
    } = profitability;

    // Break-even Analysis (BEP)
    const totalContributionMargin = Math.max(0, taxableRevenue - totalVariableCosts);
    const contributionMarginRatio = taxableRevenue > 0 ? (totalContributionMargin / taxableRevenue) : 0.4;
    const breakEvenRevenue = contributionMarginRatio > 0 ? Number((totalFixedOverheads / contributionMarginRatio).toFixed(2)) : 0;
    const avgRevenuePerUnit = unitsSoldPeriod > 0 ? (taxableRevenue / unitsSoldPeriod) : 1000;
    const avgVariableCostPerUnit = unitsSoldPeriod > 0 ? (totalVariableCosts / unitsSoldPeriod) : 600;
    const unitContributionMargin = Math.max(1, avgRevenuePerUnit - avgVariableCostPerUnit);
    const breakEvenUnits = Math.ceil(totalFixedOverheads / unitContributionMargin);

    // Live Assets & Liquid Cash Aggregates
    const totalLiquidCash = accounts.reduce((acc, a) => acc + Number(a.currentBalance || 0), 0);
    const totalFixedAssetBookValue = fixedAssets
      .filter((a) => a.status === "ACTIVE")
      .reduce((acc, a) => acc + Number(a.currentBookValue || 0), 0);
    
    // Value current platform-owned stock at its production cost where tracked.
    const inventoryValuationCost = await getPlatformInventoryValuation(products);

    // Outstanding Accounts Receivable (Money owed to business)
    const totalOutstandingReceivables = receivables.reduce((acc, r) => acc + Number(r.remainingBalance || 0), 0);

    // Total Live Assets = Liquid Cash + Accounts Receivable + Inventory + Net Fixed Assets
    const totalLiveAssets = Number((totalLiquidCash + totalOutstandingReceivables + inventoryValuationCost + totalFixedAssetBookValue).toFixed(2));

    // Outstanding Liabilities = Investor/Loans Debt + Accounts Payable (Money business owes)
    const totalOutstandingLoans = liabilities.reduce((acc, l) => acc + Number(l.outstandingBalance || 0), 0);
    const totalAccountsPayable = payables.reduce((acc, p) => acc + Number(p.remainingBalance || 0), 0);
    const totalOutstandingLiabilities = Number((totalOutstandingLoans + totalAccountsPayable).toFixed(2));

    // Working Capital = Current Assets (Cash + A/R + Inventory) - Current Liabilities (A/P + Short-term Debt)
    const currentAssets = Number((totalLiquidCash + totalOutstandingReceivables + inventoryValuationCost).toFixed(2));
    const currentLiabilities = totalOutstandingLiabilities;
    const netWorkingCapital = Number((currentAssets - currentLiabilities).toFixed(2));

    // Partner Equity
    const totalPartnerCapital = partners.reduce((acc, p) => acc + Number(p.currentCapital || 0), 0);
    const netBusinessEquity = Number((totalLiveAssets - totalOutstandingLiabilities).toFixed(2));

    // Return on Investment (ROI)
    const totalInvestedCapital = Math.max(10000, totalPartnerCapital + totalOutstandingLiabilities);
    const annualizedNetProfit = netProfitBeforeTax * 12;
    const roiPercentage = Number(((annualizedNetProfit / totalInvestedCapital) * 100).toFixed(1));

    // Solvency / Health Score (0 - 100)
    let healthScore = 75;
    if (netProfitMargin >= 20) healthScore += 15;
    else if (netProfitMargin < 0) healthScore -= 25;
    if (totalLiquidCash >= totalAccountsPayable) healthScore += 10;
    else healthScore -= 10;
    if (totalOutstandingLiabilities > totalLiveAssets * 0.7) healthScore -= 15;
    healthScore = Math.max(10, Math.min(100, healthScore));

    res.json({
      success: true,
      data: {
        activeMonth: requestedPeriod,
        dateRange: { start: startDate.toISOString(), end: endDate.toISOString() },
        postedAccounting,
        accountingPostingStatus,
        revenue: {
          grossRevenueIncVat: grossPeriodRevenueIncVat,
          customerRefunds: totalCustomerRefunds,
          netRevenueIncVat,
          taxableRevenue,
          outputVatCollected,
          unitsSold: unitsSoldPeriod,
        },
        costsAndExpenses: {
          directCOGS: periodDirectCOGS,
          directCOGSBasis: "OPERATIONAL_COST_LAYER_ESTIMATE",
          reportedCOGS: Number(postedAccounting.incomeStatement.totalCogs || 0),
          deliveryAndOtherOverheads,
          details: {
            productCOGS: productCosts.details.productCOGS,
            deliveryAndOtherOverheads: localLogisticsExpenses.details,
            fixedOverheads: fixedExpenseDetails,
            marketingSpend: marketingExpenseDetails,
          },
          fixedOverheads: totalFixedOverheads,
          marketingSpend,
          salaries,
          officeRent,
          utilities,
          softwareTools,
          miscExpenses,
          packagingExpense: 0,
          totalOperatingExpenses,
          monthlyDepreciation,
          damagedAssetLoss,
        },
        profitability: {
          basis: profitability.basis,
          grossProfit,
          grossProfitMargin,
          operatingProfitEBITDA,
          netProfitBeforeTax,
          netProfitMargin,
        },
        breakEven: {
          breakEvenRevenue,
          breakEvenUnits,
          contributionMarginRatio: Number((contributionMarginRatio * 100).toFixed(1)),
          fixedCosts: totalFixedOverheads,
          currentRevenuePacingPercent: breakEvenRevenue > 0 ? Number(((taxableRevenue / breakEvenRevenue) * 100).toFixed(1)) : 100,
        },
        balanceSheetSnapshot: {
          liquidCash: totalLiquidCash,
          accountsReceivable: totalOutstandingReceivables,
          inventoryValuation: inventoryValuationCost,
          fixedAssetsBookValue: totalFixedAssetBookValue,
          totalAssets: totalLiveAssets,
          accountsPayable: totalAccountsPayable,
          loansAndFinancing: totalOutstandingLoans,
          totalLiabilities: totalOutstandingLiabilities,
          netWorkingCapital,
          netEquity: netBusinessEquity,
          totalPartnerCapital,
        },
        analytics: {
          roiPercentage,
          totalInvestedCapital,
          healthScore,
          currency: "Rs ",
        },
      },
    });
  } catch (error) {
    console.error("Financial Analytics Dashboard Error:", error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message, code: error.code });
  }
};

// ==========================================
// 2. TREASURY & LIQUID CASH MANAGEMENT
// ==========================================
export const getTreasuryAccounts = async (req, res) => {
  try {
    const accounts = await prisma.financialAccount.findMany({
      include: {
        inflows: { take: 10, orderBy: { date: "desc" } },
        outflows: { take: 10, orderBy: { date: "desc" } },
      },
      orderBy: { createdAt: "asc" },
    });

    res.json({ success: true, accounts });
  } catch (error) {
    console.error("Get Treasury Accounts Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const createTreasuryAccount = async (req, res) => {
  try {
    const { accountName, accountType, accountNumber, bankName, initialBalance } = req.body;
    if (!accountName) {
      return res.json({ success: false, message: "Account Name is required" });
    }

    const created = await prisma.financialAccount.create({
      data: {
        accountName: accountName.trim(),
        accountType: accountType || "BANK",
        accountNumber: accountNumber || "",
        bankName: bankName || "",
        currentBalance: Number(initialBalance || 0),
      },
    });

    if (Number(initialBalance || 0) > 0) {
      await prisma.cashTransaction.create({
        data: {
          amount: Number(initialBalance),
          type: "INFLOW",
          toAccountId: created.id,
          category: "CAPITAL_INJECTION",
          description: `Opening Balance for ${created.accountName}`,
        },
      });
    }

    res.json({ success: true, message: "Account created successfully", account: created });
  } catch (error) {
    console.error("Create Treasury Account Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const recordCashTransfer = async (req, res) => {
  try {
    const {
      fromAccountId,
      toAccountId,
      amount,
      category,
      description,
      type,
      partyName,
      payeeName,
      invoiceNumber,
      stockReturnId,
    } = req.body;
    const transferAmount = Number(amount);
    if (!Number.isFinite(transferAmount) || transferAmount <= 0 ||
        Math.abs(transferAmount * 100 - Math.round(transferAmount * 100)) > 0.000001) {
      return res.status(400).json({ success: false, message: "Enter a positive transaction amount with no more than two decimal places." });
    }

    const normalizedType = String(type || "").toUpperCase();
    const normalizedCategory = String(category || "").toUpperCase();
    if (!["TRANSFER", "INFLOW", "OUTFLOW"].includes(normalizedType)) {
      return res.status(400).json({ success: false, message: "Select a supported Treasury transaction type." });
    }
    if (normalizedType === "TRANSFER" && (!fromAccountId || !toAccountId || fromAccountId === toAccountId)) {
      return res.status(400).json({ success: false, message: "Select different source and destination Treasury accounts." });
    }
    if (normalizedType === "INFLOW" && (!toAccountId || normalizedCategory !== "MISC_INFLOW")) {
      return res.status(400).json({ success: false, message: "Only mapped, non-sales other-income receipts are supported here." });
    }
    if (normalizedType === "OUTFLOW" && (!fromAccountId || !["EXPENSE", "DRAWINGS"].includes(normalizedCategory))) {
      return res.status(400).json({ success: false, message: "Only direct operating expenses and drawings are supported here." });
    }

    const finalPartyName = String(partyName || payeeName || "").trim();
    const finalDescription = String(description || "").trim();
    const finalInvoiceNumber = String(invoiceNumber || "").trim();
    let normalizedStockReturnId = null;
    if (normalizedType === "OUTFLOW" && normalizedCategory === "EXPENSE") {
      normalizedStockReturnId = normalizeStockReturnExpenseReference({
        type: normalizedType,
        category: normalizedCategory,
        stockReturnId,
      });
    } else if (stockReturnId) {
      return res.status(400).json({ success: false, message: "A stock return reference is valid only for a direct expense." });
    }

    const rawIdempotencyKey = String(req.get?.("Idempotency-Key") || req.body?.idempotencyKey || "").trim();
    if (!/^[A-Za-z0-9._:-]{1,140}$/.test(rawIdempotencyKey)) {
      return res.status(400).json({ success: false, message: "A valid Idempotency-Key is required." });
    }
    const requestHash = createHash("sha256").update(rawIdempotencyKey).digest("hex");
    const sourceId = `TREASURY-${requestHash.slice(0, 32)}`;
    const idempotencyKey = `TREASURY_MOVEMENT:${requestHash}`;
    const payloadHash = createHash("sha256").update(JSON.stringify({
      type: normalizedType,
      category: normalizedType === "TRANSFER" ? "INTERNAL_TRANSFER" : normalizedCategory,
      amount: transferAmount,
      fromAccountId: fromAccountId || null,
      toAccountId: toAccountId || null,
      partyName: finalPartyName,
      invoiceNumber: finalInvoiceNumber,
      description: finalDescription,
      stockReturnId: normalizedStockReturnId,
    })).digest("hex");

    const outcome = await prisma.$transaction(async (tx) => {
      const existingEntry = await tx.journalEntry.findUnique({ where: { idempotencyKey } });
      if (existingEntry) {
        if (existingEntry.status !== "POSTED") {
          const error = new Error("A non-posted Treasury journal exists for this request. Finance review is required.");
          error.statusCode = 409;
          error.code = "TREASURY_JOURNAL_CONFLICT";
          throw error;
        }
        if (existingEntry.sourceId !== sourceId || existingEntry.referenceNumber !== payloadHash) {
          const error = new Error("This Idempotency-Key was already used for a different Treasury movement.");
          error.statusCode = 409;
          error.code = "IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return { alreadyProcessed: true };
      }

      let fromAccount = null;
      let toAccount = null;
      let fromAccountCode = null;
      let toAccountCode = null;
      if (normalizedType !== "INFLOW") {
        fromAccount = await tx.financialAccount.findUnique({ where: { id: fromAccountId } });
        fromAccountCode = (await validateTreasuryPayoutAccount(fromAccount, tx)).accountCode;
        const available = new Prisma.Decimal(String(fromAccount.currentBalance || 0))
          .minus(new Prisma.Decimal(String(fromAccount.reservedBalance || 0)));
        if (available.lessThan(transferAmount)) {
          const error = new Error(`Insufficient unreserved funds in ${fromAccount.accountName}.`);
          error.statusCode = 409;
          error.code = "INSUFFICIENT_TREASURY_FUNDS";
          throw error;
        }
      }
      if (normalizedType !== "OUTFLOW") {
        toAccount = await tx.financialAccount.findUnique({ where: { id: toAccountId } });
        toAccountCode = (await validateTreasuryPayoutAccount(toAccount, tx)).accountCode;
      }

      if (fromAccount) {
        const debitResult = await tx.financialAccount.updateMany({
          where: {
            id: fromAccount.id,
            status: "ACTIVE",
            currency: "NPR",
            currentBalance: fromAccount.currentBalance,
            reservedBalance: fromAccount.reservedBalance || new Prisma.Decimal(0),
          },
          data: { currentBalance: { decrement: transferAmount } },
        });
        if (debitResult.count !== 1) {
          const error = new Error("Treasury balance or reservations changed. Refresh and retry.");
          error.statusCode = 409;
          error.code = "TREASURY_BALANCE_CONFLICT";
          throw error;
        }
      }
      if (toAccount) {
        const creditResult = await tx.financialAccount.updateMany({
          where: { id: toAccount.id, status: "ACTIVE", currency: "NPR" },
          data: { currentBalance: { increment: transferAmount } },
        });
        if (creditResult.count !== 1) {
          const error = new Error("Destination Treasury account changed. Refresh and retry.");
          error.statusCode = 409;
          error.code = "TREASURY_ACCOUNT_CONFLICT";
          throw error;
        }
      }

      const transactionData = {
        idempotencyKey: `TREASURY_CASH:${requestHash}`,
        amount: transferAmount,
        type: normalizedType,
        fromAccountId: fromAccount?.id || null,
        toAccountId: toAccount?.id || null,
        category: normalizedType === "TRANSFER" ? "INTERNAL_TRANSFER" : normalizedCategory,
        partyName: finalPartyName,
        invoiceNumber: finalInvoiceNumber,
        referenceId: normalizedStockReturnId || sourceId,
        description: finalDescription || (
          normalizedType === "TRANSFER"
            ? "Internal account transfer"
            : `${normalizedType === "INFLOW" ? "Other receipt" : normalizedCategory === "DRAWINGS" ? "Owner / partner drawings" : "Direct operating expense"}${finalPartyName ? ` - ${finalPartyName}` : ""}`
        ),
      };
      await tx.cashTransaction.create({ data: transactionData });
      await postTreasuryMovementAccounting({
        movementType: normalizedType,
        category: normalizedCategory,
        amount: transferAmount,
        sourceId,
        idempotencyKey,
        referenceNumber: payloadHash,
        fromAccountCode,
        toAccountCode,
        description: transactionData.description,
        partyName: finalPartyName,
        transactionDate: new Date(),
        client: tx,
      });
      return { alreadyProcessed: false };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    return res.json({
      success: true,
      alreadyProcessed: outcome.alreadyProcessed,
      message: outcome.alreadyProcessed
        ? "This Treasury movement was already recorded."
        : normalizedType === "TRANSFER"
        ? "Transfer completed successfully"
        : normalizedType === "INFLOW"
        ? "Other-income receipt recorded successfully"
        : "Treasury outflow and accounting entry recorded successfully",
    });
  } catch (error) {
    console.error("Record Cash Transfer Error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "TREASURY_MOVEMENT_ERROR",
      message: error.message || "Treasury movement could not be recorded.",
    });
  }
};

export const getCashTransactions = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const [transactions, total] = await prisma.$transaction([
      prisma.cashTransaction.findMany({
      include: {
        fromAccount: { select: { accountName: true, accountType: true } },
        toAccount: { select: { accountName: true, accountType: true } },
      },
      orderBy: { date: "desc" },
      skip: pagination.skip,
      take: pagination.limit,
      }),
      prisma.cashTransaction.count(),
    ]);
    res.json(paginatedResponse("transactions", transactions, pagination, total));
  } catch (error) {
    console.error("Get Cash Transactions Error:", error);
    res.json({ success: false, message: error.message });
  }
};

// ==========================================
// 3. FIXED ASSETS & DEPRECIATION ENGINE
// ==========================================
export const getFixedAssets = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const [assets, total] = await prisma.$transaction([
      prisma.fixedAsset.findMany({ orderBy: { purchaseDate: "desc" }, skip: pagination.skip, take: pagination.limit }),
      prisma.fixedAsset.count(),
    ]);
    res.json(paginatedResponse("assets", assets, pagination, total));
  } catch (error) {
    console.error("Get Fixed Assets Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const getFixedAssetDepreciationHistory = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const fixedAsset = await prisma.fixedAsset.findUnique({
      where: { id: req.params.assetId },
      select: { id: true, assetTag: true, assetName: true },
    });
    if (!fixedAsset) {
      return res.status(404).json({ success: false, code: "FIXED_ASSET_NOT_FOUND", message: "Fixed asset not found." });
    }
    const [entries, total] = await prisma.$transaction([
      prisma.fixedAssetDepreciationEntry.findMany({
        where: { fixedAssetId: fixedAsset.id },
        include: {
          run: {
            select: {
              id: true,
              status: true,
              journalEntryId: true,
              postedAt: true,
            },
          },
        },
        orderBy: [{ periodStart: "desc" }, { createdAt: "desc" }],
        skip: pagination.skip,
        take: pagination.limit,
      }),
      prisma.fixedAssetDepreciationEntry.count({ where: { fixedAssetId: fixedAsset.id } }),
    ]);
    return res.json({
      success: true,
      fixedAsset,
      ...paginatedResponse("entries", entries, pagination, total),
    });
  } catch (error) {
    console.error("Get Fixed Asset Depreciation History Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "FIXED_ASSET_HISTORY_ERROR",
      message: error.message || "Fixed asset depreciation history could not be loaded.",
    });
  }
};

export const getFixedAssetDepreciationPreview = async (req, res) => {
  try {
    const preview = await buildFixedAssetDepreciationPreview();
    return res.json({ success: true, preview });
  } catch (error) {
    console.error("Get Fixed Asset Depreciation Preview Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "DEPRECIATION_PREVIEW_ERROR",
      message: error.message || "Depreciation preview could not be generated.",
    });
  }
};

export const createFixedAsset = async (req, res) => {
  try {
    const {
      assetName,
      category,
      purchaseDate,
      purchaseCost,
      salvageValue,
      depreciationRate,
      depreciationMethod,
      usefulLifeMonths,
      availableForUseDate,
      bookDepreciationMethod = "STRAIGHT_LINE",
      bookDepreciationRate = 25,
      paidFromAccountId,
      settlementType = "CREDIT_PAYABLE", // FULL_CASH, CREDIT_PAYABLE, PARTIAL
      recordAsPayable = false,
      upfrontPaidAmount,
      vendorName,
      invoiceNumber,
      dueDate,
    } = req.body;

    if (typeof assetName !== "string" || !assetName.trim() || purchaseCost === undefined || purchaseCost === null || purchaseCost === "") {
      return res.status(400).json({ success: false, message: "Asset Name and Purchase Cost are required" });
    }

    const cost = Number(purchaseCost);
    if (!Number.isFinite(cost) || cost <= 0) {
      return res.status(400).json({
        success: false,
        code: "INVALID_FIXED_ASSET_COST",
        message: "Purchase cost must be greater than zero.",
      });
    }
    const residual = Number(salvageValue || 0);
    const bookRate = Number(bookDepreciationRate);
    const bookLife = Number(usefulLifeMonths || 60);
    const purchaseDateValue = purchaseDate ? new Date(purchaseDate) : new Date();
    const availableForUseDateValue = availableForUseDate
      ? new Date(availableForUseDate)
      : new Date(purchaseDateValue);
    if (
      !Number.isFinite(residual) ||
      residual < 0 ||
      residual > cost ||
      !Number.isInteger(bookLife) ||
      bookLife < 1 ||
      bookLife > 1200 ||
      !Number.isFinite(bookRate) ||
      bookRate < 0 ||
      bookRate > 100 ||
      (bookDepreciationMethod === "REDUCING_BALANCE" && bookRate === 0) ||
      !["STRAIGHT_LINE", "REDUCING_BALANCE"].includes(bookDepreciationMethod) ||
      !Number.isFinite(purchaseDateValue.getTime()) ||
      !Number.isFinite(availableForUseDateValue.getTime()) ||
      availableForUseDateValue < purchaseDateValue
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_FIXED_ASSET_DEPRECIATION_SETTINGS",
        message: "Check the available-for-use date, residual value, useful life, and book depreciation settings.",
      });
    }

    const rawIdempotencyKey = String(req.get?.("Idempotency-Key") || req.body?.idempotencyKey || "").trim();
    if (!/^[A-Za-z0-9._:-]{1,140}$/.test(rawIdempotencyKey)) {
      return res.status(400).json({ success: false, message: "A valid Idempotency-Key is required." });
    }
    const tag = `AST-${createHash("sha256").update(rawIdempotencyKey).digest("hex").slice(0, 24)}`;
    const finalVendorName = (vendorName && vendorName.trim()) || "Asset Vendor";
    let rate = Number(depreciationRate);
    if (!Number.isFinite(rate) || rate <= 0) {
      if (category === "COMPUTERS_IT" || category === "FURNITURE_FIXTURES") rate = 25;
      else if (category === "VEHICLES") rate = 20;
      else if (category === "MACHINERY_EQUIPMENT") rate = 15;
      else if (category === "LEASEHOLD_IMPROVEMENTS") rate = 5;
      else rate = 25;
    }
    if (rate > 100 || !["WRITTEN_DOWN_VALUE_SLAB", "STRAIGHT_LINE"].includes(depreciationMethod || "WRITTEN_DOWN_VALUE_SLAB")) {
      return res.status(400).json({
        success: false,
        code: "INVALID_TAX_DEPRECIATION_SETTINGS",
        message: "The provisional tax method and annual rate are invalid.",
      });
    }

    // Determine Settlement Breakdown (Cash vs Payable)
    let paidAmount = 0;
    let payableAmount = 0;

    if (settlementType === "FULL_CASH" || (paidFromAccountId && !recordAsPayable && settlementType !== "PARTIAL" && settlementType !== "CREDIT_PAYABLE")) {
      paidAmount = cost;
      payableAmount = 0;
    } else if (settlementType === "PARTIAL") {
      paidAmount = Math.min(cost, Math.max(0, Number(upfrontPaidAmount || 0)));
      payableAmount = Number((cost - paidAmount).toFixed(2));
    } else {
      // CREDIT_PAYABLE
      paidAmount = 0;
      payableAmount = cost;
    }

    const existingAsset = await prisma.fixedAsset.findUnique({ where: { assetTag: tag } });
    if (existingAsset) {
      const existingPayable = await prisma.accountPayable.findFirst({
        where: { referenceType: "FIXED_ASSET", referenceId: existingAsset.id },
      });
      const requestMatches =
        existingAsset.assetName === assetName.trim() &&
        existingAsset.category === (category || "COMPUTERS_IT") &&
        existingAsset.vendorName === finalVendorName &&
        existingAsset.invoiceNumber === (invoiceNumber ? invoiceNumber.trim() : "") &&
        Number(existingAsset.purchaseCost) === cost &&
        Number(existingAsset.salvageValue) === residual &&
        Number(existingAsset.depreciationRate) === rate &&
        existingAsset.depreciationMethod === (depreciationMethod || "WRITTEN_DOWN_VALUE_SLAB") &&
        Number(existingAsset.usefulLifeMonths) === bookLife &&
        existingAsset.bookDepreciationMethod === bookDepreciationMethod &&
        Number(existingAsset.bookDepreciationRate) === bookRate &&
        new Date(existingAsset.availableForUseDate).getTime() === availableForUseDateValue.getTime() &&
        existingAsset.paidFromAccountId === (paidAmount > 0 ? paidFromAccountId : null) &&
        Number(existingAsset.paidAmount) === paidAmount &&
        Number(existingAsset.payableAmount) === payableAmount &&
        (!purchaseDate || new Date(existingAsset.purchaseDate).getTime() === new Date(purchaseDate).getTime()) &&
        (!dueDate ||
          (existingPayable && new Date(existingPayable.dueDate).getTime() === new Date(dueDate).getTime()));
      if (!requestMatches) {
        return res.status(409).json({
          success: false,
          code: "IDEMPOTENCY_KEY_REUSED",
          message: "This Idempotency-Key was already used for a different fixed-asset purchase.",
        });
      }
      return res.json({
        success: true,
        message: `Fixed asset ${existingAsset.assetName} was already registered for this request.`,
        asset: existingAsset,
        payable: existingPayable,
      });
    }

    // Preliminary solvency check; the transactional compare-and-set below is authoritative.
    let payingAccount = null;
    if (paidAmount > 0) {
      if (!paidFromAccountId) {
        return res.json({
          success: false,
          message: "Please select a Treasury / Bank account to disburse the upfront cash payment.",
        });
      }
      payingAccount = await prisma.financialAccount.findUnique({ where: { id: paidFromAccountId } });
      if (!payingAccount) {
        return res.json({ success: false, message: "Selected payment account not found" });
      }
      const availableBalance = new Prisma.Decimal(String(payingAccount.currentBalance || 0))
        .minus(new Prisma.Decimal(String(payingAccount.reservedBalance || 0)));
      if (availableBalance.lessThan(paidAmount)) {
        return res.json({
          success: false,
          message: `Capital Solvency Constraint: Cannot pay Rs ${paidAmount.toLocaleString()} from ${payingAccount.accountName}. Available unreserved balance is Rs ${Number(availableBalance).toLocaleString()}. Select 'Purchase on Credit / Record as Payable' or reduce the upfront payment amount.`,
        });
      }
    }

    const acquisition = await prisma.$transaction(async (tx) => {
      let cashAccountCode = null;
      if (paidAmount > 0) {
        const account = await tx.financialAccount.findUnique({ where: { id: paidFromAccountId } });
        const mappedAccount = await validateTreasuryPayoutAccount(account, tx);
        cashAccountCode = mappedAccount.accountCode;
        const currentBalance = new Prisma.Decimal(String(account.currentBalance || 0));
        const reservedBalance = new Prisma.Decimal(String(account.reservedBalance || 0));
        if (currentBalance.minus(reservedBalance).lessThan(paidAmount)) {
          const error = new Error(`Insufficient unreserved funds in ${account.accountName}.`);
          error.statusCode = 409;
          error.code = "INSUFFICIENT_TREASURY_FUNDS";
          throw error;
        }
        const debitResult = await tx.financialAccount.updateMany({
          where: {
            id: paidFromAccountId,
            status: "ACTIVE",
            currency: "NPR",
            currentBalance: account.currentBalance,
            reservedBalance: account.reservedBalance || new Prisma.Decimal(0),
          },
          data: { currentBalance: { decrement: paidAmount } },
        });
        if (debitResult.count !== 1) {
          const error = new Error("Treasury balance or reservations changed. Refresh and retry the asset purchase.");
          error.statusCode = 409;
          error.code = "TREASURY_BALANCE_CONFLICT";
          throw error;
        }
      }

      const asset = await tx.fixedAsset.create({
        data: {
          assetName: assetName.trim(),
          assetTag: tag,
          category: category || "COMPUTERS_IT",
          vendorName: finalVendorName,
          invoiceNumber: invoiceNumber ? invoiceNumber.trim() : "",
          purchaseDate: purchaseDateValue,
          availableForUseDate: availableForUseDateValue,
          depreciationOpeningDate: availableForUseDateValue,
          purchaseCost: cost,
          salvageValue: residual,
          depreciationRate: rate,
          depreciationMethod: depreciationMethod || "WRITTEN_DOWN_VALUE_SLAB",
          usefulLifeMonths: bookLife,
          bookDepreciationMethod,
          bookDepreciationRate: bookRate,
          accumulatedDepreciation: 0,
          currentBookValue: cost,
          taxAccumulatedDepreciation: 0,
          taxWrittenDownValue: cost,
          paidFromAccountId: paidAmount > 0 ? paidFromAccountId : null,
          paidAmount,
          payableAmount,
          status: "ACTIVE",
        },
      });

      const openingEntry = (bookType, methodSnapshot, rateSnapshot, usefulLifeMonthsSnapshot, residualValueSnapshot) => ({
        fixedAssetId: asset.id,
        periodName: "OPENING",
        periodStart: availableForUseDateValue,
        periodEnd: availableForUseDateValue,
        entryType: "OPENING_BALANCE",
        bookType,
        openingCostBasis: cost,
        openingAccumulatedDepreciation: 0,
        openingNetBookValue: cost,
        depreciationAmount: 0,
        closingAccumulatedDepreciation: 0,
        closingNetBookValue: cost,
        methodSnapshot,
        rateSnapshot,
        usefulLifeMonthsSnapshot,
        residualValueSnapshot,
        depreciationDays: 0,
      });
      await tx.fixedAssetDepreciationEntry.createMany({
        data: [
          openingEntry("FINANCIAL", bookDepreciationMethod, bookDepreciationMethod === "REDUCING_BALANCE" ? bookRate : null, bookLife, residual),
          openingEntry("TAX", depreciationMethod || "WRITTEN_DOWN_VALUE_SLAB", rate, null, null),
        ],
      });

      if (paidAmount > 0) {
        await tx.cashTransaction.create({
          data: {
            idempotencyKey: `FIXED_ASSET_PURCHASE:${tag}`,
            amount: paidAmount,
            type: "OUTFLOW",
            fromAccountId: paidFromAccountId,
            category: "ASSET_PURCHASE",
            partyName: finalVendorName,
            invoiceNumber: invoiceNumber || "",
            referenceId: asset.id,
            description: `Asset Purchase Upfront Payment: ${asset.assetName} (${tag}) to ${finalVendorName}`,
          },
        });
      }

      let payableRecord = null;
      if (payableAmount > 0) {
        payableRecord = await tx.accountPayable.create({
          data: {
            title: `Asset Purchase: ${asset.assetName} (${tag})`,
            payeeName: finalVendorName,
            category: "ASSET_PURCHASE",
            referenceType: "FIXED_ASSET",
            referenceId: asset.id,
            totalAmount: payableAmount,
            paidAmount: 0,
            remainingBalance: payableAmount,
            dueDate: dueDate ? new Date(dueDate) : null,
            invoiceNumber: invoiceNumber || "",
            status: "UNPAID",
            priority: "MEDIUM",
            notes: `Asset ${asset.assetName} (${tag}) acquired with Rs ${payableAmount.toLocaleString()} credit balance owed to ${finalVendorName}. Settle from Liquid Treasury when funds are available.`,
          },
        });
        await tx.fixedAsset.update({
          where: { id: asset.id },
          data: { payableId: payableRecord.id },
        });
      }

      await postFixedAssetPurchaseAccounting({
        ...asset,
        paidAmount,
        payableAmount,
        vendorName: finalVendorName,
      }, {
        client: tx,
        cashAccountCode,
      });
      return { asset, payable: payableRecord };
    });

    res.json({
      success: true,
      message:
        paidAmount > 0 && payableAmount > 0
          ? `Fixed asset ${acquisition.asset.assetName} acquired: Rs ${paidAmount.toLocaleString()} paid from ${payingAccount?.accountName || "treasury"} and Rs ${payableAmount.toLocaleString()} registered under Accounts Payable to ${finalVendorName}.`
          : paidAmount > 0
          ? `Fixed asset ${acquisition.asset.assetName} fully purchased (Rs ${paidAmount.toLocaleString()}) from ${payingAccount?.accountName || "treasury"}.`
          : `Fixed asset ${acquisition.asset.assetName} recorded and registered under Accounts Payable (Rs ${payableAmount.toLocaleString()}) to ${finalVendorName}.`,
      asset: acquisition.asset,
      payable: acquisition.payable,
    });
  } catch (error) {
    console.error("Create Fixed Asset Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "FIXED_ASSET_ACQUISITION_ERROR",
      message: error.message || "Fixed asset acquisition could not be recorded.",
    });
  }
};

// ==========================================
// 3b. DIRECT OPERATING EXPENSE BOOKING (CASH / PAYABLE / PARTIAL)
// ==========================================
export const recordOperatingExpense = async (req, res) => {
  try {
    const {
      title,
      category = "OPERATING_EXPENSE", // SALARIES, RENT, UTILITIES, MARKETING, SOFTWARE, MISC
      amount,
      payeeName,
      accountingPartyId,
      invoiceNumber,
      paymentMethod = "FULL_CASH", // FULL_CASH, CREDIT_PAYABLE, PARTIAL
      paidFromAccountId,
      upfrontPaidAmount,
      dueDate,
      notes,
    } = req.body;

    let totalCost;
    try {
      totalCost = parseNprAmountString(amount, "Expense amount", { allowZero: false });
    } catch (error) {
      return res.status(400).json({ success: false, message: error.message });
    }
    if (!String(title || "").trim()) {
      return res.status(400).json({ success: false, message: "Expense title and a positive amount are required." });
    }
    if (!["FULL_CASH", "CREDIT_PAYABLE", "PARTIAL"].includes(paymentMethod)) {
      return res.status(400).json({ success: false, message: "Select a valid expense payment method." });
    }

    const rawIdempotencyKey = String(req.get?.("Idempotency-Key") || req.body?.idempotencyKey || "").trim();
    if (!/^[A-Za-z0-9._:-]{1,140}$/.test(rawIdempotencyKey)) {
      return res.status(400).json({ success: false, message: "A valid Idempotency-Key is required." });
    }
    const requestHash = createHash("sha256").update(rawIdempotencyKey).digest("hex");
    const expenseRefId = `EXP-${requestHash.slice(0, 32)}`;
    const journalIdempotencyKey = `EXPENSE_RECORD:${requestHash}`;
    const finalTitle = String(title).trim();
    const expenseDate = new Date();
    let upfront = new Prisma.Decimal(0);

    let paidAmt = new Prisma.Decimal(0);
    let payableAmt = new Prisma.Decimal(0);

    if (paymentMethod === "FULL_CASH") {
      paidAmt = totalCost;
    } else if (paymentMethod === "PARTIAL") {
      try {
        upfront = parseNprAmountString(
          upfrontPaidAmount === undefined || upfrontPaidAmount === null || upfrontPaidAmount === ""
            ? "0"
            : upfrontPaidAmount,
          "Partial payment",
        );
      } catch (error) {
        return res.status(400).json({ success: false, message: error.message });
      }
      if (upfront.greaterThan(totalCost)) {
        return res.status(400).json({ success: false, message: "Partial payment must be between zero and the total expense." });
      }
      paidAmt = upfront;
      payableAmt = totalCost.minus(paidAmt);
    } else {
      payableAmt = totalCost;
    }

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
    if (payableAmt.isPositive() && !vendorParty) {
      return res.status(400).json({
        success: false,
        code: "SUPPLIER_IDENTITY_REQUIRED",
        message: "A registered supplier is required for an expense recorded as payable.",
      });
    }
    const finalPayee = vendorParty?.displayName || String(payeeName || "").trim() || "Vendor / Service Provider";

    const payloadHash = createHash("sha256").update(JSON.stringify({
      title: finalTitle,
      category,
      amount: totalCost.toFixed(2),
      paymentMethod,
      paidAmount: paidAmt.toFixed(2),
      payableAmount: payableAmt.toFixed(2),
      paidFromAccountId: paidAmt.isPositive() ? paidFromAccountId : null,
      payeeName: finalPayee,
      accountingPartyId: vendorParty?.id || null,
      invoiceNumber: invoiceNumber || "",
      dueDate: dueDate || null,
      notes: notes || "",
    })).digest("hex");

    if (paidAmt.isPositive() && !paidFromAccountId) {
      return res.status(400).json({ success: false, message: "Please select a Treasury / Bank account to disburse the cash payment." });
    }
    const expensePaymentStatus = payableAmt.isPositive()
      ? paidAmt.isPositive() ? "PARTIALLY_PAID" : "PAYABLE"
      : "PAID";

    const outcome = await prisma.$transaction(async (tx) => {
      const existingExpense = await tx.operatingExpense.findUnique({
        where: { idempotencyKey: rawIdempotencyKey },
      });
      const existingEntry = await tx.journalEntry.findUnique({
        where: { idempotencyKey: journalIdempotencyKey },
      });
      if (existingExpense) {
        if (
          existingExpense.id !== expenseRefId
          || existingExpense.requestPayloadHash !== payloadHash
          || !existingEntry
          || existingEntry.status !== "POSTED"
          || existingEntry.sourceType !== "EXPENSE_PAYMENT"
          || existingEntry.sourceId !== expenseRefId
          || existingEntry.referenceNumber !== payloadHash
          || !new Prisma.Decimal(String(existingExpense.amount)).equals(totalCost)
          || !new Prisma.Decimal(String(existingExpense.paidAmount || 0)).equals(paidAmt)
          || !new Prisma.Decimal(String(existingExpense.payableAmount || 0)).equals(payableAmt)
        ) {
          const error = new Error("This expense idempotency key conflicts with an existing source or posting.");
          error.statusCode = 409;
          error.code = "IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        return {
          alreadyProcessed: true,
          expense: existingExpense,
          payable: await tx.accountPayable.findFirst({
            where: { referenceType: "EXPENSE", referenceId: expenseRefId },
          }),
          accountName: existingExpense.financialAccountId
            ? (await tx.financialAccount.findUnique({ where: { id: existingExpense.financialAccountId } }))?.accountName || null
            : null,
        };
      }
      if (existingEntry) {
        if (existingEntry.status !== "POSTED" || existingEntry.sourceId !== expenseRefId) {
          const error = new Error("An incomplete expense posting exists for this request. Finance review is required.");
          error.statusCode = 409;
          error.code = "EXPENSE_POSTING_CONFLICT";
          throw error;
        }
        if (existingEntry.referenceNumber !== payloadHash) {
          const error = new Error("This Idempotency-Key was already used for a different expense.");
          error.statusCode = 409;
          error.code = "IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        if (existingEntry.sourceType !== "EXPENSE_PAYMENT") {
          const error = new Error("The existing expense journal has an unexpected source type.");
          error.statusCode = 409;
          error.code = "EXPENSE_POSTING_CONFLICT";
          throw error;
        }
        const [existingPayable, existingCash, existingBill] = await Promise.all([
          payableAmt.isPositive()
            ? tx.accountPayable.findFirst({ where: { referenceType: "EXPENSE", referenceId: expenseRefId } })
            : null,
          paidAmt.isPositive()
            ? tx.cashTransaction.findUnique({ where: { idempotencyKey: `EXPENSE_CASH:${requestHash}` } })
            : null,
          vendorParty
            ? tx.accountingDocument.findUnique({ where: { idempotencyKey: `OPERATING_EXPENSE_BILL:${expenseRefId}` } })
            : null,
        ]);
        if (
          !new Prisma.Decimal(String(existingEntry.totalDebit)).equals(totalCost)
          || !new Prisma.Decimal(String(existingEntry.totalCredit)).equals(totalCost)
          || (payableAmt.isPositive() && (
            !existingPayable
            || !new Prisma.Decimal(String(existingPayable.totalAmount)).equals(payableAmt)
          ))
          || (paidAmt.isPositive() && (
            !existingCash
            || !new Prisma.Decimal(String(existingCash.amount)).equals(paidAmt)
            || existingCash.fromAccountId !== paidFromAccountId
          ))
          || (vendorParty && (
            !existingBill
            || !new Prisma.Decimal(String(existingBill.originalAmount)).equals(totalCost)
          ))
        ) {
          const error = new Error("Existing expense posting records do not reconcile; Finance review is required.");
          error.statusCode = 409;
          error.code = "EXPENSE_POSTING_CONFLICT";
          throw error;
        }
        const recoveredExpense = await tx.operatingExpense.create({
          data: {
            id: expenseRefId,
            accountingPartyId: vendorParty?.id || null,
            title: finalTitle,
            category: String(category || "OPERATING_EXPENSE").trim().toUpperCase(),
            amount: totalCost,
            isVatBill: false,
            vatAmount: "0",
            purchaseVatStatus: "NOT_CLAIMED",
            date: existingEntry.transactionDate || expenseDate,
            paymentMethod: paidAmt.isPositive() ? "CASH" : "CREDIT",
            paymentStatus: expensePaymentStatus,
            paidAmount: paidAmt,
            payableAmount: payableAmt,
            financialAccountId: paidAmt.isPositive() ? paidFromAccountId : null,
            payableId: existingPayable?.id || null,
            vendorName: finalPayee,
            invoiceNumber: invoiceNumber || null,
            idempotencyKey: rawIdempotencyKey,
            requestPayloadHash: payloadHash,
            notes: notes || null,
            createdBy: req.auth?.accountId || req.auth?.userId || req.auth?.id || "ADMIN",
          },
        });
        return {
          alreadyProcessed: true,
          expense: recoveredExpense,
          payable: existingPayable,
          accountName: existingCash?.fromAccountId
            ? (await tx.financialAccount.findUnique({ where: { id: existingCash.fromAccountId } }))?.accountName || null
            : null,
        };
      }

      let currentVendorParty = null;
      if (vendorParty) {
        currentVendorParty = await tx.accountingParty.findUnique({
          where: { id: vendorParty.id },
          select: { id: true, partyType: true, status: true, displayName: true },
        });
        if (
          !currentVendorParty
          || currentVendorParty.partyType !== "VENDOR"
          || currentVendorParty.status !== "ACTIVE"
          || currentVendorParty.displayName !== finalPayee
        ) {
          const error = new Error("The selected supplier changed or is no longer active. Refresh and retry.");
          error.statusCode = 409;
          error.code = "EXPENSE_VENDOR_CHANGED";
          throw error;
        }
      }

      let payingAccount = null;
      let cashAccountCode = null;
      if (paidAmt.isPositive()) {
        payingAccount = await tx.financialAccount.findUnique({ where: { id: paidFromAccountId } });
        const mappedAccount = await validateTreasuryPayoutAccount(payingAccount, tx);
        cashAccountCode = mappedAccount.accountCode;
        const currentBalance = new Prisma.Decimal(String(payingAccount.currentBalance || 0));
        const reservedBalance = new Prisma.Decimal(String(payingAccount.reservedBalance || 0));
        if (currentBalance.minus(reservedBalance).lessThan(paidAmt)) {
          const error = new Error(`Insufficient unreserved funds in ${payingAccount.accountName}.`);
          error.statusCode = 409;
          error.code = "INSUFFICIENT_TREASURY_FUNDS";
          throw error;
        }
        const debitResult = await tx.financialAccount.updateMany({
          where: {
            id: paidFromAccountId,
            status: "ACTIVE",
            currency: "NPR",
            currentBalance: payingAccount.currentBalance,
            reservedBalance: payingAccount.reservedBalance || new Prisma.Decimal(0),
          },
          data: { currentBalance: { decrement: paidAmt } },
        });
        if (debitResult.count !== 1) {
          const error = new Error("Treasury balance or reservations changed. Refresh and retry the expense.");
          error.statusCode = 409;
          error.code = "TREASURY_BALANCE_CONFLICT";
          throw error;
        }
        await tx.cashTransaction.create({
          data: {
            idempotencyKey: `EXPENSE_CASH:${requestHash}`,
            amount: paidAmt,
            date: expenseDate,
            type: "OUTFLOW",
            fromAccountId: paidFromAccountId,
            category: "EXPENSE",
            partyName: finalPayee,
            invoiceNumber: invoiceNumber || "",
            referenceId: expenseRefId,
            description: `${finalTitle} paid to ${finalPayee}`,
          },
        });
      }

      let payableRecord = null;
      if (payableAmt.isPositive()) {
        payableRecord = await tx.accountPayable.create({
          data: {
            title: `${finalTitle} (${finalPayee})`,
            payeeName: finalPayee,
            accountingPartyId: currentVendorParty?.id || null,
            category: "OPERATING_EXPENSE",
            referenceType: "EXPENSE",
            referenceId: expenseRefId,
            totalAmount: payableAmt,
            paidAmount: 0,
            remainingBalance: payableAmt,
            dueDate: dueDate ? new Date(dueDate) : null,
            invoiceNumber: invoiceNumber || "",
            priority: "MEDIUM",
            status: "UNPAID",
            notes: notes || `Operating expense owed to ${finalPayee}. Total expense Rs ${totalCost.toFixed(2)}, upfront paid Rs ${paidAmt.toFixed(2)}, remaining payable Rs ${payableAmt.toFixed(2)}.`,
          },
        });
      }

      const billDocument = currentVendorParty
        ? await createAccountingDocument({
          documentType: "BILL",
          documentNumber: `EXP-BILL-${expenseRefId}`,
          partyId: currentVendorParty.id,
          side: "PAYABLE",
          sourceType: "OPERATING_EXPENSE",
          sourceId: expenseRefId,
          issueDate: expenseDate,
          dueDate: dueDate ? new Date(dueDate) : null,
          amount: totalCost,
          idempotencyKey: `OPERATING_EXPENSE_BILL:${expenseRefId}`,
          notes: invoiceNumber
            ? `Supplier invoice reference: ${invoiceNumber}`
            : "Supplier bill recorded through the legacy operating-expense endpoint.",
        }, { client: tx })
        : null;

      const expense = await tx.operatingExpense.create({
        data: {
          id: expenseRefId,
          accountingPartyId: currentVendorParty?.id || null,
          title: finalTitle,
          category: String(category || "OPERATING_EXPENSE").trim().toUpperCase(),
          amount: totalCost,
          isVatBill: false,
          vatAmount: "0",
          purchaseVatStatus: "NOT_CLAIMED",
          date: expenseDate,
          paymentMethod: paidAmt.isPositive()
            ? ({
              CASH: "CASH",
              BANK: "BANK_TRANSFER",
              WALLET: "QR_PAYMENT",
            }[String(payingAccount?.accountType || "").toUpperCase()] || "CASH")
            : "CREDIT",
          paymentStatus: expensePaymentStatus,
          paidAmount: paidAmt,
          payableAmount: payableAmt,
          financialAccountId: paidAmt.isPositive() ? paidFromAccountId : null,
          payableId: payableRecord?.id || null,
          vendorName: finalPayee,
          invoiceNumber: invoiceNumber || null,
          idempotencyKey: rawIdempotencyKey,
          requestPayloadHash: payloadHash,
          notes: notes || null,
          createdBy: req.auth?.accountId || req.auth?.userId || req.auth?.id || "ADMIN",
        },
      });

      const journalEntry = await postDirectExpenseAccounting({
        expenseId: expenseRefId,
        category,
        title: finalTitle,
        amount: totalCost,
        paidAmount: paidAmt,
        payableAmount: payableAmt,
        paidFromAccountCode: cashAccountCode,
        idempotencyKey: journalIdempotencyKey,
        referenceNumber: payloadHash,
        payeeName: finalPayee,
        accountingPartyId: currentVendorParty?.id || null,
        transactionDate: expenseDate,
        client: tx,
        throwOnError: true,
      });
      if (!journalEntry?.id) throw new Error("Expense journal was not created.");
      if (billDocument && paidAmt.isPositive()) {
        const allocation = await allocatePaymentToDocuments({
          partyId: currentVendorParty.id,
          side: "PAYABLE",
          amount: paidAmt,
          journalEntryId: journalEntry.id,
          allocationType: "CASH",
          targetDocumentIds: [billDocument.id],
          idempotencyKey: `OPERATING_EXPENSE_PAYMENT:${expenseRefId}`,
        }, { client: tx });
        if (!allocation.unallocatedAmount.isZero()) {
          throw new Error("The paid expense could not be fully allocated to its supplier bill.");
        }
      }
      await recordSystemAudit(
        {
          actorId: req.auth?.accountId || req.auth?.userId || req.auth?.id || null,
          actorRole: "ADMIN",
          portalSource: "ADMIN",
          ipAddress: req.ip,
          userAgent: req.get?.("user-agent"),
          correlationId: req.id,
        },
        {
          action: "OPERATING_EXPENSE_CREATED",
          entityType: "OperatingExpense",
          entityId: expenseRefId,
          afterState: {
            amount: totalCost.toFixed(2),
            paidAmount: paidAmt.toFixed(2),
            payableAmount: payableAmt.toFixed(2),
            accountingPartyId: currentVendorParty?.id || null,
            accountingDocumentId: billDocument?.id || null,
            payableId: payableRecord?.id || null,
            journalEntryId: journalEntry.id,
          },
        },
        { client: tx },
      );
      return {
        alreadyProcessed: false,
        expense,
        payable: payableRecord,
        accountName: payingAccount?.accountName || null,
        accountingDocumentId: billDocument?.id || null,
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    res.json({
      success: true,
      alreadyProcessed: outcome.alreadyProcessed,
      message: outcome.alreadyProcessed
        ? "This operating expense was already recorded."
        : paidAmt.isPositive() && payableAmt.isPositive()
        ? `Expense recorded: Rs ${paidAmt.toFixed(2)} paid from ${outcome.accountName || "treasury"} and Rs ${payableAmt.toFixed(2)} registered under Accounts Payable to ${finalPayee}.`
        : paidAmt.isPositive()
        ? `Expense fully paid (Rs ${paidAmt.toFixed(2)}) from ${outcome.accountName || "treasury"} to ${finalPayee}.`
        : `Expense registered under Accounts Payable (Rs ${payableAmt.toFixed(2)}) to ${finalPayee}.`,
      payable: outcome.payable,
      expense: outcome.expense
        ? serializeAccountingValue((({ idempotencyKey, requestPayloadHash, ...safeExpense }) => ({
          ...safeExpense,
          amount: new Prisma.Decimal(String(safeExpense.amount)).toFixed(2),
          paidAmount: new Prisma.Decimal(String(safeExpense.paidAmount || 0)).toFixed(2),
          payableAmount: new Prisma.Decimal(String(safeExpense.payableAmount || 0)).toFixed(2),
        }))(outcome.expense))
        : null,
    });
  } catch (error) {
    console.error("Record Operating Expense Error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "OPERATING_EXPENSE_ERROR",
      message: error.message || "Operating expense could not be recorded.",
    });
  }
};

export const runDepreciationBatch = async (req, res) => {
  try {
    const result = await runFixedAssetDepreciationBatch({
      previewHash: req.body?.previewHash,
      createdByAccountId: req.auth?.accountId || req.auth?.userId || null,
    });

    return res.json({
      success: true,
      message: result.alreadyProcessed
        ? `Depreciation has already been processed for BS period ${result.periodName}.`
        : `Depreciation posted for BS period ${result.periodName}.`,
      alreadyProcessed: result.alreadyProcessed,
      periodName: result.periodName,
      financialDepreciationTotal: result.financialDepreciationTotal,
      taxDepreciationTotal: result.taxDepreciationTotal,
      count: result.count || 0,
    });
  } catch (error) {
    console.error("Run Depreciation Error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "DEPRECIATION_BATCH_ERROR",
      message: error.message || "Depreciation batch could not be completed.",
    });
  }
};

export const recordAssetDamageOrDisposal = async (req, res) => {
  try {
    const { assetId, status, damageNotes, disposalAmount } = req.body;
    const rawIdempotencyKey = String(req.get?.("Idempotency-Key") || req.body?.idempotencyKey || "").trim();
    if (!/^[A-Za-z0-9._:-]{1,140}$/.test(rawIdempotencyKey)) {
      return res.status(400).json({ success: false, message: "A valid Idempotency-Key is required." });
    }
    const approvalReason = String(req.body?.reason || "").trim();
    const result = await requestAccountingActionApproval({
      actionType: "FIXED_ASSET_DISPOSAL",
      requestKey: rawIdempotencyKey,
      payload: { assetId, status, damageNotes, disposalAmount, reason: approvalReason },
      actor: {
        accountId: req.auth?.accountId || req.auth?.userId || req.adminId,
        role: req.auth?.role,
      },
      auditContext: {
        ipAddress: req.ip || null,
        userAgent: req.get?.("user-agent") || null,
        correlationId: req.correlationId || null,
      },
    });

    return res.status(result.isReplay ? 200 : 202).json({
      success: true,
      message: result.isReplay
        ? "This fixed asset disposal request already exists."
        : "Fixed asset disposal submitted for independent Admin approval. The asset remains active until approval.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Asset Damage/Disposal Error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "ASSET_DISPOSAL_ERROR",
      message: error.message || "Asset disposal could not be recorded.",
    });
  }
};

// ==========================================
// UNIVERSAL CAPITAL SOLVENCY HELPER
// ==========================================
export const checkAccountSolvency = async (accountId, requiredAmount, operationName = "Transaction") => {
  if (!accountId) return { allowed: true, account: null };
  const account = await prisma.financialAccount.findUnique({ where: { id: accountId } });
  if (!account) {
    return { allowed: false, error: `Selected payment account not found for ${operationName}` };
  }
  const currentBalance = Number(account.currentBalance || 0);
  const reqAmt = Number(requiredAmount || 0);
  if (currentBalance < reqAmt) {
    return {
      allowed: false,
      error: `Capital Solvency Constraint: Cannot deduct Rs ${reqAmt.toLocaleString()} from ${account.accountName}. Available liquid balance is Rs ${currentBalance.toLocaleString()} (Shortfall: Rs ${(reqAmt - currentBalance).toLocaleString()}). You cannot execute operations beyond available capital. You may defer this expense to Accounts Payable (Liabilities) to settle when funds become available.`,
      account,
      currentBalance,
      shortfall: reqAmt - currentBalance,
    };
  }
  return { allowed: true, account, currentBalance };
};

// ==========================================
// 4. CAP TABLE, VALUATION & SHARE MANAGEMENT
// ==========================================

// Helper: generate standard amortization schedule
const generateAmortizationSchedule = (principal, annualRatePct, termMonths, startDate = new Date()) => {
  const p = Number(principal || 0);
  const rate = Number(annualRatePct || 0);
  const n = Math.max(1, Number(termMonths || 12));
  const r = (rate / 100) / 12;

  let emi = 0;
  if (r > 0) {
    emi = (p * r * Math.pow(1 + r, n)) / (Math.pow(1 + r, n) - 1);
  } else {
    emi = p / n;
  }
  emi = Number(emi.toFixed(2));

  let currentPrincipal = p;
  const schedule = [];
  const start = new Date(startDate);
  const startParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(start);
  const startPart = (type) => Number(startParts.find((part) => part.type === type)?.value);
  const scheduleStart = new Date(Date.UTC(
    startPart("year"),
    startPart("month") - 1,
    startPart("day"),
  ));

  for (let i = 1; i <= n; i++) {
    const dueDate = new Date(scheduleStart);
    dueDate.setUTCMonth(dueDate.getUTCMonth() + i);

    const interestPortion = Number((currentPrincipal * r).toFixed(2));
    const principalPortion = Number(Math.min(currentPrincipal, emi - interestPortion).toFixed(2));
    currentPrincipal = Math.max(0, Number((currentPrincipal - principalPortion).toFixed(2)));

    schedule.push({
      monthNumber: i,
      dueDate: dueDate.toISOString().slice(0, 10),
      emi: Number((principalPortion + interestPortion).toFixed(2)),
      principalPortion,
      interestPortion,
      remainingPrincipal: currentPrincipal,
      status: "UPCOMING",
    });
  }

  const totalInterest = schedule.reduce((acc, s) => acc + s.interestPortion, 0);

  return {
    emi,
    schedule,
    totalInterest: Number(totalInterest.toFixed(2)),
    totalRepayment: Number((p + totalInterest).toFixed(2)),
  };
};

// Cap Table & Company Valuation Overview
export const getCapTableAndValuation = async (req, res) => {
  try {
    const [partners, valuations, shareTransactions, accounts, distributionPayables] = await Promise.all([
      prisma.partnerEquity.findMany({
        where: { status: { in: ["ACTIVE", "INACTIVE"] } },
        orderBy: [{ ownershipPercentage: "desc" }, { createdAt: "asc" }],
      }),
      prisma.companyValuation.findMany({ orderBy: { effectiveDate: "desc" } }),
      prisma.shareTransaction.findMany({ orderBy: { date: "desc" }, take: 100 }),
      prisma.financialAccount.findMany({ where: { status: "ACTIVE" } }),
      prisma.accountPayable.findMany({
        where: {
          category: "PARTNER_DISTRIBUTION",
          status: { in: ["UNPAID", "PARTIALLY_PAID"] },
        },
      }),
    ]);

    // Calculate baseline total shares
    const BASE_SHARES = 100000; // Standard 100k share cap pool
    let totalAssignedShares = partners.reduce((acc, p) => acc + Number(p.shareCount || 0), 0);

    // If legacy records exist without share counts, initialize pro-rata shares based on ownershipPercentage
    let normalizedPartners = partners.map((p) => {
      let shares = Number(p.shareCount || 0);
      let ownershipPct = Number(p.ownershipPercentage || 0);
      if (totalAssignedShares === 0 && ownershipPct > 0) {
        shares = Number(((ownershipPct / 100) * BASE_SHARES).toFixed(2));
      }
      return {
        ...p,
        shareCount: shares,
        ownershipPercentage: ownershipPct,
      };
    });

    totalAssignedShares = normalizedPartners.reduce((acc, p) => acc + Number(p.shareCount || 0), 0);
    const totalIssuedShares = Math.max(BASE_SHARES, totalAssignedShares || BASE_SHARES);

    // Calculate latest company valuation and share price
    let latestValuation = valuations.length > 0 ? valuations[0] : null;
    let preMoneyValuation = latestValuation ? Number(latestValuation.preMoneyValuation) : 10000000;
    let postMoneyValuation = latestValuation ? Number(latestValuation.postMoneyValuation) : 10000000;
    let sharePrice = totalIssuedShares > 0 ? Number((postMoneyValuation / totalIssuedShares).toFixed(2)) : 100;

    // Normalize ownership percentages so they strictly sum to at most 100%
    let totalOwnershipSum = normalizedPartners.reduce((acc, p) => acc + Number(p.ownershipPercentage || 0), 0);
    
    // If total ownership sum exceeds 100% or shares exist, normalize strictly by share count
    if (totalOwnershipSum > 100.01 || totalAssignedShares > 0) {
      normalizedPartners = normalizedPartners.map((p) => ({
        ...p,
        ownershipPercentage: Number(((Number(p.shareCount) / totalIssuedShares) * 100).toFixed(2)),
      }));
      totalOwnershipSum = normalizedPartners.reduce((acc, p) => acc + Number(p.ownershipPercentage || 0), 0);
    }
    totalOwnershipSum = Number(totalOwnershipSum.toFixed(2));

    const totalLiquidCapital = accounts.reduce((acc, a) => acc + Number(a.currentBalance || 0), 0);
    const totalPartnerCapital = normalizedPartners.reduce((acc, p) => acc + Number(p.currentCapital || 0), 0);
    const totalDrawings = normalizedPartners.reduce((acc, p) => acc + Number(p.totalDrawings || 0), 0);
    const pendingDistributionsTotal = distributionPayables.reduce((acc, p) => acc + Number(p.remainingBalance || 0), 0);

    // Enrich partner data with current share value and holding valuation
    const enrichedPartners = normalizedPartners.map((p) => {
      const currentHoldingValue = Number((p.shareCount * sharePrice).toFixed(2));
      return {
        ...p,
        currentHoldingValue,
        pricePerShare: sharePrice,
      };
    });

    res.json({
      success: true,
      data: {
        capTable: enrichedPartners,
        valuations,
        shareTransactions,
        accounts,
        metrics: {
          totalIssuedShares,
          totalAllocatedPercentage: Math.min(100, totalOwnershipSum),
          unallocatedPercentage: Number(Math.max(0, 100 - totalOwnershipSum).toFixed(2)),
          currentValuation: postMoneyValuation,
          preMoneyValuation,
          sharePrice,
          totalLiquidCapital: Number(totalLiquidCapital.toFixed(2)),
          totalPartnerCapital: Number(totalPartnerCapital.toFixed(2)),
          totalDrawings: Number(totalDrawings.toFixed(2)),
          pendingDistributionsTotal: Number(pendingDistributionsTotal.toFixed(2)),
          shareholderCount: enrichedPartners.length,
          isCapTableValid: totalOwnershipSum <= 100.01,
        },
      },
    });
  } catch (error) {
    console.error("Get Cap Table & Valuation Error:", error);
    res.json({ success: false, message: error.message });
  }
};

// Primary Share Issuance (Company Issues Brand New Shares / Injects Investment)
export const issueNewShares = async (req, res) => {
  try {
    const {
      investorName,
      email,
      phone,
      role = "ANGEL_INVESTOR",
      preMoneyValuation,
      investmentAmount,
      depositAccountId,
      roundName = "New Equity Round",
      notes,
    } = req.body;
    const rawIdempotencyKey = String(req.get?.("Idempotency-Key") || req.body?.idempotencyKey || "").trim();
    if (!/^[A-Za-z0-9._:-]{1,140}$/.test(rawIdempotencyKey)) {
      return res.status(400).json({ success: false, message: "A valid Idempotency-Key is required." });
    }
    if (!String(investorName || "").trim() || !String(email || "").trim() ||
        investmentAmount === undefined || preMoneyValuation === undefined ||
        preMoneyValuation === null || String(preMoneyValuation).trim() === "" || !depositAccountId) {
      return res.status(400).json({
        success: false,
        message: "Investor name, email, pre-money valuation, investment amount, and mapped Treasury account are required.",
      });
    }
    const preVal = Number(preMoneyValuation);
    const invAmt = Number(investmentAmount);
    if (!Number.isFinite(preVal) || !Number.isFinite(invAmt) || preVal < 0 || invAmt <= 0) {
      return res.status(400).json({ success: false, message: "Pre-money valuation must be non-negative and investment amount must be positive." });
    }
    if ([preVal, invAmt].some((amount) => Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001)) {
      return res.status(400).json({ success: false, message: "Valuation and investment amounts cannot have more than two decimal places." });
    }
    const normalizedEmail = String(email).trim().toLowerCase();
    const normalizedInvestorName = String(investorName).trim();
    const normalizedRoundName = String(roundName || "").trim();
    if (!normalizedRoundName) {
      return res.status(400).json({ success: false, message: "Equity round name is required." });
    }
    const requestHash = createHash("sha256").update(rawIdempotencyKey).digest("hex");
    const idempotencyKey = `CAPITAL_INJECTION:${requestHash}`;
    const payloadHash = createHash("sha256").update(JSON.stringify({
      investorName: normalizedInvestorName,
      email: normalizedEmail,
      phone: phone || "",
      role,
      preMoneyValuation: preVal,
      investmentAmount: invAmt,
      depositAccountId,
      roundName: normalizedRoundName,
      notes: notes || "",
    })).digest("hex");
    const transactionDate = new Date();
    const outcome = await prisma.$transaction(async (tx) => {
      const existingEntry = await tx.journalEntry.findUnique({ where: { idempotencyKey } });
      if (existingEntry) {
        if (existingEntry.status !== "POSTED" || existingEntry.sourceType !== "CAPITAL_INJECTION") {
          const error = new Error("An incomplete equity posting exists for this request. Finance review is required.");
          error.statusCode = 409;
          error.code = "EQUITY_POSTING_CONFLICT";
          throw error;
        }
        if (existingEntry.referenceNumber !== payloadHash) {
          const error = new Error("This Idempotency-Key was already used for a different share issuance.");
          error.statusCode = 409;
          error.code = "IDEMPOTENCY_KEY_REUSED";
          throw error;
        }
        const valuation = await tx.companyValuation.findUnique({ where: { id: existingEntry.sourceId } });
        const shareTransaction = await tx.shareTransaction.findFirst({
          where: { valuationRoundId: existingEntry.sourceId, transactionType: "PRIMARY_ISSUANCE" },
        });
        const investor = shareTransaction?.toPartnerId
          ? await tx.partnerEquity.findUnique({ where: { id: shareTransaction.toPartnerId } })
          : null;
        if (!valuation || !shareTransaction || !investor) {
          const error = new Error("The existing equity journal is missing its source records. Finance review is required.");
          error.statusCode = 409;
          error.code = "EQUITY_SOURCE_RECORDS_MISSING";
          throw error;
        }
        return { alreadyProcessed: true, valuation, investor, metrics: null };
      }

      const treasuryAccount = await tx.financialAccount.findUnique({ where: { id: depositAccountId } });
      const mappedAccount = await validateTreasuryPayoutAccount(treasuryAccount, tx);
      const partners = await tx.partnerEquity.findMany({
        where: { status: { in: ["ACTIVE", "INACTIVE"] } },
      });
      const baseShares = 100000;
      let totalPreShares = partners.reduce((sum, partner) => sum + Number(partner.shareCount || 0), 0);
      if (totalPreShares === 0) {
        totalPreShares = baseShares;
        for (const partner of partners) {
          const shareCount = Number(((Number(partner.ownershipPercentage || 0) / 100) * baseShares).toFixed(2));
          await tx.partnerEquity.update({ where: { id: partner.id }, data: { shareCount } });
          partner.shareCount = shareCount;
        }
      }

      const initialZeroValuationIssue = preVal === 0 && partners.length === 0;
      if (initialZeroValuationIssue) totalPreShares = 0;
      const {
        postMoneyValuation,
        newSharesIssued,
        totalPostShares,
        sharePrice,
        investorOwnershipPct,
      } = calculatePrimaryShareIssuance({
        preMoneyValuation: preVal,
        investmentAmount: invAmt,
        totalPreShares,
        hasExistingPartners: partners.length > 0,
        initialShareCount: baseShares,
      });
      if (!Number.isFinite(sharePrice) || sharePrice <= 0) {
        const error = new Error("Pre-money valuation and current shares do not produce a valid issue price.");
        error.statusCode = 400;
        throw error;
      }
      if (!Number.isFinite(newSharesIssued) || newSharesIssued <= 0) {
        const error = new Error("Investment amount is too small to issue a positive number of shares at the calculated price.");
        error.statusCode = 400;
        throw error;
      }

      for (const partner of partners) {
        const dilutedPct = Number(((Number(partner.shareCount) / totalPostShares) * 100).toFixed(2));
        await tx.partnerEquity.update({
          where: { id: partner.id },
          data: {
            ownershipPercentage: dilutedPct,
            notes: `${partner.notes || ""}\n[Dilution Round: ${normalizedRoundName}] Diluted to ${dilutedPct}% on ${transactionDate.toISOString().split("T")[0]}`.trim(),
          },
        });
      }

      let investor = await tx.partnerEquity.findUnique({ where: { email: normalizedEmail } });
      if (initialZeroValuationIssue && investor) {
        const error = new Error("This investor already has an equity record; review the cap table before making an initial 100% issuance.");
        error.statusCode = 409;
        throw error;
      }
      if (investor) {
        investor = await tx.partnerEquity.update({
          where: { id: investor.id },
          data: {
            partnerName: normalizedInvestorName,
            phone: phone || investor.phone,
            role: role || investor.role,
            shareCount: Number(investor.shareCount) + newSharesIssued,
            ownershipPercentage: Number(investor.ownershipPercentage) + investorOwnershipPct,
            currentCapital: Number(investor.currentCapital) + invAmt,
            sharePrice,
            status: "ACTIVE",
            notes: `${investor.notes || ""}\n[New Investment: ${normalizedRoundName}] Injected Rs ${invAmt.toLocaleString()} for ${newSharesIssued.toLocaleString()} shares.`.trim(),
          },
        });
      } else {
        investor = await tx.partnerEquity.create({
          data: {
            partnerName: normalizedInvestorName,
            email: normalizedEmail,
            phone: phone || "",
            role,
            shareCount: newSharesIssued,
            sharePrice,
            ownershipPercentage: investorOwnershipPct,
            initialCapital: invAmt,
            currentCapital: invAmt,
            status: "ACTIVE",
            notes: notes || `Issued ${newSharesIssued.toLocaleString()} shares in ${normalizedRoundName}`,
          },
        });
      }

      const balanceResult = await tx.financialAccount.updateMany({
        where: {
          id: treasuryAccount.id,
          status: "ACTIVE",
          currency: "NPR",
          currentBalance: treasuryAccount.currentBalance,
        },
        data: { currentBalance: { increment: invAmt } },
      });
      if (balanceResult.count !== 1) {
        const error = new Error("Treasury balance changed during share issuance. Refresh and retry.");
        error.statusCode = 409;
        error.code = "TREASURY_BALANCE_CONFLICT";
        throw error;
      }
      await tx.cashTransaction.create({
        data: {
          idempotencyKey: `CAPITAL_INJECTION_CASH:${requestHash}`,
          amount: invAmt,
          type: "INFLOW",
          toAccountId: treasuryAccount.id,
          category: "CAPITAL_INJECTION",
          referenceId: investor.id,
          description: `Primary Share Issuance (${normalizedRoundName}): ${normalizedInvestorName} injected Rs ${invAmt.toLocaleString()} for ${investorOwnershipPct}% equity`,
        },
      });
      const valuation = await tx.companyValuation.create({
        data: {
          roundName: normalizedRoundName,
          effectiveDate: transactionDate,
          preMoneyValuation: preVal,
          investmentAmount: invAmt,
          postMoneyValuation,
          totalPreShares,
          newSharesIssued,
          totalPostShares,
          sharePrice,
          valuationMethod: "EQUITY_ROUND",
          leadInvestor: normalizedInvestorName,
          notes: notes || `Primary Share Issuance: ${normalizedInvestorName} acquired ${investorOwnershipPct}% stake.`,
        },
      });
      await tx.shareTransaction.create({
        data: {
          transactionType: "PRIMARY_ISSUANCE",
          toPartnerId: investor.id,
          toPartnerName: normalizedInvestorName,
          shareCount: newSharesIssued,
          sharePrice,
          totalAmount: invAmt,
          equityPercentageTransferred: investorOwnershipPct,
          depositAccountId: treasuryAccount.id,
          settlementType: "COMPANY_TREASURY",
          valuationRoundId: valuation.id,
          date: transactionDate,
          notes: `Issued ${newSharesIssued.toLocaleString()} primary shares in ${normalizedRoundName} at Rs ${sharePrice}/share.`,
        },
      });
      await postShareIssuanceAccounting({
        investorPartner: investor,
        valuationRecord: valuation,
        invAmt,
        newSharesIssued,
        depositAccountId: treasuryAccount.id,
        cashAccountCode: mappedAccount.accountCode,
        idempotencyKey,
        referenceNumber: payloadHash,
        transactionDate,
        throwOnError: true,
      }, { client: tx, throwOnError: true, throwOnIdempotencyConflict: true });

      return {
        alreadyProcessed: false,
        valuation,
        investor,
        metrics: {
          preMoneyValuation: preVal,
          investmentAmount: invAmt,
          postMoneyValuation,
          sharePrice,
          newSharesIssued,
          investorOwnershipPct,
          totalPostShares,
        },
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    res.json({
      success: true,
      alreadyProcessed: outcome.alreadyProcessed,
      message: outcome.alreadyProcessed
        ? "This share issuance was already recorded."
        : `Successfully issued ${outcome.metrics.newSharesIssued.toLocaleString()} new shares to ${normalizedInvestorName}. Post-Money Valuation is Rs ${outcome.metrics.postMoneyValuation.toLocaleString()} and Treasury capital was updated.`,
      valuation: outcome.valuation,
      investor: outcome.investor,
      metrics: outcome.metrics,
    });
  } catch (error) {
    console.error("Issue New Shares Error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "SHARE_ISSUANCE_ERROR",
      message: error.message || "Share issuance could not be recorded.",
    });
  }
};

// Secondary Share Transfer / Investor Personal Share Sale / Company Share Buyback
export const transferOrSellShare = async (req, res) => {
  try {
    const {
      sellerPartnerId,
      transferType = "PEER_TO_PEER", // PEER_TO_PEER, COMPANY_BUYBACK
      sharesToTransfer,
      sharePrice,
      // Buyer details if Peer-to-Peer
      buyerType = "EXISTING_PARTNER", // EXISTING_PARTNER, NEW_INVESTOR
      buyerPartnerId,
      buyerName,
      buyerEmail,
      buyerPhone,
      buyerRole = "ANGEL_INVESTOR",
      // Company Buyback treasury account
      fromTreasuryAccountId,
      notes,
    } = req.body;

    if (!sellerPartnerId || !sharesToTransfer || Number(sharesToTransfer) <= 0) {
      return res.json({ success: false, message: "Valid Seller and Share Count to transfer are required." });
    }

    if (transferType === "COMPANY_BUYBACK") {
      const result = await requestAccountingActionApproval({
        actionType: "SHARE_BUYBACK",
        requestKey: req.get?.("Idempotency-Key") || req.body?.idempotencyKey || "",
        payload: {
          sellerPartnerId,
          sharesToTransfer,
          sharePrice: sharePrice || 100,
          fromTreasuryAccountId,
          reason: notes,
        },
        actor: {
          accountId: req.auth?.accountId || req.auth?.userId || null,
          role: req.auth?.role,
        },
        auditContext: {
          ipAddress: req.ip || null,
          userAgent: req.get?.("user-agent") || null,
          correlationId: req.correlationId || null,
        },
      });
      return res.status(result.isReplay ? 200 : 202).json({
        success: true,
        alreadyPending: true,
        message: result.isReplay
          ? "This share buyback approval request already exists."
          : "Company share buyback submitted for independent Admin approval.",
        approvalRequest: result.approvalRequest,
      });
    }

    const outcome = await recordPeerShareTransfer({
      sellerPartnerId,
      buyerType,
      buyerPartnerId,
      buyerName,
      buyerEmail,
      buyerPhone,
      buyerRole,
      sharesToTransfer,
      sharePrice: sharePrice || 100,
      notes,
      idempotencyKey: req.get?.("Idempotency-Key") || req.body?.idempotencyKey,
    });
    res.json({
      success: true,
      alreadyProcessed: outcome.alreadyProcessed,
      message: outcome.alreadyProcessed
        ? "This share transfer was already recorded."
        : `Successfully transferred ${outcome.shares.toLocaleString()} shares (${outcome.ownershipPercentage}%) from ${outcome.sellerName} to ${outcome.buyerName}.`,
    });
  } catch (error) {
    console.error("Secondary Share Transfer Error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "SHARE_TRANSFER_ERROR",
      message: error.message || "Share transfer could not be recorded.",
    });
  }
};

// Update Company Valuation Benchmark
export const updateCompanyValuation = async (req, res) => {
  try {
    const { roundName, valuationAmount, valuationMethod = "MANUAL_REVALUATION", notes } = req.body;

    const val = Number(valuationAmount);
    if (!roundName || val <= 0) {
      return res.json({ success: false, message: "Round Name and positive Valuation Amount are required." });
    }

    const partners = await prisma.partnerEquity.findMany({ where: { status: { in: ["ACTIVE", "INACTIVE"] } } });
    const totalShares = partners.reduce((acc, p) => acc + Number(p.shareCount || 0), 0) || 100000;
    const sharePrice = Number((val / totalShares).toFixed(4));

    const valuationRecord = await prisma.companyValuation.create({
      data: {
        roundName: roundName.trim(),
        preMoneyValuation: val,
        investmentAmount: 0,
        postMoneyValuation: val,
        totalPreShares: totalShares,
        newSharesIssued: 0,
        totalPostShares: totalShares,
        sharePrice,
        valuationMethod,
        notes: notes || `Company valuation set to Rs ${val.toLocaleString()}`,
      },
    });

    // Update effective share price across all partners
    await prisma.partnerEquity.updateMany({
      data: { sharePrice },
    });

    res.json({
      success: true,
      message: `Company valuation updated to Rs ${val.toLocaleString()} (Rs ${sharePrice}/share).`,
      valuation: valuationRecord,
    });
  } catch (error) {
    console.error("Update Valuation Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const getPartnershipOverview = async (req, res) => {
  return getCapTableAndValuation(req, res);
};

export const savePartner = async (req, res) => {
  try {
    const { id, partnerName, email, phone, role = "PARTNER", shareCount, ownershipPercentage, initialCapital, currentCapital, notes } = req.body;
    if (!partnerName || !email) {
      return res.json({ success: false, message: "Partner Name and Email are required" });
    }

    const payload = {
      partnerName: partnerName.trim(),
      email: email.trim(),
      phone: phone || "",
      role: role || "PARTNER",
      shareCount: Number(shareCount || 0),
      ownershipPercentage: Number(ownershipPercentage || 0),
      initialCapital: Number(initialCapital || 0),
      currentCapital: currentCapital !== undefined ? Number(currentCapital) : Number(initialCapital || 0),
      notes: notes || null,
    };

    let partner;
    if (id) {
      partner = await prisma.partnerEquity.update({
        where: { id },
        data: payload,
      });
    } else {
      partner = await prisma.partnerEquity.create({
        data: payload,
      });
    }

    res.json({ success: true, message: "Partner saved successfully", partner });
  } catch (error) {
    console.error("Save Partner Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const calculateAndExecuteProfitDistribution = async (req, res) => {
  try {
    const {
      periodStart,
      periodEnd,
      fiscalYear,
      retainedEarningsPercentage = 20,
      calendar,
    } = req.body;

    const resolvedRange = calendar
      ? await resolveCalendarDateRangeInput(periodStart, periodEnd, calendar)
      : { startDate: periodStart, endDate: periodEnd };
    const pStart = resolvedRange.startDate
      ? new Date(resolvedRange.startDate)
      : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const pEnd = resolvedRange.endDate ? new Date(resolvedRange.endDate) : new Date();

    const [orders, operatingExpensesList, partners] = await Promise.all([
      prisma.order.findMany({
        where: {
          date: { gte: BigInt(pStart.getTime()), lte: BigInt(pEnd.getTime()) },
          status: { notIn: ["Cancelled"] },
        },
      }),
      prisma.operatingExpense.findMany({
        where: {
          date: { gte: pStart, lte: pEnd },
        },
      }),
      prisma.partnerEquity.findMany({ where: { status: "ACTIVE" } }),
    ]);

    if (partners.length === 0) {
      return res.json({ success: false, message: "No active partners registered to distribute profit to" });
    }

    // 1. Query Real COGS from General Ledger (Account 5100)
    const cogsJournalResult = await prisma.journalLine.aggregate({
      where: {
        account: { accountCode: "5100" },
        journalEntry: {
          status: "POSTED",
          transactionDate: { gte: pStart, lte: pEnd },
        },
      },
      _sum: { debit: true, credit: true },
    });
    let realCOGS = Number((cogsJournalResult._sum.debit || 0) - (cogsJournalResult._sum.credit || 0));
    let cogsBasis = "POSTED_GL";

    if (realCOGS <= 0 && orders.length > 0) {
      const [costLayers, mfrInventories, productsList] = await Promise.all([
        prisma.manufacturerInventoryCostLayer.findMany({ include: { productionRequest: true } }),
        prisma.manufacturerInventory.findMany({ where: { priceStatus: "APPROVED" } }),
        prisma.product.findMany({ select: { id: true, costPrice: true } }),
      ]);
      const productCosting = calculateFinancialDashboardProductCosts({
        orders,
        costLayers,
        manufacturerInventories: mfrInventories,
        products: productsList,
      });
      realCOGS = Number(productCosting.directCOGS || 0);
      cogsBasis = "OPERATIONAL_ESTIMATE";
    }

    // 2. Query Real Net Revenue from GL (4100 Gross Sales - 4110 Discounts + 4200 Shipping)
    const revenueResult = await prisma.journalLine.aggregate({
      where: {
        account: { accountCode: { in: ["4100", "4200"] } },
        journalEntry: {
          status: "POSTED",
          transactionDate: { gte: pStart, lte: pEnd },
        },
      },
      _sum: { credit: true, debit: true },
    });
    let grossRevenue = Number((revenueResult._sum.credit || 0) - (revenueResult._sum.debit || 0));
    let revenueBasis = "POSTED_GL";
    if (grossRevenue <= 0) {
      grossRevenue = orders.reduce((acc, o) => acc + Number(o.amount || 0), 0);
      revenueBasis = "OPERATIONAL_ESTIMATE";
    }

    // 3. Query Operating Expenses from GL (6000-6999)
    const opexResult = await prisma.journalLine.aggregate({
      where: {
        account: { accountCode: { gte: "6000", lte: "6999" } },
        journalEntry: {
          status: "POSTED",
          transactionDate: { gte: pStart, lte: pEnd },
        },
      },
      _sum: { debit: true, credit: true },
    });
    let totalExpenses = Number((opexResult._sum.debit || 0) - (opexResult._sum.credit || 0));
    let expenseBasis = "POSTED_GL";
    if (totalExpenses <= 0) {
      totalExpenses = operatingExpensesList.reduce((acc, e) => acc + Number(e.amount || 0), 0);
      expenseBasis = "OPERATIONAL_ESTIMATE";
    }

    const retainPct = Number(retainedEarningsPercentage || 20);
    const estimate = buildProfitDistributionEstimate({
      periodStart: pStart,
      periodEnd: pEnd,
      fiscalYear,
      retainedEarningsPercentage: retainPct,
      grossRevenue,
      cogs: realCOGS,
      operatingExpenses: totalExpenses,
      calculationBasis: {
        revenue: revenueBasis,
        cogs: cogsBasis,
        operatingExpenses: expenseBasis,
      },
      partners,
    });

    res.json({
      success: true,
      estimateOnly: true,
      message: "Estimate only. No distribution, payable, payout, or journal was created.",
      estimate,
    });
  } catch (error) {
    console.error("Profit Distribution Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "PROFIT_DISTRIBUTION_ERROR",
      message: error.message || "Profit distribution could not be calculated.",
    });
  }
};

// ==========================================
// 5. ADVANCED LOAN & DEBT FINANCING ENGINE
// ==========================================
export const getInvestorsAndLiabilities = async (req, res) => {
  try {
    const liabilities = await prisma.investorLiability.findMany({
      orderBy: { startDate: "desc" },
    });
    res.json({ success: true, liabilities });
  } catch (error) {
    console.error("Get Liabilities Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const getLoanSchedule = async (req, res) => {
  try {
    const { id } = req.params;
    const loan = await prisma.investorLiability.findUnique({ where: { id } });
    if (!loan) {
      return res.json({ success: false, message: "Loan liability record not found." });
    }

    let schedule = [];
    if (Array.isArray(loan.loanSchedule) && loan.loanSchedule.length > 0) {
      schedule = loan.loanSchedule;
    } else {
      const generated = generateAmortizationSchedule(
        loan.principalAmount,
        loan.interestRate,
        loan.loanTermMonths || 12,
        loan.startDate
      );
      schedule = generated.schedule;
    }

    res.json({
      success: true,
      loan,
      schedule,
    });
  } catch (error) {
    console.error("Get Loan Schedule Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const recordInvestorFinancing = async (req, res) => {
  try {
    const {
      investorName,
      contactPhone,
      contactEmail,
      type = "LONG_TERM_LOAN", // LONG_TERM_LOAN, SHORT_TERM_BORROWING, CREDIT_LINE, EQUITY_INVESTOR
      loanType = "TERM_LOAN",
      principalAmount,
      interestRate = 0,
      loanTermMonths = 12,
      startDate,
      maturityDate,
      depositAccountId,
      notes,
      calendar,
    } = req.body;

    if (calendar && String(calendar).trim().toUpperCase() !== "BS") {
      return res.status(400).json({
        success: false,
        code: "INVALID_CALENDAR",
        message: "Financial dates must use the configured Bikram Sambat calendar.",
      });
    }

    if (!investorName || !principalAmount || !depositAccountId) {
      return res.status(400).json({
        success: false,
        code: "LOAN_DISBURSEMENT_FIELDS_REQUIRED",
        message: "Lender name, principal amount, and the Treasury account receiving the loan proceeds are required.",
      });
    }

    let principalDecimal;
    try {
      principalDecimal = new Prisma.Decimal(String(principalAmount));
    } catch {
      return res.status(400).json({ success: false, code: "INVALID_LOAN_PRINCIPAL", message: "Enter a valid loan principal amount." });
    }
    const principal = Number(principalDecimal.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed(2));
    const rate = Number(interestRate ?? 0);
    const term = Number(loanTermMonths ?? 12);
    if (!principalDecimal.isFinite() || principalDecimal.lessThanOrEqualTo(0) ||
        !principalDecimal.equals(String(principal)) ||
        !Number.isFinite(rate) || rate < 0 ||
        !Number.isInteger(term) || term < 1) {
      return res.status(400).json({
        success: false,
        code: "INVALID_LOAN_TERMS",
        message: "Principal must be a positive NPR amount to two decimals, interest rate must be non-negative, and term must be a positive whole number of months.",
      });
    }
    const resolvedStart = startDate ? await resolveCalendarDateInput(startDate, calendar) : new Date();
    const resolvedMaturity = maturityDate
      ? await resolveCalendarDateInput(maturityDate, calendar)
      : null;
    const start = new Date(resolvedStart);
    if (Number.isNaN(start.getTime())) {
      return res.status(400).json({ success: false, code: "INVALID_LOAN_START_DATE", message: "Enter a valid loan start date." });
    }

    // Generate Amortization Schedule
    const amortization = generateAmortizationSchedule(principal, rate, term, start);

    // Calculate Maturity Date if not provided
    let matDate = resolvedMaturity ? new Date(resolvedMaturity) : new Date(start);
    if (Number.isNaN(matDate.getTime())) {
      return res.status(400).json({ success: false, code: "INVALID_LOAN_MATURITY_DATE", message: "Enter a valid loan maturity date." });
    }
    if (!maturityDate) {
      matDate.setMonth(matDate.getMonth() + term);
    }

    const idempotencyKey = req.body.idempotencyKey || req.headers?.["idempotency-key"];
    const result = await recordLoanDisbursement({
      loanData: {
        investorName: investorName.trim(),
        contactPhone: contactPhone || "",
        contactEmail: contactEmail || "",
        type,
        loanType,
        principalAmount: principal,
        principalPaid: 0,
        interestPaid: 0,
        totalInterestPayable: amortization.totalInterest,
        amountRepaid: 0,
        outstandingBalance: principal,
        interestRate: rate,
        loanTermMonths: term,
        monthlyInstallment: amortization.emi,
        equityGrantedPercentage: 0,
        loanSchedule: amortization.schedule,
        startDate: start,
        maturityDate: matDate,
        status: "ACTIVE",
        notes: notes || null,
      },
      depositAccountId,
      idempotencyKey,
      verifyStartDate: Boolean(startDate),
      verifyMaturityDate: Boolean(maturityDate),
    });

    res.json({
      success: true,
      message: `Financing facility registered. Principal Rs ${principal.toLocaleString()} disbursed to treasury with monthly EMI Rs ${amortization.emi.toLocaleString()}.`,
      record: result.record,
      amortization,
    });
  } catch (error) {
    console.error("Record Financing Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "FINANCING_ERROR",
      message: error.message || "Financing could not be recorded.",
    });
  }
};

export const recordLiabilityRepayment = async (req, res) => {
  try {
    const result = await requestAccountingActionApproval({
      actionType: "LOAN_REPAYMENT",
      requestKey: req.body.idempotencyKey || req.headers?.["idempotency-key"] || "",
      payload: {
        liabilityId: req.body.liabilityId,
        repaymentAmount: req.body.repaymentAmount,
        principalPortion: req.body.principalPortion,
        interestPortion: req.body.interestPortion,
        fromAccountId: req.body.fromAccountId,
        transactionDate: req.body.transactionDate,
        reason: req.body.notes,
      },
      actor: {
        accountId: req.auth?.accountId || req.auth?.userId || null,
        role: req.auth?.role,
      },
      auditContext: {
        ipAddress: req.ip || null,
        userAgent: req.get?.("user-agent") || null,
        correlationId: req.correlationId || null,
      },
    });

    res.status(result.isReplay ? 200 : 202).json({
      success: true,
      alreadyPending: true,
      message: result.isReplay
        ? "This loan repayment approval request already exists."
        : "Loan repayment submitted for independent Admin approval.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Record Repayment Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "LOAN_REPAYMENT_ERROR",
      message: error.message || "Loan repayment could not be recorded.",
    });
  }
};

// ==========================================
// 6. ACCOUNTS PAYABLE & RECEIVABLE SUITE (LIABILITIES & SETTLEMENTS)
// ==========================================
export const getPayablesAndReceivables = async (req, res) => {
  try {
    const [
      storedPayables,
      marketingCpaPayableDocuments,
      storedReceivables,
      accounts,
      manufacturers,
      orders,
      products,
      manufacturerInventories,
      ncmSettlements,
      supplierCashOutflows,
      recentSettlementTransactions,
      settlementReversions,
      distributorSettlementRequests,
      customerReceivableDocuments,
    ] = await Promise.all([
      prisma.accountPayable.findMany({
        orderBy: [{ status: "asc" }, { dueDate: "asc" }, { createdAt: "desc" }],
      }),
      prisma.accountingDocument.findMany({
        where: {
          documentType: "BILL",
          side: "PAYABLE",
          sourceType: "MARKETING_CPA",
        },
        include: { party: true },
        orderBy: [{ status: "asc" }, { dueDate: "asc" }, { createdAt: "desc" }],
      }),
      prisma.accountReceivable.findMany({
        orderBy: [{ status: "asc" }, { dueDate: "asc" }, { createdAt: "desc" }],
      }),
      prisma.financialAccount.findMany({
        where: { status: "ACTIVE" },
        select: { id: true, accountName: true, currentBalance: true, accountType: true },
      }),
      prisma.manufacturer.findMany({
        where: { isActive: true },
        select: { id: true, name: true, email: true, phone: true, city: true },
      }),
      prisma.order.findMany({
        where: {
          status: { notIn: ["Cancelled"] },
        },
        select: {
          id: true,
          date: true,
          amount: true,
          status: true,
          fulfillmentStatus: true,
          manufacturerId: true,
          orderType: true,
          directOrderType: true,
          items: true,
          deliveryOrder: { select: { manufacturerId: true, state: true } },
        },
      }),
      prisma.product.findMany({
        select: { id: true, costPrice: true },
      }),
      prisma.manufacturerInventory.findMany({
        select: { manufacturerId: true, productId: true, agreedCostPrice: true, proposedCostPrice: true },
      }),
      prisma.deliveryFinancialSettlement.findMany({
        where: { settlementState: { notIn: ["SETTLED", "CANCELLED"] } },
      }),
      prisma.cashTransaction.findMany({
        where: { category: "SUPPLIER_PAYMENT" },
        select: { id: true, amount: true, referenceId: true, partyName: true, description: true, fromAccountId: true, date: true },
      }),
      prisma.cashTransaction.findMany({
        where: { category: { in: ["SUPPLIER_PAYMENT", "MARKETING_CPA_PAYOUT", "COD_REMITTANCE", "SALES", "EXPENSE", "REFUND", "RECEIVABLE_COLLECTION"] } },
        include: {
          fromAccount: { select: { id: true, accountName: true, accountType: true } },
          toAccount: { select: { id: true, accountName: true, accountType: true } },
        },
        orderBy: { date: "desc" },
        take: 50,
      }),
      prisma.settlementReversion.findMany({
        orderBy: { revertedAt: "desc" },
        take: 100,
      }),
      prisma.distributorSettlementRequest.findMany({
        where: { status: { in: ["PENDING", "PARTIALLY_PAID"] } },
        include: { distributor: { select: { id: true, name: true } } },
        orderBy: { requestedAt: "desc" },
      }),
      prisma.accountingDocument.findMany({
        where: {
          documentType: { in: ["INVOICE", "DEBIT_NOTE"] },
          side: "RECEIVABLE",
          currency: "NPR",
          status: { in: ["OPEN", "PARTIALLY_PAID", "PAID"] },
          party: { is: { partyType: "CUSTOMER" } },
        },
        include: {
          party: true,
          allocations: {
            where: { allocationType: "CASH" },
            include: {
              cashTransaction: {
                include: { toAccount: { select: { accountName: true } } },
              },
            },
            orderBy: { allocatedAt: "asc" },
          },
        },
        orderBy: [{ status: "asc" }, { dueDate: "asc" }, { createdAt: "desc" }],
      }),
    ]);
    const expensePayableCandidates = storedPayables.filter(isExpenseLinkedPayable);
    const expensePayableIds = expensePayableCandidates.map((payable) => payable.id);
    const expenseSourceIds = [...new Set(expensePayableCandidates
      .filter((payable) => ["EXPENSE", "OPERATING_EXPENSE"].includes(String(payable.referenceType || "").toUpperCase()) && payable.referenceId)
      .map((payable) => payable.referenceId))];
    const expenseSourceConditions = [];
    if (expensePayableIds.length) expenseSourceConditions.push({ payableId: { in: expensePayableIds } });
    if (expenseSourceIds.length) expenseSourceConditions.push({ id: { in: expenseSourceIds } });
    const expenseSources = expenseSourceConditions.length
      ? await prisma.operatingExpense.findMany({
        where: { OR: expenseSourceConditions },
        select: {
          id: true,
          payableId: true,
          amount: true,
          paidAmount: true,
          payableAmount: true,
        },
      })
      : [];
    const reportAsOfDate = new Date();
    const expensePayableReport = buildExpenseLinkedPayableReport({
      payables: expensePayableCandidates,
      expenses: expenseSources,
      asOfDate: reportAsOfDate,
    });
    const expensePayablesById = new Map(expensePayableReport.payables.map((payable) => [payable.id, payable]));
    const reportedStoredPayables = storedPayables.map((payable) => expensePayablesById.get(payable.id) || payable);
    const customerReceiptIds = [...new Set(customerReceivableDocuments.flatMap((document) =>
      document.allocations.map((allocation) => allocation.cashTransaction?.id).filter(Boolean)
    ))];
    const customerReceiptReversions = customerReceiptIds.length
      ? await prisma.settlementReversion.findMany({
          where: {
            reversionType: "CUSTOMER_RECEIPT",
            originalRecordId: { in: customerReceiptIds },
          },
        })
      : [];
    const allSettlementReversions = [...new Map(
      [...settlementReversions, ...customerReceiptReversions].map((reversion) => [reversion.id, reversion]),
    ).values()];

    const marketingCpaPayouts = marketingCpaPayableDocuments.length
      ? await prisma.financialPayout.findMany({
          where: {
            targetType: "MARKETING_CPA_PAYABLE",
            targetId: { in: marketingCpaPayableDocuments.map((document) => document.id) },
            status: { in: ["SETTLED", "REVERSED"] },
          },
          orderBy: { settledAt: "desc" },
          select: {
            id: true,
            targetId: true,
            amount: true,
            status: true,
            settledAt: true,
            initiatedAt: true,
            externalPaymentReference: true,
            bankEvidenceReference: true,
            notes: true,
            financialAccount: { select: { accountName: true } },
          },
        })
      : [];
    const latestMarketingCpaPayoutByDocument = new Map();
    const marketingCpaPayoutHistoryByDocument = new Map();
    for (const payout of marketingCpaPayouts) {
      if (!latestMarketingCpaPayoutByDocument.has(payout.targetId)) {
        latestMarketingCpaPayoutByDocument.set(payout.targetId, payout);
      }
      if (payout.status === "SETTLED") {
        const history = marketingCpaPayoutHistoryByDocument.get(payout.targetId) || [];
        history.unshift({
          id: payout.id,
          date: payout.settledAt || payout.initiatedAt,
          amount: Number(payout.amount),
          settlementAmount: Number(payout.amount),
          adjustmentType: "NONE",
          adjustmentAmount: "0.00",
          accountName: payout.financialAccount?.accountName || "Treasury Account",
          externalPaymentReference: payout.externalPaymentReference,
          bankEvidenceReference: payout.bankEvidenceReference,
          notes: payout.notes || "Marketing CPA payout",
        });
        marketingCpaPayoutHistoryByDocument.set(payout.targetId, history);
      }
    }

    // Merge stored payables and direct-sale COGS payables.
    const payables = [
      ...reportedStoredPayables,
      ...marketingCpaPayableDocuments.map((document) => {
        const latestPayout = latestMarketingCpaPayoutByDocument.get(document.id) || null;
        return {
          id: document.id,
          title: `Marketing CPA - ${document.documentNumber}`,
          payeeName: document.party.displayName,
          category: "MARKETING_CPA",
          referenceType: "MARKETING_CPA_PAYABLE",
          referenceId: document.id,
          totalAmount: Number(document.originalAmount),
          paidAmount: Number(document.allocatedAmount),
          remainingBalance: Number(document.remainingAmount),
          dueDate: document.dueDate,
          invoiceNumber: document.documentNumber,
          status: document.status === "PAID"
            ? "SETTLED"
            : document.status === "CANCELLED"
              ? "CANCELLED"
              : document.status === "PARTIALLY_PAID"
                ? "PARTIALLY_PAID"
                : "UNPAID",
          priority: "HIGH",
          notes: document.notes || "",
          settlementHistory: marketingCpaPayoutHistoryByDocument.get(document.id) || [],
          createdAt: document.createdAt,
          updatedAt: document.updatedAt,
          isAccountingDocument: true,
          latestPayoutId: latestPayout?.id || null,
          latestPayoutAmount: Number(latestPayout?.amount || 0),
          latestPayoutStatus: latestPayout?.status || null,
        };
      }),
    ];

    const subledgerSettlementRequests = distributorSettlementRequests.filter(
      (request) => request.metadata?.settlementBasis === "ACCOUNTING_SUBLEDGER",
    );
    const reservedEarningDocumentIds = [...new Set(
      subledgerSettlementRequests.flatMap((request) =>
        Array.isArray(request.metadata?.earningDocumentIds) ? request.metadata.earningDocumentIds : []
      ),
    )];
    const reservedEarningDocuments = reservedEarningDocumentIds.length
      ? await prisma.accountingDocument.findMany({
          where: {
            id: { in: reservedEarningDocumentIds },
            side: "PAYABLE",
            sourceType: { in: ["DISTRIBUTOR_SERVICE_EARNING", "DISTRIBUTOR_TARGET_BONUS"] },
            status: { in: ["OPEN", "PARTIALLY_PAID"] },
          },
          select: {
            id: true,
            remainingAmount: true,
            party: { select: { sourceEntityId: true } },
          },
        })
      : [];
    // Merge Stored Receivables, NCM COD Remittances, and Direct Sales Receivables
    let receivables = [
      ...storedReceivables,
      ...customerReceivableDocuments.map((document) => ({
        id: document.id,
        title: `Customer Invoice - ${document.documentNumber}`,
        payerName: document.party.displayName,
        category: "CUSTOMER_RECEIVABLE",
        referenceType: document.sourceType,
        referenceId: document.sourceId,
        totalAmount: serializeAccountingDecimal(document.originalAmount),
        receivedAmount: serializeAccountingDecimal(document.allocatedAmount),
        remainingBalance: serializeAccountingDecimal(document.remainingAmount),
        dueDate: document.dueDate,
        invoiceNumber: document.documentNumber,
        status: document.status === "PAID"
          ? "SETTLED"
          : document.status === "PARTIALLY_PAID"
            ? "PARTIALLY_RECEIVED"
            : "UNPAID",
        priority: "HIGH",
        notes: document.notes || "",
        currency: document.currency,
        isAccountingDocument: true,
        allocations: document.allocations.map((allocation) => ({
          id: allocation.id,
          invoiceId: document.id,
          amount: serializeAccountingDecimal(allocation.amount),
          allocationType: allocation.allocationType,
        })),
        collectionHistory: document.allocations.map((allocation) => ({
          id: allocation.cashTransaction?.id || allocation.id,
          receiptId: allocation.cashTransaction?.id || null,
          category: allocation.cashTransaction?.category || null,
          idempotencyKey: allocation.cashTransaction?.idempotencyKey || allocation.idempotencyKey,
          date: allocation.cashTransaction?.date || allocation.allocatedAt,
          amount: serializeAccountingDecimal(allocation.amount),
          cashReceivedAmount: serializeAccountingDecimal(allocation.cashTransaction?.amount || allocation.amount),
          settlementAmount: serializeAccountingDecimal(allocation.amount),
          toAccountId: allocation.cashTransaction?.toAccountId || null,
          accountName: allocation.cashTransaction?.toAccount?.accountName || "Treasury Account",
          tenderMethod: allocation.cashTransaction?.tenderMethod || null,
          evidenceReference: allocation.cashTransaction?.externalPaymentReference || null,
          receivedByAccountId: allocation.cashTransaction?.receivedByAccountId || null,
          notes: allocation.notes || "",
        })),
        createdAt: document.createdAt,
        updatedAt: document.updatedAt,
      })),
    ];

    // 1. Nepal Can Move (NCM) COD Settlements
    ncmSettlements.forEach((s) => {
      const cod = Number(s.codCollected || s.codExpected || 0);
      const fee = Number(s.deliveryFeeActual || s.deliveryFeeExpected || 0);
      if (cod > 0) {
        const existing = receivables.find((r) => r.referenceId === s.id || r.id === s.id);
        if (!existing) {
          receivables.push({
            id: s.id,
            title: `NCM COD Remittance (Order #${s.ncmOrderId || s.deliveryOrder?.ncmOrderId || s.deliveryOrderId?.slice(-6) || "NCM"})`,
            payerName: "Nepal Can Move (NCM)",
            category: "CARRIER_COD_RECEIVABLE",
            referenceType: "DELIVERY_SETTLEMENT",
            referenceId: s.id,
            totalAmount: cod,
            receivedAmount: 0,
            remainingBalance: cod,
            dueDate: null,
            invoiceNumber: s.ncmOrderId ? `NCM-${s.ncmOrderId}` : `NCM-${s.id.slice(0, 6).toUpperCase()}`,
            status: "UNPAID",
            priority: "HIGH",
            notes: `Gross COD due from Nepal Can Move: Rs ${cod}. Carrier fee Rs ${fee}; expected net is Rs ${Math.max(0, Number((cod - fee).toFixed(2)))}. This operational row is not a substitute for 1170 subledger reconciliation.`,
            collectionHistory: [],
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
          });
        }
      }
    });

    const partyReport = buildNonExpensePartyReport({
      payables,
      receivables,
      manufacturers,
      orders,
      products,
      manufacturerInventories,
      supplierCashOutflows,
      distributorSettlementRequests: subledgerSettlementRequests,
      distributorEarningDocuments: reservedEarningDocuments,
      asOfDate: reportAsOfDate,
    });
    const reportedPayables = partyReport.payables;
    const reportedReceivables = partyReport.receivables;

    const financialMetrics = summarizePayablesAndReceivables({
      payables: reportedPayables,
      receivables: reportedReceivables,
      accounts,
    });

    res.json({
      success: true,
      data: {
        payables: reportedPayables,
        receivables: reportedReceivables,
        accounts,
        recentTransactions: (recentSettlementTransactions || []).map((tx) => ({
          id: tx.id,
          date: tx.date || tx.createdAt,
          amount: String(tx.amount || "0"),
          type: tx.type,
          category: tx.category,
          partyName: tx.partyName,
          externalPaymentReference: tx.externalPaymentReference,
          accountName: tx.fromAccount?.accountName || tx.toAccount?.accountName || "Treasury Account",
          accountType: tx.fromAccount?.accountType || tx.toAccount?.accountType || "BANK",
          description: tx.description,
          createdAt: tx.createdAt,
        })),
        settlementReversions: allSettlementReversions.map((rev) => ({
          id: rev.id,
          reversionType: rev.reversionType,
          originalRecordId: rev.originalRecordId,
          originalAmount: String(rev.originalAmount || "0"),
          partyName: rev.partyName,
          accountName: rev.accountName,
          revertReason: rev.revertReason,
          revertedByEmail: rev.revertedByEmail,
          revertedAt: rev.revertedAt,
          restoredStatus: rev.restoredStatus,
          correctionMode: rev.correctionMode,
          evidenceReference: rev.evidenceReference,
          reversalJournalEntryId: rev.reversalJournalEntryId,
        })),
        metrics: {
          ...financialMetrics,
          expenseLinkedPayables: expensePayableReport.summary,
        },
      },
    });
  } catch (error) {
    console.error("Get Payables and Receivables Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const getFinancialPayouts = async (req, res) => {
  try {
    const pagination = getPagination(req.query);
    const status = String(req.query.status || "INITIATED").trim().toUpperCase();
    if (!["INITIATED", "SETTLED", "FAILED"].includes(status)) {
      return res.status(400).json({ success: false, message: "Payout status filter is invalid." });
    }
    const where = { status };
    const [payouts, total] = await prisma.$transaction([
      prisma.financialPayout.findMany({
        where,
        orderBy: { initiatedAt: "desc" },
        skip: pagination.skip,
        take: pagination.limit,
        include: { financialAccount: { select: { id: true, accountName: true, accountType: true } } },
      }),
      prisma.financialPayout.count({ where }),
    ]);
    return res.json(paginatedResponse("payouts", payouts, pagination, total));
  } catch (error) {
    console.error("getFinancialPayouts error:", error);
    return res.status(500).json({ success: false, message: "Unable to load payout lifecycle records." });
  }
};

export const createPayable = async (req, res) => {
  try {
    const { title, payeeName, category, referenceType, referenceId, totalAmount, dueDate, invoiceNumber, priority, notes } = req.body;

    if (!title || !payeeName || !totalAmount) {
      return res.status(400).json({ success: false, message: "Title, Payee Name, and Amount are required." });
    }

    const normalizedCategory = String(category || "OTHER").trim().toUpperCase();
    const expenseCategories = new Set([
      "OPERATING_EXPENSE",
      "OPERATIONAL_EXPENSE",
      "SUPPLIER_INVOICE",
      "SALARY_PAYABLE",
      "SALARIES",
      "RENT",
      "UTILITIES",
      "ELECTRICITY",
      "MARKETING",
      "MAINTENANCE",
      "PRINTING",
      "MISCELLANEOUS",
    ]);
    if (expenseCategories.has(normalizedCategory) || String(referenceType || "").trim().toUpperCase() === "EXPENSE") {
      return res.status(409).json({
        success: false,
        code: "EXPENSE_SOURCE_REQUIRED",
        message: "Operating expenses and supplier bills must be recorded through the expense workflow so the source, payable, and journal stay linked.",
      });
    }
    let amount;
    try {
      amount = parseNprAmountString(totalAmount, "Payable amount", { allowZero: false });
    } catch (error) {
      return res.status(400).json({ success: false, code: error.code || "INVALID_PAYABLE_AMOUNT", message: error.message });
    }

    const payable = await prisma.accountPayable.create({
      data: {
        title: title.trim(),
        payeeName: payeeName.trim(),
        category: normalizedCategory,
        referenceType: referenceType || "MANUAL",
        referenceId: referenceId || "",
        totalAmount: amount,
        paidAmount: 0,
        remainingBalance: amount,
        dueDate: dueDate ? new Date(dueDate) : null,
        invoiceNumber: invoiceNumber || "",
        priority: priority || "MEDIUM",
        status: "UNPAID",
        notes: notes || null,
      },
    });

    res.json({ success: true, message: "Payable liability recorded successfully", payable });
  } catch (error) {
    console.error("Create Payable Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const createReceivable = async (req, res) => {
  try {
    const { title, payerName, category, referenceType, referenceId, totalAmount, dueDate, invoiceNumber, notes } = req.body;
    
    if (!title || !payerName || !totalAmount) {
      return res.json({ success: false, message: "Title, Payer Name, and Amount are required" });
    }

    const amount = Number(totalAmount);
    if (amount <= 0) {
      return res.json({ success: false, message: "Amount must be greater than zero" });
    }

    const receivable = await prisma.accountReceivable.create({
      data: {
        title: title.trim(),
        payerName: payerName.trim(),
        category: category || "CUSTOMER_RECEIVABLE",
        referenceType: referenceType || "MANUAL",
        referenceId: referenceId || "",
        totalAmount: amount,
        receivedAmount: 0,
        remainingBalance: amount,
        dueDate: dueDate ? new Date(dueDate) : null,
        invoiceNumber: invoiceNumber || "",
        status: "UNPAID",
        notes: notes || null,
      },
    });

    res.json({ success: true, message: "Receivable asset recorded successfully", receivable });
  } catch (error) {
    console.error("Create Receivable Error:", error);
    res.json({ success: false, message: error.message });
  }
};

// ==========================================
// PAY TO MANUFACTURER (COGS Payout & Solvency Check)
// ==========================================
export const payManufacturer = async (req, res) => {
  try {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      return res.status(400).json({ success: false, message: "A payout request body is required." });
    }
    const payoutAction = String(req.body.action || "INITIATE").trim().toUpperCase();
    const adminAccountId = req.auth?.accountId || req.auth?.userId || req.auth?.id || req.adminId || null;
    let reviewerAccountId = adminAccountId;
    const requestIdempotencyKey = req.body.idempotencyKey || req.headers?.["idempotency-key"];
    if (payoutAction === "INITIATE" &&
        (typeof requestIdempotencyKey !== "string" ||
         !requestIdempotencyKey.trim() ||
         requestIdempotencyKey.trim().length > 191)) {
      return res.status(400).json({
        success: false,
        code: "IDEMPOTENCY_KEY_REQUIRED",
        message: "A valid caller-supplied payout idempotency key is required.",
      });
    }
    if (payoutAction === "FAIL") {
      const failed = await failFinancialPayout({
        payoutId: req.body.payoutId,
        expectedTargetType: "MANUFACTURER_PAYABLE",
        failureReason: req.body.failureReason,
        failedByAccountId: adminAccountId,
      });
      return res.json(failed);
    }
    if (!["INITIATE", "CONFIRM"].includes(payoutAction)) {
      return res.status(400).json({ success: false, message: "Payout action must be INITIATE, CONFIRM, or FAIL." });
    }
    let payoutRecord = null;
    if (payoutAction === "CONFIRM") {
      if (typeof req.body.payoutId !== "string" || !req.body.payoutId.trim()) {
        return res.status(400).json({ success: false, message: "Payout ID is required.", code: "PAYOUT_ID_REQUIRED" });
      }
      payoutRecord = await prisma.financialPayout.findUnique({ where: { id: req.body.payoutId } });
      if (!payoutRecord || payoutRecord.targetType !== "MANUFACTURER_PAYABLE" || payoutRecord.status !== "INITIATED") {
        return res.status(409).json({ success: false, message: "An initiated manufacturer payout is required.", code: "PAYOUT_NOT_INITIATED" });
      }
      if (req.body.manufacturerId && req.body.manufacturerId !== payoutRecord.targetId) {
        return res.status(409).json({ success: false, message: "Payout does not match the selected manufacturer.", code: "PAYOUT_TARGET_MISMATCH" });
      }
      if (!String(req.body.bankEvidenceReference || "").trim()) {
        return res.status(400).json({ success: false, message: "Bank transfer evidence reference is required before settlement.", code: "PAYOUT_EVIDENCE_REQUIRED" });
      }
      try {
        reviewerAccountId = assertIndependentPayoutReviewer({
          initiatedByAccountId: payoutRecord.initiatedByAccountId,
          reviewerAccountId: adminAccountId,
        });
      } catch (error) {
        return res.status(error.statusCode || 403).json({
          success: false,
          code: error.code,
          message: error.message,
        });
      }
    }
    const manufacturerId = payoutRecord?.targetId || req.body.manufacturerId;
    const amount = payoutRecord
      ? payoutAction === "CONFIRM" && req.body.actualAmount !== undefined
        ? req.body.actualAmount
        : payoutRecord.amount.toString()
      : req.body.amount;
    const fromAccountId = payoutRecord?.financialAccountId || req.body.fromAccountId;
    const notes = payoutRecord?.notes || req.body.notes;
    const externalPaymentReference = payoutRecord
      ? requireExternalPaymentReference(payoutRecord.externalPaymentReference)
      : requireExternalPaymentReference(req.body.externalPaymentReference);
    let payAmount;
    const adjustmentType = String(
      payoutRecord && !(payoutAction === "CONFIRM" && req.body.adjustmentType !== undefined)
        ? payoutRecord.adjustmentType || "NONE"
        : req.body.adjustmentType || "NONE",
    ).toUpperCase();
    let adjustmentAmount;
    try {
      const requestAmount = amount === undefined || amount === null || amount === "" ? "0" : amount;
      const requestAdjustment = payoutRecord && !(payoutAction === "CONFIRM" && req.body.adjustmentAmount !== undefined)
        ? serializeAccountingDecimal(payoutRecord.adjustmentAmount || "0")
        : req.body.adjustmentAmount === undefined || req.body.adjustmentAmount === null || req.body.adjustmentAmount === ""
          ? "0"
          : req.body.adjustmentAmount;
      payAmount = parseNprAmountString(requestAmount, "Payout amount");
      adjustmentAmount = parseNprAmountString(requestAdjustment, "Adjustment amount");
    } catch (error) {
      return res.status(400).json({
        success: false,
        code: error.code || "INVALID_PAYOUT_AMOUNT",
        message: error.message,
      });
    }

    if (!["NONE", "DISCOUNT", "FINE"].includes(adjustmentType) ||
        adjustmentAmount.isNegative() ||
        (adjustmentType === "NONE" && adjustmentAmount.isPositive()) ||
        (adjustmentType !== "NONE" && !adjustmentAmount.isPositive())) {
      return res.status(400).json({ success: false, message: "Choose a valid discount or fine amount, or select no adjustment." });
    }

    if (!manufacturerId || !fromAccountId) {
      return res.status(400).json({
        success: false,
        message: "Manufacturer ID and source treasury account are required.",
      });
    }

    const [
      manufacturer,
      fromAccount,
      orders,
      allProducts,
      inventoryRows,
      pastTransactions,
      directReceivableRecord,
    ] = await Promise.all([
      prisma.manufacturer.findUnique({ where: { id: manufacturerId } }),
      prisma.financialAccount.findUnique({ where: { id: fromAccountId } }),
      prisma.order.findMany({
        where: {
          status: { notIn: ["Cancelled"] },
        },
        select: {
          id: true,
          amount: true,
          status: true,
          fulfillmentStatus: true,
          manufacturerId: true,
          orderType: true,
          directOrderType: true,
          items: true,
        },
      }),
      prisma.product.findMany({ select: { id: true, costPrice: true } }),
      prisma.manufacturerInventory.findMany({
        where: { manufacturerId },
        select: { productId: true, agreedCostPrice: true, proposedCostPrice: true },
      }),
      prisma.cashTransaction.findMany({
        where: {
          OR: [
            { referenceId: manufacturerId },
            { partyName: manufacturerId },
          ],
          category: "SUPPLIER_PAYMENT",
        },
        select: { amount: true, type: true, category: true },
      }),
      prisma.accountReceivable.findFirst({
        where: { referenceType: "MANUFACTURER_DIRECT", referenceId: manufacturerId },
        select: { receivedAmount: true },
      }),
    ]);

    if (!manufacturer) {
      return res.status(404).json({ success: false, message: "Manufacturer not found." });
    }
    if (!fromAccount) {
      return res.status(404).json({ success: false, message: "Source payment account not found." });
    }
    let accountingAccount;
    try {
      accountingAccount = await validateTreasuryPayoutAccount(fromAccount, prisma);
    } catch (error) {
      return res.status(error.statusCode || 409).json({
        success: false,
        message: error.message || "Source Treasury account is not valid for NPR payouts.",
        code: "INVALID_TREASURY_ACCOUNT",
      });
    }

    const productCostMap = new Map(
      allProducts.map((product) => [product.id, accountingDecimal(String(product.costPrice ?? 0))]),
    );
    const inventoryMap = new Map();
    inventoryRows.forEach((inventory) => {
      const price = inventory.agreedCostPrice ?? inventory.proposedCostPrice;
      if (price !== null && price !== undefined) {
        inventoryMap.set(inventory.productId, accountingDecimal(String(price)));
      }
    });

    let totalCogs = accountingDecimal("0");
    let totalDirectReceivable = accountingDecimal("0");
    orders.forEach((order) => {
      const items = parseOrderItems(order.items);
      const orderSales = accountingDecimal(
        pricingSnapshotAmounts(order).finalPayableTotal,
        "Accepted order amount",
      );
      const orderManufacturerId = order.manufacturerId || items[0]?.manufacturerId;
      if (orderManufacturerId !== manufacturerId) return;

      let orderCost = accountingDecimal("0");
      items.forEach((item) => {
        const quantity = accountingDecimal(String(item.quantity || 1));
        const productId = item.productId || item._id || item.id;
        const acceptedCost = item.agreedUnitCogsVatInclusiveAtAcceptance ??
          item.legacyUnitCogsVatInclusiveAtAcceptance;
        const customCost = inventoryMap.get(productId);
        const productCost = productCostMap.get(productId);
        const unitCost = acceptedCost !== null && acceptedCost !== undefined
          ? accountingDecimal(String(acceptedCost), "Accepted manufacturer COGS")
          : customCost && compareDecimals(customCost, "0") > 0
            ? customCost
            : productCost || accountingDecimal("0");
        orderCost = addDecimals(orderCost, multiplyDecimals(quantity, unitCost));
      });
      orderCost = quantizeNprAmount(orderCost);

      const isDirect = String(order.orderType || "").toUpperCase() === "DIRECT_MANUFACTURER" ||
        ["PHONE_ORDER", "HUB_VISIT"].includes(String(order.directOrderType || "").toUpperCase());
      if (isDirect) {
        const margin = subtractDecimals(orderSales, orderCost);
        const receivable = compareDecimals(margin, "0") > 0
          ? quantizeNprAmount(margin)
          : accountingDecimal("0");
        totalDirectReceivable = addDecimals(totalDirectReceivable, receivable);
      } else {
        totalCogs = addDecimals(totalCogs, orderCost);
      }
    });

    let prevPaid = accountingDecimal("0");
    const prevCollected = accountingDecimal(String(directReceivableRecord?.receivedAmount ?? "0"));
    pastTransactions.forEach((transaction) => {
      if (transaction.type === "OUTFLOW") prevPaid = addDecimals(prevPaid, transaction.amount || "0");
    });

    const estimatedPayable = subtractDecimals(totalCogs, prevPaid);
    const remainingPayable = compareDecimals(estimatedPayable, "0") > 0
      ? estimatedPayable
      : accountingDecimal("0");
    const estimatedReceivable = subtractDecimals(totalDirectReceivable, prevCollected);
    const remainingReceivable = compareDecimals(estimatedReceivable, "0") > 0
      ? estimatedReceivable
      : accountingDecimal("0");

    const postedPayable = await getPostedManufacturerPayable(manufacturerId, manufacturer.name);
    const postedOutstanding = accountingDecimal(postedPayable.outstanding);
    if (payAmount.isZero()) {
      payAmount = adjustmentType === "FINE"
        ? addDecimals(postedOutstanding, adjustmentAmount)
        : adjustmentType === "DISCOUNT"
          ? subtractDecimals(postedOutstanding, adjustmentAmount)
          : postedOutstanding;
      if (compareDecimals(payAmount, "0") < 0) payAmount = accountingDecimal("0");
    }

    const settlementAmount = adjustmentType === "DISCOUNT"
      ? addDecimals(payAmount, adjustmentAmount)
      : adjustmentType === "FINE"
        ? subtractDecimals(payAmount, adjustmentAmount)
        : payAmount;
    if (compareDecimals(settlementAmount, "0") <= 0) {
      return res.status(400).json({ success: false, message: "The cash payment and adjustment must settle a positive amount of the manufacturer payable." });
    }

    let availablePostedOutstanding = postedOutstanding;
    if (payoutRecord) {
      const pendingPayouts = await prisma.financialPayout.aggregate({
        where: {
          targetType: "MANUFACTURER_PAYABLE",
          targetId: manufacturerId,
          status: "INITIATED",
          id: { not: payoutRecord.id },
        },
        _sum: { settlementAmount: true },
      });
      availablePostedOutstanding = subtractDecimals(
        postedOutstanding,
        pendingPayouts._sum.settlementAmount || "0",
      );
      if (compareDecimals(availablePostedOutstanding, "0") < 0) {
        availablePostedOutstanding = accountingDecimal("0");
      }
    }
    if (compareDecimals(settlementAmount, availablePostedOutstanding) > 0) {
      return res.status(400).json({
        success: false,
        code: payoutRecord ? "PAYOUT_EXCEEDS_PAYABLE" : undefined,
        message: `Net settlement exceeds the verified posted manufacturer payable. Available outstanding: Rs ${availablePostedOutstanding.toFixed(2)}; net settlement: Rs ${settlementAmount.toFixed(2)}. Complete delivery/accounting posting first or record the excess as an approved manufacturer advance.`,
        postedPayable,
      });
    }

    let payoutConfirmationReason = "";
    if (payoutRecord) {
      if (req.body.settlementNotes !== undefined &&
          (typeof req.body.settlementNotes !== "string" || req.body.settlementNotes.trim().length > 2000)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_PAYOUT_CONFIRMATION_REASON",
          message: "Confirmation reason must be text with no more than 2,000 characters.",
        });
      }
      const detailsChanged =
        compareDecimals(payAmount, payoutRecord.amount) !== 0 ||
        compareDecimals(settlementAmount, payoutRecord.settlementAmount) !== 0 ||
        adjustmentType !== String(payoutRecord.adjustmentType || "NONE").toUpperCase() ||
        compareDecimals(adjustmentAmount, payoutRecord.adjustmentAmount || "0") !== 0;
      payoutConfirmationReason = String(req.body.settlementNotes || "").trim();
      if (detailsChanged && payoutConfirmationReason.length < 3) {
        return res.status(400).json({
          success: false,
          code: "PAYOUT_ADJUSTMENT_REASON_REQUIRED",
          message: "Explain the confirmed payout amount or adjustment difference.",
        });
      }
    }

    if (compareDecimals(settlementAmount, "0") <= 0 && compareDecimals(remainingPayable, "0") === 0) {
      return res.status(400).json({
        success: false,
        message: `No outstanding manufacturer payable for ${manufacturer.name}. (Approved COGS: Rs ${totalCogs.toFixed(2)}, Paid: Rs ${prevPaid.toFixed(2)}, Direct Sales Receivable: Rs ${remainingReceivable.toFixed(2)}; receivables are settled separately.)`,
      });
    }

    let balanceAvailableForPayout = subtractDecimals(
      fromAccount.currentBalance || "0",
      fromAccount.reservedBalance || "0",
    );
    if (payoutRecord) {
      balanceAvailableForPayout = addDecimals(balanceAvailableForPayout, payoutRecord.amount);
    }
    if (compareDecimals(balanceAvailableForPayout, payAmount) < 0) {
      const availableBalance = compareDecimals(balanceAvailableForPayout, "0") > 0
        ? balanceAvailableForPayout
        : accountingDecimal("0");
      return res.status(400).json({
        success: false,
        message: `Insufficient unreserved liquid cash in ${fromAccount.accountName}. Available balance: Rs ${availableBalance.toFixed(2)}, required: Rs ${payAmount.toFixed(2)}.`,
      });
    }

    const idempotencyKey = payoutRecord?.idempotencyKey || requestIdempotencyKey.trim();

    // Check if duplicate transaction with this idempotency key already exists
    const existingTx = await prisma.cashTransaction.findUnique({
      where: { idempotencyKey },
    });
    if (existingTx) {
      return res.status(409).json({
        success: false,
        alreadyProcessed: true,
        message: `This manufacturer payout transaction (Rs ${serializeAccountingDecimal(existingTx.amount)}) has already been processed and recorded.`,
      });
    }

    // Debounce check: prevent duplicate rapid clicks within 4 seconds
    const duplicateRecentTx = await prisma.cashTransaction.findFirst({
      where: {
        referenceId: manufacturerId,
        fromAccountId,
        amount: payAmount.toFixed(2),
        type: "OUTFLOW",
        category: "SUPPLIER_PAYMENT",
        createdAt: { gte: new Date(Date.now() - 4000) },
      },
    });
    if (duplicateRecentTx && payoutAction !== "CONFIRM") {
      return res.status(409).json({
        success: false,
        alreadyProcessed: true,
        message: `Duplicate transaction rejected: an identical payout of Rs ${payAmount.toFixed(2)} to ${manufacturer.name} was just processed moments ago.`,
      });
    }

    if (payoutAction === "INITIATE") {
      const start = await initiateFinancialPayout({
        targetType: "MANUFACTURER_PAYABLE",
        targetId: manufacturerId,
        amount: payAmount.toFixed(2),
        settlementAmount: settlementAmount.toFixed(2),
        adjustmentType,
        adjustmentAmount: adjustmentAmount.toFixed(2),
        financialAccountId: fromAccountId,
        externalPaymentReference,
        idempotencyKey,
        initiatedByAccountId: adminAccountId,
        notes,
        validateTarget: async (tx) => {
          const pendingPayouts = await tx.financialPayout.aggregate({
            where: {
              targetType: "MANUFACTURER_PAYABLE",
              targetId: manufacturerId,
              status: "INITIATED",
            },
            _sum: { settlementAmount: true },
          });
          const pendingAmount = accountingDecimal(String(pendingPayouts._sum.settlementAmount || 0));
          const availableAmount = subtractDecimals(postedOutstanding, pendingAmount);
          return {
            availableAmount: compareDecimals(availableAmount, "0") > 0
              ? availableAmount
              : accountingDecimal("0"),
          };
        },
      });
      return res.status(start.isReplay ? 200 : 201).json({
        ...start,
        message: start.isReplay ? "This manufacturer payout was already initiated." : "Manufacturer payout initiated; funds are reserved pending bank confirmation.",
      });
    }

    const offsetApplied = accountingDecimal("0");
    const payoutNotes = [
      notes,
      payoutConfirmationReason ? `Confirmation adjustment: ${payoutConfirmationReason}` : "",
    ].filter(Boolean).join("\n");

    // Find or create AccountPayable record
    let payable = await prisma.accountPayable.findFirst({
      where: { referenceType: "MANUFACTURER_COGS", referenceId: manufacturerId },
    });

    let history = [];
    if (payable) {
      try {
        history = typeof payable.settlementHistory === "string" ? JSON.parse(payable.settlementHistory) : (payable.settlementHistory || []);
      } catch {
        history = [];
      }
    }

    const settlementEntry = {
      id: Date.now().toString(),
      idempotencyKey,
      date: new Date().toISOString(),
      amount: payAmount.toFixed(2),
      settlementAmount: settlementAmount.toFixed(2),
      adjustmentType,
      adjustmentAmount: adjustmentAmount.toFixed(2),
      offsetAmount: offsetApplied.toFixed(2),
      grossPayable: serializeAccountingDecimal(remainingPayable),
      grossReceivable: serializeAccountingDecimal(remainingReceivable),
      fromAccountId,
      accountName: fromAccount.accountName,
      externalPaymentReference,
      notes: payoutNotes || `Manufacturer payable payout to ${manufacturer.name}`,
    };
    history.push(settlementEntry);

    const newTotalPaid = addDecimals(postedPayable.paid, settlementAmount);
    const remainingAfterPayment = subtractDecimals(postedPayable.recognized, newTotalPaid);
    const finalRemainingPayable = compareDecimals(remainingAfterPayment, "0") > 0
      ? remainingAfterPayment
      : accountingDecimal("0");
    const newStatus = compareDecimals(finalRemainingPayable, "0") === 0 ? "SETTLED" : "PARTIALLY_PAID";

    const description = `Manufacturer payable settlement to ${manufacturer.name}: Cash paid Rs ${payAmount.toFixed(2)}; direct-sales receivable settled separately.${payoutNotes ? ` (${payoutNotes})` : ""}`;

    const { updatedAccount, documentAllocation } = await prisma.$transaction(async (tx) => {
      if (payoutRecord) {
        const freshAccount = await tx.financialAccount.findUnique({ where: { id: fromAccountId } });
        const availableWithoutThisPayout = freshAccount
          ? new Prisma.Decimal(String(freshAccount.currentBalance))
            .minus(new Prisma.Decimal(String(freshAccount.reservedBalance || 0)).minus(payoutRecord.amount))
          : new Prisma.Decimal(0);
        if (!freshAccount || availableWithoutThisPayout.lessThan(payAmount)) {
          throw Object.assign(new Error("Unreserved Treasury balance is insufficient for the confirmed manufacturer payout amount."), {
            statusCode: 409,
            code: "INSUFFICIENT_AVAILABLE_FUNDS",
          });
        }
      }
      const debitedAccount = await tx.financialAccount.updateMany({
        where: {
          id: fromAccountId,
          status: "ACTIVE",
          currentBalance: { gte: payAmount.toFixed(2) },
        },
        data: { currentBalance: { decrement: payAmount.toFixed(2) } },
      });
      if (debitedAccount.count !== 1) {
        throw Object.assign(new Error("Source Treasury account changed before payout."), { statusCode: 409 });
      }
      await tx.cashTransaction.create({
        data: {
          idempotencyKey,
          amount: payAmount.toFixed(2),
          type: "OUTFLOW",
          fromAccountId,
          category: "SUPPLIER_PAYMENT",
          partyName: manufacturer.name,
          referenceId: manufacturer.id,
          externalPaymentReference,
          description,
        },
      });
      if (payable) {
        await tx.accountPayable.update({
            where: { id: payable.id },
            data: {
              totalAmount: postedPayable.recognized,
              paidAmount: serializeAccountingDecimal(newTotalPaid),
              remainingBalance: serializeAccountingDecimal(finalRemainingPayable),
              status: newStatus,
              settlementHistory: history,
            },
          });
      } else {
        await tx.accountPayable.create({
            data: {
              title: `COGS Obligation - ${manufacturer.name}`,
              payeeName: manufacturer.name,
              category: "SUPPLIER_INVOICE",
              referenceType: "MANUFACTURER_COGS",
              referenceId: manufacturer.id,
              totalAmount: postedPayable.recognized,
              paidAmount: serializeAccountingDecimal(newTotalPaid),
              remainingBalance: serializeAccountingDecimal(finalRemainingPayable),
              status: newStatus,
              priority: "HIGH",
              notes: notes || `Production cost COGS settlement`,
              settlementHistory: history,
            },
          });
      }

      const paymentJournal = await postSupplierPaymentAccounting({
        payableId: payable?.id || `MFG-COGS-${manufacturer.id}`,
        payeeName: manufacturer.name,
        amount: payAmount.toFixed(2),
        settlementAmount: settlementAmount.toFixed(2),
        discountAmount: adjustmentType === "DISCOUNT" ? adjustmentAmount.toFixed(2) : "0.00",
        fineAmount: adjustmentType === "FINE" ? adjustmentAmount.toFixed(2) : "0.00",
        fromAccountType: fromAccount.accountType === "CASH" ? "CASH" : "BANK",
        payableAccountCode: "2160",
        cashAccountId: accountingAccount.id,
        supplierId: manufacturer.id,
        idempotencyKey: `SUPPLIER_PAYMENT:${idempotencyKey}`,
        referenceNumber: `MFG-NET-${idempotencyKey.slice(-8)}`,
        client: tx,
      });
      if (!paymentJournal) throw new Error("Accounting journal could not be posted for the manufacturer payout.");
      const documentAllocation = await allocateManufacturerPaymentToDocuments({
        manufacturerId: manufacturer.id,
        amount: settlementAmount.toFixed(2),
        journalEntryId: paymentJournal.id,
        idempotencyKey: `MFG-PAYOUT-ALLOCATION:${idempotencyKey}`,
        notes: `Manufacturer COGS payout ${idempotencyKey}`,
        client: tx,
      });
      if (payoutRecord) {
        const reservationReleased = await tx.financialAccount.updateMany({
          where: { id: payoutRecord.financialAccountId, reservedBalance: { gte: payoutRecord.amount } },
          data: { reservedBalance: { decrement: payoutRecord.amount } },
        });
        if (reservationReleased.count !== 1) {
          throw Object.assign(new Error("Manufacturer payout reservation is missing; settlement was rolled back."), { statusCode: 409, code: "PAYOUT_RESERVATION_MISSING" });
        }
        const settledAt = new Date();
        const payoutUpdate = await tx.financialPayout.updateMany({
          where: { id: payoutRecord.id, status: "INITIATED" },
          data: {
            amount: payAmount,
            settlementAmount,
            adjustmentType,
            adjustmentAmount,
            ...(payoutNotes ? { notes: payoutNotes } : {}),
            status: "SETTLED",
            bankEvidenceReference: String(req.body.bankEvidenceReference).trim(),
            confirmedByAccountId: reviewerAccountId,
            settledAt,
          },
        });
        if (payoutUpdate.count !== 1) {
          throw Object.assign(new Error("Manufacturer payout changed before confirmation; settlement was rolled back."), { statusCode: 409, code: "PAYOUT_STATE_CONFLICT" });
        }
        await recordSystemAudit(
          { actorId: reviewerAccountId, actorRole: "ADMIN", portalSource: "ADMIN" },
          {
            action: "FINANCIAL_PAYOUT_SETTLED",
            entityType: "FinancialPayout",
            entityId: payoutRecord.id,
            beforeState: {
              status: "INITIATED",
              amount: serializeAccountingDecimal(payoutRecord.amount),
              settlementAmount: serializeAccountingDecimal(payoutRecord.settlementAmount),
              adjustmentType: payoutRecord.adjustmentType,
              adjustmentAmount: serializeAccountingDecimal(payoutRecord.adjustmentAmount || "0"),
            },
            afterState: {
              status: "SETTLED",
              bankEvidenceReference: String(req.body.bankEvidenceReference).trim(),
              amount: payAmount.toFixed(2),
              settlementAmount: settlementAmount.toFixed(2),
              adjustmentType,
              adjustmentAmount: adjustmentAmount.toFixed(2),
            },
          },
          { client: tx },
        );
      }
      const updatedAccount = await tx.financialAccount.findUnique({
        where: { id: fromAccountId },
        select: { currentBalance: true },
      });

      return { updatedAccount, documentAllocation };
    });

    res.json({
      success: true,
      message: documentAllocation.unallocatedAmount.greaterThan(0)
      ? `Successfully paid Rs ${payAmount.toFixed(2)} to ${manufacturer.name}. Part of the settlement applies to legacy payable balances not represented by delivery bills.`
      : `Successfully paid Rs ${payAmount.toFixed(2)} to ${manufacturer.name} from ${fromAccount.accountName}. Direct-sales receivables remain separate. Remaining balance in ${fromAccount.accountName}: Rs ${serializeAccountingDecimal(updatedAccount.currentBalance)}`,
      newAccountBalance: serializeAccountingDecimal(updatedAccount.currentBalance),
      netDisbursed: payAmount.toFixed(2),
      offsetApplied: offsetApplied.toFixed(2),
      documentAllocation: serializeAccountingValue(documentAllocation),
      reconciliationRequired: documentAllocation.unallocatedAmount.greaterThan(0),
      ...(payoutRecord ? { payoutStatus: "SETTLED" } : {}),
    });
  } catch (error) {
    console.error("Pay Manufacturer Error:", error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || "Failed to process manufacturer payment." });
  }
};

const finalizeAccountPayablePayout = async (tx, payout, actorId) => {
  const payable = await tx.accountPayable.findUnique({ where: { id: payout.targetId } });
  if (!payable || !["UNPAID", "PARTIALLY_PAID"].includes(payable.status)) {
    throw Object.assign(new Error("Payable is no longer open for settlement."), { statusCode: 409, code: "PAYABLE_NOT_OPEN" });
  }
  assertCustomerRefundPayoutHasNoAdjustments({
    referenceType: payable.referenceType,
    amount: payout.amount,
    settlementAmount: payout.settlementAmount,
    adjustmentType: payout.adjustmentType,
    adjustmentAmount: payout.adjustmentAmount,
  });
  const paymentAmount = new Prisma.Decimal(String(payout.amount));
  const settlementAmount = new Prisma.Decimal(String(payout.settlementAmount));
  const adjustmentAmount = new Prisma.Decimal(String(payout.adjustmentAmount || 0));
  const remaining = new Prisma.Decimal(String(payable.remainingBalance));
  if (settlementAmount.greaterThan(remaining)) {
    throw Object.assign(new Error("Settlement exceeds the payable's current remaining balance."), { statusCode: 409, code: "SETTLEMENT_AMOUNT_EXCEEDS_PAYABLE" });
  }
  const account = await tx.financialAccount.findUnique({ where: { id: payout.financialAccountId } });
  const accountingAccount = await validateTreasuryPayoutAccount(account, tx);
  const nextRemaining = remaining.minus(settlementAmount);
  const nextPaid = new Prisma.Decimal(String(payable.paidAmount)).plus(paymentAmount);
  const nextStatus = nextRemaining.isZero() ? "SETTLED" : "PARTIALLY_PAID";
  let history = [];
  try {
    history = typeof payable.settlementHistory === "string"
      ? JSON.parse(payable.settlementHistory)
      : (payable.settlementHistory || []);
  } catch (error) {
    throw Object.assign(new Error("Payable settlement history is invalid; reconcile it before proceeding."), { statusCode: 409, code: "INVALID_SETTLEMENT_HISTORY", cause: error });
  }
  const settlementEntry = {
    id: payout.id,
    idempotencyKey: payout.idempotencyKey,
    date: new Date().toISOString(),
    amount: paymentAmount.toFixed(2),
    settlementAmount: settlementAmount.toFixed(2),
    adjustmentType: payout.adjustmentType,
    adjustmentAmount: adjustmentAmount.toFixed(2),
    externalPaymentReference: payout.externalPaymentReference,
    bankEvidenceReference: payout.bankEvidenceReference,
    fromAccountId: account.id,
    accountName: account.accountName,
    notes: payout.notes || "Payable settlement",
  };
  const cashCategory = payable.category === "SUPPLIER_INVOICE" ? "SUPPLIER_PAYMENT"
    : payable.category === "PARTNER_DISTRIBUTION" ? "DRAWINGS"
      : payable.category === "ASSET_PURCHASE" ? "ASSET_PURCHASE"
        : payable.category === "LOAN_NOTE" ? "LOAN_REPAYMENT" : "EXPENSE";

  const debit = await tx.financialAccount.updateMany({
    where: { id: account.id, status: "ACTIVE", currentBalance: { gte: paymentAmount } },
    data: { currentBalance: { decrement: paymentAmount } },
  });
  if (debit.count !== 1) {
    throw Object.assign(new Error("Treasury balance is insufficient or changed."), { statusCode: 409, code: "INSUFFICIENT_FUNDS" });
  }
  const claimed = await tx.accountPayable.updateMany({
    where: {
      id: payable.id,
      paidAmount: payable.paidAmount,
      remainingBalance: payable.remainingBalance,
      status: payable.status,
    },
    data: {
      paidAmount: nextPaid,
      remainingBalance: nextRemaining,
      status: nextStatus,
      settlementHistory: [...history, settlementEntry],
    },
  });
  if (claimed.count !== 1) {
    throw Object.assign(new Error("Payable changed during payout confirmation."), { statusCode: 409, code: "PAYABLE_CONCURRENCY_CONFLICT" });
  }
  if (["ADMIN_STOCK_TRANSFER_FREIGHT", "ADMIN_STOCK_TRANSFER_NCM_FREIGHT"].includes(payable.referenceType)) {
    const shipment = await tx.stockTransferShipment.findUnique({
      where: { id: payable.referenceId },
      select: { id: true, freightCharge: true },
    });
    if (!shipment || shipment.freightCharge === null) {
      throw Object.assign(new Error("The stock-transfer freight record linked to this payable is missing."), {
        statusCode: 409,
        code: "STOCK_TRANSFER_FREIGHT_LINK_MISSING",
      });
    }
    const freightCharge = new Prisma.Decimal(String(shipment.freightCharge));
    const settledFreightAmount = nextStatus === "SETTLED"
      ? freightCharge
      : Prisma.Decimal.min(nextPaid, freightCharge);
    await tx.stockTransferShipment.update({
      where: { id: shipment.id },
      data: {
        freightPaidAmount: settledFreightAmount,
        freightSettlementStatus: nextStatus === "SETTLED"
          ? "SETTLED"
          : nextPaid.greaterThan(0)
            ? "PARTIALLY_SETTLED"
            : "PENDING_ADMIN_SETTLEMENT",
      },
    });
  }
  await tx.cashTransaction.create({
    data: {
      idempotencyKey: payout.idempotencyKey,
      amount: paymentAmount,
      type: "OUTFLOW",
      fromAccountId: account.id,
      category: cashCategory,
      partyName: payable.payeeName,
      referenceId: payable.id,
      externalPaymentReference: payout.externalPaymentReference,
      description: `Settlement of ${payable.title} to ${payable.payeeName}`,
    },
  });
  let payableAccountCode = "2110";
  if (["CUSTOMER_REFUND", "CUSTOMER_EXCHANGE_REFUND"].includes(payable.referenceType)) {
    if (payable.referenceType === "CUSTOMER_REFUND") {
      await ensureCustomerReturnAccountingForSettlement({
        client: tx,
        returnId: payable.referenceId,
      });
    }
    const journalSource = payable.referenceType === "CUSTOMER_REFUND"
      ? { sourceType: "SALES_RETURN", sourceId: payable.referenceId }
      : { sourceType: "ORDER_EXCHANGE", sourceId: `EXCHANGE-${payable.referenceId}` };
    const refundJournal = await tx.journalEntry.findFirst({
      where: {
        ...journalSource,
        status: "POSTED",
      },
      include: {
        lines: {
          where: { account: { is: { accountCode: { in: ["2110", "2140"] } } } },
          include: { account: { select: { accountCode: true } } },
        },
      },
    });
    const payableLine = refundJournal?.lines?.find((line) =>
      ["2110", "2140"].includes(line.account?.accountCode)
    );
    if (!payableLine) {
      throw Object.assign(
        new Error("The customer refund's posted accounting payable is missing; settlement was not recorded."),
        { statusCode: 409, code: "REFUND_ACCOUNTING_JOURNAL_MISSING" },
      );
    }
    payableAccountCode = payableLine.account.accountCode;
  }
  const journal = await postSupplierPaymentAccounting({
    payableId: payable.id,
    payeeName: payable.payeeName,
    amount: paymentAmount,
    settlementAmount,
    discountAmount: payout.adjustmentType === "DISCOUNT" ? adjustmentAmount : "0.00",
    fineAmount: payout.adjustmentType === "FINE" ? adjustmentAmount : "0.00",
    fromAccountType: account.accountType === "CASH" ? "CASH" : "BANK",
    cashAccountId: accountingAccount.id,
    accountingPartyId: payable.accountingPartyId,
    payableAccountCode,
    idempotencyKey: `SUPPLIER_PAYMENT:${payout.idempotencyKey}`,
    client: tx,
  });
  if (!journal?.id) throw new Error("Accounts-payable settlement journal could not be posted.");
  if (payable.accountingPartyId) {
    const billSourceTypeByReferenceType = new Map([
      ["ADMIN_GOODS_PURCHASE", "ADMIN_GOODS_PURCHASE"],
      ["ADMIN_GIFT_PURCHASE", "ADMIN_GIFT_PURCHASE"],
      ["ADMIN_STOCK_TRANSFER_FREIGHT", "ADMIN_STOCK_TRANSFER_FREIGHT"],
      ["ADMIN_STOCK_TRANSFER_NCM_FREIGHT", "ADMIN_STOCK_TRANSFER_NCM_FREIGHT"],
      ["EXPENSE", "OPERATING_EXPENSE"],
    ]);
    const billSourceType = billSourceTypeByReferenceType.get(payable.referenceType) || "OPERATING_EXPENSE";
    const billDocument = await tx.accountingDocument.findFirst({
      where: {
        partyId: payable.accountingPartyId,
        side: "PAYABLE",
        documentType: "BILL",
        sourceType: billSourceType,
        sourceId: payable.referenceId,
      },
    });
    if (!billDocument) {
      throw Object.assign(
        new Error("The supplier bill document linked to this payable is missing."),
        {
          statusCode: 409,
          code: billSourceType === "OPERATING_EXPENSE"
            ? "EXPENSE_BILL_DOCUMENT_MISSING"
            : "PAYABLE_BILL_DOCUMENT_MISSING",
        },
      );
    }
    const allocation = await allocatePaymentToDocuments({
      partyId: payable.accountingPartyId,
      side: "PAYABLE",
      amount: settlementAmount,
      journalEntryId: journal.id,
      allocationType: "CASH",
      targetDocumentIds: [billDocument.id],
      idempotencyKey: `ACCOUNT_PAYABLE_PAYOUT:${payout.id}`,
    }, { client: tx });
    if (!allocation.unallocatedAmount.isZero()) {
      throw Object.assign(
        new Error("The payable settlement could not be fully allocated to its supplier bill."),
        { statusCode: 409, code: "EXPENSE_BILL_ALLOCATION_FAILED" },
      );
    }
  }
  if (payable.category === "PARTNER_DISTRIBUTION" && payable.referenceId) {
    const partnerId = payable.referenceId.split("#")[1];
    if (partnerId) {
      await tx.partnerEquity.updateMany({
        where: { id: partnerId },
        data: { totalDistributionsReceived: { increment: Number(paymentAmount) } },
      });
    }
  }
  await recordSystemAudit(
    { actorId, actorRole: "ADMIN", portalSource: "ADMIN" },
    {
      action: "ACCOUNT_PAYABLE_PAYOUT_SETTLED",
      entityType: "AccountPayable",
      entityId: payable.id,
      beforeState: { remainingBalance: remaining.toFixed(2), status: payable.status },
      afterState: {
        remainingBalance: nextRemaining.toFixed(2),
        status: nextStatus,
        payoutId: payout.id,
        journalEntryId: journal.id,
      },
    },
    { client: tx },
  );
  return { payableId: payable.id, journalEntryId: journal.id, remainingBalance: nextRemaining, status: nextStatus };
};

export const settlePayable = async (req, res) => {
  try {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      return res.status(400).json({ success: false, message: "A JSON payable settlement body is required." });
    }
    const payoutAction = String(req.body.action || "INITIATE").trim().toUpperCase();
    const adminAccountId = req.auth?.accountId || req.auth?.userId || req.auth?.id || req.adminId || null;
    if (payoutAction === "CONFIRM" || payoutAction === "FAIL") {
      if (typeof req.body.payoutId !== "string" || !req.body.payoutId.trim()) {
        return res.status(400).json({ success: false, message: "Payout ID is required.", code: "PAYOUT_ID_REQUIRED" });
      }
      const payout = await prisma.financialPayout.findUnique({ where: { id: req.body.payoutId } });
      if (!payout) return res.status(404).json({ success: false, message: "Payout was not found.", code: "PAYOUT_NOT_FOUND" });
      if (payout.targetType === "MANUFACTURER_PAYABLE") return payManufacturer(req, res);
      if (payout.targetType === "ACCOUNT_PAYABLE") {
        const result = payoutAction === "CONFIRM"
          ? await confirmFinancialPayout({
              payoutId: payout.id,
              bankEvidenceReference: req.body.bankEvidenceReference,
              confirmedByAccountId: adminAccountId,
              actualAmount: req.body.actualAmount,
              adjustmentType: req.body.adjustmentType,
              adjustmentAmount: req.body.adjustmentAmount,
              settlementNotes: req.body.settlementNotes,
              validateSettlement: async (tx, confirmed) => {
                const freshPayable = await tx.accountPayable.findUnique({
                  where: { id: confirmed.payout.targetId },
                });
                if (!freshPayable || !["UNPAID", "PARTIALLY_PAID"].includes(freshPayable.status)) {
                  throw Object.assign(new Error("Payable is no longer open for settlement."), {
                    statusCode: 409,
                    code: "PAYABLE_NOT_OPEN",
                  });
                }
                assertCustomerRefundPayoutHasNoAdjustments({
                  referenceType: freshPayable.referenceType,
                  amount: confirmed.amount,
                  settlementAmount: confirmed.settlementAmount,
                  adjustmentType: confirmed.adjustmentType,
                  adjustmentAmount: confirmed.adjustmentAmount,
                });
                const pending = await tx.financialPayout.aggregate({
                  where: {
                    targetType: "ACCOUNT_PAYABLE",
                    targetId: freshPayable.id,
                    status: "INITIATED",
                    id: { not: confirmed.payout.id },
                  },
                  _sum: { settlementAmount: true },
                });
                return {
                  availableAmount: Prisma.Decimal.max(
                    new Prisma.Decimal(String(freshPayable.remainingBalance))
                      .minus(new Prisma.Decimal(String(pending._sum.settlementAmount || 0))),
                    0,
                  ),
                };
              },
              finalizePayout: (tx, currentPayout) => finalizeAccountPayablePayout(tx, currentPayout, adminAccountId),
            })
          : await failFinancialPayout({
              payoutId: payout.id,
              expectedTargetType: "ACCOUNT_PAYABLE",
              failureReason: req.body.failureReason,
              failedByAccountId: adminAccountId,
            });
        return res.status(200).json(result);
      }
      if (payout.targetType === "MARKETING_CPA_PAYABLE") {
        const result = payoutAction === "CONFIRM"
          ? await confirmFinancialPayout({
              payoutId: payout.id,
              bankEvidenceReference: req.body.bankEvidenceReference,
              confirmedByAccountId: adminAccountId,
              finalizePayout: (tx, currentPayout) => finalizeMarketingCpaPayablePayout({
                client: tx,
                payout: currentPayout,
                actorId: adminAccountId,
              }),
            })
          : await failFinancialPayout({
              payoutId: payout.id,
              expectedTargetType: "MARKETING_CPA_PAYABLE",
              failureReason: req.body.failureReason,
              failedByAccountId: adminAccountId,
            });
        return res.status(200).json(result);
      }
      if (payout.targetType !== "DISTRIBUTOR_SETTLEMENT") {
        return res.status(409).json({ success: false, message: "This payout requires a different settlement operation.", code: "PAYOUT_TARGET_MISMATCH" });
      }
      const result = payoutAction === "CONFIRM"
        ? await confirmAdminDistributorSettlement({
            payoutId: payout.id,
            bankEvidenceReference: req.body.bankEvidenceReference,
            adminAccountId,
          })
        : await failAdminDistributorSettlement({
            payoutId: payout.id,
            failureReason: req.body.failureReason,
            adminAccountId,
          });
      return res.status(200).json(result);
    }
    if (payoutAction !== "INITIATE") {
      return res.status(400).json({ success: false, message: "Payout action must be INITIATE, CONFIRM, or FAIL." });
    }
    const { payableId, amount, fromAccountId, notes } = req.body;
    if (!payableId || !fromAccountId) {
      return res.status(400).json({ success: false, message: "Payable ID and source account are required." });
    }
    const idempotencyKey = String(req.body.idempotencyKey || req.headers?.["idempotency-key"] || "").trim();
    if (!/^[A-Za-z0-9._:-]{1,191}$/.test(idempotencyKey)) {
      return res.status(400).json({
        success: false,
        message: "A valid payout idempotency key is required.",
        code: "IDEMPOTENCY_KEY_REQUIRED",
      });
    }
    const externalPaymentReference = req.body.externalPaymentReference === undefined
      ? null
      : requireExternalPaymentReference(req.body.externalPaymentReference);
    const adjustmentType = String(req.body.adjustmentType || "NONE").toUpperCase();

    if (String(payableId).startsWith("AP-MFG-")) {
      req.body.externalPaymentReference = requireExternalPaymentReference(externalPaymentReference);
      const manufacturerId = payableId.replace("AP-MFG-", "");
      req.body.manufacturerId = manufacturerId;
      return payManufacturer(req, res);
    }

    let payable = await prisma.accountPayable.findUnique({ where: { id: payableId } });
    if (payable?.referenceType === "MANUFACTURER_COGS" && payable.referenceId) {
      req.body.externalPaymentReference = requireExternalPaymentReference(externalPaymentReference);
      req.body.manufacturerId = payable.referenceId;
      return payManufacturer(req, res);
    }

    let cashAmountDecimal;
    let adjustmentAmountDecimal;
    try {
      cashAmountDecimal = parseNprAmountString(amount, "Payout amount", { allowZero: false });
      adjustmentAmountDecimal = parseNprAmountString(
        req.body.adjustmentAmount === undefined || req.body.adjustmentAmount === null || req.body.adjustmentAmount === ""
          ? "0"
          : req.body.adjustmentAmount,
        "Adjustment amount",
      );
    } catch (error) {
      return res.status(400).json({ success: false, code: error.code || "INVALID_PAYOUT_AMOUNT", message: error.message });
    }
    if (!["NONE", "DISCOUNT", "FINE"].includes(adjustmentType) || adjustmentAmountDecimal.isNegative() || (adjustmentType === "NONE" && adjustmentAmountDecimal.greaterThan(0)) || (adjustmentType !== "NONE" && !adjustmentAmountDecimal.greaterThan(0))) {
      return res.status(400).json({ success: false, message: "Choose a valid discount or fine amount, or select no adjustment." });
    }
    const payableReduction = adjustmentType === "DISCOUNT"
      ? cashAmountDecimal.plus(adjustmentAmountDecimal)
      : adjustmentType === "FINE"
        ? cashAmountDecimal.minus(adjustmentAmountDecimal)
        : cashAmountDecimal;
    if (!payableReduction.isFinite() || payableReduction.lessThanOrEqualTo(0)) {
      return res.status(400).json({ success: false, message: "The cash payment and adjustment must settle a positive amount of the payable." });
    }

    if (!payable) {
      const accountingDocument = await prisma.accountingDocument.findUnique({
        where: { id: payableId },
        include: { party: true },
      });
      if (accountingDocument) {
        if (
          accountingDocument.documentType !== "BILL" ||
          accountingDocument.side !== "PAYABLE" ||
          accountingDocument.sourceType !== "MARKETING_CPA" ||
          accountingDocument.currency !== "NPR" ||
          accountingDocument.party?.partyType !== "MARKETING_PARTNER"
        ) {
          return res.status(409).json({
            success: false,
            message: "This accounting document is not a supported Marketing CPA payable.",
            code: "UNSUPPORTED_ACCOUNTING_PAYABLE",
          });
        }
        if (adjustmentType !== "NONE" || !adjustmentAmountDecimal.isZero()) {
          return res.status(400).json({
            success: false,
            message: "Marketing CPA payments record cash paid only; discounts, fines, and withholding adjustments are not supported.",
            code: "CPA_ADJUSTMENT_UNSUPPORTED",
          });
        }
        const externalReference = requireExternalPaymentReference(externalPaymentReference);
        const initiated = await initiateFinancialPayout({
          targetType: "MARKETING_CPA_PAYABLE",
          targetId: accountingDocument.id,
          amount: cashAmountDecimal,
          settlementAmount: cashAmountDecimal,
          adjustmentType: "NONE",
          adjustmentAmount: 0,
          financialAccountId: fromAccountId,
          externalPaymentReference: externalReference,
          idempotencyKey,
          initiatedByAccountId: adminAccountId,
          notes,
          validateTarget: async (tx) => {
            const freshDocument = await tx.accountingDocument.findUnique({
              where: { id: accountingDocument.id },
              include: { party: true },
            });
            if (
              !freshDocument ||
              freshDocument.documentType !== "BILL" ||
              freshDocument.side !== "PAYABLE" ||
              freshDocument.sourceType !== "MARKETING_CPA" ||
              freshDocument.currency !== "NPR" ||
              freshDocument.party?.partyType !== "MARKETING_PARTNER" ||
              !["OPEN", "PARTIALLY_PAID"].includes(freshDocument.status)
            ) {
              throw Object.assign(new Error("Marketing CPA bill is no longer open for settlement."), {
                statusCode: 409,
                code: "CPA_PAYABLE_NOT_OPEN",
              });
            }
            const pending = await tx.financialPayout.aggregate({
              where: {
                targetType: "MARKETING_CPA_PAYABLE",
                targetId: freshDocument.id,
                status: "INITIATED",
              },
              _sum: { settlementAmount: true },
            });
            const availableAmount = new Prisma.Decimal(String(freshDocument.remainingAmount))
              .minus(new Prisma.Decimal(String(pending._sum.settlementAmount || 0)));
            await validateTreasuryPayoutAccount(
              await tx.financialAccount.findUnique({ where: { id: fromAccountId } }),
              tx,
            );
            return { availableAmount: Prisma.Decimal.max(availableAmount, 0) };
          },
        });
        return res.status(initiated.isReplay ? 200 : 201).json({
          ...initiated,
          message: initiated.isReplay
            ? "This Marketing CPA bill payout was already initiated."
            : "Marketing CPA cash payout initiated; funds are reserved pending evidence confirmation.",
        });
      }
      const distributorSettlement = await prisma.distributorSettlementRequest.findUnique({
        where: { id: payableId },
      });
      if (!distributorSettlement) {
        return res.status(404).json({ success: false, message: "Payable record not found" });
      }
      if (adjustmentType !== "NONE" || !adjustmentAmountDecimal.isZero()) {
        return res.status(400).json({
          success: false,
          message: "Distributor settlement requests cannot be paid with an unapproved discount or fine.",
        });
      }
      const result = await initiateAdminDistributorSettlement({
        settlementId: distributorSettlement.id,
        amount: cashAmountDecimal.toFixed(2),
        financialAccountId: fromAccountId,
        externalPaymentReference: requireExternalPaymentReference(externalPaymentReference),
        idempotencyKey,
        adminNotes: notes,
        adminAccountId,
      });
      return res.status(result.isReplay ? 200 : 201).json(result);
    }

    if (payable.referenceType === "DISTRIBUTOR_SETTLEMENT") {
      if (adjustmentType !== "NONE" || !adjustmentAmountDecimal.isZero()) {
        return res.status(400).json({
          success: false,
          message: "Distributor settlement requests cannot be paid with an unapproved discount or fine.",
        });
      }
      const result = await initiateAdminDistributorSettlement({
        settlementId: payable.referenceId,
        amount,
        financialAccountId: fromAccountId,
        externalPaymentReference: requireExternalPaymentReference(externalPaymentReference),
        idempotencyKey,
        adminNotes: notes,
        adminAccountId,
      });
      return res.status(result.isReplay ? 200 : 201).json(result);
    }

    assertCustomerRefundPayoutHasNoAdjustments({
      referenceType: payable.referenceType,
      amount: cashAmountDecimal,
      settlementAmount: payableReduction,
      adjustmentType,
      adjustmentAmount: adjustmentAmountDecimal,
    });

    if (payable.status === "SETTLED") {
      const lastSettlement = (() => { try { const h = typeof payable.settlementHistory === "string" ? JSON.parse(payable.settlementHistory) : (payable.settlementHistory || []); return h[h.length - 1] || null; } catch { return null; } })();
      return res.status(409).json({
        success: false,
        alreadySettled: true,
        message: `This payable "${payable.title}" has already been completely settled. No further payments can be made.`,
        settledAt: lastSettlement?.date || payable.updatedAt,
        settledAmount: payable.paidAmount,
        settledTo: lastSettlement?.accountName || null,
      });
    }

    if (payableReduction.greaterThan(new Prisma.Decimal(String(payable.remainingBalance)))) {
      return res.json({
        success: false,
        message: `Net settlement (Rs ${payableReduction.toFixed(2)}) cannot exceed remaining balance (Rs ${new Prisma.Decimal(String(payable.remainingBalance)).toFixed(2)}). Check the cash amount and adjustment.`,
      });
    }

    const fromAccount = await prisma.financialAccount.findUnique({ where: { id: fromAccountId } });
    if (!fromAccount) {
      return res.json({ success: false, message: "Source account not found" });
    }

    const initiated = await initiateFinancialPayout({
      targetType: "ACCOUNT_PAYABLE",
      targetId: payable.id,
      amount: cashAmountDecimal,
      settlementAmount: payableReduction,
      adjustmentType,
      adjustmentAmount: adjustmentAmountDecimal,
      financialAccountId: fromAccountId,
      externalPaymentReference,
      idempotencyKey,
      initiatedByAccountId: adminAccountId,
      notes,
      validateTarget: async (tx) => {
        const freshPayable = await tx.accountPayable.findUnique({ where: { id: payable.id } });
        if (!freshPayable || !["UNPAID", "PARTIALLY_PAID"].includes(freshPayable.status)) {
          throw Object.assign(new Error("Payable is no longer open for settlement."), { statusCode: 409, code: "PAYABLE_NOT_OPEN" });
        }
        const pending = await tx.financialPayout.aggregate({
          where: { targetType: "ACCOUNT_PAYABLE", targetId: payable.id, status: "INITIATED" },
          _sum: { settlementAmount: true },
        });
        const availableAmount = new Prisma.Decimal(String(freshPayable.remainingBalance))
          .minus(new Prisma.Decimal(String(pending._sum.settlementAmount || 0)));
        await validateTreasuryPayoutAccount(
          await tx.financialAccount.findUnique({ where: { id: fromAccountId } }),
          tx,
        );
        return { availableAmount: Prisma.Decimal.max(availableAmount, 0) };
      },
    });
    return res.status(initiated.isReplay ? 200 : 201).json({
      ...initiated,
      message: initiated.isReplay
        ? "This payable payout was already initiated."
        : "Payable payout initiated; funds are reserved pending bank confirmation.",
    });
  } catch (error) {
    console.error("Settle Payable Error:", error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Payable settlement failed.",
      code: error.code || "PAYABLE_SETTLEMENT_ERROR",
    });
  }
};

export const collectReceivable = async (req, res) => {
  let amounts;
  let idempotencyKey;
  let receivableId;
  let toAccountId;
  let adjustmentType;
  let adjustmentAmount;
  let notes;
  let directManufacturerId = null;
  let isDirectManufacturerReceivable = false;
  try {
    const body = req.body || {};
    ({ receivableId, toAccountId, notes } = body);
    amounts = parseReceivableCollectionAmounts({
      amount: body.amount,
      adjustmentAmount: body.adjustmentAmount === undefined || body.adjustmentAmount === "" ? "0" : body.adjustmentAmount,
      adjustmentType: body.adjustmentType,
    });
    adjustmentType = amounts.adjustmentType;
    adjustmentAmount = amounts.adjustmentAmount;

    if (!receivableId || !toAccountId) {
      return res.status(400).json({ success: false, message: "Receivable ID, positive amount, and deposit account are required" });
    }
    idempotencyKey = String(body.idempotencyKey || req.headers?.["idempotency-key"] || "").trim();
    if (!/^[A-Za-z0-9._:-]{1,191}$/.test(idempotencyKey)) {
      return res.status(400).json({
        success: false,
        message: "A valid collection idempotency key is required.",
        code: "IDEMPOTENCY_KEY_REQUIRED",
      });
    }

    const toAccount = await prisma.financialAccount.findUnique({ where: { id: toAccountId } });
    if (!toAccount) {
      return res.json({ success: false, message: "Deposit account not found" });
    }

    // Check if this is a Nepal Can Move (NCM) COD settlement
    const ncmSettlement = await prisma.deliveryFinancialSettlement.findFirst({
      where: { OR: [{ id: receivableId }, { deliveryOrderId: receivableId }] },
    });

    if (ncmSettlement) {
      if (adjustmentType !== "NONE") {
        return res.status(400).json({ success: false, message: "NCM COD settlements already account for courier fees and do not support an additional discount or fine." });
      }
      const result = await requestAccountingActionApproval({
        actionType: "NCM_SETTLEMENT_CONFIRM",
        requestKey: idempotencyKey,
        payload: {
          settlementIds: [ncmSettlement.id],
          financialAccountId: toAccountId,
          expectedNetDeposit: amounts.collectedAmount.toFixed(2),
          reference: req.body?.reference || idempotencyKey,
          notes,
          reason: notes,
          createdBy: req.auth?.email || "ADMIN",
        },
        actor: {
          accountId: req.auth?.accountId || req.auth?.userId || null,
          role: req.auth?.role,
        },
        auditContext: {
          ipAddress: req.ip || null,
          userAgent: req.headers?.["user-agent"] || null,
          correlationId: req.correlationId || null,
        },
      });
      return res.status(result.isReplay ? 200 : 202).json({
        success: true,
        alreadyPending: true,
        message: result.isReplay
          ? "This NCM remittance approval request already exists."
          : `NCM COD remittance submitted for independent Admin approval for ${toAccount.accountName}.`,
        collectedAmount: amounts.collectedAmount.toFixed(2),
        approvalRequest: serializeAccountingValue(result.approvalRequest),
      });
    }

    isDirectManufacturerReceivable = String(receivableId).startsWith("AR-MFG-DIRECT-");
    directManufacturerId = isDirectManufacturerReceivable
      ? String(receivableId).replace("AR-MFG-DIRECT-", "")
      : null;
    if (isDirectManufacturerReceivable && adjustmentType !== "NONE") {
      return res.status(400).json({ success: false, message: "Direct manufacturer margin collections do not support adjustments in this settlement flow." });
    }

    const loadDirectManufacturerSnapshot = async (client) => {
      const sourceReceivablePromise = (async () => {
        const byId = await client.accountReceivable.findUnique({ where: { id: receivableId } });
        if (byId) return byId;
        return client.accountReceivable.findFirst({
          where: { referenceType: "MANUFACTURER_DIRECT", referenceId: directManufacturerId },
        });
      })();
      const [manufacturer, orders, products, manufacturerInventories, sourceReceivable] = await Promise.all([
        client.manufacturer.findUnique({ where: { id: directManufacturerId } }),
        client.order.findMany({
          where: {
            orderType: "DIRECT_MANUFACTURER",
            directOrderType: { in: ["PHONE_ORDER", "HUB_VISIT"] },
            status: { notIn: ["Cancelled"] },
          },
          include: { deliveryOrder: { select: { manufacturerId: true } } },
        }),
        client.product.findMany({ select: { id: true, costPrice: true } }),
        client.manufacturerInventory.findMany({
          where: { manufacturerId: directManufacturerId },
          select: { manufacturerId: true, productId: true, agreedCostPrice: true, proposedCostPrice: true },
        }),
        sourceReceivablePromise,
      ]);
      if (!manufacturer) return null;
      const totalAmount = calculateManufacturerDirectReceivableTotal({
        manufacturerId: directManufacturerId,
        orders,
        products,
        manufacturerInventories,
      });
      const receivedAmount = sourceReceivable?.receivedAmount || "0";
      if (compareDecimals(receivedAmount, totalAmount) > 0) {
        const error = new Error("Recorded direct-manufacturer collections exceed the current source receivable; reconcile the source before collecting again.");
        error.statusCode = 409;
        error.code = "RECEIVABLE_SOURCE_INCONSISTENT";
        throw error;
      }
      return {
        manufacturer,
        sourceReceivable,
        totalAmount,
        receivedAmount,
        remainingBalance: subtractDecimals(totalAmount, receivedAmount),
      };
    };

    let receivable;
    let directSnapshot = null;
    if (isDirectManufacturerReceivable) {
      directSnapshot = await loadDirectManufacturerSnapshot(prisma);
      if (!directSnapshot) {
        return res.status(404).json({ success: false, message: "Direct manufacturer receivable source not found." });
      }
      receivable = directSnapshot.sourceReceivable;
    } else {
      receivable = await prisma.accountReceivable.findUnique({ where: { id: receivableId } });
      if (!receivable) {
        return res.json({ success: false, message: "Receivable record not found" });
      }
      if (receivable.referenceType === "MANUFACTURER_DIRECT" && receivable.referenceId) {
        isDirectManufacturerReceivable = true;
        directManufacturerId = receivable.referenceId;
        directSnapshot = await loadDirectManufacturerSnapshot(prisma);
        if (!directSnapshot) {
          return res.status(404).json({ success: false, message: "Direct manufacturer receivable source not found." });
        }
        receivable = directSnapshot.sourceReceivable || receivable;
      }
    }

    const expectedReferenceId = isDirectManufacturerReceivable ? directManufacturerId : receivable.id;
    const history = readCollectionHistory(receivable?.collectionHistory ?? []);
    const existingTx = await prisma.cashTransaction.findUnique({ where: { idempotencyKey } });
    if (existingTx) {
      const replay = classifyReceivableCollectionReplay({
        existingTransaction: existingTx,
        collectionHistory: history,
        receivableId,
        expectedReferenceId,
        amounts,
        toAccountId,
        notes,
        legacyDescription: isDirectManufacturerReceivable
          ? `Direct sales retail margin collected from ${directSnapshot.manufacturer.name}${notes ? ` - ${notes}` : ""}`
          : null,
      });
      if (replay === "REPLAY") {
        return res.status(409).json({
          success: false,
          alreadyProcessed: true,
          collectedAmount: amounts.collectedAmount.toFixed(2),
          message: `This collection transaction (Rs ${serializeAccountingDecimal(existingTx.amount)}) has already been recorded and processed into the ledger.`,
        });
      }
      return res.status(409).json({
        success: false,
        code: "IDEMPOTENCY_KEY_CONFLICT",
        message: "This idempotency key is already associated with a different collection payload.",
      });
    }

    const duplicateRecentTx = await prisma.cashTransaction.findFirst({
      where: {
        referenceId: expectedReferenceId,
        toAccountId,
        amount: amounts.collectedAmount.toFixed(2),
        type: "INFLOW",
        createdAt: { gte: new Date(Date.now() - 4000) },
      },
    });
    if (duplicateRecentTx) {
      return res.status(409).json({
        success: false,
        alreadyProcessed: true,
        collectedAmount: amounts.collectedAmount.toFixed(2),
        message: `Duplicate transaction rejected: an identical collection of Rs ${amounts.collectedAmount.toFixed(2)} was just recorded moments ago. Please check transaction history.`,
      });
    }

    if (!isDirectManufacturerReceivable && receivable.status === "SETTLED") {
      const storedHistory = readCollectionHistory(receivable.collectionHistory ?? []);
      const lastCollection = storedHistory[storedHistory.length - 1] || null;
      return res.status(409).json({
        success: false,
        alreadySettled: true,
        message: `This receivable "${receivable.title}" has already been fully collected. No further collection can be made.`,
        settledAt: lastCollection?.date || receivable.updatedAt,
        collectedAmount: serializeAccountingDecimal(receivable.receivedAmount),
        collectedTo: lastCollection?.accountName || null,
      });
    }

    const currentBalance = isDirectManufacturerReceivable
      ? directSnapshot.remainingBalance
      : receivable.remainingBalance;
    if (compareDecimals(amounts.settlementAmount, currentBalance) > 0) {
      return res.json({
        success: false,
        code: "RECEIVABLE_AMOUNT_EXCEEDS_BALANCE",
        settlementAmount: amounts.settlementAmount.toFixed(2),
        remainingBalance: serializeAccountingDecimal(currentBalance),
        message: `Net settlement (Rs ${amounts.settlementAmount.toFixed(2)}) cannot exceed remaining balance (Rs ${serializeAccountingDecimal(currentBalance)}). Check the cash amount and adjustment.`,
      });
    }

    const outcome = await prisma.$transaction(async (tx) => {
      let source = receivable;
      let sourceTotal = null;
      let sourceBalance = null;
      let createReceivable = null;
      let sourceParty = receivable?.payerName;

      if (isDirectManufacturerReceivable) {
        const snapshot = await loadDirectManufacturerSnapshot(tx);
        if (!snapshot) {
          const error = new Error("Direct manufacturer receivable source not found.");
          error.statusCode = 404;
          error.code = "RECEIVABLE_NOT_FOUND";
          throw error;
        }
        source = snapshot.sourceReceivable;
        sourceTotal = snapshot.totalAmount;
        sourceBalance = snapshot.remainingBalance;
        sourceParty = snapshot.manufacturer.name;
        if (!source) {
          createReceivable = {
            id: receivableId,
            title: `Direct Sales Margin - ${snapshot.manufacturer.name}`,
            payerName: snapshot.manufacturer.name,
            category: "CUSTOMER_RECEIVABLE",
            referenceType: "MANUFACTURER_DIRECT",
            referenceId: directManufacturerId,
            totalAmount: snapshot.totalAmount.toFixed(2),
            receivedAmount: "0.00",
            remainingBalance: snapshot.totalAmount.toFixed(2),
            status: "UNPAID",
            notes: "Direct manufacturer sales less approved COGS, payable to the platform.",
            collectionHistory: [],
          };
        }
      } else {
        source = await tx.accountReceivable.findUnique({ where: { id: receivable.id } });
        if (!source) {
          const error = new Error("Receivable record not found.");
          error.statusCode = 404;
          error.code = "RECEIVABLE_NOT_FOUND";
          throw error;
        }
        sourceBalance = source.remainingBalance;
        sourceParty = source.payerName;
      }

      return applyReceivableCollection({
        client: tx,
        receivable: source,
        createReceivable,
        totalAmount: sourceTotal,
        balance: sourceBalance,
        amounts,
        idempotencyKey,
        toAccountId,
        toAccountName: toAccount.accountName,
        notes,
        category: isDirectManufacturerReceivable
          ? "SALES"
          : source.category === "CUSTOMER_RECEIVABLE" ? "SALES" : "CAPITAL_INJECTION",
        referenceId: expectedReferenceId,
        partyName: sourceParty || "Direct Manufacturer Sale",
        description: isDirectManufacturerReceivable
          ? `Direct sales retail margin collected from ${sourceParty}${notes ? ` - ${notes}` : ""}`
          : `Collection for ${source.title} from ${sourceParty}`,
        postAccounting: postCustomerPaymentAccounting,
        orderId: source?.referenceId || source?.id || directManufacturerId,
        customerName: sourceParty,
        depositAccountType: toAccount.accountType === "CASH" ? "CASH" : "BANK",
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    return res.json({
      success: true,
      ...outcome,
      message: `Successfully collected Rs ${outcome.collectedAmount} into ${toAccount.accountName}${compareDecimals(adjustmentAmount, "0") > 0 ? ` with Rs ${outcome.adjustmentAmount} ${adjustmentType.toLowerCase()}` : ""}. Remaining: Rs ${outcome.remainingBalance}`,
    });
  } catch (error) {
    console.error("Collect Receivable Error:", error);
    if (error.code === "P2034") {
      return res.status(409).json({
        success: false,
        code: "RECEIVABLE_CONCURRENCY_CONFLICT",
        message: "Receivable source changed during collection; refresh and retry with the same request key.",
      });
    }
    if (error.code === "P2002") {
      const existingTx = idempotencyKey
        ? await prisma.cashTransaction.findUnique({ where: { idempotencyKey } })
        : null;
      const source = directManufacturerId
        ? await prisma.accountReceivable.findFirst({
            where: { referenceType: "MANUFACTURER_DIRECT", referenceId: directManufacturerId },
          })
        : receivableId
          ? await prisma.accountReceivable.findUnique({ where: { id: receivableId } })
          : null;
      if (!existingTx) {
        return res.status(409).json({
          success: false,
          code: "RECEIVABLE_CONCURRENCY_CONFLICT",
          message: "Receivable changed during collection; refresh and retry with the same request key.",
        });
      }
      const replay = amounts
        ? classifyReceivableCollectionReplay({
            existingTransaction: existingTx,
            collectionHistory: readCollectionHistory(source?.collectionHistory ?? []),
            receivableId,
            expectedReferenceId: directManufacturerId || source?.id || receivableId,
            amounts,
            toAccountId,
            notes,
          })
        : "CONFLICT";
      return res.status(409).json({
        success: false,
        alreadyProcessed: replay === "REPLAY",
        code: replay === "CONFLICT" ? "IDEMPOTENCY_KEY_CONFLICT" : "DUPLICATE_COLLECTION",
        message: replay === "CONFLICT"
          ? "This idempotency key is already associated with a different collection payload."
          : "Duplicate transaction rejected by database constraint: this transaction has already been recorded.",
      });
    }
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  }
};

// ==========================================
// SOURCE-AWARE SETTLEMENT CORRECTION (Admin Only)
// Requires evidence, restores source and treasury balances,
// reverses the linked source journal, and records the correction.
// ==========================================
export const revertSettlement = async (req, res) => {
  try {
    if (req.auth?.role !== "ADMIN") {
      return res.status(403).json({ success: false, message: "Only ADMIN role can correct settlements." });
    }

    const {
      type,
      recordId,
      correctionMode,
      revertReason,
      evidenceReference,
      cashTransactionId,
      payoutId,
    } = req.body || {};
    if (type === "RECEIVABLE" && recordId) {
      const document = await prisma.accountingDocument.findUnique({
        where: { id: recordId },
        select: {
          side: true,
          party: { select: { partyType: true } },
          allocations: {
            where: { allocationType: "CASH" },
            select: { cashTransaction: { select: { category: true } } },
          },
        },
      });
      if (
        document?.side === "RECEIVABLE" &&
        document.party?.partyType === "CUSTOMER" &&
        document.allocations.some((allocation) => allocation.cashTransaction?.category === "RECEIVABLE_COLLECTION")
      ) {
        return res.status(409).json({
          success: false,
          code: "CUSTOMER_RECEIPT_CORRECTION_UNSUPPORTED",
          message: "Source-linked customer receipts cannot be corrected until invoice-allocation reversal is available.",
        });
      }
    }
    const result = await requestAccountingActionApproval({
      actionType: "SETTLEMENT_CORRECTION",
      requestKey: req.headers?.["idempotency-key"] || req.body?.idempotencyKey || "",
      payload: {
        type,
        recordId,
        payoutId,
        correctionMode,
        reason: revertReason,
        evidenceReference,
        cashTransactionId,
      },
      actor: {
        accountId: req.auth.accountId || req.auth.userId || req.auth.sub || null,
        role: req.auth.role,
      },
      auditContext: {
        ipAddress: req.ip || null,
        userAgent: req.get?.("user-agent") || null,
        correlationId: req.correlationId || null,
      },
    });
    return res.status(result.isReplay ? 200 : 202).json({
      success: true,
      message: result.isReplay
        ? "This settlement correction request already exists."
        : "Settlement correction submitted for independent Admin approval. No balances or journals change until approval.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Settlement Correction Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "SETTLEMENT_CORRECTION_FAILED",
      message: error.message || "Failed to correct settlement.",
    });
  }
};

// ==========================================
// 7. VAT, CORPORATE TAX POLICY, AND ESTIMATES
// ==========================================
export const getVATAndTaxReport = async (req, res) => {
  try {
    const requestedMonth = req.query.month || getCurrentYearMonth();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_TAX_REPORT_MONTH",
        message: "Tax-report month must use YYYY-MM format.",
      });
    }
    const [year, month] = requestedMonth.split("-").map(Number);
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0, 23, 59, 59, 999);
    const policyDate = requestedMonth === getCurrentYearMonth() ? new Date() : endDate;
    const [postedAccounting, operatingExpenses, fixedAssets, taxPayables, corporateTaxPolicy] = await Promise.all([
      getPostedFinanceSnapshot({ startDate, endDate }),
      prisma.operatingExpense.findMany({ where: { date: { gte: startDate, lte: endDate } } }),
      prisma.fixedAsset.findMany({ where: { status: "ACTIVE" } }),
      prisma.accountPayable.findMany({
        where: { category: "TAX_DUE", status: { in: ["UNPAID", "PARTIALLY_PAID"] } },
      }),
      getCorporateTaxPolicyForDate(policyDate),
    ]);

    const taxableSales = postedAccounting.incomeStatement.netRevenue;
    const cogsTaxable = postedAccounting.incomeStatement.totalCogs;
    const outputVat = postedAccounting.vat.outputVat;
    const inputVat = postedAccounting.vat.inputVat;
    const netVatPayable = postedAccounting.vat.netVatPayable;
    let deductibleMarketing = 0;
    let totalOperatingExpenses = 0;
    operatingExpenses.forEach((exp) => {
      const amt = Number(exp.amount || 0);
      totalOperatingExpenses += amt;
      if ((exp.category || "").toUpperCase() === "MARKETING") {
        deductibleMarketing += amt;
      }
    });

    const taxDepreciationEstimate = buildFixedAssetDepreciationProposal({
      assets: fixedAssets,
      periodName: requestedMonth,
      periodStart: startDate,
      periodEnd: endDate,
      transactionDate: endDate,
    });
    const monthlyTaxDepreciation = taxDepreciationEstimate.taxDepreciationTotal;

    const totalAllowableDeductions = Number((totalOperatingExpenses + monthlyTaxDepreciation).toFixed(2));
    const estimatedTaxableIncome = Math.max(0, Number((taxableSales - cogsTaxable - totalAllowableDeductions).toFixed(2)));
    const incomeTaxCalculation = calculateCorporateIncomeTaxProjection({
      periodTaxableIncome: estimatedTaxableIncome,
      policy: corporateTaxPolicy,
      context: getCorporateTaxContext(req.query),
    });
    const estimatedCorporateTax = incomeTaxCalculation.estimatedTax;
    const corporateTaxRate = incomeTaxCalculation.taxRate;
    const taxSavingsEstimate = (amount) => incomeTaxCalculation.configured
      ? `Rs ${(amount * corporateTaxRate / 100).toFixed(0)} / mo`
      : "Configure a corporate tax policy";

    // Tax planning recommendations
    const taxOptimizationStrategies = [
      {
        title: "Review Asset Depreciation Treatment",
        impact: "HIGH",
        savingsEstimate: taxSavingsEstimate(monthlyTaxDepreciation),
        description: "Confirm the current depreciation treatment and eligibility for each asset class with a qualified tax adviser.",
      },
      {
        title: "Review Marketing & Advertising Expenses",
        impact: "HIGH",
        savingsEstimate: taxSavingsEstimate(deductibleMarketing),
        description: "Keep supporting invoices and confirm which expenses are deductible under the applicable policy before filing.",
      },
      {
        title: "Write Off Damaged & Unsaleable Returned Stock",
        impact: "MEDIUM",
        savingsEstimate: "Full Cost Shield",
        description: "Mark damaged customer returns as 'Damaged Write-Off' instead of holding unsaleable inventory to recognize inventory impairment loss before tax.",
      },
      {
        title: "Input VAT Credit Reclaim on Freight & Shipments",
        impact: "MEDIUM",
        savingsEstimate: `Rs ${inputVat.toFixed(0)} VAT Credit`,
        description: "Ensure courier and freight logistics providers issue registered VAT bills (13%) so input tax is fully subtracted from sales VAT.",
      },
    ];

    res.json({
      success: true,
      data: {
        reportBasis: {
          classification: "MIXED_POSTED_AND_OPERATIONAL_ESTIMATE",
          authoritative: false,
          period: requestedMonth,
          limitations: [
            "The VAT summary uses a posted-accounting snapshot, while the corporate income-tax projection also uses operational expense and asset records.",
            "Fixed-asset tax depreciation is a per-asset estimate and does not implement Nepal IRD pooled tax blocks.",
            "The projection is not a tax assessment or filing; source completeness and tax treatment require qualified review.",
          ],
        },
        vat: {
          period: requestedMonth,
          basis: postedAccounting.basis,
          taxableSales,
          outputVat,
          inputVat,
          netVatPayable,
          vatStatus: netVatPayable >= 0 ? "PAYABLE_TO_IRD" : "INPUT_CREDIT_CARRYFORWARD",
        },
        incomeTax: {
          grossTaxableRevenue: taxableSales,
          totalAllowableDeductions,
          depreciationDeduction: monthlyTaxDepreciation,
          estimatedTaxableIncome,
          annualizedTaxableIncome: incomeTaxCalculation.annualizedTaxableIncome,
          policyConfigured: incomeTaxCalculation.configured,
          taxRate: corporateTaxRate,
          estimatedCorporateTax,
          taxBeforeAdjustments: incomeTaxCalculation.taxBeforeAdjustments,
          discountAmount: incomeTaxCalculation.discountAmount,
          penaltyAmount: incomeTaxCalculation.penaltyAmount,
          appliedRules: incomeTaxCalculation.appliedRules,
          policyFiscalYear: corporateTaxPolicy?.fiscalYear || null,
          policyEffectiveFrom: corporateTaxPolicy?.effectiveFrom || null,
        },
        taxPayables,
        taxOptimizationStrategies,
      },
    });
  } catch (error) {
    console.error("VAT and Tax Report Error:", error);
    res.json({ success: false, message: error.message });
  }
};

// ==========================================
// 8. COMPREHENSIVE FINANCIAL STATEMENTS
// ==========================================
export const getFinancialStatements = async (req, res) => {
  try {
    const { startDate, endDate } = await getFinancialDateRange(req.query);
    const requestedPeriod = req.query.month || `${req.query.startDate || startDate.toISOString()} – ${req.query.endDate || endDate.toISOString()}`;
    const startTimestamp = BigInt(startDate.getTime());
    const endTimestamp = BigInt(endDate.getTime());

    const [
      orders,
      products,
      operatingExpensesList,
      accounts,
      fixedAssets,
      partners,
      liabilities,
      customerReturns,
      payables,
      receivables,
      corporateTaxPolicy,
    ] = await Promise.all([
      prisma.order.findMany({
        where: {
          date: { gte: startTimestamp, lte: endTimestamp },
          status: { notIn: ["Cancelled"] },
        },
      }),
      prisma.product.findMany(),
      prisma.operatingExpense.findMany({
        where: {
          date: { gte: startDate, lte: endDate },
        },
      }),
      prisma.financialAccount.findMany({ where: { status: "ACTIVE" } }),
      prisma.fixedAsset.findMany(),
      prisma.partnerEquity.findMany({ where: { status: "ACTIVE" } }),
      prisma.investorLiability.findMany({ where: { status: "ACTIVE" } }),
      prisma.customerReturn.findMany({
        where: {
          returnDate: { gte: startDate, lte: endDate },
          refundStatus: "COMPLETED",
        },
      }),
      prisma.accountPayable.findMany({
        where: { status: { in: ["UNPAID", "PARTIALLY_PAID"] } },
      }),
      prisma.accountReceivable.findMany({
        where: { status: { in: ["UNPAID", "PARTIALLY_RECEIVED"] } },
      }),
      getCorporateTaxPolicyForDate(endDate),
    ]);

    // P&L Calculations
    const grossRevenue = orders.reduce((acc, o) => acc + Number(o.amount || 0), 0);
    const returnsAndAllowances = customerReturns.reduce((acc, r) => acc + Number(r.totalRefundAmount || 0), 0);
    const netRevenue = Math.max(0, grossRevenue - returnsAndAllowances);
    const taxableNetRevenue = Number((netRevenue / 1.13).toFixed(2));

    // COGS (Manufacturer COGS is 13% VAT Inclusive)
    let cogsIncVat = 0;
    const costMap = {};
    products.forEach((p) => { costMap[p.id] = Number(p.costPrice || 0); });
    orders.forEach((ord) => {
      let items = [];
      try { items = typeof ord.items === "string" ? JSON.parse(ord.items) : (ord.items || []); } catch { items = []; }
      items.forEach((item) => {
        const qty = Number(item.quantity || 1);
        const pId = item.productId || item._id || item.id;
        const acceptedUnitCogs = item.legacyUnitCogsVatInclusiveAtAcceptance
          ?? item.agreedUnitCogsVatInclusiveAtAcceptance;
        cogsIncVat += Number(acceptedUnitCogs ?? costMap[pId] ?? 0) * qty;
      });
    });

    const cogs = Number((cogsIncVat / 1.13).toFixed(2));
    const grossProfit = Number((taxableNetRevenue - cogs).toFixed(2));

    // Operating Overhead Expenses Breakdown
    let marketing = 0;
    let rent = 0;
    let electricity = 0;
    let salaries = 0;
    let utilities = 0;
    let maintenance = 0;
    let misc = 0;

    operatingExpensesList.forEach((exp) => {
      const amt = Number(exp.amount || 0);
      const cat = (exp.category || "MISCELLANEOUS").toUpperCase();
      if (cat === "MARKETING") marketing += amt;
      else if (cat === "RENT") rent += amt;
      else if (cat === "ELECTRICITY") electricity += amt;
      else if (cat === "SALARIES") salaries += amt;
      else if (cat === "UTILITIES") utilities += amt;
      else if (cat === "MAINTENANCE") maintenance += amt;
      else misc += amt;
    });

    const totalOpex = marketing + rent + electricity + salaries + utilities + maintenance + misc;

    const depreciation = buildFixedAssetDepreciationProposal({
      assets: fixedAssets,
      periodName: requestedPeriod,
      periodStart: startDate,
      periodEnd: endDate,
      transactionDate: endDate,
    }).financialDepreciationTotal;

    const netOperatingIncome = Number((grossProfit - totalOpex - depreciation).toFixed(2));
    const incomeTaxCalculation = calculateCorporateIncomeTaxProjection({
      periodTaxableIncome: netOperatingIncome,
      policy: corporateTaxPolicy,
      context: getCorporateTaxContext(req.query),
    });
    const incomeTaxEstimate = incomeTaxCalculation.estimatedTax;
    const netIncomeAfterTax = incomeTaxEstimate === null
      ? null
      : Number((netOperatingIncome - incomeTaxEstimate).toFixed(2));

    // Balance Sheet Calculations
    const cashAndEquivalents = accounts.reduce((acc, a) => acc + Number(a.currentBalance || 0), 0);
    const accountsReceivableTotal = receivables.reduce((acc, r) => acc + Number(r.remainingBalance || 0), 0);
    const inventoryValuation = await getPlatformInventoryValuation(products);
    const totalCurrentAssets = Number((cashAndEquivalents + accountsReceivableTotal + inventoryValuation).toFixed(2));

    const fixedAssetsGross = fixedAssets.reduce((acc, a) => acc + Number(a.purchaseCost || 0), 0);
    const accumulatedDep = fixedAssets.reduce((acc, a) => acc + Number(a.accumulatedDepreciation || 0), 0);
    const netFixedAssets = Number((fixedAssetsGross - accumulatedDep).toFixed(2));
    const totalAssets = Number((totalCurrentAssets + netFixedAssets).toFixed(2));

    const accountsPayableTotal = payables.reduce((acc, p) => acc + Number(p.remainingBalance || 0), 0);
    const totalBorrowings = liabilities.reduce((acc, l) => acc + Number(l.outstandingBalance || 0), 0);
    const totalLiabilities = Number((accountsPayableTotal + totalBorrowings).toFixed(2));

    const partnerCapital = partners.reduce((acc, p) => acc + Number(p.currentCapital || 0), 0);
    const retainedEarnings = Number((totalAssets - totalLiabilities - partnerCapital).toFixed(2));
    const totalEquity = Number((partnerCapital + retainedEarnings).toFixed(2));

    // Operational cash-flow estimate; it is not derived from posted journal movements.
    // 1. Operating Cash Inflows / Outflows
    const cashFromCustomers = Number(netRevenue.toFixed(2));
    const cashPaidToSuppliers = Number(cogsIncVat.toFixed(2));
    const cashPaidForOperatingExpenses = Number(totalOpex.toFixed(2));
    const netOperatingCashFlow = Number((cashFromCustomers - cashPaidToSuppliers - cashPaidForOperatingExpenses).toFixed(2));

    // 2. Investing Cash Outflows (Capital Asset Purchases ONLY; Depreciation is Non-Cash)
    const assetAdditionsInPeriod = fixedAssets
      .filter((a) => a.createdAt && new Date(a.createdAt) >= startDate && new Date(a.createdAt) <= endDate)
      .reduce((sum, a) => sum + Number(a.paidAmount || a.purchaseCost || 0), 0);
    const netInvestingCashFlow = -Number(assetAdditionsInPeriod.toFixed(2));

    // 3. Financing Cash Flows (Capital Injections, Loans, Repayments, Drawings)
    const capitalInjectionsInPeriod = partners
      .filter((p) => p.createdAt && new Date(p.createdAt) >= startDate && new Date(p.createdAt) <= endDate)
      .reduce((sum, p) => sum + Number(p.initialCapital || 0), 0);
    const loansDisbursedInPeriod = liabilities
      .filter((l) => l.createdAt && new Date(l.createdAt) >= startDate && new Date(l.createdAt) <= endDate)
      .reduce((sum, l) => sum + Number(l.principalAmount || 0), 0);
    const loanRepaymentsInPeriod = liabilities.reduce((sum, l) => sum + Number(l.principalPaid || 0), 0);
    const partnerDrawingsInPeriod = partners.reduce((sum, p) => sum + Number(p.totalDrawings || 0), 0);

    const netFinancingCashFlow = Number(
      (capitalInjectionsInPeriod + loansDisbursedInPeriod - loanRepaymentsInPeriod - partnerDrawingsInPeriod).toFixed(2)
    );

    // 4. Net Cash Flow & Liquid Cash Reconciliation
    const netCashFlow = Number((netOperatingCashFlow + netInvestingCashFlow + netFinancingCashFlow).toFixed(2));
    const endingCash = cashAndEquivalents;
    const beginningCash = Number((endingCash - netCashFlow).toFixed(2));

    // 5. Indirect Method Operating Cash Flow Reconciliation
    const vatDifference = Number((netRevenue - taxableNetRevenue - (cogsIncVat - cogs)).toFixed(2));
    const indirectReconciliation = {
      netIncome: netIncomeAfterTax,
      depreciationAddback: depreciation,
      taxAndVatAdjustment: vatDifference,
      reconciledOperatingCashFlow: netOperatingCashFlow,
    };

    res.json({
      success: true,
      data: {
        reportBasis: {
          classification: "OPERATIONAL_ESTIMATE_NOT_POSTED_GL",
          authoritative: false,
          period: { startDate, endDate },
          limitations: [
            "Revenue and returns come from operational orders and returns; COGS uses current product costs and a fixed VAT assumption.",
            "Fixed-asset depreciation uses the financial book schedule; tax estimates are maintained separately and are not an IRD filing calculation.",
            "The balance sheet combines operational Treasury, AP/AR, inventory, asset, liability, and partner records rather than posted journal balances.",
            "Cash flows and beginning cash are estimated from operational changes and do not reconcile to posted cash and bank movements.",
            "The report is retained for compatibility and management estimates; use the accounting statements endpoint for posted-ledger reporting.",
          ],
        },
        incomeStatement: {
          period: requestedPeriod,
          grossRevenue,
          returnsAndAllowances,
          taxableNetRevenue,
          cogs,
          grossProfit,
          operatingExpenses: {
            marketing,
            rent,
            electricity,
            salaries,
            utilities,
            maintenance,
            misc,
            total: totalOpex,
          },
          depreciation,
          netOperatingIncome,
          incomeTaxEstimate,
          netIncomeAfterTax,
          corporateTaxPolicyConfigured: incomeTaxCalculation.configured,
          annualizedTaxableIncome: incomeTaxCalculation.annualizedTaxableIncome,
          corporateTaxRate: incomeTaxCalculation.taxRate,
          corporateTaxDiscount: incomeTaxCalculation.discountAmount,
          corporateTaxPenalty: incomeTaxCalculation.penaltyAmount,
          corporateTaxPolicyFiscalYear: corporateTaxPolicy?.fiscalYear || null,
        },
        balanceSheet: {
          assets: {
            currentAssets: {
              cashAndEquivalents,
              accountsReceivable: accountsReceivableTotal,
              inventoryValuation,
              total: totalCurrentAssets,
            },
            fixedAssets: {
              grossCost: fixedAssetsGross,
              accumulatedDepreciation: accumulatedDep,
              netBookValue: netFixedAssets,
            },
            totalAssets,
          },
          liabilities: {
            accountsPayable: accountsPayableTotal,
            loansAndDebt: totalBorrowings,
            totalLiabilities,
          },
          equity: {
            partnerCapital,
            retainedEarnings,
            totalEquity,
          },
          workingCapital: Number((totalCurrentAssets - totalLiabilities).toFixed(2)),
          balanceCheck: totalAssets === Number((totalLiabilities + totalEquity).toFixed(2)),
        },
        cashFlowStatement: {
          operatingActivities: netOperatingCashFlow,
          investingActivities: netInvestingCashFlow,
          financingActivities: netFinancingCashFlow,
          netCashFlow,
          beginningCash,
          endingCash,
          details: {
            cashFromCustomers,
            cashPaidToSuppliers: -cashPaidToSuppliers,
            cashPaidForOperatingExpenses: -cashPaidForOperatingExpenses,
            netOperatingCashFlow,
            assetAdditionsInPeriod: netInvestingCashFlow,
            capitalInjectionsInPeriod,
            loansDisbursedInPeriod,
            loanRepaymentsInPeriod: -loanRepaymentsInPeriod,
            partnerDrawingsInPeriod: -partnerDrawingsInPeriod,
            netFinancingCashFlow,
          },
          indirectReconciliation,
        },
      },
    });
  } catch (error) {
    console.error("Financial Statements Error:", error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message, code: error.code });
  }
};
