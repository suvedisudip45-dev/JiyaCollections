import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import {
  ensureFiscalYearAndPeriod,
} from "../services/accountingPostingEngine.js";
import { getPagination, paginatedResponse } from "../utils/pagination.js";
import { buildTreasuryGlReconciliation } from "../services/treasuryAccountingService.js";
import {
  getConfiguredNepaliDateRange,
  getConfiguredNepaliFiscalPeriod,
  getConfiguredNepaliFiscalYear,
  getNepaliCalendarYears,
  resolveCalendarDateFilterInput,
} from "../services/nepaliFiscalCalendar.js";
import {
  getDeliveryAccountingOutboxStatus,
  validateNcmDeliveryAccountingBackfill,
} from "../services/accountingOutboxService.js";
import { buildPartySubledgerReconciliation } from "../services/partySubledgerReconciliationService.js";
import { buildDirectCashFlowStatement } from "../services/accountingCashFlowService.js";
import {
  BALANCE_REPORT_JOURNAL_STATUSES,
  buildGeneralLedgerBalanceReconciliation,
  getJournalDerivedAccountBalance,
} from "../services/accountingLedgerIntegrityService.js";
import {
  accountingDecimal,
  addDecimals,
  compareDecimals,
  serializeAccountingValue,
  subtractDecimals,
} from "../services/accountingDecimal.js";
import { buildAccountingControlCoverage } from "../services/accountingControlCoverageService.js";
import {
  buildManufacturerLogisticsReconciliation,
  buildManufacturerProductionReconciliation,
} from "../services/manufacturerLogisticsReconciliationService.js";
import { buildCustomerRefundPayableReconciliation } from "../services/customerRefundPayableReconciliationService.js";
import { backfillSettledCustomerReturnAccounting } from "../services/customerRefundAccountingService.js";
import { recordSystemAudit } from "../services/auditService.js";
import { buildCollaborationFeeReceivableReconciliation } from "../services/collaborationFeeReceivableReconciliationService.js";
import {
  getCollaborationFeeCreditApplications as listCollaborationFeeCreditApplications,
} from "../services/collaborationFeeCreditApplicationService.js";
import { buildNcmCarrierFeeReconciliation } from "../services/ncmCarrierFeeReconciliationService.js";
import { buildNcmExchangeCodClearingReconciliation } from "../services/ncmExchangeCodClearingReconciliationService.js";
import { buildNcmOperationalExceptions } from "../services/ncmOperationalExceptionService.js";
import { buildMarketingCpaPayableReconciliation } from "../services/marketingCpaPayableReconciliationService.js";
import { buildFixedAssetReconciliation } from "../services/fixedAssetReconciliationService.js";
import { buildInventoryValuationReconciliation } from "../services/inventoryValuationReconciliationService.js";
import { loadPlatformInventoryValuationSources } from "../services/inventoryValuationSourceService.js";
import { buildAccountingDocumentIntegrityReconciliation } from "../services/accountingDocumentIntegrityReconciliationService.js";
import {
  createAccountingPeriodClosePack,
  getAccountingPeriodCloseChecklist,
  submitAccountingPeriodClose,
  reviewAccountingPeriodClose,
  requestAccountingPeriodReopen,
  reviewAccountingPeriodReopen,
} from "../services/accountingPeriodCloseService.js";
import {
  listAccountingActionApprovals,
  requestAccountingActionApproval,
  reviewAccountingActionApproval,
} from "../services/accountingActionApprovalService.js";
import { getOpenPartyObligations } from "../services/partyObligationAdjustmentService.js";

const getProfitAndLossNetImpact = (account, balance) => {
  if (account.accountType === "REVENUE") {
    return account.normalBalance === "CREDIT" ? balance : subtractDecimals("0", balance);
  }
  if (account.accountType === "EXPENSE") {
    return account.normalBalance === "DEBIT" ? subtractDecimals("0", balance) : balance;
  }
  return accountingDecimal("0");
};

const getGroupedAccountBalance = (account, totals, excludedTotals) => {
  const total = totals.get(account.id);
  const excluded = excludedTotals.get(account.id);
  const debit = subtractDecimals(total?.debit ?? "0", excluded?.debit ?? "0");
  const credit = subtractDecimals(total?.credit ?? "0", excluded?.credit ?? "0");
  return account.normalBalance === "DEBIT"
    ? subtractDecimals(debit, credit)
    : subtractDecimals(credit, debit);
};

const getAccountingAdminActor = (req) => ({
  accountId: req.auth?.accountId || req.auth?.userId || null,
  role: req.auth?.role,
});
const getAccountingRequestKey = (req) =>
  req.headers?.["idempotency-key"] || req.body?.idempotencyKey || "";
const getAccountingAuditContext = (req) => ({
  ipAddress: req.ip || null,
  userAgent: req.get?.("user-agent") || null,
  correlationId: req.correlationId || null,
});

export const backfillSettledCustomerReturnJournal = async (req, res) => {
  const returnId = String(req.params?.returnId || "").trim();
  if (!returnId) {
    return res.status(400).json({
      success: false,
      code: "RETURN_REFUND_CONTEXT_REQUIRED",
      message: "A customer return ID is required.",
    });
  }

  try {
    const journalEntry = await prisma.$transaction(async (tx) => {
      const existingJournal = await tx.journalEntry.findFirst({
        where: { sourceType: "SALES_RETURN", sourceId: returnId, status: "POSTED" },
        select: { id: true },
      });
      if (existingJournal) {
        throw Object.assign(
          new Error("A posted sales-return journal already exists for this return; no backfill was applied."),
          { statusCode: 409, code: "RETURN_REFUND_JOURNAL_EXISTS" },
        );
      }

      const postedJournal = await backfillSettledCustomerReturnAccounting({ client: tx, returnId });
      await recordSystemAudit(
        {
          ...getAccountingAdminActor(req),
          ...getAccountingAuditContext(req),
          portalSource: "ADMIN",
        },
        {
          action: "CUSTOMER_RETURN_ACCOUNTING_BACKFILLED",
          entityType: "CUSTOMER_RETURN",
          entityId: returnId,
          afterState: {
            journalEntryId: postedJournal.id,
            journalNumber: postedJournal.journalNumber || null,
            sourceType: "SALES_RETURN",
          },
        },
        { client: tx },
      );
      return postedJournal;
    });

    return res.json({
      success: true,
      message: "The settled customer return sales journal was backfilled. Refund cash flow was not changed.",
      journalEntry,
    });
  } catch (error) {
    console.error("Backfill Settled Customer Return Journal Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      ...(error.code ? { code: error.code } : {}),
      message: error.message || "Unable to backfill the customer return journal.",
    });
  }
};

const buildPostedLedgerReportBasis = ({ start, end }) => ({
  classification: "POSTED_JOURNAL_LEDGER",
  source: "JournalEntry and JournalLine",
  includedJournalStatuses: [...BALANCE_REPORT_JOURNAL_STATUSES],
  dateField: "JournalEntry.transactionDate",
  period: { start, end },
  sourceCompleteness: "NOT_ESTABLISHED",
  subledgerReconciliation: "NOT_ESTABLISHED",
  accountClassification: "ACCOUNT_CODE_MAP",
  statementIntegrityChecks: [
    "BALANCE_SHEET_BALANCE",
    "CASH_FLOW_RECONCILIATION",
    "UNCLASSIFIED_PROFIT_AND_LOSS",
  ],
  limitations: [
    "Only journal entries in the included posted/reversed statuses are reported; pending and unposted accounting events are excluded.",
    "Balanced journal totals do not establish completeness of source events or operational subledgers.",
    "Opening balances not represented by included journal lines are not reconstructed from operational records.",
  ],
});

// ==========================================
// 1. CHART OF ACCOUNTS (COA)
// ==========================================

