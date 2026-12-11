/* eslint-disable react/prop-types */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { backendUrl } from "../App";
import { compareDecimalStrings, multiplyDecimalStringByInteger } from "../utils/decimalDisplay";

const requestKey = () => globalThis.crypto?.randomUUID?.() || `goods-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const money = (value) => Number(value || 0).toLocaleString("en-NP", { maximumFractionDigits: 2 });
const emptyLine = () => ({ productId: "", variantKey: "", quantity: "1", grossAmount: "", vatAmount: "" });

const AdminGoods = ({ token }) => {
  const [products, setProducts] = useState([]);
  const [purchases, setPurchases] = useState([]);
  const [treasuryAccounts, setTreasuryAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [reviewingId, setReviewingId] = useState("");
  const [supplierName, setSupplierName] = useState("");
  const [invoiceNumber, setInvoiceNumber] = useState("");
  const [purchaseDate, setPurchaseDate] = useState(new Date().toISOString().slice(0, 10));
  const [vatBill, setVatBill] = useState(false);
  const [supplierVatNumber, setSupplierVatNumber] = useState("");
  const [invoiceEvidenceUrl, setInvoiceEvidenceUrl] = useState("");
  const [vatRate, setVatRate] = useState("");
  const [paidAmount, setPaidAmount] = useState("0");
  const [paidFromAccountId, setPaidFromAccountId] = useState("");
  const [draftLine, setDraftLine] = useState(emptyLine());
  const [lines, setLines] = useState([]);
  const [reviewReasons, setReviewReasons] = useState({});
  const purchaseIdempotencyKey = useRef("");

  const selectedProduct = products.find((product) => product.id === draftLine.productId);
  const selectedVariant = selectedProduct?.variants.find((variant) => (
    `${variant.size}|${variant.color}` === draftLine.variantKey
  ));
  const grossTotal = useMemo(() => lines.reduce(
    (sum, line) => sum + Number(line.grossAmount || 0),
    0,
  ), [lines]);
  const vatTotal = useMemo(() => lines.reduce(
    (sum, line) => sum + Number(line.vatAmount || 0),
    0,
  ), [lines]);
  const remainingPayable = Math.max(0, grossTotal - Number(paidAmount || 0));

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const headers = { token };
      const [catalogResponse, purchaseResponse, treasuryResponse] = await Promise.all([
        axios.get(`${backendUrl}/api/admin-goods/catalog`, { headers }),
        axios.get(`${backendUrl}/api/admin-goods/purchases`, { headers }),
        axios.get(`${backendUrl}/api/admin-goods/treasury-accounts`, { headers }),
      ]);
      setProducts(catalogResponse.data.products || []);
      setPurchases(purchaseResponse.data.purchases || []);
      setTreasuryAccounts(treasuryResponse.data.accounts || []);
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not load Admin Hub purchasing data.");
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const addLine = () => {
    const quantity = Number(draftLine.quantity);
    const grossUnitAmount = String(draftLine.grossAmount || "").trim();
    const vatUnitAmount = vatBill ? String(draftLine.vatAmount || "0").trim() : "0";
    const validMoney = /^\d+(?:\.\d{1,2})?$/;
    if (!selectedProduct || !selectedVariant || !Number.isSafeInteger(quantity) || quantity <= 0 ||
        !validMoney.test(grossUnitAmount) || compareDecimalStrings(grossUnitAmount, "0") <= 0 ||
        !validMoney.test(vatUnitAmount) || compareDecimalStrings(vatUnitAmount, grossUnitAmount) >= 0) {
      toast.error("Choose an active product variant and enter a valid quantity and per-unit gross amount.");
      return;
    }
    const grossLineAmount = multiplyDecimalStringByInteger(grossUnitAmount, quantity);
    const vatLineAmount = multiplyDecimalStringByInteger(vatUnitAmount, quantity);
    const duplicate = lines.some((line) => (
      line.productId === selectedProduct.id &&
      line.size === selectedVariant.size &&
      line.color === selectedVariant.color
    ));
    if (duplicate) {
      toast.error("This product variant is already on the purchase; edit its quantity and amount in the list.");
      return;
    }
    setLines((current) => [...current, {
      productId: selectedProduct.id,
      productName: selectedProduct.name,
      inventorySkuId: selectedVariant.inventorySkuId,
      size: selectedVariant.size,
      color: selectedVariant.color,
      quantity,
      grossAmount: grossLineAmount,
      vatAmount: vatLineAmount,
    }]);
    setDraftLine(emptyLine());
  };

  const removeLine = (index) => setLines((current) => current.filter((_, itemIndex) => itemIndex !== index));

  const submitPurchase = async (event) => {
    event.preventDefault();
    if (!supplierName.trim() || !lines.length) {
      toast.error("Enter a supplier and add at least one product variant.");
      return;
    }
    const paid = Number(paidAmount || 0);
    if (!Number.isFinite(paid) || paid < 0 || paid > grossTotal || (paid > 0 && !paidFromAccountId)) {
      toast.error("Enter a valid upfront payment and select its Treasury account.");
      return;
    }
    if (vatBill && (!supplierVatNumber || !invoiceNumber || !invoiceEvidenceUrl || !vatRate || vatTotal <= 0)) {
      toast.error("A VAT bill requires its supplier VAT number, invoice reference, evidence URL, rate, and line VAT amounts.");
      return;
    }
    setSaving(true);
    if (!purchaseIdempotencyKey.current) purchaseIdempotencyKey.current = requestKey();
    try {
      await axios.post(`${backendUrl}/api/admin-goods/purchases`, {
        supplierName: supplierName.trim(),
        invoiceNumber: invoiceNumber.trim(),
        purchaseDate,
        vatBill,
        supplierVatNumber: supplierVatNumber.trim(),
        invoiceEvidenceUrl: invoiceEvidenceUrl.trim(),
        vatRate: vatBill ? vatRate : null,
        paidAmount: paid.toFixed(2),
        paidFromAccountId: paid > 0 ? paidFromAccountId : null,
        lines: lines.map((line) => ({
          productId: line.productId,
          inventorySkuId: line.inventorySkuId,
          size: line.size,
          color: line.color,
          quantity: line.quantity,
          grossAmount: line.grossAmount,
          vatAmount: line.vatAmount,
        })),
      }, {
        headers: { token, "Idempotency-Key": purchaseIdempotencyKey.current },
      });
      toast.success(vatBill
        ? "Goods received into Admin Hub VAT review hold. Verify the supplier invoice to release stock."
        : "Goods received into Admin Hub and purchase accounting posted.");
      setSupplierName("");
      setInvoiceNumber("");
      setPurchaseDate(new Date().toISOString().slice(0, 10));
      setVatBill(false);
      setSupplierVatNumber("");
      setInvoiceEvidenceUrl("");
      setVatRate("");
      setPaidAmount("0");
      setPaidFromAccountId("");
      setLines([]);
      purchaseIdempotencyKey.current = "";
      await loadData();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not record the goods purchase.");
      if (error.response && error.response.status < 500) purchaseIdempotencyKey.current = "";
      await loadData();
    } finally {
      setSaving(false);
    }
  };

  const reviewVat = async (purchase, decision) => {
    const reason = String(reviewReasons[purchase.id] || "").trim();
    if (reason.length < 3) {
      toast.error("Enter a review reason of at least 3 characters.");
      return;
    }
    setReviewingId(purchase.id);
    try {
      await axios.patch(`${backendUrl}/api/admin-goods/purchases/${purchase.id}/vat-review`, {
        decision,
        reason,
      }, { headers: { token } });
      toast.success(decision === "APPROVE"
        ? "Input VAT verified and goods released to Admin Hub stock."
        : "Input VAT claim rejected; gross cost retained and goods released to Admin Hub stock.");
      await loadData();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not review the supplier VAT bill.");
    } finally {
      setReviewingId("");
    }
  };

  return (
    <main className="space-y-6">
      <header className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h1 className="text-xl font-semibold text-slate-900">Admin Hub goods purchasing</h1>
        <p className="mt-1 text-sm text-slate-600">
          Record goods-only purchases, inventory cost, upfront Treasury payment, and any supplier payable. Gift purchasing and transfers will be added as a separate flow later.
        </p>
        <p className="mt-2 text-xs text-slate-500">
          Catalog descriptions and selling details remain managed in <a className="font-semibold text-blue-700 underline" href="/list">Product Catalog</a>. A VAT-bill purchase is held out of transferable stock until its invoice is reviewed.
        </p>
      </header>

      <form onSubmit={submitPurchase} className="space-y-5 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-base font-semibold text-slate-900">Record a goods purchase</h2>
        <div className="grid gap-3 md:grid-cols-3">
          <label className="text-sm font-medium text-slate-700">
            Supplier
            <input value={supplierName} onChange={(event) => setSupplierName(event.target.value)} maxLength={191} required className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
          </label>
          <label className="text-sm font-medium text-slate-700">
            Purchase date
            <input type="date" value={purchaseDate} onChange={(event) => setPurchaseDate(event.target.value)} required className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
          </label>
          <label className="text-sm font-medium text-slate-700">
            Invoice / bill reference
            <input value={invoiceNumber} onChange={(event) => setInvoiceNumber(event.target.value)} maxLength={191} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
          </label>
        </div>

        <fieldset className="space-y-3 rounded-lg border border-slate-200 p-4">
          <legend className="px-1 text-sm font-semibold text-slate-800">Goods and COGS</legend>
          <div className="grid gap-3 md:grid-cols-5">
            <label className="text-xs font-medium text-slate-600 md:col-span-2">
              Catalog product
              <select value={draftLine.productId} onChange={(event) => setDraftLine({ ...emptyLine(), productId: event.target.value })} required className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
                <option value="">Select product</option>
                {products.map((product) => <option key={product.id} value={product.id}>{product.name}</option>)}
              </select>
            </label>
            <label className="text-xs font-medium text-slate-600 md:col-span-1">
              Size / color
              <select value={draftLine.variantKey} onChange={(event) => setDraftLine((current) => ({ ...current, variantKey: event.target.value }))} required disabled={!selectedProduct} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
                <option value="">Select variant</option>
                {(selectedProduct?.variants || []).map((variant) => (
                  <option key={`${variant.size}|${variant.color}`} value={`${variant.size}|${variant.color}`}>
                    {variant.size} / {variant.color}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs font-medium text-slate-600">
              Quantity
              <input type="number" min="1" step="1" value={draftLine.quantity} onChange={(event) => setDraftLine((current) => ({ ...current, quantity: event.target.value }))} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
            <label className="text-xs font-medium text-slate-600">
              Gross per unit (NPR)
              <input type="number" min="0.01" step="0.01" value={draftLine.grossAmount} onChange={(event) => setDraftLine((current) => ({ ...current, grossAmount: event.target.value }))} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
          </div>
          {vatBill && (
            <label className="block max-w-xs text-xs font-medium text-slate-600">
              VAT per unit (NPR)
              <input type="number" min="0" step="0.01" value={draftLine.vatAmount} onChange={(event) => setDraftLine((current) => ({ ...current, vatAmount: event.target.value }))} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </label>
          )}
          <p className="text-xs text-slate-500">Gross and VAT totals are calculated as quantity × per-unit amount.</p>
          <button type="button" onClick={addLine} className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50">Add variant</button>
          {lines.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-left text-sm">
                <thead className="text-xs uppercase text-slate-500"><tr><th className="py-2">Product / SKU</th><th>Qty</th><th>Gross total</th><th>VAT total</th><th /></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {lines.map((line, index) => (
                    <tr key={`${line.productId}|${line.size}|${line.color}`}>
                      <td className="py-2">{line.productName} · {line.size} / {line.color}</td>
                      <td>{line.quantity}</td>
                      <td>Rs {money(line.grossAmount)}</td>
                      <td>Rs {money(line.vatAmount)}</td>
                      <td className="text-right"><button type="button" onClick={() => removeLine(index)} className="text-rose-700 underline">Remove</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </fieldset>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm font-medium text-slate-700">
            <input type="checkbox" checked={vatBill} onChange={(event) => setVatBill(event.target.checked)} />
            Supplier issued a VAT bill
          </label>
          {vatBill && <p className="text-xs text-amber-800">Input VAT is not claimed until the invoice is verified; stock remains in VAT review hold meanwhile.</p>}
        </div>
        {vatBill && (
          <div className="grid gap-3 md:grid-cols-3">
            <label className="text-sm font-medium text-slate-700">Supplier VAT number
              <input inputMode="numeric" pattern="[0-9]{9}" maxLength={9} value={supplierVatNumber} onChange={(event) => setSupplierVatNumber(event.target.value)} required className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
            </label>
            <label className="text-sm font-medium text-slate-700">Invoice VAT rate (%)
              <input type="number" min="0.01" max="100" step="0.01" value={vatRate} onChange={(event) => setVatRate(event.target.value)} required className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
            </label>
            <label className="text-sm font-medium text-slate-700 md:col-span-3">Invoice evidence URL
              <input type="url" value={invoiceEvidenceUrl} onChange={(event) => setInvoiceEvidenceUrl(event.target.value)} required className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
            </label>
          </div>
        )}

        <div className="grid gap-3 md:grid-cols-3">
          <label className="text-sm font-medium text-slate-700">Upfront payment (NPR)
            <input type="number" min="0" max={grossTotal || undefined} step="0.01" value={paidAmount} onChange={(event) => setPaidAmount(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
          </label>
          <label className="text-sm font-medium text-slate-700">Paid from Treasury
            <select value={paidFromAccountId} onChange={(event) => setPaidFromAccountId(event.target.value)} disabled={Number(paidAmount) <= 0} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 disabled:bg-slate-50">
              <option value="">Select account</option>
              {treasuryAccounts.map((account) => <option key={account.id} value={account.id}>{account.accountName} · available Rs {money(Number(account.currentBalance) - Number(account.reservedBalance))}</option>)}
            </select>
          </label>
          <div className="rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
            <p>Gross purchase: <strong>Rs {money(grossTotal)}</strong></p>
            <p>Input VAT pending: <strong>Rs {money(vatTotal)}</strong></p>
            <p>Remaining payable: <strong>Rs {money(remainingPayable)}</strong></p>
          </div>
        </div>
        <button type="submit" disabled={saving || loading || !lines.length} className="rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50">
          {saving ? "Recording..." : "Receive goods and post purchase"}
        </button>
      </form>

      <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-base font-semibold text-slate-900">Recent Admin Hub purchases</h2>
        {loading ? <p className="text-sm text-slate-500">Loading purchases…</p> : purchases.length === 0 ? (
          <p className="text-sm text-slate-500">No goods purchases recorded.</p>
        ) : purchases.map((purchase) => (
          <article key={purchase.id} className="rounded-lg border border-slate-200 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="font-semibold text-slate-900">{purchase.supplierName} · {purchase.invoiceNumber || purchase.id.slice(-8)}</h3>
                <p className="mt-1 text-xs text-slate-500">{new Date(purchase.purchaseDate).toLocaleDateString()} · {purchase.lines.length} SKU lines · {purchase.stockLocation?.kind?.replaceAll("_", " ")}</p>
                <p className="mt-1 text-sm text-slate-700">Gross Rs {money(purchase.grossAmount)} · paid Rs {money(purchase.paidAmount)} · payable Rs {money(purchase.payableAmount)}</p>
                {purchase.journalEntryId && <p className="text-xs text-slate-500">Journal: {purchase.journalEntryId}</p>}
              </div>
              <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${purchase.vatStatus === "PENDING_REVIEW" ? "bg-amber-100 text-amber-900" : purchase.vatStatus === "VERIFIED" ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-700"}`}>
                VAT {purchase.vatStatus.replaceAll("_", " ")}
              </span>
            </div>
            {purchase.vatStatus === "PENDING_REVIEW" && (
              <div className="mt-3 flex flex-wrap gap-2">
                <input value={reviewReasons[purchase.id] || ""} onChange={(event) => setReviewReasons((current) => ({ ...current, [purchase.id]: event.target.value }))} placeholder="Invoice review reason" className="min-w-60 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                <button type="button" disabled={reviewingId === purchase.id} onClick={() => reviewVat(purchase, "APPROVE")} className="rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50">Verify VAT</button>
                <button type="button" disabled={reviewingId === purchase.id} onClick={() => reviewVat(purchase, "REJECT")} className="rounded-lg border border-rose-300 px-3 py-2 text-sm font-semibold text-rose-700 disabled:opacity-50">Reject claim</button>
              </div>
            )}
          </article>
        ))}
      </section>
    </main>
  );
};

export default AdminGoods;
