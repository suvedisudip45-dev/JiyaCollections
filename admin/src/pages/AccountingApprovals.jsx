/* eslint-disable react/prop-types */
import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { backendUrl } from "../App";
import { usePermissions } from "../auth/PermissionsContext";

const formatDate = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Unknown date" : date.toLocaleString();
};

const isHttpUrl = (value) => {
  if (typeof value !== "string") return false;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

const humanizeFieldPath = (path) => path
  .replace(/\[(\d+)\]/g, " $1")
  .replace(/\./g, " / ")
  .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
  .replace(/[_-]+/g, " ")
  .replace(/\b\w/g, (letter) => letter.toUpperCase());

const getEvidenceEntries = (payload) => {
  const entries = [];
  const visit = (value, path = "") => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index + 1}]`));
      return;
    }
    if (value && typeof value === "object") {
      Object.entries(value).forEach(([key, item]) => visit(item, path ? `${path}.${key}` : key));
      return;
    }
    if (/evidence/i.test(path) && value !== null && value !== undefined && String(value).trim()) {
      const evidenceValue = String(value).trim();
      entries.push({
        label: humanizeFieldPath(path),
        value: evidenceValue,
        url: isHttpUrl(evidenceValue) ? evidenceValue : null,
      });
    }
  };
  visit(payload);
  return entries;
};

const createRequestKey = () =>
  globalThis.crypto?.randomUUID?.() || `obligation-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const parseMoneyCents = (value) => {
  const match = /^(-?)(?:(\d+)(?:\.(\d{0,2}))?|\.(\d{1,2}))$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const whole = BigInt(match[2] || "0");
  const fraction = BigInt((match[3] || match[4] || "").padEnd(2, "0") || "0");
  const cents = whole * 100n + fraction;
  return match[1] === "-" ? -cents : cents;
};

