import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import {
  Wallet,
  ArrowDownRight,
  ArrowUpRight,
  Percent,
  Receipt,
  FileCheck,
  RotateCw,
} from "lucide-react";
import { backendUrl, useManufacturer, currency } from "../context/ManufacturerContext";
import {
  absoluteDecimalString,
  compareDecimalStrings,
  formatNprAmount,
  subtractDecimalStrings,
} from "../utils/decimalDisplay";

const formatAmount = (value) => formatNprAmount(String(value ?? 0));
const formatPercent = (value) => {
  const [whole, fraction] = String(value ?? 0).split(".");
  return fraction ? `${whole}.${fraction.replace(/0+$/, "")}`.replace(/\.$/, "") : whole;
};

const DistributorFinanceDashboard = () => {
  const { token, manufacturer: distributor } = useManufacturer();
  const [statement, setStatement] = useState(null);
  const [loading, setLoading] = useState(true);
  const [withVat, setWithVat] = useState(true);

  const [requestEvidence, setRequestEvidence] = useState({});
  const [busyRequestId, setBusyRequestId] = useState(null);
  const [codRemittanceForm, setCodRemittanceForm] = useState({
    amount: "",
    transferReference: "",
    evidenceFile: null,
    idempotencyKey: "",
  });
  const [submittingCodRemittance, setSubmittingCodRemittance] = useState(false);
  const codRemittanceEvidenceInput = useRef(null);
  const [remittanceEvidenceUrlById, setRemittanceEvidenceUrlById] = useState({});
  const [loadingRemittanceEvidenceId, setLoadingRemittanceEvidenceId] = useState(null);
  const [cashReconciliation, setCashReconciliation] = useState(null);
  const [cashReconciliationError, setCashReconciliationError] = useState("");
  const [cashHandoverAmounts, setCashHandoverAmounts] = useState({});
  const [cashHandoverNotes, setCashHandoverNotes] = useState({});
  const [verifyingCashHandoverId, setVerifyingCashHandoverId] = useState(null);

  const loadCashReconciliation = useCallback(async () => {
    try {
      const response = await axios.get(`${backendUrl}/api/distributor/finance/cash-reconciliation`, {
        headers: { token },
      });
      setCashReconciliation(response.data);
      setCashReconciliationError("");
    } catch (error) {
      setCashReconciliationError(error.response?.data?.message || "Could not load driver cash handovers.");
    }
  }, [token]);

  const loadStatement = useCallback(async () => {
    setLoading(true);
    try {
      const [statementResponse, remittanceResponse] = await Promise.all([
        axios.get(`${backendUrl}/api/distributor/finance/statement`, {
          headers: { token },
          params: { withVat: withVat ? "true" : "false" },
        }),
        axios.get(`${backendUrl}/api/distributor/finance/remittances`, {
          headers: { token },
          params: { limit: 20 },
        }),
      ]);
      setStatement({
        ...statementResponse.data,
        cashPosition: remittanceResponse.data.position,
        settlementPosition: remittanceResponse.data.settlementPosition,
        codEvidence: remittanceResponse.data.codEvidence,
        remittances: remittanceResponse.data.remittances || [],
        settlementOffsets: remittanceResponse.data.offsets || [],
        balanceSettlements: remittanceResponse.data.settlements || [],
        settlementRequests: remittanceResponse.data.settlementRequests || [],
      });
      await loadCashReconciliation();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not load financial statement.");
    } finally {
      setLoading(false);
    }
  }, [loadCashReconciliation, token, withVat]);

  useEffect(() => {
    loadStatement();
  }, [loadStatement]);

  const summary = statement?.summary || {};
  const vatRateLabel = formatPercent(summary.vatRate ?? 0);
  const transactions = statement?.transactions || [];
  const cashPosition = statement?.cashPosition || {};
  const settlementPosition = statement?.settlementPosition || {};
  const codEvidence = statement?.codEvidence || {};
  const codRemittanceLimit = compareDecimalStrings(
    codEvidence.collectedButUnremitted || "0",
    codEvidence.openCodReceivable || "0",
  ) <= 0
    ? codEvidence.collectedButUnremitted || "0"
    : codEvidence.openCodReceivable || "0";
  const netBalance = subtractDecimalStrings(
    settlementPosition.outstandingReceivable || "0",
    settlementPosition.outstandingPayable || "0",
  );
  const counterSaleNet = subtractDecimalStrings(
    summary.counterSaleEarnings || "0",
    summary.counterSaleReturns || "0",
  );
  const remittances = statement?.remittances || [];
  const cashHandovers = [...(cashReconciliation?.handovers || [])].reverse().slice(0, 30);
  const settlementRequests = statement?.settlementRequests || [];
  const commissionBasisLabel = ["GROSS_PROFIT", "NET_PROFIT"].includes(statement?.rateCard?.commissionBasis)
    ? "gross profit (net product sales less delivered-unit COGS)"
    : "net sales";

  const submitRequestEvidence = async (event, request) => {
    event.preventDefault();
    const form = requestEvidence[request.id] || {};
    if (!form.transferReference?.trim() || !form.evidenceFile) {
      toast.error("Enter the bank transfer reference and attach the transfer evidence.");
      return;
    }
    const formData = new FormData();
    formData.append("transferReference", form.transferReference.trim());
    formData.append("evidence", form.evidenceFile);
    setBusyRequestId(request.id);
    try {
      const response = await axios.post(
        `${backendUrl}/api/distributor/finance/settlement-requests/${request.id}/evidence`,
        formData,
        { headers: { token } }
      );
      toast.success(response.data.message || "Transfer evidence submitted to Admin.");
      setRequestEvidence((current) => ({ ...current, [request.id]: {} }));
      await loadStatement();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not submit transfer evidence.");
    } finally {
      setBusyRequestId(null);
    }
  };

  const submitCodRemittance = async (event) => {
    event.preventDefault();
    const form = codRemittanceForm;
    if (!form.amount || !form.transferReference.trim() || !form.evidenceFile) {
      toast.error("Enter the online COD amount and bank reference, and attach transfer evidence.");
      return;
    }
    const idempotencyKey = form.idempotencyKey || globalThis.crypto?.randomUUID?.();
    if (!idempotencyKey) {
      toast.error("Secure request-key generation is unavailable. Refresh the page and try again.");
      return;
    }
    setCodRemittanceForm((current) => ({ ...current, idempotencyKey }));
    const body = new FormData();
    body.append("amount", form.amount);
    body.append("transferReference", form.transferReference.trim());
    body.append("evidence", form.evidenceFile);
    body.append("idempotencyKey", idempotencyKey);
    setSubmittingCodRemittance(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/distributor/finance/remittances`,
        body,
        { headers: { token } },
      );
      toast.success(response.data.message || "Online COD remittance submitted for Admin verification.");
      setCodRemittanceForm({ amount: "", transferReference: "", evidenceFile: null, idempotencyKey: "" });
      if (codRemittanceEvidenceInput.current) codRemittanceEvidenceInput.current.value = "";
      await loadStatement();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not submit online COD remittance.");
    } finally {
      setSubmittingCodRemittance(false);
    }
  };

  const loadRemittanceEvidence = async (remittanceId) => {
    setLoadingRemittanceEvidenceId(remittanceId);
    try {
      const response = await axios.get(
        `${backendUrl}/api/distributor/finance/remittances/${remittanceId}/evidence`,
        { headers: { token } },
      );
      setRemittanceEvidenceUrlById((current) => ({ ...current, [remittanceId]: response.data.url }));
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not retrieve remittance evidence.");
    } finally {
      setLoadingRemittanceEvidenceId(null);
    }
  };

  const acknowledgePayout = async (request) => {
    setBusyRequestId(request.id);
    try {
      const response = await axios.post(
        `${backendUrl}/api/distributor/finance/settlement-requests/${request.id}/acknowledge`,
        {},
        { headers: { token } }
      );
      toast.success(response.data.message || "Company payout receipt acknowledged.");
      await loadStatement();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not acknowledge payout receipt.");
    } finally {
      setBusyRequestId(null);
    }
  };

  const verifyCashHandover = async (event, handover) => {
    event.preventDefault();
    const confirmedAmount = cashHandoverAmounts[handover.id] ?? String(handover.submittedAmount);
    const reviewNotes = (cashHandoverNotes[handover.id] || "").trim();
    if (confirmedAmount === "") {
      toast.error("Enter the cash amount physically received from the driver.");
      return;
    }
    if (compareDecimalStrings(confirmedAmount, String(handover.submittedAmount)) !== 0 && !reviewNotes) {
      toast.error("Add a note explaining the difference between cash reported and cash received.");
      return;
    }
    setVerifyingCashHandoverId(handover.id);
    try {
      const response = await axios.post(
        `${backendUrl}/api/distributor/finance/cash-handovers/${handover.id}/verify`,
        { confirmedAmount, reviewNotes },
        { headers: { token } },
      );
      toast.success(response.data.message || "Driver cash handover confirmed.");
      await loadStatement();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not confirm driver cash handover.");
    } finally {
      setVerifyingCashHandoverId(null);
    }
  };

  const downloadMonthlyStatement = async () => {
    const now = new Date();
    try {
      const response = await axios.get(`${backendUrl}/api/distributor/intelligence/statement/monthly`, {
        headers: { token },
        params: {
          year: now.getFullYear(),
          month: now.getMonth() + 1,
          format: "csv",
        },
        responseType: "blob",
      });
      const url = window.URL.createObjectURL(response.data);
      const link = document.createElement("a");
      link.href = url;
      link.download = `distributor-statement-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not download monthly statement.");
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & VAT Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-[#dedbd3] pb-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#171717]">Distributor Financial Dashboard</h1>
          <p className="text-xs text-[#575757] mt-1">
            Admin-set service charges, monthly delivery target bonuses, VAT breakdown, and itemized settlement records.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={downloadMonthlyStatement}
            className="rounded-xl border border-[#dedbd3] bg-white px-3 py-2 text-xs font-bold text-[#171717]"
          >
            Download monthly CSV
          </button>
          {/* VAT Toggle Switch */}
          <div className="flex items-center gap-1.5 p-1 bg-[#ffffff] border border-[#dedbd3] rounded-xl text-xs">
            <button
              onClick={() => setWithVat(true)}
              className={`px-3 py-1 font-bold rounded-lg transition-all ${
                withVat ? "bg-[#171717] text-white shadow-xs" : "text-[#575757] hover:text-[#171717]"
              }`}
            >
              With VAT (current rate: {vatRateLabel}%)
            </button>
            <button
              onClick={() => setWithVat(false)}
              className={`px-3 py-1 font-bold rounded-lg transition-all ${
                !withVat ? "bg-[#171717] text-white shadow-xs" : "text-[#575757] hover:text-[#171717]"
              }`}
            >
              Without VAT
            </button>
          </div>

          <button
            onClick={loadStatement}
            className="p-2 text-[#575757] hover:text-[#171717] bg-[#ffffff] border border-[#dedbd3] rounded-xl"
          >
            <RotateCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Financial Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-7 gap-4">
        {/* Net Outstanding Balance */}
        <div className="bg-[#ffffff] border border-[#dedbd3] rounded-2xl p-5 shadow-xs space-y-2">
          <div className="flex items-center justify-between text-[#575757]">
            <span className="text-xs font-bold uppercase tracking-wider">Earnings Owed to You</span>
            <Wallet className="w-4 h-4 text-[#171717]" />
          </div>
          <p className="text-2xl font-bold text-[#171717]">
            {currency}
            {formatAmount(summary.grossOutstandingPayableBalance ?? summary.netPayableBalance)}
          </p>
          <p className="text-[11px] text-[#575757]">
            Gross outstanding after settled payments. Available to request: {currency}
            {formatAmount(summary.availableForSettlementBalance ?? summary.netPayableBalance)}.
            Pending settlements: {currency}{formatAmount(summary.pendingSettlementAmount)}.
            Excludes COD and customer-return balances.
          </p>
        </div>

        <div className="bg-[#ffffff] border border-[#dedbd3] rounded-2xl p-5 shadow-xs space-y-2">
          <div className="flex items-center justify-between text-[#575757]">
            <span className="text-xs font-bold uppercase tracking-wider">Hub counter sales (net)</span>
            <ArrowUpRight className="w-4 h-4 text-indigo-600" />
          </div>
          <p className="text-2xl font-bold text-[#171717]">
            {currency}{formatAmount(counterSaleNet)}
          </p>
          <p className="text-[11px] text-[#575757]">Approved counter-sale compensation less proportional return reversals.</p>
        </div>

        {/* Gross Delivery Earnings */}
        <div className="bg-[#ffffff] border border-[#dedbd3] rounded-2xl p-5 shadow-xs space-y-2">
          <div className="flex items-center justify-between text-[#575757]">
            <span className="text-xs font-bold uppercase tracking-wider">Gross Delivery Earnings</span>
            <ArrowUpRight className="w-4 h-4 text-emerald-600" />
          </div>
          <p className="text-2xl font-bold text-[#171717]">
            {currency}
            {formatAmount(summary.grossDeliveryEarnings)}
          </p>
          <p className="text-[11px] text-[#575757]">
            + {currency}{formatAmount(summary.earnedIncentives)} legacy per-delivery incentives
          </p>
        </div>

        <div className="bg-[#ffffff] border border-[#dedbd3] rounded-2xl p-5 shadow-xs space-y-2">
          <div className="flex items-center justify-between text-[#575757]">
            <span className="text-xs font-bold uppercase tracking-wider">Monthly target bonus</span>
            <ArrowUpRight className="w-4 h-4 text-emerald-600" />
          </div>
          <p className="text-2xl font-bold text-[#171717]">
            {currency}{formatAmount(summary.earnedBonuses)}
          </p>
          <p className="text-[11px] text-[#575757]">Earned only after a complete monthly period meets admin-set delivery tiers.</p>
        </div>

        <div className="bg-[#ffffff] border border-[#dedbd3] rounded-2xl p-5 shadow-xs space-y-2">
          <div className="flex items-center justify-between text-[#575757]">
            <span className="text-xs font-bold uppercase tracking-wider">Delivered product compensation</span>
            <ArrowUpRight className="w-4 h-4 text-cyan-700" />
          </div>
          <p className="text-2xl font-bold text-[#171717]">
            {currency}{formatAmount(summary.stockTransferFeesEarned ?? summary.ncmTransferFeesEarned)}
          </p>
          <p className="text-[11px] text-[#575757]">Per-unit pay includes NCM-delivered products; NCM carrier freight is accounted for separately.</p>
        </div>

        {/* VAT Component */}
        <div className="bg-[#ffffff] border border-[#dedbd3] rounded-2xl p-5 shadow-xs space-y-2">
          <div className="flex items-center justify-between text-[#575757]">
            <span className="text-xs font-bold uppercase tracking-wider">VAT amount</span>
            <Percent className="w-4 h-4 text-[#171717]" />
          </div>
          <p className="text-2xl font-bold text-[#171717]">
            {currency}
            {formatAmount(summary.vatAmount)}
          </p>
          <p className="text-[11px] text-[#575757]">
            Current rate: {vatRateLabel}% · Subtotal: {currency}{formatAmount(summary.subtotalBeforeVat)}
          </p>
        </div>

        {/* Settled / Paid Out */}
        <div className="bg-[#ffffff] border border-[#dedbd3] rounded-2xl p-5 shadow-xs space-y-2">
          <div className="flex items-center justify-between text-[#575757]">
            <span className="text-xs font-bold uppercase tracking-wider">Total Disbursed</span>
            <FileCheck className="w-4 h-4 text-blue-600" />
          </div>
          <p className="text-2xl font-bold text-[#171717]">
            {currency}
            {formatAmount(summary.totalSettledPaid)}
          </p>
          <p className="text-[11px] text-[#575757]">
            Pending in queue: {currency}{formatAmount(summary.pendingSettlementAmount)}
          </p>
        </div>
      </div>

      {statement?.bonusProgram?.currentPeriod && (
        <section className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-emerald-950">Monthly delivery target progress</h2>
              <p className="mt-1 text-xs text-emerald-900">
                {statement.bonusProgram.currentPeriod.period} · {statement.bonusProgram.currentPeriod.eligibleDeliveryCount} completed deliveries · closes {new Date(statement.bonusProgram.currentPeriod.closesAt).toLocaleDateString()}
              </p>
            </div>
            <span className="rounded-full bg-white px-3 py-1 text-[10px] font-bold text-emerald-800">Current month is not yet payable</span>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {statement.bonusProgram.currentPeriod.tiers.map((tier) => (
              <span key={tier.targetCount} className={`rounded-lg border px-3 py-2 text-xs font-semibold ${
                statement.bonusProgram.currentPeriod.eligibleDeliveryCount >= tier.targetCount
                  ? "border-emerald-300 bg-white text-emerald-900"
                  : "border-emerald-100 bg-emerald-100/70 text-emerald-800"
              }`}>
                {tier.targetCount} deliveries · +{currency}{formatAmount(tier.bonusAmount)}
                {statement.bonusProgram.currentPeriod.eligibleDeliveryCount >= tier.targetCount ? " · reached" : ""}
              </span>
            ))}
          </div>
          {statement.bonusProgram.periods.length > 0 && (
            <div className="mt-3 border-t border-emerald-200 pt-3 text-xs text-emerald-950">
              <b>Closed period bonus:</b>{" "}
              {statement.bonusProgram.periods.map((period) => `${period.period}: ${period.eligibleDeliveryCount} deliveries, ${currency}${formatAmount(period.bonusAmount)}${period.accrued ? " (posted)" : " (eligible)"}`).join(" · ")}
            </div>
          )}
        </section>
      )}

      <section className="space-y-4 rounded-2xl border border-[#dedbd3] bg-[#ffffff] p-4 sm:p-5">
        <div>
          <h2 className="text-sm font-bold text-[#171717]">COD evidence reconciliation</h2>
          <p className="mt-1 max-w-4xl text-[11px] leading-5 text-[#575757]">
            Gross COD is the original receivable, while remittance and treasury receipts are separate evidence-backed amounts.
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          {[
            ["Gross COD", codEvidence.grossCod],
            ["Collected COD", codEvidence.collectedCod],
            ["Pending remittance", codEvidence.pendingRemittance],
            ["Verified remittance", codEvidence.verifiedRemittance],
            ["Collected but unremitted", codEvidence.collectedButUnremitted],
          ].map(([label, value]) => (
            <div key={label} className="rounded-xl border border-[#dedbd3] p-3">
              <p className="text-[10px] font-bold uppercase tracking-wide text-[#575757]">{label}</p>
              <p className="mt-1 text-lg font-bold text-[#171717]">{currency}{formatAmount(value)}</p>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-[11px]">
          <span><b>Status:</b> {codEvidence.status || "NO_COD_ACTIVITY"}</span>
          <span><b>Treasury receipt:</b> {currency}{formatAmount(codEvidence.treasuryReceiptRecorded)}</span>
          <span><b>Open COD receivable:</b> {currency}{formatAmount(codEvidence.openCodReceivable)}</span>
          <span><b>Variance:</b> {currency}{formatAmount(codEvidence.variance)}</span>
        </div>
        <div className="rounded-xl border border-[#dedbd3] bg-[#f8f7f4] p-3">
          <h3 className="text-xs font-bold text-[#171717]">Submit online COD remittance</h3>
          <p className="mt-1 text-[10px] leading-5 text-[#575757]">
            Only verified customer collections from online orders are eligible. In-store hub-sale records are excluded. Admin must verify the transfer before it posts to Treasury or clears the COD balance.
            Available to submit: {currency}{formatAmount(codRemittanceLimit)}.
          </p>
          {compareDecimalStrings(codRemittanceLimit, "0") > 0 ? (
            <form onSubmit={submitCodRemittance} className="mt-3 grid gap-2 sm:grid-cols-2">
              <label className="text-[10px] font-semibold text-[#171717]">
                Remittance amount (NPR)
                <input
                  type="number"
                  min="0.01"
                  max={codRemittanceLimit}
                  step="0.01"
                  required
                  value={codRemittanceForm.amount}
                  onChange={(event) => setCodRemittanceForm((current) => ({
                    ...current,
                    amount: event.target.value,
                    idempotencyKey: "",
                  }))}
                  className="mt-1 w-full rounded-lg border border-[#dedbd3] bg-white p-2 text-xs"
                />
              </label>
              <label className="text-[10px] font-semibold text-[#171717]">
                Bank / wallet transfer reference
                <input
                  type="text"
                  maxLength={191}
                  required
                  value={codRemittanceForm.transferReference}
                  onChange={(event) => setCodRemittanceForm((current) => ({
                    ...current,
                    transferReference: event.target.value,
                    idempotencyKey: "",
                  }))}
                  className="mt-1 w-full rounded-lg border border-[#dedbd3] bg-white p-2 text-xs"
                />
              </label>
              <label className="text-[10px] font-semibold text-[#171717] sm:col-span-2">
                Transfer evidence (JPG/PNG, max 8 MB)
                <input
                  ref={codRemittanceEvidenceInput}
                  type="file"
                  accept=".jpg,.jpeg,.jfif,.png,.avif,image/jpeg,image/png,image/avif"
                  required
                  onChange={(event) => setCodRemittanceForm((current) => ({
                    ...current,
                    evidenceFile: event.target.files?.[0] || null,
                    idempotencyKey: "",
                  }))}
                  className="mt-1 w-full rounded-lg border border-[#dedbd3] bg-white p-2 text-xs"
                />
              </label>
              <button
                type="submit"
                disabled={submittingCodRemittance}
                className="justify-self-start rounded-lg bg-[#171717] px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50 sm:col-span-2"
              >
                {submittingCodRemittance ? "Submitting…" : "Submit for Admin verification"}
              </button>
            </form>
          ) : (
            <p className="mt-2 text-[10px] text-slate-600">No verified, unremitted online COD is currently available to submit.</p>
          )}
        </div>
      </section>
      <section className="space-y-4 rounded-2xl border border-amber-200 bg-amber-50 p-4 sm:p-5" aria-label="Driver cash handover reconciliation">
        <div>
          <h2 className="text-sm font-bold text-amber-950">Driver cash handovers</h2>
          <p className="mt-1 max-w-4xl text-[11px] leading-5 text-amber-900">
            Compare driver-reported cash with cash physically received at your distributor location. Confirming a handover verifies custody only; it does not remit COD to the company or settle your company balance.
          </p>
        </div>
        {cashReconciliationError && (
          <p role="alert" className="rounded-lg border border-rose-200 bg-white p-3 text-xs text-rose-800">
            {cashReconciliationError} Do not treat driver cash as distributor-confirmed until this reconciliation is available.
          </p>
        )}
        {cashReconciliation && (
          <>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {[
                ["Driver cash outstanding", cashReconciliation.summary?.driverOutstandingAmount],
                ["Submitted for handover", cashReconciliation.summary?.handedOverAmount],
                ["Distributor confirmed", cashReconciliation.summary?.distributorConfirmedAmount],
                ["Unresolved handover difference", cashReconciliation.summary?.remainingDiscrepancyAmount],
              ].map(([label, amount]) => (
                <div key={label} className="rounded-xl border border-amber-200 bg-white p-3">
                  <p className="text-[10px] font-bold uppercase tracking-wide text-[#575757]">{label}</p>
                  <p className="mt-1 text-base font-black text-[#171717]">{currency}{formatAmount(amount || "0")}</p>
                </div>
              ))}
            </div>
            <div className="space-y-2">
              <h3 className="text-xs font-bold text-amber-950">Recent handovers and confirmations</h3>
              {cashHandovers.length ? cashHandovers.map((handover) => (
                <article key={handover.id} className="space-y-2 rounded-xl border border-amber-200 bg-white p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2 text-xs">
                    <div>
                      <p className="font-bold text-[#171717]">
                        {handover.correctionOfId ? "Handover correction" : "Driver handover"} · {handover.status.replaceAll("_", " ")}
                      </p>
                      <p className="mt-1 text-[10px] text-[#575757]">
                        Driver {handover.driverId} · {new Date(handover.createdAt).toLocaleString()}
                      </p>
                      <p className="mt-1 text-[10px] text-[#575757]">
                        Expected {currency}{formatAmount(handover.expectedAmount)} · Driver reports {currency}{formatAmount(handover.submittedAmount)}
                        {handover.confirmedAmount != null && <> · Distributor confirms {currency}{formatAmount(handover.confirmedAmount)}</>}
                      </p>
                      {handover.evidenceReference && <p className="mt-1 text-[10px] text-[#575757]">Voucher/reference: {handover.evidenceReference}</p>}
                      {handover.reason && <p className="mt-1 text-[10px] text-amber-900">Notes: {handover.reason}</p>}
                    </div>
                    {handover.discrepancyAmount != null && (
                      <span className="rounded-full bg-amber-100 px-2 py-1 text-[10px] font-bold text-amber-900">
                        Difference {currency}{formatAmount(handover.discrepancyAmount)}
                      </span>
                    )}
                  </div>
                  {handover.status === "PENDING_VERIFICATION" && (
                    <form onSubmit={(event) => verifyCashHandover(event, handover)} className="flex flex-wrap items-end gap-2 border-t border-amber-100 pt-2">
                      <label className="min-w-40 flex-1 text-[10px] font-semibold text-[#171717]">
                        Cash physically received (NPR)
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          required
                          value={cashHandoverAmounts[handover.id] ?? String(handover.submittedAmount)}
                          onChange={(event) => setCashHandoverAmounts((current) => ({ ...current, [handover.id]: event.target.value }))}
                          className="mt-1 min-h-9 w-full rounded-lg border border-amber-200 px-2"
                        />
                      </label>
                      <label className="min-w-40 flex-1 text-[10px] font-semibold text-[#171717]">
                        Difference explanation (required if amount differs)
                        <input
                          type="text"
                          maxLength={2000}
                          value={cashHandoverNotes[handover.id] || ""}
                          onChange={(event) => setCashHandoverNotes((current) => ({ ...current, [handover.id]: event.target.value }))}
                          className="mt-1 min-h-9 w-full rounded-lg border border-amber-200 px-2"
                        />
                      </label>
                      <button
                        type="submit"
                        disabled={verifyingCashHandoverId === handover.id}
                        className="min-h-9 rounded-lg bg-amber-900 px-3 text-[10px] font-bold text-white disabled:opacity-50"
                      >
                        {verifyingCashHandoverId === handover.id ? "Recording…" : "Confirm cash received"}
                      </button>
                    </form>
                  )}
                </article>
              )) : (
                <p className="rounded-lg border border-dashed border-amber-300 bg-white p-4 text-center text-[11px] text-[#575757]">
                  No driver cash handovers have been submitted.
                </p>
              )}
            </div>
          </>
        )}
      </section>
      <section className="space-y-4 rounded-2xl border border-[#dedbd3] bg-[#ffffff] p-4 sm:p-5">
        <div>
          <h2 className="text-sm font-bold text-[#171717]">Company balance &amp; settlement</h2>
          <p className="mt-1 max-w-4xl text-[11px] leading-5 text-[#575757]">
            COD and hub-sale receivables, approved earnings, incentives, and refunds are shown as separate gross balances. The net position is the amount due after posted settlements; remittances awaiting Admin review are not treated as paid.
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {[
            ["Company payable to you", settlementPosition.outstandingPayable],
            ["Receivable owed to company", settlementPosition.outstandingReceivable],
            [
              compareDecimalStrings(netBalance, "0") > 0 ? "Net you owe company" : "Net company owes you",
              absoluteDecimalString(netBalance),
            ],
            ["Remittance awaiting Admin review", cashPosition.pendingRemittance],
          ].map(([label, amount]) => (
            <div key={label} className="rounded-xl border border-[#dedbd3] bg-[#f8f7f4] p-3">
              <p className="text-[10px] font-bold uppercase tracking-wide text-[#575757]">{label}</p>
              <p className="mt-1 text-base font-black text-[#171717]">
                {currency}{formatNprAmount(amount || "0")}
              </p>
            </div>
          ))}
        </div>
        {settlementPosition.unifiedSettlementBlocked && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
            <p>
              The net includes {currency}{formatAmount(settlementPosition.excludedLegacyLogisticsPayableTotal)} in older return/exchange logistics payables,
              but Admin must process these through Accounts Payable before posting a unified settlement.
            </p>
            <ul className="mt-2 space-y-1">
              {(settlementPosition.excludedLegacyLogisticsPayables || []).map((payable) => (
                <li key={payable.id}>{payable.title} · {currency}{formatAmount(payable.remainingBalance)}</li>
              ))}
            </ul>
          </div>
        )}
        <p className="text-[10px] text-[#575757]">
          Verified customer refunds are included in company payables. Open service earnings, delivery charges, incentives, bonuses, and refund documents are itemized in the statement.
        </p>
        <div className="grid gap-3 lg:grid-cols-2">
          {[
            ["Open receivable documents", settlementPosition.receivableDocuments],
            ["Open payable documents", settlementPosition.payableDocuments],
          ].map(([label, documents]) => (
            <details key={label} className="rounded-xl border border-[#dedbd3] p-3">
              <summary className="cursor-pointer text-xs font-bold text-[#171717]">{label} ({documents?.length || 0})</summary>
              <div className="mt-2 max-h-56 space-y-2 overflow-auto">
                {(documents || []).map((document) => (
                  <div key={document.id} className="flex justify-between gap-3 border-t border-[#dedbd3] pt-2 text-[10px]">
                    <div>
                      <p className="font-semibold text-[#171717]">{document.documentNumber} · {document.sourceType}</p>
                      <p className="text-[#575757]">{document.sourceId} · {new Date(document.issueDate).toLocaleDateString()}</p>
                    </div>
                    <p className="font-bold text-[#171717]">{currency}{formatAmount(document.remainingAmount)}</p>
                  </div>
                ))}
                {!documents?.length && <p className="pt-2 text-[10px] text-[#575757]">No open documents.</p>}
              </div>
            </details>
          ))}
        </div>
        <div className="space-y-2">
          <h3 className="text-xs font-bold text-[#171717]">Settlement requests from Admin</h3>
          <p className="text-[10px] text-[#575757]">
            Transfer only against an Admin-issued request. For collection requests, submit transfer proof for the requested amount. For payouts, review Admin's proof and acknowledge receipt.
          </p>
          {settlementRequests.length ? settlementRequests.map((request) => (
            <article key={request.id} className="space-y-3 rounded-xl border border-[#dedbd3] bg-white p-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-xs font-bold text-[#171717]">
                    {request.direction === "COMPANY_COLLECTS" ? "Pay company" : "Receive from company"} · {currency}{formatNprAmount(request.requestedAmount ?? "0")}
                  </p>
                  <p className="mt-1 text-[10px] text-[#575757]">
                    {new Date(request.createdAt).toLocaleString()} · {request.status.replaceAll("_", " ")}
                  </p>
                  {request.requestNotes && <p className="mt-1 text-[10px] text-[#575757]">{request.requestNotes}</p>}
                </div>
                {request.status === "REQUESTED" && request.direction === "COMPANY_COLLECTS" && (
                  <span className="rounded-full bg-amber-50 px-2.5 py-1 text-[10px] font-bold text-amber-800">Transfer due</span>
                )}
                {request.status === "EVIDENCE_SUBMITTED" && (
                  <span className="rounded-full bg-sky-50 px-2.5 py-1 text-[10px] font-bold text-sky-800">Awaiting Admin verification</span>
                )}
                {request.status === "REQUESTED" && request.direction === "COMPANY_PAYS" && (
                  <span className="rounded-full bg-violet-50 px-2.5 py-1 text-[10px] font-bold text-violet-800">Awaiting company payout</span>
                )}
                {request.status === "POSTED" && (
                  <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-[10px] font-bold text-emerald-800">Transfer verified and posted</span>
                )}
                {request.status === "ACKNOWLEDGED" && (
                  <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-[10px] font-bold text-emerald-800">Payout receipt acknowledged</span>
                )}
                {request.status === "REJECTED" && (
                  <span className="rounded-full bg-rose-50 px-2.5 py-1 text-[10px] font-bold text-rose-800">Evidence rejected</span>
                )}
              </div>

              {request.status === "REQUESTED" && request.direction === "COMPANY_COLLECTS" && (
                <form onSubmit={(event) => submitRequestEvidence(event, request)} className="grid gap-2 rounded-lg border border-amber-100 bg-amber-50 p-3 sm:grid-cols-2">
                  <label className="text-[10px] font-semibold text-[#171717]">
                    Bank / wallet transfer reference
                    <input
                      value={requestEvidence[request.id]?.transferReference || ""}
                      onChange={(event) => setRequestEvidence((current) => ({
                        ...current,
                        [request.id]: { ...current[request.id], transferReference: event.target.value },
                      }))}
                      maxLength={191}
                      required
                      className="mt-1 w-full rounded-lg border border-[#dedbd3] bg-white p-2 text-xs"
                    />
                  </label>
                  <label className="text-[10px] font-semibold text-[#171717]">
                    Transfer evidence (JPG/PNG, max 8 MB)
                    <input
                      type="file"
                      accept=".jpg,.jpeg,.jfif,.png,.avif,image/jpeg,image/png,image/avif"
                      onChange={(event) => setRequestEvidence((current) => ({
                        ...current,
                        [request.id]: { ...current[request.id], evidenceFile: event.target.files?.[0] || null },
                      }))}
                      required
                      className="mt-1 w-full rounded-lg border border-[#dedbd3] bg-white p-2 text-xs"
                    />
                  </label>
                  <button type="submit" disabled={busyRequestId === request.id} className="justify-self-start rounded-lg bg-[#171717] px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50 sm:col-span-2">
                    {busyRequestId === request.id ? "Submitting evidence…" : "Submit transfer evidence"}
                  </button>
                </form>
              )}

              {request.direction === "COMPANY_COLLECTS" && request.transferReference && (
                <div className="flex flex-wrap justify-between gap-2 border-t border-[#dedbd3] pt-2 text-[10px] text-[#575757]">
                  <span>Transfer reference: {request.transferReference}</span>
                  {request.evidenceUrl && <a href={request.evidenceUrl} target="_blank" rel="noreferrer" className="font-semibold text-blue-700 underline">View submitted evidence</a>}
                </div>
              )}

              {request.status === "PAYMENT_SENT" && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-100 bg-violet-50 p-3">
                  <div className="text-[10px] text-violet-950">
                    <p>Company transfer reference: <b>{request.transferReference || "—"}</b> · {request.financialAccount?.accountName || "Treasury"}</p>
                    {request.evidenceUrl && <a href={request.evidenceUrl} target="_blank" rel="noreferrer" className="mt-1 inline-block font-semibold text-blue-700 underline">View payout evidence</a>}
                  </div>
                  <button
                    type="button"
                    disabled={busyRequestId === request.id}
                    onClick={() => acknowledgePayout(request)}
                    className="rounded-lg bg-violet-800 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50"
                  >
                    {busyRequestId === request.id ? "Acknowledging…" : "Acknowledge receipt"}
                  </button>
                </div>
              )}
              {request.reviewNotes && <p className="text-[10px] text-rose-700">Admin note: {request.reviewNotes}</p>}
            </article>
          )) : <p className="rounded-lg border border-dashed border-[#dedbd3] p-3 text-center text-[11px] text-[#575757]">No open or recent settlement requests.</p>}
        </div>
        <div className="space-y-2">
          <h3 className="text-xs font-bold text-[#171717]">Historical distributor remittance records</h3>
          <div className="divide-y divide-[#dedbd3] rounded-xl border border-[#dedbd3]">
            {remittances.length ? remittances.map((remittance) => (
              <div key={remittance.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
                <div>
                  <p className="font-bold text-[#171717]">{currency}{formatAmount(remittance.amount)} · {remittance.reference || "No reference"}</p>
                  <p className="mt-1 text-[10px] text-[#575757]">
                    {new Date(remittance.receivedAt).toLocaleString()} · {remittance.status} · {remittance.settlementScope === "ONLINE_COD" ? "online COD only" : "all receivables"}
                  </p>
                  {remittance.reviewNotes && <p className="mt-1 text-[10px] text-rose-700">Admin note: {remittance.reviewNotes}</p>}
                </div>
                {remittance.hasEvidence && (
                  <div className="flex flex-wrap items-center gap-2">
                    {remittanceEvidenceUrlById[remittance.id] && (
                      <a href={remittanceEvidenceUrlById[remittance.id]} target="_blank" rel="noreferrer" className="text-[10px] font-semibold text-blue-700 underline">
                        Open evidence
                      </a>
                    )}
                    <button
                      type="button"
                      disabled={loadingRemittanceEvidenceId === remittance.id}
                      onClick={() => loadRemittanceEvidence(remittance.id)}
                      className="text-[10px] font-semibold text-blue-700 underline disabled:opacity-50"
                    >
                      {loadingRemittanceEvidenceId === remittance.id
                        ? "Preparing link…"
                        : remittanceEvidenceUrlById[remittance.id] ? "Refresh secure link" : "Get secure evidence link"}
                    </button>
                    <span className="text-[10px] text-slate-500">Link expires in 5 minutes.</span>
                  </div>
                )}
              </div>
            )) : <p className="p-4 text-center text-[11px] text-[#575757]">No distributor remittances submitted yet.</p>}
          </div>
        </div>
        <div className="space-y-2">
          <h3 className="text-xs font-bold text-[#171717]">Unified settlement history</h3>
          <div className="divide-y divide-[#dedbd3] rounded-xl border border-[#dedbd3]">
            {statement?.balanceSettlements?.length ? statement.balanceSettlements.map((settlement) => (
              <div key={settlement.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
                <div>
                  <p className="font-bold text-[#171717]">{settlement.direction.replaceAll("_", " ")} · {new Date(settlement.postedAt).toLocaleString()}</p>
                  <p className="mt-1 text-[10px] text-[#575757]">Cash {currency}{formatAmount(settlement.cashAmount)} · Offset {currency}{formatAmount(settlement.offsetAmount)} · Ref {settlement.reference || "—"} · Set-off {settlement.setoffAgreementReference || "—"}</p>
                  <p className="mt-1 text-[10px] text-[#575757]">Journal {settlement.journalEntryId || "—"} · {settlement.notes || "No notes"}</p>
                </div>
              </div>
            )) : <p className="p-4 text-center text-[11px] text-[#575757]">No unified settlements are recorded yet.</p>}
          </div>
        </div>
        <div className="space-y-2">
          <h3 className="text-xs font-bold text-[#171717]">Admin-approved offsets</h3>
          <div className="divide-y divide-[#dedbd3] rounded-xl border border-[#dedbd3]">
            {statement?.settlementOffsets?.length ? statement.settlementOffsets.map((offset) => (
              <div key={offset.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
                <div>
                  <p className="font-bold text-[#171717]">Distributor receivable and refund payable offset</p>
                  <p className="mt-1 text-[10px] text-[#575757]">{new Date(offset.approvedAt).toLocaleString()} · Approved by Admin</p>
                  {offset.notes && <p className="mt-1 text-[10px] text-[#575757]">{offset.notes}</p>}
                </div>
                <p className="font-black text-[#171717]">{currency}{formatAmount(offset.amount)}</p>
              </div>
            )) : <p className="p-4 text-center text-[11px] text-[#575757]">No Admin-approved offsets recorded.</p>}
          </div>
        </div>
      </section>

      {/* Active Rate Card Terms */}
      {statement?.rateCard && (
        <div className="p-4 bg-[#ffffff] border border-[#dedbd3] rounded-2xl flex flex-wrap items-center justify-between gap-4 text-xs">
          <div>
            <span className="font-bold text-[#171717]">Active Negotiated Delivery Terms:</span>
            <span className="text-[#575757] ml-2">
              Self/phone delivery fee: <strong className="text-[#171717]">{currency}{formatAmount(statement.rateCard.deliveryCharge)}</strong> •
              Return Fee: <strong className="text-[#171717]">{currency}{formatAmount(statement.rateCard.returnCharge)}</strong> •
              Stock-transfer fee per delivered product unit: <strong className="text-[#171717]">{currency}{formatAmount(statement.rateCard.stockTransferCharge ?? statement.rateCard.ncmTransferCharge)}</strong> •
              Hub counter-sale fee: <strong className="text-[#171717]">{currency}{formatAmount(statement.rateCard.counterSaleCharge)}</strong> •
              Commission: <strong className="text-[#171717]">{formatPercent(statement.rateCard.commissionRate)}% of {commissionBasisLabel}</strong> •
              No per-delivery incentive; monthly bonuses use the completed-delivery target plan shown below.
            </span>
          </div>
          <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
            Approved Rate Card
          </span>
        </div>
      )}

      {/* Itemized Transactions Table */}
      <div className="bg-[#ffffff] border border-[#dedbd3] rounded-2xl shadow-xs overflow-hidden">
        <div className="p-4 border-b border-[#dedbd3] flex items-center justify-between bg-[#f8f7f4]">
          <h2 className="text-xs font-bold uppercase tracking-wider text-[#171717]">Itemized Transaction Ledger</h2>
          <span className="text-[11px] text-[#575757]">{transactions.length} record(s)</span>
        </div>

        {loading ? (
          <div className="p-8 text-center text-xs text-[#575757]">Loading financial records...</div>
        ) : !transactions.length ? (
          <div className="p-8 text-center text-xs text-[#575757]">No transactions recorded yet.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#f8f7f4] border-b border-[#dedbd3] text-[#575757] font-semibold">
                <tr>
                  <th className="p-3">Type</th>
                  <th className="p-3">Date</th>
                  <th className="p-3">Reference &amp; Description</th>
                  <th className="p-3 text-right">Service charge (Rs)</th>
                  <th className="p-3 text-right">Legacy incentive</th>
                  <th className="p-3 text-right">Target bonus</th>
                  <th className="p-3 text-right">Deduction</th>
                  <th className="p-3 text-right">Net Credit (Rs)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#dedbd3]">
                {transactions.map((tx) => (
                  <tr key={tx.id} className="hover:bg-[#f8f7f4]/60">
                    <td className="p-3">
                      <span
                        className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${
                          ["DELIVERY", "COUNTER_SALE"].includes(tx.type)
                            ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                            : ["RETURN", "EXCHANGE", "COUNTER_SALE_REVERSAL"].includes(tx.type)
                            ? "bg-amber-50 text-amber-700 border border-amber-200"
                              : tx.type === "STOCK_TRANSFER"
                                ? "bg-cyan-50 text-cyan-800 border border-cyan-200"
                            : tx.type === "BONUS"
                              ? "bg-purple-50 text-purple-700 border border-purple-200"
                              : "bg-blue-50 text-blue-700 border border-blue-200"
                        }`}
                      >
                        {tx.type === "STOCK_TRANSFER" && tx.fulfillmentChannel === "NCM"
                          ? "NCM PRODUCT FEE"
                          : tx.type === "STOCK_TRANSFER" || tx.type === "NCM_TRANSFER"
                            ? "STOCK TRANSFER"
                            : tx.type}
                      </span>
                    </td>
                    <td className="p-3 text-[#575757]">
                      {tx.date ? new Date(tx.date).toLocaleDateString() : "—"}
                    </td>
                    <td className="p-3">
                      <p className="font-semibold text-[#171717]">{tx.description}</p>
                      <p className="text-[10px] text-[#575757]">Ref: #{tx.referenceId?.slice(0, 10)}</p>
                      {tx.type === "DELIVERY" && <p className="text-[10px] text-[#575757]">1 completed delivery · rate {currency}{formatAmount(tx.grossAmount)} · {tx.isRateSnapshotted ? "rate locked at delivery" : "legacy rate estimate"}</p>}
                      {tx.statementSnapshot?.lineItems?.length > 0 && (
                        <details className="mt-2 text-[10px]">
                          <summary className="cursor-pointer font-semibold text-indigo-700">Settlement breakdown · {tx.statementSnapshot.lineItems.filter((line) => line.type === "DELIVERY").length} deliveries</summary>
                          <div className="mt-2 max-h-56 overflow-auto rounded-lg border border-[#dedbd3]">
                            <table className="w-full text-left">
                              <thead className="sticky top-0 bg-[#f8f7f4]"><tr><th className="p-2">Unit / period</th><th className="p-2 text-right">Delivery / return</th><th className="p-2 text-right">Hub sale</th><th className="p-2 text-right">Stock transfer</th><th className="p-2 text-right">Incentive</th><th className="p-2 text-right">Bonus</th><th className="p-2 text-right">Commission</th><th className="p-2 text-right">Net</th></tr></thead>
                              <tbody>{tx.statementSnapshot.lineItems.map((line, index) => (
                                <tr key={`${line.referenceId}-${index}`} className="border-t border-[#dedbd3]">
                                  <td className="p-2">{line.fulfillmentChannel === "NCM" ? `NCM-delivered stock transfer · ${line.referenceId}` : line.type === "BONUS" ? `${line.referenceId} · ${line.eligibleDeliveryCount} deliveries` : `${line.type} · ${line.referenceId}`}</td>
                                  <td className="p-2 text-right">{formatAmount(line.deliveryCharge || line.returnCharge || line.exchangeCharge)}</td>
                                  <td className="p-2 text-right">{formatAmount(line.counterSaleCharge)}</td>
                                  <td className="p-2 text-right">{formatAmount(line.stockTransferCharge ?? line.ncmTransferCharge)}</td>
                                  <td className="p-2 text-right">{formatAmount(line.incentiveAmount)}</td>
                                  <td className="p-2 text-right">{formatAmount(line.bonusAmount)}</td>
                                  <td className="p-2 text-right">{formatAmount(line.commissionAmount || line.commissionDeduction)}</td>
                                  <td className="p-2 text-right font-semibold">{formatAmount(line.netAmount)}</td>
                                </tr>
                              ))}</tbody>
                            </table>
                          </div>
                        </details>
                      )}
                    </td>
                    <td className="p-3 text-right font-medium text-[#171717]">
                      {["DELIVERY", "RETURN", "EXCHANGE", "NCM_TRANSFER", "STOCK_TRANSFER", "COUNTER_SALE", "COUNTER_SALE_REVERSAL"].includes(tx.type)
                        ? `${compareDecimalStrings(String(tx.grossAmount ?? 0), "0") > 0 ? "+" : ""}${formatAmount(tx.grossAmount)}`
                        : "—"}
                    </td>
                    <td className="p-3 text-right text-emerald-700 font-semibold">
                      {compareDecimalStrings(String(tx.incentiveAmount ?? 0), "0") > 0 ? `+${formatAmount(tx.incentiveAmount)}` : "—"}
                    </td>
                    <td className="p-3 text-right text-purple-700 font-semibold">
                      {compareDecimalStrings(String(tx.bonusAmount ?? 0), "0") > 0 ? `+${formatAmount(tx.bonusAmount)}` : "—"}
                    </td>
                    <td className="p-3 text-right text-rose-600 font-medium">
                      {compareDecimalStrings(String(tx.commissionAmount ?? 0), "0") > 0 ? `+${formatAmount(tx.commissionAmount)}` : "—"}
                    </td>
                    <td className="p-3 text-right font-bold text-[#171717]">
                      {compareDecimalStrings(String(tx.netAmount ?? 0), "0") > 0 ? `+${formatAmount(tx.netAmount)}` : formatAmount(tx.netAmount)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

    </div>
  );
};

export default DistributorFinanceDashboard;
