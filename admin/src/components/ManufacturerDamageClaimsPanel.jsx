import { useCallback, useEffect, useState } from "react";
import PropTypes from "prop-types";
import axios from "axios";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { toast } from "react-toastify";
import { backendUrl, currency } from "../App";

const ManufacturerDamageClaimsPanel = ({ token }) => {
  const [claims, setClaims] = useState([]);
  const [reviewReasons, setReviewReasons] = useState({});
  const [discrepancyReviewDrafts, setDiscrepancyReviewDrafts] = useState({});
  const [receiptWriteoffDrafts, setReceiptWriteoffDrafts] = useState({});
  const [loading, setLoading] = useState(true);
  const [actionId, setActionId] = useState(null);

  const loadClaims = useCallback(async () => {
    setLoading(true);
    try {
      const response = await axios.get(`${backendUrl}/api/returns/damage-claims/admin`, {
        headers: { token },
      });
      setClaims(response.data.claims || []);
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not load manufacturer damage claims.");
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    loadClaims();
  }, [loadClaims]);

  const postAction = async (claim, action, payload = {}) => {
    if (actionId) return;
    setActionId(claim.id);
    try {
      const response = await axios.post(
        `${backendUrl}/api/returns/damage-claims/admin/${claim.id}/${action}`,
        payload,
        { headers: { token } },
      );
      toast.success(response.data.message || "Damage claim updated.");
      await loadClaims();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not update the manufacturer damage claim.");
    } finally {
      setActionId(null);
    }
  };

  const review = (claim, decision) => {
    const reason = String(reviewReasons[claim.id] || "").trim();
    if (reason.length < 5) {
      toast.error("Enter a review reason of at least five characters.");
      return;
    }
    return postAction(claim, "review", { decision, reason });
  };

  const reviewReceiptDiscrepancy = async (claim, discrepancy) => {
    const draft = discrepancyReviewDrafts[discrepancy.id] || {};
    const notes = String(draft.notes || "").trim();
    if (notes.length < 5 || actionId) {
      if (notes.length < 5) toast.error("Enter investigation notes of at least five characters.");
      return;
    }
    const requestKey = draft.requestKey || globalThis.crypto.randomUUID();
    setDiscrepancyReviewDrafts((current) => ({
      ...current,
      [discrepancy.id]: { ...current[discrepancy.id], requestKey },
    }));
    setActionId(claim.id);
    try {
      const evidence = String(draft.evidence || "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
      const response = await axios.post(
        `${backendUrl}/api/returns/damage-claims/admin/${claim.id}/receipt-discrepancies/${discrepancy.id}/reviews`,
        { requestKey, notes, evidence },
        { headers: { token, "Idempotency-Key": requestKey } },
      );
      toast.info(response.data.message || "Investigation note recorded; discrepancy remains open.");
      setDiscrepancyReviewDrafts((current) => ({
        ...current,
        [discrepancy.id]: { ...current[discrepancy.id], requestKey: null },
      }));
      await loadClaims();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not record the receipt discrepancy investigation.");
    } finally {
      setActionId(null);
    }
  };

  const approveReceiptWriteOff = async (claim) => {
    const draft = receiptWriteoffDrafts[claim.id] || {};
    const notes = String(draft.notes || "").trim();
    if (notes.length < 5 || actionId) {
      if (notes.length < 5) toast.error("Enter a write-off approval reason of at least five characters.");
      return;
    }
    const requestKey = draft.requestKey || `MANUFACTURER_DAMAGE_RECEIPT_WRITE_OFF:${claim.id}`;
    setReceiptWriteoffDrafts((current) => ({
      ...current,
      [claim.id]: { ...current[claim.id], requestKey },
    }));
    setActionId(claim.id);
    try {
      const evidence = String(draft.evidence || "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
      const response = await axios.post(
        `${backendUrl}/api/returns/damage-claims/admin/${claim.id}/receipt-exception/approve-writeoff`,
        { requestKey, notes, evidence },
        { headers: { token, "Idempotency-Key": requestKey } },
      );
      toast.success(response.data.message || "Short-receipt write-off approved.");
      await loadClaims();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not approve the short-receipt write-off.");
    } finally {
      setActionId(null);
    }
  };

  return (
    <section className="mt-4 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-slate-900">Manufacturer damage claims</h2>
          <p className="mt-1 text-xs text-slate-600">Review manufacturer proposals. Credit posting and physical dispatch are explicit Admin actions; damaged inventory remains quarantined.</p>
        </div>
        <button type="button" onClick={loadClaims} aria-label="Refresh damage claims" className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-50">
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>
      {loading ? (
        <p className="rounded-xl bg-slate-50 p-5 text-xs text-slate-500">Loading claims...</p>
      ) : claims.length === 0 ? (
        <p className="rounded-xl bg-slate-50 p-5 text-xs text-slate-500">No manufacturer damage claims have been submitted.</p>
      ) : (
        <div className="space-y-3">
          {claims.map((claim) => {
            const shipment = claim.stockTransfer?.shipments?.[0];
            const reason = reviewReasons[claim.id] || "";
            return (
              <article key={claim.id} className="space-y-3 rounded-xl border border-slate-200 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-sm font-bold text-slate-900">
                      {claim.customerReturnId ? "Return" : "Exchange"} · {claim.distributor?.name || "Distributor"} → {claim.manufacturer?.name || "Manufacturer"}
                    </p>
                    <p className="mt-1 text-xs text-slate-600">{claim.reason}</p>
                    <p className="mt-1 break-all text-[10px] text-slate-500">Claim {claim.id} · Source {claim.customerReturnId || claim.exchangeRequestId}</p>
                  </div>
                  <div className="text-right">
                    <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[10px] font-bold text-slate-700">{claim.status}</span>
                    <p className="mt-2 text-sm font-bold text-slate-900">{currency}{Number(claim.totalClaimAmount || 0).toFixed(2)}</p>
                  </div>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(claim.lines || []).map((line) => (
                    <div key={line.id} className="rounded-lg bg-slate-50 p-3 text-xs">
                      <p className="font-semibold text-slate-800">{line.inventorySku?.size || "—"} / {line.inventorySku?.color || "—"} × {line.quantity} · {line.damageType}</p>
                      <p className="mt-1 text-slate-600">Cost snapshot {currency}{Number(line.unitCost).toFixed(2)} per unit · claim {currency}{Number(line.claimAmount).toFixed(2)}</p>
                      {line.discrepancy?.details && <p className="mt-1 text-slate-500">{line.discrepancy.details}</p>}
                    </div>
                  ))}
                </div>
                {claim.evidence?.length > 0 && (
                  <div className="text-xs">
                    <p className="font-semibold text-slate-700">Distributor evidence</p>
                    {claim.evidence.map((item) => <a key={item} className="block break-all text-blue-700 underline" href={item} target="_blank" rel="noreferrer">{item}</a>)}
                  </div>
                )}
                {claim.manufacturerDecision && (
                  <div className="rounded-lg border border-blue-100 bg-blue-50 p-3 text-xs text-blue-950">
                    <p><strong>Manufacturer proposal:</strong> {claim.resolutionType} · {claim.manufacturerDecision}</p>
                    {claim.manufacturerEvidence?.map((item) => <a key={item} className="mt-1 block break-all text-blue-700 underline" href={item} target="_blank" rel="noreferrer">{item}</a>)}
                  </div>
                )}
                {claim.adminDecision && <p className="text-xs text-slate-600"><strong>Admin review:</strong> {claim.adminDecision}</p>}
                {claim.receiptReconciliationDecision && (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
                    <p><strong>Short-receipt disposition:</strong> {claim.receiptReconciliationDecision} · {claim.receiptReconciledAt ? new Date(claim.receiptReconciledAt).toLocaleString() : ""}</p>
                    <p>{claim.receiptReconciliationNotes}</p>
                    {claim.receiptReconciliationEvidence?.map((evidenceUrl) => (
                      <a key={evidenceUrl} className="block break-all text-blue-700 underline" href={evidenceUrl} target="_blank" rel="noreferrer">{evidenceUrl}</a>
                    ))}
                  </div>
                )}
                {claim.manufacturerReceiptLines?.length > 0 && (
                  <div className={`rounded-lg p-3 text-xs ${claim.status === "RECEIPT_EXCEPTION" ? "border border-rose-200 bg-rose-50 text-rose-950" : "bg-slate-50 text-slate-700"}`}>
                    <p className="font-semibold">
                      Manufacturer receipt: {claim.manufacturerReceiptQuantity} units received into damaged quarantine.
                    </p>
                    {claim.manufacturerReceiptLines.map((receiptLine) => {
                      const transferLine = claim.stockTransfer?.lines?.find((line) => line.id === receiptLine.stockTransferLineId);
                      return (
                        <p key={receiptLine.stockTransferLineId}>
                          {transferLine?.inventorySku?.size || "—"} / {transferLine?.inventorySku?.color || "—"} · received {receiptLine.receivedQuantity}, short {receiptLine.missingQuantity}
                        </p>
                      );
                    })}
                    {claim.status === "RECEIPT_EXCEPTION" && (
                      <p className="mt-1 font-semibold">
                        Claim remains open. Missing units remain in transit with an open discrepancy; no inventory write-off was posted.
                      </p>
                    )}
                    {claim.stockTransfer?.discrepancies?.filter((item) => item.custodyStage === "MANUFACTURER_DAMAGE_RETURN").map((item) => (
                      <div key={item.id} className="mt-2 space-y-2 border-t border-rose-200 pt-2">
                        <p>
                          Discrepancy {item.id} · {item.discrepancyType} · {item.quantity} units · {item.status}
                        </p>
                        {(item.investigationReviews || []).map((reviewItem) => (
                          <div key={reviewItem.id} className="rounded bg-white/70 p-2">
                            <p>{reviewItem.notes}</p>
                            {reviewItem.evidence?.map((evidenceUrl) => (
                              <a key={evidenceUrl} className="block break-all text-blue-700 underline" href={evidenceUrl} target="_blank" rel="noreferrer">{evidenceUrl}</a>
                            ))}
                          </div>
                        ))}
                        {["OPEN", "UNDER_REVIEW"].includes(item.status) && (
                          <div className="space-y-2">
                            <textarea
                              value={discrepancyReviewDrafts[item.id]?.notes || ""}
                              onChange={(event) => setDiscrepancyReviewDrafts((current) => ({
                                ...current,
                                [item.id]: { ...current[item.id], notes: event.target.value },
                              }))}
                              maxLength={2000}
                              rows={2}
                              placeholder="Document the investigation performed; this does not write off stock or close the claim."
                              className="w-full rounded border border-rose-200 bg-white p-2 text-slate-800"
                            />
                            <textarea
                              value={discrepancyReviewDrafts[item.id]?.evidence || ""}
                              onChange={(event) => setDiscrepancyReviewDrafts((current) => ({
                                ...current,
                                [item.id]: { ...current[item.id], evidence: event.target.value },
                              }))}
                              rows={2}
                              placeholder="Evidence URLs (one per line)"
                              className="w-full rounded border border-rose-200 bg-white p-2 text-slate-800"
                            />
                            <button
                              type="button"
                              onClick={() => reviewReceiptDiscrepancy(claim, item)}
                              disabled={actionId === claim.id || String(discrepancyReviewDrafts[item.id]?.notes || "").trim().length < 5}
                              className="rounded bg-rose-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
                            >
                              {actionId === claim.id ? "Recording..." : "Record investigation note"}
                            </button>
                            <p className="text-[10px] font-normal">
                              Investigation notes keep this discrepancy open under review; they do not assign responsibility, change inventory, or post a write-off.
                            </p>
                          </div>
                        )}
                      </div>
                    ))}
                    {claim.status === "RECEIPT_EXCEPTION" && (() => {
                      const receiptDiscrepancies = (claim.stockTransfer?.discrepancies || [])
                        .filter((item) => item.custodyStage === "MANUFACTURER_DAMAGE_RETURN");
                      const allInvestigated = receiptDiscrepancies.length > 0 && receiptDiscrepancies.every((item) =>
                        item.status === "UNDER_REVIEW" && item.investigationReviews?.length > 0
                      );
                      const draft = receiptWriteoffDrafts[claim.id] || {};
                      return (
                        <div className="mt-3 space-y-2 border-t border-rose-200 pt-3">
                          <p className="font-semibold">
                            Admin disposition: approve only after every short-receipt discrepancy has an investigation note. This moves missing units from transit to the manufacturer&apos;s LOST location; no second COGS expense is posted because damaged-return cost was recognized during inspection.
                          </p>
                          <textarea
                            value={draft.notes || ""}
                            onChange={(event) => setReceiptWriteoffDrafts((current) => ({
                              ...current,
                              [claim.id]: { ...current[claim.id], notes: event.target.value },
                            }))}
                            maxLength={2000}
                            rows={2}
                            placeholder="Required final write-off approval reason"
                            className="w-full rounded border border-rose-200 bg-white p-2 text-slate-800"
                          />
                          <textarea
                            value={draft.evidence || ""}
                            onChange={(event) => setReceiptWriteoffDrafts((current) => ({
                              ...current,
                              [claim.id]: { ...current[claim.id], evidence: event.target.value },
                            }))}
                            rows={2}
                            placeholder="Evidence URLs (one per line)"
                            className="w-full rounded border border-rose-200 bg-white p-2 text-slate-800"
                          />
                          <button
                            type="button"
                            onClick={() => approveReceiptWriteOff(claim)}
                            disabled={!allInvestigated || String(draft.notes || "").trim().length < 5 || actionId === claim.id}
                            className="rounded bg-rose-900 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
                          >
                            {actionId === claim.id ? "Approving..." : "Approve and record inventory write-off"}
                          </button>
                          {!allInvestigated && <p className="font-normal">Record an investigation note for each discrepancy before this approval is enabled.</p>}
                        </div>
                      );
                    })()}
                  </div>
                )}

                {claim.status === "MANUFACTURER_RESPONDED" && (
                  <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50/60 p-3">
                    <label className="block text-xs font-semibold text-slate-700">
                      Review reason
                      <textarea value={reason} onChange={(event) => setReviewReasons((current) => ({ ...current, [claim.id]: event.target.value }))} required minLength={5} maxLength={2000} rows={2} className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2" />
                    </label>
                    <div className="flex flex-wrap gap-2">
                      <button type="button" onClick={() => review(claim, "APPROVE")} disabled={actionId === claim.id} className="rounded-lg bg-emerald-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">Approve proposal</button>
                      <button type="button" onClick={() => review(claim, "REJECT")} disabled={actionId === claim.id} className="rounded-lg bg-rose-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">Reject proposal</button>
                    </div>
                  </div>
                )}
                {claim.status === "CREDIT_APPROVED" && (
                  <button type="button" onClick={() => postAction(claim, "execute-credit")} disabled={actionId === claim.id} className="rounded-lg bg-emerald-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                    {actionId === claim.id ? "Posting..." : "Post approved manufacturer credit"}
                  </button>
                )}
                {claim.status === "PHYSICAL_RETURN_REQUIRED" && !claim.stockTransfer && (
                  <button type="button" onClick={() => postAction(claim, "prepare-return")} disabled={actionId === claim.id} className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                    {actionId === claim.id ? "Preparing..." : "Prepare consolidated return"}
                  </button>
                )}
                {claim.status === "PHYSICAL_RETURN_REQUIRED" && shipment?.status === "PREPARING" && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 p-3">
                    <p className="text-xs text-slate-600">Shipment is prepared, not carrier-booked. Confirm only after the external handoff has been arranged.</p>
                    <button type="button" onClick={() => postAction(claim, "dispatch-return")} disabled={actionId === claim.id} className="rounded-lg bg-indigo-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                      {actionId === claim.id ? "Recording..." : "Record physical dispatch"}
                    </button>
                  </div>
                )}
                {claim.status === "REPLACEMENT_APPROVED" && !claim.replacementStockTransfer && (
                  <button type="button" onClick={() => postAction(claim, "prepare-replacement")} disabled={actionId === claim.id} className="rounded-lg bg-emerald-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                    {actionId === claim.id ? "Preparing..." : "Prepare replacement stock transfer"}
                  </button>
                )}
                {claim.status === "REPLACEMENT_APPROVED" && claim.replacementStockTransfer && (
                  <div className="rounded-lg bg-emerald-50 p-3 text-xs text-emerald-950">
                    <p><strong>Replacement transfer:</strong> {claim.replacementStockTransfer.id}</p>
                    <p className="mt-1">Status: {claim.replacementStockTransfer.status}. The manufacturer dispatches good factory stock; the distributor must inspect and receipt it before the claim closes.</p>
                  </div>
                )}
                {claim.status === "REPAIR_APPROVED" && (
                  <p className="flex items-start gap-1 rounded-lg bg-amber-50 p-3 text-xs text-amber-900">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    This approved repair resolution requires separate manufacturer repair and QA follow-up; it does not change stock or create a replacement transfer.
                  </p>
                )}
                {shipment && (
                  <p className="text-[10px] text-slate-500">Transfer {claim.stockTransfer.id} · shipment {shipment.id} · {shipment.status}{shipment.trackingNumber ? ` · ${shipment.trackingNumber}` : ""}</p>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};

ManufacturerDamageClaimsPanel.propTypes = {
  token: PropTypes.string.isRequired,
};

export default ManufacturerDamageClaimsPanel;
