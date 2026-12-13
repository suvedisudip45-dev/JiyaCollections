/* eslint-disable react/prop-types */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import axios from "axios";
import { toast } from "react-toastify";
import { backendUrl } from "../App";
import Pagination from "../components/Pagination";
import { Pencil } from "lucide-react";

const TRANSFER_PAGE_SIZE = 10;

const hasNcmOrderId = (value) =>
  /^\d+$/.test(String(value ?? "")) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
const requestKey = () => globalThis.crypto?.randomUUID?.() || `transfer-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const StockTransfers = ({ token }) => {
  const { transferId } = useParams();
  const [transfers, setTransfers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState("");
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState(null);
  const [approvals, setApprovals] = useState({});
  const [notes, setNotes] = useState({});
  const [bookingResolution, setBookingResolution] = useState({});
  const [correctionDraft, setCorrectionDraft] = useState({});
  const [editingTransferId, setEditingTransferId] = useState("");
  const [editLines, setEditLines] = useState([]);
  const [editCatalog, setEditCatalog] = useState([]);
  const [ncmBranches, setNcmBranches] = useState([]);
  const [shipmentMode, setShipmentMode] = useState("MANUAL");
  const [shipmentDraft, setShipmentDraft] = useState({
    deliveryPartner: "",
    deliveryContactPhone: "",
    trackingNumber: "",
    freightCharge: "",
    originBranch: "",
    packageType: "Box",
    productType: "Clothing",
    productDescription: "Clothing goods",
    packageWeight: "",
    packageDimensions: "",
    deliveryInstruction: "",
    isFragile: false,
    packagingNotes: "",
  });
  const [shipmentQuantities, setShipmentQuantities] = useState({});
  const shipmentIdempotencyKeys = useRef({});

  const loadTransfers = useCallback(async () => {
    setLoading(true);
    try {
      const params = {
        page: transferId ? 1 : page,
        limit: transferId ? 1 : TRANSFER_PAGE_SIZE,
        ...(transferId ? { transferId } : filter === "NCM" ? { bookingMode: "NCM" } : filter ? { status: filter } : {}),
      };
      const response = await axios.get(`${backendUrl}/api/stock-transfers/admin`, { headers: { token }, params });
      const rows = response.data.transfers || [];
      setTransfers(rows);
      setPagination(response.data.pagination || null);
      setApprovals((current) => {
        const next = { ...current };
        for (const transfer of rows) {
          if (!next[transfer.id]) {
            next[transfer.id] = Object.fromEntries(transfer.lines.map((line) => [line.id, line.approvedQuantity ?? line.requestedQuantity]));
          }
        }
        return next;
      });
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not load stock transfers.");
    } finally {
      setLoading(false);
    }
  }, [filter, page, token, transferId]);

  useEffect(() => {
    loadTransfers();
  }, [loadTransfers]);

  useEffect(() => {
    const transfer = transfers.find((item) => item.id === transferId);
    if (transfer?.transferKind !== "ADMIN_TO_DISTRIBUTOR" || ncmBranches.length) return;
    axios.get(`${backendUrl}/api/stock-transfers/admin/ncm-branches`, { headers: { token } })
      .then(({ data }) => setNcmBranches(data.branches || []))
      .catch((error) => toast.error(error.response?.data?.message || "Could not load active NCM branches."));
  }, [ncmBranches.length, token, transferId, transfers]);

  const review = async (transfer, status) => {
    setSavingId(transfer.id);
    try {
      await axios.patch(`${backendUrl}/api/stock-transfers/admin/${transfer.id}/review`, {
        status,
        adminNote: notes[transfer.id] || "",
        lines: status === "APPROVED"
          ? transfer.lines.map((line) => ({ lineId: line.id, approvedQuantity: Number(approvals[transfer.id]?.[line.id] ?? line.requestedQuantity) }))
          : undefined,
      }, { headers: { token } });
      toast.success(status === "APPROVED" ? "Distributor demand approved." : "Transfer request rejected.");
      await loadTransfers();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not review the transfer.");
    } finally {
      setSavingId("");
    }
  };

  const resolveNcm = async (shipment, outcome) => {
    const draft = bookingResolution[shipment.id] || {};
    if (outcome === "BOOKED" && !String(draft.externalReference || "").trim()) {
      toast.error("Enter the NCM order reference confirmed in the carrier portal.");
      return;
    }
    setSavingId(shipment.id);
    try {
      await axios.patch(`${backendUrl}/api/stock-transfers/admin/shipments/${shipment.id}/ncm-resolution`, {
        outcome,
        externalReference: draft.externalReference,
        trackingNumber: draft.trackingNumber,
        freightCharge: draft.freightCharge || shipment.freightCharge,
      }, { headers: { token } });
      toast.success(outcome === "BOOKED" ? "Confirmed NCM booking. Goods remain reserved until pickup is confirmed." : "Confirmed no NCM booking; reservations released.");
      await loadTransfers();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not reconcile the NCM booking.");
    } finally {
      setSavingId("");
    }
  };

  const refreshNcmStatus = async (shipment) => {
    setSavingId(shipment.id);
    try {
      await axios.post(
        `${backendUrl}/api/stock-transfers/admin/shipments/${shipment.id}/ncm-sync`,
        {},
        { headers: { token } },
      );
      toast.success("NCM carrier status reconciled.");
      await loadTransfers();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not reconcile NCM tracking.");
    } finally {
      setSavingId("");
    }
  };

  const openReceiptCorrection = (shipment, receipt) => {
    setCorrectionDraft((current) => ({
      ...current,
      [receipt.id]: {
        idempotencyKey: current[receipt.id]?.idempotencyKey || requestKey(),
        reason: "",
        evidence: "",
        lines: Object.fromEntries((receipt.lines || []).map((line) => [line.shipmentLineId, {
          goodQuantity: line.goodQuantity,
          damagedQuantity: line.damagedQuantity,
          missingQuantity: line.missingQuantity,
          putAwayQuantity: line.putAwayQuantity,
          damageType: line.damageType || "DELIVERY_DAMAGE",
        }])),
      },
    }));
  };

  const updateCorrectionLine = (receiptId, shipmentLineId, field, value) => {
    setCorrectionDraft((current) => ({
      ...current,
      [receiptId]: {
        ...current[receiptId],
        lines: {
          ...current[receiptId].lines,
          [shipmentLineId]: {
            ...current[receiptId].lines[shipmentLineId],
            [field]: value,
          },
        },
      },
    }));
  };

  const submitReceiptCorrection = async (shipment, receipt) => {
    const draft = correctionDraft[receipt.id];
    if (!draft) return;
    const reason = draft.reason.trim();
    if (reason.length < 3) {
      toast.error("Add a correction reason of at least 3 characters.");
      return;
    }
    const evidence = draft.evidence.trim() ? [draft.evidence.trim()] : [];
    const lines = (receipt.lines || []).map((line) => {
      const corrected = draft.lines[line.shipmentLineId];
      return {
        shipmentLineId: line.shipmentLineId,
        goodQuantity: Number(corrected?.goodQuantity || 0),
        damagedQuantity: Number(corrected?.damagedQuantity || 0),
        missingQuantity: Number(corrected?.missingQuantity || 0),
        putAwayQuantity: Number(corrected?.putAwayQuantity || 0),
        damageType: Number(corrected?.damagedQuantity || 0) > 0
          ? corrected.damageType
          : null,
      };
    });
    setSavingId(receipt.id);
    try {
      await axios.post(
        `${backendUrl}/api/stock-transfers/admin/shipments/${shipment.id}/receipts/${receipt.id}/correct`,
        { reason, evidence, lines },
        { headers: { token, "Idempotency-Key": draft.idempotencyKey } },
      );
      toast.success("Stock-transfer receipt corrected.");
      setCorrectionDraft((current) => {
        const next = { ...current };
        delete next[receipt.id];
        return next;
      });
      await loadTransfers();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not correct the stock-transfer receipt.");
    } finally {
      setSavingId("");
    }
  };

  const updateShipmentDraft = (field, value) => setShipmentDraft((current) => ({ ...current, [field]: value }));

  const dispatchAdminTransfer = async (transfer) => {
    const lines = transfer.lines.map((line) => ({
      lineId: line.id,
      quantity: Number(shipmentQuantities[line.id] ?? Math.max(
        0,
        Number(line.approvedQuantity || 0) - Number(line.dispatchedQuantity || 0) - Number(line.reservedShipmentQuantity || 0),
      )),
    })).filter((line) => Number.isSafeInteger(line.quantity) && line.quantity > 0);
    if (!lines.length) {
      toast.error("Enter at least one approved quantity to dispatch.");
      return;
    }

    const isNcm = shipmentMode === "NCM";
    if (isNcm && (!shipmentDraft.originBranch || !shipmentDraft.packageType || !shipmentDraft.productType ||
      !shipmentDraft.productDescription.trim() || !shipmentDraft.packageDimensions.trim() ||
      !Number.isFinite(Number(shipmentDraft.packageWeight)) || Number(shipmentDraft.packageWeight) < 0.1)) {
      toast.error("Select an NCM origin branch and complete the package type, contents, weight, and dimensions.");
      return;
    }
    if (!isNcm && (!shipmentDraft.deliveryPartner.trim() || !shipmentDraft.deliveryContactPhone.trim() ||
      !Number.isFinite(Number(shipmentDraft.freightCharge)) || Number(shipmentDraft.freightCharge) <= 0)) {
      toast.error("Enter a local carrier, carrier contact phone, and positive freight charge.");
      return;
    }

    setSavingId(transfer.id);
    try {
      const url = isNcm
        ? `${backendUrl}/api/stock-transfers/admin/${transfer.id}/ncm-booking`
        : `${backendUrl}/api/stock-transfers/admin/${transfer.id}/dispatch`;
      const payload = {
        lines,
        ...(isNcm ? {
          originBranch: shipmentDraft.originBranch,
          packageDetails: {
            packageType: shipmentDraft.packageType,
            productType: shipmentDraft.productType,
            productDescription: shipmentDraft.productDescription,
            packageWeight: Number(shipmentDraft.packageWeight),
            packageDimensions: shipmentDraft.packageDimensions,
            deliveryInstruction: shipmentDraft.deliveryInstruction,
            isFragile: shipmentDraft.isFragile,
            packagingNotes: shipmentDraft.packagingNotes,
          },
        } : {
          deliveryPartner: shipmentDraft.deliveryPartner,
          deliveryContactPhone: shipmentDraft.deliveryContactPhone,
          trackingNumber: shipmentDraft.trackingNumber,
          freightCharge: shipmentDraft.freightCharge,
        }),
      };
      const requestFingerprint = `${transfer.id}:${JSON.stringify(payload)}`;
      if (!shipmentIdempotencyKeys.current[requestFingerprint]) {
        shipmentIdempotencyKeys.current[requestFingerprint] = requestKey();
      }
      const response = await axios.post(url, payload, {
        headers: { token, "Idempotency-Key": shipmentIdempotencyKeys.current[requestFingerprint] },
      });
      toast.success(response.data?.bookingPending
        ? "NCM booking is pending reconciliation; stock remains reserved."
        : isNcm ? "NCM booking created; stock remains reserved until pickup is confirmed." : "Goods dispatched and local freight payable recorded.");
      setShipmentQuantities({});
      delete shipmentIdempotencyKeys.current[requestFingerprint];
      await loadTransfers();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not dispatch Admin Hub goods.");
      await loadTransfers();
    } finally {
      setSavingId("");
    }
  };

  const updateResolution = (shipmentId, field, value) => setBookingResolution((current) => ({
    ...current,
    [shipmentId]: { ...(current[shipmentId] || {}), [field]: value },
  }));

  const canEditTransfer = (transfer) => (
    ["PENDING_ADMIN_APPROVAL", "APPROVED"].includes(transfer.status) &&
    ![
      transfer.availabilityPassed,
      transfer.qualityPassed,
      transfer.colorPassed,
      transfer.sizePassed,
      transfer.packagingPassed,
    ].every((value) => value === true) &&
    !(transfer.shipments || []).length &&
    !(transfer.lines || []).some((line) => line.dispatchedQuantity > 0 || line.reservedShipmentQuantity > 0)
  );

  const beginEdit = async (transfer) => {
    setEditingTransferId(transfer.id);
    setEditLines(transfer.lines.map((line) => ({
      inventorySkuId: line.inventorySkuId,
      quantity: String(line.requestedQuantity),
    })));
    try {
      const response = await axios.get(`${backendUrl}/api/stock-transfers/admin/catalog`, {
        headers: { token },
        params: { manufacturerId: transfer.transferKind === "ADMIN_TO_DISTRIBUTOR" ? "ADMIN_HUB" : transfer.manufacturerId },
      });
      setEditCatalog(response.data.skus || []);
    } catch (error) {
      setEditingTransferId("");
      toast.error(error.response?.data?.message || "Could not load factory SKUs for editing.");
    }
  };

  const saveEdit = async (transfer) => {
    const lines = editLines
      .filter((line) => line.inventorySkuId && Number(line.quantity) > 0)
      .map((line) => ({ inventorySkuId: line.inventorySkuId, quantity: Number(line.quantity) }));
    if (!lines.length || lines.some((line) => !Number.isSafeInteger(line.quantity))) {
      toast.error("Keep at least one product SKU with a positive whole-number quantity.");
      return;
    }
    setSavingId(transfer.id);
    try {
      const response = await axios.patch(
        `${backendUrl}/api/stock-transfers/admin/${transfer.id}`,
        { lines, adminNote: notes[transfer.id] || "" },
        { headers: { token } },
      );
      toast.success(response.data.message || "Stock request updated.");
      setEditingTransferId("");
      setApprovals((current) => {
        const next = { ...current };
        delete next[transfer.id];
        return next;
      });
      await loadTransfers();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not update the stock request.");
    } finally {
      setSavingId("");
    }
  };

  return (
    <section className="space-y-5">
      <header className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">{transferId ? "Stock Transfer Details" : "Distributor stock requests"}</h1>
            <p className="mt-1 text-sm text-slate-500">Review distributor requests, adjust approved quantities, and dispatch Admin Hub goods with local logistics or NCM.</p>
          </div>
          {transferId ? (
            <Link to="/stock-transfers" className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50">Back to transfers</Link>
          ) : <label className="text-sm text-slate-600">
            Status
            <select value={filter} onChange={(event) => { setFilter(event.target.value); setPage(1); }} className="ml-2 rounded-lg border border-slate-300 px-3 py-2">
              <option value="">All statuses</option>
              <option value="NCM">NCM shipments (all statuses)</option>
              {["PENDING_ADMIN_APPROVAL", "APPROVED", "REJECTED", "IN_TRANSIT", "PARTIALLY_RECEIVED", "RECEIVED", "DISCREPANCY", "CANCELLED"].map((status) => <option key={status} value={status}>{status.replaceAll("_", " ")}</option>)}
            </select>
          </label>}
        </div>
      </header>

      {loading ? <div className="rounded-xl bg-white p-6 text-sm text-slate-500">Loading transfers…</div> : transfers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-6 text-sm text-slate-500">No transfers match this status.</div>
      ) : (
        <div className="space-y-4">
          {!transferId && <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Transfer / Date</th>
                  <th className="px-4 py-3">Source → Distributor</th>
                  <th className="px-4 py-3">Products / Units</th>
                  <th className="px-4 py-3">Shipments</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {transfers.map((transfer) => {
                  const productNames = [...new Set((transfer.lines || []).map((line) => line.inventorySku?.product?.name).filter(Boolean))];
                  const units = (transfer.lines || []).reduce((sum, line) => sum + Number(line.requestedQuantity || 0), 0);
                  return (
                    <tr key={transfer.id} className="hover:bg-slate-50/80">
                      <td className="px-4 py-3">
                        <p className="font-mono font-semibold">{transfer.id.slice(-8)}</p>
                        <p className="mt-1 text-[10px] text-slate-500">{transfer.requestedAt ? new Date(transfer.requestedAt).toLocaleDateString() : "Date unavailable"}</p>
                      </td>
                      <td className="px-4 py-3">{transfer.transferKind === "ADMIN_TO_DISTRIBUTOR" ? "Admin Hub" : transfer.manufacturer?.name || "Manufacturer"} → {transfer.distributor?.name || "Distributor"}</td>
                      <td className="px-4 py-3">
                        {productNames.slice(0, 2).join(", ") || "No products"}
                        {productNames.length > 2 ? ` +${productNames.length - 2} more` : ""}
                        <span className="ml-1 text-xs text-slate-500">({units} requested)</span>
                      </td>
                      <td className="px-4 py-3">{transfer.shipments?.length || 0}</td>
                      <td className="px-4 py-3"><span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700">{transfer.status.replaceAll("_", " ")}</span></td>
                      <td className="px-4 py-3 text-right">
                        <Link to={`/stock-transfers/${transfer.id}`} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold hover:bg-slate-50">
                          View / Proceed
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>}
          {!transferId && <Pagination
            page={pagination?.page || page}
            totalPages={pagination?.totalPages || 1}
            total={pagination?.total || transfers.length}
            limit={pagination?.limit || TRANSFER_PAGE_SIZE}
            loading={loading}
            onPageChange={setPage}
          />}
          {transfers.map((transfer) => transferId === transfer.id && (
        <article key={transfer.id} className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-semibold text-slate-900">{transfer.transferKind === "ADMIN_TO_DISTRIBUTOR" ? "Admin Hub" : transfer.manufacturer?.name || "Manufacturer"} → {transfer.distributor?.name || "Distributor"}</h2>
              <p className="mt-1 text-xs text-slate-500">Transfer {transfer.id} · requested {new Date(transfer.requestedAt).toLocaleString()}</p>
              <p className="mt-1 text-xs text-slate-600">
                NCM route: {transfer.transferKind === "ADMIN_TO_DISTRIBUTOR" ? "Select per shipment" : transfer.manufacturer?.ncmPickupBranch || "No origin branch"} → {transfer.distributor?.ncmPickupBranch || "No destination branch"}
                {" · Branch status: "}
                {transfer.manufacturer?.pickupBranchStatus || "UNVERIFIED"} / {transfer.distributor?.pickupBranchStatus || "UNVERIFIED"}
              </p>
            </div>
            <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700">{transfer.status.replaceAll("_", " ")}</span>
          </div>

          {canEditTransfer(transfer) && (
            <section className="mt-4 rounded-lg border border-indigo-200 bg-indigo-50/50 p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-indigo-950">Edit distributor demand</h3>
                  <p className="mt-1 text-xs text-indigo-800">Changes reset preparation checks and return the request to Admin review.</p>
                </div>
                {editingTransferId !== transfer.id && (
                  <button type="button" onClick={() => beginEdit(transfer)} className="inline-flex items-center gap-1 rounded-lg border border-indigo-300 bg-white px-3 py-1.5 text-xs font-semibold text-indigo-900">
                    <Pencil size={13} /> Edit request
                  </button>
                )}
              </div>
              {editingTransferId === transfer.id && (
                <div className="mt-3 space-y-3">
                  <div className="space-y-2">
                    {editLines.map((line, index) => {
                      const originalSku = transfer.lines.find((item) => item.inventorySkuId === line.inventorySkuId)?.inventorySku;
                      const originalOption = originalSku && !editCatalog.some((sku) => sku.inventorySkuId === line.inventorySkuId)
                        ? [{ inventorySkuId: line.inventorySkuId, productName: originalSku.product.name, size: originalSku.size, color: originalSku.color, availableQuantity: 0 }]
                        : [];
                      return <div key={`${line.inventorySkuId}-${index}`} className="flex flex-wrap gap-2">
                        <select value={line.inventorySkuId} onChange={(event) => setEditLines((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, inventorySkuId: event.target.value } : item))} className="min-w-48 flex-1 rounded-lg border border-indigo-200 bg-white px-2 py-2 text-xs">
                          <option value="">Select product variant</option>
                          {[...originalOption, ...editCatalog].map((sku) => <option key={sku.inventorySkuId} value={sku.inventorySkuId}>{sku.productName} · {sku.size} / {sku.color} (Available: {sku.availableQuantity})</option>)}
                        </select>
                        <input type="number" min="0" step="1" value={line.quantity} onChange={(event) => setEditLines((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, quantity: event.target.value } : item))} aria-label="Requested product quantity" className="w-24 rounded border border-indigo-200 px-2 py-1.5 text-center" />
                        <button type="button" disabled={editLines.length === 1} onClick={() => setEditLines((current) => current.filter((_, itemIndex) => itemIndex !== index))} className="rounded-lg border border-rose-200 px-3 py-1.5 text-xs font-semibold text-rose-700 disabled:opacity-40">Remove</button>
                      </div>;
                    })}
                  </div>
                  <div className="flex gap-2">
                    <button type="button" onClick={() => setEditLines((current) => [...current, { inventorySkuId: "", quantity: "1" }])} className="rounded-lg border border-indigo-300 bg-white px-3 py-2 text-xs font-semibold text-indigo-900">Add SKU</button>
                    <button type="button" disabled={savingId === transfer.id} onClick={() => saveEdit(transfer)} className="rounded-lg bg-indigo-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{savingId === transfer.id ? "Saving…" : "Save changes"}</button>
                    <button type="button" onClick={() => setEditingTransferId("")} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700">Cancel</button>
                  </div>
                </div>
              )}
            </section>
          )}

          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead className="text-xs uppercase text-slate-500">
                <tr><th className="py-2">Product / SKU</th><th>Requested</th><th>Approved</th><th>Dispatched</th><th>Booking reserved</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {transfer.lines.map((line) => (
                  <tr key={line.id}>
                    <td className="py-2">{line.inventorySku.product.name} · {line.inventorySku.size} · {line.inventorySku.color}</td>
                    <td>{line.requestedQuantity}</td>
                    <td>
                      {transfer.status === "PENDING_ADMIN_APPROVAL" ? (
                        <input type="number" min="0" max={line.requestedQuantity} step="1" value={approvals[transfer.id]?.[line.id] ?? line.requestedQuantity} onChange={(event) => setApprovals((current) => ({ ...current, [transfer.id]: { ...(current[transfer.id] || {}), [line.id]: event.target.value } }))} className="w-24 rounded border border-slate-300 px-2 py-1" />
                      ) : line.approvedQuantity}
                    </td>
                    <td>{line.dispatchedQuantity}</td>
                    <td>{line.reservedShipmentQuantity}</td>
                  </tr>
                ))}
                {transferId && !transfers.some((transfer) => transfer.id === transferId) && (
                  <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
                    This stock transfer was not found for the selected filter.
                  </div>
                )}
              </tbody>
            </table>
          </div>

          {transfer.status === "PENDING_ADMIN_APPROVAL" && (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <input value={notes[transfer.id] || ""} onChange={(event) => setNotes((current) => ({ ...current, [transfer.id]: event.target.value }))} placeholder="Admin note (optional)" className="min-w-64 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <button onClick={() => review(transfer, "REJECTED")} disabled={savingId === transfer.id} className="rounded-lg border border-rose-300 px-4 py-2 text-sm font-semibold text-rose-700 disabled:opacity-50">Reject</button>
              <button onClick={() => review(transfer, "APPROVED")} disabled={savingId === transfer.id} className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">Approve quantities</button>
            </div>
          )}

          {transfer.transferKind === "ADMIN_TO_DISTRIBUTOR" &&
            ["APPROVED", "IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(transfer.status) && (
              <section className="mt-4 space-y-4 rounded-lg border border-emerald-200 bg-emerald-50/40 p-4">
                <div>
                  <h3 className="text-sm font-semibold text-emerald-950">Dispatch Admin Hub goods</h3>
                  <p className="mt-1 text-xs text-emerald-900">This is a custody transfer: no wholesale revenue or distributor receivable is posted. Local freight creates an expense and carrier payable; NCM bookings use the shared booking flow.</p>
                </div>
                <div className="space-y-2">
                  {transfer.lines.map((line) => {
                    const remaining = Math.max(
                      0,
                      Number(line.approvedQuantity || 0) - Number(line.dispatchedQuantity || 0) - Number(line.reservedShipmentQuantity || 0),
                    );
                    return (
                      <label key={line.id} className="flex flex-wrap items-center gap-3 text-xs text-slate-700">
                        <span className="min-w-60 flex-1">{line.inventorySku.product.name} · {line.inventorySku.size} · {line.inventorySku.color} (remaining {remaining})</span>
                        <input
                          type="number"
                          min="0"
                          max={remaining}
                          step="1"
                          value={shipmentQuantities[line.id] ?? remaining}
                          onChange={(event) => setShipmentQuantities((current) => ({ ...current, [line.id]: event.target.value }))}
                          aria-label={`Dispatch quantity for ${line.inventorySku.product.name}`}
                          className="w-28 rounded border border-slate-300 px-2 py-1.5"
                        />
                      </label>
                    );
                  })}
                </div>
                <label className="block text-xs font-medium text-slate-700">
                  Logistics
                  <select value={shipmentMode} onChange={(event) => setShipmentMode(event.target.value)} className="mt-1 block w-full max-w-sm rounded border border-slate-300 bg-white px-2 py-2">
                    <option value="MANUAL">Local carrier</option>
                    <option value="NCM">NCM</option>
                  </select>
                </label>
                {shipmentMode === "NCM" ? (
                  <div className="grid gap-3 md:grid-cols-3">
                    <label className="text-xs font-medium text-slate-700">
                      Admin Hub origin branch
                      <select value={shipmentDraft.originBranch} onChange={(event) => updateShipmentDraft("originBranch", event.target.value)} className="mt-1 block w-full rounded border border-slate-300 bg-white px-2 py-2">
                        <option value="">Select active branch</option>
                        {ncmBranches.map((branch) => <option key={branch.id} value={branch.name}>{branch.name} · {branch.districtName || branch.provinceName}</option>)}
                      </select>
                    </label>
                    <label className="text-xs font-medium text-slate-700">Package type<input value={shipmentDraft.packageType} onChange={(event) => updateShipmentDraft("packageType", event.target.value)} maxLength={64} className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                    <label className="text-xs font-medium text-slate-700">Product type<input value={shipmentDraft.productType} onChange={(event) => updateShipmentDraft("productType", event.target.value)} maxLength={120} className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                    <label className="text-xs font-medium text-slate-700 md:col-span-2">Package contents / description<input value={shipmentDraft.productDescription} onChange={(event) => updateShipmentDraft("productDescription", event.target.value)} maxLength={300} className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                    <label className="text-xs font-medium text-slate-700">Weight (kg)<input type="number" min="0.1" max="1000" step="0.1" value={shipmentDraft.packageWeight} onChange={(event) => updateShipmentDraft("packageWeight", event.target.value)} className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                    <label className="text-xs font-medium text-slate-700">Dimensions<input value={shipmentDraft.packageDimensions} onChange={(event) => updateShipmentDraft("packageDimensions", event.target.value)} maxLength={120} placeholder="L × W × H" className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                    <label className="flex items-center gap-2 text-xs font-medium text-slate-700"><input type="checkbox" checked={shipmentDraft.isFragile} onChange={(event) => updateShipmentDraft("isFragile", event.target.checked)} />Fragile</label>
                    <label className="text-xs font-medium text-slate-700 md:col-span-2">Delivery instructions<input value={shipmentDraft.deliveryInstruction} onChange={(event) => updateShipmentDraft("deliveryInstruction", event.target.value)} maxLength={480} className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                    <label className="text-xs font-medium text-slate-700 md:col-span-3">Packaging notes<input value={shipmentDraft.packagingNotes} onChange={(event) => updateShipmentDraft("packagingNotes", event.target.value)} maxLength={500} className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                  </div>
                ) : (
                  <div className="grid gap-3 md:grid-cols-4">
                    <label className="text-xs font-medium text-slate-700">Carrier<input value={shipmentDraft.deliveryPartner} onChange={(event) => updateShipmentDraft("deliveryPartner", event.target.value)} maxLength={191} className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                    <label className="text-xs font-medium text-slate-700">Freight (NPR)<input type="number" min="0.01" step="0.01" value={shipmentDraft.freightCharge} onChange={(event) => updateShipmentDraft("freightCharge", event.target.value)} className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                    <label className="text-xs font-medium text-slate-700">Carrier contact phone<input required value={shipmentDraft.deliveryContactPhone} onChange={(event) => updateShipmentDraft("deliveryContactPhone", event.target.value)} maxLength={32} className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                    <label className="text-xs font-medium text-slate-700">Tracking / reference<input value={shipmentDraft.trackingNumber} onChange={(event) => updateShipmentDraft("trackingNumber", event.target.value)} maxLength={191} className="mt-1 block w-full rounded border border-slate-300 px-2 py-2" /></label>
                  </div>
                )}
                <button type="button" onClick={() => dispatchAdminTransfer(transfer)} disabled={savingId === transfer.id} className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
                  {savingId === transfer.id ? "Dispatching…" : `Create ${shipmentMode === "NCM" ? "NCM booking" : "local shipment"}`}
                </button>
              </section>
            )}

          <div className="mt-4 space-y-3">
            {(transfer.shipments || []).map((shipment) => (
              <div key={shipment.id} className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="flex flex-wrap justify-between gap-2 text-sm">
                  <span className="font-medium">{shipment.deliveryPartner || shipment.bookingMode} · {shipment.status.replaceAll("_", " ")}</span>
                  <span className="text-slate-600">
                    {(shipment.ncmOrderId || shipment.externalReference) && `Reference ${shipment.ncmOrderId || shipment.externalReference} · `}
                    {shipment.trackingNumber && `Tracking ${shipment.trackingNumber} · `}
                    {shipment.bookingMode === "NCM" ? `NCM status ${shipment.ncmStatus || "awaiting carrier update"} · ` : ""}
                    {shipment.bookingMode === "NCM" ? "NCM carrier delivery charge" : "Delivery to distributor"}
                    {shipment.freightCharge === null ? " not entered" : ` NPR ${shipment.freightCharge}`}
                    {shipment.bookingMode === "NCM"
                      ? " · company payable to NCM; not payable to manufacturer/distributor"
                      : transfer.transferKind === "ADMIN_TO_DISTRIBUTOR"
                        ? " · Admin Hub delivery expense; company payable to carrier"
                        : ` · manufacturer-paid; company payable to manufacturer · paid NPR ${Number(shipment.freightPaidAmount || 0).toFixed(2)} · outstanding NPR ${Math.max(0, Number(shipment.freightCharge || 0) - Number(shipment.freightPaidAmount || 0)).toFixed(2)}`}
                    {` · ${shipment.freightSettlementStatus.replaceAll("_", " ")}`}
                    {shipment.ncmPaymentStatus && ` · NCM payment ${shipment.ncmPaymentStatus}`}
                    {shipment.ncmLastSyncedAt && ` · Updated ${new Date(shipment.ncmLastSyncedAt).toLocaleString()}`}
                  </span>
                </div>
                {shipment.deliveryContactPhone && (
                  <p className="mt-2 text-xs text-slate-600">
                    Local freight contact:{" "}
                    <a className="font-semibold text-blue-700 underline" href={`tel:${shipment.deliveryContactPhone}`}>
                      {shipment.deliveryContactPhone}
                    </a>
                  </p>
                )}
                {shipment.bookingMode === "NCM" && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {shipment.packageType && (
                      <p className="basis-full text-xs text-slate-600">
                        Package: {shipment.productType} · {shipment.productDescription} · {shipment.packageType} · {shipment.packageDimensions} · {shipment.packageWeight} kg
                        {shipment.isFragile ? " · Fragile" : ""}
                        {shipment.deliveryInstruction ? ` · Instructions: ${shipment.deliveryInstruction}` : ""}
                        {shipment.packagingNotes ? ` · Packaging notes: ${shipment.packagingNotes}` : ""}
                      </p>
                    )}
                    <p className="basis-full text-xs text-slate-600">
                      Route: {shipment.originBranch || transfer.manufacturer?.ncmPickupBranch || "origin not set"} → {transfer.distributor?.ncmPickupBranch || "destination not set"}
                    </p>
                    <button onClick={() => refreshNcmStatus(shipment)} disabled={savingId === shipment.id} className="rounded border border-slate-300 px-3 py-1.5 text-xs font-semibold disabled:opacity-50">
                      {savingId === shipment.id ? "Reconciling..." : "Reconcile with NCM"}
                    </button>
                    <span className="text-xs text-slate-500">
                      NCM return request: {shipment.ncmReturnStatus || "NOT_REQUESTED"}
                      {shipment.ncmReturnRequestedAt ? ` · ${new Date(shipment.ncmReturnRequestedAt).toLocaleString()}` : ""}
                      {shipment.ncmReturnReason ? ` · ${shipment.ncmReturnReason}` : ""}
                    </span>
                    <p className="basis-full text-xs text-slate-500">
                    NCM permits only the vendor to mark an order for return; its response does not confirm physical receipt. Returned units still require distributor receipt and inspection. The NCM delivery charge is a company payable to NCM, not a payable to the manufacturer or distributor.
                    </p>
                    {(shipment.events?.length > 0 || shipment.ncmStatusHistory?.length > 0) && (
                      <ul className="basis-full space-y-1 text-xs text-slate-600" aria-label="NCM status history">
                        {[...(shipment.events?.length ? shipment.events.map((entry) => ({
                          status: entry.status || entry.eventType,
                          addedAt: entry.occurredAt || entry.receivedAt,
                          key: entry.id,
                        })) : shipment.ncmStatusHistory || [])]
                          .sort((left, right) => {
                            const leftTimestamp = Date.parse(left.addedAt || "");
                            const rightTimestamp = Date.parse(right.addedAt || "");
                            return (Number.isFinite(leftTimestamp) ? leftTimestamp : 0) -
                              (Number.isFinite(rightTimestamp) ? rightTimestamp : 0);
                          })
                          .slice(-10)
                          .map((entry, index) => (
                          <li key={entry.key || `${entry.status}-${entry.addedAt || index}`}>
                            {entry.status}{entry.addedAt ? ` · ${new Date(entry.addedAt).toLocaleString()}` : ""}
                          </li>
                        ))}
                      </ul>
                    )}
                    {shipment.status === "BOOKED" && <p className="basis-full text-xs font-medium text-amber-800">Booking accepted; reserved factory stock has not moved to transit until pickup is confirmed.</p>}
                    {shipment.ncmStatus === "Delivered" && <p className="basis-full text-xs font-medium text-emerald-800">Carrier reports delivery. Distributor receipt and inspection are still outstanding.</p>}
                  </div>
                )}
                {["BOOKING_PENDING", "BOOKING_UNKNOWN"].includes(shipment.status) && shipment.bookingMode === "NCM" && (
                  <div className="mt-3 grid gap-2 sm:grid-cols-4">
                    <input value={bookingResolution[shipment.id]?.externalReference || ""} onChange={(event) => updateResolution(shipment.id, "externalReference", event.target.value)} placeholder="Confirmed numeric NCM order ID" inputMode="numeric" className="rounded border border-slate-300 px-2 py-1.5 text-sm" />
                    <input value={bookingResolution[shipment.id]?.trackingNumber || ""} onChange={(event) => updateResolution(shipment.id, "trackingNumber", event.target.value)} placeholder="Tracking number" className="rounded border border-slate-300 px-2 py-1.5 text-sm" />
                    <input type="number" min="0" step="0.01" value={bookingResolution[shipment.id]?.freightCharge ?? shipment.freightCharge ?? ""} onChange={(event) => updateResolution(shipment.id, "freightCharge", event.target.value)} placeholder="NCM delivery charge (NPR)" aria-label="NCM delivery charge in NPR" className="rounded border border-slate-300 px-2 py-1.5 text-sm" />
                    <div className="flex flex-wrap gap-2">
                      <button onClick={() => resolveNcm(shipment, "BOOKED")} disabled={savingId === shipment.id} className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white">Confirm booked</button>
                      <button onClick={() => resolveNcm(shipment, "NOT_BOOKED")} disabled={savingId === shipment.id} className="rounded border border-slate-300 px-3 py-1.5 text-xs font-semibold">Confirm not booked</button>
                    </div>
                  </div>
                )}
                {shipment.bookingMode === "NCM" && ["BOOKED", "DISPATCHED", "PARTIALLY_RECEIVED", "DELIVERED", "DISCREPANCY"].includes(shipment.status) && !hasNcmOrderId(shipment.ncmOrderId || shipment.externalReference) && (
                  <div className="mt-3 grid gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 sm:grid-cols-4">
                    <p className="text-xs text-amber-900 sm:col-span-4">
                      This shipment has no NCM order ID saved, so carrier tracking cannot be queried. Confirm its order ID from the NCM portal to link tracking without repeating a stock movement.
                    </p>
                    <input value={bookingResolution[shipment.id]?.externalReference || ""} onChange={(event) => updateResolution(shipment.id, "externalReference", event.target.value)} placeholder="Confirmed numeric NCM order ID" inputMode="numeric" className="rounded border border-slate-300 px-2 py-1.5 text-sm" />
                    <input value={bookingResolution[shipment.id]?.trackingNumber || ""} onChange={(event) => updateResolution(shipment.id, "trackingNumber", event.target.value)} placeholder="Tracking number (optional)" className="rounded border border-slate-300 px-2 py-1.5 text-sm" />
                    <input type="number" min="0" step="0.01" value={bookingResolution[shipment.id]?.freightCharge ?? shipment.freightCharge ?? ""} onChange={(event) => updateResolution(shipment.id, "freightCharge", event.target.value)} placeholder="NCM delivery charge (NPR)" aria-label="NCM delivery charge in NPR" className="rounded border border-slate-300 px-2 py-1.5 text-sm" />
                    <button onClick={() => resolveNcm(shipment, "BOOKED")} disabled={savingId === shipment.id} className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50">Link confirmed NCM order</button>
                  </div>
                )}
                {(shipment.receipts || []).length > 0 && (
                  <div className="mt-3 space-y-2 rounded-lg border border-slate-200 bg-white p-3">
                    <h3 className="text-sm font-semibold text-slate-900">Distributor receipt records</h3>
                    {(shipment.receipts || []).map((receipt) => {
                      const draft = correctionDraft[receipt.id];
                      return (
                        <div key={receipt.id} className="rounded-lg border border-slate-200 p-3">
                          <div className="flex flex-wrap items-start justify-between gap-2 text-xs text-slate-600">
                            <span>
                              {receipt.status} · {new Date(receipt.receivedAt).toLocaleString()}
                              {receipt.receivedBy ? ` · Receiver ${receipt.receivedBy}` : ""}
                            </span>
                            {receipt.status !== "CORRECTED" && (
                              <button
                                type="button"
                                onClick={() => openReceiptCorrection(shipment, receipt)}
                                disabled={savingId === receipt.id}
                                className="rounded border border-amber-300 px-2 py-1 font-semibold text-amber-800 disabled:opacity-50"
                              >
                                {draft ? "Editing correction" : "Correct receipt"}
                              </button>
                            )}
                          </div>
                          {(receipt.lines || []).map((line) => (
                            <div key={line.id} className="mt-2 flex flex-wrap gap-3 text-xs text-slate-700">
                              <span>Good {line.goodQuantity}</span>
                              <span>Damaged {line.damagedQuantity}</span>
                              <span>Missing {line.missingQuantity}</span>
                              <span>Put away {line.putAwayQuantity}</span>
                              {line.damageType && <span>Damage {line.damageType.replaceAll("_", " ")}</span>}
                            </div>
                          ))}
                          {draft && (
                            <div className="mt-3 grid gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
                              <label className="text-xs font-semibold text-slate-700">
                                Correction reason
                                <input
                                  value={draft.reason}
                                  onChange={(event) => setCorrectionDraft((current) => ({
                                    ...current,
                                    [receipt.id]: { ...current[receipt.id], reason: event.target.value },
                                  }))}
                                  className="mt-1 block w-full rounded border border-slate-300 px-3 py-2 text-sm font-normal"
                                  placeholder="Explain why the receipt is being corrected"
                                />
                              </label>
                              <label className="text-xs font-semibold text-slate-700">
                                Evidence URL (optional)
                                <input
                                  type="url"
                                  value={draft.evidence}
                                  onChange={(event) => setCorrectionDraft((current) => ({
                                    ...current,
                                    [receipt.id]: { ...current[receipt.id], evidence: event.target.value },
                                  }))}
                                  className="mt-1 block w-full rounded border border-slate-300 px-3 py-2 text-sm font-normal"
                                  placeholder="https://..."
                                />
                              </label>
                              {(receipt.lines || []).map((line) => {
                                const corrected = draft.lines[line.shipmentLineId] || {};
                                return (
                                  <div key={`correction-${line.id}`} className="grid gap-2 rounded border border-slate-200 bg-white p-3 sm:grid-cols-5">
                                    <span className="text-xs font-semibold text-slate-600 sm:col-span-5">Shipment SKU line {line.shipmentLineId}</span>
                                    {[
                                      ["goodQuantity", "Good"],
                                      ["damagedQuantity", "Damaged"],
                                      ["missingQuantity", "Missing"],
                                      ["putAwayQuantity", "Put away"],
                                    ].map(([field, label]) => (
                                      <label key={field} className="text-[11px] font-semibold text-slate-600">
                                        {label}
                                        <input
                                          type="number"
                                          min="0"
                                          value={corrected[field] ?? 0}
                                          onChange={(event) => updateCorrectionLine(receipt.id, line.shipmentLineId, field, event.target.value)}
                                          className="mt-1 block w-full rounded border border-slate-300 px-2 py-1.5 text-sm"
                                        />
                                      </label>
                                    ))}
                                    {Number(corrected.damagedQuantity || 0) > 0 && (
                                      <label className="text-[11px] font-semibold text-slate-600">
                                        Damage type
                                        <select
                                          value={corrected.damageType || "DELIVERY_DAMAGE"}
                                          onChange={(event) => updateCorrectionLine(receipt.id, line.shipmentLineId, "damageType", event.target.value)}
                                          className="mt-1 block w-full rounded border border-slate-300 px-2 py-1.5 text-sm"
                                        >
                                          <option value="DELIVERY_DAMAGE">Carrier / Transit</option>
                                          <option value="STITCH_DAMAGE">Stitching / Factory</option>
                                          <option value="OTHER_DAMAGE">Other</option>
                                        </select>
                                      </label>
                                    )}
                                  </div>
                                );
                              })}
                              <div className="flex justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => setCorrectionDraft((current) => {
                                    const next = { ...current };
                                    delete next[receipt.id];
                                    return next;
                                  })}
                                  className="rounded border border-slate-300 px-3 py-2 text-xs font-semibold"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  onClick={() => submitReceiptCorrection(shipment, receipt)}
                                  disabled={savingId === receipt.id}
                                  className="rounded bg-amber-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"
                                >
                                  {savingId === receipt.id ? "Correcting…" : "Submit correction"}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
          {(transfer.discrepancies || []).length > 0 && (
            <div className="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
              {transfer.discrepancies.map((item) => `${item.discrepancyType.replaceAll("_", " ")}: ${item.quantity} (${item.status})`).join(" · ")}
            </div>
          )}
        </article>
          ))}
        </div>
      )}
    </section>
  );
};

export default StockTransfers;
