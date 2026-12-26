/* eslint-disable react/prop-types */
import { useState, useEffect, useCallback, useRef } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { backendUrl } from "../App";
import { Link } from "react-router-dom";
import AccountingPostingStatusBanner from "../components/AccountingPostingStatusBanner";
import { usePermissions } from "../auth/PermissionsContext";
import { compareDecimalStrings, formatNprAmount } from "../utils/decimalDisplay";

const ManufacturerPayableReconciliationSection = ({ title, sourceLabel, reconciliation = {} }) => {
  const rows = reconciliation.sources || [];

  return (
    <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
      <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-sm font-bold text-slate-900">{title}</h2>
          <p className="mt-1 text-xs text-slate-500">{reconciliation.coverageNote || "Source-linked manufacturer payable documents compared with posted 2160 journal lines."}</p>
        </div>
        <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${
          reconciliation.isReconciled ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"
        }`}>
          {Number(reconciliation.sourceCount || 0) === 0
            ? "NO SOURCE ACTIVITY"
            : reconciliation.isReconciled
            ? "SOURCE MATCH"
            : `${Number(reconciliation.unmatchedCount || 0)} SOURCE(S) NEED REVIEW`}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-3 border-b border-slate-100 px-5 py-3 text-xs sm:grid-cols-4">
        <div><span className="text-slate-500">Posted payable</span><p className="mt-1 font-mono font-semibold">Rs {Number(reconciliation.journalPayable || 0).toLocaleString()}</p></div>
        <div><span className="text-slate-500">Document total</span><p className="mt-1 font-mono font-semibold">Rs {Number(reconciliation.documentOriginal || 0).toLocaleString()}</p></div>
        <div><span className="text-slate-500">Open documents</span><p className="mt-1 font-mono font-semibold">Rs {Number(reconciliation.documentOutstanding || 0).toLocaleString()}</p></div>
        <div><span className="text-slate-500">Variance</span><p className="mt-1 font-mono font-semibold">Rs {Number(reconciliation.variance || 0).toLocaleString()}</p></div>
      </div>
      <div className="max-h-80 overflow-auto">
        <table className="min-w-full text-left text-xs">
          <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-5 py-3 font-semibold">Manufacturer</th>
              <th className="px-5 py-3 font-semibold">{sourceLabel}</th>
              <th className="px-5 py-3 text-right font-semibold">Journal payable</th>
              <th className="px-5 py-3 text-right font-semibold">Bill original</th>
              <th className="px-5 py-3 text-right font-semibold">Bill open</th>
              <th className="px-5 py-3 text-right font-semibold">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((row) => (
              <tr key={`${row.manufacturerId || "unattributed"}:${row.sourceId}`} className="text-slate-700">
                <td className="px-5 py-3 font-mono">{row.manufacturerId || "Unattributed"}</td>
                <td className="px-5 py-3 font-mono">{row.sourceId}</td>
                <td className="px-5 py-3 text-right font-mono">Rs {Number(row.journalPayable || 0).toLocaleString()}</td>
                <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentOriginal || 0).toLocaleString()}</td>
                <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentOutstanding || 0).toLocaleString()}</td>
                <td className="px-5 py-3 text-right">
                  <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${row.isReconciled ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
                    {row.status}
                  </span>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr><td colSpan={6} className="px-5 py-8 text-center text-slate-400">No posted journals or payable documents found for this source.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
};

const AccountingHealth = ({ token }) => {
  const [reconciliation, setReconciliation] = useState(null);
  const [trialBalanceData, setTrialBalanceData] = useState(null);
  const [financialStatements, setFinancialStatements] = useState(null);
  const [collaborationFeeCredits, setCollaborationFeeCredits] = useState([]);
  const [creditApplication, setCreditApplication] = useState({
    creditDocumentId: "",
    invoiceDocumentId: "",
    amount: "",
    notes: "",
  });
  const [creditApplicationError, setCreditApplicationError] = useState("");
  const [applyingCredit, setApplyingCredit] = useState(false);
  const [loading, setLoading] = useState(true);
  const creditApplicationRequest = useRef(null);
  const deliveryBackfillRequest = useRef(null);
  const [selectedBackfillOrderIds, setSelectedBackfillOrderIds] = useState([]);
  const [backfillReason, setBackfillReason] = useState("");
  const [submittingBackfill, setSubmittingBackfill] = useState(false);
  const [backfillingCustomerReturnId, setBackfillingCustomerReturnId] = useState("");
  const { can } = usePermissions();

  const fetchHealthData = useCallback(async () => {
    try {
      setLoading(true);
      const [recRes, tbRes, stmtRes] = await Promise.all([
        axios.get(`${backendUrl}/api/accounting/subledger-reconciliation`, { headers: { token } }),
        axios.get(`${backendUrl}/api/accounting/trial-balance`, { headers: { token } }),
        axios.get(`${backendUrl}/api/accounting/financial-statements`, { headers: { token } }),
      ]);

      if (recRes.data.success) {
        setReconciliation(recRes.data.reconciliation || null);
      }
      if (tbRes.data.success) {
        setTrialBalanceData(tbRes.data);
      }
      if (stmtRes.data.success) {
        setFinancialStatements(stmtRes.data);
      }
      try {
        const creditRes = await axios.get(`${backendUrl}/api/accounting/collaboration-fee-credit-applications`, { headers: { token } });
        if (creditRes.data.success) {
          setCollaborationFeeCredits(creditRes.data.creditNotes || []);
          setCreditApplicationError("");
        } else {
          throw new Error(creditRes.data.message || "Unable to load partner credit applications.");
        }
      } catch (error) {
        console.error("Failed to load collaboration fee credit applications", error);
        setCollaborationFeeCredits([]);
        setCreditApplicationError(error.response?.data?.message || error.message || "Unable to load partner credits.");
      }
    } catch (err) {
      console.error(err);
      toast.error("Failed to compile accounting reconciliation health data");
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (token) fetchHealthData();
  }, [token, fetchHealthData]);

  const selectedCredit = collaborationFeeCredits.find(({ id }) => id === creditApplication.creditDocumentId);
  const selectedInvoice = selectedCredit?.invoices?.find(({ id }) => id === creditApplication.invoiceDocumentId);
  const maxCreditApplication = selectedCredit && selectedInvoice
    ? Math.min(Number(selectedCredit.remainingAmount), Number(selectedInvoice.remainingAmount))
    : 0;

  const submitCollaborationFeeCreditApplication = async (event) => {
    event.preventDefault();
    const amount = Number(creditApplication.amount);
    if (
      !selectedCredit ||
      !selectedInvoice ||
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount > maxCreditApplication ||
      !creditApplication.notes.trim()
    ) {
      toast.error("Choose an eligible credit and invoice, enter a valid amount, and provide notes.");
      return;
    }

    setApplyingCredit(true);
    try {
      const requestFingerprint = JSON.stringify({
        creditDocumentId: selectedCredit.id,
        invoiceDocumentId: selectedInvoice.id,
        amount,
        notes: creditApplication.notes,
      });
      if (creditApplicationRequest.current?.fingerprint !== requestFingerprint) {
        creditApplicationRequest.current = {
          fingerprint: requestFingerprint,
          idempotencyKey: `collab-fee-credit:${globalThis.crypto.randomUUID()}`,
        };
      }
      const response = await axios.post(
        `${backendUrl}/api/accounting/collaboration-fee-credit-applications`,
        {
          creditDocumentId: selectedCredit.id,
          invoiceDocumentId: selectedInvoice.id,
          amount,
          notes: creditApplication.notes,
        },
        {
          headers: {
            token,
            "Idempotency-Key": creditApplicationRequest.current.idempotencyKey,
          },
        }
      );
      creditApplicationRequest.current = null;
      toast.info(response.data.message || "Partner credit application submitted for independent Admin approval.");
      setCreditApplication({ creditDocumentId: "", invoiceDocumentId: "", amount: "", notes: "" });
      await fetchHealthData();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not apply the partner credit.");
    } finally {
      setApplyingCredit(false);
    }
  };

  const submitDeliveryAccountingBackfill = async (event) => {
    event.preventDefault();
    if (selectedBackfillOrderIds.length === 0 || !backfillReason.trim()) {
      toast.error("Select at least one delivery and provide a recovery reason.");
      return;
    }

    setSubmittingBackfill(true);
    try {
      const requestFingerprint = JSON.stringify({
        orderIds: selectedBackfillOrderIds,
        reason: backfillReason.trim(),
      });
      if (deliveryBackfillRequest.current?.fingerprint !== requestFingerprint) {
        deliveryBackfillRequest.current = {
          fingerprint: requestFingerprint,
          idempotencyKey: `ncm-delivery-backfill:${globalThis.crypto.randomUUID()}`,
        };
      }
      const response = await axios.post(
        `${backendUrl}/api/accounting/delivery-accounting/backfill-approval`,
        {
          orderIds: selectedBackfillOrderIds,
          reason: backfillReason.trim(),
        },
        {
          headers: {
            token,
            "Idempotency-Key": deliveryBackfillRequest.current.idempotencyKey,
          },
        }
      );
      deliveryBackfillRequest.current = null;
      toast.info(response.data.message || "Recovery submitted for independent Admin approval.");
      setSelectedBackfillOrderIds([]);
      setBackfillReason("");
      await fetchHealthData();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not submit the delivery accounting recovery request.");
    } finally {
      setSubmittingBackfill(false);
    }
  };

  const backfillCustomerReturnJournal = async (row) => {
    if (!can("accounting:journal_create")) return;
    const refundAmount = Number(row.payablePaid || 0).toLocaleString();
    if (!window.confirm(
      `Post the missing sales-return journal for return ${row.sourceId} using its accepted inspection and approved refund data (Rs ${refundAmount})? This will not change the refund payment or cash flow.`,
    )) return;

    setBackfillingCustomerReturnId(row.sourceId);
    try {
      const response = await axios.post(
        `${backendUrl}/api/accounting/customer-return-refunds/${encodeURIComponent(row.sourceId)}/backfill-accounting`,
        {},
        { headers: { token } },
      );
      toast.success(response.data.message || "The customer return journal was backfilled.");
      await fetchHealthData();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not backfill the customer return journal.");
    } finally {
      setBackfillingCustomerReturnId("");
    }
  };

  const toggleBackfillOrder = (orderId) => {
    setSelectedBackfillOrderIds((current) =>
      current.includes(orderId)
        ? current.filter((id) => id !== orderId)
        : [...current, orderId]);
  };

  const ar = reconciliation?.accountsReceivable || {};
  const ap = reconciliation?.accountsPayable || {};
  const accountingDocumentIntegrity = reconciliation?.accountingDocumentIntegrityReconciliation || {};
  const accountingDocumentGroups = accountingDocumentIntegrity.bySource || [];
  const accountingDocumentExceptions = accountingDocumentIntegrity.exceptions || [];
  const partySubledgers = reconciliation?.partySubledgers || [];
  const generalLedgerBalances = reconciliation?.generalLedgerBalances || {};
  const generalLedgerAccountRows = generalLedgerBalances.accounts || [];
  const controlCoverage = reconciliation?.accountingControlCoverage || {};
  const controlCoverageRows = controlCoverage.controls || [];
  const ncmCarrierFees = reconciliation?.ncmCarrierFeeReconciliation || {};
  const ncmCarrierFeeRows = ncmCarrierFees.sources || [];
  const ncmExchangeClearing = reconciliation?.ncmExchangeCodClearingReconciliation || {};
  const ncmOperationalExceptions = reconciliation?.ncmOperationalExceptions || {};
  const ncmExceptionRows = ncmOperationalExceptions.exceptions || [];
  const marketingCpaPayables = reconciliation?.marketingCpaPayableReconciliation || {};
  const marketingCpaPayableRows = marketingCpaPayables.sources || [];
  const collaborationFeeReceivables = reconciliation?.collaborationFeeReceivableReconciliation || {};
  const collaborationFeeReceivableRows = collaborationFeeReceivables.sources || [];
  const customerRefundPayables = reconciliation?.customerRefundPayableReconciliation || {};
  const customerRefundPayableRows = customerRefundPayables.sources || [];
  const manufacturerProduction = reconciliation?.manufacturerProductionReconciliation || {};
  const manufacturerLogistics = reconciliation?.manufacturerLogisticsReconciliation || {};
  const fixedAssetReconciliation = reconciliation?.fixedAssetReconciliation || {};
  const fixedAssetControlRows = fixedAssetReconciliation.controls || [];
  const inventoryValuation = reconciliation?.inventoryValuationReconciliation || {};
  const cashBank = reconciliation?.cashAndBank || {};
  const isTbBalanced = Boolean(trialBalanceData?.isBalanced);
  const isBsBalanced = Boolean(financialStatements?.isBalanceSheetBalanced);
  const hasCompleteCoverage = reconciliation?.coverageStatus === "COMPLETE";
  const accountingPostingStatus = financialStatements?.accountingPostingStatus || reconciliation?.accountingPostingStatus;
  const hasUnpostedDeliveryAccounting =
    Number(accountingPostingStatus?.unpostedCount || 0) > 0 ||
    Number(accountingPostingStatus?.untrackedCount || 0) > 0 ||
    Number(accountingPostingStatus?.reviewRequiredCount || 0) > 0 ||
    Boolean(accountingPostingStatus?.scanTruncated);
  const untrackedDeliverySales = financialStatements?.accountingPostingStatus?.untrackedDeliverySales || [];

  const allReconciled =
    hasCompleteCoverage &&
    Boolean(ar.isReconciled) &&
    Boolean(ap.isReconciled) &&
    Boolean(cashBank.isReconciled) &&
    isTbBalanced &&
    isBsBalanced &&
    Boolean(generalLedgerBalances.isReconciled) &&
    !hasUnpostedDeliveryAccounting;

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Accounting Health &amp; Subledger Reconciliation</h1>
            <span
              className={`px-2.5 py-0.5 rounded-full text-xs font-semibold border ${
                allReconciled
                  ? "bg-emerald-100 text-emerald-800 border-emerald-200"
                  : "bg-amber-100 text-amber-800 border-amber-200"
              }`}
            >
              {allReconciled ? "All Controls Reconciled" : hasCompleteCoverage ? "Action Required" : "Coverage Incomplete"}
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Continuous automated verification of General Ledger control accounts against operating subledgers and double-entry invariants
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={fetchHealthData}
            disabled={loading}
            className="px-3.5 py-2 border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-medium rounded-xl flex items-center gap-1.5 transition-colors shadow-xs disabled:cursor-not-allowed disabled:opacity-50"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            {loading ? "Refreshing..." : "Re-run Health Engine"}
          </button>
        </div>
      </div>

      {/* OVERALL HEALTH STATUS BANNER */}
      <div
        className={`p-6 rounded-2xl border transition-all ${
          allReconciled
            ? "bg-gradient-to-r from-emerald-900 to-slate-900 text-white border-emerald-800 shadow-sm"
            : "bg-gradient-to-r from-amber-900 to-slate-900 text-white border-amber-800 shadow-sm"
        }`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className={`w-3 h-3 rounded-full ${allReconciled ? "bg-emerald-400" : "bg-amber-400 animate-ping"}`}></span>
              <h2 className="text-lg font-bold">
                {allReconciled
                  ? "Configured balances match"
                  : !hasCompleteCoverage
                  ? "Reconciliation coverage incomplete"
                  : "Variance Identified Across Subsidiary Ledgers"}
              </h2>
            </div>
            <p className="text-xs text-slate-300">
              {allReconciled
                ? "All configured ledgers and source-event coverage checks match for this run."
                : !hasCompleteCoverage
                ? "Some control accounts and source-event populations are not yet connected to complete subledgers. Treat matching totals as partial checks, not a complete reconciliation."
                : "One or more configured comparisons do not reconcile. Review the mapping and unmatched balances below."}
            </p>
          </div>
          <div className="flex items-center gap-2 self-start sm:self-center">
            <Link
              to="/journal-entries"
              className="px-4 py-2 bg-white text-slate-900 hover:bg-slate-100 font-semibold text-xs rounded-xl shadow-xs transition-colors"
            >
              View Journal Entries
            </Link>
          </div>
        </div>
      </div>

      <AccountingPostingStatusBanner status={accountingPostingStatus} />

      {untrackedDeliverySales.length > 0 && (
        <section className="rounded-2xl border border-amber-200 bg-white p-5 shadow-xs">
          <div className="mb-4">
            <h2 className="text-sm font-bold text-slate-900">Historical NCM deliveries missing sale accounting</h2>
            <p className="mt-1 text-xs leading-5 text-slate-600">
              These orders are confirmed delivered but have no delivery accounting event, sale journal, or COD accounting document.
              Review source evidence and the delivery date before requesting recovery. Approval queues the normal idempotent sale posting;
              it does not record another cash receipt.
            </p>
            {financialStatements?.accountingPostingStatus?.scanTruncated && (
              <p className="mt-1 text-xs font-semibold text-amber-800">The candidate scan reached its limit; additional historical orders may exist.</p>
            )}
          </div>
          <div className="overflow-x-auto">
            <table className="min-w-full text-left text-xs">
              <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
                <tr>
                  {can("accounting:journal_create") && <th className="px-3 py-2">Select</th>}
                  <th className="px-3 py-2">Order</th>
                  <th className="px-3 py-2">NCM ID</th>
                  <th className="px-3 py-2">Delivered</th>
                  <th className="px-3 py-2 text-right">Order amount</th>
                  <th className="px-3 py-2 text-right">COD expected</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {untrackedDeliverySales.map((sale) => (
                  <tr key={sale.orderId} className="text-slate-700">
                    {can("accounting:journal_create") && (
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          checked={selectedBackfillOrderIds.includes(sale.orderId)}
                          onChange={() => toggleBackfillOrder(sale.orderId)}
                          aria-label={`Select order ${sale.orderReference} for accounting recovery`}
                        />
                      </td>
                    )}
                    <td className="px-3 py-2">
                      <span className="font-semibold">{sale.orderReference}</span>
                      <span className="block font-mono text-[10px] text-slate-500">{sale.orderId}</span>
                    </td>
                    <td className="px-3 py-2 font-mono">{sale.ncmOrderId}</td>
                    <td className="px-3 py-2">{new Date(sale.deliveredAt).toLocaleString("en-NP", { timeZone: "Asia/Kathmandu" })}</td>
                    <td className="px-3 py-2 text-right font-mono">Rs {formatNprAmount(String(sale.orderAmount ?? "0"))}</td>
                    <td className="px-3 py-2 text-right font-mono">Rs {formatNprAmount(String(sale.codAmount ?? "0"))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {can("accounting:journal_create") && (
            <form onSubmit={submitDeliveryAccountingBackfill} className="mt-4 grid gap-3 md:grid-cols-[1fr_auto]">
              <label className="text-xs font-semibold text-slate-700">
                Recovery reason
                <textarea
                  required
                  minLength={3}
                  maxLength={2000}
                  value={backfillReason}
                  onChange={(event) => setBackfillReason(event.target.value)}
                  rows={2}
                  className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"
                  placeholder="Explain the source reconciliation supporting these historical delivery postings."
                />
              </label>
              <button
                type="submit"
                disabled={submittingBackfill || selectedBackfillOrderIds.length === 0 || selectedBackfillOrderIds.length > 25}
                className="self-end rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                {submittingBackfill ? "Submitting…" : `Request recovery approval (${selectedBackfillOrderIds.length})`}
              </button>
            </form>
          )}
          {financialStatements?.accountingPostingStatus?.untrackedCount > untrackedDeliverySales.length && (
            <p className="mt-3 text-[10px] text-slate-500">
              Showing {untrackedDeliverySales.length} of at least {financialStatements.accountingPostingStatus.untrackedCount} untracked deliveries.
            </p>
          )}
        </section>
      )}

      {Number(financialStatements?.accountingPostingStatus?.reviewRequiredCount || 0) > 0 && (
        <section className="rounded-2xl border border-rose-200 bg-rose-50 p-5">
          <h2 className="text-sm font-bold text-rose-950">NCM sale documents needing manual reconciliation</h2>
          <p className="mt-1 text-xs leading-5 text-rose-900">
            These delivered orders have a COD document but no matching sale event or journal. Do not request automatic recovery:
            first reconcile each document and any settlement allocation against the General Ledger.
          </p>
          <ul className="mt-3 space-y-1 text-xs font-mono text-rose-900">
            {financialStatements.accountingPostingStatus.reviewRequiredDeliverySales.map((sale) => (
              <li key={sale.orderId}>{sale.orderReference} · NCM {sale.ncmOrderId} · {sale.orderId}</li>
            ))}
          </ul>
        </section>
      )}

      {reconciliation?.coverageGaps?.length > 0 && (
        <div className="border border-amber-200 bg-amber-50 p-4 rounded-lg">
          <h2 className="text-xs font-bold text-amber-900">Reconciliation coverage gaps</h2>
          <ul className="mt-2 space-y-1 text-xs text-amber-800">
            {reconciliation.coverageGaps.map((gap) => <li key={gap}>{gap}</li>)}
          </ul>
        </div>
      )}

      {/* RECONCILIATION CARDS GRID */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {/* 1. ACCOUNTS RECEIVABLE RECONCILIATION */}
        <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-xs flex flex-col justify-between space-y-4">
          <div>
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                Accounts Receivable Subledger
              </span>
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                  ar.coverageStatus !== "COMPLETE"
                    ? "bg-amber-100 text-amber-800"
                    : ar.isReconciled
                    ? "bg-emerald-100 text-emerald-800"
                    : "bg-rose-100 text-rose-800"
                }`}
              >
                {ar.coverageStatus !== "COMPLETE" ? "Partial Coverage" : ar.isReconciled ? "Reconciled" : "Variance Detected"}
              </span>
            </div>
            <h3 className="text-base font-bold text-slate-900 mt-1">
              Customer AR vs GL Control
            </h3>
            <p className="text-[11px] text-slate-400">GL Account: 1130 Accounts Receivable</p>

            <div className="space-y-2 mt-4 pt-3 border-t border-slate-100 text-xs">
              <div className="flex justify-between text-slate-600">
                <span>GL Control Balance (1130):</span>
                <span className="font-mono font-bold text-slate-900">
                  Rs {formatNprAmount(ar.glControlBalance ?? "0")}
                </span>
              </div>
              <div className="flex justify-between text-slate-600">
                <span>Legacy open AR total:</span>
                <span className="font-mono font-bold text-slate-900">
                  Rs {formatNprAmount(ar.subledgerTotal ?? "0")}
                </span>
              </div>
              <p className="text-[10px] leading-4 text-slate-400">
                Legacy AccountReceivable records only; modern document integrity is shown separately and does not establish full 1130 coverage.
              </p>
              <div className="flex justify-between pt-2 border-t border-slate-100 font-semibold">
                <span>Reconciliation Variance:</span>
                <span
                  className={`font-mono ${
                    compareDecimalStrings(ar.variance ?? "0", "0") === 0 ? "text-emerald-600" : "text-rose-600"
                  }`}
                >
                  Rs {formatNprAmount(ar.variance ?? "0")}
                </span>
              </div>
            </div>
          </div>

          <Link
            to="/payables"
            className="w-full text-center py-2 bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-semibold rounded-xl border border-slate-200 transition-colors"
          >
            Inspect Open Receivables &rarr;
          </Link>
        </div>

        {/* 2. ACCOUNTS PAYABLE RECONCILIATION */}
        <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-xs flex flex-col justify-between space-y-4">
          <div>
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                Accounts Payable Subledger
              </span>
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                  ap.coverageStatus !== "COMPLETE"
                    ? "bg-amber-100 text-amber-800"
                    : ap.isReconciled
                    ? "bg-emerald-100 text-emerald-800"
                    : "bg-rose-100 text-rose-800"
                }`}
              >
                {ap.coverageStatus !== "COMPLETE" ? "Partial Coverage" : ap.isReconciled ? "Reconciled" : "Variance Detected"}
              </span>
            </div>
            <h3 className="text-base font-bold text-slate-900 mt-1">
              Supplier / AP vs GL Control
            </h3>
            <p className="text-[11px] text-slate-400">GL Account: 2110 Accounts Payable</p>

            <div className="space-y-2 mt-4 pt-3 border-t border-slate-100 text-xs">
              <div className="flex justify-between text-slate-600">
                <span>GL Control Balance (2110):</span>
                <span className="font-mono font-bold text-slate-900">
                  Rs {formatNprAmount(ap.glControlBalance ?? "0")}
                </span>
              </div>
              <div className="flex justify-between text-slate-600">
                <span>Legacy open AP total:</span>
                <span className="font-mono font-bold text-slate-900">
                  Rs {formatNprAmount(ap.subledgerTotal ?? "0")}
                </span>
              </div>
              <p className="text-[10px] leading-4 text-slate-400">
                Legacy AccountPayable records only; modern document integrity is shown separately and does not establish full 2110 coverage.
              </p>
              <div className="flex justify-between pt-2 border-t border-slate-100 font-semibold">
                <span>Reconciliation Variance:</span>
                <span
                  className={`font-mono ${
                    compareDecimalStrings(ap.variance ?? "0", "0") === 0 ? "text-emerald-600" : "text-rose-600"
                  }`}
                >
                  Rs {formatNprAmount(ap.variance ?? "0")}
                </span>
              </div>
            </div>
          </div>

          <Link
            to="/payables"
            className="w-full text-center py-2 bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-semibold rounded-xl border border-slate-200 transition-colors"
          >
            Inspect Open Payables &rarr;
          </Link>
        </div>

        {/* 3. CASH & BANK LIQUIDITY RECONCILIATION */}
        <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-xs flex flex-col justify-between space-y-4">
          <div>
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                Treasury &amp; Bank Subledger
              </span>
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                  cashBank.isReconciled
                    ? "bg-emerald-100 text-emerald-800"
                    : "bg-amber-100 text-amber-800"
                }`}
              >
                {cashBank.isReconciled
                  ? "Reconciled"
                  : Number(cashBank.unmappedAccountCount || 0) > 0
                  ? "Mapping Required"
                  : "Variance Detected"}
              </span>
            </div>
            <h3 className="text-base font-bold text-slate-900 mt-1">
              Treasury Cash vs GL Control
            </h3>
            <p className="text-[11px] text-slate-400">Each Treasury balance is compared exactly with its mapped GL account. Account 1180 can include wallet and gateway-clearing activity; this is not a bank or wallet-provider reconciliation.</p>

            <div className="space-y-2 mt-4 pt-3 border-t border-slate-100 text-xs">
              <div className="flex justify-between text-slate-600">
                <span>Mapped GL balance:</span>
                <span className="font-mono font-bold text-slate-900">
                  Rs {formatNprAmount(cashBank.glTotalBalance || "0")}
                </span>
              </div>
              <div className="flex justify-between text-slate-600">
                <span>Mapped Treasury balance:</span>
                <span className="font-mono font-bold text-slate-900">
                  Rs {formatNprAmount(cashBank.treasuryAccountsTotal || "0")}
                </span>
              </div>
              <div className="flex justify-between pt-2 border-t border-slate-100 font-semibold">
                <span>Gross mapped variance:</span>
                <span
                  className={`font-mono ${
                    compareDecimalStrings(cashBank.absoluteVariance || "0", "0") === 0 ? "text-emerald-600" : "text-rose-600"
                  }`}
                >
                  Rs {formatNprAmount(cashBank.absoluteVariance || "0")}
                </span>
              </div>
              {Number(cashBank.unmappedAccountCount || 0) > 0 && (
                <div className="pt-2 text-amber-700">
                  {cashBank.unmappedAccountCount} Treasury account(s) need a GL mapping.
                  {cashBank.unmappedAccounts?.length > 0 && (
                    <span className="block mt-1">{cashBank.unmappedAccounts.map((account) => account.accountName).join(", ")}</span>
                  )}
                </div>
              )}
            </div>
          </div>

          <Link
            to="/treasury"
            className="w-full text-center py-2 bg-slate-50 hover:bg-slate-100 text-slate-700 text-xs font-semibold rounded-xl border border-slate-200 transition-colors"
          >
            Inspect Liquid Treasury &rarr;
          </Link>
        </div>
      </div>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">AR / AP Accounting Document Integrity</h2>
            <p className="mt-1 text-xs text-slate-500">
              Checks document balance arithmetic, allocation totals, reversal links, and allocation journal references. This is not a full GL-control or source-event reconciliation.
            </p>
          </div>
          <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${
            accountingDocumentIntegrity.documentIntegrityStatus === "CONSISTENT"
              ? "bg-emerald-100 text-emerald-800"
              : "bg-amber-100 text-amber-800"
          }`}>
            {Number(accountingDocumentIntegrity.documentCount || 0) === 0
              ? "NO DOCUMENTS"
              : accountingDocumentIntegrity.documentIntegrityStatus === "CONSISTENT"
                ? "INTERNAL CHECKS PASS · PARTIAL COVERAGE"
                : `${Number(accountingDocumentIntegrity.exceptionDocumentCount || 0)} DOCUMENT(S) NEED REVIEW`}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 border-b border-slate-100 px-5 py-3 text-xs sm:grid-cols-4">
          <div><span className="text-slate-500">Documents checked</span><p className="mt-1 font-mono font-semibold">{Number(accountingDocumentIntegrity.documentCount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Documents with exceptions</span><p className="mt-1 font-mono font-semibold">{Number(accountingDocumentIntegrity.exceptionDocumentCount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Allocation entries</span><p className="mt-1 font-mono font-semibold">{Number(accountingDocumentIntegrity.allocationCount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Missing / invalid journal links</span><p className="mt-1 font-mono font-semibold">{Number(accountingDocumentIntegrity.missingJournalCount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">AR net open balance</span><p className="mt-1 font-mono font-semibold">Rs {formatNprAmount(accountingDocumentIntegrity.bySide?.RECEIVABLE?.netOpenBalance || "0")}</p></div>
          <div><span className="text-slate-500">AP net open balance</span><p className="mt-1 font-mono font-semibold">Rs {formatNprAmount(accountingDocumentIntegrity.bySide?.PAYABLE?.netOpenBalance || "0")}</p></div>
        </div>
        <div className="max-h-80 overflow-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Side / source</th>
                <th className="px-5 py-3 text-right font-semibold">Documents</th>
                <th className="px-5 py-3 text-right font-semibold">Open</th>
                <th className="px-5 py-3 text-right font-semibold">Gross open</th>
                <th className="px-5 py-3 text-right font-semibold">Net open</th>
                <th className="px-5 py-3 text-right font-semibold">Exceptions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {accountingDocumentGroups.map((row) => (
                <tr key={`${row.side}:${row.sourceType}`} className="text-slate-700">
                  <td className="px-5 py-3"><span className="font-semibold">{row.side}</span><span className="ml-2 text-slate-500">{row.sourceType}</span></td>
                  <td className="px-5 py-3 text-right font-mono">{Number(row.documentCount || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">{Number(row.openDocumentCount || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {formatNprAmount(row.grossOpenBalance || "0")}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {formatNprAmount(row.netOpenBalance || "0")}</td>
                  <td className="px-5 py-3 text-right font-mono">{Number(row.exceptionDocumentCount || 0).toLocaleString()}</td>
                </tr>
              ))}
              {accountingDocumentGroups.length === 0 && (
                <tr><td colSpan={6} className="px-5 py-8 text-center text-slate-400">No AccountingDocument records found.</td></tr>
              )}
            </tbody>
          </table>
        </div>
        {accountingDocumentExceptions.length > 0 && (
          <div className="border-t border-slate-100">
            <h3 className="px-5 py-3 text-xs font-bold text-amber-900">Exception sample</h3>
            <div className="max-h-64 overflow-auto">
              <table className="min-w-full text-left text-xs">
                <thead className="sticky top-0 bg-amber-50 text-[10px] uppercase tracking-wide text-amber-800">
                  <tr>
                    <th className="px-5 py-2 font-semibold">Document</th>
                    <th className="px-5 py-2 font-semibold">Side / source</th>
                    <th className="px-5 py-2 font-semibold">Issues</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {accountingDocumentExceptions.map((row) => (
                    <tr key={row.documentId} className="text-slate-700">
                      <td className="px-5 py-2 font-mono">{row.documentNumber || row.documentId}</td>
                      <td className="px-5 py-2">{row.side} / {row.sourceType}</td>
                      <td className="px-5 py-2 text-amber-800">{row.issueCodes.join(", ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">NCM Exchange COD Clearing 2186</h2>
            <p className="mt-1 text-xs text-slate-500">{ncmExchangeClearing.coverageNote || "Source-scoped comparison of 2186 clearing lines, exchange COD documents, and delivered exchange requests."}</p>
          </div>
          <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${
            ncmExchangeClearing.isReconciled ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"
          }`}>
            {ncmExchangeClearing.isReconciled ? "SOURCE MATCH" : "NEEDS REVIEW"}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 px-5 py-4 text-xs sm:grid-cols-5">
          <div><span className="text-slate-500">2186 net credit</span><p className="mt-1 font-mono font-semibold">Rs {Number(ncmExchangeClearing.glNetCredit || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Open COD documents</span><p className="mt-1 font-mono font-semibold">Rs {Number(ncmExchangeClearing.openDocumentBalance || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Delivered source COD</span><p className="mt-1 font-mono font-semibold">Rs {Number(ncmExchangeClearing.sourceExpected || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Document variance</span><p className="mt-1 font-mono font-semibold">Rs {Number(ncmExchangeClearing.documentVariance || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Source variance</span><p className="mt-1 font-mono font-semibold">Rs {Number(ncmExchangeClearing.sourceVariance || 0).toLocaleString()}</p></div>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">NCM Operational Exceptions</h2>
            <p className="mt-1 text-xs text-slate-500">Local settlement and provider-status exceptions requiring Admin review.</p>
          </div>
          <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${ncmExceptionRows.length ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800"}`}>
            {ncmOperationalExceptions.count || 0} EXCEPTION(S)
          </span>
        </div>
        <div className="max-h-80 overflow-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr><th className="px-5 py-3">Severity</th><th className="px-5 py-3">Code</th><th className="px-5 py-3">Reference</th><th className="px-5 py-3">Exception</th></tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {ncmExceptionRows.map((exception, index) => (
                <tr key={`${exception.code}-${exception.deliveryOrderId || exception.documentId || index}`}>
                  <td className="px-5 py-3"><span className={`rounded-full px-2 py-1 text-[10px] font-bold ${exception.severity === "HIGH" ? "bg-rose-50 text-rose-700" : "bg-amber-50 text-amber-800"}`}>{exception.severity}</span></td>
                  <td className="px-5 py-3 font-mono">{exception.code}</td>
                  <td className="px-5 py-3 font-mono">{exception.ncmOrderId ? `NCM ${exception.ncmOrderId}` : exception.documentId || exception.deliveryOrderId || "—"}</td>
                  <td className="px-5 py-3 text-slate-700">{exception.message}</td>
                </tr>
              ))}
              {ncmExceptionRows.length === 0 && (
                <tr><td colSpan={4} className="px-5 py-8 text-center text-slate-400">No source-scoped NCM operational exceptions found.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">NCM Carrier Fee Payables</h2>
            <p className="mt-1 text-xs text-slate-500">{ncmCarrierFees.coverageNote || "Carrier-fee accruals compared with payable bills, allocations, and 2180 remittance debits."}</p>
          </div>
          <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${
            Number(ncmCarrierFees.sourceCount || 0) === 0
              ? "bg-slate-100 text-slate-700"
              : ncmCarrierFees.isReconciled
              ? "bg-emerald-100 text-emerald-800"
              : "bg-amber-100 text-amber-800"
          }`}>
            {Number(ncmCarrierFees.sourceCount || 0) === 0
              ? "NO SOURCE ACTIVITY"
              : ncmCarrierFees.isReconciled
              ? "SOURCE MATCH"
              : `${Number(ncmCarrierFees.unmatchedCount || 0)} SOURCE(S) NEED REVIEW`}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 border-b border-slate-100 px-5 py-3 text-xs sm:grid-cols-5">
          <div><span className="text-slate-500">Accrued</span><p className="mt-1 font-mono font-semibold">Rs {Number(ncmCarrierFees.accrualPayable || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Bill original</span><p className="mt-1 font-mono font-semibold">Rs {Number(ncmCarrierFees.documentOriginal || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Allocated</span><p className="mt-1 font-mono font-semibold">Rs {Number(ncmCarrierFees.allocationAmount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">2180 settlement debit</span><p className="mt-1 font-mono font-semibold">Rs {Number(ncmCarrierFees.settlementJournalDebit || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Outstanding</span><p className="mt-1 font-mono font-semibold">Rs {Number(ncmCarrierFees.documentOutstanding || 0).toLocaleString()}</p></div>
        </div>
        <div className="max-h-80 overflow-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Fee batch</th>
                <th className="px-5 py-3 text-right font-semibold">Accrual</th>
                <th className="px-5 py-3 text-right font-semibold">Bill</th>
                <th className="px-5 py-3 text-right font-semibold">Allocated</th>
                <th className="px-5 py-3 text-right font-semibold">2180 debit</th>
                <th className="px-5 py-3 text-right font-semibold">Open</th>
                <th className="px-5 py-3 text-right font-semibold">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {ncmCarrierFeeRows.map((row) => (
                <tr key={row.sourceId} className="text-slate-700">
                  <td className="px-5 py-3 font-mono">{row.sourceId}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.accrualPayable || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentOriginal || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.allocationAmount || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.settlementJournalDebit || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentOutstanding || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right">
                    <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${row.isReconciled ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
                      {row.status}
                    </span>
                  </td>
                </tr>
              ))}
              {ncmCarrierFeeRows.length === 0 && (
                <tr><td colSpan={7} className="px-5 py-8 text-center text-slate-400">No NCM carrier fee accruals, bills, or remittance sources found.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Marketing CPA Payable Reconciliation</h2>
            <p className="mt-1 text-xs text-slate-500">{marketingCpaPayables.coverageNote || "Source-scoped comparison of posted CPA journals and partner payable bills."}</p>
          </div>
          <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${
            Number(marketingCpaPayables.sourceCount || 0) === 0
              ? "bg-slate-100 text-slate-700"
              : marketingCpaPayables.isReconciled
              ? "bg-emerald-100 text-emerald-800"
              : "bg-amber-100 text-amber-800"
          }`}>
            {Number(marketingCpaPayables.sourceCount || 0) === 0
              ? "NO REDEMPTION OR CPA SOURCES"
              : marketingCpaPayables.isReconciled
              ? "SOURCE MATCH"
              : `${Number(marketingCpaPayables.unmatchedCount || 0)} SOURCE(S) NEED REVIEW`}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 border-b border-slate-100 px-5 py-3 text-xs sm:grid-cols-7">
          <div><span className="text-slate-500">Snapshotted CPA</span><p className="mt-1 font-mono font-semibold">Rs {Number(marketingCpaPayables.expectedCpaAmount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Historical rate unknown</span><p className="mt-1 font-mono font-semibold">{Number(marketingCpaPayables.rateSnapshotUnknownCount || 0)}</p></div>
          <div><span className="text-slate-500">6420 expense</span><p className="mt-1 font-mono font-semibold">Rs {Number(marketingCpaPayables.expenseAmount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">2170 payable</span><p className="mt-1 font-mono font-semibold">Rs {Number(marketingCpaPayables.payableAmount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Bill original</span><p className="mt-1 font-mono font-semibold">Rs {Number(marketingCpaPayables.documentOriginal || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Bill allocated</span><p className="mt-1 font-mono font-semibold">Rs {Number(marketingCpaPayables.documentAllocated || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Bill outstanding</span><p className="mt-1 font-mono font-semibold">Rs {Number(marketingCpaPayables.documentOutstanding || 0).toLocaleString()}</p></div>
        </div>
        <div className="max-h-80 overflow-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Redemption source</th>
                <th className="px-5 py-3 font-semibold">Partner</th>
                <th className="px-5 py-3 text-right font-semibold">Expected CPA</th>
                <th className="px-5 py-3 text-right font-semibold">6420 expense</th>
                <th className="px-5 py-3 text-right font-semibold">2170 payable</th>
                <th className="px-5 py-3 text-right font-semibold">Bill</th>
                <th className="px-5 py-3 text-right font-semibold">Allocated</th>
                <th className="px-5 py-3 text-right font-semibold">Outstanding</th>
                <th className="px-5 py-3 text-right font-semibold">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {marketingCpaPayableRows.map((row) => (
                <tr key={row.sourceId} className="text-slate-700">
                  <td className="px-5 py-3 font-mono">{row.sourceId}</td>
                  <td className="px-5 py-3">{row.partnerName || "Partner identity missing"}</td>
                  <td className="px-5 py-3 text-right font-mono">
                    {row.expectedCpaAmount === null
                      ? "Unknown"
                      : row.expectedCpaAmount === 0
                        ? "No CPA"
                        : `Rs ${Number(row.expectedCpaAmount).toLocaleString()}`}
                  </td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.expenseAmount || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.payableAmount || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentOriginal || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentAllocated || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentOutstanding || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right">
                    <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${row.isReconciled ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
                      {row.status}
                    </span>
                  </td>
                </tr>
              ))}
              {marketingCpaPayableRows.length === 0 && (
                <tr><td colSpan={9} className="px-5 py-8 text-center text-slate-400">No partner benefit-redemption events or CPA accounting records found.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="border-b border-slate-100 px-5 py-4">
          <h2 className="text-sm font-bold text-slate-900">Distributor &amp; NCM Party Subledgers</h2>
          <p className="mt-1 text-xs text-slate-500">
            Open source documents compared with their mapped control accounts. Historical/unmatched balances remain flagged for reconciliation.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Party balance</th>
                <th className="px-5 py-3 font-semibold">GL control</th>
                <th className="px-5 py-3 text-right font-semibold">Open documents</th>
                <th className="px-5 py-3 text-right font-semibold">Subledger</th>
                <th className="px-5 py-3 text-right font-semibold">GL</th>
                <th className="px-5 py-3 text-right font-semibold">Variance</th>
                <th className="px-5 py-3 text-right font-semibold">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {partySubledgers.map((row) => (
                <tr key={`${row.side}:${row.sourceType}`} className="text-slate-700">
                  <td className="px-5 py-3 font-medium">{row.label}</td>
                  <td className="px-5 py-3 font-mono">{row.controlAccountCode}</td>
                  <td className="px-5 py-3 text-right">{Number(row.documentCount || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {formatNprAmount(row.subledgerTotal ?? "0")}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {formatNprAmount(row.glControlBalance ?? "0")}</td>
                  <td className={`px-5 py-3 text-right font-mono ${compareDecimalStrings(row.variance ?? "0", "0") === 0 ? "text-emerald-700" : "text-rose-700"}`}>
                    Rs {formatNprAmount(row.variance ?? "0")}
                  </td>
                  <td className="px-5 py-3 text-right">
                    <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${row.isReconciled ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700"}`}>
                      {row.isReconciled
                        ? "RECONCILED"
                        : row.coverageStatus === "ACCOUNT_MISSING"
                          ? "CONTROL MISSING"
                          : row.balanceMatches
                            ? "BALANCE MATCH · SCOPE LIMITED"
                            : "VARIANCE"}
                    </span>
                  </td>
                </tr>
              ))}
              {partySubledgers.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-5 py-8 text-center text-slate-400">Party subledger balances are unavailable.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <ManufacturerPayableReconciliationSection
        title="Manufacturer Accepted Production Bills"
        sourceLabel="Production request"
        reconciliation={manufacturerProduction}
      />

      <ManufacturerPayableReconciliationSection
        title="Manufacturer Local Freight Documents"
        sourceLabel="Shipment source"
        reconciliation={manufacturerLogistics}
      />

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Fixed Asset Register-to-GL Reconciliation</h2>
            <p className="mt-1 text-xs text-slate-500">{fixedAssetReconciliation.coverageNote || "Active fixed-asset register balances compared with mapped GL controls."}</p>
          </div>
          <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${
            Number(fixedAssetReconciliation.activeAssetCount || 0) === 0 && fixedAssetReconciliation.isReconciled
              ? "bg-slate-100 text-slate-700"
              : fixedAssetReconciliation.isReconciled
              ? "bg-emerald-100 text-emerald-800"
              : "bg-amber-100 text-amber-800"
          }`}>
            {Number(fixedAssetReconciliation.activeAssetCount || 0) === 0 && fixedAssetReconciliation.isReconciled
              ? "NO ACTIVE ASSETS"
              : fixedAssetReconciliation.isReconciled
              ? "REGISTER MATCH"
              : `${Number(fixedAssetReconciliation.unmatchedCount || 0)} ISSUE(S) NEED REVIEW`}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 border-b border-slate-100 px-5 py-3 text-xs sm:grid-cols-4">
          <div><span className="text-slate-500">Active assets</span><p className="mt-1 font-mono font-semibold">{Number(fixedAssetReconciliation.activeAssetCount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Gross register cost</span><p className="mt-1 font-mono font-semibold">Rs {Number(fixedAssetReconciliation.grossCost || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Accumulated depreciation</span><p className="mt-1 font-mono font-semibold">Rs {Number(fixedAssetReconciliation.accumulatedDepreciation || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Net book value</span><p className="mt-1 font-mono font-semibold">Rs {Number(fixedAssetReconciliation.netBookValue || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Gross less depreciation vs register</span><p className="mt-1 font-mono font-semibold">Rs {Number(fixedAssetReconciliation.bookValueVariance || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Asset book-value exceptions</span><p className="mt-1 font-mono font-semibold">{Number(fixedAssetReconciliation.assetBookMismatchCount || 0)}</p></div>
          <div><span className="text-slate-500">Tax-register arithmetic exceptions</span><p className="mt-1 font-mono font-semibold">{Number(fixedAssetReconciliation.taxBasisMismatchCount || 0)}</p></div>
          <div><span className="text-slate-500">Inactive assets with book value</span><p className="mt-1 font-mono font-semibold">{Number(fixedAssetReconciliation.inactiveAssetBookValueCount || 0)}</p></div>
          <div><span className="text-slate-500">Unrecognized categories</span><p className="mt-1 font-mono font-semibold">{Number(fixedAssetReconciliation.unsupportedCategoryCount || 0)}</p></div>
        </div>
        <div className="max-h-80 overflow-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Control</th>
                <th className="px-5 py-3 text-right font-semibold">Register balance</th>
                <th className="px-5 py-3 text-right font-semibold">GL balance</th>
                <th className="px-5 py-3 text-right font-semibold">Variance</th>
                <th className="px-5 py-3 text-right font-semibold">Active assets</th>
                <th className="px-5 py-3 text-right font-semibold">Asset exceptions</th>
                <th className="px-5 py-3 text-right font-semibold">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {fixedAssetControlRows.map((row) => (
                <tr key={row.accountCode} className="text-slate-700">
                  <td className="px-5 py-3">
                    <span className="font-mono">{row.accountCode}</span>
                    <span className="ml-2">{row.label}</span>
                    {row.categories?.length > 0 && <span className="mt-1 block text-[10px] text-slate-400">{row.categories.join(", ")}</span>}
                  </td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.registerBalance || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {formatNprAmount(row.glBalance ?? "0")}</td>
                  <td className={`px-5 py-3 text-right font-mono ${Math.abs(Number(row.variance || 0)) <= 0.05 ? "text-emerald-700" : "text-rose-700"}`}>Rs {Number(row.variance || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">{Number(row.assetCount || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">{Number(row.bookMismatchCount || 0) + Number(row.unsupportedCategoryCount || 0)}</td>
                  <td className="px-5 py-3 text-right">
                    <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${row.isReconciled ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
                      {!row.accountExists ? "MISSING GL" : !row.accountMappingMatches ? "CHECK NORMAL BALANCE" : row.status}
                    </span>
                  </td>
                </tr>
              ))}
              {fixedAssetControlRows.length === 0 && (
                <tr><td colSpan={7} className="px-5 py-8 text-center text-slate-400">Fixed-asset reconciliation is unavailable.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Inventory Cost-Layer to GL Reconciliation</h2>
            <p className="mt-1 text-xs text-slate-500">{inventoryValuation.coverageNote || "Current platform-owned quantities are compared with recorded production cost layers and Account 1140."}</p>
          </div>
          <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${
            inventoryValuation.isReconciled ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"
          }`}>
            {!inventoryValuation.accountExists
              ? "1140 MISSING"
              : !inventoryValuation.accountMappingMatches
              ? "CHECK NORMAL BALANCE"
              : inventoryValuation.isReconciled
              ? "SOURCE-SCOPED MATCH"
              : "REVIEW REQUIRED"}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 px-5 py-3 text-xs sm:grid-cols-4">
          <div><span className="text-slate-500">Layer-traced value</span><p className="mt-1 font-mono font-semibold">Rs {Number(inventoryValuation.subledgerTotal || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">1140 GL balance</span><p className="mt-1 font-mono font-semibold">Rs {Number(inventoryValuation.glBalance || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">GL less traced value</span><p className="mt-1 font-mono font-semibold">Rs {Number(inventoryValuation.variance || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Platform on-hand units</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.platformOnHandQuantity || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Quantity mismatches</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.balanceMismatchCount || 0)}</p></div>
          <div><span className="text-slate-500">Invalid balances</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.invalidBalanceCount || 0)}</p></div>
          <div><span className="text-slate-500">Uncosted units</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.uncostedQuantity || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Excess layer units</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.excessLayerQuantity || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Lost-location units</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.lostLocationOnHandQuantity || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Lost-layer residual units</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.lostLocationLayerQuantity || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Sensitive-location units</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.sensitiveLocationQuantity || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Invalid cost layers</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.invalidCostLayerCount || 0)}</p></div>
          <div><span className="text-slate-500">Orphaned layer balances</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.orphanedLayerBalanceCount || 0)}</p></div>
          <div><span className="text-slate-500">Unknown location kinds</span><p className="mt-1 font-mono font-semibold">{Number(inventoryValuation.unknownLocationKindCount || 0)}</p></div>
        </div>
        {inventoryValuation.sensitiveLocations?.length > 0 && (
          <div className="border-t border-slate-100 px-5 py-3 text-xs text-amber-800">
            Finance review by location type: {inventoryValuation.sensitiveLocations.map(({ kind, quantity }) => `${kind}: ${Number(quantity).toLocaleString()} units`).join(" · ")}
          </div>
        )}
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Collaboration Fee Receivables</h2>
            <p className="mt-1 text-xs text-slate-500">{collaborationFeeReceivables.coverageNote || "Invoices, receivable documents, recorded allocations, and linked posted 1130 journals are compared."}</p>
          </div>
          <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${
            Number(collaborationFeeReceivables.sourceCount || 0) === 0
              ? "bg-slate-100 text-slate-700"
              : collaborationFeeReceivables.isReconciled
              ? "bg-emerald-100 text-emerald-800"
              : "bg-amber-100 text-amber-800"
          }`}>
            {Number(collaborationFeeReceivables.sourceCount || 0) === 0
              ? "NO SOURCE ACTIVITY"
              : collaborationFeeReceivables.isReconciled
              ? "SOURCE MATCH"
              : `${Number(collaborationFeeReceivables.unmatchedCount || 0)} SOURCE(S) NEED REVIEW`}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 border-b border-slate-100 px-5 py-3 text-xs sm:grid-cols-4">
          <div><span className="text-slate-500">Invoice total</span><p className="mt-1 font-mono font-semibold">Rs {Number(collaborationFeeReceivables.invoiceTotal || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Document original</span><p className="mt-1 font-mono font-semibold">Rs {Number(collaborationFeeReceivables.documentOriginal || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Document allocated</span><p className="mt-1 font-mono font-semibold">Rs {Number(collaborationFeeReceivables.documentAllocated || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Document outstanding</span><p className="mt-1 font-mono font-semibold">Rs {Number(collaborationFeeReceivables.documentOutstanding || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Journal receivable</span><p className="mt-1 font-mono font-semibold">Rs {Number(collaborationFeeReceivables.journalReceivable || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Allocation records</span><p className="mt-1 font-mono font-semibold">Rs {Number(collaborationFeeReceivables.allocationAmount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Posted receipt allocations</span><p className="mt-1 font-mono font-semibold">Rs {Number(collaborationFeeReceivables.postedReceiptAllocationAmount || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Verified credit offsets</span><p className="mt-1 font-mono font-semibold">Rs {Number(collaborationFeeReceivables.offsetApplicationAmount || 0).toLocaleString()} ({Number(collaborationFeeReceivables.offsetApplicationCount || 0)})</p></div>
          <div><span className="text-slate-500">Offset evidence needing review</span><p className="mt-1 font-mono font-semibold">{Number(collaborationFeeReceivables.offsetApplicationInvalidCount || 0)}</p></div>
          <div><span className="text-slate-500">Linked 1130 journal net</span><p className="mt-1 font-mono font-semibold">Rs {Number(collaborationFeeReceivables.collectionJournalCredit || 0).toLocaleString()}</p></div>
        </div>
        {can("finance:receivable_collect") && (
          <form onSubmit={submitCollaborationFeeCreditApplication} className="space-y-3 border-b border-slate-100 bg-slate-50/70 px-5 py-4">
            <div>
              <h3 className="text-xs font-bold text-slate-800">Apply partner credit to a later invoice</h3>
              <p className="mt-1 text-[11px] text-slate-500">This offsets open documents against the original credit-note journal; it does not post another journal or issue a cash refund.</p>
            </div>
            {creditApplicationError ? (
              <p className="text-xs text-rose-700">Could not load partner credits: {creditApplicationError}</p>
            ) : collaborationFeeCredits.length === 0 ? (
              <p className="text-xs text-slate-500">No verified open partner credits have an eligible later invoice.</p>
            ) : (
              <>
                <div className="grid gap-3 md:grid-cols-2">
                  <label className="text-[11px] font-semibold text-slate-600">
                    Partner credit
                    <select
                      value={creditApplication.creditDocumentId}
                      onChange={(event) => {
                        const nextCredit = collaborationFeeCredits.find(({ id }) => id === event.target.value);
                        const nextInvoice = nextCredit?.invoices?.[0];
                        setCreditApplication((current) => ({
                          ...current,
                          creditDocumentId: nextCredit?.id || "",
                          invoiceDocumentId: nextInvoice?.id || "",
                          amount: nextInvoice
                            ? Math.min(Number(nextCredit.remainingAmount), Number(nextInvoice.remainingAmount)).toFixed(2)
                            : "",
                        }));
                      }}
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                      required
                    >
                      <option value="">Select a credit note</option>
                      {collaborationFeeCredits.map((credit) => (
                        <option key={credit.id} value={credit.id}>
                          {credit.partnerName} · {credit.documentNumber} · {credit.currency} {Number(credit.remainingAmount).toFixed(2)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-[11px] font-semibold text-slate-600">
                    Later open invoice
                    <select
                      value={creditApplication.invoiceDocumentId}
                      onChange={(event) => {
                        const nextInvoice = selectedCredit?.invoices?.find(({ id }) => id === event.target.value);
                        setCreditApplication((current) => ({
                          ...current,
                          invoiceDocumentId: nextInvoice?.id || "",
                          amount: nextInvoice && selectedCredit
                            ? Math.min(Number(selectedCredit.remainingAmount), Number(nextInvoice.remainingAmount)).toFixed(2)
                            : "",
                        }));
                      }}
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                      required
                      disabled={!selectedCredit}
                    >
                      <option value="">Select an invoice</option>
                      {(selectedCredit?.invoices || []).map((invoice) => (
                        <option key={invoice.id} value={invoice.id}>
                          {invoice.documentNumber} · {invoice.currency} {Number(invoice.remainingAmount).toFixed(2)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-[11px] font-semibold text-slate-600">
                    Amount
                    <input
                      type="number"
                      min="0.01"
                      max={maxCreditApplication || undefined}
                      step="0.01"
                      value={creditApplication.amount}
                      onChange={(event) => setCreditApplication((current) => ({ ...current, amount: event.target.value }))}
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                      required
                    />
                  </label>
                  <label className="text-[11px] font-semibold text-slate-600">
                    Application notes
                    <input
                      type="text"
                      maxLength={1000}
                      value={creditApplication.notes}
                      onChange={(event) => setCreditApplication((current) => ({ ...current, notes: event.target.value }))}
                      className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                      required
                    />
                  </label>
                </div>
                <button
                  type="submit"
                  disabled={applyingCredit || !selectedInvoice || Number(creditApplication.amount) <= 0 || Number(creditApplication.amount) > maxCreditApplication}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-bold text-white disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {applyingCredit ? "Applying..." : "Apply credit"}
                </button>
              </>
            )}
          </form>
        )}
        <div className="max-h-80 overflow-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Invoice</th>
                <th className="px-5 py-3 font-semibold">Status</th>
                <th className="px-5 py-3 text-right font-semibold">Invoice total</th>
                <th className="px-5 py-3 text-right font-semibold">Document original</th>
                <th className="px-5 py-3 text-right font-semibold">Journal debit</th>
                <th className="px-5 py-3 text-right font-semibold">Document allocated</th>
                <th className="px-5 py-3 text-right font-semibold">Allocation records</th>
                <th className="px-5 py-3 text-right font-semibold">Credit offsets</th>
                <th className="px-5 py-3 text-right font-semibold">Posted receipt allocations</th>
                <th className="px-5 py-3 text-right font-semibold">Outstanding</th>
                <th className="px-5 py-3 text-right font-semibold">Doc variance</th>
                <th className="px-5 py-3 text-right font-semibold">Journal variance</th>
                <th className="px-5 py-3 text-right font-semibold">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {collaborationFeeReceivableRows.map((row) => (
                <tr key={row.sourceId} className="text-slate-700">
                  <td className="px-5 py-3 font-mono">{row.invoiceNumber || row.sourceId}</td>
                  <td className="px-5 py-3">{row.invoiceStatus || "Missing"}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.invoiceTotal || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentOriginal || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.journalReceivable || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentAllocated || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.allocationAmount || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.offsetAllocationAmount || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.postedReceiptAllocationAmount || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentOutstanding || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.invoiceToDocumentVariance || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.documentToJournalVariance || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right">
                    <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${row.isReconciled ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
                      {row.status}
                    </span>
                  </td>
                </tr>
              ))}
              {collaborationFeeReceivableRows.length === 0 && (
                <tr><td colSpan={13} className="px-5 py-8 text-center text-slate-400">No collaboration fee invoices found.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Platform-Funded Customer Return &amp; Exchange Refund Payables</h2>
            <p className="mt-1 text-xs text-slate-500">{customerRefundPayables.coverageNote || "Current platform-funded refund AP originals compared with source-linked 2110 journal credits."}</p>
          </div>
          <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${
            Number(customerRefundPayables.sourceCount || 0) === 0
              ? "bg-slate-100 text-slate-700"
              : customerRefundPayables.isReconciled
              ? "bg-emerald-100 text-emerald-800"
              : "bg-amber-100 text-amber-800"
          }`}>
            {Number(customerRefundPayables.sourceCount || 0) === 0
              ? "NO SOURCE ACTIVITY"
              : customerRefundPayables.isReconciled
              ? "SOURCE MATCH"
              : `${Number(customerRefundPayables.unmatchedCount || 0)} SOURCE(S) NEED REVIEW`}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 border-b border-slate-100 px-5 py-3 text-xs sm:grid-cols-4">
          <div><span className="text-slate-500">Journal payable</span><p className="mt-1 font-mono font-semibold">Rs {Number(customerRefundPayables.journalPayable || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">AP original</span><p className="mt-1 font-mono font-semibold">Rs {Number(customerRefundPayables.payableOriginal || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">AP outstanding</span><p className="mt-1 font-mono font-semibold">Rs {Number(customerRefundPayables.payableOutstanding || 0).toLocaleString()}</p></div>
          <div><span className="text-slate-500">Variance</span><p className="mt-1 font-mono font-semibold">Rs {Number(customerRefundPayables.variance || 0).toLocaleString()}</p></div>
        </div>
        <div className="max-h-80 overflow-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Refund source</th>
                <th className="px-5 py-3 font-semibold">Reference</th>
                <th className="px-5 py-3 text-right font-semibold">Journal</th>
                <th className="px-5 py-3 text-right font-semibold">AP original</th>
                <th className="px-5 py-3 text-right font-semibold">Outstanding</th>
                <th className="px-5 py-3 text-right font-semibold">Paid</th>
                <th className="px-5 py-3 text-right font-semibold">Status</th>
                <th className="px-5 py-3 text-right font-semibold">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {customerRefundPayableRows.map((row) => (
                <tr key={`${row.referenceType}:${row.sourceId}`} className="text-slate-700">
                  <td className="px-5 py-3 font-medium">{row.label}</td>
                  <td className="px-5 py-3 font-mono">{row.sourceId}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.journalPayable || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.payableOriginal || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.payableOutstanding || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.payablePaid || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right">
                    <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${row.isReconciled ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
                      {row.status}
                    </span>
                  </td>
                  <td className="px-5 py-3 text-right">
                    {can("accounting:journal_create") &&
                    row.referenceType === "CUSTOMER_REFUND" &&
                    Number(row.payablePaid || 0) > 0 &&
                    Number(row.journalPayable || 0) === 0 ? (
                      <button
                        type="button"
                        onClick={() => backfillCustomerReturnJournal(row)}
                        disabled={Boolean(backfillingCustomerReturnId)}
                        className="rounded-lg bg-amber-100 px-3 py-1.5 font-semibold text-amber-900 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {backfillingCustomerReturnId === row.sourceId ? "Posting..." : "Backfill journal"}
                      </button>
                    ) : (
                      <span className="text-slate-400">-</span>
                    )}
                  </td>
                </tr>
              ))}
              {customerRefundPayableRows.length === 0 && (
                <tr><td colSpan={8} className="px-5 py-8 text-center text-slate-400">No platform-funded customer return or exchange downgrade refund AP sources found.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Balance-Sheet Control Coverage</h2>
            <p className="mt-1 text-xs text-slate-500">
              Explicit coverage and known gaps for configured balance-sheet controls. A matching GL balance alone does not mean its operational source is reconciled.
            </p>
          </div>
          <span className="w-fit rounded-full bg-amber-100 px-2.5 py-1 text-[10px] font-bold text-amber-800">
            {Number(controlCoverage.unreconciledCount || 0)} / {Number(controlCoverage.controlAccountCount || 0)} NOT COMPLETE
          </span>
        </div>
        <div className="max-h-96 overflow-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Control</th>
                <th className="px-5 py-3 font-semibold">Source scope</th>
                <th className="px-5 py-3 text-right font-semibold">GL balance</th>
                <th className="px-5 py-3 font-semibold">Status and gap</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {controlCoverageRows.map((row) => (
                <tr key={row.accountCode} className="align-top text-slate-700">
                  <td className="px-5 py-3 font-medium">{row.accountCode} · {row.label}</td>
                  <td className="px-5 py-3">{row.source}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.glBalance || 0).toLocaleString()}</td>
                  <td className="px-5 py-3">
                    <span className="rounded-full bg-amber-50 px-2 py-1 text-[10px] font-bold text-amber-800">
                      {row.status.replace(/_/g, " ")}
                    </span>
                    <p className="mt-1 text-slate-500">{row.gap}</p>
                  </td>
                </tr>
              ))}
              {controlCoverageRows.length === 0 && (
                <tr><td colSpan={4} className="px-5 py-8 text-center text-slate-400">Control-account coverage is unavailable.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-xs">
        <div className="flex flex-col gap-2 border-b border-slate-100 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Journal-Derived GL Balance Check</h2>
            <p className="mt-1 text-xs text-slate-500">{generalLedgerBalances.coverageNote || "Stored GL balances compared with posted journal lines."}</p>
          </div>
          <span className={`w-fit rounded-full px-2.5 py-1 text-[10px] font-bold ${
            generalLedgerBalances.isReconciled ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"
          }`}>
            {generalLedgerBalances.isReconciled ? "ALL MATCH" : `${Number(generalLedgerBalances.unresolvedCount || 0)} ACCOUNT(S) NEED REVIEW`}
          </span>
        </div>
        <div className="max-h-96 overflow-auto">
          <table className="min-w-full text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-5 py-3 font-semibold">Account</th>
                <th className="px-5 py-3 text-right font-semibold">Stored GL balance</th>
                <th className="px-5 py-3 text-right font-semibold">Journal-derived</th>
                <th className="px-5 py-3 text-right font-semibold">Variance</th>
                <th className="px-5 py-3 text-right font-semibold">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {generalLedgerAccountRows.map((row) => (
                <tr key={row.accountId} className="text-slate-700">
                  <td className="px-5 py-3 font-medium">{row.accountCode || "—"} · {row.accountName || "Unnamed account"}</td>
                  <td className="px-5 py-3 text-right font-mono">Rs {Number(row.storedBalance || 0).toLocaleString()}</td>
                  <td className="px-5 py-3 text-right font-mono">
                    {row.journalDerivedBalance === null ? "Unknown" : `Rs ${Number(row.journalDerivedBalance).toLocaleString()}`}
                  </td>
                  <td className={`px-5 py-3 text-right font-mono ${row.isReconciled ? "text-emerald-700" : "text-rose-700"}`}>
                    {row.variance === null ? "Unknown" : `Rs ${Number(row.variance).toLocaleString()}`}
                  </td>
                  <td className="px-5 py-3 text-right">
                    <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${row.isReconciled ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`}>
                      {row.isReconciled ? "MATCH" : "REVIEW"}
                    </span>
                  </td>
                </tr>
              ))}
              {generalLedgerAccountRows.length === 0 && (
                <tr><td colSpan={5} className="px-5 py-8 text-center text-slate-400">Journal-derived GL balances are unavailable.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* DOUBLE ENTRY FINANCIAL INVARIANTS STATUS */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        {/* Trial Balance Invariant */}
        <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-xs">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Trial Balance Debit = Credit Invariant</h3>
              <p className="text-[11px] text-slate-400">Verifies mathematical equality of all double-entry ledger lines</p>
            </div>
            <span
              className={`px-2.5 py-1 rounded-full text-xs font-bold ${
                isTbBalanced ? "bg-emerald-100 text-emerald-800" : "bg-rose-100 text-rose-800"
              }`}
            >
              {isTbBalanced ? "Invariant Passed" : "Invariant Violated"}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3 mt-4 text-xs">
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-100">
              <span className="text-[10px] uppercase font-bold text-slate-400">Total Debit Balance</span>
              <p className="font-mono font-bold text-slate-900 text-sm mt-0.5">
                Rs {formatNprAmount(trialBalanceData?.totals?.totalClosingDebit ?? "0")}
              </p>
            </div>
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-100">
              <span className="text-[10px] uppercase font-bold text-slate-400">Total Credit Balance</span>
              <p className="font-mono font-bold text-slate-900 text-sm mt-0.5">
                Rs {Number(trialBalanceData?.totals?.totalClosingCredit || 0).toLocaleString()}
              </p>
            </div>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 flex justify-end">
            <Link to="/trial-balance" className="text-xs font-semibold text-slate-900 hover:underline">
              Open Full Trial Balance &rarr;
            </Link>
          </div>
        </div>

        {/* Balance Sheet Invariant */}
        <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-xs">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Balance Sheet Equation Invariant</h3>
              <p className="text-[11px] text-slate-400">Assets = Liabilities + Owner Equity</p>
            </div>
            <span
              className={`px-2.5 py-1 rounded-full text-xs font-bold ${
                isBsBalanced ? "bg-emerald-100 text-emerald-800" : "bg-rose-100 text-rose-800"
              }`}
            >
              {isBsBalanced ? "Equation Balanced" : "Out of Balance"}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3 mt-4 text-xs">
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-100">
              <span className="text-[10px] uppercase font-bold text-slate-400">Total Assets</span>
              <p className="font-mono font-bold text-slate-900 text-sm mt-0.5">
                Rs {formatNprAmount(financialStatements?.balanceSheet?.assets?.totalAssets ?? "0")}
              </p>
            </div>
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-100">
              <span className="text-[10px] uppercase font-bold text-slate-400">Total Liabilities + Equity</span>
              <p className="font-mono font-bold text-slate-900 text-sm mt-0.5">
                Rs {formatNprAmount(financialStatements?.balanceSheet?.totalLiabilitiesAndEquity ?? "0")}
              </p>
            </div>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 flex justify-end">
            <Link to="/statements" className="text-xs font-semibold text-slate-900 hover:underline">
              Open Financial Statements &rarr;
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AccountingHealth;
