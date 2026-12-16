/* eslint-disable react/prop-types */
import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { backendUrl } from "../../App";
import { toast } from "react-toastify";

const asEvidence = (value) => String(value || "").split(",").map((entry) => entry.trim()).filter(Boolean);
const dateText = (value) => value ? new Date(value).toLocaleString() : "—";

const CycleCountReviewSection = ({ distributorId, token, canReview, onInventoryChanged }) => {
  const [counts, setCounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [drafts, setDrafts] = useState({});
  const [savingId, setSavingId] = useState("");
  const endpoint = `${backendUrl}/api/admin/distributors/${distributorId}/cycle-counts`;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await axios.get(endpoint, { headers: { token } });
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to load cycle counts.");
      setCounts(response.data.cycleCounts || []);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to load cycle counts.");
      setCounts([]);
    } finally {
      setLoading(false);
    }
  }, [endpoint, token]);

  useEffect(() => { load(); }, [load]);

  const review = async (count, decision) => {
    const draft = drafts[count.id] || {};
    setSavingId(count.id);
    try {
      const response = await axios.post(
        `${endpoint}/${count.id}/review`,
        { decision, notes: draft.notes || "", evidence: asEvidence(draft.evidence) },
        { headers: { token, "Idempotency-Key": globalThis.crypto.randomUUID() } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to review cycle count.");
      toast.success(decision === "APPROVE" ? "Cycle count approved and ledger quantities adjusted." : "Cycle count rejected; inventory was not changed.");
      await load();
      if (decision === "APPROVE") onInventoryChanged();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to review cycle count.");
    } finally {
      setSavingId("");
    }
  };

  return (
    <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
      <div>
        <h2 className="font-bold text-slate-900">Distributor cycle counts</h2>
        <p className="mt-1 text-xs text-slate-500">A count changes inventory only after Admin approval. Approval is rejected if stock moved since the snapshot.</p>
      </div>
      {loading ? <p className="text-xs text-slate-500">Loading cycle counts…</p> : counts.length ? counts.map((count) => {
        const draft = drafts[count.id] || {};
        const varianceLines = (count.lines || []).filter((line) => line.varianceQuantity !== 0);
        return (
          <article key={count.id} className="space-y-3 rounded-xl border border-slate-100 p-3">
            <div className="flex flex-wrap justify-between gap-2">
              <div>
                <p className="text-sm font-bold text-slate-900">{count.countCode} · {count.status.replaceAll("_", " ")}</p>
                <p className="text-[11px] text-slate-500">Submitted {dateText(count.createdAt)} · {varianceLines.length} variance lines</p>
              </div>
              <span className="text-[11px] text-slate-500">{count.completedAt ? `Reviewed ${dateText(count.completedAt)}` : "Awaiting Admin review"}</span>
            </div>
            {count.notes && <p className="text-xs text-slate-600">{count.notes}</p>}
            <div className="space-y-1">
              {(count.lines || []).map((line) => (
                <p key={line.id} className="text-[11px] text-slate-700">
                  {line.inventorySku?.product?.name || "Product"} · {line.inventorySku?.size || "—"}/{line.inventorySku?.color || "—"} · system {line.systemQuantity} → counted {line.countedQuantity} · variance {line.varianceQuantity > 0 ? "+" : ""}{line.varianceQuantity}
                  {line.note ? ` · ${line.note}` : ""}
                </p>
              ))}
            </div>
            {count.status === "OPEN" && canReview && (
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="text-[11px] font-semibold text-slate-700 sm:col-span-2">
                  Admin review reason
                  <textarea
                    value={draft.notes || ""}
                    onChange={(event) => setDrafts((current) => ({ ...current, [count.id]: { ...current[count.id], notes: event.target.value } }))}
                    minLength={5}
                    maxLength={2000}
                    rows={2}
                    className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs"
                  />
                </label>
                <label className="text-[11px] font-semibold text-slate-700 sm:col-span-2">
                  Evidence URLs (comma-separated, HTTPS)
                  <input
                    value={draft.evidence || ""}
                    onChange={(event) => setDrafts((current) => ({ ...current, [count.id]: { ...current[count.id], evidence: event.target.value } }))}
                    className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs"
                    placeholder="https://…"
                  />
                </label>
                <div className="flex gap-2 sm:col-span-2">
                  <button type="button" disabled={savingId === count.id} onClick={() => review(count, "APPROVE")} className="rounded-lg bg-emerald-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">Approve &amp; apply variance</button>
                  <button type="button" disabled={savingId === count.id} onClick={() => review(count, "REJECT")} className="rounded-lg bg-rose-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">Reject without stock movement</button>
                </div>
              </div>
            )}
            {count.reviewNotes && <p className="text-[11px] text-slate-600">Admin: {count.reviewNotes}</p>}
          </article>
        );
      }) : <p className="text-xs text-slate-500">No distributor cycle counts have been submitted.</p>}
    </section>
  );
};

const DamagedGoodsCollectionSection = ({ distributorId, token, canManage, onInventoryChanged }) => {
  const [data, setData] = useState({ damagedGoods: [], collections: [] });
  const [loading, setLoading] = useState(true);
  const [scheduledFor, setScheduledFor] = useState(() => {
    const date = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
    return date.toISOString().slice(0, 16);
  });
  const [quantities, setQuantities] = useState({});
  const [scheduleNotes, setScheduleNotes] = useState("");
  const [receiptDrafts, setReceiptDrafts] = useState({});
  const [savingId, setSavingId] = useState("");
  const endpoint = `${backendUrl}/api/admin/distributors/${distributorId}/damaged-goods-collections`;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await axios.get(endpoint, { headers: { token } });
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to load damaged-goods pickups.");
      setData({ damagedGoods: response.data.damagedGoods || [], collections: response.data.collections || [] });
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to load damaged-goods pickups.");
      setData({ damagedGoods: [], collections: [] });
    } finally {
      setLoading(false);
    }
  }, [endpoint, token]);

  useEffect(() => { load(); }, [load]);

  const schedule = async (event) => {
    event.preventDefault();
    const lines = data.damagedGoods
      .filter((line) => Number(quantities[line.inventorySkuId] || 0) > 0)
      .map((line) => ({ inventorySkuId: line.inventorySkuId, scheduledQuantity: Number(quantities[line.inventorySkuId]) }));
    if (!lines.length) {
      toast.error("Enter a pickup quantity for at least one damaged SKU.");
      return;
    }
    setSavingId("schedule");
    try {
      const response = await axios.post(endpoint, {
        scheduledFor: new Date(scheduledFor).toISOString(),
        notes: scheduleNotes,
        lines,
      }, { headers: { token, "Idempotency-Key": globalThis.crypto.randomUUID() } });
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to schedule damaged-goods pickup.");
      toast.success("Damaged-goods pickup scheduled. Stock remains at the distributor until handover is confirmed.");
      setQuantities({});
      setScheduleNotes("");
      await load();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to schedule damaged-goods pickup.");
    } finally {
      setSavingId("");
    }
  };

  const collect = async (collection) => {
    const draft = receiptDrafts[collection.id] || {};
    const lines = collection.lines.map((line) => ({
      collectionLineId: line.id,
      collectedQuantity: Number(draft.quantities?.[line.id] ?? line.scheduledQuantity),
    }));
    setSavingId(collection.id);
    try {
      const response = await axios.post(`${endpoint}/${collection.id}/collect`, {
        lines,
        notes: draft.notes || "",
        evidence: asEvidence(draft.evidence),
      }, { headers: { token, "Idempotency-Key": globalThis.crypto.randomUUID() } });
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to confirm damaged-goods pickup.");
      toast.success("Physical pickup recorded and damaged items moved to Admin return quarantine.");
      await load();
      onInventoryChanged();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to confirm damaged-goods pickup.");
    } finally {
      setSavingId("");
    }
  };

  return (
    <section className="space-y-3 rounded-2xl border border-amber-200 bg-white p-5">
      <div>
        <h2 className="font-bold text-slate-900">Damaged returned goods pickup</h2>
        <p className="mt-1 text-xs text-slate-600">Schedule Admin pickup for a chosen date. Scheduling reserves these damaged units; only physical handover moves them into Admin quarantine. Partial quantities left behind can be scheduled again.</p>
      </div>
      {canManage && (
        <form onSubmit={schedule} className="space-y-3 rounded-xl bg-amber-50 p-3">
          <label className="block text-[11px] font-semibold text-slate-700">Pickup date and time
            <input type="datetime-local" value={scheduledFor} onChange={(event) => setScheduledFor(event.target.value)} required className="mt-1 block rounded border border-slate-300 px-2 py-1.5 text-xs" />
          </label>
          {loading ? <p className="text-xs text-slate-500">Loading damaged balances…</p> : data.damagedGoods.length ? (
            <div className="space-y-2">
              {data.damagedGoods.filter((line) => line.availableToSchedule > 0).map((line) => (
                <label key={line.inventorySkuId} className="grid grid-cols-[1fr_6rem] items-center gap-2 text-[11px] text-slate-700">
                  <span>{line.productName} · {line.size}/{line.color} · {line.availableToSchedule} available for pickup</span>
                  <input type="number" min="0" max={line.availableToSchedule} step="1" value={quantities[line.inventorySkuId] || ""} onChange={(event) => setQuantities((current) => ({ ...current, [line.inventorySkuId]: event.target.value }))} className="rounded border border-slate-300 px-2 py-1.5" />
                </label>
              ))}
              <label className="block text-[11px] font-semibold text-slate-700">Schedule notes
                <input value={scheduleNotes} onChange={(event) => setScheduleNotes(event.target.value)} maxLength={2000} className="mt-1 block w-full rounded border border-slate-300 px-2 py-1.5 text-xs" />
              </label>
              <button type="submit" disabled={savingId === "schedule"} className="rounded-lg bg-amber-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">Schedule pickup</button>
            </div>
          ) : <p className="text-xs text-slate-500">No damaged returned units are currently held by this distributor.</p>}
        </form>
      )}
      {loading ? <p className="text-xs text-slate-500">Loading pickup history…</p> : data.collections.length ? data.collections.map((collection) => (
        <article key={collection.id} className="space-y-2 rounded-xl border border-slate-100 p-3">
          <div className="flex flex-wrap justify-between gap-2 text-xs">
            <p className="font-bold text-slate-900">Pickup {collection.status.replaceAll("_", " ")}</p>
            <p className="text-slate-500">Scheduled {dateText(collection.scheduledFor)}{collection.collectedAt ? ` · collected ${dateText(collection.collectedAt)}` : ""}</p>
          </div>
          {collection.lines.map((line) => (
            <p key={line.id} className="text-[11px] text-slate-700">
              {line.inventorySku?.product?.name || "Product"} · {line.inventorySku?.size}/{line.inventorySku?.color} · scheduled {line.scheduledQuantity} · collected {line.collectedQuantity}
            </p>
          ))}
          {collection.status === "SCHEDULED" && canManage && (
            <div className="grid gap-2 sm:grid-cols-2">
              {collection.lines.map((line) => (
                <label key={line.id} className="text-[10px] font-semibold text-slate-600">
                  Actual collected quantity (max {line.scheduledQuantity})
                  <input type="number" min="0" max={line.scheduledQuantity} step="1" value={receiptDrafts[collection.id]?.quantities?.[line.id] ?? line.scheduledQuantity} onChange={(event) => setReceiptDrafts((current) => ({ ...current, [collection.id]: { ...current[collection.id], quantities: { ...current[collection.id]?.quantities, [line.id]: event.target.value } } }))} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5" />
                </label>
              ))}
              <label className="text-[10px] font-semibold text-slate-600 sm:col-span-2">Handover notes
                <input value={receiptDrafts[collection.id]?.notes || ""} onChange={(event) => setReceiptDrafts((current) => ({ ...current, [collection.id]: { ...current[collection.id], notes: event.target.value } }))} maxLength={2000} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5" />
              </label>
              <label className="text-[10px] font-semibold text-slate-600 sm:col-span-2">Evidence URLs (comma-separated, HTTPS)
                <input value={receiptDrafts[collection.id]?.evidence || ""} onChange={(event) => setReceiptDrafts((current) => ({ ...current, [collection.id]: { ...current[collection.id], evidence: event.target.value } }))} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5" />
              </label>
              <button type="button" onClick={() => collect(collection)} disabled={savingId === collection.id} className="justify-self-start rounded-lg bg-emerald-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">Confirm physical pickup</button>
            </div>
          )}
          {collection.collectionNotes && <p className="text-[11px] text-slate-600">{collection.collectionNotes}</p>}
        </article>
      )) : <p className="text-xs text-slate-500">No Admin pickup has been scheduled.</p>}
    </section>
  );
};