const formatMoneyCents = (value) => {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  return `${negative ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
};

const AccountingApprovals = ({ token }) => {
  const { can } = usePermissions();
  const canAdjustObligations = can("accounting:journal_create");
  const [requests, setRequests] = useState([]);
  const [obligations, setObligations] = useState([]);
  const [status, setStatus] = useState("PENDING");
  const [loading, setLoading] = useState(true);
  const [obligationsLoading, setObligationsLoading] = useState(true);
  const [selected, setSelected] = useState(null);
  const [selectedObligation, setSelectedObligation] = useState(null);
  const [decision, setDecision] = useState("APPROVE");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [adjustmentSaving, setAdjustmentSaving] = useState(false);
  const [adjustmentForm, setAdjustmentForm] = useState({
    adjustmentAmount: "",
    offsetAllocations: [],
    reason: "",
    evidenceReference: "",
    requestKey: "",
  });

  const loadRequests = useCallback(async () => {
    try {
      setLoading(true);
      const response = await axios.get(`${backendUrl}/api/accounting/approval-requests`, {
        headers: { token },
        params: { status, limit: 50 },
      });
      if (!response.data?.success) throw new Error(response.data?.message || "Could not load accounting approvals.");
      setRequests(response.data.approvalRequests || []);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Could not load accounting approvals.");
    } finally {
      setLoading(false);
    }
  }, [status, token]);

  const loadOpenObligations = useCallback(async () => {
    try {
      setObligationsLoading(true);
      const response = await axios.get(`${backendUrl}/api/accounting/party-obligations`, {
        headers: { token },
      });
      if (!response.data?.success) throw new Error(response.data?.message || "Could not load open partner obligations.");
      setObligations(response.data.obligations || []);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Could not load open partner obligations.");
    } finally {
      setObligationsLoading(false);
    }
  }, [token]);

  useEffect(() => {
    loadRequests();
  }, [loadRequests]);

  useEffect(() => {
    loadOpenObligations();
  }, [loadOpenObligations]);

  const openAdjustmentForm = (obligation) => {
    setSelectedObligation(obligation);
    setAdjustmentForm({
      adjustmentAmount: "",
      offsetAllocations: [{ accountId: obligation.offsetAccounts[0]?.id || "", amount: "" }],
      reason: "",
      evidenceReference: "",
      requestKey: createRequestKey(),
    });
  };

  const updateAdjustmentAmount = (value) => {
    const parsedAmount = parseMoneyCents(value);
    setAdjustmentForm((form) => ({
      ...form,
      adjustmentAmount: value,
      offsetAllocations: form.offsetAllocations.length === 1
        ? [{
            ...form.offsetAllocations[0],
            amount: parsedAmount === null ? "" : formatMoneyCents(parsedAmount < 0n ? -parsedAmount : parsedAmount),
          }]
        : form.offsetAllocations,
    }));
  };

  const updateOffsetAllocation = (index, key, value) => {
    setAdjustmentForm((form) => ({
      ...form,
      offsetAllocations: form.offsetAllocations.map((allocation, allocationIndex) =>
        allocationIndex === index ? { ...allocation, [key]: value } : allocation),
    }));
  };

  const submitAdjustmentRequest = async (event) => {
    event.preventDefault();
    const adjustmentCents = parseMoneyCents(adjustmentForm.adjustmentAmount);
    const allocationAmounts = adjustmentForm.offsetAllocations.map((allocation) => parseMoneyCents(allocation.amount));
    const allocationTotal = allocationAmounts.some((amount) => amount === null)
      ? null
      : allocationAmounts.reduce((total, amount) => total + amount, 0n);
    const originalCents = selectedObligation ? parseMoneyCents(selectedObligation.originalAmount) : null;
    const allocatedCents = selectedObligation ? parseMoneyCents(selectedObligation.allocatedAmount) : null;
    const proposedAmount = originalCents !== null && adjustmentCents !== null ? originalCents + adjustmentCents : null;
    if (
      !selectedObligation ||
      adjustmentCents === null ||
      adjustmentCents === 0n ||
      proposedAmount === null ||
      allocatedCents === null ||
      proposedAmount < allocatedCents ||
      adjustmentForm.offsetAllocations.some((allocation, index) => !allocation.accountId || allocationAmounts[index] === null || allocationAmounts[index] <= 0n) ||
      allocationTotal !== (adjustmentCents < 0n ? -adjustmentCents : adjustmentCents) ||
      adjustmentForm.reason.trim().length < 3 ||
      !adjustmentForm.evidenceReference.trim()
    ) {
      toast.error("Enter a valid signed adjustment, split its full amount across compatible accounts, and provide a reason and evidence reference.");
      return;
    }
    try {
      setAdjustmentSaving(true);
      const response = await axios.post(
        `${backendUrl}/api/accounting/party-obligations/${selectedObligation.id}/adjustment-approval`,
        {
          adjustmentAmount: adjustmentForm.adjustmentAmount,
          expectedOriginalAmount: selectedObligation.originalAmount,
          expectedAllocatedAmount: selectedObligation.allocatedAmount,
          expectedRemainingAmount: selectedObligation.remainingAmount,
          offsetAllocations: adjustmentForm.offsetAllocations,
          reason: adjustmentForm.reason.trim(),
          evidenceReference: adjustmentForm.evidenceReference.trim(),
          idempotencyKey: adjustmentForm.requestKey,
        },
        { headers: { token, "Idempotency-Key": adjustmentForm.requestKey } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Could not request the obligation adjustment.");
      toast.success(response.data.message);
      setSelectedObligation(null);
      await Promise.all([loadRequests(), loadOpenObligations()]);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Could not request the obligation adjustment.");
    } finally {
      setAdjustmentSaving(false);
    }
  };

  const submitReview = async (event) => {
    event.preventDefault();
    if (!selected || reason.trim().length < 3) {
      toast.error("Enter a review reason of at least three characters.");
      return;
    }
    try {
      setSaving(true);
      const response = await axios.post(`${backendUrl}/api/accounting/approval-requests/review`, {
        approvalId: selected.id,
        decision,
        reason: reason.trim(),
      }, { headers: { token } });
      if (!response.data?.success) throw new Error(response.data?.message || "Could not review accounting request.");
      toast.success(response.data.message);
      setSelected(null);
      setReason("");
      await loadRequests();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Could not review accounting request.");
    } finally {
      setSaving(false);
    }
  };

  const previewDeltaCents = parseMoneyCents(adjustmentForm.adjustmentAmount);
  const previewOriginalCents = selectedObligation ? parseMoneyCents(selectedObligation.originalAmount) : null;
  const previewAllocatedCents = selectedObligation ? parseMoneyCents(selectedObligation.allocatedAmount) : null;
  const previewAllocationCents = adjustmentForm.offsetAllocations.map((allocation) => parseMoneyCents(allocation.amount));
  const previewAllocationTotal = previewAllocationCents.some((amount) => amount === null)
    ? null
    : previewAllocationCents.reduce((total, amount) => total + amount, 0n);
  const previewNewTotal = previewOriginalCents !== null && previewDeltaCents !== null
    ? previewOriginalCents + previewDeltaCents
    : null;
  const previewRemaining = previewNewTotal !== null && previewAllocatedCents !== null
    ? previewNewTotal - previewAllocatedCents
    : null;
  const selectedEvidence = selected ? getEvidenceEntries(selected.payload) : [];

  return (
    <section className="space-y-5 p-4 sm:p-6">
      <header className="flex flex-col gap-3 border-b border-slate-200 pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-slate-950">Accounting approvals</h1>
          <p className="mt-1 text-sm text-slate-600">A different Admin account with accounting approval access must review each request; the submitting account cannot approve its own. Approval executes the action atomically, while rejection makes no accounting change.</p>
        </div>
        <div className="flex gap-2">
          <select value={status} onChange={(event) => setStatus(event.target.value)} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
            <option value="PENDING">Pending</option>
            <option value="APPROVED">Approved</option>
            <option value="REJECTED">Rejected</option>
          </select>
          <button type="button" onClick={loadRequests} className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50">Refresh</button>
        </div>
      </header>

      <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div>
          <h2 className="font-semibold text-slate-900">Open manufacturer and distributor obligations</h2>
          <p className="mt-1 text-xs text-slate-600">Request an increase or decrease to an open AccountingDocument. Enter a signed change and split its balancing journal across the appropriate accounts; a different Admin must approve. Cash and settled history are never changed here.</p>
        </div>
        {obligationsLoading && <p className="text-sm text-slate-500">Loading open obligations…</p>}
        {!obligationsLoading && obligations.length === 0 && <p className="text-sm text-slate-500">No open manufacturer or distributor AccountingDocuments.</p>}
        <div className="space-y-2">
          {obligations.map((obligation) => (
            <article key={obligation.id} className="grid gap-3 rounded-lg border border-slate-200 p-3 lg:grid-cols-[1.4fr_1fr_auto] lg:items-center">
              <div>
                <p className="text-sm font-semibold text-slate-900">{obligation.party.displayName} · {obligation.documentNumber}</p>
                <p className="mt-1 text-xs text-slate-600">{obligation.party.partyType} {obligation.side.toLowerCase()} · {obligation.documentType.replaceAll("_", " ")} · {obligation.sourceType}</p>
                <p className="mt-1 text-xs text-slate-500">Original NPR {obligation.originalAmount} · Allocated NPR {obligation.allocatedAmount} · Open NPR {obligation.remainingAmount} · {obligation.status}</p>
                {obligation.adjustments.length > 0 && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs font-semibold text-slate-600">Adjustment history ({obligation.adjustments.length})</summary>
                    <ul className="mt-1 space-y-1 text-xs text-slate-500">
                      {obligation.adjustments.map((adjustment) => (
                        <li key={adjustment.id}>{formatDate(adjustment.createdAt)} · NPR {adjustment.amountBefore} → NPR {adjustment.amountAfter} · {adjustment.reason} · Evidence {adjustment.evidenceReference} · Offsets {(adjustment.offsetLines || []).map((line) => `${line.account.accountCode} Dr ${line.debit} / Cr ${line.credit}`).join(", ")} · Maker {adjustment.adjustedByAccountId} / approver {adjustment.approvedByAccountId} · Journal {adjustment.journalEntry?.journalNumber || "unavailable"}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
              <p className="text-xs text-slate-500">{obligation.adjustable ? `${obligation.offsetAccounts.length} active offset account(s) available` : obligation.adjustmentUnavailableReason}</p>
              <button
                type="button"
                disabled={!canAdjustObligations || !obligation.adjustable}
                onClick={() => openAdjustmentForm(obligation)}
                className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                {canAdjustObligations ? "Request adjustment" : "Journal-create permission required"}
              </button>
            </article>
          ))}
        </div>
      </section>

      {loading && <p className="rounded-lg border border-slate-200 bg-white p-5 text-sm text-slate-500">Loading accounting approvals…</p>}
      {!loading && requests.length === 0 && <p className="rounded-lg border border-slate-200 bg-white p-5 text-sm text-slate-500">No {status.toLowerCase()} accounting requests.</p>}

      <div className="space-y-3">
        {requests.map((request) => (
          <article key={request.id} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="font-semibold text-slate-900">{request.actionType.replaceAll("_", " ")}</h2>
                <p className="mt-1 text-xs text-slate-500">Submitted by {request.makerAccountId} ({request.makerRole}) · {formatDate(request.createdAt)}</p>
                {request.reviewedAt && <p className="mt-1 text-xs text-slate-500">Reviewed by {request.reviewerAccountId} ({request.reviewerRole}) · {formatDate(request.reviewedAt)}</p>}
                {request.reviewReason && <p className="mt-1 text-xs text-slate-700">Review reason: {request.reviewReason}</p>}
              </div>
              <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${request.status === "PENDING" ? "bg-amber-50 text-amber-800" : request.status === "APPROVED" ? "bg-emerald-50 text-emerald-800" : "bg-rose-50 text-rose-800"}`}>
                {request.status}
              </span>
            </div>
            <details className="mt-3">
              <summary className="cursor-pointer text-xs font-semibold text-slate-600">Request details</summary>
              <pre className="mt-2 max-h-80 overflow-auto rounded-lg bg-slate-50 p-3 text-xs text-slate-700">{JSON.stringify(request.payload, null, 2)}</pre>
            </details>
            {request.resultSnapshot && <p className="mt-3 text-xs text-slate-600">Result: {JSON.stringify(request.resultSnapshot)}</p>}
            {request.status === "PENDING" && (
              <button type="button" onClick={() => { setSelected(request); setDecision("APPROVE"); setReason(""); }} className="mt-3 rounded-lg bg-slate-900 px-3.5 py-2 text-sm font-semibold text-white hover:bg-slate-800">
                Review request
              </button>
            )}
          </article>
        ))}
      </div>

      {canAdjustObligations && selectedObligation && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4">
          <form onSubmit={submitAdjustmentRequest} className="max-h-[90vh] w-full max-w-2xl space-y-4 overflow-y-auto rounded-xl bg-white p-5 shadow-2xl">
            <div>
              <h2 className="font-bold text-slate-900">Request payable/receivable adjustment</h2>
              <p className="mt-1 text-xs text-slate-600">{selectedObligation.party.displayName} · {selectedObligation.documentNumber} · current NPR {selectedObligation.originalAmount} (open NPR {selectedObligation.remainingAmount})</p>
              <p className="mt-2 text-xs text-amber-800">This corrects the open accounting balance only; it does not move cash. Positive amounts increase the obligation and negative amounts decrease it. A different Admin must approve the reason, evidence, and journal split.</p>
            </div>
            <label className="block text-sm font-semibold text-slate-700">Increase / decrease (NPR)
              <input required inputMode="decimal" value={adjustmentForm.adjustmentAmount} onChange={(event) => updateAdjustmentAmount(event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal" placeholder="e.g. 25.00 or -10.00"/>
            </label>
            <div className="rounded-lg bg-slate-50 p-3 text-xs text-slate-700">
              <p>Proposed total: NPR {previewNewTotal === null ? "—" : formatMoneyCents(previewNewTotal)}</p>
              <p>Remaining after existing allocations: NPR {previewRemaining === null ? "—" : formatMoneyCents(previewRemaining)}</p>
              <p>Offset split total: NPR {previewAllocationTotal === null ? "—" : formatMoneyCents(previewAllocationTotal)}</p>
              {previewRemaining !== null && previewRemaining < 0n && <p className="mt-1 font-semibold text-rose-700">The new total cannot be below the amount already allocated or paid.</p>}
              {previewDeltaCents !== null && previewAllocationTotal !== null && previewAllocationTotal !== (previewDeltaCents < 0n ? -previewDeltaCents : previewDeltaCents) && <p className="mt-1 font-semibold text-rose-700">The offset split must equal the absolute adjustment amount.</p>}
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-700">Balancing journal split</h3>
                <button
                  type="button"
                  disabled={adjustmentForm.offsetAllocations.length >= 20}
                  onClick={() => setAdjustmentForm((form) => ({
                    ...form,
                    offsetAllocations: [...form.offsetAllocations, { accountId: "", amount: "" }],
                  }))}
                  className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-semibold text-slate-700 disabled:opacity-50"
                >
                  Add account
                </button>
              </div>
              {adjustmentForm.offsetAllocations.map((allocation, index) => (
                <div key={`offset-${index}`} className="grid gap-2 sm:grid-cols-[1fr_150px_auto]">
                  <select required value={allocation.accountId} onChange={(event) => updateOffsetAllocation(index, "accountId", event.target.value)} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
                    <option value="">Select account</option>
                    {selectedObligation.offsetAccounts
                      .filter((account) => !adjustmentForm.offsetAllocations.some((other, otherIndex) => otherIndex !== index && other.accountId === account.id))
                      .map((account) => (
                        <option key={account.id} value={account.id}>{account.accountCode} · {account.accountName} ({account.accountType})</option>
                      ))}
                  </select>
                  <input required type="number" min="0.01" step="0.01" value={allocation.amount} onChange={(event) => updateOffsetAllocation(index, "amount", event.target.value)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm" placeholder="Split amount"/>
                  <button
                    type="button"
                    disabled={adjustmentForm.offsetAllocations.length <= 1}
                    onClick={() => setAdjustmentForm((form) => ({
                      ...form,
                      offsetAllocations: form.offsetAllocations.filter((_, allocationIndex) => allocationIndex !== index),
                    }))}
                    className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-600 disabled:opacity-40"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
            <label className="block text-sm font-semibold text-slate-700">Reason
              <textarea required minLength={3} maxLength={2000} value={adjustmentForm.reason} onChange={(event) => setAdjustmentForm((form) => ({ ...form, reason: event.target.value }))} rows={3} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal"/>
            </label>
            <label className="block text-sm font-semibold text-slate-700">Supporting evidence reference
              <input required maxLength={191} value={adjustmentForm.evidenceReference} onChange={(event) => setAdjustmentForm((form) => ({ ...form, evidenceReference: event.target.value }))} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal" placeholder="Invoice, agreement, or evidence ID"/>
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" disabled={adjustmentSaving} onClick={() => setSelectedObligation(null)} className="rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-semibold text-slate-700">Cancel</button>
              <button type="submit" disabled={adjustmentSaving || previewRemaining === null || previewRemaining < 0n || previewAllocationTotal === null || previewDeltaCents === null || previewDeltaCents === 0n || previewAllocationTotal !== (previewDeltaCents < 0n ? -previewDeltaCents : previewDeltaCents)} className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{adjustmentSaving ? "Submitting…" : "Submit for approval"}</button>
            </div>
          </form>
        </div>
      )}

      {selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4">
          <form onSubmit={submitReview} className="max-h-[90vh] w-full max-w-2xl space-y-4 overflow-y-auto rounded-xl bg-white p-5 shadow-2xl">
            <div>
              <h2 className="font-bold text-slate-900">Review {selected.actionType.replaceAll("_", " ").toLowerCase()}</h2>
              <p className="mt-1 text-xs text-slate-500">The initiating Admin cannot review this request.</p>
            </div>
            <section className="space-y-2 rounded-lg border border-indigo-200 bg-indigo-50/60 p-3">
              <h3 className="text-sm font-semibold text-slate-900">Supporting evidence</h3>
              {selectedEvidence.length ? (
                <ul className="space-y-2 text-sm">
                  {selectedEvidence.map((entry, index) => (
                    <li key={`${entry.label}-${index}`} className="rounded-md bg-white p-2">
                      <p className="text-xs font-semibold text-slate-600">{entry.label}</p>
                      {entry.url ? (
                        <a
                          href={entry.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mt-1 block break-all font-medium text-indigo-700 underline"
                        >
                          Open evidence in new tab
                        </a>
                      ) : (
                        <p className="mt-1 break-all font-mono text-xs text-slate-800">{entry.value}</p>
                      )}
                      {entry.url && <p className="mt-1 break-all font-mono text-[11px] text-slate-500">{entry.value}</p>}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-slate-600">No evidence URL or reference was included in this request.</p>
              )}
            </section>
            <details open className="rounded-lg border border-slate-200 p-3">
              <summary className="cursor-pointer text-sm font-semibold text-slate-700">Full request details</summary>
              <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-slate-50 p-3 text-xs text-slate-700">
                {JSON.stringify(selected.payload, null, 2)}
              </pre>
            </details>
            <label className="block text-sm font-semibold text-slate-700">Decision
              <select value={decision} onChange={(event) => setDecision(event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal">
                <option value="APPROVE">Approve and execute</option>
                <option value="REJECT">Reject without execution</option>
              </select>
            </label>
            <label className="block text-sm font-semibold text-slate-700">Review reason
              <textarea required minLength={3} maxLength={2000} value={reason} onChange={(event) => setReason(event.target.value)} rows={3} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 font-normal" />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" disabled={saving} onClick={() => setSelected(null)} className="rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-semibold text-slate-700">Cancel</button>
              <button type="submit" disabled={saving} className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{saving ? "Saving…" : decision === "APPROVE" ? "Approve and execute" : "Reject request"}</button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
};

export default AccountingApprovals;