export const getChartOfAccounts = async (req, res) => {
  try {
    const accounts = await prisma.account.findMany({
      include: {
        parentAccount: { select: { id: true, accountCode: true, accountName: true } },
      },
      orderBy: { accountCode: "asc" },
    });

    // Group by category for quick high-level summary
    const summary = {
      totalAccounts: accounts.length,
      assetsCount: accounts.filter((a) => a.accountType === "ASSET").length,
      liabilitiesCount: accounts.filter((a) => a.accountType === "LIABILITY").length,
      equityCount: accounts.filter((a) => a.accountType === "EQUITY").length,
      revenueCount: accounts.filter((a) => a.accountType === "REVENUE").length,
      expenseCount: accounts.filter((a) => a.accountType === "EXPENSE").length,
    };

    res.json({ success: true, accounts, summary });
  } catch (error) {
    console.error("Get Chart of Accounts Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const createAccount = async (req, res) => {
  try {
    const result = await requestAccountingActionApproval({
      actionType: "COA_CREATE",
      requestKey: getAccountingRequestKey(req),
      payload: req.body,
      actor: getAccountingAdminActor(req),
      auditContext: getAccountingAuditContext(req),
    });
    res.status(result.isReplay ? 200 : 202).json({
      success: true,
      message: result.isReplay ? "This chart-of-accounts request already exists." : "Chart-of-accounts change submitted for independent Admin approval.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Create Account Error:", error);
    res.status(error.statusCode || 400).json({ success: false, code: error.code, message: error.message });
  }
};

export const updateAccount = async (req, res) => {
  try {
    const result = await requestAccountingActionApproval({
      actionType: "COA_UPDATE",
      requestKey: getAccountingRequestKey(req),
      payload: req.body,
      actor: getAccountingAdminActor(req),
      auditContext: getAccountingAuditContext(req),
    });
    res.status(result.isReplay ? 200 : 202).json({
      success: true,
      message: result.isReplay ? "This chart-of-accounts request already exists." : "Chart-of-accounts change submitted for independent Admin approval.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Update Account Error:", error);
    res.status(error.statusCode || 400).json({ success: false, code: error.code, message: error.message });
  }
};

// ==========================================
// 2. JOURNAL ENTRIES
// ==========================================

export const getJournalEntries = async (req, res) => {
  try {
    const { sourceType, status, startDate, endDate, search } = req.query;
    const pagination = getPagination(req.query);

    const where = {};
    if (sourceType) where.sourceType = sourceType;
    if (status) where.status = status;
    if (startDate && endDate) {
      const dateRange = req.query.calendar === "BS"
        ? await getConfiguredNepaliDateRange(startDate, endDate)
        : { startDate: new Date(startDate), endDate: getNepalDateBoundary(endDate, true) };
      where.transactionDate = {
        gte: dateRange.startDate,
        lte: dateRange.endDate,
      };
    }
    if (search) {
      where.OR = [
        { journalNumber: { contains: search } },
        { referenceNumber: { contains: search } },
        { description: { contains: search } },
      ];
    }

    const [journalEntries, total] = await prisma.$transaction([
      prisma.journalEntry.findMany({
        where,
        include: {
        lines: {
          include: {
            account: { select: { accountCode: true, accountName: true, accountType: true } },
          },
        },
        },
        orderBy: { transactionDate: "desc" },
        skip: pagination.skip,
        take: pagination.limit,
      }),
      prisma.journalEntry.count({ where }),
    ]);

    res.json({
      ...paginatedResponse("journalEntries", journalEntries, pagination, total),
      accountingPostingStatus: await getDeliveryAccountingOutboxStatus(),
    });
  } catch (error) {
    console.error("Get Journal Entries Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const getJournalEntryById = async (req, res) => {
  try {
    const { id } = req.params;
    const entry = await prisma.journalEntry.findUnique({
      where: { id },
      include: {
        lines: {
          include: {
            account: true,
          },
        },
      },
    });

    if (!entry) {
      return res.json({ success: false, message: "Journal Entry not found." });
    }

    res.json({ success: true, journalEntry: entry });
  } catch (error) {
    console.error("Get Journal Entry By ID Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const createManualJournalEntry = async (req, res) => {
  try {
    const { transactionDate } = req.body || {};
    const resolvedDate = req.body?.calendar === "BS" && transactionDate
        ? (await getConfiguredNepaliDateRange(transactionDate, transactionDate)).startDate
        : transactionDate ? new Date(transactionDate) : new Date();
    const actionType = String(req.body?.actionType || "MANUAL_JOURNAL").toUpperCase();
    if (!["MANUAL_JOURNAL", "OPENING_BALANCE"].includes(actionType)) {
      return res.status(400).json({ success: false, code: "INVALID_ACCOUNTING_ACTION", message: "Choose a supported manual journal type." });
    }
    const result = await requestAccountingActionApproval({
      actionType,
      requestKey: getAccountingRequestKey(req),
      payload: { ...req.body, transactionDate: resolvedDate },
      actor: getAccountingAdminActor(req),
      auditContext: getAccountingAuditContext(req),
    });
    res.status(result.isReplay ? 200 : 202).json({
      success: true,
      message: result.isReplay ? "This journal request already exists." : "Journal submitted for independent Admin approval; it has not been posted.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Create Manual Journal Entry Error:", error);
    res.status(error.statusCode || 400).json({ success: false, code: error.code, message: error.message });
  }
};

export const reverseJournalEntry = async (req, res) => {
  try {
    const { journalEntryId, reversalReason } = req.body;
    if (!journalEntryId || String(reversalReason || "").trim().length < 3) {
      return res.status(400).json({ success: false, message: "Journal entry ID and a reversal reason of at least three characters are required." });
    }

    const result = await requestAccountingActionApproval({
      actionType: "JOURNAL_REVERSAL",
      requestKey: getAccountingRequestKey(req),
      payload: { journalEntryId, reason: reversalReason },
      actor: getAccountingAdminActor(req),
      auditContext: getAccountingAuditContext(req),
    });

    res.status(result.isReplay ? 200 : 202).json({
      success: true,
      message: result.isReplay ? "This journal reversal request already exists." : "Journal reversal submitted for independent Admin approval; no reversal has been posted.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Reverse Journal Entry Error:", error);
    res.status(error.statusCode || 400).json({ success: false, code: error.code || "JOURNAL_REVERSAL_FAILED", message: error.message });
  }
};

export const getAccountingActionApprovals = async (req, res) => {
  try {
    const approvalRequests = await listAccountingActionApprovals({
      status: req.query.status,
      limit: req.query.limit,
    });
    return res.status(200).json({ success: true, approvalRequests });
  } catch (error) {
    console.error("Get Accounting Action Approvals Error:", error);
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message });
  }
};

export const getOpenPartyObligationsController = async (_req, res) => {
  try {
    const obligations = await getOpenPartyObligations();
    return res.status(200).json({ success: true, obligations });
  } catch (error) {
    console.error("Get Open Party Obligations Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "OPEN_PARTY_OBLIGATIONS_LOAD_FAILED",
      message: error.message || "Unable to load manufacturer and distributor obligations.",
    });
  }
};

export const requestPartyObligationAdjustmentController = async (req, res) => {
  try {
    const result = await requestAccountingActionApproval({
      actionType: "PARTY_OPEN_OBLIGATION_ADJUSTMENT",
      requestKey: getAccountingRequestKey(req),
      payload: {
        documentId: req.params.documentId,
        adjustmentAmount: req.body?.adjustmentAmount,
        expectedOriginalAmount: req.body?.expectedOriginalAmount,
        expectedAllocatedAmount: req.body?.expectedAllocatedAmount,
        expectedRemainingAmount: req.body?.expectedRemainingAmount,
        offsetAllocations: req.body?.offsetAllocations,
        reason: req.body?.reason,
        evidenceReference: req.body?.evidenceReference,
      },
      actor: getAccountingAdminActor(req),
      auditContext: getAccountingAuditContext(req),
    });
    return res.status(result.isReplay ? 200 : 202).json({
      success: true,
      message: result.isReplay
        ? "This open-obligation adjustment request already exists."
        : "Open-obligation adjustment submitted for independent Admin approval; no amount or journal has changed yet.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Request Party Obligation Adjustment Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code || "PARTY_OBLIGATION_ADJUSTMENT_REQUEST_FAILED",
      message: error.message || "Unable to request this obligation adjustment.",
    });
  }
};

export const requestNcmDeliveryAccountingBackfill = async (req, res) => {
  try {
    const orderIds = req.body?.orderIds;
    await validateNcmDeliveryAccountingBackfill(orderIds);
    const result = await requestAccountingActionApproval({
      actionType: "NCM_DELIVERY_SALE_BACKFILL",
      requestKey: getAccountingRequestKey(req),
      payload: {
        orderIds,
        reason: req.body?.reason,
      },
      actor: getAccountingAdminActor(req),
      auditContext: getAccountingAuditContext(req),
    });
    return res.status(result.isReplay ? 200 : 202).json({
      success: true,
      message: result.isReplay
        ? "This NCM delivery accounting recovery request already exists."
        : "NCM delivery accounting recovery submitted for independent Admin approval; no journal has been posted.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Request NCM Delivery Accounting Backfill Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      message: error.message,
    });
  }
};

export const reviewAccountingActionApprovalController = async (req, res) => {
  try {
    const result = await reviewAccountingActionApproval({
      approvalId: req.body?.approvalId,
      decision: req.body?.decision,
      reason: req.body?.reason,
      actor: getAccountingAdminActor(req),
      auditContext: getAccountingAuditContext(req),
    });
    return res.status(200).json({
      success: true,
      message: result.isReplay
        ? "This accounting action was already reviewed."
        : result.approvalRequest.status === "APPROVED"
          ? "Accounting action approved and executed."
          : "Accounting action rejected; no financial entry or balance change was executed.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Review Accounting Action Approval Error:", error);
    return res.status(error.statusCode || 500).json({ success: false, code: error.code, message: error.message });
  }
};

// ==========================================
// 3. GENERAL LEDGER REPORT / STATEMENT
// ==========================================

const parseGeneralLedgerPagination = (query) => {
  const requested = query.page !== undefined || query.limit !== undefined;
  if (!requested) return null;

  const parseInteger = (value, fallback) => {
    if (value === undefined) return fallback;
    if (!/^[1-9]\d*$/.test(String(value))) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  };
  const page = parseInteger(query.page, 1);
  const limit = parseInteger(query.limit, 50);
  if (!page || !limit || limit > 50 || !Number.isSafeInteger((page - 1) * limit)) {
    return { error: "General Ledger page must be a positive safe integer and limit must be between 1 and 50." };
  }
  return { page, limit, skip: (page - 1) * limit };
};

const getLedgerMovement = (debit, credit, normalBalance) =>
  normalBalance === "DEBIT"
    ? subtractDecimals(debit ?? "0", credit ?? "0")
    : subtractDecimals(credit ?? "0", debit ?? "0");

export const getGeneralLedgerReport = async (req, res) => {
  try {
    const accountId = req.params.accountId || req.query.accountId;
    const { startDate, endDate } = req.query;
    const pagination = parseGeneralLedgerPagination(req.query);

    if (!accountId) {
      return res.json({ success: false, message: "Please select an account for the General Ledger statement." });
    }
    if (pagination?.error) {
      return res.status(400).json({ success: false, code: "INVALID_LEDGER_PAGINATION", message: pagination.error });
    }

    const calendar = String(req.query.calendar || "AD").trim().toUpperCase();
    const reportRange = await resolveCalendarDateFilterInput(startDate, endDate, calendar);
    const start = reportRange.startDate || (await getConfiguredNepaliFiscalPeriod(new Date())).fiscalYearStart;
    const end = reportRange.endDate || new Date();
    const endIsDateOnly = typeof endDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(endDate);
    const endFilter = endIsDateOnly
      ? { lt: new Date(end.getTime() + 1) }
      : { lte: end };

    // 1. Calculate Opening Balance prior to startDate
    const ledgerAsOf = new Date();
    const ledger = await prisma.$transaction(async (tx) => {
      const reportAccount = await tx.account.findUnique({ where: { id: accountId } });
      if (!reportAccount || !pagination) {
        const [prior, period] = await Promise.all([
          tx.journalLine.aggregate({
            where: {
              accountId,
              journalEntry: {
                status: { in: BALANCE_REPORT_JOURNAL_STATUSES },
                transactionDate: { lt: start },
              },
            },
            _sum: { debit: true, credit: true },
          }),
          tx.journalLine.findMany({
            where: {
              accountId,
              journalEntry: {
                status: { in: BALANCE_REPORT_JOURNAL_STATUSES },
                transactionDate: { gte: start, ...endFilter },
              },
            },
            include: {
              journalEntry: {
                select: {
                  id: true,
                  journalNumber: true,
                  transactionDate: true,
                  sourceType: true,
                  referenceNumber: true,
                  description: true,
                },
              },
            },
            orderBy: [
              { journalEntry: { transactionDate: "asc" } },
              { id: "asc" },
            ],
          }),
        ]);
        return {
          account: reportAccount,
          priorTotals: {
            debit: prior._sum.debit ?? "0",
            credit: prior._sum.credit ?? "0",
          },
          periodLines: period,
        };
      }

      const priorWhere = {
        accountId,
        journalEntry: {
          status: { in: BALANCE_REPORT_JOURNAL_STATUSES },
          transactionDate: { lt: start },
        },
      };
      const periodWhere = {
        accountId,
        journalEntry: {
          status: { in: BALANCE_REPORT_JOURNAL_STATUSES },
          transactionDate: { gte: start, ...endFilter },
        },
      };
      const [priorTotals, periodTotals, total] = await Promise.all([
        tx.journalLine.aggregate({
          where: priorWhere,
          _sum: { debit: true, credit: true },
        }),
        tx.journalLine.aggregate({
          where: periodWhere,
          _sum: { debit: true, credit: true },
        }),
        tx.journalLine.count({ where: periodWhere }),
      ]);

      let priorPageTotals = { debit: "0", credit: "0" };
      let pageLines = [];
      if (pagination.skip < total) {
        const ordered = [
          { journalEntry: { transactionDate: "asc" } },
          { id: "asc" },
        ];
        const [lines, boundaryRows] = await Promise.all([
          tx.journalLine.findMany({
            where: periodWhere,
            include: {
              journalEntry: {
                select: {
                  id: true,
                  journalNumber: true,
                  transactionDate: true,
                  sourceType: true,
                  referenceNumber: true,
                  description: true,
                },
              },
            },
            orderBy: ordered,
            skip: pagination.skip,
            take: pagination.limit,
          }),
          pagination.skip > 0
            ? tx.journalLine.findMany({
                where: periodWhere,
                select: { id: true, journalEntry: { select: { transactionDate: true } } },
                orderBy: ordered,
                skip: pagination.skip - 1,
                take: 1,
              })
            : Promise.resolve([]),
        ]);
        pageLines = lines;

        if (pagination.skip > 0) {
          const boundary = boundaryRows[0];
          if (!boundary?.id || !boundary.journalEntry?.transactionDate) {
            throw new Error("Could not establish the General Ledger page opening balance.");
          }
          const beforePageWhere = {
            accountId,
            journalEntry: {
              is: {
                status: { in: BALANCE_REPORT_JOURNAL_STATUSES },
                transactionDate: { gte: start, ...endFilter },
              },
            },
            OR: [
              { journalEntry: { is: { transactionDate: { lt: boundary.journalEntry.transactionDate } } } },
              {
                journalEntry: { is: { transactionDate: boundary.journalEntry.transactionDate } },
                id: { lt: boundary.id },
              },
            ],
          };
          const prefixTotals = await tx.journalLine.aggregate({
            where: beforePageWhere,
            _sum: { debit: true, credit: true },
          });
          priorPageTotals = {
            debit: prefixTotals._sum.debit ?? "0",
            credit: prefixTotals._sum.credit ?? "0",
          };
        }
      } else {
        priorPageTotals = {
          debit: periodTotals._sum.debit ?? "0",
          credit: periodTotals._sum.credit ?? "0",
        };
      }

      return {
        account: reportAccount,
        priorTotals: {
          debit: priorTotals._sum.debit ?? "0",
          credit: priorTotals._sum.credit ?? "0",
        },
        periodTotals: {
          debit: periodTotals._sum.debit ?? "0",
          credit: periodTotals._sum.credit ?? "0",
        },
        priorPageTotals,
        periodLines: pageLines,
        total,
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const { account, periodLines } = ledger;
    if (!account) {
      return res.json({ success: false, message: "Selected account not found." });
    }

    const openingBalance = getLedgerMovement(
      ledger.priorTotals.debit,
      ledger.priorTotals.credit,
      account.normalBalance,
    );

    const totalPeriodDebit = pagination
      ? accountingDecimal(ledger.periodTotals.debit)
      : accountingDecimal("0");
    const totalPeriodCredit = pagination
      ? accountingDecimal(ledger.periodTotals.credit)
      : accountingDecimal("0");
    let runningBalance = pagination
      ? addDecimals(
          openingBalance,
          getLedgerMovement(ledger.priorPageTotals.debit, ledger.priorPageTotals.credit, account.normalBalance),
        )
      : openingBalance;
    let computedPeriodDebit = accountingDecimal("0");
    let computedPeriodCredit = accountingDecimal("0");

    const statementLines = periodLines.map((l) => {
      const debit = accountingDecimal(l.debit ?? "0");
      const credit = accountingDecimal(l.credit ?? "0");
      if (!pagination) {
        computedPeriodDebit = addDecimals(computedPeriodDebit, debit);
        computedPeriodCredit = addDecimals(computedPeriodCredit, credit);
      }

      runningBalance = addDecimals(runningBalance, getLedgerMovement(debit, credit, account.normalBalance));

      return {
        id: l.id,
        date: l.journalEntry.transactionDate,
        journalNumber: l.journalEntry.journalNumber,
        journalEntryId: l.journalEntry.id,
        sourceType: l.journalEntry.sourceType,
        referenceNumber: l.journalEntry.referenceNumber,
        description: l.description || l.journalEntry.description,
        customerName: l.customerName,
        supplierName: l.supplierName,
        debit: debit.toString(),
        credit: credit.toString(),
        runningBalance: runningBalance.toString(),
      };
    });

    const periodDebit = pagination ? totalPeriodDebit : computedPeriodDebit;
    const periodCredit = pagination ? totalPeriodCredit : computedPeriodCredit;
    const closingBalance = addDecimals(
      openingBalance,
      getLedgerMovement(periodDebit, periodCredit, account.normalBalance),
    );
    const paginationMetadata = pagination
      ? {
          page: pagination.page,
          limit: pagination.limit,
          total: ledger.total,
          totalPages: Math.ceil(ledger.total / pagination.limit),
          hasNextPage: pagination.page < Math.ceil(ledger.total / pagination.limit),
          hasPreviousPage: pagination.page > 1 && ledger.total > 0,
        }
      : undefined;

    res.json({
      success: true,
      account,
      dateRange: { start, end },
      ledgerAsOf,
      reportBasis: buildPostedLedgerReportBasis({ start, end }),
      metrics: {
        openingBalance: openingBalance.toString(),
        totalPeriodDebit: periodDebit.toString(),
        totalPeriodCredit: periodCredit.toString(),
        closingBalance: closingBalance.toString(),
        linesCount: pagination ? ledger.total : statementLines.length,
      },
      statementLines,
      ...(paginationMetadata ? { pagination: paginationMetadata } : {}),
      accountingPostingStatus: await getDeliveryAccountingOutboxStatus(),
    });
  } catch (error) {
    console.error("Get General Ledger Report Error:", error);
    res.json({ success: false, message: error.message });
  }
};

// ==========================================
// 4. TRIAL BALANCE REPORT
// ==========================================

export const getTrialBalanceReport = async (req, res) => {
  try {
    const { startDate, endDate, asOfDate } = req.query;

    const reportEndDate = asOfDate || endDate;
    const calendar = String(req.query.calendar || "AD").trim().toUpperCase();
    const reportRange = await resolveCalendarDateFilterInput(startDate, reportEndDate, calendar);
    const start = reportRange.startDate || (await getConfiguredNepaliFiscalPeriod(new Date())).fiscalYearStart;
    const end = reportRange.endDate || new Date();
    const endIsDateOnly = typeof reportEndDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(reportEndDate);
    const endFilter = endIsDateOnly
      ? { lt: new Date(end.getTime() + 1) }
      : { lte: end };

    const ledgerAsOf = new Date();
    const { accounts, priorTotals, periodTotals } = await prisma.$transaction(async (tx) => {
      const [reportAccounts, prior, period] = await Promise.all([
        tx.account.findMany({ orderBy: { accountCode: "asc" } }),
        tx.journalLine.groupBy({
          by: ["accountId"],
          where: {
            journalEntry: {
              is: {
                status: { in: BALANCE_REPORT_JOURNAL_STATUSES },
                transactionDate: { lt: start },
              },
            },
          },
          _sum: { debit: true, credit: true },
        }),
        tx.journalLine.groupBy({
          by: ["accountId"],
          where: {
            journalEntry: {
              is: {
                status: { in: BALANCE_REPORT_JOURNAL_STATUSES },
                transactionDate: { gte: start, ...endFilter },
              },
            },
          },
          _sum: { debit: true, credit: true },
        }),
      ]);
      return { accounts: reportAccounts, priorTotals: prior, periodTotals: period };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const priorTotalsByAccountId = new Map(priorTotals.map((row) => [row.accountId, row._sum]));
    const periodTotalsByAccountId = new Map(periodTotals.map((row) => [row.accountId, row._sum]));

    let totalOpeningDebit = accountingDecimal("0");
    let totalOpeningCredit = accountingDecimal("0");
    let totalPeriodDebit = accountingDecimal("0");
    let totalPeriodCredit = accountingDecimal("0");
    let totalClosingDebit = accountingDecimal("0");
    let totalClosingCredit = accountingDecimal("0");

    const trialBalanceRows = [];

    for (const acc of accounts) {
      // Prior transactions for opening balance
      const priorTotal = priorTotalsByAccountId.get(acc.id);
      const priorDr = accountingDecimal(priorTotal?.debit ?? "0");
      const priorCr = accountingDecimal(priorTotal?.credit ?? "0");

      let openingDr = accountingDecimal("0");
      let openingCr = accountingDecimal("0");
      if (acc.normalBalance === "DEBIT") {
        const net = subtractDecimals(priorDr, priorCr);
        if (compareDecimals(net, "0") >= 0) openingDr = net;
        else openingCr = net.abs();
      } else {
        const net = subtractDecimals(priorCr, priorDr);
        if (compareDecimals(net, "0") >= 0) openingCr = net;
        else openingDr = net.abs();
      }

      // Period transactions
      const periodTotal = periodTotalsByAccountId.get(acc.id);
      const periodDr = accountingDecimal(periodTotal?.debit ?? "0");
      const periodCr = accountingDecimal(periodTotal?.credit ?? "0");

      // Closing balance
      const totalAccDr = addDecimals(priorDr, periodDr);
      const totalAccCr = addDecimals(priorCr, periodCr);
      let closingDr = accountingDecimal("0");
      let closingCr = accountingDecimal("0");

      if (compareDecimals(totalAccDr, totalAccCr) >= 0) {
        closingDr = subtractDecimals(totalAccDr, totalAccCr);
      } else {
        closingCr = subtractDecimals(totalAccCr, totalAccDr);
      }

      totalOpeningDebit = addDecimals(totalOpeningDebit, openingDr);
      totalOpeningCredit = addDecimals(totalOpeningCredit, openingCr);
      totalPeriodDebit = addDecimals(totalPeriodDebit, periodDr);
      totalPeriodCredit = addDecimals(totalPeriodCredit, periodCr);
      totalClosingDebit = addDecimals(totalClosingDebit, closingDr);
      totalClosingCredit = addDecimals(totalClosingCredit, closingCr);

      // Only include if there is any activity or non-zero balance
      if (
        !openingDr.isZero()
        || !openingCr.isZero()
        || !periodDr.isZero()
        || !periodCr.isZero()
        || !closingDr.isZero()
        || !closingCr.isZero()
      ) {
        trialBalanceRows.push({
          id: acc.id,
          accountCode: acc.accountCode,
          accountName: acc.accountName,
          accountType: acc.accountType,
          category: acc.accountType,
          normalBalance: acc.normalBalance,
          openingDebit: openingDr.toString(),
          openingCredit: openingCr.toString(),
          periodDebit: periodDr.toString(),
          periodCredit: periodCr.toString(),
          closingDebit: closingDr.toString(),
          closingCredit: closingCr.toString(),
        });
      }
    }

    const isBalanced = compareDecimals(totalClosingDebit, totalClosingCredit) === 0;

    res.json({
      success: true,
      dateRange: { start, end },
      ledgerAsOf,
      reportBasis: buildPostedLedgerReportBasis({ start, end }),
      totals: {
        totalOpeningDebit: totalOpeningDebit.toString(),
        totalOpeningCredit: totalOpeningCredit.toString(),
        totalPeriodDebit: totalPeriodDebit.toString(),
        totalPeriodCredit: totalPeriodCredit.toString(),
        totalClosingDebit: totalClosingDebit.toString(),
        totalClosingCredit: totalClosingCredit.toString(),
        isBalanced,
      },
      isBalanced,
      rows: trialBalanceRows,
      trialBalance: trialBalanceRows,
      accountingPostingStatus: await getDeliveryAccountingOutboxStatus(),
    });
  } catch (error) {
    console.error("Get Trial Balance Report Error:", error);
    res.json({ success: false, message: error.message });
  }
};

// ==========================================
// 5. REALTIME P&L AND BALANCE SHEET DERIVED FROM GL
// ==========================================

export const getRealtimeFinancialStatements = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const calendar = String(req.query.calendar || "AD").trim().toUpperCase();
    const nepaliRange = calendar === "BS" && (startDate || endDate)
      ? await getConfiguredNepaliDateRange(startDate, endDate)
      : null;
    const gregorianRange = calendar === "BS" || (!startDate && !endDate)
      ? { startDate: null, endDate: null }
      : await resolveCalendarDateFilterInput(startDate, endDate, calendar);
    const start = nepaliRange?.startDate || gregorianRange.startDate
      || (await getConfiguredNepaliFiscalPeriod(new Date())).fiscalYearStart;
    const end = nepaliRange?.endDate || gregorianRange.endDate || new Date();
    const endIsDateOnly = typeof endDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(endDate);
    const endExclusive = endIsDateOnly ? new Date(end.getTime() + 1) : null;
    const transactionDateFilter = endIsDateOnly
      ? { lt: endExclusive }
      : { lte: end };

    const balanceSheetFiscalYearStart = (await getConfiguredNepaliFiscalPeriod(end)).fiscalYearStart;
    const ledgerAsOf = new Date();
    const {
      allAccounts,
      cumulativeTotals,
      periodTotals,
      fiscalYearTotals,
      legacyCumulativeTotals,
      legacyPeriodTotals,
      legacyFiscalYearTotals,
      cashFlowJournalLines,
      customerRefundPayableIds,
    } = await prisma.$transaction(async (tx) => {
      const makeAccountTotalsQuery = (dateFilter, legacyOnly = false) => tx.journalLine.groupBy({
        by: ["accountId"],
        where: {
          ...(legacyOnly ? {
            account: { is: { accountCode: "6430" } },
            journalEntry: {
              is: {
                status: { in: BALANCE_REPORT_JOURNAL_STATUSES },
                transactionDate: dateFilter,
                sourceType: { in: ["DELIVERY_SALE", "DELIVERY_RETURN"] },
              },
            },
          } : {
            journalEntry: {
              is: {
                status: { in: BALANCE_REPORT_JOURNAL_STATUSES },
                transactionDate: dateFilter,
              },
            },
          }),
        },
        _sum: { debit: true, credit: true },
      });
      const [accounts, cumulative, period, fiscalYear, legacyCumulative, legacyPeriod, legacyFiscalYear, cashLines] =
        await Promise.all([
          tx.account.findMany(),
          makeAccountTotalsQuery(transactionDateFilter),
          makeAccountTotalsQuery({ gte: start, ...transactionDateFilter }),
          makeAccountTotalsQuery({ gte: balanceSheetFiscalYearStart, ...transactionDateFilter }),
          makeAccountTotalsQuery(transactionDateFilter, true),
          makeAccountTotalsQuery({ gte: start, ...transactionDateFilter }, true),
          makeAccountTotalsQuery({ gte: balanceSheetFiscalYearStart, ...transactionDateFilter }, true),
          tx.journalLine.findMany({
            where: {
              journalEntry: {
                is: {
                  status: { in: BALANCE_REPORT_JOURNAL_STATUSES },
                  transactionDate: transactionDateFilter,
                  lines: {
                    some: {
                      account: { is: { accountCode: { in: ["1110", "1120", "1180"] } } },
                    },
                  },
                },
              },
            },
            include: {
              journalEntry: { select: { id: true, sourceId: true, transactionDate: true, sourceType: true } },
              account: true,
            },
          }),
        ]);
      const supplierPaymentPayableIds = [...new Set(cashLines
        .filter((line) => line.journalEntry?.sourceType === "SUPPLIER_PAYMENT" && line.journalEntry?.sourceId)
        .map((line) => line.journalEntry.sourceId))];
      const customerRefundPayables = supplierPaymentPayableIds.length && tx.accountPayable?.findMany
        ? await tx.accountPayable.findMany({
          where: {
            id: { in: supplierPaymentPayableIds },
            referenceType: "CUSTOMER_REFUND",
          },
          select: { id: true },
        })
        : [];
      return {
        allAccounts: accounts,
        cumulativeTotals: cumulative,
        periodTotals: period,
        fiscalYearTotals: fiscalYear,
        legacyCumulativeTotals: legacyCumulative,
        legacyPeriodTotals: legacyPeriod,
        legacyFiscalYearTotals: legacyFiscalYear,
        cashFlowJournalLines: cashLines,
        customerRefundPayableIds: customerRefundPayables.map((payable) => payable.id),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const cashFlowStatement = buildDirectCashFlowStatement({
      journalLines: cashFlowJournalLines,
      startDate: start,
      endDate: end,
      customerRefundPayableIds,
    });

    // Compute Net Activity per account for (1) Cumulative and (2) In-Period
    const accountPeriodMap = {};
    const accountCumulativeMap = {};
    const accountFiscalYearMap = {};
    const zero = () => accountingDecimal("0");
    const periodTotalsByAccountId = new Map(periodTotals.map((row) => [row.accountId, row._sum]));
    const cumulativeTotalsByAccountId = new Map(cumulativeTotals.map((row) => [row.accountId, row._sum]));
    const fiscalYearTotalsByAccountId = new Map(fiscalYearTotals.map((row) => [row.accountId, row._sum]));
    const legacyPeriodTotalsByAccountId = new Map(legacyPeriodTotals.map((row) => [row.accountId, row._sum]));
    const legacyCumulativeTotalsByAccountId = new Map(legacyCumulativeTotals.map((row) => [row.accountId, row._sum]));
    const legacyFiscalYearTotalsByAccountId = new Map(legacyFiscalYearTotals.map((row) => [row.accountId, row._sum]));

    allAccounts.forEach((a) => {
      accountPeriodMap[a.id] = getGroupedAccountBalance(
        a,
        periodTotalsByAccountId,
        legacyPeriodTotalsByAccountId,
      );
      accountCumulativeMap[a.id] = getGroupedAccountBalance(
        a,
        cumulativeTotalsByAccountId,
        legacyCumulativeTotalsByAccountId,
      );
      accountFiscalYearMap[a.id] = getGroupedAccountBalance(
        a,
        fiscalYearTotalsByAccountId,
        legacyFiscalYearTotalsByAccountId,
      );
    });

    // 1. PROFIT & LOSS BREAKDOWN
    let grossSales = zero();
    let shippingRevenue = zero();
    let collaborationFeeRevenue = zero();
    let salesReturns = zero();
    let salesDiscounts = zero();
    let directCOGS = zero();
    let freightTransport = zero();
    let packagingExpense = zero();
    let purchaseReturns = zero();
    let scrapLoss = zero();

    let salaries = zero();
    let rent = zero();
    let utilities = zero();
    let marketing = zero();
    let manufacturerCommission = zero();
    let marketingPartnerCpa = zero();
    let deliveryExpense = zero();
    let ncmTransferExpense = zero();
    let distributorCounterSaleExpense = zero();
    let distributorSalesCommission = zero();
    let distributorSalaryExpense = zero();
    let softwareTools = zero();
    let depreciationExpense = zero();
    let fixedAssetDisposalLoss = zero();
    let miscExpenses = zero();
    let loanInterest = zero();
    let bankCharges = zero();
    let otherIncome = zero();

    allAccounts.forEach((a) => {
      const periodBal = accountPeriodMap[a.id] || zero();
      const code = a.accountCode;

      if (code === "4100") grossSales = addDecimals(grossSales, periodBal);
      else if (code === "4200") shippingRevenue = addDecimals(shippingRevenue, periodBal);
      else if (code === "4300") collaborationFeeRevenue = addDecimals(collaborationFeeRevenue, periodBal);
      else if (code === "4500") salesReturns = addDecimals(salesReturns, periodBal);
      else if (code === "4600") salesDiscounts = addDecimals(salesDiscounts, periodBal);
      else if (code === "5100") directCOGS = addDecimals(directCOGS, periodBal);
      else if (code === "5200") freightTransport = addDecimals(freightTransport, periodBal);
      else if (code === "5300") packagingExpense = addDecimals(packagingExpense, periodBal);
      else if (code === "5400") purchaseReturns = addDecimals(purchaseReturns, periodBal);
      else if (code === "5500") scrapLoss = addDecimals(scrapLoss, periodBal);
      else if (code === "6100") salaries = addDecimals(salaries, periodBal);
      else if (code === "6200") rent = addDecimals(rent, periodBal);
      else if (code === "6300") utilities = addDecimals(utilities, periodBal);
      else if (code === "6400") marketing = addDecimals(marketing, periodBal);
      else if (code === "6410") manufacturerCommission = addDecimals(manufacturerCommission, periodBal);
      else if (code === "6420") marketingPartnerCpa = addDecimals(marketingPartnerCpa, periodBal);
      else if (code === "6430") deliveryExpense = addDecimals(deliveryExpense, periodBal);
      else if (code === "6440") ncmTransferExpense = addDecimals(ncmTransferExpense, periodBal);
      else if (code === "6450") distributorCounterSaleExpense = addDecimals(distributorCounterSaleExpense, periodBal);
      else if (code === "6460") distributorSalesCommission = addDecimals(distributorSalesCommission, periodBal);
      else if (code === "6470") distributorSalaryExpense = addDecimals(distributorSalaryExpense, periodBal);
      else if (code === "6500") softwareTools = addDecimals(softwareTools, periodBal);
      else if (code === "6600") depreciationExpense = addDecimals(depreciationExpense, periodBal);
      else if (code === "6700") miscExpenses = addDecimals(miscExpenses, periodBal);
      else if (code === "6800") fixedAssetDisposalLoss = addDecimals(fixedAssetDisposalLoss, periodBal);
      else if (code === "7100") loanInterest = addDecimals(loanInterest, periodBal);
      else if (code === "7200") bankCharges = addDecimals(bankCharges, periodBal);
      else if (code === "8100") otherIncome = addDecimals(otherIncome, periodBal);
    });

    const classifiedProfitAndLossCodes = new Set([
      "4100", "4200", "4300", "4500", "4600",
      "5100", "5200", "5300", "5400", "5500",
      "6100", "6200", "6300", "6400", "6410", "6420", "6430", "6440", "6450",
      "6460", "6470",
      "6500", "6600", "6700", "6800", "7100", "7200", "8100",
    ]);
    let unclassifiedProfitAndLossNetImpact = zero();
    const unclassifiedProfitAndLossAccounts = [];
    for (const account of allAccounts) {
      if (
        !["REVENUE", "EXPENSE"].includes(account.accountType) ||
        classifiedProfitAndLossCodes.has(account.accountCode)
      ) continue;
      const balance = accountPeriodMap[account.id] || zero();
      const netImpact = getProfitAndLossNetImpact(account, balance);
      unclassifiedProfitAndLossNetImpact = addDecimals(
        unclassifiedProfitAndLossNetImpact,
        netImpact,
      );
      if (!balance.isZero()) {
        unclassifiedProfitAndLossAccounts.push({
          accountCode: account.accountCode,
          accountName: account.accountName,
          accountType: account.accountType,
          balance: balance.toString(),
          netImpact: netImpact.toString(),
        });
      }
    }

    const netRevenue = subtractDecimals(
      addDecimals(grossSales, shippingRevenue, collaborationFeeRevenue),
      addDecimals(salesReturns, salesDiscounts),
    );
    const totalCOGS = subtractDecimals(
      addDecimals(directCOGS, freightTransport, packagingExpense, scrapLoss),
      purchaseReturns,
    );
    const grossProfit = subtractDecimals(netRevenue, totalCOGS);
    const totalOperatingExpenses = addDecimals(
      salaries,
      rent,
      utilities,
      marketing,
      manufacturerCommission,
      marketingPartnerCpa,
      deliveryExpense,
      ncmTransferExpense,
      distributorCounterSaleExpense,
      distributorSalesCommission,
      distributorSalaryExpense,
      softwareTools,
      miscExpenses,
    );
    const ebitda = subtractDecimals(grossProfit, totalOperatingExpenses);
    const netProfitBeforeTax = addDecimals(
      subtractDecimals(
        subtractDecimals(
          subtractDecimals(
            subtractDecimals(ebitda, depreciationExpense),
            fixedAssetDisposalLoss,
          ),
          loanInterest,
        ),
        bankCharges,
      ),
      otherIncome,
      unclassifiedProfitAndLossNetImpact,
    );

    let fiscalYearGrossSales = zero();
    let fiscalYearShippingRevenue = zero();
    let fiscalYearCollaborationFeeRevenue = zero();
    let fiscalYearSalesReturns = zero();
    let fiscalYearSalesDiscounts = zero();
    let fiscalYearDirectCOGS = zero();
    let fiscalYearFreightTransport = zero();
    let fiscalYearPackagingExpense = zero();
    let fiscalYearPurchaseReturns = zero();
    let fiscalYearScrapLoss = zero();
    let fiscalYearSalaries = zero();
    let fiscalYearRent = zero();
    let fiscalYearUtilities = zero();
    let fiscalYearMarketing = zero();
    let fiscalYearManufacturerCommission = zero();
    let fiscalYearMarketingPartnerCpa = zero();
    let fiscalYearDeliveryExpense = zero();
    let fiscalYearNcmTransferExpense = zero();
    let fiscalYearDistributorCounterSaleExpense = zero();
    let fiscalYearDistributorSalesCommission = zero();
    let fiscalYearDistributorSalaryExpense = zero();
    let fiscalYearSoftwareTools = zero();
    let fiscalYearMiscExpenses = zero();
    let fiscalYearDepreciationExpense = zero();
    let fiscalYearFixedAssetDisposalLoss = zero();
    let fiscalYearLoanInterest = zero();
    let fiscalYearBankCharges = zero();
    let fiscalYearOtherIncome = zero();

    allAccounts.forEach((account) => {
      const balance = accountFiscalYearMap[account.id] || zero();
      switch (account.accountCode) {
        case "4100": fiscalYearGrossSales = addDecimals(fiscalYearGrossSales, balance); break;
        case "4200": fiscalYearShippingRevenue = addDecimals(fiscalYearShippingRevenue, balance); break;
        case "4300": fiscalYearCollaborationFeeRevenue = addDecimals(fiscalYearCollaborationFeeRevenue, balance); break;
        case "4500": fiscalYearSalesReturns = addDecimals(fiscalYearSalesReturns, balance); break;
        case "4600": fiscalYearSalesDiscounts = addDecimals(fiscalYearSalesDiscounts, balance); break;
        case "5100": fiscalYearDirectCOGS = addDecimals(fiscalYearDirectCOGS, balance); break;
        case "5200": fiscalYearFreightTransport = addDecimals(fiscalYearFreightTransport, balance); break;
        case "5300": fiscalYearPackagingExpense = addDecimals(fiscalYearPackagingExpense, balance); break;
        case "5400": fiscalYearPurchaseReturns = addDecimals(fiscalYearPurchaseReturns, balance); break;
        case "5500": fiscalYearScrapLoss = addDecimals(fiscalYearScrapLoss, balance); break;
        case "6100": fiscalYearSalaries = addDecimals(fiscalYearSalaries, balance); break;
        case "6200": fiscalYearRent = addDecimals(fiscalYearRent, balance); break;
        case "6300": fiscalYearUtilities = addDecimals(fiscalYearUtilities, balance); break;
        case "6400": fiscalYearMarketing = addDecimals(fiscalYearMarketing, balance); break;
        case "6410": fiscalYearManufacturerCommission = addDecimals(fiscalYearManufacturerCommission, balance); break;
        case "6420": fiscalYearMarketingPartnerCpa = addDecimals(fiscalYearMarketingPartnerCpa, balance); break;
        case "6430": fiscalYearDeliveryExpense = addDecimals(fiscalYearDeliveryExpense, balance); break;
        case "6440": fiscalYearNcmTransferExpense = addDecimals(fiscalYearNcmTransferExpense, balance); break;
        case "6450": fiscalYearDistributorCounterSaleExpense = addDecimals(fiscalYearDistributorCounterSaleExpense, balance); break;
        case "6460": fiscalYearDistributorSalesCommission = addDecimals(fiscalYearDistributorSalesCommission, balance); break;
        case "6470": fiscalYearDistributorSalaryExpense = addDecimals(fiscalYearDistributorSalaryExpense, balance); break;
        case "6500": fiscalYearSoftwareTools = addDecimals(fiscalYearSoftwareTools, balance); break;
        case "6600": fiscalYearDepreciationExpense = addDecimals(fiscalYearDepreciationExpense, balance); break;
        case "6700": fiscalYearMiscExpenses = addDecimals(fiscalYearMiscExpenses, balance); break;
        case "6800": fiscalYearFixedAssetDisposalLoss = addDecimals(fiscalYearFixedAssetDisposalLoss, balance); break;
        case "7100": fiscalYearLoanInterest = addDecimals(fiscalYearLoanInterest, balance); break;
        case "7200": fiscalYearBankCharges = addDecimals(fiscalYearBankCharges, balance); break;
        case "8100": fiscalYearOtherIncome = addDecimals(fiscalYearOtherIncome, balance); break;
        default: break;
      }
    });

    const fiscalYearUnclassifiedNetImpact = allAccounts.reduce((total, account) => {
      if (
        !["REVENUE", "EXPENSE"].includes(account.accountType) ||
        classifiedProfitAndLossCodes.has(account.accountCode)
      ) return total;
      return addDecimals(
        total,
        getProfitAndLossNetImpact(account, accountFiscalYearMap[account.id] || zero()),
      );
    }, zero());

    const fiscalYearNetRevenue = subtractDecimals(
      addDecimals(fiscalYearGrossSales, fiscalYearShippingRevenue, fiscalYearCollaborationFeeRevenue),
      addDecimals(fiscalYearSalesReturns, fiscalYearSalesDiscounts),
    );
    const fiscalYearTotalCogs = subtractDecimals(
      addDecimals(
        fiscalYearDirectCOGS,
        fiscalYearFreightTransport,
        fiscalYearPackagingExpense,
        fiscalYearScrapLoss,
      ),
      fiscalYearPurchaseReturns,
    );
    const fiscalYearTotalOpex = addDecimals(
      fiscalYearSalaries,
      fiscalYearRent,
      fiscalYearUtilities,
      fiscalYearMarketing,
      fiscalYearManufacturerCommission,
      fiscalYearMarketingPartnerCpa,
      fiscalYearDeliveryExpense,
      fiscalYearNcmTransferExpense,
      fiscalYearDistributorCounterSaleExpense,
      fiscalYearDistributorSalesCommission,
      fiscalYearDistributorSalaryExpense,
      fiscalYearSoftwareTools,
      fiscalYearMiscExpenses,
    );
    const currentFiscalYearNetProfit = addDecimals(
      subtractDecimals(
        addDecimals(fiscalYearNetRevenue, fiscalYearOtherIncome),
        addDecimals(
          fiscalYearTotalCogs,
          fiscalYearTotalOpex,
          fiscalYearDepreciationExpense,
          fiscalYearFixedAssetDisposalLoss,
          fiscalYearLoanInterest,
          fiscalYearBankCharges,
        ),
      ),
      fiscalYearUnclassifiedNetImpact,
    );
    const unclosedProfitLoss = allAccounts.reduce((total, account) => {
      if (account.accountType !== "REVENUE" && account.accountType !== "EXPENSE") return total;
      const balance = accountCumulativeMap[account.id] || zero();
      const incomeContribution = account.normalBalance === "CREDIT"
        ? balance
        : subtractDecimals(zero(), balance);
      return addDecimals(total, incomeContribution);
    }, zero());
    const unclosedPriorPeriodProfitLoss = subtractDecimals(
      unclosedProfitLoss,
      currentFiscalYearNetProfit,
    );

    // 2. BALANCE SHEET BREAKDOWN (Cumulative as of endDate)
    const mappedAssetCodes = new Set([
      "1110", "1120", "1130", "1140", "1150", "1160", "1165", "1170", "1180", "1190", "1195",
      "1510", "1520", "1530", "1590",
    ]);
    const mappedLiabilityCodes = new Set([
      "2110", "2120", "2130", "2140", "2150", "2160", "2170", "2180", "2185", "2186",
      "2190", "2191", "2510",
    ]);
    let cash = zero();
    let bank = zero();
    let ar = zero();
    let codReceivable = zero();
    let distributorCodReceivable = zero();
    let distributorDamageReceivable = zero();
    let gatewayClearing = zero();
    let inventory = zero();
    let inputVat = zero();
    let supplierAdvances = zero();
    let vatTaxPrepayments = zero();
    let otherAssets = zero();
    let fixedAssetsGross = zero();
    let accumulatedDepreciation = zero();

    let ap = zero();
    let manufacturerPayable = zero();
    let distributorPayable = zero();
    let distributorSecurityDeposits = zero();
    let marketingPartnerPayable = zero();
    let carrierPayable = zero();
    let ncmVarianceSuspense = zero();
    let ncmExchangeCodClearing = zero();
    let outputVat = zero();
    let taxPayable = zero();
    let customerRefundsPayable = zero();
    let dividendsPayable = zero();
    let bankLoans = zero();
    let otherLiabilities = zero();
    let liabilityControlDebitBalancesForReview = zero();
    let assetControlCreditBalancesForReview = zero();

    let shareCapital = zero();
    let sharePremium = zero();
    let retainedEarnings = zero();
    let currentYearProfitLossAccount = zero();
    let partnerDrawings = zero();
    let otherEquity = zero();

    allAccounts.forEach((a) => {
      const cumBal = accountCumulativeMap[a.id] || zero();
      const code = a.accountCode;

      if (code === "1110") cash = addDecimals(cash, cumBal);
      else if (code === "1120") bank = addDecimals(bank, cumBal);
      else if (code === "1130") ar = addDecimals(ar, cumBal);
      else if (code === "1170") codReceivable = addDecimals(codReceivable, cumBal);
      else if (code === "1190") distributorCodReceivable = addDecimals(distributorCodReceivable, cumBal);
      else if (code === "1195") distributorDamageReceivable = addDecimals(distributorDamageReceivable, cumBal);
      else if (code === "1180") gatewayClearing = addDecimals(gatewayClearing, cumBal);
      else if (code === "1140") inventory = addDecimals(inventory, cumBal);
      else if (code === "1150") inputVat = addDecimals(inputVat, cumBal);
      else if (code === "1160") supplierAdvances = addDecimals(supplierAdvances, cumBal);
      else if (code === "1165") vatTaxPrepayments = addDecimals(vatTaxPrepayments, cumBal);
      else if (["1510", "1520", "1530"].includes(code)) fixedAssetsGross = addDecimals(fixedAssetsGross, cumBal);
      else if (code === "1590") accumulatedDepreciation = addDecimals(accumulatedDepreciation, cumBal);
      else if (code === "2110") ap = addDecimals(ap, cumBal);
      else if (code === "2160") manufacturerPayable = addDecimals(manufacturerPayable, cumBal);
      else if (code === "2190") distributorPayable = addDecimals(distributorPayable, cumBal);
      else if (code === "2191") distributorSecurityDeposits = addDecimals(distributorSecurityDeposits, cumBal);
      else if (code === "2170") marketingPartnerPayable = addDecimals(marketingPartnerPayable, cumBal);
      else if (code === "2180") carrierPayable = addDecimals(carrierPayable, cumBal);
      else if (code === "2185") ncmVarianceSuspense = addDecimals(ncmVarianceSuspense, cumBal);
      else if (code === "2186") ncmExchangeCodClearing = addDecimals(ncmExchangeCodClearing, cumBal);
      else if (code === "2120") outputVat = addDecimals(outputVat, cumBal);
      else if (code === "2130") taxPayable = addDecimals(taxPayable, cumBal);
      else if (code === "2140") customerRefundsPayable = addDecimals(customerRefundsPayable, cumBal);
      else if (code === "2150") dividendsPayable = addDecimals(dividendsPayable, cumBal);
      else if (code === "2510") bankLoans = addDecimals(bankLoans, cumBal);
      else if (code === "3100") shareCapital = addDecimals(shareCapital, cumBal);
      else if (code === "3200") sharePremium = addDecimals(sharePremium, cumBal);
      else if (code === "3300") retainedEarnings = addDecimals(retainedEarnings, cumBal);
      else if (code === "3400") currentYearProfitLossAccount = addDecimals(currentYearProfitLossAccount, cumBal);
      else if (code === "3500") partnerDrawings = subtractDecimals(partnerDrawings, cumBal);
      else if (a.accountType === "ASSET" && !mappedAssetCodes.has(code)) {
        otherAssets = addDecimals(otherAssets, cumBal);
      } else if (a.accountType === "LIABILITY" && !mappedLiabilityCodes.has(code)) {
        otherLiabilities = addDecimals(otherLiabilities, cumBal);
      } else if (a.accountType === "EQUITY") {
        otherEquity = addDecimals(otherEquity, cumBal);
      }
    });

    const balanceOnExpectedSide = (balance) =>
      compareDecimals(balance, "0") > 0 ? balance : zero();
    const oppositeSideBalance = (balance) =>
      compareDecimals(balance, "0") < 0 ? subtractDecimals("0", balance) : zero();
    const assetControlBalances = [
      cash,
      bank,
      ar,
      codReceivable,
      distributorCodReceivable,
      distributorDamageReceivable,
      gatewayClearing,
      inventory,
      inputVat,
      supplierAdvances,
      vatTaxPrepayments,
      fixedAssetsGross,
    ];
    const liabilityControlBalances = [
      ap,
      manufacturerPayable,
      distributorPayable,
      distributorSecurityDeposits,
      marketingPartnerPayable,
      carrierPayable,
      ncmVarianceSuspense,
      ncmExchangeCodClearing,
      outputVat,
      taxPayable,
      customerRefundsPayable,
      dividendsPayable,
      bankLoans,
    ];
    assetControlCreditBalancesForReview = addDecimals(
      ...assetControlBalances.map(oppositeSideBalance),
    );
    liabilityControlDebitBalancesForReview = addDecimals(
      ...liabilityControlBalances.map(oppositeSideBalance),
    );
    [
      cash,
      bank,
      ar,
      codReceivable,
      distributorCodReceivable,
      distributorDamageReceivable,
      gatewayClearing,
      inventory,
      inputVat,
      supplierAdvances,
      vatTaxPrepayments,
      fixedAssetsGross,
    ] = assetControlBalances.map(balanceOnExpectedSide);
    [
      ap,
      manufacturerPayable,
      distributorPayable,
      distributorSecurityDeposits,
      marketingPartnerPayable,
      carrierPayable,
      ncmVarianceSuspense,
      ncmExchangeCodClearing,
      outputVat,
      taxPayable,
      customerRefundsPayable,
      dividendsPayable,
      bankLoans,
    ] = liabilityControlBalances.map(balanceOnExpectedSide);

    const netFixedAssets = subtractDecimals(fixedAssetsGross, accumulatedDepreciation);
    const totalCurrentAssets = addDecimals(
      cash,
      bank,
      ar,
      codReceivable,
      distributorCodReceivable,
      distributorDamageReceivable,
      gatewayClearing,
      inventory,
      inputVat,
      supplierAdvances,
      vatTaxPrepayments,
    );
    const totalAssets = addDecimals(
      totalCurrentAssets,
      netFixedAssets,
      otherAssets,
      liabilityControlDebitBalancesForReview,
    );

    const totalCurrentLiabilities = addDecimals(
      ap,
      manufacturerPayable,
      distributorPayable,
      distributorSecurityDeposits,
      marketingPartnerPayable,
      carrierPayable,
      ncmVarianceSuspense,
      ncmExchangeCodClearing,
      outputVat,
      taxPayable,
      customerRefundsPayable,
      dividendsPayable,
    );
    const totalLongTermLiabilities = bankLoans;
    const totalLiabilities = addDecimals(
      totalCurrentLiabilities,
      totalLongTermLiabilities,
      otherLiabilities,
      assetControlCreditBalancesForReview,
    );

    // Include all unclosed income-statement balances; completed closes already move earnings to equity.
    const totalEquity = addDecimals(
      shareCapital,
      sharePremium,
      retainedEarnings,
      currentYearProfitLossAccount,
      partnerDrawings,
      otherEquity,
      unclosedProfitLoss,
    );
    const totalLiabilitiesAndEquity = addDecimals(totalLiabilities, totalEquity);

    const isBalanceSheetBalanced = compareDecimals(totalAssets, totalLiabilitiesAndEquity) === 0;
    const statementIntegrity = {
      status: isBalanceSheetBalanced &&
        cashFlowStatement.isReconciled &&
        unclassifiedProfitAndLossAccounts.length === 0
        ? "POSTED_LEDGER_INTERNAL_CHECKS_PASSED"
        : "POSTED_LEDGER_INTERNAL_CHECKS_FAILED",
      balanceSheetBalanced: isBalanceSheetBalanced,
      cashFlowReconciled: cashFlowStatement.isReconciled,
      unclassifiedProfitAndLossAccountCount: unclassifiedProfitAndLossAccounts.length,
      sourceCompleteness: "NOT_ESTABLISHED",
      subledgerReconciliation: "NOT_ESTABLISHED",
    };

    res.json({
      success: true,
      period: { start, end },
      ledgerAsOf,
      reportBasis: buildPostedLedgerReportBasis({ start, end }),
      incomeStatement: serializeAccountingValue({
        revenue: {
          grossSales,
          shippingRevenue,
          collaborationFeeRevenue,
          salesReturns,
          salesDiscounts,
          netRevenue,
        },
        costOfGoodsSold: {
          directCOGS,
          freightTransport,
          packagingExpense,
          scrapLoss,
          purchaseReturns,
          totalCOGS,
        },
        grossProfit,
        operatingExpenses: {
          salaries,
          rent,
          utilities,
          marketing,
          manufacturerCommission,
          marketingPartnerCpa,
          deliveryExpense,
          ncmTransferExpense,
          distributorCounterSaleExpense,
          distributorSalesCommission,
          distributorSalaryExpense,
          softwareTools,
          miscExpenses,
          totalOperatingExpenses,
        },
        ebitda,
        nonOperating: {
          depreciationExpense,
          fixedAssetDisposalLoss,
          loanInterest,
          bankCharges,
          otherIncome,
        },
        unclassifiedProfitAndLoss: {
          accounts: unclassifiedProfitAndLossAccounts,
          netImpact: unclassifiedProfitAndLossNetImpact,
        },
        netProfitBeforeTax,
      }),
      balanceSheet: serializeAccountingValue({
        assets: {
          currentAssets: {
            cash,
            bank,
            accountsReceivable: ar,
            codReceivable,
            distributorCodReceivable,
            distributorDamageReceivable,
            gatewayClearing,
            inventory,
            inputVat,
            supplierAdvances,
            vatTaxPrepayments,
            totalCurrentAssets,
          },
          fixedAssets: {
            grossAssets: fixedAssetsGross,
            accumulatedDepreciation,
            netFixedAssets,
          },
          controlAccountDebitBalancesForReview: liabilityControlDebitBalancesForReview,
          otherAssets,
          totalAssets,
        },
        liabilities: {
          currentLiabilities: {
            accountsPayable: ap,
            manufacturerPayable,
            distributorPayable,
            distributorSecurityDeposits,
            marketingPartnerPayable,
            carrierPayable,
            ncmVarianceSuspense,
            ncmExchangeCodClearing,
            outputVat,
            taxPayable,
            customerRefundsPayable,
            dividendsPayable,
            totalCurrentLiabilities,
          },
          longTermLiabilities: {
            bankLoans,
            totalLongTermLiabilities,
          },
          controlAccountCreditBalancesForReview: assetControlCreditBalancesForReview,
          otherLiabilities,
          totalLiabilities,
        },
        equity: {
          shareCapital,
          sharePremium,
          retainedEarnings,
          currentFiscalYearNetProfit,
          unclosedPriorPeriodProfitLoss,
          unclosedProfitLoss,
          currentYearProfitLossAccount,
          partnerDrawings,
          otherEquity,
          totalEquity,
        },
        totalLiabilitiesAndEquity,
        isBalanceSheetBalanced,
      }),
      cashFlowStatement,
      integrity: statementIntegrity,
      accountingPostingStatus: await getDeliveryAccountingOutboxStatus(prisma, { includeLegacyReconciliation: true }),
    });
  } catch (error) {
    console.error("Get Realtime Financial Statements Error:", error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message, code: error.code });
  }
};

// ==========================================
// 6. SUB-LEDGER RECONCILIATION
// ==========================================

export const getSubledgerReconciliation = async (req, res) => {
  try {
    const partyControlCodes = ["1170", "1190", "1195", "2180", "2190"];
    const [
      arAccount,
      apAccount,
      payables,
      receivables,
      accounts,
      accountingPostingStatus,
      partyDocumentGroups,
      partyControlAccounts,
      ledgerAccounts,
      fixedAssets,
      journalLineGroups,
      manufacturerLogisticsJournalLines,
      manufacturerLogisticsDocuments,
      manufacturerProductionJournalLines,
      manufacturerProductionDocuments,
      customerRefundPayableJournalLines,
      customerRefundPayables,
      collaborationFeeInvoices,
      collaborationFeeDocuments,
      collaborationFeeJournalLines,
      ncmCarrierFeeAccrualJournalLines,
      ncmCarrierFeeDocuments,
      ncmCarrierFeeSettlementJournalLines,
      marketingCpaJournalEntries,
      marketingCpaDocuments,
      marketingCpaRedemptionEvents,
      accountingDocuments,
    ] = await Promise.all([
      prisma.account.findUnique({ where: { accountCode: "1130" } }),
      prisma.account.findUnique({ where: { accountCode: "2110" } }),
      prisma.accountPayable.findMany({ where: { status: { in: ["UNPAID", "PARTIALLY_PAID"] } } }),
      prisma.accountReceivable.findMany({ where: { status: { in: ["UNPAID", "PARTIALLY_RECEIVED"] } } }),
      prisma.financialAccount.findMany({
        where: { status: "ACTIVE" },
        include: { accountingAccount: true },
      }),
      getDeliveryAccountingOutboxStatus(),
      prisma.accountingDocument.groupBy({
        by: ["side", "sourceType", "documentType"],
        where: {
          status: { in: ["OPEN", "PARTIALLY_PAID"] },
          sourceType: {
            in: [
              "NCM_COD_SALE",
              "DISTRIBUTOR_COD_SALE",
              "DISTRIBUTOR_HUB_SALE",
              "DISTRIBUTOR_HUB_SALE_RETURN",
              "NCM_CARRIER_FEE",
              "DISTRIBUTOR_DELIVERY_EARNING",
              "DISTRIBUTOR_DAMAGE_LOSS_CLAIM",
            ],
          },
        },
        _sum: { remainingAmount: true },
        _count: { _all: true },
      }),
      prisma.account.findMany({
        where: { accountCode: { in: partyControlCodes } },
        select: { accountCode: true, currentBalance: true },
      }),
      prisma.account.findMany({
        select: {
          id: true,
          accountCode: true,
          accountName: true,
          normalBalance: true,
          currentBalance: true,
        },
        orderBy: { accountCode: "asc" },
      }),
      prisma.fixedAsset.findMany({
        select: {
          id: true,
          assetTag: true,
          assetName: true,
          category: true,
          purchaseCost: true,
          accumulatedDepreciation: true,
          currentBookValue: true,
          status: true,
        },
      }),
      prisma.journalLine.groupBy({
        by: ["accountId"],
        where: {
          journalEntry: { status: { in: BALANCE_REPORT_JOURNAL_STATUSES } },
        },
        _sum: { debit: true, credit: true },
      }),
      prisma.journalLine.findMany({
        where: {
          account: { is: { accountCode: "2160" } },
          journalEntry: { is: { sourceType: "MANUFACTURER_LOGISTICS", status: "POSTED" } },
        },
        select: {
          debit: true,
          credit: true,
          supplierId: true,
          accountingParty: { select: { partyType: true, sourceEntityId: true } },
          journalEntry: { select: { sourceId: true } },
        },
      }),
      prisma.accountingDocument.findMany({
        where: { side: "PAYABLE", sourceType: "MANUFACTURER_LOGISTICS" },
        select: {
          side: true,
          sourceId: true,
          originalAmount: true,
          remainingAmount: true,
          party: { select: { partyType: true, sourceEntityId: true } },
        },
      }),
      prisma.journalLine.findMany({
        where: {
          account: { is: { accountCode: "2160" } },
          journalEntry: { is: { sourceType: "MANUFACTURER_PRODUCTION", status: "POSTED" } },
        },
        select: {
          debit: true,
          credit: true,
          supplierId: true,
          accountingParty: { select: { partyType: true, sourceEntityId: true } },
          journalEntry: { select: { sourceId: true } },
        },
      }),
      prisma.accountingDocument.findMany({
        where: { side: "PAYABLE", sourceType: "MANUFACTURER_PRODUCTION" },
        select: {
          side: true,
          sourceId: true,
          originalAmount: true,
          remainingAmount: true,
          party: { select: { partyType: true, sourceEntityId: true } },
        },
      }),
      prisma.journalLine.findMany({
        where: {
          account: { is: { accountCode: { in: ["2110", "2140"] } } },
          journalEntry: {
            is: {
              sourceType: { in: ["SALES_RETURN", "ORDER_EXCHANGE"] },
              status: "POSTED",
            },
          },
        },
        select: {
          debit: true,
          credit: true,
          account: { select: { accountCode: true } },
          journalEntry: { select: { sourceType: true, sourceId: true } },
        },
      }),
      prisma.accountPayable.findMany({
        where: { referenceType: { in: ["CUSTOMER_REFUND", "CUSTOMER_EXCHANGE_REFUND"] } },
        select: {
          referenceType: true,
          referenceId: true,
          totalAmount: true,
          paidAmount: true,
          remainingBalance: true,
          status: true,
        },
      }),
      prisma.collaborationFeeInvoice.findMany({
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
          totalAmount: true,
        },
      }),
      prisma.accountingDocument.findMany({
        where: { side: "RECEIVABLE", sourceType: "COLLABORATION_FEE" },
        select: {
          id: true,
          documentType: true,
          side: true,
          sourceType: true,
          sourceId: true,
          partyId: true,
          currency: true,
          issueDate: true,
          status: true,
          originalAmount: true,
          allocatedAmount: true,
          remainingAmount: true,
        },
      }),
      prisma.journalLine.findMany({
        where: {
          account: { is: { accountCode: "1130" } },
          journalEntry: { is: { sourceType: "COLLABORATION_FEE_INVOICE", status: "POSTED" } },
        },
        select: {
          debit: true,
          credit: true,
          journalEntry: { select: { sourceType: true, sourceId: true } },
        },
      }),
      prisma.journalLine.findMany({
        where: {
          account: { is: { accountCode: "2180" } },
          journalEntry: { is: { sourceType: "NCM_CARRIER_FEE_ACCRUAL", status: "POSTED" } },
        },
        select: {
          debit: true,
          credit: true,
          journalEntry: { select: { sourceType: true, sourceId: true } },
        },
      }),
      prisma.accountingDocument.findMany({
        where: { side: "PAYABLE", sourceType: "NCM_CARRIER_FEE" },
        select: {
          side: true,
          sourceType: true,
          sourceId: true,
          originalAmount: true,
          remainingAmount: true,
          allocations: { select: { amount: true, journalEntryId: true } },
        },
      }),
      prisma.journalLine.findMany({
        where: {
          account: { is: { accountCode: "2180" } },
          journalEntry: {
            is: {
              sourceType: "PAYMENT",
              sourceId: { startsWith: "NCM-REMIT-" },
              status: "POSTED",
            },
          },
        },
        select: {
          debit: true,
          credit: true,
          journalEntry: { select: { id: true, sourceType: true, sourceId: true } },
        },
      }),
      prisma.journalEntry.findMany({
        where: { sourceType: "MARKETING_CPA" },
        select: {
          id: true,
          sourceType: true,
          sourceId: true,
          status: true,
          reversedEntryId: true,
          lines: {
            where: { account: { is: { accountCode: { in: ["6420", "2170"] } } } },
            select: {
              debit: true,
              credit: true,
              account: { select: { accountCode: true } },
              accountingParty: {
                select: { partyType: true, sourceEntityId: true, displayName: true },
              },
            },
          },
        },
      }),
      prisma.accountingDocument.findMany({
        where: { sourceType: "MARKETING_CPA" },
        select: {
          id: true,
          documentType: true,
          side: true,
          sourceType: true,
          sourceId: true,
          partyId: true,
          currency: true,
          status: true,
          originalAmount: true,
          allocatedAmount: true,
          remainingAmount: true,
          party: { select: { partyType: true, sourceEntityId: true, displayName: true } },
        },
      }),
      prisma.marketingCardEvent.findMany({
        where: { eventType: "BENEFIT_REDEEMED" },
        select: { id: true, eventType: true, referenceId: true, metadata: true },
      }),
      prisma.accountingDocument.findMany({
        select: {
          id: true,
          documentType: true,
          documentNumber: true,
          side: true,
          sourceType: true,
          sourceId: true,
          currency: true,
          originalAmount: true,
          allocatedAmount: true,
          remainingAmount: true,
          status: true,
          allocations: {
            select: {
              id: true,
              documentId: true,
              cashTransactionId: true,
              journalEntryId: true,
              allocationType: true,
              amount: true,
              reversesAllocationId: true,
            },
          },
        },
      }),
    ]);

    const {
      locations: platformInventoryLocations,
      balances: platformInventoryBalances,
      layerBalances: platformInventoryLayerBalances,
    } = await loadPlatformInventoryValuationSources(prisma, {
      includeLostLocations: true,
      includeLedgerOnlyLocations: true,
    });

    const collaborationDocumentIds = collaborationFeeDocuments.map((document) => document.id);
    const collaborationFeeAllocations = collaborationDocumentIds.length
      ? await prisma.accountingAllocation.findMany({
        where: { documentId: { in: collaborationDocumentIds } },
        select: {
          documentId: true,
          journalEntryId: true,
          allocationType: true,
          idempotencyKey: true,
          amount: true,
        },
      })
      : [];
    const collaborationFeeCreditApplications = collaborationDocumentIds.length
      ? await prisma.collaborationFeeCreditApplication.findMany({
        where: {
          OR: [
            { creditDocumentId: { in: collaborationDocumentIds } },
            { invoiceDocumentId: { in: collaborationDocumentIds } },
          ],
        },
        select: {
          idempotencyKey: true,
          creditDocumentId: true,
          invoiceDocumentId: true,
          journalEntryId: true,
          amount: true,
        },
      })
      : [];
    const collaborationReceiptJournalIds = [
      ...new Set(collaborationFeeAllocations.map((allocation) => allocation.journalEntryId).filter(Boolean)),
    ];
    const [collaborationReceiptAllocations, collaborationReceiptJournals] = collaborationReceiptJournalIds.length
      ? await Promise.all([
        prisma.accountingAllocation.findMany({
          where: { journalEntryId: { in: collaborationReceiptJournalIds } },
          select: {
            documentId: true,
            journalEntryId: true,
            allocationType: true,
            idempotencyKey: true,
            amount: true,
          },
        }),
        prisma.journalEntry.findMany({
          where: { id: { in: collaborationReceiptJournalIds } },
          select: {
            id: true,
            status: true,
            sourceType: true,
            sourceId: true,
            lines: {
              where: { account: { is: { accountCode: "1130" } } },
              select: { debit: true, credit: true },
            },
          },
        }),
      ])
      : [[], []];
    const accountingDocumentJournalIds = [
      ...new Set(
        accountingDocuments
          .flatMap((document) => document.allocations.map((allocation) => allocation.journalEntryId))
          .filter(Boolean),
      ),
    ];
    const accountingDocumentJournals = accountingDocumentJournalIds.length
      ? await prisma.journalEntry.findMany({
        where: { id: { in: accountingDocumentJournalIds } },
        select: { id: true },
      })
      : [];
    const [ncmExceptionDeliveries, ncmExceptionSettlements, ncmCodDocuments] = await Promise.all([
      prisma.deliveryOrder.findMany({
        where: { ncmOrderId: { not: null } },
        select: { id: true, ncmOrderId: true, ncmPaymentStatus: true },
      }),
      prisma.deliveryFinancialSettlement.findMany({
        where: { settlementState: { notIn: ["SETTLED", "CANCELLED"] } },
        select: { deliveryOrderId: true, settlementState: true, ncmTicketId: true },
      }),
      prisma.accountingDocument.findMany({
        where: { side: "RECEIVABLE", sourceType: "NCM_COD_SALE" },
        select: { id: true, partyId: true, remainingAmount: true, sourceId: true },
      }),
    ]);
    const ncmOperationalExceptions = buildNcmOperationalExceptions({
      deliveries: ncmExceptionDeliveries,
      settlements: ncmExceptionSettlements,
      codDocuments: ncmCodDocuments,
    });
    const accountingDocumentIntegrityReconciliation = buildAccountingDocumentIntegrityReconciliation({
      documents: accountingDocuments,
      journalEntryIds: accountingDocumentJournals.map((entry) => entry.id),
    });
    const [ncmExchangeClearingLines, ncmExchangeCodDocuments, ncmExchangeRequests] = await Promise.all([
      prisma.journalLine.findMany({
        where: {
          account: { is: { accountCode: "2186" } },
          journalEntry: { is: { status: "POSTED" } },
        },
        select: {
          debit: true,
          credit: true,
          account: { select: { accountCode: true } },
          journalEntry: { select: { status: true } },
        },
      }),
      prisma.accountingDocument.findMany({
        where: {
          side: "RECEIVABLE",
          sourceType: "NCM_COD_SALE",
          sourceId: { startsWith: "EXCHANGE-" },
        },
        select: { status: true, remainingAmount: true, sourceId: true },
      }),
      prisma.orderExchangeRequest.findMany({
        where: {
          deliveryRoute: "NCM",
          replacementStatus: "DELIVERED",
          priceDifferenceCodAmount: { gt: 0 },
        },
        select: {
          deliveryRoute: true,
          replacementStatus: true,
          priceDifferenceCodAmount: true,
          status: true,
        },
      }),
    ]);
    const ncmExchangeCodClearingReconciliation = buildNcmExchangeCodClearingReconciliation({
      journalLines: ncmExchangeClearingLines,
      exchangeCodDocuments: ncmExchangeCodDocuments,
      exchangeRequests: ncmExchangeRequests,
    });

    const arControlBalance = getJournalDerivedAccountBalance({
      account: arAccount,
      journalLineGroups,
    });
    const sumReceivables = receivables.reduce(
      (total, receivable) => addDecimals(total, receivable.remainingBalance ?? "0"),
      accountingDecimal("0"),
    );
    const arVariance = arControlBalance ? subtractDecimals(arControlBalance, sumReceivables) : null;

    const apControlBalance = getJournalDerivedAccountBalance({
      account: apAccount,
      journalLineGroups,
    });
    const dedicatedRefundSources = new Set(customerRefundPayableJournalLines
      .filter((line) => line.account?.accountCode === "2140")
      .map((line) => {
        const { sourceType, sourceId } = line.journalEntry || {};
        if (sourceType === "SALES_RETURN") return `CUSTOMER_REFUND:${sourceId}`;
        if (sourceType === "ORDER_EXCHANGE" && String(sourceId || "").startsWith("EXCHANGE-")) {
          return `CUSTOMER_EXCHANGE_REFUND:${String(sourceId).slice("EXCHANGE-".length)}`;
        }
        return null;
      })
      .filter(Boolean));
    const sumPayables = payables.reduce(
      (total, payable) => dedicatedRefundSources.has(`${payable.referenceType}:${payable.referenceId}`)
        ? total
        : addDecimals(total, payable.remainingBalance ?? "0"),
      accountingDecimal("0"),
    );
    const apVariance = apControlBalance ? subtractDecimals(apControlBalance, sumPayables) : null;

    const cashAndBankReconciliation = buildTreasuryGlReconciliation(accounts);
    const partySubledgers = buildPartySubledgerReconciliation({
      documentGroups: partyDocumentGroups,
      accounts: partyControlAccounts,
    });
    const generalLedgerBalances = buildGeneralLedgerBalanceReconciliation({
      accounts: ledgerAccounts,
      journalLineGroups,
    });
    const accountingControlCoverage = buildAccountingControlCoverage({ accounts: ledgerAccounts });
    const fixedAssetReconciliation = buildFixedAssetReconciliation({
      assets: fixedAssets,
      accounts: ledgerAccounts,
    });
    const inventoryValuationReconciliation = buildInventoryValuationReconciliation({
      balances: platformInventoryBalances,
      layerBalances: platformInventoryLayerBalances,
      locations: platformInventoryLocations,
      accounts: ledgerAccounts,
    });
    const manufacturerLogisticsReconciliation = buildManufacturerLogisticsReconciliation({
      journalLines: manufacturerLogisticsJournalLines,
      documents: manufacturerLogisticsDocuments,
    });
    const manufacturerProductionReconciliation = buildManufacturerProductionReconciliation({
      journalLines: manufacturerProductionJournalLines,
      documents: manufacturerProductionDocuments,
    });
    const customerRefundPayableReconciliation = buildCustomerRefundPayableReconciliation({
      journalLines: customerRefundPayableJournalLines,
      payables: customerRefundPayables,
    });
    const collaborationFeeReceivableReconciliation = buildCollaborationFeeReceivableReconciliation({
      invoices: collaborationFeeInvoices,
      documents: collaborationFeeDocuments,
      journalLines: collaborationFeeJournalLines,
      documentAllocations: collaborationFeeAllocations,
      allocations: collaborationReceiptAllocations,
      collectionJournals: collaborationReceiptJournals,
      creditApplications: collaborationFeeCreditApplications,
    });
    const ncmCarrierFeeReconciliation = buildNcmCarrierFeeReconciliation({
      accrualJournalLines: ncmCarrierFeeAccrualJournalLines,
      documents: ncmCarrierFeeDocuments,
      settlementJournalLines: ncmCarrierFeeSettlementJournalLines,
    });
    const marketingCpaPayableReconciliation = buildMarketingCpaPayableReconciliation({
      redemptionEvents: marketingCpaRedemptionEvents,
      journalEntries: marketingCpaJournalEntries,
      documents: marketingCpaDocuments,
    });

    res.json({
      success: true,
      coverageStatus: "PARTIAL",
      coverageGaps: [
        "Legacy AR/AP checks compare posted-journal-derived 1130/2110 balances with open legacy records, but remain partial: document arithmetic and allocation links do not establish source completeness or map every document to those GL controls.",
        "COD, gateway, settlement clearing, legacy delivery accruals, opening balances, and other receivable/payable sources remain incomplete or source-scoped.",
        "Marketing CPA redemption-event, journal, and bill matching is source-scoped below; historical rates, legacy settlements, payouts, and the full 2170 control remain unresolved.",
        "Party-level checks below cover only the listed NCM and distributor sources; carrier-fee accrual, bill, allocation, and remittance clearing is checked separately below, while historical and other-party documents remain incomplete.",
        "Delivery-sale accounting events are tracked below; other source events without journals are not yet exhaustively reconciled.",
        "GL balances are compared with journal-derived balances; any opening balance not represented by a posted journal remains unresolved.",
        `${accountingControlCoverage.unreconciledCount} configured balance-sheet control accounts do not yet have complete operational subledger reconciliation.`,
      ],
      reconciliation: {
        coverageStatus: "PARTIAL",
        coverageGaps: [
          "Legacy AR/AP checks compare posted-journal-derived 1130/2110 balances with open legacy records, but remain partial: document arithmetic and allocation links do not establish source completeness or map every document to those GL controls.",
          "COD, gateway, settlement clearing, legacy delivery accruals, opening balances, and other receivable/payable sources remain incomplete or source-scoped.",
          "Marketing CPA journal-to-bill matching is source-scoped below; missing accruals, legacy settlements, payouts, and the full 2170 control remain unresolved.",
          "Party-level checks below cover only the listed NCM and distributor sources; carrier-fee accrual, bill, allocation, and remittance clearing is checked separately below, while historical and other-party documents remain incomplete.",
          "Delivery-sale accounting events are tracked below; other source events without journals are not yet exhaustively reconciled.",
          "GL balances are compared with journal-derived balances; any opening balance not represented by a posted journal remains unresolved.",
          `${accountingControlCoverage.unreconciledCount} configured balance-sheet control accounts do not yet have complete operational subledger reconciliation.`,
        ],
        accountsReceivable: {
          glControlAccount: "1130 Accounts Receivable",
          coverageStatus: "LEGACY_PARTIAL",
          glControlBalance: arControlBalance?.toString() ?? null,
          subledgerTotal: sumReceivables.toString(),
          variance: arVariance?.toString() ?? null,
          isReconciled: arVariance?.isZero() === true,
        },
        accountsPayable: {
          glControlAccount: "2110 Accounts Payable",
          coverageStatus: "LEGACY_PARTIAL",
          glControlBalance: apControlBalance?.toString() ?? null,
          subledgerTotal: sumPayables.toString(),
          variance: apVariance?.toString() ?? null,
          isReconciled: apVariance?.isZero() === true,
        },
        accountingDocumentIntegrityReconciliation,
        partySubledgers,
        generalLedgerBalances,
        accountingControlCoverage,
        fixedAssetReconciliation,
        inventoryValuationReconciliation,
        customerRefundPayableReconciliation,
        collaborationFeeReceivableReconciliation,
        ncmCarrierFeeReconciliation,
        ncmExchangeCodClearingReconciliation,
        ncmOperationalExceptions,
        marketingCpaPayableReconciliation,
        manufacturerProductionReconciliation,
        manufacturerLogisticsReconciliation,
        cashAndBank: {
          glControlAccounts: "Explicitly mapped Treasury asset accounts",
          ...cashAndBankReconciliation,
        },
        accountingPostingStatus,
      },
      accountingPostingStatus,
    });
  } catch (error) {
    console.error("Get Subledger Reconciliation Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const getCollaborationFeeCreditApplications = async (req, res) => {
  try {
    const result = await listCollaborationFeeCreditApplications();
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error("Get Collaboration Fee Credit Applications Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to load collaboration-fee credit applications.",
      ...(error.code ? { code: error.code } : {}),
    });
  }
};

export const postCollaborationFeeCreditApplication = async (req, res) => {
  try {
    const result = await requestAccountingActionApproval({
      actionType: "COLLABORATION_CREDIT_APPLICATION",
      requestKey: getAccountingRequestKey(req),
      payload: {
        creditDocumentId: req.body?.creditDocumentId,
        invoiceDocumentId: req.body?.invoiceDocumentId,
        amount: req.body?.amount,
        reason: req.body?.notes,
      },
      actor: getAccountingAdminActor(req),
      auditContext: getAccountingAuditContext(req),
    });
    return res.status(result.isReplay ? 200 : 202).json({
      success: true,
      alreadyPending: true,
      message: result.isReplay
        ? "This collaboration-fee credit application request already exists."
        : "Partner credit application submitted for independent Admin approval.",
      approvalRequest: result.approvalRequest,
    });
  } catch (error) {
    console.error("Apply Collaboration Fee Credit Error:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to apply collaboration-fee credit.",
      ...(error.code ? { code: error.code } : {}),
    });
  }
};

// ==========================================
// 7. FISCAL YEARS AND PERIODS
// ==========================================

export const getFiscalYearsAndPeriods = async (req, res) => {
  try {
    const fiscalYears = await prisma.fiscalYear.findMany({
      include: {
        periods: {
          orderBy: { periodName: "asc" },
          include: {
            closeEvents: {
              orderBy: { sequence: "desc" },
              take: 20,
              select: {
                id: true,
                sequence: true,
                cycle: true,
                eventType: true,
                actorAccountId: true,
                actorRole: true,
                subjectSequence: true,
                checklistSnapshot: true,
                reason: true,
                createdAt: true,
              },
            },
          },
        },
      },
      orderBy: { startDate: "desc" },
    });
    res.json({ success: true, fiscalYears });
  } catch (error) {
    console.error("Get Fiscal Years Error:", error);
    res.json({ success: false, message: error.message });
  }
};

export const createFiscalYear = async (req, res) => {
  try {
    const { name, startDate, endDate, calendar } = req.body;
    if (!name || !startDate || !endDate) {
      return res.status(400).json({ success: false, message: "Fiscal Year Name, BS start date, and BS end date are required." });
    }
    if (calendar && String(calendar).trim().toUpperCase() !== "BS") {
      return res.status(400).json({
        success: false,
        message: "Fiscal year dates must use the BS calendar.",
        code: "INVALID_CALENDAR",
      });
    }
    const result = await prisma.$transaction(async (tx) => {
      const calendars = await getNepaliCalendarYears(tx);
      const fiscalYear = await getConfiguredNepaliFiscalYear(startDate, endDate, calendars);
      const record = await tx.fiscalYear.create({
        data: {
          name: name.trim(),
          startDate: fiscalYear.fiscalYearStart,
          endDate: fiscalYear.fiscalYearEnd,
          status: "OPEN",
        },
      });
      await tx.accountingPeriod.createMany({
        data: fiscalYear.periods.map((period) => ({
          ...period,
          fiscalYearId: record.id,
        })),
      });
      return { fiscalYear: record, periodCount: fiscalYear.periods.length };
    });

    res.json({
      success: true,
      message: `Fiscal Year created successfully with ${result.periodCount} BS accounting periods.`,
      fiscalYear: result.fiscalYear,
      periodCount: result.periodCount,
    });
  } catch (error) {
    console.error("Create Fiscal Year Error:", error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message, code: error.code });
  }
};

export const togglePeriodStatus = async (req, res) => {
  return res.status(409).json({
    success: false,
    message: "Direct accounting-period status changes are disabled. Use the independent close or reopen approval workflow.",
    code: "PERIOD_CLOSE_WORKFLOW_REQUIRED",
  });
};

const periodCloseActor = (req) => ({
  accountId: req.auth?.accountId,
  role: req.auth?.role,
  ipAddress: req.ip,
  userAgent: req.get?.("user-agent") || req.headers?.["user-agent"],
  correlationId: req.correlationId || null,
});

const periodCloseErrorResponse = (res, error, defaultMessage) => {
  console.error(defaultMessage, error);
  return res.status(error.statusCode || 500).json({
    success: false,
    message: error.message || defaultMessage,
    ...(error.code ? { code: error.code } : {}),
  });
};

const requestIdempotencyKey = (req) => req.headers["idempotency-key"] || req.body?.idempotencyKey;

export const getPeriodCloseChecklist = async (_req, res) => {
  try {
    const checklist = await getAccountingPeriodCloseChecklist();
    return res.json({ success: true, checklistVersion: checklist.version, checklist: checklist.items });
  } catch (error) {
    return periodCloseErrorResponse(res, error, "Unable to load accounting period close checklist.");
  }
};

export const getPeriodClosePackController = async (req, res) => {
  try {
    const result = await createAccountingPeriodClosePack({
      periodId: req.params?.periodId,
      actor: periodCloseActor(req),
    });
    return res.json(result);
  } catch (error) {
    return periodCloseErrorResponse(res, error, "Unable to generate accounting period close pack.");
  }
};

export const submitPeriodCloseController = async (req, res) => {
  try {
    const result = await submitAccountingPeriodClose({
      periodId: req.body?.periodId,
      checklist: req.body?.checklist,
      checklistVersion: req.body?.checklistVersion,
      idempotencyKey: requestIdempotencyKey(req),
      actor: periodCloseActor(req),
    });
    return res.status(result.isReplay ? 200 : 201).json(result);
  } catch (error) {
    return periodCloseErrorResponse(res, error, "Unable to submit accounting period close.");
  }
};

export const reviewPeriodCloseController = async (req, res) => {
  try {
    const result = await reviewAccountingPeriodClose({
      periodId: req.body?.periodId,
      decision: req.body?.decision,
      reason: req.body?.reason,
      idempotencyKey: requestIdempotencyKey(req),
      actor: periodCloseActor(req),
    });
    return res.json(result);
  } catch (error) {
    return periodCloseErrorResponse(res, error, "Unable to review accounting period close.");
  }
};

export const requestPeriodReopenController = async (req, res) => {
  try {
    const result = await requestAccountingPeriodReopen({
      periodId: req.body?.periodId,
      reason: req.body?.reason,
      idempotencyKey: requestIdempotencyKey(req),
      actor: periodCloseActor(req),
    });
    return res.status(result.isReplay ? 200 : 201).json(result);
  } catch (error) {
    return periodCloseErrorResponse(res, error, "Unable to request accounting period reopening.");
  }
};

export const reviewPeriodReopenController = async (req, res) => {
  try {
    const result = await reviewAccountingPeriodReopen({
      periodId: req.body?.periodId,
      decision: req.body?.decision,
      reason: req.body?.reason,
      idempotencyKey: requestIdempotencyKey(req),
      actor: periodCloseActor(req),
    });
    return res.json(result);
  } catch (error) {
    return periodCloseErrorResponse(res, error, "Unable to review accounting period reopening.");
  }
};

export const closeFiscalYearController = async (req, res) => {
  try {
    const { fiscalYearId } = req.body;
    if (!fiscalYearId) {
      return res.status(400).json({ success: false, message: "fiscalYearId is required." });
    }
    const periods = await prisma.accountingPeriod.findMany({
      where: { fiscalYearId },
      select: {
        status: true,
        closeEvents: {
          orderBy: { sequence: "desc" },
          take: 1,
          select: { eventType: true },
        },
      },
    });
    if (!periods.length || periods.some((period) => period.status !== "CLOSED" || period.closeEvents[0]?.eventType !== "CLOSE_APPROVED")) {
      return res.status(409).json({
        success: false,
        message: "Every accounting period must be closed through its independent close approval before the fiscal year can be closed.",
        code: "PERIODS_NOT_APPROVED_FOR_FISCAL_CLOSE",
      });
    }
    const { closeFiscalYear } = await import("../services/fiscalClosingService.js");
    const result = await closeFiscalYear({
      fiscalYearId,
      closedBy: req.auth?.accountId || "ADMIN",
    });
    return res.json(result);
  } catch (error) {
    console.error("Close Fiscal Year Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const reopenFiscalYearController = async (req, res) => {
  try {
    const { fiscalYearId, reason } = req.body;
    if (!fiscalYearId) {
      return res.status(400).json({ success: false, message: "fiscalYearId is required." });
    }
    if (!String(reason || "").trim()) {
      return res.status(400).json({
        success: false,
        message: "A reason is required to reopen a fiscal year.",
        code: "REOPEN_REASON_REQUIRED",
      });
    }
    const periods = await prisma.accountingPeriod.findMany({
      where: { fiscalYearId },
      select: {
        status: true,
        closeEvents: {
          orderBy: { sequence: "desc" },
          take: 1,
          select: { eventType: true },
        },
      },
    });
    if (!periods.length || periods.some((period) => period.status !== "OPEN" || period.closeEvents[0]?.eventType !== "REOPEN_APPROVED")) {
      return res.status(409).json({
        success: false,
        message: "Each closed accounting period must first be reopened through its independent approval workflow.",
        code: "PERIOD_REOPEN_APPROVAL_REQUIRED",
      });
    }
    const { reopenFiscalYear } = await import("../services/fiscalClosingService.js");
    const result = await reopenFiscalYear({
      fiscalYearId,
      reopenedBy: req.auth?.accountId || "ADMIN",
      reason: String(reason).trim(),
    });
    return res.json(result);
  } catch (error) {
    console.error("Reopen Fiscal Year Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};
