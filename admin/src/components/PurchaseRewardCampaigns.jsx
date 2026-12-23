import { useCallback, useEffect, useMemo, useState } from "react";
import axios from "axios";
import { Gift, LoaderCircle, Pencil, Plus, RefreshCw, Upload } from "lucide-react";
import { toast } from "react-toastify";
import { backendUrl, currency } from "../App";

const emptyForm = () => {
  const now = new Date();
  const later = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  return {
    id: "",
    name: "",
    description: "",
    terms: "",
    triggerType: "ORDER_VALUE",
    minimumSpend: "",
    productIds: [],
    minimumProductQuantity: "1",
    loyaltyTierName: "",
    rewardMode: "GUARANTEED",
    winProbabilityPercent: "10",
    rewardTitle: "",
    rewardDescription: "",
    startsAt: toLocalInputValue(now),
    endsAt: toLocalInputValue(later),
    maxAwards: "",
    isActive: false,
  };
};

function toLocalInputValue(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

const voucherStatusLabels = {
  AVAILABLE: "available",
  RESERVED: "reserved",
  ISSUED: "issued",
  REVOKED: "revoked",
};

// The admin package supplies route props through its existing page router.
// eslint-disable-next-line react/prop-types
const PurchaseRewardCampaigns = ({ token }) => {
  const [campaigns, setCampaigns] = useState([]);
  const [products, setProducts] = useState([]);
  const [levels, setLevels] = useState([]);
  const [form, setForm] = useState(emptyForm);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [codeCampaign, setCodeCampaign] = useState(null);
  const [codes, setCodes] = useState("");
  const [uploadingCodes, setUploadingCodes] = useState(false);

  const fetchData = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setLoadError("");
    try {
      const [campaignResponse, productResponse, levelResponse] = await Promise.all([
        axios.get(`${backendUrl}/api/admin/gifts/reward-campaigns`, { headers: { token } }),
        axios.get(`${backendUrl}/api/product/list`, { headers: { token }, params: { limit: 500 } }),
        axios.get(`${backendUrl}/api/loyalty/levels`, { headers: { token } }),
      ]);
      setCampaigns(campaignResponse.data.campaigns || []);
      setProducts(productResponse.data.products || []);
      setLevels(levelResponse.data.levels || []);
    } catch (error) {
      const message = error.response?.data?.message || "Unable to load scheduled reward promotions.";
      setLoadError(message);
      toast.error(message);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { fetchData(); }, [fetchData]);

  const productNames = useMemo(() => new Map(products.map((product) => [
    product._id || product.id,
    product.name || product.title || "Product",
  ])), [products]);

  const editCampaign = (campaign) => setForm({
    id: campaign.id,
    name: campaign.name || "",
    description: campaign.description || "",
    terms: campaign.terms || "",
    triggerType: campaign.triggerType,
    minimumSpend: String(campaign.minimumSpend || ""),
    productIds: Array.isArray(campaign.productIds) ? campaign.productIds : [],
    minimumProductQuantity: String(campaign.minimumProductQuantity || 1),
    loyaltyTierName: campaign.loyaltyTierName || "",
    rewardMode: campaign.rewardMode,
    winProbabilityPercent: campaign.winProbabilityBps == null
      ? "10"
      : String(Number(campaign.winProbabilityBps) / 100),
    rewardTitle: campaign.rewardTitle || "",
    rewardDescription: campaign.rewardDescription || "",
    startsAt: toLocalInputValue(campaign.startsAt),
    endsAt: toLocalInputValue(campaign.endsAt),
    maxAwards: campaign.maxAwards == null ? "" : String(campaign.maxAwards),
    isActive: Boolean(campaign.isActive),
  });

  const saveCampaign = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      const payload = {
        ...form,
        startsAt: new Date(form.startsAt).toISOString(),
        endsAt: new Date(form.endsAt).toISOString(),
        minimumSpend: Number(form.minimumSpend || 0),
        minimumProductQuantity: Number(form.minimumProductQuantity || 1),
        winProbabilityBps: form.rewardMode === "CHANCE"
          ? Math.round(Number(form.winProbabilityPercent) * 100)
          : null,
        maxAwards: form.maxAwards === "" ? null : Number(form.maxAwards),
        isActive: Boolean(form.id && form.isActive),
      };
      const response = await axios.post(`${backendUrl}/api/admin/gifts/reward-campaigns`, payload, {
        headers: { token },
      });
      if (!response.data.success) throw new Error(response.data.message || "Could not save promotion.");
      toast.success(form.id
        ? "Promotion updated."
        : "Draft saved. Add voucher codes, then edit the draft to activate it.");
      setForm(emptyForm());
      await fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Could not save promotion.");
    } finally {
      setSaving(false);
    }
  };

  const uploadCodes = async (event) => {
    event.preventDefault();
    if (!codeCampaign) return;
    const codeList = codes.split(/\r?\n/).map((code) => code.trim()).filter(Boolean);
    if (!codeList.length) {
      toast.error("Enter at least one voucher code, one code per line.");
      return;
    }
    setUploadingCodes(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/admin/gifts/reward-campaigns/${codeCampaign.id}/codes`,
        { codes: codeList },
        { headers: { token } },
      );
      if (!response.data.success) throw new Error(response.data.message || "Could not upload voucher codes.");
      toast.success(`${response.data.insertedCount} code(s) added; ${response.data.duplicatesSkipped} duplicate(s) skipped.`);
      setCodes("");
      setCodeCampaign(null);
      await fetchData();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Could not upload voucher codes.");
    } finally {
      setUploadingCodes(false);
    }
  };

  const updateForm = (key, value) => setForm((current) => ({ ...current, [key]: value }));
  const updateTriggerType = (triggerType) => setForm((current) => ({
    ...current,
    triggerType,
    ...(triggerType !== "PRODUCT_PURCHASE" && current.rewardMode === "CHANCE"
      ? { rewardMode: "GUARANTEED" }
      : {}),
  }));

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm leading-6 text-amber-950">
        Purchase promotions use the accepted merchandise total after discounts, excluding delivery. A purchase-time snapshot is retained; winning codes are reserved immediately and shown to customers only after every order in the checkout is delivered and paid. Codes are encrypted at rest.
      </div>
      <div className="grid gap-5 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
        <form onSubmit={saveCampaign} className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
          <div>
            <h2 className="font-bold text-slate-900">{form.id ? "Edit reward promotion" : "Create reward promotion"}</h2>
            <p className="mt-1 text-xs leading-5 text-slate-500">Create the campaign as a draft, upload voucher codes, then activate it.</p>
          </div>
          <label className="block text-xs font-semibold text-slate-700">Promotion name
            <input required maxLength="160" value={form.name} onChange={(event) => updateForm("name", event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-700">Trigger
              <select value={form.triggerType} onChange={(event) => updateTriggerType(event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm">
                <option value="ORDER_VALUE">Minimum order value</option>
                <option value="PRODUCT_PURCHASE">Specific product purchase</option>
                <option value="LOYALTY_TIER">Loyalty tier</option>
              </select>
            </label>
            <label className="text-xs font-semibold text-slate-700">Reward mode
              <select value={form.rewardMode} onChange={(event) => updateForm("rewardMode", event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm">
                <option value="GUARANTEED">Guaranteed while available</option>
                {form.triggerType === "PRODUCT_PURCHASE" && <option value="CHANCE">Chance to win</option>}
              </select>
            </label>
          </div>
          {form.triggerType === "ORDER_VALUE" && (
            <label className="block text-xs font-semibold text-slate-700">Minimum merchandise spend ({currency})
              <input required min="0.01" step="0.01" type="number" value={form.minimumSpend} onChange={(event) => updateForm("minimumSpend", event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
            </label>
          )}
          {form.triggerType === "PRODUCT_PURCHASE" && (
            <div className="space-y-3">
              <label className="block text-xs font-semibold text-slate-700">Eligible product(s)
                <select multiple required value={form.productIds} onChange={(event) => updateForm("productIds", Array.from(event.target.selectedOptions, (option) => option.value))} className="mt-1.5 min-h-36 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm">
                  {products.map((product) => {
                    const id = product._id || product.id;
                    return <option key={id} value={id}>{product.name || product.title || id}</option>;
                  })}
                </select>
              </label>
              <label className="block text-xs font-semibold text-slate-700">Minimum quantity of any selected product
                <input required min="1" step="1" type="number" value={form.minimumProductQuantity} onChange={(event) => updateForm("minimumProductQuantity", event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
              </label>
            </div>
          )}
          {form.triggerType === "LOYALTY_TIER" && (
            <label className="block text-xs font-semibold text-slate-700">Eligible loyalty tier
              <select required value={form.loyaltyTierName} onChange={(event) => updateForm("loyaltyTierName", event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm">
                <option value="">Choose a tier</option>
                {levels.map((level) => <option key={level.id} value={level.name}>{level.name}</option>)}
              </select>
            </label>
          )}
          {form.rewardMode === "CHANCE" && (
            <label className="block text-xs font-semibold text-slate-700">Chance to win (% per qualifying checkout)
              <input required min="0.01" max="99.99" step="0.01" type="number" value={form.winProbabilityPercent} onChange={(event) => updateForm("winProbabilityPercent", event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
            </label>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-700">Reward title
              <input required maxLength="160" value={form.rewardTitle} onChange={(event) => updateForm("rewardTitle", event.target.value)} placeholder="Movie ticket" className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
            </label>
            <label className="text-xs font-semibold text-slate-700">Maximum awards (optional)
              <input min="1" step="1" type="number" value={form.maxAwards} onChange={(event) => updateForm("maxAwards", event.target.value)} placeholder="No campaign cap" className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
            </label>
          </div>
          <label className="block text-xs font-semibold text-slate-700">Reward description
            <textarea rows="2" value={form.rewardDescription} onChange={(event) => updateForm("rewardDescription", event.target.value)} className="mt-1.5 w-full resize-y rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
          </label>
          <label className="block text-xs font-semibold text-slate-700">Offer terms (shown to the customer)
            <textarea rows="3" value={form.terms} onChange={(event) => updateForm("terms", event.target.value)} className="mt-1.5 w-full resize-y rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
          </label>
          <label className="block text-xs font-semibold text-slate-700">Internal description
            <textarea rows="2" value={form.description} onChange={(event) => updateForm("description", event.target.value)} className="mt-1.5 w-full resize-y rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-xs font-semibold text-slate-700">Starts at
              <input required type="datetime-local" value={form.startsAt} onChange={(event) => updateForm("startsAt", event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
            </label>
            <label className="text-xs font-semibold text-slate-700">Ends at
              <input required type="datetime-local" value={form.endsAt} onChange={(event) => updateForm("endsAt", event.target.value)} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-sm" />
            </label>
          </div>
          {form.id && (
            <label className="flex items-center gap-2 text-xs font-semibold text-slate-700">
              <input type="checkbox" checked={form.isActive} onChange={(event) => updateForm("isActive", event.target.checked)} className="h-4 w-4 rounded border-slate-300 text-emerald-700" />
              Promotion active
            </label>
          )}
          <div className="flex gap-2">
            <button disabled={saving} className="inline-flex min-h-10 flex-1 items-center justify-center gap-2 rounded-lg bg-slate-950 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-800 disabled:opacity-60">
              {saving ? <LoaderCircle className="h-4 w-4 animate-spin" /> : form.id ? <Pencil className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {form.id ? "Save promotion" : "Create draft"}
            </button>
            {form.id && <button type="button" onClick={() => setForm(emptyForm())} className="rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-600">Cancel</button>}
          </div>
        </form>

        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
            <div><h2 className="font-bold text-slate-900">Scheduled promotions <span className="ml-1 text-xs font-medium text-slate-400">{campaigns.length}</span></h2><p className="mt-1 text-xs text-slate-500">One draw and at most one reward per qualifying checkout.</p></div>
            <button type="button" onClick={fetchData} disabled={loading} title="Refresh promotions" className="rounded-md p-2 text-slate-500 hover:bg-slate-100"><RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /></button>
          </div>
          {loading ? <div className="flex min-h-40 items-center justify-center gap-2 text-sm text-slate-500"><LoaderCircle className="h-4 w-4 animate-spin" /> Loading</div> :
            campaigns.length ? <div className="divide-y divide-slate-100">{campaigns.map((campaign) => {
              const vouchers = campaign.voucherCounts || {};
              const outcomes = campaign.outcomeCounts || {};
              const triggerText = campaign.triggerType === "ORDER_VALUE"
                ? `Order spend ≥ ${currency}${Number(campaign.minimumSpend).toLocaleString()}`
                : campaign.triggerType === "PRODUCT_PURCHASE"
                  ? `${(campaign.productIds || []).map((id) => productNames.get(id) || "Product").join(", ")} · qty ${campaign.minimumProductQuantity}+`
                  : `Loyalty tier: ${campaign.loyaltyTierName}`;
              return <article key={campaign.id} className="space-y-3 px-4 py-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1"><h3 className="text-sm font-bold text-slate-900">{campaign.name}</h3><p className="mt-1 text-xs text-slate-600">{triggerText}</p><p className="mt-1 text-xs text-slate-500">{campaign.rewardMode === "CHANCE" ? `${Number(campaign.winProbabilityBps) / 100}% chance` : "Guaranteed"} · {campaign.rewardTitle}</p></div>
                  <span className={`rounded-full px-2.5 py-1 text-[10px] font-bold ${campaign.isActive ? "bg-emerald-50 text-emerald-800" : "bg-slate-100 text-slate-500"}`}>{campaign.isActive ? "ACTIVE" : "PAUSED / DRAFT"}</span>
                </div>
                <p className="text-xs text-slate-500">{new Date(campaign.startsAt).toLocaleString()} – {new Date(campaign.endsAt).toLocaleString()}</p>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
                  <span>Codes: {Object.entries(vouchers).map(([status, count]) => `${count} ${voucherStatusLabels[status] || status.toLowerCase()}`).join(" · ") || "none"}</span>
                  <span>Issued: {outcomes.ISSUED || 0}</span>
                  <span>Reserved awards: {campaign.awardsReserved}{campaign.maxAwards ? ` / ${campaign.maxAwards}` : ""}</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => editCampaign(campaign)} className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"><Pencil className="h-3.5 w-3.5" /> Edit</button>
                  <button type="button" onClick={() => { setCodeCampaign(campaign); setCodes(""); }} className="inline-flex items-center gap-1.5 rounded-md border border-emerald-200 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-50"><Upload className="h-3.5 w-3.5" /> Add voucher codes</button>
                </div>
              </article>;
            })}</div> : <div className="flex min-h-40 flex-col items-center justify-center px-5 text-center"><Gift className="h-7 w-7 text-amber-600" /><p className="mt-2 text-sm font-semibold text-slate-800">No scheduled promotions yet</p><p className="mt-1 text-xs text-slate-500">Create a draft, upload its reward codes, and activate it.</p></div>}
          {loadError && <div role="alert" className="border-t border-rose-100 bg-rose-50 px-4 py-3 text-xs text-rose-800">{loadError}</div>}
        </section>
      </div>
      {codeCampaign && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="dialog" aria-modal="true" aria-labelledby="reward-codes-title">
          <form onSubmit={uploadCodes} className="w-full max-w-lg space-y-4 rounded-xl bg-white p-5 shadow-xl">
            <div className="flex items-start justify-between gap-3"><div><h2 id="reward-codes-title" className="font-bold text-slate-900">Add digital reward codes</h2><p className="mt-1 text-xs text-slate-500">{codeCampaign.name}. Codes are encrypted before storage and are never returned by this API.</p></div><button type="button" onClick={() => { setCodeCampaign(null); setCodes(""); }} aria-label="Close" className="rounded-md px-2 py-1 text-slate-500 hover:bg-slate-100">×</button></div>
            <label className="block text-xs font-semibold text-slate-700">Voucher codes, one per line (maximum 1,000)
              <textarea required rows="8" value={codes} onChange={(event) => setCodes(event.target.value)} autoComplete="off" className="mt-1.5 w-full resize-y rounded-lg border border-slate-300 px-3 py-2.5 font-mono text-sm" />
            </label>
            <p className="text-xs text-amber-800">Do not enter provider passwords or reusable account credentials—only one-time customer voucher codes.</p>
            <div className="flex justify-end gap-2"><button type="button" onClick={() => { setCodeCampaign(null); setCodes(""); }} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700">Cancel</button><button type="submit" disabled={uploadingCodes} className="inline-flex items-center gap-2 rounded-lg bg-slate-950 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">{uploadingCodes ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />} Save codes</button></div>
          </form>
        </div>
      )}
    </div>
  );
};

export default PurchaseRewardCampaigns;
