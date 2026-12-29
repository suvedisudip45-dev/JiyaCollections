/* eslint-disable react/prop-types */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { X } from "lucide-react";
import { backendUrl } from "../App";
import { usePermissions } from "../auth/PermissionsContext";
import {
  addDecimalStrings,
  compareDecimalStrings,
  formatNprAmount,
  subtractDecimalStrings,
} from "../utils/decimalDisplay";

const PAGE_SIZE = 25;
const MAX_SELECTED_SETTLEMENTS = 100;
const BANK_TEXT_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M}\s.'’&()-]*$/u;
const BANK_ACCOUNT_NUMBER_PATTERN = /^\d+$/;
const AMOUNT_PATTERN = /^\d{1,18}(?:\.\d{1,2})?$/;
const money = formatNprAmount;
const absoluteAmount = (value) => String(value ?? "0").replace(/^-/, "");
const kathmanduDateInput = (date) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type) => parts.find((entry) => entry.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
};
const defaultStartDate = () => {
  const today = kathmanduDateInput(new Date());
  const [year, month, day] = today.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day - 6)).toISOString().slice(0, 10);
};
const formatDeliveredAt = (value) => value
  ? new Date(value).toLocaleString("en-NP", { timeZone: "Asia/Kathmandu", dateStyle: "medium", timeStyle: "short" })
  : "—";
const isLogisticsPayable = (row) => ["RETURN_LOGISTICS_PAYABLE", "EXCHANGE_LOGISTICS_PAYABLE"].includes(row.candidateType);