const AdminDistributorStoreSaleSection = ({ distributorId, token, canCreate, onInventoryChanged }) => {
  const [inventory, setInventory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [notes, setNotes] = useState("");
  const [billMedium, setBillMedium] = useState("");
  const [paperBillNumber, setPaperBillNumber] = useState("");
  const [cart, setCart] = useState([]);
  const [saving, setSaving] = useState(false);
  const inventoryEndpoint = `${backendUrl}/api/admin/distributors/${distributorId}/inventory`;

  useEffect(() => {
    let active = true;
    axios.get(inventoryEndpoint, { params: { page: 1, limit: 100 }, headers: { token } })
      .then((response) => {
        if (!response.data?.success) throw new Error(response.data?.message || "Unable to load sellable distributor stock.");
        if (active) setInventory(response.data.inventory || []);
      })
      .catch((error) => {
        if (active) {
          toast.error(error.response?.data?.message || error.message || "Unable to load sellable distributor stock.");
          setInventory([]);
        }
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [inventoryEndpoint, token]);

  const addLine = (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const inventorySkuId = String(form.get("inventorySkuId") || "");
    const quantity = Number(form.get("quantity"));
    const stock = inventory.find((line) => line.inventorySkuId === inventorySkuId);
    if (!stock || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > stock.availableQty) {
      toast.error("Choose an available SKU and a quantity within stock.");
      return;
    }
    setCart((current) => {
      const existing = current.find((line) => line.inventorySkuId === inventorySkuId);
      if (existing) {
        return current.map((line) => line.inventorySkuId === inventorySkuId
          ? { ...line, quantity: Math.min(stock.availableQty, line.quantity + quantity) }
          : line);
      }
      return [...current, { ...stock, quantity }];
    });
    event.currentTarget.reset();
  };

  const submitSale = async (event) => {
    event.preventDefault();
    if (!cart.length) {
      toast.error("Add at least one SKU to the store sale.");
      return;
    }
    if (!billMedium) {
      toast.error("Choose a physical bill, electronic e-bill, or no statutory bill.");
      return;
    }
    if (billMedium === "PHYSICAL" && !paperBillNumber.trim()) {
      toast.error("Enter the physical bill number from the distributor's active bill range.");
      return;
    }
    setSaving(true);
    try {
      const response = await axios.post(`${backendUrl}/api/admin/distributors/${distributorId}/store-sales`, {
        directOrderType: "HUB_VISIT",
        customerName: customerName.trim(),
        customerPhone: customerPhone.trim(),
        notes: notes.trim(),
        paymentMethod: "CASH",
        isPaid: false,
        billMedium,
        paperBillNumber: billMedium === "PHYSICAL" ? paperBillNumber.trim() : undefined,
        items: cart.map((line) => ({
          productId: line.productId,
          size: line.size,
          color: line.color,
          quantity: line.quantity,
        })),
      }, { headers: { token } });
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to create store sale.");
      toast.success(`Store sale recorded: ${response.data.order?.orderReference || response.data.order?.id}`);
      setCustomerName("");
      setCustomerPhone("");
      setNotes("");
      setBillMedium("");
      setPaperBillNumber("");
      setCart([]);
      onInventoryChanged();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to create store sale.");
    } finally {
      setSaving(false);
    }
  };

  if (!canCreate) return null;
  return (
    <section className="space-y-3 rounded-2xl border border-indigo-200 bg-white p-5">
      <div>
        <h2 className="font-bold text-slate-900">Admin-created store sale</h2>
        <p className="mt-1 text-xs text-slate-600">Records a walk-in sale against this distributor’s platform-owned stock, updates inventory and earnings, and creates the distributor settlement receivable. The distributor collects and holds the customer’s payment; Admin does not collect it. Tender evidence is not recorded by this form.</p>
      </div>
      <form onSubmit={addLine} className="grid gap-2 sm:grid-cols-[1fr_8rem_auto]">
        <select name="inventorySkuId" required disabled={loading} className="rounded border border-slate-300 px-3 py-2 text-xs">
          <option value="">{loading ? "Loading available stock…" : "Select available SKU"}</option>
          {inventory.filter((line) => line.availableQty > 0).map((line) => (
            <option key={line.inventorySkuId} value={line.inventorySkuId}>
              {line.productName} · {line.size}/{line.color} · available {line.availableQty}
            </option>
          ))}
        </select>
        <input name="quantity" type="number" min="1" step="1" required placeholder="Quantity" className="rounded border border-slate-300 px-3 py-2 text-xs" />
        <button type="submit" disabled={loading} className="rounded-lg border border-indigo-700 px-3 py-2 text-xs font-bold text-indigo-800 disabled:opacity-50">Add item</button>
      </form>
      {cart.map((line) => (
        <div key={line.inventorySkuId} className="flex items-center justify-between gap-2 rounded bg-slate-50 px-3 py-2 text-xs">
          <span>{line.productName} · {line.size}/{line.color} · qty {line.quantity}</span>
          <button type="button" onClick={() => setCart((current) => current.filter((entry) => entry.inventorySkuId !== line.inventorySkuId))} className="font-bold text-rose-700">Remove</button>
        </div>
      ))}
      <form onSubmit={submitSale} className="grid gap-2 sm:grid-cols-2">
        <label className="text-[11px] font-semibold text-slate-700">Customer name
          <input value={customerName} onChange={(event) => setCustomerName(event.target.value)} required maxLength={191} className="mt-1 w-full rounded border border-slate-300 px-3 py-2 text-xs" />
        </label>
        <label className="text-[11px] font-semibold text-slate-700">Customer phone
          <input value={customerPhone} onChange={(event) => setCustomerPhone(event.target.value)} required maxLength={40} className="mt-1 w-full rounded border border-slate-300 px-3 py-2 text-xs" />
        </label>
        <label className="text-[11px] font-semibold text-slate-700 sm:col-span-2">Sale notes
          <input value={notes} onChange={(event) => setNotes(event.target.value)} maxLength={2000} className="mt-1 w-full rounded border border-slate-300 px-3 py-2 text-xs" />
        </label>
        <fieldset className="space-y-2 rounded-lg border border-slate-200 p-3 sm:col-span-2">
          <legend className="px-1 text-[11px] font-semibold text-slate-700">Customer bill choice *</legend>
          <div className="flex flex-wrap gap-4 text-[11px] text-slate-700">
            <label className="inline-flex items-center gap-2">
              <input
                type="radio"
                name={`storeSaleBillMedium-${distributorId}`}
                checked={billMedium === "PHYSICAL"}
                onChange={() => setBillMedium("PHYSICAL")}
                required={!billMedium}
              />
              Customer wants a physical bill
            </label>
            <label className="inline-flex items-center gap-2">
              <input
                type="radio"
                name={`storeSaleBillMedium-${distributorId}`}
                checked={billMedium === "ELECTRONIC"}
                onChange={() => {
                  setBillMedium("ELECTRONIC");
                  setPaperBillNumber("");
                }}
                required={!billMedium}
              />
              Electronic e-bill
            </label>
            <label className="inline-flex items-center gap-2">
              <input
                type="radio"
                name={`storeSaleBillMedium-${distributorId}`}
                checked={billMedium === "NONE"}
                onChange={() => {
                  setBillMedium("NONE");
                  setPaperBillNumber("");
                }}
                required={!billMedium}
              />
              No statutory bill
            </label>
          </div>
          {billMedium === "PHYSICAL" && (
            <label className="block text-[11px] font-semibold text-slate-700">
              Physical bill number *
              <input
                type="text"
                value={paperBillNumber}
                onChange={(event) => setPaperBillNumber(event.target.value)}
                required
                maxLength={191}
                placeholder="Serial from the distributor's active bill range"
                className="mt-1 w-full rounded border border-slate-300 px-3 py-2 text-xs"
              />
            </label>
          )}
          <p className="text-[10px] text-slate-500">
            Physical bill numbers are validated against the active, accepted PAN or VAT bill range assigned to this distributor.
          </p>
          {billMedium === "ELECTRONIC" && (
            <p className="text-[10px] text-amber-700">This records an electronic bill request. It will remain pending until IRD submission is configured and acknowledged.</p>
          )}
        </fieldset>
        <button type="submit" disabled={saving || !cart.length} className="justify-self-start rounded-lg bg-indigo-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50 sm:col-span-2">
          {saving ? "Recording sale…" : "Record store sale"}
        </button>
      </form>
    </section>
  );
};

export { AdminDistributorStoreSaleSection, CycleCountReviewSection, DamagedGoodsCollectionSection };
