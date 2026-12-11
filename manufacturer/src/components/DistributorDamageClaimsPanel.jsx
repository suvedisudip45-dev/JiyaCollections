import { useCallback, useEffect, useMemo, useState } from "react";
import axios from "axios";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { toast } from "react-toastify";
import { backendUrl, currency } from "../context/ManufacturerContext";

const formatAmount = (value) => value == null
  ? "Cost unavailable"
  : `${currency}${Number(value).toFixed(2)}`;

const DistributorDamageClaimsPanel = ({ token, returnRequests, exchangeRequests }) => {
  const [claims, setClaims] = useState([]);
  const [candidates, setCandidates] = useState([]);
  const [sourceKey, setSourceKey] = useState("");
  const [selectedDiscrepancyIds, setSelectedDiscrepancyIds] = useState([]);
  const [reason, setReason] = useState("");
  const [evidence, setEvidence] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const sources = useMemo(() => [
    ...(returnRequests || [])
      .filter((record) => record.manufacturerId && record.deliveryRoute === "NCM")
      .map((record) => ({
        key: `CUSTOMER_RETURN:${record.id}`,
        id: record.id,
        type: "CUSTOMER_RETURN",
        manufacturerId: record.manufacturerId,
        label: `Return · ${record.customerName || "Customer"} · ${String(record.orderId || record.id).slice(0, 8)}`,
      })),
    ...(exchangeRequests || [])
      .filter((record) => record.manufacturerId && record.deliveryRoute === "NCM")
      .map((record) => ({
        key: `EXCHANGE:${record.id}`,
        id: record.id,
        type: "EXCHANGE",
        manufacturerId: record.manufacturerId,
        label: `Exchange · ${String(record.orderId || record.id).slice(0, 8)}`,
      })),
  ], [returnRequests, exchangeRequests]);
  const selectedSource = sources.find((source) => source.key === sourceKey) || null;

  const fetchClaims = useCallback(async () => {
    const response = await axios.get(`${backendUrl}/api/returns/damage-claims/distributor`, {
      headers: { token },
    });
    return response.data.claims || [];
  }, [token]);

  const loadClaims = useCallback(async () => {
    setClaims(await fetchClaims());
  }, [fetchClaims]);

  const fetchCandidates = useCallback(async () => {
    if (!selectedSource) return [];
    const response = await axios.get(`${backendUrl}/api/returns/damage-claims/distributor/candidates`, {
      headers: { token },
      params: {
        sourceType: selectedSource.type,
        sourceId: selectedSource.id,
        manufacturerId: selectedSource.manufacturerId,
      },
    });
    return response.data.candidates || [];
  }, [selectedSource, token]);

  const loadCandidates = useCallback(async () => {
    if (!selectedSource) return;
    setLoading(true);
    try {
      setCandidates(await fetchCandidates());
      setSelectedDiscrepancyIds([]);
    } catch (error) {
      setCandidates([]);
      toast.error(error.response?.data?.message || "Could not load eligible damaged items.");
    } finally {
      setLoading(false);
    }
  }, [fetchCandidates, selectedSource]);

  useEffect(() => {
    let active = true;
    fetchClaims()
      .then((items) => {
        if (active) setClaims(items);
      })
      .catch((error) => {
        if (active) toast.error(error.response?.data?.message || "Could not load manufacturer damage claims.");
      });
    return () => {
      active = false;
    };
  }, [fetchClaims]);

  useEffect(() => {
    if (!selectedSource) return undefined;
    let active = true;
    fetchCandidates()
      .then((items) => {
        if (active) {
          setCandidates(items);
          setSelectedDiscrepancyIds([]);
        }
      })
      .catch((error) => {
        if (active) {
          setCandidates([]);
          toast.error(error.response?.data?.message || "Could not load eligible damaged items.");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchCandidates, selectedSource]);

  const toggleDiscrepancy = (id) => {
    setSelectedDiscrepancyIds((current) => current.includes(id)
      ? current.filter((value) => value !== id)
      : [...current, id]);
  };

  const submitClaim = async (event) => {
    event.preventDefault();
    if (!selectedSource || !selectedDiscrepancyIds.length || reason.trim().length < 10 || saving) return;
    setSaving(true);
    try {
      await axios.post(`${backendUrl}/api/returns/damage-claims/distributor`, {
        requestKey: crypto.randomUUID(),
        manufacturerId: selectedSource.manufacturerId,
        sourceType: selectedSource.type,
        sourceId: selectedSource.id,
        discrepancyIds: selectedDiscrepancyIds,
        reason: reason.trim(),
        evidence: evidence.split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
      }, { headers: { token } });
      toast.success("Damage claim submitted to the manufacturer.");
      setReason("");
      setEvidence("");
      setSelectedDiscrepancyIds([]);
      await Promise.all([loadClaims(), loadCandidates()]);
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not submit the manufacturer damage claim.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-4 rounded-2xl border border-amber-200 bg-white p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-slate-900">Damaged-item manufacturer claims</h2>
          <p className="mt-1 text-[11px] text-slate-600">
            Damaged stock stays quarantined. Submit only eligible return/exchange discrepancies; Admin reviews the manufacturer&apos;s proposed resolution.
          </p>
        </div>
        <button
          type="button"
          onClick={() => Promise.all([loadClaims(), loadCandidates()]).catch((error) =>
            toast.error(error.response?.data?.message || "Could not refresh damage claims.")
          )}
          aria-label="Refresh damage claims"
          className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-50"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      <form onSubmit={submitClaim} className="space-y-3 rounded-xl bg-amber-50/70 p-3">
        <label className="block text-xs font-semibold text-slate-700">
          Return or exchange
          <select
            value={sourceKey}
            onChange={(event) => {
              setSourceKey(event.target.value);
              setCandidates([]);
              setSelectedDiscrepancyIds([]);
              setLoading(Boolean(event.target.value));
            }}
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2"
          >
            <option value="">Select an inspected return or exchange</option>
            {sources.map((source) => (
              <option key={source.key} value={source.key}>{source.label}</option>
            ))}
          </select>
        </label>

        {selectedSource && (
          <div className="space-y-2">
            <p className="text-[11px] font-semibold text-slate-700">Eligible damaged discrepancies</p>
            {loading ? (
              <p className="text-xs text-slate-500">Loading eligible items...</p>
            ) : candidates.length === 0 ? (
              <p className="text-xs text-slate-500">No open, unclaimed damaged discrepancies are available for this source.</p>
            ) : candidates.map((candidate) => (
              <label key={candidate.id} className="flex items-start gap-2 rounded-lg border border-amber-100 bg-white p-2 text-xs">
                <input
                  type="checkbox"
                  checked={selectedDiscrepancyIds.includes(candidate.id)}
                  disabled={candidate.unitCost == null}
                  onChange={() => toggleDiscrepancy(candidate.id)}
                  className="mt-0.5"
                />
                <span className="min-w-0 flex-1">
                  <span className="font-semibold text-slate-800">
                    {candidate.inventorySku?.product?.name || "Product"} · {candidate.inventorySku?.size || "—"} / {candidate.inventorySku?.color || "—"} × {candidate.quantity}
                  </span>
                  <span className="block text-slate-500">
                    {candidate.discrepancyType} · {formatAmount(candidate.unitCost)} per unit · claim {formatAmount(candidate.claimAmount)}
                  </span>
                  {candidate.details && <span className="block text-slate-500">{candidate.details}</span>}
                  {candidate.unitCost == null && (
                    <span className="mt-1 flex items-center gap-1 text-rose-700">
                      <AlertTriangle className="h-3 w-3" /> Manufacturer cost missing; contact Admin before submitting.
                    </span>
                  )}
                </span>
              </label>
            ))}
          </div>
        )}

        <label className="block text-xs font-semibold text-slate-700">
          Claim reason
          <textarea
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
            minLength={10}
            maxLength={2000}
            rows={2}
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2"
            placeholder="Describe the verified manufacturing defect."
          />
        </label>
        <label className="block text-xs font-semibold text-slate-700">
          Evidence references (one per line)
          <textarea
            value={evidence}
            onChange={(event) => setEvidence(event.target.value)}
            rows={2}
            className="mt-1 w-full rounded-lg border border-slate-200 bg-white p-2"
            placeholder="Image or document URL"
          />
        </label>
        <button
          type="submit"
          disabled={!selectedSource || selectedDiscrepancyIds.length === 0 || reason.trim().length < 10 || saving}
          className="rounded-lg bg-amber-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
        >
          {saving ? "Submitting..." : `Submit claim${selectedDiscrepancyIds.length ? ` (${selectedDiscrepancyIds.length})` : ""}`}
        </button>
      </form>

      <div className="space-y-2">
        <h3 className="text-xs font-bold uppercase tracking-wide text-slate-600">Claim history</h3>
        {claims.length === 0 ? (
          <p className="text-xs text-slate-500">No manufacturer damage claims yet.</p>
        ) : claims.map((claim) => (
          <article key={claim.id} className="rounded-xl border border-slate-200 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-bold text-slate-900">
                {claim.exchangeRequestId ? "Exchange" : "Return"} · {claim.manufacturer?.name || "Manufacturer"} · {formatAmount(claim.totalClaimAmount)}
              </p>
              <span className="rounded-full bg-slate-100 px-2 py-1 font-bold text-slate-700">{claim.status}</span>
            </div>
            <p className="mt-1 text-slate-600">{claim.reason}</p>
            <p className="mt-1 text-slate-500">
              {(claim.lines || []).map((line) => `${line.inventorySku?.size || "—"}/${line.inventorySku?.color || "—"} ×${line.quantity} · ${line.damageType}`).join(" | ")}
            </p>
            {claim.manufacturerDecision && <p className="mt-1 text-slate-700">Manufacturer: {claim.manufacturerDecision} {claim.resolutionType ? `(${claim.resolutionType})` : ""}</p>}
            {claim.manufacturerEvidence?.length > 0 && (
              <p className="mt-1 text-slate-500">Manufacturer evidence: {claim.manufacturerEvidence.join(", ")}</p>
            )}
            {claim.adminDecision && <p className="mt-1 text-slate-700">Admin: {claim.adminDecision}</p>}
            {claim.receiptReconciliationDecision && (
              <p className="mt-1 text-slate-700">
                Admin short-receipt disposition: {claim.receiptReconciliationDecision} · {claim.receiptReconciliationNotes}
              </p>
            )}
            {claim.stockTransfer?.shipments?.map((shipment) => (
              <p key={shipment.id} className="mt-1 text-slate-500">
                Consolidated return shipment {shipment.id} · {shipment.status}
                {shipment.trackingNumber ? ` · ${shipment.trackingNumber}` : ""}
              </p>
            ))}
            {claim.manufacturerReceiptLines?.map((receiptLine) => {
              const transferLine = claim.stockTransfer?.lines?.find((line) => line.id === receiptLine.stockTransferLineId);
              return (
                <p key={receiptLine.stockTransferLineId} className="mt-1 text-slate-600">
                  Manufacturer receipt · {transferLine?.inventorySku?.size || "—"} / {transferLine?.inventorySku?.color || "—"} · received {receiptLine.receivedQuantity}, short {receiptLine.missingQuantity}
                </p>
              );
            })}
          </article>
        ))}
      </div>
    </section>
  );
};

export default DistributorDamageClaimsPanel;