const NcmSettlementBatchManager = ({ token, onClose, onSettled }) => {
  const { can } = usePermissions();
  const canCorrectSettlement = can("finance:payable_settle");
  const [startDate, setStartDate] = useState(defaultStartDate);
  const [endDate, setEndDate] = useState(() => kathmanduDateInput(new Date()));
  const [candidates, setCandidates] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [selectedRows, setSelectedRows] = useState(new Map());
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [action, setAction] = useState("request");
  const [accounts, setAccounts] = useState([]);
  const [batches, setBatches] = useState([]);
  const [financialAccountId, setFinancialAccountId] = useState("");
  const [actualDeposit, setActualDeposit] = useState("");
  const [reference, setReference] = useState("");
  const [evidenceUrl, setEvidenceUrl] = useState("");
  const [uploadingEvidence, setUploadingEvidence] = useState(false);
  const [notes, setNotes] = useState("");
  const [varianceType, setVarianceType] = useState("DISCOUNT_OR_PROMOTION");
  const [varianceReason, setVarianceReason] = useState("");
  const [bankDetails, setBankDetails] = useState({ bankName: "", bankAccountName: "", bankAccountNumber: "" });
  const [resolutionBatchId, setResolutionBatchId] = useState("");
  const [resolutionDraft, setResolutionDraft] = useState(null);
  const [correctionBatchId, setCorrectionBatchId] = useState("");
  const [correctionMode, setCorrectionMode] = useState("RETURNED_FUNDS");
  const [correctionEvidence, setCorrectionEvidence] = useState("");
  const [correctionReason, setCorrectionReason] = useState("");
  const correctionRequest = useRef(null);

  const selected = useMemo(() => [...selectedRows.values()], [selectedRows]);
  const totals = useMemo(() => selected.reduce((sum, row) => ({
    cod: addDecimalStrings(sum.cod, String(row.codAmount ?? "0")),
    fee: addDecimalStrings(sum.fee, String(row.carrierFee ?? "0")),
    net: addDecimalStrings(sum.net, String(row.calculatedNetDeposit ?? "0")),
  }), { cod: "0", fee: "0", net: "0" }), [selected]);
  const variance = actualDeposit === "" || AMOUNT_PATTERN.test(actualDeposit)
    ? subtractDecimalStrings(actualDeposit || "0", totals.net)
    : "0";
  const hasVariance = compareDecimalStrings(variance, "0") !== 0;
  const hasExchangeCod = selected.some((row) => row.candidateType === "EXCHANGE_COD");
  const hasReturnRefundOffset = selected.some((row) => row.candidateType === "NCM_RETURN_REFUND_OFFSET");
  const requestAlreadySent = selected.some((row) => row.candidateType !== "EXCHANGE_COD" && (row.ncmTicketId != null || row.settlementState === "REQUESTED"));
  const bankNameValid = BANK_TEXT_PATTERN.test(bankDetails.bankName.trim()) && bankDetails.bankName.trim().length <= 191;
  const bankAccountNameValid = BANK_TEXT_PATTERN.test(bankDetails.bankAccountName.trim()) && bankDetails.bankAccountName.trim().length <= 191;
  const bankAccountNumberValid = BANK_ACCOUNT_NUMBER_PATTERN.test(bankDetails.bankAccountNumber.trim()) && bankDetails.bankAccountNumber.trim().length <= 64;
  const bankDetailsValid = bankNameValid && bankAccountNameValid && bankAccountNumberValid;

  const loadCandidates = useCallback(async (page = 1, clearSelection = false) => {
    if (!startDate || !endDate) {
      toast.error("Choose both dates for the delivered-order period.");
      return;
    }
    setLoading(true);
    try {
      const response = await axios.get(`${backendUrl}/api/delivery/admin/settlements/candidates`, {
        headers: { token },
        params: { startDate, endDate, page, limit: PAGE_SIZE },
      });
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to load delivered orders.");
      setCandidates(response.data.candidates || []);
      setPagination(response.data.pagination || null);
      if (clearSelection) setSelectedRows(new Map());
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to load delivered orders.");
      setCandidates([]);
      setPagination(null);
    } finally {
      setLoading(false);
    }
  }, [startDate, endDate, token]);

  const loadHistoryAndAccounts = useCallback(async () => {
    const [batchResult, accountResult] = await Promise.allSettled([
      axios.get(`${backendUrl}/api/delivery/admin/settlements/batches`, { headers: { token } }),
      axios.get(`${backendUrl}/api/finance/treasury-accounts`, { headers: { token } }),
    ]);
    if (batchResult.status === "fulfilled" && batchResult.value.data?.success) {
      setBatches(batchResult.value.data.batches || []);
    } else {
      const error = batchResult.status === "rejected" ? batchResult.reason : null;
      toast.error(error?.response?.data?.message || "Unable to load NCM settlement history.");
    }
    if (accountResult.status === "fulfilled" && accountResult.value.data?.success) {
      const available = accountResult.value.data.accounts || [];
      setAccounts(available);
      setFinancialAccountId((current) => current || available[0]?.id || "");
    } else {
      const error = accountResult.status === "rejected" ? accountResult.reason : null;
      toast.error(error?.response?.data?.message || "Unable to load treasury accounts.");
    }
  }, [token]);

  useEffect(() => {
    loadCandidates(1);
    loadHistoryAndAccounts();
  }, [loadCandidates, loadHistoryAndAccounts]);

  useEffect(() => {
    setSelectedRows(new Map());
  }, [startDate, endDate]);

  const toggleRow = (row) => {
    if (row.eligible === false) {
      toast.info("Resolve the delivery reconciliation issue before settling this waybill.");
      return;
    }
    if (row.candidateType === "STOCK_TRANSFER_FREIGHT") {
      toast.info("Stock-transfer freight is reconciled through stock-transfer freight settlement, not customer COD remittance.");
      return;
    }
    if (isLogisticsPayable(row)) {
      toast.info("Return and exchange logistics charges are separate Accounts Payable items, not COD remittance deductions.");
      return;
    }
    if (selectedRows.has(row.id)) {
      const next = new Map(selectedRows);
      next.delete(row.id);
      setSelectedRows(next);
      return;
    }
    if (selectedRows.size >= MAX_SELECTED_SETTLEMENTS) {
      toast.info(`Select no more than ${MAX_SELECTED_SETTLEMENTS} waybills per batch.`);
      return;
    }
    setSelectedRows(new Map([...selectedRows, [row.id, row]]));
  };

  const submitRequest = async () => {
    if (!selected.length) return toast.error("Select at least one NCM waybill.");
    if (hasReturnRefundOffset) return toast.error("NCM return refund credits can only be applied when recording an actual COD remittance.");
    if (hasExchangeCod) return toast.error("NCM exchange COD is reconciled against the confirmed bank remittance, not a standard transfer request.");
    if (requestAlreadySent) return toast.error("Some selected orders already have an NCM settlement ticket.");
    if (!bankNameValid) return toast.error("Enter a bank name using text only.");
    if (!bankAccountNameValid) return toast.error("Enter an account holder name using text only.");
    if (!bankAccountNumberValid) return toast.error("Enter a bank account number using digits only.");
    setSubmitting(true);
    try {
      const response = await axios.post(`${backendUrl}/api/delivery/admin/settlements/request`, {
        ...bankDetails,
        settlementIds: selected.map((row) => row.id),
        startDate,
        endDate,
      }, { headers: { token } });
      if (!response.data?.success) throw new Error(response.data?.message || "NCM settlement request failed.");
      toast.success(`NCM settlement request ${response.data.ticketId ? `#${response.data.ticketId} ` : ""}submitted for ${response.data.selectedCount} deliveries.`);
      setSelectedRows(new Map());
      await Promise.all([loadCandidates(pagination?.page || 1), loadHistoryAndAccounts()]);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "NCM settlement request failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const submitConfirmation = async () => {
    if (!selected.length) return toast.error("Select at least one NCM waybill.");
    if (!financialAccountId) return toast.error("Select the treasury account that received the NCM transfer.");
    if (!AMOUNT_PATTERN.test(actualDeposit)) return toast.error("Enter the actual NCM deposit to the nearest paisa.");
    if (!reference.trim()) return toast.error("Enter the bank reference for the NCM remittance.");
    if (!evidenceUrl) return toast.error("Upload bank evidence for the NCM remittance.");
    if (!notes.trim()) return toast.error("Explain why this NCM remittance should be recorded.");
    if (hasVariance && !varianceReason.trim()) return toast.error("Explain the difference between the calculated and actual NCM deposit.");
    const ticketIds = [...new Set(selected.map((row) => row.ncmTicketId).filter((id) => id != null))];
    setSubmitting(true);
    try {
      const response = await axios.post(`${backendUrl}/api/delivery/admin/settlements/confirm`, {
        settlementIds: selected.map((row) => row.id),
        financialAccountId,
        actualNetDeposit: actualDeposit,
        reference,
        evidenceUrl,
        notes,
        varianceType: hasVariance ? varianceType : null,
        varianceReason: hasVariance ? varianceReason.trim() : null,
        startDate,
        endDate,
        ncmTicketId: ticketIds.length === 1 ? ticketIds[0] : null,
        idempotencyKey: window.crypto.randomUUID(),
      }, { headers: { token } });
      if (!response.data?.success) throw new Error(response.data?.message || "NCM settlement confirmation failed.");
      toast.info(response.data.message || "NCM remittance submitted for independent Admin approval.");
      setSelectedRows(new Map());
      setActualDeposit("");
      setReference("");
      setEvidenceUrl("");
      setNotes("");
      setVarianceReason("");
      await Promise.all([loadCandidates(pagination?.page || 1), loadHistoryAndAccounts()]);
      onSettled?.();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "NCM settlement confirmation failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const uploadEvidence = async (event) => {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    const formData = new FormData();
    formData.append("evidence", file);
    setUploadingEvidence(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/delivery/admin/settlements/evidence`,
        formData,
        { headers: { token, "Content-Type": "multipart/form-data" } },
      );
      if (!response.data?.success || !response.data.evidenceUrl) {
        throw new Error(response.data?.message || "Unable to upload bank evidence.");
      }
      setEvidenceUrl(response.data.evidenceUrl);
      toast.success("NCM bank evidence uploaded.");
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to upload bank evidence.");
    } finally {
      setUploadingEvidence(false);
      event.currentTarget.value = "";
    }
  };

  const openResolution = (batch) => {
    const remaining = String(batch.remainingVarianceAmount ?? absoluteAmount(batch.varianceAmount));
    const action = compareDecimalStrings(batch.varianceAmount, "0") < 0
      ? batch.varianceType === "PENALTY_OR_FINE" ? "WRITE_OFF_SHORTFALL" : "COLLECT_SHORTFALL"
      : "APPLY_OVERPAYMENT";
    setResolutionBatchId(batch.id);
    setResolutionDraft({
      action,
      amount: remaining,
      reference: "",
      notes: "",
      idempotencyKey: globalThis.crypto?.randomUUID?.() || `ncm-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    });
  };

  const submitVarianceResolution = async (batch) => {
    if (!resolutionDraft) return;
    if (!AMOUNT_PATTERN.test(resolutionDraft.amount) || compareDecimalStrings(resolutionDraft.amount, "0") <= 0) {
      return toast.error("Enter a positive resolution amount with up to two decimal places.");
    }
    if (!resolutionDraft.reference.trim() || !resolutionDraft.notes.trim()) {
      return toast.error("Add a supporting reference and explain the resolution.");
    }
    if (["COLLECT_SHORTFALL", "REFUND_OVERPAYMENT"].includes(resolutionDraft.action) && !financialAccountId) {
      return toast.error("Select the treasury account used for the NCM payment.");
    }
    setSubmitting(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/delivery/admin/settlements/batches/${batch.id}/resolve`,
        {
          ...resolutionDraft,
          financialAccountId: ["COLLECT_SHORTFALL", "REFUND_OVERPAYMENT"].includes(resolutionDraft.action)
            ? financialAccountId
            : null,
        },
        { headers: { token } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "NCM variance resolution failed.");
      toast.info(response.data.message || "NCM variance resolution submitted for independent Admin approval.");
      setResolutionBatchId("");
      setResolutionDraft(null);
      await loadHistoryAndAccounts();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "NCM variance resolution failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const submitBatchCorrection = async (batch) => {
    if (!correctionMode || !correctionEvidence.trim() || !correctionReason.trim()) {
      return toast.error("Choose a correction type and provide evidence and a reason.");
    }
    setSubmitting(true);
    try {
      const requestPayload = {
        type: "NCM_COD",
        recordId: batch.id,
        cashTransactionId: batch.cashTransactionId,
        correctionMode,
        evidenceReference: correctionEvidence.trim(),
        revertReason: correctionReason.trim(),
      };
      const signature = JSON.stringify(requestPayload);
      if (correctionRequest.current?.signature !== signature) {
        correctionRequest.current = { signature, key: crypto.randomUUID() };
      }
      const response = await axios.post(`${backendUrl}/api/finance/revert-settlement`, {
        ...requestPayload,
        idempotencyKey: correctionRequest.current.key,
      }, { headers: { token } });
      if (!response.data?.success) throw new Error(response.data?.message || "NCM batch correction failed.");
      toast.info(response.data.message || "NCM settlement correction submitted for approval.");
      setCorrectionBatchId("");
      setCorrectionEvidence("");
      setCorrectionReason("");
      await Promise.all([loadCandidates(pagination?.page || 1), loadHistoryAndAccounts()]);
      onSettled?.();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "NCM batch correction failed.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/50 p-3 sm:p-6" role="dialog" aria-modal="true" aria-labelledby="ncm-settlement-title">
      <div className="flex max-h-[94vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl">
        <header className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 id="ncm-settlement-title" className="text-lg font-semibold text-slate-900">Bulk NCM COD settlement</h2>
            <p className="mt-1 text-sm text-slate-500">A delivered waybill marks its COD as received by NCM. Select eligible waybills included in the same bank remittance; recording company cash still requires the actual bank receipt and evidence.</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-md p-1 text-slate-500 hover:bg-slate-100" aria-label="Close"><X className="h-5 w-5" /></button>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <div className="flex flex-wrap items-end gap-3 rounded-lg bg-slate-50 p-3">
            <label className="text-xs font-semibold text-slate-600">Delivered from<input type="date" value={startDate} onChange={(event) => setStartDate(event.target.value)} className="mt-1 block rounded-md border border-slate-300 bg-white px-2 py-2 text-sm" /></label>
            <label className="text-xs font-semibold text-slate-600">Through<input type="date" value={endDate} onChange={(event) => setEndDate(event.target.value)} className="mt-1 block rounded-md border border-slate-300 bg-white px-2 py-2 text-sm" /></label>
            <button type="button" onClick={() => loadCandidates(1, true)} disabled={loading || !startDate || !endDate} className="rounded-md bg-slate-800 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{loading ? "Loading…" : "Load deliveries"}</button>
            <div className="ml-auto text-sm text-slate-600">Selected settlement items <strong>{selected.length}</strong> / {MAX_SELECTED_SETTLEMENTS} · Expected net <strong>NPR {money(totals.net)}</strong></div>
          </div>

          <div className="overflow-x-auto rounded-lg border border-slate-200">
            <table className="min-w-[1050px] w-full text-left text-sm">
              <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-3 py-3">Select</th>
                  <th className="px-3 py-3">Delivered</th>
                  <th className="px-3 py-3">Order / request / NCM IDs</th>
                  <th className="px-3 py-3 text-right">COD</th>
                  <th className="px-3 py-3 text-right">Carrier fee</th>
                  <th className="px-3 py-3 text-right">Calculated net</th>
                  <th className="px-3 py-3">Local settlement state</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading && <tr><td colSpan="7" className="px-3 py-8 text-center text-slate-500">Loading eligible NCM deliveries…</td></tr>}
                {!loading && candidates.length === 0 && <tr><td colSpan="7" className="px-3 py-8 text-center text-slate-500">No unsettled NCM COD orders, exchange COD, confirmed return refunds, or open delivered return/exchange logistics payables are available.</td></tr>}
                {!loading && candidates.map((row) => (
                  <tr key={row.id} className={selectedRows.has(row.id) ? "bg-indigo-50/60" : ""}>
                    <td className="px-3 py-3"><input type="checkbox" checked={selectedRows.has(row.id)} disabled={row.candidateType === "STOCK_TRANSFER_FREIGHT" || isLogisticsPayable(row) || row.eligible === false} onChange={() => toggleRow(row)} aria-label={`Select settlement item for order ${row.orderId}`} /></td>
                    <td className="whitespace-nowrap px-3 py-3 text-xs">{formatDeliveredAt(row.deliveredAt)}</td>
                    <td className="px-3 py-3 font-mono text-xs">
                      <span>Order #{row.orderId}</span>
                      {row.candidateType === "NCM_RETURN_REFUND_OFFSET" && (
                        <>
                          <span className="ml-1 rounded bg-amber-100 px-1 py-0.5 font-sans text-[10px] text-amber-800">Return refund offset</span>
                          <span className="mt-1 block text-slate-500">Return request #{row.returnRequestId} · NCM pickup waybill #{row.ncmOrderId}</span>
                          <span className="block text-slate-500">NCM-paid refund credit available: NPR {money(row.returnRefundOffset)}</span>
                        </>
                      )}
                      {row.candidateType === "EXCHANGE_COD" && (
                        <>
                          <span className="ml-1 rounded bg-indigo-100 px-1 py-0.5 font-sans text-[10px] text-indigo-800">Exchange COD</span>
                          <span className="mt-1 block text-slate-500">Exchange request #{row.exchangeRequestId}</span>
                          <span className="block text-slate-500">Return NCM #{row.returnNcmOrderId || "—"} · Replacement NCM #{row.replacementNcmOrderId || "—"}</span>
                          <span className="block text-slate-500">Price difference NPR {money(row.priceDifference)} · Exchange charge NPR {money(row.exchangeCharge)}</span>
                        </>
                      )}
                      {row.candidateType === "RETURN_LOGISTICS_PAYABLE" && (
                        <>
                          <span className="ml-1 rounded bg-amber-100 px-1 py-0.5 font-sans text-[10px] text-amber-800">Return logistics payable</span>
                          <span className="mt-1 block text-slate-500">Return request #{row.returnRequestId} · NCM waybill #{row.ncmOrderId || "—"}</span>
                          <span className="block text-slate-500">NCM-reported charge NPR {money(row.logisticsCharge)} · Outstanding NPR {money(row.carrierFee)}</span>
                        </>
                      )}
                      {row.candidateType === "EXCHANGE_LOGISTICS_PAYABLE" && (
                        <>
                          <span className="ml-1 rounded bg-amber-100 px-1 py-0.5 font-sans text-[10px] text-amber-800">Exchange logistics payable</span>
                          <span className="mt-1 block text-slate-500">Exchange request #{row.exchangeRequestId}</span>
                          <span className="block text-slate-500">Return NCM #{row.returnNcmOrderId || "—"} · Replacement NCM #{row.replacementNcmOrderId || "—"}</span>
                          <span className="block text-slate-500">NCM-reported charge NPR {money(row.logisticsCharge)} · Outstanding NPR {money(row.carrierFee)}</span>
                        </>
                      )}
                      {row.candidateType === "DELIVERY_COD" && (
                        <>
                          <span className="mt-1 block text-slate-500">NCM #{row.ncmOrderId}</span>
                          {row.returnRequestId && (
                            <span className="block text-slate-500">Return request #{row.returnRequestId} · Return NCM #{row.returnNcmOrderId || "—"}</span>
                          )}
                          {row.returnCarrierCharge != null && (
                            <span className="block text-slate-500">Return carrier charge NPR {money(row.returnCarrierCharge)}</span>
                          )}
                          {row.candidateType === "STOCK_TRANSFER_FREIGHT" && (
                            <>
                              <span className="ml-1 rounded bg-amber-100 px-1 py-0.5 font-sans text-[10px] text-amber-800">Stock transfer freight</span>
                              <span className="mt-1 block text-slate-500">Transfer #{row.stockTransferId}</span>
                              <span className="block text-slate-500">{row.distributorName || row.manufacturerName ? `${row.distributorName ? `Distributor: ${row.distributorName}` : ""}${row.distributorName && row.manufacturerName ? " · " : ""}${row.manufacturerName ? `Manufacturer: ${row.manufacturerName}` : ""}` : "NCM logistics payable"}</span>
                              <span className="mt-1 block text-slate-500">NCM #{row.ncmOrderId}</span>
                            </>
                          )}
                        </>
                      )}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">{row.candidateType === "NCM_RETURN_REFUND_OFFSET" || isLogisticsPayable(row)
                      ? "—"
                      : row.candidateType === "DELIVERY_COD_PENDING_PAYMENT"
                        ? `Unconfirmed · expected NPR ${money(row.expectedCodAmount)}`
                        : `NPR ${money(row.codAmount)}`}</td>
                    <td className="px-3 py-3 text-right tabular-nums">{row.candidateType === "NCM_RETURN_REFUND_OFFSET" ? "—" : `NPR ${money(row.carrierFee)}`}</td>
                    <td className="px-3 py-3 text-right font-medium tabular-nums">{isLogisticsPayable(row)
                      ? "Separate payable"
                      : row.candidateType === "DELIVERY_COD_PENDING_PAYMENT"
                        ? "—"
                        : `NPR ${money(row.calculatedNetDeposit)}`}</td>
                    <td className="px-3 py-3 text-xs">
                      {row.candidateType === "NCM_RETURN_REFUND_OFFSET"
                        ? "Carrier-confirmed refund credit · available for remittance offset"
                        : isLogisticsPayable(row)
                          ? `Separate Accounts Payable · ${row.settlementState}`
                        : row.eligible === false
                        ? row.ncmPaymentStatus === "PAYMENT_STATUS_SYNC_STALE"
                          ? "Not eligible · refresh NCM payment status"
                          : row.candidateType === "DELIVERY_COD_PENDING_PAYMENT"
                            ? `Not eligible · NCM payment status ${row.ncmPaymentStatus || "not confirmed"}`
                            : "Not eligible · delivery reconciliation required"
                        : row.candidateType === "EXCHANGE_COD"
                          ? "COD receivable"
                          : row.ncmTicketId
                            ? `Ticket #${row.ncmTicketId} · local ${row.settlementState} · NCM remittance confirmed`
                            : row.settlementState
                              ? `Local ${row.settlementState} · NCM remittance confirmed · payment status ${row.ncmPaymentStatus || "not reported"}`
                              : `NCM remittance confirmed · payment status ${row.ncmPaymentStatus || "not reported"}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex items-center justify-between border-t border-slate-100 px-3 py-2 text-xs text-slate-500">
              <span>{pagination?.total || 0} NCM settlement items · select up to {MAX_SELECTED_SETTLEMENTS} per batch</span>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => loadCandidates(Math.max(1, (pagination?.page || 1) - 1))} disabled={loading || !pagination || pagination.page <= 1} className="rounded border px-2 py-1 disabled:opacity-40">Previous</button>
                <span>Page {pagination?.page || 1} of {pagination?.pages || 1}</span>
                <button type="button" onClick={() => loadCandidates((pagination?.page || 1) + 1)} disabled={loading || !pagination || pagination.page >= pagination.pages} className="rounded border px-2 py-1 disabled:opacity-40">Next</button>
              </div>
            </div>
          </div>

          <div className="flex gap-2 border-b border-slate-200">
            <button type="button" onClick={() => setAction("request")} className={`px-3 py-2 text-sm font-medium ${action === "request" ? "border-b-2 border-indigo-600 text-indigo-700" : "text-slate-500"}`}>Request NCM transfer</button>
            <button type="button" onClick={() => setAction("confirm")} className={`px-3 py-2 text-sm font-medium ${action === "confirm" ? "border-b-2 border-emerald-600 text-emerald-700" : "text-slate-500"}`}>Record received settlement</button>
          </div>

          {action === "request" ? (
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="text-xs font-semibold text-slate-600">Bank name
                <input required value={bankDetails.bankName} maxLength={191} onChange={(event) => setBankDetails((current) => ({ ...current, bankName: event.target.value }))} aria-invalid={!bankNameValid} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-normal" />
                {!bankNameValid && <span className="mt-1 block font-normal text-rose-600">{bankDetails.bankName.trim() ? "Use text only (letters, spaces, and common punctuation)." : "Required."}</span>}
              </label>
              <label className="text-xs font-semibold text-slate-600">Account holder
                <input required value={bankDetails.bankAccountName} maxLength={191} onChange={(event) => setBankDetails((current) => ({ ...current, bankAccountName: event.target.value }))} aria-invalid={!bankAccountNameValid} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-normal" />
                {!bankAccountNameValid && <span className="mt-1 block font-normal text-rose-600">{bankDetails.bankAccountName.trim() ? "Use text only (letters, spaces, and common punctuation)." : "Required."}</span>}
              </label>
              <label className="text-xs font-semibold text-slate-600">Account number
                <input required type="text" inputMode="numeric" pattern="[0-9]*" maxLength={64} value={bankDetails.bankAccountNumber} onChange={(event) => setBankDetails((current) => ({ ...current, bankAccountNumber: event.target.value }))} aria-invalid={!bankAccountNumberValid} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-normal" />
                {!bankAccountNumberValid && <span className="mt-1 block font-normal text-rose-600">{bankDetails.bankAccountNumber.trim() ? "Use digits only." : "Required."}</span>}
              </label>
              <div className="flex items-end sm:col-span-3">
                <button type="button" onClick={submitRequest} disabled={submitting || !selected.length || hasExchangeCod || hasReturnRefundOffset || requestAlreadySent || !bankDetailsValid} className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{submitting ? "Requesting…" : `Request NCM settlement for ${selected.length} selected`}</button>
              </div>
              {requestAlreadySent && <p className="text-xs text-amber-700 sm:col-span-3">A selected delivery already has an NCM settlement request; record its received settlement instead.</p>}
              {hasExchangeCod && <p className="text-xs text-amber-700 sm:col-span-3">Exchange COD is already due from NCM after replacement delivery. Select “Record received settlement” to match the bank deposit.</p>}
              {hasReturnRefundOffset && <p className="text-xs text-amber-700 sm:col-span-3">NCM return refund credits are deducted from a confirmed COD remittance; select “Record received settlement” to apply them.</p>}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label className="text-xs font-semibold text-slate-600">Deposit received into
                  <select value={financialAccountId} onChange={(event) => setFinancialAccountId(event.target.value)} className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm">
                    <option value="">Select treasury account</option>
                    {accounts.map((account) => <option key={account.id} value={account.id}>{account.accountName} · {account.accountType}</option>)}
                  </select>
                </label>
                <label className="text-xs font-semibold text-slate-600">Actual NCM deposit (NPR)
                  <input type="text" inputMode="decimal" value={actualDeposit} onChange={(event) => setActualDeposit(event.target.value)} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                </label>
                <label className="text-xs font-semibold text-slate-600">Bank reference (required)
                  <input value={reference} onChange={(event) => setReference(event.target.value)} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                </label>
                <label className="text-xs font-semibold text-slate-600">Bank evidence (required)
                  <input type="file" accept=".jpg,.jpeg,.png,.avif,image/jpeg,image/png,image/avif" onChange={uploadEvidence} disabled={uploadingEvidence} className="mt-1 block w-full text-xs" />
                  {evidenceUrl && <a href={evidenceUrl} target="_blank" rel="noreferrer" className="mt-1 block text-emerald-700 underline">View uploaded evidence</a>}
                </label>
                <label className="text-xs font-semibold text-slate-600">Variance type
                  <select value={varianceType} onChange={(event) => setVarianceType(event.target.value)} disabled={!hasVariance} className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm disabled:bg-slate-100">
                    <option value="DISCOUNT_OR_PROMOTION">Discount / promotion</option>
                    <option value="PENALTY_OR_FINE">Penalty / fine</option>
                    <option value="OTHER">Other NCM adjustment</option>
                  </select>
                </label>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-xs font-semibold text-slate-600">Notes
                  <input value={notes} onChange={(event) => setNotes(event.target.value)} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                </label>
                <label className="text-xs font-semibold text-slate-600">Explain variance {hasVariance ? "(required)" : "(only needed for a difference)"}
                  <input value={varianceReason} onChange={(event) => setVarianceReason(event.target.value)} disabled={!hasVariance} placeholder="e.g. NCM statement deduction for campaign offer" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" />
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-emerald-50 px-3 py-2 text-sm">
                <div>Calculated net: <strong>NPR {money(totals.net)}</strong> · Actual: <strong>NPR {money(actualDeposit)}</strong> · Difference: <strong className={compareDecimalStrings(variance, "0") < 0 ? "text-rose-700" : "text-emerald-700"}>{compareDecimalStrings(variance, "0") < 0 ? "−" : "+"} NPR {money(absoluteAmount(variance))}</strong></div>
                <button type="button" onClick={submitConfirmation} disabled={submitting || uploadingEvidence || !selected.length || !financialAccountId || !actualDeposit || !reference.trim() || !evidenceUrl} className="rounded-md bg-emerald-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{submitting ? "Recording…" : `Record one batch for ${selected.length} waybills`}</button>
              </div>
              {selected.length > 0 && (
                <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs">
                  <p className="font-bold text-slate-800">Posting preview</p>
                  <div className="mt-2 grid gap-1 sm:grid-cols-2">
                    <p>Debit selected treasury account: <strong>NPR {money(actualDeposit)}</strong></p>
                    <p>Debit 2180 carrier payable: <strong>NPR {money(totals.fee)}</strong></p>
                    <p>Credit 1170 NCM COD receivable: <strong>NPR {money(totals.cod)}</strong></p>
                    <p>Net variance: <strong>{compareDecimalStrings(variance, "0") === 0 ? "No variance" : `${money(absoluteAmount(variance))} NPR (${compareDecimalStrings(variance, "0") < 0 ? "1170 receivable shortfall" : "2185 suspense overpayment"})`}</strong></p>
                  </div>
                  <p className="mt-2 text-slate-500">This preview is not posted until an independent approval confirms the evidence-backed action.</p>
                </div>
              )}
              <p className="text-xs text-slate-500">A difference is posted to NCM suspense for follow-up; it is not automatically written off as an expense or income.</p>
            </div>
          )}

          <section className="space-y-2 border-t border-slate-200 pt-4">
            <h3 className="text-sm font-semibold text-slate-800">Recent NCM remittance batches</h3>
            {batches.length === 0 ? <p className="text-xs text-slate-500">No remittance batches have been recorded.</p> : (
              <div className="overflow-x-auto">
                <table className="min-w-[850px] w-full text-left text-xs">
                  <thead className="text-slate-500"><tr><th className="py-2">Settled</th><th>Items</th><th className="text-right">Return offsets</th><th className="text-right">Expected</th><th className="text-right">Received</th><th className="text-right">Difference</th><th>Status</th></tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {batches.map((batch) => {
                      const remaining = String(batch.remainingVarianceAmount ?? absoluteAmount(batch.varianceAmount));
                      const hasOpenVariance = compareDecimalStrings(remaining, "0") > 0;
                      return (
                        <Fragment key={batch.id}>
                          <tr key={batch.id}>
                            <td className="py-2">{formatDeliveredAt(batch.settledAt)}</td>
                            <td>{batch._count?.items || 0}</td>
                            <td className="text-right">NPR {money(batch.totalReturnRefundOffset || "0")}</td>
                            <td className="text-right">NPR {money(batch.expectedNetDeposit)}</td>
                            <td className="text-right">NPR {money(batch.actualNetDeposit)}</td>
                            <td className="text-right">NPR {money(batch.varianceAmount)}</td>
                            <td>
                              {batch.evidenceUrl && (
                                <a href={batch.evidenceUrl} target="_blank" rel="noreferrer" className="mr-2 text-blue-700 underline">Evidence</a>
                              )}
                              {batch.status === "REVERSED"
                                ? "Reversed with source accounting restored"
                                : hasOpenVariance
                                ? `${batch.status === "VARIANCE_PARTIALLY_RESOLVED" ? "Partially resolved" : "Open"} · NPR ${money(remaining)}`
                                : compareDecimalStrings(batch.varianceAmount, "0") === 0 ? "Matched" : "Resolved"}
                              {canCorrectSettlement && batch.status !== "REVERSED" && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setCorrectionBatchId(correctionBatchId === batch.id ? "" : batch.id);
                                    setCorrectionMode("RETURNED_FUNDS");
                                    setCorrectionEvidence("");
                                    setCorrectionReason("");
                                  }}
                                  className="ml-2 rounded border border-amber-300 px-2 py-1 text-[10px] font-semibold text-amber-800 hover:bg-amber-50"
                                >
                                  Correct
                                </button>
                              )}
                            </td>
                          </tr>
                          {correctionBatchId === batch.id && (
                            <tr key={`${batch.id}-correction`}>
                              <td colSpan={6} className="py-2">
                                <div className="grid gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 sm:grid-cols-2">
                                  <label className="text-xs font-semibold text-slate-700">Correction type
                                    <select value={correctionMode} onChange={(event) => setCorrectionMode(event.target.value)} className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2">
                                      <option value="RETURNED_FUNDS">Funds were returned</option>
                                      <option value="VOID_NOT_EXECUTED">Remittance never arrived</option>
                                    </select>
                                  </label>
                                  <label className="text-xs font-semibold text-slate-700">Bank / provider evidence reference
                                    <input value={correctionEvidence} onChange={(event) => setCorrectionEvidence(event.target.value)} maxLength={191} className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2" />
                                  </label>
                                  <label className="text-xs font-semibold text-slate-700 sm:col-span-2">Reason for correction
                                    <textarea value={correctionReason} onChange={(event) => setCorrectionReason(event.target.value)} maxLength={2000} rows={2} className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2" />
                                  </label>
                                  <div className="flex items-center justify-between gap-2 sm:col-span-2">
                                    <p className="text-[11px] text-amber-900">This reverses linked journals and allocations, restores delivery settlement states, and compensates treasury. Use only after checking bank evidence.</p>
                                    <div className="flex shrink-0 gap-2">
                                      <button type="button" onClick={() => setCorrectionBatchId("")} disabled={submitting} className="rounded border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700">Cancel</button>
                                      <button type="button" onClick={() => submitBatchCorrection(batch)} disabled={submitting || !correctionEvidence.trim() || !correctionReason.trim()} className="rounded bg-amber-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{submitting ? "Correcting…" : "Confirm correction"}</button>
                                    </div>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                          {batch.varianceResolutions?.map((resolution) => (
                            <tr key={resolution.id} className="bg-slate-50 text-slate-600">
                              <td className="py-2 pl-4" colSpan={2}>{resolution.action.replace(/_/g, " ")} · {formatDeliveredAt(resolution.createdAt)}{resolution.reversedAt ? ` · Reversed ${formatDeliveredAt(resolution.reversedAt)}` : ""}</td>
                              <td className="text-right">NPR {money(resolution.amount)}</td>
                              <td colSpan={2}>{resolution.reference || "No reference"} · Journal {resolution.journalEntryId}</td>
                              <td>{resolution.cashTransactionId
                                ? `Cash ${resolution.cashTransactionId}`
                                : resolution.action === "WRITE_OFF_SHORTFALL"
                                  ? "Written off to expense"
                                  : "Applied to open COD"}</td>
                            </tr>
                          ))}
                          {batch.varianceResolutions?.map((resolution) => (
                            <tr key={`${resolution.id}-notes`} className="bg-slate-50 text-slate-500">
                              <td colSpan={6} className="pb-2 pl-4">{resolution.notes}</td>
                            </tr>
                          ))}
                          {hasOpenVariance && (
                            <tr key={`${batch.id}-resolve`}>
                              <td colSpan={6} className="py-2">
                                {resolutionBatchId === batch.id && resolutionDraft ? (
                                  <div className="grid gap-2 rounded-md bg-amber-50 p-3 sm:grid-cols-2 lg:grid-cols-6">
                                    <label className="text-xs font-semibold text-slate-600">Action
                                      <select value={resolutionDraft.action} onChange={(event) => setResolutionDraft((current) => ({ ...current, action: event.target.value, idempotencyKey: globalThis.crypto?.randomUUID?.() || `ncm-${Date.now()}-${Math.random().toString(16).slice(2)}` }))} className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2">
                                        {compareDecimalStrings(batch.varianceAmount, "0") > 0 ? (
                                          <>
                                            <option value="APPLY_OVERPAYMENT">Apply to open NCM COD</option>
                                            <option value="REFUND_OVERPAYMENT">Refund NCM</option>
                                          </>
                                        ) : (
                                          <>
                                            <option value="COLLECT_SHORTFALL">Collect shortfall</option>
                                            <option value="WRITE_OFF_SHORTFALL">Write off as penalty / fine</option>
                                          </>
                                        )}
                                      </select>
                                    </label>
                                    <label className="text-xs font-semibold text-slate-600">Amount (NPR)
                                      <input value={resolutionDraft.amount} onChange={(event) => setResolutionDraft((current) => ({ ...current, amount: event.target.value }))} inputMode="decimal" className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2" />
                                    </label>
                                    {["COLLECT_SHORTFALL", "REFUND_OVERPAYMENT"].includes(resolutionDraft.action) && (
                                      <label className="text-xs font-semibold text-slate-600">Treasury account
                                        <select value={financialAccountId} onChange={(event) => setFinancialAccountId(event.target.value)} className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-2">
                                          <option value="">Select account</option>
                                          {accounts.map((account) => <option key={account.id} value={account.id}>{account.accountName}</option>)}
                                        </select>
                                      </label>
                                    )}
                                    <label className="text-xs font-semibold text-slate-600">
                                      {resolutionDraft.action === "WRITE_OFF_SHORTFALL" ? "Penalty evidence reference" : "Payment reference"}
                                      <input value={resolutionDraft.reference} onChange={(event) => setResolutionDraft((current) => ({ ...current, reference: event.target.value }))} maxLength={191} className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2" />
                                    </label>
                                    <label className="text-xs font-semibold text-slate-600 lg:col-span-2">Reason / evidence note
                                      <input value={resolutionDraft.notes} onChange={(event) => setResolutionDraft((current) => ({ ...current, notes: event.target.value }))} maxLength={2000} className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2" />
                                    </label>
                                    <div className="flex items-end gap-2">
                                      <button type="button" onClick={() => submitVarianceResolution(batch)} disabled={submitting} className="rounded-md bg-amber-700 px-3 py-2 font-semibold text-white disabled:opacity-50">{submitting ? "Recording…" : "Record resolution"}</button>
                                      <button type="button" onClick={() => { setResolutionBatchId(""); setResolutionDraft(null); }} className="rounded-md border border-slate-300 px-3 py-2">Cancel</button>
                                    </div>
                                  </div>
                                ) : (
                                  <button type="button" onClick={() => openResolution(batch)} className="text-left font-semibold text-indigo-700 hover:underline">
                                    Resolve remaining variance · NPR {money(remaining)}
                                  </button>
                                )}
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};

export default NcmSettlementBatchManager;
