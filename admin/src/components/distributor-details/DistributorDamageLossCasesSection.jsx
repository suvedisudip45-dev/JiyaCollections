/* eslint-disable react/prop-types */
import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { backendUrl, currency } from "../../App";
import { toast } from "react-toastify";

const fieldClass = "mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500";
const decisionLabels = {
  COMPANY_COMPENSATION: "Company compensation",
  DISTRIBUTOR_LIABILITY: "Distributor liability",
  NO_FINANCIAL_SETTLEMENT: "No financial settlement",
  REJECTED: "Reject case",
};
const formatSku = (sku) => [
  sku?.product?.name,
  sku?.sizeKey && `Size ${sku.sizeKey}`,
  sku?.colorKey && `Color ${sku.colorKey}`,
].filter(Boolean).join(" · ");

const DistributorDamageLossCasesSection = ({ distributorId, token, canReview, canPay, canCollect }) => {
  const [discrepancies, setDiscrepancies] = useState([]);
  const [claims, setClaims] = useState([]);
  const [selectedId, setSelectedId] = useState("");
  const [decision, setDecision] = useState(() => (
    canPay ? "COMPANY_COMPENSATION" : canCollect ? "DISTRIBUTOR_LIABILITY" : "NO_FINANCIAL_SETTLEMENT"
  ));
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [evidence, setEvidence] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const loadCases = useCallback(async () => {
    setLoading(true);
    try {
      const response = await axios.get(`${backendUrl}/api/admin/distributors/${distributorId}/damage-loss-cases`, {
        headers: { token },
      });
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to load damage/loss cases.");
      const openCases = response.data.discrepancies || [];
      setDiscrepancies(openCases);
      setClaims(response.data.claims || []);
      setSelectedId((current) => openCases.some((item) => item.id === current) ? current : openCases[0]?.id || "");
    } catch (error) {
      console.error("Failed to load distributor damage/loss cases", error);
      toast.error(error.response?.data?.message || error.message || "Unable to load damage/loss cases.");
    } finally {
      setLoading(false);
    }
  }, [distributorId, token]);

  useEffect(() => { loadCases(); }, [loadCases]);

  const selectedCase = discrepancies.find((item) => item.id === selectedId);
  const selectedEvidence = Array.isArray(selectedCase?.evidence)
    ? selectedCase.evidence.map((value) => String(value || "").trim()).filter(Boolean)
    : typeof selectedCase?.evidence === "string" && selectedCase.evidence.trim()
      ? [selectedCase.evidence.trim()]
      : [];
  const isFinancialDecision = ["COMPANY_COMPENSATION", "DISTRIBUTOR_LIABILITY"].includes(decision);
  const canSubmitDecision = canReview && (
    decision === "COMPANY_COMPENSATION" ? canPay
      : decision === "DISTRIBUTOR_LIABILITY" ? canCollect
        : true
  );
  const submitReview = async (event) => {
    event.preventDefault();
    if (!selectedCase) return;
    setSaving(true);
    try {
      const evidenceRefs = evidence.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
      const response = await axios.post(
        `${backendUrl}/api/admin/distributors/${distributorId}/damage-loss-cases/${selectedCase.id}/review`,
        {
          requestKey: `DAMAGE-REVIEW-${window.crypto.randomUUID()}`,
          decision,
          amount: isFinancialDecision ? amount : "0",
          reason,
          evidence: evidenceRefs,
        },
        { headers: { token } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to record the decision.");
      toast.success(response.data.message || "Damage/loss decision recorded.");
      setAmount("");
      setReason("");
      setEvidence("");
      await loadCases();
    } catch (error) {
      console.error("Failed to review distributor damage/loss case", error);
      toast.error(error.response?.data?.message || error.message || "Unable to record the decision.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-5">
      <header className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-lg font-bold text-slate-900">Damage &amp; loss settlement</h2>
        <p className="mt-1 text-sm leading-6 text-slate-600">
          Review discrepancy evidence and adjudicate case-by-case. Approved company compensation creates a payable; approved distributor liability creates a separate receivable. Neither is automatically offset against earnings or deposits.
        </p>
      </header>

      {loading ? (
        <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">Loading cases…</p>
      ) : (
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="font-bold text-slate-900">Unadjudicated discrepancies</h3>
            {discrepancies.length ? (
              <div className="mt-4 space-y-2">
                {discrepancies.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSelectedId(item.id);
                      setEvidence(Array.isArray(item.evidence) ? item.evidence.join("\n") : "");
                    }}
                    className={`w-full rounded-xl border p-3 text-left ${selectedId === item.id ? "border-indigo-500 bg-indigo-50" : "border-slate-200 hover:bg-slate-50"}`}
                  >
                    <span className="block text-sm font-bold text-slate-800">{item.discrepancyType} · {formatSku(item.inventorySku) || item.inventorySkuId}</span>
                    <span className="mt-1 block text-xs text-slate-500">{item.quantity} unit(s) · {item.status} · {new Date(item.createdAt).toLocaleDateString()}</span>
                    {item.details && <span className="mt-1 block text-xs text-slate-600">{item.details}</span>}
                    {Array.isArray(item.evidence) && item.evidence.length > 0 && (
                      <span className="mt-2 block text-xs text-indigo-700">{item.evidence.length} existing evidence reference(s)</span>
                    )}
                  </button>
                ))}
              </div>
            ) : <p className="mt-3 text-sm text-slate-500">No unadjudicated damage/loss discrepancies.</p>}
          </div>

          <form onSubmit={submitReview} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="font-bold text-slate-900">Adjudicate selected case</h3>
            {!canReview && <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">Your role can view cases but cannot adjudicate them.</p>}
            {canReview && !canPay && !canCollect && <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">Your role can record non-financial outcomes but cannot post a payable or receivable.</p>}
            {selectedCase && (
              <div className="rounded-lg bg-slate-50 p-3">
                <p className="text-xs font-bold text-slate-700">Existing discrepancy evidence</p>
                {selectedEvidence.length ? (
                  <ul className="mt-2 space-y-1">
                    {selectedEvidence.map((reference, index) => (
                      <li key={`${selectedCase.id}-evidence-${index}`} className="break-all text-xs text-slate-600">
                        {/^https?:\/\//i.test(reference)
                          ? <a href={reference} target="_blank" rel="noreferrer" className="text-indigo-700 underline">{reference}</a>
                          : reference}
                      </li>
                    ))}
                  </ul>
                ) : <p className="mt-1 text-xs text-amber-700">No evidence is attached; add a supporting reference before posting a financial decision.</p>}
              </div>
            )}
            <label className="block text-xs font-semibold text-slate-600">Decision
              <select value={decision} onChange={(event) => setDecision(event.target.value)} disabled={!canReview || !selectedCase} className={`${fieldClass} bg-white disabled:bg-slate-50`}>
                {Object.entries(decisionLabels).map(([value, label]) => (
                  <option
                    key={value}
                    value={value}
                    disabled={(value === "COMPANY_COMPENSATION" && !canPay) || (value === "DISTRIBUTOR_LIABILITY" && !canCollect)}
                  >{label}</option>
                ))}
              </select>
            </label>
            {isFinancialDecision && (
              <label className="block text-xs font-semibold text-slate-600">Approved amount ({currency})
                <input required type="number" min="0.01" step="0.01" value={amount} onChange={(event) => setAmount(event.target.value)} disabled={!canSubmitDecision || !selectedCase} className={`${fieldClass} disabled:bg-slate-50`} />
              </label>
            )}
            <label className="block text-xs font-semibold text-slate-600">Decision rationale
              <textarea required maxLength={2000} rows={3} value={reason} onChange={(event) => setReason(event.target.value)} disabled={!canSubmitDecision || !selectedCase} className={`${fieldClass} disabled:bg-slate-50`} />
            </label>
            <label className="block text-xs font-semibold text-slate-600">Evidence references (one per line)
              <textarea rows={3} value={evidence} onChange={(event) => setEvidence(event.target.value)} disabled={!canSubmitDecision || !selectedCase} className={`${fieldClass} disabled:bg-slate-50`} placeholder="Reference evidence already attached to the discrepancy or approved supporting records" />
            </label>
            <button type="submit" disabled={!canSubmitDecision || !selectedCase || saving} className="rounded-lg bg-indigo-700 px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50">
              {saving ? "Recording decision…" : "Record adjudication"}
            </button>
          </form>
        </div>
      )}

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <h3 className="border-b border-slate-100 px-5 py-4 font-bold text-slate-900">Decision history</h3>
        {claims.length ? (
          <div className="divide-y divide-slate-100">
            {claims.map((claim) => (
              <article key={claim.id} className="grid gap-2 px-5 py-4 text-sm sm:grid-cols-[1fr_auto]">
                <div>
                  <p className="font-bold text-slate-800">{decisionLabels[claim.decision] || claim.decision} · {formatSku(claim.discrepancy?.inventorySku) || claim.discrepancy?.discrepancyType}</p>
                  <p className="mt-1 text-xs text-slate-500">{claim.status} · {new Date(claim.reviewedAt).toLocaleString()}</p>
                  <p className="mt-1 text-xs text-slate-600">{claim.reason}</p>
                  {claim.accountingDocument && <p className="mt-1 text-xs text-indigo-700">{claim.accountingDocument.documentType} {claim.accountingDocument.documentNumber} · {claim.accountingDocument.status}</p>}
                  {claim.journalEntry && <p className="text-xs text-slate-500">Journal {claim.journalEntry.journalNumber}</p>}
                </div>
                <strong className="text-slate-900">{currency}{Number(claim.amount || 0).toFixed(2)}</strong>
              </article>
            ))}
          </div>
        ) : <p className="px-5 py-6 text-sm text-slate-500">No damage/loss decisions have been recorded.</p>}
      </div>
    </section>
  );
};

export default DistributorDamageLossCasesSection;
