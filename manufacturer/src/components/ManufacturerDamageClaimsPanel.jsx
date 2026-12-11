import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { toast } from "react-toastify";
import { backendUrl, currency, useManufacturer } from "../context/ManufacturerContext";

const ManufacturerDamageClaimsPanel = () => {
  const { token } = useManufacturer();
  const [claims, setClaims] = useState([]);
  const [responses, setResponses] = useState({});
  const [receipts, setReceipts] = useState({});
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState(null);

  const fetchClaims = useCallback(async () => {
    const response = await axios.get(`${backendUrl}/api/returns/damage-claims/manufacturer`, {
      headers: { token },
    });
    return response.data.claims || [];
  }, [token]);

  const loadClaims = useCallback(async () => {
    setLoading(true);
    try {
      setClaims(await fetchClaims());
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not load distributor damage claims.");
    } finally {
      setLoading(false);
    }
  }, [fetchClaims]);

  useEffect(() => {
    let active = true;
    fetchClaims()
      .then((items) => {
        if (active) setClaims(items);
      })
      .catch((error) => {
        if (active) toast.error(error.response?.data?.message || "Could not load distributor damage claims.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchClaims]);

  const updateForm = (claimId, patch) => {
    setResponses((current) => ({
      ...current,
      [claimId]: {
        resolutionType: "CREDIT",
        decision: "",
        evidence: "",
        ...current[claimId],
        ...patch,
      },
    }));
  };

  const submitResponse = async (claim) => {
    const form = responses[claim.id] || {};
    if (!form.decision?.trim() || savingId) return;
    setSavingId(claim.id);
    try {
      await axios.post(`${backendUrl}/api/returns/damage-claims/manufacturer/${claim.id}/respond`, {
        resolutionType: form.resolutionType || "CREDIT",
        decision: form.decision.trim(),
        evidence: String(form.evidence || "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
      }, { headers: { token } });
      toast.success("Resolution proposal sent to Admin for review.");
      await loadClaims();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not submit the manufacturer resolution.");
    } finally {
      setSavingId(null);
    }
  };

  const receiveReturn = async (claim) => {
    const form = receipts[claim.id] || {};
    if (!form.confirmed || savingId) return;
    setSavingId(claim.id);
    try {
      const response = await axios.post(`${backendUrl}/api/returns/damage-claims/manufacturer/${claim.id}/receive-return`, {
        requestKey: `MANUFACTURER_DAMAGE_RETURN_RECEIPT:${claim.id}`,
        receivedLines: (claim.stockTransfer?.lines || []).map((line) => ({
          inventorySkuId: line.inventorySkuId,
          quantity: Number(form.receivedQuantities?.[line.inventorySkuId] ?? line.approvedQuantity),
        })),
        notes: form.notes || "",
        evidence: String(form.evidence || "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
      }, { headers: { token } });
      toast[response.data.claim?.status === "RECEIPT_EXCEPTION" ? "info" : "success"](
        response.data.claim?.status === "RECEIPT_EXCEPTION"
          ? "Short receipt recorded. The missing units remain in transit for Admin reconciliation."
          : "Damaged return received into manufacturer quarantine; claim closed.",
      );
      await loadClaims();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not record manufacturer receipt.");
    } finally {
      setSavingId(null);
    }
  };

  return (
    <section className="space-y-4 rounded-2xl border border-amber-200 bg-white p-5 shadow-xs">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-[10px] uppercase tracking-[0.18em] text-amber-800">Distributor quality claims</p>
          <h2 className="mt-1 text-base font-black text-slate-900">Damaged-item claims</h2>
          <p className="mt-1 text-xs text-slate-600">Propose a resolution for verified damaged return/exchange items. Admin approval is required before credit or physical return.</p>
        </div>
        <button type="button" onClick={loadClaims} aria-label="Refresh manufacturer damage claims" className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-50">
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>
      {loading ? (
        <p className="text-xs text-slate-500">Loading claims...</p>
      ) : claims.length === 0 ? (
        <p className="rounded-xl bg-slate-50 p-4 text-xs text-slate-500">No distributor damage claims are waiting.</p>
      ) : (
        <div className="space-y-3">
          {claims.map((claim) => {
            const form = responses[claim.id] || {};
            const canRespond = claim.status === "SUBMITTED";
            return (
              <article key={claim.id} className="space-y-3 rounded-xl border border-slate-200 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-bold text-slate-900">
                      {claim.customerReturnId ? "Customer return" : "Exchange"} · {claim.distributor?.name || "Distributor"}
                    </p>
                    <p className="mt-1 text-xs text-slate-600">{claim.reason}</p>
                  </div>
                  <div className="text-right">
                    <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[10px] font-bold text-slate-700">{claim.status}</span>
                    <p className="mt-2 text-xs font-bold text-slate-900">{currency}{Number(claim.totalClaimAmount || 0).toFixed(2)}</p>
                  </div>
                </div>
                <div className="divide-y divide-slate-100 rounded-lg bg-slate-50 px-3">
                  {(claim.lines || []).map((line) => (
                    <div key={line.id} className="py-2 text-xs">
                      <p className="font-semibold text-slate-800">
                        {line.inventorySku?.size || "—"} / {line.inventorySku?.color || "—"} × {line.quantity} · {line.damageType}
                      </p>
                      <p className="text-slate-500">Cost snapshot: {currency}{Number(line.unitCost).toFixed(2)} per unit · {currency}{Number(line.claimAmount).toFixed(2)} total</p>
                      {line.discrepancy?.details && <p className="mt-1 text-slate-600">{line.discrepancy.details}</p>}
                    </div>
                  ))}
                </div>
                {claim.evidence?.length > 0 && (
                  <div className="text-xs text-slate-600">
                    <p className="font-semibold">Distributor evidence</p>
                    {claim.evidence.map((item) => <a key={item} className="mr-3 block break-all text-blue-700 underline" href={item} target="_blank" rel="noreferrer">{item}</a>)}
                  </div>
                )}
                {canRespond ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <label className="text-xs font-semibold text-slate-700">
                      Proposed resolution
                      <select value={form.resolutionType || "CREDIT"} onChange={(event) => updateForm(claim.id, { resolutionType: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2">
                        <option value="CREDIT">Credit</option>
                        <option value="REPLACEMENT">Replacement</option>
                        <option value="REPAIR">Repair</option>
                        <option value="PHYSICAL_RETURN">Consolidated physical return</option>
                      </select>
                    </label>
                    <label className="text-xs font-semibold text-slate-700">
                      Decision and supporting notes
                      <textarea required minLength={5} maxLength={2000} value={form.decision || ""} onChange={(event) => updateForm(claim.id, { decision: event.target.value })} rows={2} className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2" />
                    </label>
                    <label className="text-xs font-semibold text-slate-700 sm:col-span-2">
                      Evidence URLs (one per line)
                      <textarea value={form.evidence || ""} onChange={(event) => updateForm(claim.id, { evidence: event.target.value })} rows={2} className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2" />
                    </label>
                    <div className="flex items-center justify-between gap-2 sm:col-span-2">
                      <p className="flex items-center gap-1 text-[10px] text-amber-800"><AlertTriangle className="h-3 w-3" />This proposal is not final until Admin reviews it.</p>
                      <button type="button" onClick={() => submitResponse(claim)} disabled={!form.decision?.trim() || savingId === claim.id} className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                        {savingId === claim.id ? "Submitting..." : "Send proposal to Admin"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-1 text-xs text-slate-600">
                    {claim.manufacturerDecision && <p><strong>Manufacturer:</strong> {claim.manufacturerDecision} ({claim.resolutionType})</p>}
                    {claim.manufacturerEvidence?.map((item) => <a key={item} className="block break-all text-blue-700 underline" href={item} target="_blank" rel="noreferrer">{item}</a>)}
                    {claim.adminDecision && <p><strong>Admin review:</strong> {claim.adminDecision}</p>}
                    {claim.receiptReconciliationDecision && (
                      <p><strong>Admin short-receipt disposition:</strong> {claim.receiptReconciliationDecision} · {claim.receiptReconciliationNotes}</p>
                    )}
                    {claim.manufacturerReceivedAt && (
                      <p><strong>Received into damaged quarantine:</strong> {claim.manufacturerReceiptQuantity} units · {new Date(claim.manufacturerReceivedAt).toLocaleString()}</p>
                    )}
                    {claim.manufacturerReceiptLines?.map((receiptLine) => {
                      const transferLine = claim.stockTransfer?.lines?.find((line) => line.id === receiptLine.stockTransferLineId);
                      return (
                        <p key={receiptLine.stockTransferLineId}>
                          {transferLine?.inventorySku?.size || "—"} / {transferLine?.inventorySku?.color || "—"} · received {receiptLine.receivedQuantity}, short {receiptLine.missingQuantity}
                        </p>
                      );
                    })}
                    {claim.manufacturerReceiptNotes && <p><strong>Receipt notes:</strong> {claim.manufacturerReceiptNotes}</p>}
                    {claim.manufacturerReceiptEvidence?.map((item) => <a key={item} className="block break-all text-blue-700 underline" href={item} target="_blank" rel="noreferrer">{item}</a>)}
                  </div>
                )}
                {claim.status === "RECEIPT_EXCEPTION" && (
                  <p className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900">
                    The shipment has a short-receipt discrepancy. Unreceived units remain in transit and the claim stays open for Admin reconciliation.
                  </p>
                )}
                {claim.status === "SHIPPED" && (
                  <div className="space-y-2 rounded-lg border border-indigo-200 bg-indigo-50/60 p-3">
                    <p className="text-xs font-semibold text-indigo-950">
                      Enter the physical count for each SKU. Received units move to the manufacturer&apos;s DAMAGED location; any short count is recorded as an open in-transit discrepancy.
                    </p>
                    <div className="space-y-2">
                      {(claim.stockTransfer?.lines || []).map((line) => (
                        <label key={line.id} className="flex items-center justify-between gap-3 rounded-lg bg-white p-2 text-xs text-slate-700">
                          <span>{line.inventorySku?.size || "—"} / {line.inventorySku?.color || "—"} · expected {line.approvedQuantity}</span>
                          <input
                            type="number"
                            min="0"
                            max={line.approvedQuantity}
                            step="1"
                            required
                            value={receipts[claim.id]?.receivedQuantities?.[line.inventorySkuId] ?? line.approvedQuantity}
                            onChange={(event) => setReceipts((current) => ({
                              ...current,
                              [claim.id]: {
                                ...current[claim.id],
                                receivedQuantities: {
                                  ...current[claim.id]?.receivedQuantities,
                                  [line.inventorySkuId]: event.target.value,
                                },
                              },
                            }))}
                            className="w-24 rounded border border-slate-200 p-1.5"
                          />
                        </label>
                      ))}
                    </div>
                    <label className="block text-xs font-semibold text-slate-700">
                      Receipt notes
                      <textarea value={receipts[claim.id]?.notes || ""} onChange={(event) => setReceipts((current) => ({ ...current, [claim.id]: { ...current[claim.id], notes: event.target.value } }))} maxLength={2000} rows={2} className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2" />
                    </label>
                    <label className="block text-xs font-semibold text-slate-700">
                      Receipt evidence URLs (one per line)
                      <textarea value={receipts[claim.id]?.evidence || ""} onChange={(event) => setReceipts((current) => ({ ...current, [claim.id]: { ...current[claim.id], evidence: event.target.value } }))} rows={2} className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2" />
                    </label>
                    <label className="flex items-start gap-2 text-xs text-slate-700">
                      <input type="checkbox" checked={Boolean(receipts[claim.id]?.confirmed)} onChange={(event) => setReceipts((current) => ({ ...current, [claim.id]: { ...current[claim.id], confirmed: event.target.checked } }))} className="mt-0.5" />
                      I physically counted the shipment; any quantity below the expected count is genuinely unreceived.
                    </label>
                    <button type="button" onClick={() => receiveReturn(claim)} disabled={!receipts[claim.id]?.confirmed || savingId === claim.id || !claim.stockTransfer?.lines?.length} className="rounded-lg bg-indigo-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                      {savingId === claim.id ? "Recording receipt..." : "Confirm receipt into damaged quarantine"}
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};

export default ManufacturerDamageClaimsPanel;
