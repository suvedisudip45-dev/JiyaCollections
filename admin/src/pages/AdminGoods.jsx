/* eslint-disable react/prop-types */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { Printer } from "lucide-react";
import { toast } from "react-toastify";
import { backendUrl } from "../App";
import AdminGoodsQrLabelPrintModal from "../components/AdminGoodsQrLabelPrintModal";
import {
  addDecimalStrings,
  compareDecimalStrings,
  multiplyDecimalStringByInteger,
  subtractDecimalStrings,
} from "../utils/decimalDisplay";

const requestKey = () => globalThis.crypto?.randomUUID?.() || `goods-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const money = (value) => Number(value || 0).toLocaleString("en-NP", { maximumFractionDigits: 2 });
const calculationAmount = (value) => {
  const amount = String(value ?? "0").trim();
  if (!/^\d+(?:\.\d{0,2})?$/.test(amount)) return "0";
  return amount.endsWith(".") ? `${amount}0` : amount;
};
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
  const [invoiceType, setInvoiceType] = useState("NO_TAX_BILL");
  const [supplierVatNumber, setSupplierVatNumber] = useState("");
  const [supplierPanNumber, setSupplierPanNumber] = useState("");
  const [invoiceEvidenceUrl, setInvoiceEvidenceUrl] = useState("");
  const [vatRate, setVatRate] = useState("");
  const [landedCostAmount, setLandedCostAmount] = useState("0");
  const [paidAmount, setPaidAmount] = useState("0");
  const [paidFromAccountId, setPaidFromAccountId] = useState("");
  const [draftLine, setDraftLine] = useState(emptyLine());
  const [lines, setLines] = useState([]);
  const [reviewReasons, setReviewReasons] = useState({});
  const [freightForms, setFreightForms] = useState({});
  const [submittingFreightId, setSubmittingFreightId] = useState("");
  const [printingPurchase, setPrintingPurchase] = useState(null);
  const purchaseIdempotencyKey = useRef("");

  const vatBill = invoiceType === "VAT";
  const selectedProduct = products.find((product) => product.id === draftLine.productId);
  const selectedVariant = selectedProduct?.variants.find((variant) => (
    `${variant.size}|${variant.color}` === draftLine.variantKey
  ));
  const grossTotal = useMemo(() => lines.reduce(
    (sum, line) => addDecimalStrings(sum, line.grossAmount || "0"),
    "0",
  ), [lines]);
  const vatTotal = useMemo(() => lines.reduce(
    (sum, line) => addDecimalStrings(sum, line.vatAmount || "0"),
    "0",
  ), [lines]);
  const landedCostForCalculation = calculationAmount(landedCostAmount);
  const paidForCalculation = calculationAmount(paidAmount);
  const totalPurchaseCost = addDecimalStrings(grossTotal, landedCostForCalculation);
  const remainingPayable = compareDecimalStrings(totalPurchaseCost, paidForCalculation) > 0
    ? subtractDecimalStrings(totalPurchaseCost, paidForCalculation)
    : "0";

  const changeInvoiceType = (nextInvoiceType) => {
    setInvoiceType(nextInvoiceType);
    if (nextInvoiceType !== "VAT") {
      setDraftLine((current) => ({ ...current, vatAmount: "" }));
      setLines((current) => current.map((line) => ({ ...line, vatAmount: "0" })));
    }
  };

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
    const paid = String(paidAmount || "0").trim();
    const landedCost = String(landedCostAmount || "0").trim();
    const validMoney = /^\d+(?:\.\d{1,2})?$/;
    if (!validMoney.test(landedCost) || !validMoney.test(paid) ||
        compareDecimalStrings(paid, totalPurchaseCost) > 0 ||
        (compareDecimalStrings(paid, "0") > 0 && !paidFromAccountId)) {
      toast.error("Enter a valid upfront payment and select its Treasury account.");
      return;
    }
    if (vatBill && (!supplierVatNumber || !invoiceNumber || !invoiceEvidenceUrl || !vatRate ||
        compareDecimalStrings(vatTotal, "0") <= 0)) {
      toast.error("A VAT bill requires its supplier VAT number, invoice reference, evidence URL, rate, and line VAT amounts.");
      return;
    }
    if (invoiceType === "PAN" && (!supplierPanNumber || !invoiceNumber)) {
      toast.error("A PAN bill requires the supplier PAN number and invoice or bill reference.");
      return;
    }
    setSaving(true);
    if (!purchaseIdempotencyKey.current) purchaseIdempotencyKey.current = requestKey();
    try {
      await axios.post(`${backendUrl}/api/admin-goods/purchases`, {
        supplierName: supplierName.trim(),
        invoiceNumber: invoiceNumber.trim(),
        purchaseDate,
        invoiceType,
        vatBill,
        supplierVatNumber: vatBill ? supplierVatNumber.trim() : "",
        supplierPanNumber: invoiceType === "PAN" ? supplierPanNumber.trim() : "",
        invoiceEvidenceUrl: invoiceEvidenceUrl.trim(),
        vatRate: vatBill ? vatRate : null,
        landedCostAmount: landedCost,
        paidAmount: paid,
        paidFromAccountId: compareDecimalStrings(paid, "0") > 0 ? paidFromAccountId : null,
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
        : invoiceType === "PAN"
          ? "PAN-bill goods received into Admin Hub and purchase accounting posted."
          : "Goods received into Admin Hub and purchase accounting posted.");
      setSupplierName("");
      setInvoiceNumber("");
      setPurchaseDate(new Date().toISOString().slice(0, 10));
      setInvoiceType("NO_TAX_BILL");
      setSupplierVatNumber("");
      setSupplierPanNumber("");
      setInvoiceEvidenceUrl("");
      setVatRate("");
      setLandedCostAmount("0");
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

  const updateFreightForm = (purchaseId, field, value) => {
    setFreightForms((current) => ({
      ...current,
      [purchaseId]: {
        carrierName: "",
        invoiceNumber: "",
        invoiceEvidenceUrl: "",
        billDate: new Date().toISOString().slice(0, 10),
        vatBill: false,
        supplierVatNumber: "",
        freightAmount: "",
        vatAmount: "0",
        vatRate: "",
        paidAmount: "0",
        paidFromAccountId: "",
        ...current[purchaseId],
        [field]: value,
      },
    }));
  };

  const submitFreightBill = async (purchase) => {
    const form = freightForms[purchase.id] || {};
    if (!form.carrierName?.trim() || !form.invoiceNumber?.trim() || !form.invoiceEvidenceUrl?.trim() ||
        !form.freightAmount || !form.billDate ||
        (form.vatBill && (!form.supplierVatNumber || !form.vatRate || compareDecimalStrings(form.vatAmount || "0", "0") <= 0)) ||
        (compareDecimalStrings(form.paidAmount || "0", "0") > 0 && !form.paidFromAccountId)) {
      toast.error("Complete the carrier invoice, evidence, freight amount, VAT fields, and Treasury payment.");
      return;
    }
    setSubmittingFreightId(purchase.id);
    try {
      await axios.post(`${backendUrl}/api/admin-goods/purchases/${purchase.id}/freight-bills`, {
        carrierName: form.carrierName.trim(),
        invoiceNumber: form.invoiceNumber.trim(),
        invoiceEvidenceUrl: form.invoiceEvidenceUrl.trim(),
        billDate: form.billDate,
        vatBill: form.vatBill,
        supplierVatNumber: form.vatBill ? form.supplierVatNumber.trim() : "",
        freightAmount: form.freightAmount,
        vatAmount: form.vatBill ? form.vatAmount : "0",
        vatRate: form.vatBill ? form.vatRate : "0",
        paidAmount: form.paidAmount || "0",
        paidFromAccountId: compareDecimalStrings(form.paidAmount || "0", "0") > 0 ? form.paidFromAccountId : null,
      }, { headers: { token, "Idempotency-Key": requestKey() } });
      toast.success("Freight bill, cost true-up, payable, and accounting posted.");
      setFreightForms((current) => ({ ...current, [purchase.id]: undefined }));
      await loadData();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not record the freight bill.");
    } finally {
      setSubmittingFreightId("");
    }
  };

  const reviewFreightVat = async (bill, decision) => {
    const reason = String(reviewReasons[`freight-${bill.id}`] || "").trim();
    if (reason.length < 3) {
      toast.error("Enter a freight VAT review reason of at least 3 characters.");
      return;
    }
    setReviewingId(bill.id);
    try {
      await axios.patch(`${backendUrl}/api/admin-goods/freight-bills/${bill.id}/vat-review`, {
        decision,
        reason,
      }, { headers: { token } });
      toast.success(decision === "APPROVE"
        ? "Freight input VAT verified and costs adjusted."
        : "Freight VAT rejected; gross freight cost retained.");
      await loadData();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not review the freight VAT bill.");
    } finally {
      setReviewingId("");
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
          Record goods purchases, capitalized inbound costs, upfront Treasury payment, and any supplier payable. Gift purchasing and transfers use separate workflows.
        </p>
        <p className="mt-2 text-xs text-slate-500">
          Catalog descriptions and selling details remain managed in <a className="font-semibold text-blue-700 underline" href="/list">Product Catalog</a>. Unpublished products can be purchased but cannot be transferred until published. A VAT-bill purchase is held out of transferable stock until its invoice is reviewed.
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
            <input value={invoiceNumber} onChange={(event) => setInvoiceNumber(event.target.value)} maxLength={191} required={invoiceType !== "NO_TAX_BILL"} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
          </label>
        </div>

        <section className="rounded-xl border border-slate-200 bg-slate-50 p-4">
          <div className="mb-3">
            <h3 className="text-sm font-semibold text-slate-900">Supplier bill type</h3>
            <p className="mt-1 text-xs text-slate-600">Choose what the supplier issued so tax documents and input VAT are recorded correctly.</p>
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            {[
              ["VAT", "VAT invoice", "Input VAT requires review before it is claimed."],
              ["PAN", "PAN bill", "Record supplier PAN; no input VAT is claimed."],
              ["NO_TAX_BILL", "No VAT/PAN bill", "Record a purchase without a tax invoice."],
            ].map(([value, label, description]) => (
              <button
                key={value}
                type="button"
                aria-pressed={invoiceType === value}
                onClick={() => changeInvoiceType(value)}
                className={`rounded-lg border p-3 text-left transition ${invoiceType === value ? "border-indigo-700 bg-indigo-50 ring-1 ring-indigo-700" : "border-slate-200 bg-white hover:border-slate-400"}`}
              >
                <span className="block text-sm font-semibold text-slate-900">{label}</span>
                <span className="mt-1 block text-xs text-slate-600">{description}</span>
              </button>
            ))}
          </div>
        </section>

        <fieldset className="space-y-3 rounded-lg border border-slate-200 p-4">
          <legend className="px-1 text-sm font-semibold text-slate-800">Goods and COGS</legend>
          <div className="grid gap-3 md:grid-cols-5">
            <label className="text-xs font-medium text-slate-600 md:col-span-2">
              Catalog product
              <select value={draftLine.productId} onChange={(event) => setDraftLine({ ...emptyLine(), productId: event.target.value })} required className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
                <option value="">Select product</option>
                {products.map((product) => <option key={product.id} value={product.id}>{product.name}{product.published ? "" : " · unpublished"}</option>)}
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
          <p className="text-xs text-slate-500">Enter the supplier&apos;s gross unit amount. For VAT invoices, enter the VAT portion per unit separately; totals are quantity × per-unit amount.</p>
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
        {invoiceType === "PAN" && (
          <div className="grid gap-3 md:grid-cols-2">
            <label className="text-sm font-medium text-slate-700">Supplier PAN number
              <input inputMode="numeric" pattern="[0-9]{9}" maxLength={9} value={supplierPanNumber} onChange={(event) => setSupplierPanNumber(event.target.value)} required className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
            </label>
            <label className="text-sm font-medium text-slate-700">Bill evidence URL <span className="font-normal text-slate-500">(optional)</span>
              <input type="url" value={invoiceEvidenceUrl} onChange={(event) => setInvoiceEvidenceUrl(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
            </label>
          </div>
        )}

        <div className="grid gap-3 md:grid-cols-4">
          <label className="text-sm font-medium text-slate-700">Inbound freight / customs (NPR)
            <input type="number" min="0" step="0.01" value={landedCostAmount} onChange={(event) => setLandedCostAmount(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
          </label>
          <label className="text-sm font-medium text-slate-700">Upfront payment (NPR)
            <input type="number" min="0" max={Number(totalPurchaseCost) || undefined} step="0.01" value={paidAmount} onChange={(event) => setPaidAmount(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2" />
          </label>
          <label className="text-sm font-medium text-slate-700">Paid from Treasury
            <select value={paidFromAccountId} onChange={(event) => setPaidFromAccountId(event.target.value)} disabled={Number(paidAmount) <= 0} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 disabled:bg-slate-50">
              <option value="">Select account</option>
              {treasuryAccounts.map((account) => <option key={account.id} value={account.id}>{account.accountName} · available Rs {money(Number(account.currentBalance) - Number(account.reservedBalance))}</option>)}
            </select>
          </label>
          <div className="rounded-lg bg-slate-50 p-3 text-sm text-slate-700 md:col-span-2">
            <p>Gross purchase: <strong>Rs {money(grossTotal)}</strong></p>
            <p>Landed cost: <strong>Rs {money(landedCostForCalculation)}</strong></p>
            <p>Total purchase cost: <strong>Rs {money(totalPurchaseCost)}</strong></p>
            <p>Input VAT pending: <strong>Rs {money(vatTotal)}</strong></p>
            <p>Remaining payable: <strong>Rs {money(remainingPayable)}</strong></p>
          </div>
        </div>
        <p className="text-xs text-slate-500">Landed cost is allocated across variants by net goods cost and capitalized in inventory. Enter only non-VAT landed costs included on this supplier bill; separately billed freight or freight VAT is not supported here.</p>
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
                <p className="mt-1 text-xs text-slate-500">
                  {purchase.invoiceType === "VAT" ? "VAT invoice" : purchase.invoiceType === "PAN" ? "PAN bill" : "No VAT/PAN bill"}
                  {purchase.supplierVatNumber && ` · Supplier VAT ${purchase.supplierVatNumber}`}
                  {purchase.supplierPanNumber && ` · Supplier PAN ${purchase.supplierPanNumber}`}
                </p>
                <p className="mt-1 text-sm text-slate-700">Goods Rs {money(purchase.grossAmount)} · landed Rs {money(purchase.landedCostAmount)} · total Rs {money(Number(purchase.grossAmount) + Number(purchase.landedCostAmount))} · paid Rs {money(purchase.paidAmount)} · payable Rs {money(purchase.payableAmount)}</p>
                {purchase.journalEntryId && <p className="text-xs text-slate-500">Journal: {purchase.journalEntryId}</p>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-700">
                  {purchase.invoiceType === "VAT" ? "VAT invoice" : purchase.invoiceType === "PAN" ? "PAN · no input VAT" : "No tax invoice"}
                </span>
                {purchase.invoiceType === "VAT" && (
                  <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${purchase.vatStatus === "PENDING_REVIEW" ? "bg-amber-100 text-amber-900" : purchase.vatStatus === "VERIFIED" ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-700"}`}>
                    Input VAT {purchase.vatStatus.replaceAll("_", " ")}
                  </span>
                )}
                {purchase.invoiceType === "PAN" && (
                  <span className="rounded-full bg-blue-50 px-2.5 py-1 text-xs font-semibold text-blue-800">
                    Supplier PAN {purchase.supplierPanNumber}
                  </span>
                )}
                {purchase.invoiceType === "NO_TAX_BILL" && (
                  <span className="rounded-full bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-600">
                    VAT not claimed
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setPrintingPurchase(purchase)}
                  disabled={!purchase.lines?.length}
                  className="inline-flex items-center gap-2 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  <Printer className="h-4 w-4" />
                  Print QR labels
                </button>
              </div>
            </div>
            {purchase.vatStatus === "PENDING_REVIEW" && (
              <div className="mt-3 flex flex-wrap gap-2">
                <input value={reviewReasons[purchase.id] || ""} onChange={(event) => setReviewReasons((current) => ({ ...current, [purchase.id]: event.target.value }))} placeholder="Invoice review reason" className="min-w-60 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                <button type="button" disabled={reviewingId === purchase.id} onClick={() => reviewVat(purchase, "APPROVE")} className="rounded-lg bg-emerald-700 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50">Verify VAT</button>
                <button type="button" disabled={reviewingId === purchase.id} onClick={() => reviewVat(purchase, "REJECT")} className="rounded-lg border border-rose-300 px-3 py-2 text-sm font-semibold text-rose-700 disabled:opacity-50">Reject claim</button>
              </div>
            )}
            <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3">
              <h4 className="text-sm font-semibold text-slate-800">Separate carrier freight / customs bill</h4>
              <p className="mt-1 text-xs text-slate-500">Supports a bill received after goods; base freight adjusts consumed COGS and remaining/transferred inventory, with an audit trail.</p>
              <div className="mt-3 grid gap-2 md:grid-cols-4">
                {["carrierName", "invoiceNumber", "invoiceEvidenceUrl", "freightAmount"].map((field) => (
                  <input
                    key={field}
                    type={field === "freightAmount" ? "number" : "text"}
                    min={field === "freightAmount" ? "0.01" : undefined}
                    step={field === "freightAmount" ? "0.01" : undefined}
                    value={freightForms[purchase.id]?.[field] || ""}
                    onChange={(event) => updateFreightForm(purchase.id, field, event.target.value)}
                    placeholder={{ carrierName: "Carrier", invoiceNumber: "Carrier invoice", invoiceEvidenceUrl: "Evidence URL", freightAmount: "Freight amount" }[field]}
                    className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                ))}
                <input type="date" value={freightForms[purchase.id]?.billDate || new Date().toISOString().slice(0, 10)} onChange={(event) => updateFreightForm(purchase.id, "billDate", event.target.value)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                <label className="flex items-center gap-2 text-sm text-slate-700">
                  <input type="checkbox" checked={Boolean(freightForms[purchase.id]?.vatBill)} onChange={(event) => updateFreightForm(purchase.id, "vatBill", event.target.checked)} />
                  VAT bill
                </label>
                {freightForms[purchase.id]?.vatBill && (
                  <>
                    <input inputMode="numeric" maxLength={9} value={freightForms[purchase.id]?.supplierVatNumber || ""} onChange={(event) => updateFreightForm(purchase.id, "supplierVatNumber", event.target.value)} placeholder="Carrier 9-digit VAT" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                    <input type="number" min="0.01" step="0.01" value={freightForms[purchase.id]?.vatRate || ""} onChange={(event) => updateFreightForm(purchase.id, "vatRate", event.target.value)} placeholder="VAT rate %" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                    <input type="number" min="0" step="0.01" value={freightForms[purchase.id]?.vatAmount || "0"} onChange={(event) => updateFreightForm(purchase.id, "vatAmount", event.target.value)} placeholder="VAT amount" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                  </>
                )}
                <input type="number" min="0" step="0.01" value={freightForms[purchase.id]?.paidAmount || "0"} onChange={(event) => updateFreightForm(purchase.id, "paidAmount", event.target.value)} placeholder="Upfront payment" className="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
                <select value={freightForms[purchase.id]?.paidFromAccountId || ""} onChange={(event) => updateFreightForm(purchase.id, "paidFromAccountId", event.target.value)} disabled={compareDecimalStrings(freightForms[purchase.id]?.paidAmount || "0", "0") <= 0} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
                  <option value="">Paid from Treasury</option>
                  {treasuryAccounts.map((account) => <option key={account.id} value={account.id}>{account.accountName}</option>)}
                </select>
                <button type="button" disabled={submittingFreightId === purchase.id} onClick={() => submitFreightBill(purchase)} className="rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50">{submittingFreightId === purchase.id ? "Posting..." : "Record freight bill"}</button>
              </div>
              {(purchase.inboundFreightBills || []).map((bill) => (
                <div key={bill.id} className="mt-3 rounded-md border border-slate-200 bg-white p-3 text-xs text-slate-600">
                  <p>{bill.carrierName} · {bill.invoiceNumber} · Rs {money(bill.grossAmount)} · VAT {bill.vatStatus.replaceAll("_", " ")}</p>
                  {bill.vatStatus === "PENDING_REVIEW" && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <input value={reviewReasons[`freight-${bill.id}`] || ""} onChange={(event) => setReviewReasons((current) => ({ ...current, [`freight-${bill.id}`]: event.target.value }))} placeholder="Freight VAT review reason" className="min-w-60 flex-1 rounded-lg border border-slate-300 px-2 py-1.5" />
                      <button type="button" onClick={() => reviewFreightVat(bill, "APPROVE")} className="rounded-md bg-emerald-700 px-2 py-1.5 font-semibold text-white">Verify</button>
                      <button type="button" onClick={() => reviewFreightVat(bill, "REJECT")} className="rounded-md border border-rose-300 px-2 py-1.5 font-semibold text-rose-700">Reject</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </article>
        ))}
      </section>
      {printingPurchase && (
        <AdminGoodsQrLabelPrintModal
          purchase={printingPurchase}
          onClose={() => setPrintingPurchase(null)}
        />
      )}
    </main>
  );
};

export default AdminGoods;
