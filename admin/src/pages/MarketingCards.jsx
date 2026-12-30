import { useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import axios from "axios";
import { toast } from "react-toastify";
import { backendUrl } from "../App";
import PrintSheetModal from "../components/PrintSheetModal";
import MarketingPartnerOverview from "../components/marketing/MarketingPartnerOverview";
import MarketingCardAnalytics from "../components/marketing/MarketingCardAnalytics";
import { getDistrictsForProvince, useLocationLookups } from "../utils/locationLookups";
import { useBranding } from "../context/BrandingContext";

// ─── helpers ────────────────────────────────────────────────────────────────
const fmt = (n) => (n ?? 0).toLocaleString();
const pct = (n, total) => (total ? `${((n / total) * 100).toFixed(1)}%` : "0%");

const STATUS_COLOR = {
  GENERATED: "bg-slate-100 text-slate-700",
  ASSIGNED:  "bg-amber-100 text-amber-800",
  AVAILABLE: "bg-sky-100 text-sky-800",
  ATTACHED:  "bg-indigo-100 text-indigo-700",
  CANCELLED: "bg-red-100 text-red-700",
  REDEEMED:  "bg-emerald-100 text-emerald-800",
  DELIVERED: "bg-teal-100 text-teal-800",
  ACTIVATED: "bg-violet-100 text-violet-800",
};

const Badge = ({ status, label }) => {
  const cls = STATUS_COLOR[status] || "bg-slate-100 text-slate-600";
  return (
    <span className={`inline-block rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${cls}`}>
      {label || status}
    </span>
  );
};

Badge.propTypes = {
  status: PropTypes.string.isRequired,
  label: PropTypes.node,
};

const MiniBar = ({ value, total, color = "bg-slate-700" }) => {
  const w = total ? Math.min(100, Math.round((value / total) * 100)) : 0;
  return (
    <div className="flex items-center gap-2">
      <div className="flex-1 h-1.5 rounded-full bg-slate-100 overflow-hidden">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${w}%` }} />
      </div>
      <span className="text-[10px] text-slate-500 w-8 text-right">{w}%</span>
    </div>
  );
};

MiniBar.propTypes = {
  value: PropTypes.number.isRequired,
  total: PropTypes.number.isRequired,
  color: PropTypes.string,
};

// ─── Campaign status toggle ───────────────────────────────────────────────────
const createDefaultOffer = (overrides = {}) => ({
  id: Date.now() + Math.random(),
  name: "",
  description: "",
  benefitType: "DISCOUNT",
  value: 10,
  allocationMode: "PERCENTAGE",
  percentage: 10,
  quantity: 20,
  productTier: "ALL",
  terms: "",
  rewardValidityDays: "",
  ...overrides,
});

const createInitialCampaign = () => ({
  isOwnStore: false,
  marketingPartnerId: "",
  name: "",
  targetScopeType: "NATIONWIDE",
  targetProvince: "",
  targetDistrict: "",
  requestedQuantity: 0,
  maxScansPerCustomer: 1,
  startsAt: "",
  endsAt: "",
  cardExpiresAt: "",
  adMediaType: "NONE",
  adMediaUrl: "",
  adHeadline: "",
  adDescription: "",
  adExternalLink: "",
  offers: [
    createDefaultOffer({ name: "10% Discount Voucher", description: "10% discount on orders", benefitType: "DISCOUNT", value: 10, allocationMode: "PERCENTAGE", percentage: 10 }),
  ],
});

// ─── Paginator ───────────────────────────────────────────────────────────────
const Paginator = ({ page, totalPages, onPage }) => {
  if (totalPages <= 1) return null;
  const pages = [];
  const range = 2;
  for (let i = 1; i <= totalPages; i++) {
    if (i === 1 || i === totalPages || (i >= page - range && i <= page + range)) pages.push(i);
    else if (pages[pages.length - 1] !== "...") pages.push("...");
  }
  return (
    <div className="flex items-center justify-center gap-1 py-3">
      <button onClick={() => onPage(page - 1)} disabled={page === 1} className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600 disabled:opacity-40 hover:bg-slate-50">←</button>
      {pages.map((p, i) =>
        p === "..." ? (
          <span key={`e${i}`} className="px-2 text-xs text-slate-400">…</span>
        ) : (
          <button key={p} onClick={() => onPage(p)} className={`rounded-lg px-3 py-1.5 text-xs font-bold ${p === page ? "bg-slate-900 text-white" : "border border-slate-200 text-slate-600 hover:bg-slate-50"}`}>{p}</button>
        )
      )}
      <button onClick={() => onPage(page + 1)} disabled={page === totalPages} className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600 disabled:opacity-40 hover:bg-slate-50">→</button>
    </div>
  );
};

Paginator.propTypes = {
  page: PropTypes.number.isRequired,
  totalPages: PropTypes.number.isRequired,
  onPage: PropTypes.func.isRequired,
};

// ─── Invalidate confirm modal ────────────────────────────────────────────────
const InvalidateModal = ({ count, onConfirm, onClose, working }) => {
  const [reason, setReason] = useState("");
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl">
        <h2 className="text-base font-black text-red-700">⚠️ Invalidate {count} Card{count !== 1 ? "s" : ""}?</h2>
        <p className="mt-2 text-sm text-slate-600">This will permanently cancel the selected card(s). This action cannot be undone.</p>
        <div className="mt-4">
          <label className="block text-xs font-bold text-slate-600 mb-1">Reason <span className="text-slate-400 font-normal">(optional)</span></label>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Printed incorrectly, fraud prevention…" className="w-full rounded-xl border border-slate-200 px-3 py-2 text-sm" />
        </div>
        <div className="mt-5 flex gap-2">
          <button onClick={onClose} disabled={working} className="flex-1 rounded-xl border border-slate-200 py-2.5 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">Cancel</button>
          <button onClick={() => onConfirm(reason)} disabled={working} className="flex-1 rounded-xl bg-red-600 py-2.5 text-sm font-bold text-white hover:bg-red-700 disabled:opacity-50">
            {working ? "Invalidating…" : `Invalidate ${count} Card${count !== 1 ? "s" : ""}`}
          </button>
        </div>
      </div>
    </div>
  );
};

InvalidateModal.propTypes = {
  count: PropTypes.number.isRequired,
  onConfirm: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
  working: PropTypes.bool.isRequired,
};

// ─── TABS ────────────────────────────────────────────────────────────────────
const TABS = [
  { key: "overview",  label: "📊 Overview & Stats" },
  { key: "analytics", label: "📈 Own Store Analytics" },
  { key: "tracker",   label: "🗃️ Card Tracker" },
  { key: "product-rules", label: "🎯 Product Campaign Rules" },
  { key: "setup",     label: "⚙️ Setup & Generate" },
];

// ════════════════════════════════════════════════════════════════════════════
const MarketingCards = ({ token }) => {
  const { storeName } = useBranding();
  const { lookups: locationLookups, lookupError } = useLocationLookups(backendUrl);
  const [tab, setTab] = useState("overview");
  const [setupStep, setSetupStep] = useState(1);

  // Core data
  const [partners, setPartners] = useState([]);
  const [campaigns, setCampaigns] = useState([]);
  const [distributors, setDistributors] = useState([]);
  const [productRules, setProductRules] = useState([]);
  const [productRulesLoading, setProductRulesLoading] = useState(false);
  const [productSearch, setProductSearch] = useState("");
  const [productOptions, setProductOptions] = useState([]);
  const [productOptionsLoading, setProductOptionsLoading] = useState(false);
  const [selectedRuleProduct, setSelectedRuleProduct] = useState(null);
  const [newRuleCampaignId, setNewRuleCampaignId] = useState("");
  const [savingRuleProductId, setSavingRuleProductId] = useState("");
  const [metrics, setMetrics] = useState(null);
  const [stats, setStats] = useState(null);

  // Card tracker state
  const [cards, setCards] = useState([]);
  const [cardTotal, setCardTotal] = useState(0);
  const [cardTotalPages, setCardTotalPages] = useState(1);
  const [cardPage, setCardPage] = useState(1);
  const [filters, setFilters] = useState({ partnerId: "", campaignId: "", distributorId: "", status: "all", search: "" });
  const [selected, setSelected] = useState(new Set());
  const [showInvalidate, setShowInvalidate] = useState(false);

  // Setup forms
  const [campaign, setCampaign] = useState(createInitialCampaign);
  const [editingCampaignId, setEditingCampaignId] = useState("");
  const [batch, setBatch] = useState({ campaignId: "", quantity: 500 });
  const [assignment, setAssignment] = useState({ campaignId: "", distributorId: "", quantity: 1 });
  const [organizationAssignment, setOrganizationAssignment] = useState({
    campaignId: "",
    destinationType: "CUSTOM",
    marketingPartnerId: "",
    assignedOrganization: "",
    quantity: 1,
  });

  // Print Sheet Modal state
  const [printModalData, setPrintModalData] = useState({
    isOpen: false,
    batchCode: "BATCH",
    partnerName: "Brand Partner",
    campaignName: "Marketing Campaign",
    campaignScope: "Nationwide",
    cardExpiresAt: null,
    cards: [],
  });

  const [loading, setLoading] = useState(true);
  const [cardsLoading, setCardsLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [adMediaUploading, setAdMediaUploading] = useState(false);
  const [approvalCodes, setApprovalCodes] = useState({});

  // ── Base data load ────────────────────────────────────────────────────────
  const loadBase = useCallback(async () => {
    setLoading(true);
    try {
      const [partnerRes, campaignRes, distributorRes, metricsRes, statsRes] = await Promise.all([
        axios.get(`${backendUrl}/api/marketing-cards/admin/partners`, { headers: { token } }),
        axios.get(`${backendUrl}/api/marketing-cards/admin/campaigns`, { headers: { token } }),
        axios.get(`${backendUrl}/api/admin/distributor-applications/coverage`, { headers: { token } }),
        axios.get(`${backendUrl}/api/marketing-cards/admin/metrics`, { headers: { token } }),
        axios.get(`${backendUrl}/api/marketing-cards/admin/stats`, { headers: { token } }),
      ]);
      setPartners(partnerRes.data.partners || []);
      setCampaigns(campaignRes.data.campaigns || []);
      setDistributors((distributorRes.data.distributors || [])
        .filter((distributor) => distributor.status === "ACTIVE" && distributor.isActive));
      setMetrics(metricsRes.data.metrics || null);
      setStats(statsRes.data.stats || null);
    } catch (err) {
      toast.error(err.response?.data?.message || "Unable to load marketing card data.");
    } finally { setLoading(false); }
  }, [token]);

  const loadProductRules = useCallback(async () => {
    setProductRulesLoading(true);
    try {
      const response = await axios.get(`${backendUrl}/api/marketing-cards/admin/product-campaign-rules`, {
        headers: { token },
      });
      setProductRules(response.data.rules || []);
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to load product campaign rules.");
    } finally {
      setProductRulesLoading(false);
    }
  }, [token]);

  const searchCampaignProducts = async () => {
    const search = productSearch.trim();
    if (search.length < 2) {
      toast.error("Enter at least two characters to search products.");
      return;
    }
    setProductOptionsLoading(true);
    try {
      const response = await axios.get(`${backendUrl}/api/marketing-cards/admin/product-options`, {
        headers: { token },
        params: { search },
      });
      setProductOptions(response.data.products || []);
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to search products.");
    } finally {
      setProductOptionsLoading(false);
    }
  };

  const saveProductCampaignRule = async (productId, campaignId) => {
    if (!productId || savingRuleProductId) return false;
    setSavingRuleProductId(productId);
    try {
      const response = await axios.put(
        `${backendUrl}/api/marketing-cards/admin/product-campaign-rules/${encodeURIComponent(productId)}`,
        { campaignId: campaignId || null },
        { headers: { token } },
      );
      if (!response.data.success) throw new Error(response.data.message || "Unable to update product campaign.");
      await loadProductRules();
      toast.success(response.data.message || "Product campaign updated.");
      return true;
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to update product campaign.");
      return false;
    } finally {
      setSavingRuleProductId("");
    }
  };

  // ── Paginated cards load ──────────────────────────────────────────────────
  const loadCards = useCallback(async (page = 1, f = filters) => {
    setCardsLoading(true);
    setSelected(new Set());
    try {
      const params = new URLSearchParams({ page, pageSize: 50 });
      if (f.partnerId) params.set("partnerId", f.partnerId);
      if (f.campaignId) params.set("campaignId", f.campaignId);
      if (f.distributorId) params.set("distributorId", f.distributorId);
      if (f.status && f.status !== "all") params.set("status", f.status);
      if (f.search) params.set("search", f.search);
      const res = await axios.get(`${backendUrl}/api/marketing-cards/admin/cards?${params}`, { headers: { token } });
      setCards(res.data.cards || []);
      setCardTotal(res.data.total || 0);
      setCardTotalPages(res.data.totalPages || 1);
      setCardPage(res.data.page || 1);
    } catch (err) {
      toast.error(err.response?.data?.message || "Unable to load cards.");
    } finally { setCardsLoading(false); }
  }, [token, filters]);

  useEffect(() => { loadBase(); }, [loadBase]);
  useEffect(() => { if (tab === "tracker") loadCards(1, filters); }, [tab]); // eslint-disable-line
  useEffect(() => { if (tab === "product-rules") loadProductRules(); }, [tab, loadProductRules]);

  // ── Campaigns filtered by partner ─────────────────────────────────────────
  const filteredCampaigns = useMemo(() =>
    filters.partnerId ? campaigns.filter((c) => c.marketingPartnerId === filters.partnerId) : campaigns,
    [campaigns, filters.partnerId]
  );

  // ── Tracker filter submit ─────────────────────────────────────────────────
  const applyFilters = () => { setCardPage(1); loadCards(1, filters); };

  // ── Deactivate campaign ───────────────────────────────────────────────────
  const handleDeactivateCampaign = async (campaignId, campaignName) => {
    if (!window.confirm(`Deactivate campaign "${campaignName}"?\n\nNo new cards can be attached to orders, but existing customer cards remain valid until their card expiry date.`)) return;
    setWorking(true);
    try {
      const res = await axios.patch(
        `${backendUrl}/api/marketing-cards/admin/campaigns/${campaignId}/deactivate`,
        {},
        { headers: { token } }
      );
      if (!res.data.success) throw new Error(res.data.message);
      toast.success(res.data.message);
      await loadBase();
    } catch (err) {
      toast.error(err.response?.data?.message || err.message || "Deactivation failed.");
    } finally { setWorking(false); }
  };

  const handleFilterChange = (key, value) => {
    const next = { ...filters, [key]: value };
    if (key === "partnerId") next.campaignId = ""; // reset campaign when partner changes
    setFilters(next);
  };

  // ── Invalidate ────────────────────────────────────────────────────────────
  const handleInvalidate = async (reason) => {
    setWorking(true);
    try {
      const res = await axios.post(
        `${backendUrl}/api/marketing-cards/admin/cards/invalidate`,
        { cardIds: [...selected], reason },
        { headers: { token } }
      );
      if (!res.data.success) throw new Error(res.data.message);
      toast.success(res.data.message);
      setShowInvalidate(false);
      setSelected(new Set());
      await Promise.all([loadCards(cardPage, filters), loadBase()]);
    } catch (err) {
      toast.error(err.response?.data?.message || err.message || "Invalidation failed.");
    } finally { setWorking(false); }
  };

  const handleResolvePartnerRejection = async (card) => {
    const reason = window.prompt(`Admin review note for clearing the partner rejection on ${card.cardCode}:`)?.trim();
    if (!reason) {
      if (reason !== undefined) toast.error("An Admin resolution note is required.");
      return;
    }

    setWorking(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/marketing-cards/admin/cards/${encodeURIComponent(card.id)}/rejection/resolve`,
        { reason },
        { headers: { token } },
      );
      if (!response.data.success) throw new Error(response.data.message || "Unable to resolve card rejection.");
      toast.success(response.data.message || "Partner rejection cleared.");
      await loadCards(cardPage, filters);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to resolve card rejection.");
    } finally {
      setWorking(false);
    }
  };

  // ── Submit helper ─────────────────────────────────────────────────────────
  const submit = async (url, body, successMessage, method = "post") => {
    setWorking(true);
    try {
      const res = await axios({ method, url: `${backendUrl}${url}`, data: body, headers: { token } });
      if (!res.data.success) throw new Error(res.data.message);
      toast.success(successMessage);
      await loadBase();
      return res.data;
    } catch (err) {
      toast.error(err.response?.data?.message || err.message || "Operation failed.");
      return null;
    } finally { setWorking(false); }
  };

  const handleApprovePartner = async (partnerId) => {
    const code = approvalCodes[partnerId]?.trim();
    if (!code) return toast.error("Enter a permanent partner code before approving.");
    setWorking(true);
    try {
      const res = await axios.patch(
        `${backendUrl}/api/marketing-cards/admin/partners/${partnerId}/approve`,
        { code },
        { headers: { token } }
      );
      if (!res.data.success) throw new Error(res.data.message);
      toast.success("Partner approved and code assigned.");
      setApprovalCodes((prev) => ({ ...prev, [partnerId]: "" }));
      await loadBase();
    } catch (err) {
      toast.error(err.response?.data?.message || err.message || "Unable to approve partner.");
    } finally { setWorking(false); }
  };

  // ── Offer helpers ─────────────────────────────────────────────────────────
  const addOffer = () => setCampaign((prev) => ({ ...prev, offers: [...prev.offers, createDefaultOffer({ name: "", benefitType: "DISCOUNT", value: 5, allocationMode: "PERCENTAGE", percentage: 5 })] }));
  const removeOffer = (i) => setCampaign((prev) => ({ ...prev, offers: prev.offers.filter((_, idx) => idx !== i) }));
  const updateOffer = (i, field, value) => setCampaign((prev) => { const o = [...prev.offers]; o[i] = { ...o[i], [field]: value }; return { ...prev, offers: o }; });
  const handleEditCampaignRewards = (campaignSummary) => {
    const record = campaigns.find(({ id }) => id === campaignSummary.id) || campaignSummary;
    if (!record.isOwnStore || Number(record.generatedQuantity || 0) > 0 || Number(record._count?.cards || campaignSummary.cardCount || 0) > 0 || Number(record._count?.batches || campaignSummary.batchCount || 0) > 0) {
      return toast.error("Only Own Store campaigns without generated cards or batches can be edited.");
    }
    const dateInput = (value) => value ? new Date(value).toISOString().slice(0, 10) : "";
    setEditingCampaignId(record.id);
    setCampaign({
      ...createInitialCampaign(),
      isOwnStore: true,
      marketingPartnerId: record.marketingPartnerId || "",
      name: record.name || "",
      targetScopeType: record.targetScopeType || "NATIONWIDE",
      targetProvince: record.targetProvince || "",
      targetDistrict: record.targetDistrict || "",
      maxScansPerCustomer: record.maxScansPerCustomer || 1,
      startsAt: dateInput(record.startsAt),
      endsAt: dateInput(record.endsAt),
      cardExpiresAt: dateInput(record.cardExpiresAt),
      offers: (record.benefits || []).map((benefit) => createDefaultOffer({
        name: benefit.name || "",
        description: benefit.description || "",
        benefitType: benefit.benefitType || "CUSTOM",
        value: Number(benefit.value || 0),
        maxDiscountAmount: benefit.maxDiscountAmount ?? null,
        allocationMode: Number(benefit.percentage || 0) > 0 ? "PERCENTAGE" : "QUANTITY",
        percentage: Number(benefit.percentage || 0),
        quantity: Number(benefit.quantity || 0),
        productTier: benefit.productTier || "ALL",
        terms: benefit.terms || "",
        rewardValidityDays: benefit.rewardValidityDays ?? "",
      })),
    });
    setSetupStep(1);
    setTab("setup");
  };
  const cancelEditCampaignRewards = () => {
    setEditingCampaignId("");
    setCampaign(createInitialCampaign());
  };
  const loadExampleStrategy = () => {
    setCampaign((prev) => ({ ...prev, offers: [
      createDefaultOffer({ name: "10% Discount Voucher", benefitType: "DISCOUNT", value: 10, allocationMode: "PERCENTAGE", percentage: 10 }),
      createDefaultOffer({ name: "20% Super Discount", benefitType: "DISCOUNT", value: 20, allocationMode: "PERCENTAGE", percentage: 5 }),
      createDefaultOffer({ name: "Free Accessory (Rs 100)", benefitType: "GIFT", value: 100, allocationMode: "PERCENTAGE", percentage: 5 }),
    ] }));
    toast.info("Loaded example: 10%(10%), 20%(5%), Gift(5%), Better Luck(80%).");
  };

  const totalPct = campaign.offers.reduce((s, o) => s + (o.allocationMode === "PERCENTAGE" ? Number(o.percentage) || 0 : 0), 0);
  const luckPct = Math.max(0, 100 - totalPct);
  const selectedCampaignForBatch = campaigns.find((c) => c.id === batch.campaignId);

  const lifecycleMetrics = {
    ...(metrics?.physical || {}),
    DELIVERED: metrics?.delivered || 0,
    ACTIVATED: metrics?.activated || 0,
    REDEEMED: metrics?.redeemed || 0,
  };

  const openCardPrintSheet = async (selectedCards) => {
    if (!selectedCards.length) {
      toast.info("No cards to print.");
      return;
    }

    let printableCards;
    setWorking(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/marketing-cards/admin/cards/qr-tokens/print`,
        { cardIds: selectedCards.map((card) => card.id) },
        { headers: { token } }
      );
      if (!response.data.success) throw new Error(response.data.message || "Unable to load QR codes.");

      let tokensById = new Map((response.data.cards || []).map((card) => [card.id, card.qrToken]));
      let successMessage = response.data.message;
      const legacyCardIds = response.data.legacyCardIds || [];
      if (legacyCardIds.length) {
        const confirmed = window.confirm(
          `${legacyCardIds.length} selected card(s) were generated before stable QR reprinting was supported. Their original token cannot be recovered. Replacing these legacy QR codes will invalidate old prints for those cards only. New reprints will then use the same code. Continue?`
        );
        if (!confirmed) return;

        const replacementResponse = await axios.post(
          `${backendUrl}/api/marketing-cards/admin/cards/qr-tokens/replace-legacy`,
          { cardIds: legacyCardIds, confirmLegacyReplacement: true },
          { headers: { token } }
        );
        if (!replacementResponse.data.success) {
          throw new Error(replacementResponse.data.message || "Unable to replace legacy QR codes.");
        }
        tokensById = new Map([
          ...tokensById,
          ...(replacementResponse.data.cards || []).map((card) => [card.id, card.qrToken]),
        ]);
        successMessage = replacementResponse.data.message;
      }

      printableCards = selectedCards.map((card) => ({
        ...card,
        qrToken: tokensById.get(card.id),
      }));
      if (printableCards.some((card) => !card.qrToken)) {
        throw new Error("The server did not return an original QR code for every selected card. Refresh and try again.");
      }

      setCards((currentCards) => currentCards.map((card) => (
        tokensById.has(card.id) ? { ...card, qrToken: tokensById.get(card.id) } : card
      )));
      toast.success(successMessage || "Original QR codes loaded for printing.");
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to load the original QR codes.");
      return;
    } finally {
      setWorking(false);
    }

    const firstCard = printableCards[0];
    setPrintModalData({
      isOpen: true,
      batchCode: firstCard?.batch?.batchCode || "BATCH",
      partnerName: firstCard?.campaign?.marketingPartner?.name || "Brand Partner",
      campaignName: firstCard?.campaign?.name || "Campaign Cards",
      campaignScope: firstCard?.campaign?.targetScopeType || "Nationwide",
      cardExpiresAt: firstCard?.campaign?.cardExpiresAt || null,
      cards: printableCards,
    });
  };

  // ── Tracker helpers ───────────────────────────────────────────────────────
  const selectableIds = cards.filter((c) => c.physicalStatus !== "CANCELLED").map((c) => c.id);
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.has(id));
  const toggleAll = () => setSelected((prev) => {
    const next = new Set(prev);
    if (allSelected) selectableIds.forEach((id) => next.delete(id));
    else selectableIds.forEach((id) => next.add(id));
    return next;
  });
  const toggleOne = (id) => setSelected((prev) => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next; });

  // ════════════════════════════════════════════════════════════════════════
  return (
    <div className="space-y-5">
      {/* Page header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-slate-400">Admin Control</p>
          <h1 className="mt-1 text-2xl font-black text-slate-900">Marketing Card Engine</h1>
          <p className="mt-1 text-sm text-slate-500">Full lifecycle tracking, invalidation, and distribution management.</p>
        </div>
        <button onClick={loadBase} className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">
          🔄 Refresh
        </button>
      </div>

      {/* Global lifecycle metrics */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-8">
        {["GENERATED", "ASSIGNED", "AVAILABLE", "ATTACHED", "DELIVERED", "ACTIVATED", "REDEEMED", "CANCELLED"].map((s) => (
          <div key={s} className={`rounded-xl border p-4 ${s === "CANCELLED" ? "border-red-200 bg-red-50" : "border-slate-200 bg-white"}`}>
            <p className="text-[9px] font-bold uppercase tracking-wider text-slate-400">{s}</p>
            <p className={`mt-2 text-xl font-black ${s === "CANCELLED" ? "text-red-700" : "text-slate-900"}`}>{fmt(lifecycleMetrics[s] || 0)}</p>
          </div>
        ))}
      </div>

      {/* Tabs */}
      <div className="flex gap-1 overflow-x-auto rounded-xl border border-slate-200 bg-slate-50 p-1">
        {TABS.map(({ key, label }) => (
          <button key={key} onClick={() => setTab(key)}
            className={`flex-none whitespace-nowrap rounded-lg px-3 py-2 text-xs font-bold transition-all ${tab === key ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-800"}`}>
            {label}
          </button>
        ))}
      </div>

      {loading && <p className="py-10 text-center text-sm text-slate-400">Loading…</p>}

      {/* ══ OVERVIEW TAB ══════════════════════════════════════════════════════ */}
      {!loading && tab === "overview" && (
        <div className="space-y-6">
          <MarketingPartnerOverview
            partners={partners}
            partnerBreakdown={stats?.partnerBreakdown || []}
            approvalCodes={approvalCodes}
            onApprovalCodeChange={(partnerId, code) => setApprovalCodes((previous) => ({
              ...previous,
              [partnerId]: code.toUpperCase(),
            }))}
            onApprove={handleApprovePartner}
            working={working}
          />

          {/* Campaign breakdown */}
          <section className="rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden">
            <div className="border-b border-slate-100 px-5 py-4">
              <h2 className="text-sm font-black text-slate-900">Campaign Breakdown</h2>
              <p className="text-xs text-slate-500 mt-0.5">Active and inactive campaigns with card counts and offer config.</p>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full text-xs text-left">
                <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-400">
                  <tr>
                    <th className="px-5 py-3">Campaign</th>
                    <th className="px-5 py-3">Partner</th>
                    <th className="px-5 py-3">Scope</th>
                    <th className="px-5 py-3">Status</th>
                    <th className="px-5 py-3 text-right">Generated</th>
                    <th className="px-5 py-3 text-right">Batches</th>
                    <th className="px-5 py-3">Offers</th>
                    <th className="px-5 py-3">Campaign End</th>
                    <th className="px-5 py-3">Card Expiry</th>
                    <th className="px-5 py-3">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(stats?.campaignBreakdown || []).map((c) => {
                    const isActive = c.status === "ACTIVE";
                    const isExpired = c.endsAt && new Date() > new Date(c.endsAt);
                    const cardExpired = c.cardExpiresAt && new Date() > new Date(c.cardExpiresAt);
                    return (
                      <tr key={c.id} className={`hover:bg-slate-50/60 ${!isActive ? "opacity-60" : ""}`}>
                        <td className="px-5 py-3">
                          <p className="font-bold text-slate-800">{c.name}</p>
                          <p className="text-slate-400 font-mono text-[10px]">{c.id.slice(0, 8)}…</p>
                        </td>
                        <td className="px-5 py-3 text-slate-600">{c.partner?.name || "—"}</td>
                        <td className="px-5 py-3">
                          <div className="text-[11px] font-bold text-slate-700">{c.targetScopeType}</div>
                          {c.targetProvince && <div className="text-[10px] text-slate-400">{c.targetProvince}</div>}
                          {c.targetDistrict && <div className="text-[10px] text-slate-400">{c.targetDistrict}</div>}
                        </td>
                        <td className="px-5 py-3">
                          <Badge status={isActive ? "AVAILABLE" : "CANCELLED"} label={c.status} />
                          {isActive && isExpired && <div className="text-[10px] text-amber-600 font-bold mt-0.5">⏰ Date expired</div>}
                        </td>
                        <td className="px-5 py-3 text-right font-black text-slate-900">{fmt(c.generatedQuantity)}</td>
                        <td className="px-5 py-3 text-right text-slate-500">{fmt(c.batchCount)}</td>
                        <td className="px-5 py-3">
                          {(c.benefits || []).length > 0 ? (
                            <div className="space-y-0.5">
                              {c.benefits.map((b) => (
                                <div key={b.id} className="text-[10px] text-slate-600">🎁 {b.name} <span className="text-slate-400">({b.assignedQuantity || 0} assigned · {b.productTier || "ALL"} tier)</span></div>
                              ))}
                            </div>
                          ) : <span className="text-slate-400 text-[10px]">No offers</span>}
                        </td>
                        <td className="px-5 py-3 text-[10px]">
                          {c.endsAt ? (
                            <span className={isExpired ? "text-red-600 font-bold" : "text-slate-600"}>
                              {new Date(c.endsAt).toLocaleDateString()}
                              {isExpired && " ⏰"}
                            </span>
                          ) : <span className="text-slate-300">No end date</span>}
                        </td>
                        <td className="px-5 py-3 text-[10px]">
                          {c.cardExpiresAt ? (
                            <span className={cardExpired ? "text-red-600 font-bold" : "text-emerald-700 font-bold"}>
                              {new Date(c.cardExpiresAt).toLocaleDateString()}
                              {cardExpired && " (expired)"}
                            </span>
                          ) : <span className="text-slate-300">No expiry</span>}
                        </td>
                        <td className="px-5 py-3">
                          <div className="flex items-center gap-1.5">
                            {c.isOwnStore && Number(c.generatedQuantity || 0) === 0 && Number(c.cardCount || 0) === 0 && Number(c.batchCount || 0) === 0 && (
                              <button
                                disabled={working}
                                onClick={() => handleEditCampaignRewards(c)}
                                className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
                              >
                                Edit rewards
                              </button>
                            )}
                            {isActive && (
                              <button
                                disabled={working}
                                onClick={() => handleDeactivateCampaign(c.id, c.name)}
                                className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-bold text-red-700 hover:bg-red-100 disabled:opacity-50"
                              >
                                Deactivate
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Distributor breakdown */}
          <section className="rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden">
            <div className="border-b border-slate-100 px-5 py-4">
              <h2 className="text-sm font-black text-slate-900">Distributor Card Inventory</h2>
              <p className="text-xs text-slate-500 mt-0.5">Which distributor has how many cards, and their status.</p>
            </div>
            {(stats?.distributorBreakdown || []).length === 0 ? (
              <p className="p-6 text-sm text-slate-500">No cards assigned to distributors yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-xs text-left">
                  <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-400">
                    <tr>
                      <th className="px-5 py-3">Distributor</th>
                      <th className="px-5 py-3 text-right">Total Assigned</th>
                      <th className="px-5 py-3 text-right">Assigned (Pending)</th>
                      <th className="px-5 py-3 text-right">Available</th>
                      <th className="px-5 py-3 text-right">Attached</th>
                      <th className="px-5 py-3 text-right">Cancelled</th>
                      <th className="px-5 py-3">Utilization</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(stats?.distributorBreakdown || []).map(({ distributor, total, ASSIGNED, AVAILABLE, ATTACHED, CANCELLED }) => (
                      <tr key={distributor.id} className="hover:bg-slate-50/60">
                        <td className="px-5 py-3">
                          <p className="font-bold text-slate-800">{distributor.name}</p>
                          <p className="text-slate-400 text-[10px]">{distributor.city || "—"}</p>
                        </td>
                        <td className="px-5 py-3 text-right font-black text-slate-900">{fmt(total)}</td>
                        <td className="px-5 py-3 text-right text-amber-700 font-bold">{fmt(ASSIGNED || 0)}</td>
                        <td className="px-5 py-3 text-right text-sky-700 font-bold">{fmt(AVAILABLE || 0)}</td>
                        <td className="px-5 py-3 text-right text-indigo-700 font-bold">{fmt(ATTACHED || 0)}</td>
                        <td className="px-5 py-3 text-right text-red-600 font-bold">{fmt(CANCELLED || 0)}</td>
                        <td className="px-5 py-3 min-w-[120px]">
                          <div className="text-[10px] text-slate-500 mb-1">{pct(ATTACHED || 0, total)} attached</div>
                          <MiniBar value={ATTACHED || 0} total={total} color="bg-indigo-500" />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {!loading && tab === "analytics" && (
        <MarketingCardAnalytics token={token} campaigns={campaigns} />
      )}

      {!loading && tab === "product-rules" && (
        <div className="space-y-4">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="text-sm font-black text-slate-900">Product-specific campaign control</h2>
            <p className="mt-1 text-xs leading-5 text-slate-500">
              Choose a preferred campaign for a product. When a matching product is purchased, distributors use
              that active campaign while received card stock is available, even if its minimum-order or geographic
              targeting rules would otherwise exclude the order; otherwise an eligible campaign is selected.
              Campaign choice is randomized and cards are attached in campaign serial order.
            </p>
            <div className="mt-4 grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(14rem,1fr)_auto]">
              <div>
                <label htmlFor="campaign-product-search" className="text-[11px] font-bold uppercase text-slate-500">Product</label>
                <div className="mt-1 flex gap-2">
                  <input
                    id="campaign-product-search"
                    value={selectedRuleProduct?.name || productSearch}
                    onChange={(event) => {
                      setSelectedRuleProduct(null);
                      setProductSearch(event.target.value);
                      setProductOptions([]);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void searchCampaignProducts();
                      }
                    }}
                    placeholder="Search product name..."
                    className="min-w-0 flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => void searchCampaignProducts()}
                    disabled={productOptionsLoading}
                    className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    {productOptionsLoading ? "Searching..." : "Search"}
                  </button>
                </div>
                {productOptions.length > 0 && (
                  <div className="mt-2 max-h-48 overflow-y-auto rounded-lg border border-slate-200">
                    {productOptions.map((product) => (
                      <button
                        key={product.id}
                        type="button"
                        onClick={() => {
                          setSelectedRuleProduct(product);
                          setProductSearch(product.name);
                          setProductOptions([]);
                        }}
                        className="block w-full border-b border-slate-100 px-3 py-2 text-left last:border-0 hover:bg-slate-50"
                      >
                        <span className="block text-xs font-semibold text-slate-800">{product.name}</span>
                        <span className="mt-0.5 block text-[10px] text-slate-500">{product.category}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div>
                <label htmlFor="product-campaign-select" className="text-[11px] font-bold uppercase text-slate-500">Preferred campaign</label>
                <select
                  id="product-campaign-select"
                  value={newRuleCampaignId}
                  onChange={(event) => setNewRuleCampaignId(event.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                >
                  <option value="">Select an active campaign</option>
                  {campaigns.filter((item) => item.status === "ACTIVE").map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
              </div>
              <div className="flex items-end">
                <button
                  type="button"
                  onClick={async () => {
                    if (!selectedRuleProduct) return toast.error("Search and select a product first.");
                    if (!newRuleCampaignId) return toast.error("Select an active campaign.");
                    const saved = await saveProductCampaignRule(selectedRuleProduct.id, newRuleCampaignId);
                    if (saved) {
                      setSelectedRuleProduct(null);
                      setProductSearch("");
                      setProductOptions([]);
                      setNewRuleCampaignId("");
                    }
                  }}
                  disabled={!selectedRuleProduct || !newRuleCampaignId || Boolean(savingRuleProductId)}
                  className="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50 md:w-auto"
                >
                  Set campaign
                </button>
              </div>
            </div>
          </section>

          <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
            <div className="border-b border-slate-100 px-5 py-4">
              <h3 className="text-sm font-black text-slate-900">Configured product campaigns</h3>
              <p className="mt-1 text-xs text-slate-500">Change or remove a product rule at any time. Changes affect cards attached after the update.</p>
            </div>
            {productRulesLoading ? (
              <p className="p-5 text-sm text-slate-500">Loading product rules...</p>
            ) : productRules.length === 0 ? (
              <p className="p-5 text-sm text-slate-500">No product campaign rules have been configured.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-xs">
                  <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-400">
                    <tr>
                      <th className="px-5 py-3">Product</th>
                      <th className="px-5 py-3">Preferred campaign</th>
                      <th className="px-5 py-3">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {productRules.map((rule) => (
                      <tr key={rule.productId}>
                        <td className="px-5 py-3">
                          <p className="font-bold text-slate-800">{rule.product?.name || "Product unavailable"}</p>
                          <p className="mt-0.5 text-[10px] text-slate-500">{rule.product?.category || ""}</p>
                        </td>
                        <td className="px-5 py-3">
                          <select
                            value={rule.campaignId}
                            disabled={Boolean(savingRuleProductId)}
                            onChange={(event) => void saveProductCampaignRule(rule.productId, event.target.value)}
                            className="w-full min-w-56 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs disabled:opacity-50"
                          >
                            {campaigns.map((item) => (
                              <option key={item.id} value={item.id} disabled={item.status !== "ACTIVE"}>
                                {item.name}{item.status !== "ACTIVE" ? ` (${item.status})` : ""}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="px-5 py-3">
                          <button
                            type="button"
                            onClick={() => void saveProductCampaignRule(rule.productId, "")}
                            disabled={Boolean(savingRuleProductId)}
                            className="rounded-lg border border-rose-200 px-3 py-2 text-[11px] font-bold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                          >
                            Remove rule
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* ══ TRACKER TAB ═══════════════════════════════════════════════════════ */}
      {!loading && tab === "tracker" && (
        <div className="space-y-4">
          {/* Filter bar */}
          <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
            <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-3">Filter Cards</p>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              {/* Partner filter */}
              <select
                value={filters.partnerId}
                onChange={(e) => handleFilterChange("partnerId", e.target.value)}
                className="rounded-lg border border-slate-200 px-3 py-2 text-sm"
              >
                <option value="">All Partners</option>
                {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>

              {/* Campaign filter (only after partner) */}
              <select
                value={filters.campaignId}
                onChange={(e) => handleFilterChange("campaignId", e.target.value)}
                className="rounded-lg border border-slate-200 px-3 py-2 text-sm"
                disabled={!filters.partnerId}
              >
                <option value="">{filters.partnerId ? "All Campaigns" : "Select partner first"}</option>
                {filteredCampaigns.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.status})</option>)}
              </select>

              {/* Distributor filter */}
              <select
                value={filters.distributorId}
                onChange={(e) => handleFilterChange("distributorId", e.target.value)}
                className="rounded-lg border border-slate-200 px-3 py-2 text-sm"
              >
                <option value="">All Distributors</option>
                {distributors.map((distributor) => <option key={distributor.id} value={distributor.id}>{distributor.name}</option>)}
              </select>

              {/* Status filter */}
              <select
                value={filters.status}
                onChange={(e) => handleFilterChange("status", e.target.value)}
                className="rounded-lg border border-slate-200 px-3 py-2 text-sm"
              >
                {["all", "GENERATED", "ASSIGNED", "AVAILABLE", "ATTACHED", "CANCELLED"].map((s) => (
                  <option key={s} value={s}>{s === "all" ? "All Statuses" : s}</option>
                ))}
              </select>

              {/* Search */}
              <div className="flex gap-2 lg:col-span-1">
                <input
                  value={filters.search}
                  onChange={(e) => handleFilterChange("search", e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && applyFilters()}
                  placeholder="Search card code…"
                  className="flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm"
                />
                <button onClick={applyFilters} className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800">
                  Search
                </button>
              </div>
            </div>
          </div>

          {/* Results summary */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-500">
              {cardsLoading ? "Loading…" : <><span className="font-bold text-slate-800">{fmt(cardTotal)}</span> cards found</>}
              {selected.size > 0 && <span className="ml-2 font-bold text-red-700">· {selected.size} selected</span>}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={working}
                onClick={() => {
                  const toPrint = selected.size > 0 ? cards.filter((c) => selected.has(c.id)) : cards;
                  openCardPrintSheet(toPrint);
                }}
                className="rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-800 hover:bg-slate-50 flex items-center gap-1.5 shadow-sm disabled:opacity-50"
              >
                🖨️ {working ? "Preparing QR Codes..." : `Print Sheet (${selected.size > 0 ? `${selected.size} Selected` : `${cards.length} Cards`})`}
              </button>
              {selected.size > 0 && (
                <button
                  onClick={() => setShowInvalidate(true)}
                  className="rounded-xl bg-red-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-red-700"
                >
                  ⚠️ Invalidate {selected.size} Selected
                </button>
              )}
            </div>
          </div>

          {/* Card table */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
            {cardsLoading ? (
              <p className="p-6 text-sm text-slate-500">Loading cards…</p>
            ) : cards.length === 0 ? (
              <p className="p-6 text-sm text-slate-500">No cards match your filters.</p>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="min-w-full text-xs text-left">
                    <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-400">
                      <tr>
                        <th className="px-4 py-3">
                          <input type="checkbox" checked={allSelected} onChange={toggleAll} className="h-4 w-4 cursor-pointer rounded accent-slate-800" />
                        </th>
                        <th className="px-4 py-3">Card Code</th>
                        <th className="px-4 py-3">Partner / Campaign</th>
                        <th className="px-4 py-3">Scope</th>
                        <th className="px-4 py-3">Distributor</th>
                        <th className="px-4 py-3">Benefit / Offer</th>
                        <th className="px-4 py-3">Status</th>
                        <th className="px-4 py-3">Created</th>
                        <th className="px-4 py-3">Partner review</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {cards.map((card) => {
                        const selectable = card.physicalStatus !== "CANCELLED";
                        const isChecked = selected.has(card.id);
                        return (
                          <tr key={card.id} className={`${isChecked ? "bg-red-50/60" : "hover:bg-slate-50/60"} ${selectable ? "cursor-pointer" : ""}`}
                            onClick={() => selectable && toggleOne(card.id)}>
                            <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                              {selectable ? (
                                <input type="checkbox" checked={isChecked} onChange={() => toggleOne(card.id)} className="h-4 w-4 cursor-pointer rounded accent-slate-800" />
                              ) : (
                                <span className="inline-block h-4 w-4 rounded border border-slate-200 bg-slate-100" title="Already cancelled" />
                              )}
                            </td>
                            <td className="px-4 py-3 font-mono font-bold text-slate-800">{card.cardCode}</td>
                            <td className="px-4 py-3">
                              <p className="font-bold text-slate-800">{card.campaign?.marketingPartner?.name || "—"}</p>
                              <p className="text-slate-500">{card.campaign?.name || "—"}</p>
                            </td>
                            <td className="px-4 py-3 text-slate-600">{card.campaign?.targetScopeType || "—"}</td>
                            <td className="px-4 py-3 text-slate-600">{card.assignedDistributor?.name || <span className="text-slate-300">Unassigned</span>}</td>
                            <td className="px-4 py-3">
                              {card.hasBenefit && card.benefit ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                                  🎁 {card.benefit.name}
                                </span>
                              ) : (
                                <span className="text-slate-300 text-[10px]">Better luck next time</span>
                              )}
                            </td>
                            <td className="px-4 py-3">
                              <Badge status={card.physicalStatus} />
                              {card.partnerRejected && (
                                <span
                                  title={card.partnerRejectionReason || "Partner rejection reason unavailable"}
                                  className="mt-1 block w-fit max-w-48 truncate rounded-full bg-rose-100 px-2 py-0.5 text-[9px] font-bold uppercase text-rose-800"
                                >
                                  Partner rejected
                                  {card.partnerRejectionReason ? `: ${card.partnerRejectionReason}` : ""}
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-3 text-slate-400">{new Date(card.createdAt).toLocaleDateString()}</td>
                            <td className="px-4 py-3" onClick={(event) => event.stopPropagation()}>
                              {card.partnerRejected ? (
                                <button
                                  type="button"
                                  disabled={working}
                                  onClick={() => handleResolvePartnerRejection(card)}
                                  className="whitespace-nowrap rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[10px] font-bold text-rose-800 hover:bg-rose-100 disabled:opacity-50"
                                >
                                  Review &amp; clear
                                </button>
                              ) : (
                                <span className="text-[10px] text-slate-300">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <Paginator page={cardPage} totalPages={cardTotalPages} onPage={(p) => { setCardPage(p); loadCards(p, filters); }} />
              </>
            )}
          </div>
        </div>
      )}

      {/* ══ SETUP TAB ════════════════════════════════════════════════════════ */}
      {!loading && tab === "setup" && (
        <div className="space-y-6">
          <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-black text-slate-900">Set up marketing cards</h2>
                <p className="mt-1 text-xs text-slate-500">Follow the steps in order. You can return to any step without losing your current campaign setup.</p>
              </div>
              <span className="rounded-full bg-slate-100 px-3 py-1 text-[10px] font-bold uppercase tracking-wide text-slate-600">
                Step {setupStep} of 3
              </span>
            </div>
            <div className="mt-4 grid gap-2 sm:grid-cols-3">
              {[
                { number: 1, title: "Campaign", description: "Name, audience, offers" },
                { number: 2, title: "Generate", description: "Create and print cards" },
                { number: 3, title: "Distribute", description: "Assign card batches" },
              ].map((step) => (
                <button
                  key={step.number}
                  type="button"
                  onClick={() => setSetupStep(step.number)}
                  aria-current={setupStep === step.number ? "step" : undefined}
                  className={`flex items-center gap-3 rounded-xl border p-3 text-left transition-colors ${
                    setupStep === step.number
                      ? "border-emerald-500 bg-emerald-50"
                      : "border-slate-200 bg-white hover:bg-slate-50"
                  }`}
                >
                  <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-black ${
                    setupStep === step.number ? "bg-emerald-600 text-white" : "bg-slate-100 text-slate-600"
                  }`}>{step.number}</span>
                  <span>
                    <span className="block text-xs font-bold text-slate-900">{step.title}</span>
                    <span className="mt-0.5 block text-[10px] text-slate-500">{step.description}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>

          <div className="grid gap-6 lg:grid-cols-12">
            {/* Step 2: Generate cards */}
            <div className={setupStep === 2 ? "lg:col-span-6 lg:col-start-4" : "hidden"}>
              {/* Generate Inventory */}
              <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">Step 2 · Generate</p>
                <h2 className="mt-1 text-sm font-black text-slate-900">Create card batch &amp; print QR codes</h2>
                <p className="mt-1 text-xs text-slate-500">Choose a saved campaign and batch size. Prize cards are shuffled automatically.</p>
                <div className="mt-4 space-y-3">
                  <div>
                    <label className="text-[11px] font-bold uppercase text-slate-500">Select Campaign</label>
                    <select className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" value={batch.campaignId} onChange={(e) => setBatch({ ...batch, campaignId: e.target.value })}>
                      <option value="">-- Choose Campaign --</option>
                      {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.marketingPartner?.name || storeName})</option>)}
                    </select>
                  </div>
                  {campaigns.length === 0 && (
                    <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                      Create a campaign before generating cards.{" "}
                      <button type="button" onClick={() => setSetupStep(1)} className="font-bold underline">
                        Go to Campaign
                      </button>
                    </div>
                  )}
                  {selectedCampaignForBatch && (
                    <div className="rounded-xl bg-slate-50 p-3 border border-slate-200 text-xs space-y-1.5">
                      <p className="font-bold text-slate-800">Distribution for this campaign:</p>
                      {(selectedCampaignForBatch.benefits || []).length > 0 ? selectedCampaignForBatch.benefits.map((b, i) => (
                        <div key={b.id || i} className="flex justify-between text-slate-600">
                          <span>🎁 {b.name}:</span>
                          <span className="font-bold text-amber-700">{b.percentage ? `${b.percentage}% (~${Math.round((b.percentage / 100) * (batch.quantity || 0))} cards)` : `${b.quantity} cards`}</span>
                        </div>
                      )) : <p className="text-slate-400 italic">No specific offers configured.</p>}
                      <div className="flex justify-between pt-1 border-t border-slate-200 font-bold text-slate-700">
                        <span>🍀 &quot;Better luck next time&quot;:</span>
                        <span className="text-slate-500">Remainder of {batch.quantity || 0} cards</span>
                      </div>
                    </div>
                  )}
                  <div>
                    <label className="text-[11px] font-bold uppercase text-slate-500">Number of Cards</label>
                    <input type="number" min="1" max="5000" className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-mono font-bold" value={batch.quantity} onChange={(e) => setBatch({ ...batch, quantity: Number(e.target.value) })} />
                  </div>
                  <button disabled={working || !batch.campaignId} onClick={async () => {
                    const r = await submit("/api/marketing-cards/admin/batches", batch, `Generated ${batch.quantity} cards.`);
                    if (r) {
                      const selCampaign = campaigns.find((c) => c.id === batch.campaignId);
                      setPrintModalData({
                        isOpen: true,
                        batchCode: r.batch.batchCode,
                        partnerName: selCampaign?.marketingPartner?.name || storeName,
                        campaignName: selCampaign?.name || "Marketing Campaign",
                        campaignScope: selCampaign?.targetScopeType || "Nationwide",
                        cardExpiresAt: selCampaign?.cardExpiresAt || null,
                        cards: r.cards || [],
                      });
                      setBatch({ campaignId: "", quantity: 500 });
                    }
                  }} className="w-full rounded-lg bg-emerald-600 hover:bg-emerald-700 px-3 py-2.5 text-sm font-bold text-white disabled:opacity-50 flex items-center justify-center gap-2">
                    🖨️ Generate Cards &amp; Open Print Sheet
                  </button>
                </div>
              </section>
            </div>

            {/* Step 3: Distribute generated card batches */}
            <div className={setupStep === 3 ? "grid gap-6 lg:col-span-12 lg:grid-cols-2" : "hidden"}>
              {/* 4. Assign Own Store cards publicly, to a partner, or to a custom organization */}
              <section className="rounded-2xl border border-[#e6c5ba] bg-[#f8f7f4] p-5 shadow-sm">
                <p className="text-[10px] font-bold uppercase tracking-wider text-[#bd4c34]">Step 3 · Customer access</p>
                <h2 className="mt-1 text-sm font-black text-[#171717]">Assign Own Store cards</h2>
                <p className="mt-1 text-xs text-slate-600">Make cards public or assign them to a partner or organization. The campaign account cap applies to these cards; distributor stock is managed separately for repeat rewards on delivered orders.</p>
                <div className="mt-4 space-y-3">
                  <select
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                    value={organizationAssignment.campaignId}
                    onChange={(event) => setOrganizationAssignment({ ...organizationAssignment, campaignId: event.target.value })}
                  >
                    <option value="">Select Own Store campaign</option>
                    {campaigns.filter((c) => c.isOwnStore).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                  {campaigns.find((campaignItem) => campaignItem.id === organizationAssignment.campaignId)?.maxScansPerCustomer && (
                      <p className="rounded-lg bg-orange-50 px-3 py-2 text-[11px] text-orange-900">
                        Own Store campaign cap: {campaigns.find((campaignItem) => campaignItem.id === organizationAssignment.campaignId).maxScansPerCustomer} scan(s) per account for this assignment type.
                    </p>
                  )}
                  <select
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                    value={organizationAssignment.destinationType}
                    onChange={(event) => setOrganizationAssignment({
                      ...organizationAssignment,
                      destinationType: event.target.value,
                      marketingPartnerId: "",
                      assignedOrganization: "",
                    })}
                  >
                    <option value="EVERYONE">Everyone (publicly available)</option>
                    <option value="PARTNER">Marketing Partner</option>
                    <option value="CUSTOM">Custom organization</option>
                  </select>
                  {organizationAssignment.destinationType === "PARTNER" && (
                    <select
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                      value={organizationAssignment.marketingPartnerId}
                      onChange={(event) => setOrganizationAssignment({
                        ...organizationAssignment,
                        marketingPartnerId: event.target.value,
                      })}
                    >
                      <option value="">Select active Marketing Partner</option>
                      {partners.filter((partner) => partner.status === "ACTIVE").map((partner) => (
                        <option key={partner.id} value={partner.id}>{partner.name} ({partner.code})</option>
                      ))}
                    </select>
                  )}
                  {organizationAssignment.destinationType === "CUSTOM" && (
                    <input
                      type="text"
                      maxLength={191}
                      placeholder="Non-partner organization name"
                      className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                      value={organizationAssignment.assignedOrganization}
                      onChange={(event) => setOrganizationAssignment({
                        ...organizationAssignment,
                        assignedOrganization: event.target.value,
                      })}
                    />
                  )}
                  <input
                    type="number"
                    min="1"
                    max="5000"
                    required
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-mono"
                    value={organizationAssignment.quantity}
                    onChange={(event) => setOrganizationAssignment({ ...organizationAssignment, quantity: Number(event.target.value) })}
                  />
                  <button
                    disabled={working || !organizationAssignment.campaignId
                      || (organizationAssignment.destinationType === "PARTNER" && !organizationAssignment.marketingPartnerId)
                      || (organizationAssignment.destinationType === "CUSTOM" && !organizationAssignment.assignedOrganization.trim())}
                    onClick={async () => {
                      const { destinationType, ...assignmentData } = organizationAssignment;
                      const payload = destinationType === "EVERYONE"
                        ? { ...assignmentData, isPublic: true, assignedOrganization: "", marketingPartnerId: "" }
                        : destinationType === "PARTNER"
                        ? { ...assignmentData, assignedOrganization: "" }
                        : { ...assignmentData, marketingPartnerId: "" };
                      const r = await submit("/api/marketing-cards/admin/own-store/assignments", payload, "Own Store cards assigned.");
                      if (r) setOrganizationAssignment((current) => ({ ...current, quantity: 1 }));
                    }}
                    className="w-full rounded-lg bg-[#d85b3f] px-3 py-2 text-sm font-bold text-white hover:bg-[#bd4c34] disabled:opacity-50"
                  >
                    Assign cards
                  </button>
                </div>
              </section>

              {/* 5. Assign to Distributor */}
              <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">Step 3 · Physical distribution</p>
                <h2 className="mt-1 text-sm font-black text-slate-900">Send cards to a distributor</h2>
                <p className="mt-1 text-xs text-slate-500">Assign generated physical cards to a distributor hub. Each attached card is tied to one delivered order; the same customer can claim rewards from cards on multiple orders without Own Store campaign scan quotas.</p>
                <div className="mt-4 space-y-3">
                  <select className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" value={assignment.campaignId} onChange={(e) => setAssignment({ ...assignment, campaignId: e.target.value })}>
                    <option value="">Select campaign</option>
                    {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                  <select className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" value={assignment.distributorId} onChange={(e) => setAssignment({ ...assignment, distributorId: e.target.value })}>
                    <option value="">Select distributor</option>
                    {distributors.map((distributor) => <option key={distributor.id} value={distributor.id}>{distributor.name} – {distributor.city || distributor.address || "Location not set"}</option>)}
                  </select>
                  <input type="number" min="1" max="5000" className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-mono" value={assignment.quantity} onChange={(e) => setAssignment({ ...assignment, quantity: Number(e.target.value) })} />
                  <button disabled={working} onClick={async () => { const r = await submit("/api/marketing-cards/admin/assignments", assignment, "Cards assigned."); if (r) setAssignment({ ...assignment, quantity: 1 }); }} className="w-full rounded-lg bg-slate-900 px-3 py-2 text-sm font-bold text-white disabled:opacity-50">Assign cards</button>
                </div>
              </section>
            </div>

            {/* Step 1: Campaign builder */}
            <div className={setupStep === 1 ? "lg:col-span-12" : "hidden"}>
              <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">Step 1 · Campaign</p>
                    <h2 className="mt-1 text-sm font-black text-slate-900">{editingCampaignId ? `Edit rewards · ${campaign.name}` : "Create campaign & configure offers"}</h2>
                    <p className="mt-0.5 text-xs text-slate-500">Define discount tiers, gifts, and random distribution probabilities.</p>
                  </div>
                  {!editingCampaignId && (
                    <button type="button" onClick={loadExampleStrategy} className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-bold text-indigo-700 hover:bg-indigo-100">
                      ⚡ Load Example Strategy
                    </button>
                  )}
                </div>

                <div className="mt-4 space-y-4">
                  {lookupError && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{lookupError}</p>}
                  {editingCampaignId && <p className="rounded-lg bg-indigo-50 px-3 py-2 text-xs text-indigo-800">Only offer rewards can be changed here. Campaign settings are locked, and edits are unavailable after card generation.</p>}
                  {/* Basic info */}
                  <fieldset disabled={Boolean(editingCampaignId)} className="space-y-4">
                  <label className="flex items-start gap-3 rounded-xl border border-[#e6c5ba] bg-[#f8f7f4] p-3">
                    <input
                      type="checkbox"
                      checked={campaign.isOwnStore}
                      onChange={(event) => setCampaign({ ...campaign, isOwnStore: event.target.checked })}
                      className="mt-0.5 accent-[#d85b3f]"
                    />
                    <span>
                      <span className="block text-xs font-black text-[#171717]">Own Store Campaign</span>
                      <span className="mt-0.5 block text-[11px] text-slate-600">Create an in-house campaign. Signed-in customers can scan these cards without an order; distribution tracking and geographic targeting are configured separately.</span>
                    </span>
                  </label>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="text-[11px] font-bold uppercase text-slate-500">{campaign.isOwnStore ? "Campaign partner (optional)" : "Partner"}</label>
                      <select className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" value={campaign.marketingPartnerId} onChange={(e) => setCampaign({ ...campaign, marketingPartnerId: e.target.value })}>
                        <option value="">{campaign.isOwnStore ? "No campaign partner" : "Select partner"}</option>
                        {partners.filter((p) => p.status === "ACTIVE").map((p) => <option key={p.id} value={p.id}>{p.name} ({p.code})</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="text-[11px] font-bold uppercase text-slate-500">Campaign Name</label>
                      <input className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" placeholder="e.g. Dashain Mega Offer 2083" value={campaign.name} onChange={(e) => setCampaign({ ...campaign, name: e.target.value })} />
                    </div>
                  </div>

                  {campaign.isOwnStore && (
                    <div className="max-w-sm rounded-xl border border-orange-200 bg-orange-50 p-3">
                      <label className="block text-[11px] font-bold uppercase text-orange-900" htmlFor="maxScansPerCustomer">
                        Own Store campaign cap per account
                      </label>
                      <p className="mt-1 text-[10px] text-orange-800">
                        Maximum cards one customer can scan for partner, Everyone, or custom-organization assignments. Distributor-issued cards attached to delivered orders are exempt. Defaults to one.
                      </p>
                      <input
                        id="maxScansPerCustomer"
                        type="number"
                        min="1"
                        max="5000"
                        required
                        className="mt-2 w-full rounded-lg border border-orange-200 bg-white px-3 py-2 text-sm"
                        value={campaign.maxScansPerCustomer}
                        onChange={(event) => setCampaign({ ...campaign, maxScansPerCustomer: Number(event.target.value) })}
                      />
                    </div>
                  )}

                  {/* Geographic targeting */}
                  <div className="rounded-xl bg-slate-50 p-4 border border-slate-200 space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="text-[11px] font-bold uppercase tracking-wider text-slate-600">Geographic Targeting</p>
                      <span className="text-[11px] text-slate-400">District 5 : Province 3 : Nation 2 weighting</span>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <div>
                        <label className="text-[11px] font-bold uppercase text-slate-500">Scope Type</label>
                        <select className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" value={campaign.targetScopeType}
                          onChange={(e) => { const s = e.target.value; setCampaign({ ...campaign, targetScopeType: s, targetProvince: s === "NATIONWIDE" ? "" : campaign.targetProvince, targetDistrict: s === "DISTRICT" ? campaign.targetDistrict : "" }); }}>
                          <option value="NATIONWIDE">NATIONWIDE</option>
                          <option value="PROVINCE">PROVINCE WISE</option>
                          <option value="DISTRICT">DISTRICT WISE</option>
                        </select>
                      </div>
                      {(campaign.targetScopeType === "PROVINCE" || campaign.targetScopeType === "DISTRICT") && (
                        <div>
                          <label className="text-[11px] font-bold uppercase text-slate-500">Target Province</label>
                          <select className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" value={campaign.targetProvince || ""}
                            onChange={(e) => { const p = e.target.value; const allowed = getDistrictsForProvince(locationLookups, p); setCampaign({ ...campaign, targetProvince: p, targetDistrict: allowed.includes(campaign.targetDistrict) ? campaign.targetDistrict : "" }); }}>
                            <option value="">-- Select Province --</option>
                            {(locationLookups?.provinces || []).map((p) => <option key={p} value={p}>{p}</option>)}
                          </select>
                        </div>
                      )}
                      {campaign.targetScopeType === "DISTRICT" && (
                        <div>
                          <label className="text-[11px] font-bold uppercase text-slate-500">Target District</label>
                          <select className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" value={campaign.targetDistrict || ""}
                            onChange={(e) => { const d = e.target.value; const prov = campaign.targetProvince || locationLookups?.districts?.find((district) => district.name === d)?.province || ""; setCampaign({ ...campaign, targetProvince: prov, targetDistrict: d }); }}>
                            <option value="">{campaign.targetProvince ? `-- District in ${campaign.targetProvince} --` : "-- Select District --"}</option>
                            {(campaign.targetProvince
                              ? getDistrictsForProvince(locationLookups, campaign.targetProvince)
                              : locationLookups?.districts?.map(({ name }) => name) || []).map((d) => <option key={d} value={d}>{d}</option>)}
                          </select>
                        </div>
                      )}
                    </div>
                  </div>

                  </fieldset>

                  {/* Offer builder */}
                  <div className="space-y-3 pt-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-black uppercase tracking-wider text-slate-700">Custom Offers &amp; Prize Distribution</h3>
                        <p className="text-[11px] text-slate-500">Configure winning probability for each offer in any generated batch.</p>
                      </div>
                      <button type="button" onClick={addOffer} className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-slate-800 flex items-center gap-1">+ Add Offer</button>
                    </div>

                    {/* Distribution bar */}
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2">
                      <div className="flex items-center justify-between text-xs font-bold">
                        <span className="text-slate-700">Winning Share: <span className={totalPct > 100 ? "text-rose-600" : "text-emerald-700"}>{totalPct}%</span></span>
                        <span className="text-slate-500">🍀 No-Prize: <span className="text-slate-800">{luckPct}%</span></span>
                      </div>
                      <div className="h-4 w-full overflow-hidden rounded-full bg-slate-200 flex">
                        {campaign.offers.map((o, i) => {
                          const p = o.allocationMode === "PERCENTAGE" ? Number(o.percentage) || 0 : 0;
                          if (p <= 0) return null;
                          const colors = ["bg-amber-500", "bg-indigo-500", "bg-emerald-500", "bg-purple-500", "bg-pink-500"];
                          return <div key={o.id || i} style={{ width: `${Math.min(100, p)}%` }} className={`${colors[i % 5]} flex items-center justify-center text-[9px] font-bold text-white`} title={`${o.name || `Offer ${i + 1}`}: ${p}%`}>{p >= 5 ? `${p}%` : ""}</div>;
                        })}
                        {luckPct > 0 && <div style={{ width: `${luckPct}%` }} className="bg-slate-300 flex items-center justify-center text-[9px] font-bold text-slate-600">{luckPct >= 10 ? `${luckPct}% No-Prize` : ""}</div>}
                      </div>
                      {totalPct > 100 && <p className="text-[11px] font-bold text-rose-600">⚠️ Total percentage exceeds 100%. Adjust offer percentages.</p>}
                    </div>

                    {/* Offer cards */}
                    <div className="space-y-3">
                      {campaign.offers.map((offer, index) => (
                        <div key={offer.id || index} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm space-y-3">
                          <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                            <div className="flex items-center gap-2">
                              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-amber-100 text-[11px] font-black text-amber-800">{index + 1}</span>
                              <span className="text-xs font-bold text-slate-800">Offer #{index + 1}</span>
                            </div>
                            {campaign.offers.length > 1 && <button type="button" onClick={() => removeOffer(index)} className="text-xs text-rose-500 hover:text-rose-700 font-bold">Remove</button>}
                          </div>
                          <div className="grid gap-3 sm:grid-cols-12">
                            <div className="sm:col-span-6">
                              <label className="text-[11px] font-bold uppercase text-slate-500">Offer Name</label>
                              <input required className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" placeholder="e.g. 10% Discount Voucher" value={offer.name} onChange={(e) => updateOffer(index, "name", e.target.value)} />
                            </div>
                            <div className="sm:col-span-3">
                              <label className="text-[11px] font-bold uppercase text-slate-500">Benefit Type</label>
                              <select className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" value={offer.benefitType} onChange={(e) => updateOffer(index, "benefitType", e.target.value)}>
                                <option value="DISCOUNT">DISCOUNT (%)</option>
                                <option value="VOUCHER">VOUCHER (Rs)</option>
                                <option value="GIFT">FREE GIFT</option>
                                <option value="CUSTOM">CUSTOM</option>
                              </select>
                            </div>
                            <div className="sm:col-span-3">
                              <label className="text-[11px] font-bold uppercase text-slate-500">Reward Value</label>
                              <input
                                type="number"
                                min={["DISCOUNT", "GIFT", "VOUCHER"].includes(offer.benefitType) ? "0.01" : "0"}
                                max={offer.benefitType === "DISCOUNT" ? "100" : undefined}
                                step="any"
                                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                                value={offer.value}
                                onChange={(e) => updateOffer(index, "value", Number(e.target.value))}
                              />
                            </div>
                            {campaign.isOwnStore && offer.benefitType === "DISCOUNT" && (
                              <div className="sm:col-span-3">
                                <label className="text-[11px] font-bold uppercase text-slate-500">Maximum Discount (Rs)</label>
                                <input
                                  type="number"
                                  min="0.01"
                                  step="0.01"
                                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
                                  placeholder="No limit"
                                  value={offer.maxDiscountAmount ?? ""}
                                  onChange={(e) => updateOffer(index, "maxDiscountAmount", e.target.value === "" ? null : Number(e.target.value))}
                                />
                                <p className="mt-1 text-[10px] text-slate-500">Optional cap for the percentage discount.</p>
                              </div>
                            )}
                            {campaign.isOwnStore && (
                              <div className="sm:col-span-3">
                                <label className="text-[11px] font-bold uppercase text-slate-500">Eligible Product Tier</label>
                                <select
                                  className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                                  value={offer.productTier || "ALL"}
                                  onChange={(e) => updateOffer(index, "productTier", e.target.value)}
                                >
                                  <option value="ALL">All tiers</option>
                                  <option value="S">S tier</option>
                                  <option value="A">A tier</option>
                                  <option value="B">B tier</option>
                                </select>
                                <p className="mt-1 text-[10px] text-slate-500">Discounts apply to matching product lines; other perks require a matching product in the order.</p>
                              </div>
                            )}
                            <div className="sm:col-span-4">
                              <label className="text-[11px] font-bold uppercase text-slate-500">Distribution Mode</label>
                              <select className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" value={offer.allocationMode} onChange={(e) => updateOffer(index, "allocationMode", e.target.value)}>
                                <option value="PERCENTAGE">Percentage of Cards (%)</option>
                                <option value="QUANTITY">Fixed Number of Cards</option>
                              </select>
                            </div>
                            <div className="sm:col-span-4">
                              <label className="text-[11px] font-bold uppercase text-slate-500">{offer.allocationMode === "PERCENTAGE" ? "Card Share (%)" : "Cards Count"}</label>
                              <input type="number" min="0" max={offer.allocationMode === "PERCENTAGE" ? 100 : 5000} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold"
                                value={offer.allocationMode === "PERCENTAGE" ? offer.percentage : offer.quantity}
                                onChange={(e) => { const v = Number(e.target.value); updateOffer(index, offer.allocationMode === "PERCENTAGE" ? "percentage" : "quantity", v); }} />
                            </div>
                            <div className="sm:col-span-4">
                              <label className="text-[11px] font-bold uppercase text-slate-500">Example (per 500 batch)</label>
                              <div className="mt-1 rounded-lg bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-600 border border-slate-100">
                                {offer.allocationMode === "PERCENTAGE" ? `~${Math.round(((offer.percentage || 0) / 100) * 500)} cards` : `${offer.quantity || 0} cards total`}
                              </div>
                            </div>
                            <div className="sm:col-span-6">
                              <label className="text-[11px] font-bold uppercase text-slate-500">Description (Optional)</label>
                              <input className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" placeholder="e.g. Valid on all winter jackets" value={offer.description} onChange={(e) => updateOffer(index, "description", e.target.value)} />
                            </div>
                            <div className="sm:col-span-6">
                              <label className="text-[11px] font-bold uppercase text-slate-500">Terms &amp; Reward Expiry</label>
                              <div className="mt-1 grid grid-cols-2 gap-2">
                                <input className="rounded-lg border border-slate-200 px-3 py-2 text-xs" placeholder="Terms" value={offer.terms} onChange={(e) => updateOffer(index, "terms", e.target.value)} />
                                <input type="number" min="1" max="2147483647" step="1" className="rounded-lg border border-slate-200 px-3 py-2 text-xs" placeholder="Days from claim (optional)" aria-label="Reward validity in days from claim" value={offer.rewardValidityDays} onChange={(e) => updateOffer(index, "rewardValidityDays", e.target.value)} />
                              </div>
                              <p className="mt-1 text-[10px] text-slate-500">Reward expiry starts when each customer claims it. Leave blank for no expiry.</p>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {!editingCampaignId && <details className="group rounded-xl border border-slate-200 bg-white">
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-4">
                      <span>
                        <span className="block text-xs font-bold text-slate-800">Advanced settings</span>
                        <span className="mt-0.5 block text-[11px] text-slate-500">Campaign dates and optional customer promo media</span>
                      </span>
                      <span className="text-xs font-bold text-emerald-700 group-open:hidden">Show</span>
                      <span className="hidden text-xs font-bold text-emerald-700 group-open:inline">Hide</span>
                    </summary>
                    <div className="space-y-4 border-t border-slate-100 p-4">
                  {/* Campaign dates */}
                  <div className="rounded-xl bg-amber-50 border border-amber-200 p-4 space-y-3">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-amber-700">Campaign &amp; Card Dates</p>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <div>
                        <label className="text-[11px] font-bold uppercase text-slate-500">Campaign Start Date</label>
                        <p className="text-[10px] text-slate-400 mb-1">Optional. Cards cannot be used before this date.</p>
                        <input
                          type="date"
                          className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                          max={campaign.endsAt || ""}
                          value={campaign.startsAt}
                          onChange={(e) => setCampaign({ ...campaign, startsAt: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="text-[11px] font-bold uppercase text-slate-500">Campaign End Date</label>
                        <p className="text-[10px] text-slate-400 mb-1">After this date, no new cards can be attached to orders.</p>
                        <input
                          type="date"
                          className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                          min={campaign.startsAt || ""}
                          value={campaign.endsAt}
                          onChange={(e) => setCampaign({ ...campaign, endsAt: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="text-[11px] font-bold uppercase text-slate-500">Card Expiry Date <span className="text-amber-600">*</span></label>
                        <p className="text-[10px] text-slate-400 mb-1">Must be ≥ 1 day after campaign end. Customers can still redeem until this date.</p>
                        <input
                          type="date"
                          className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                          min={campaign.endsAt ? new Date(new Date(campaign.endsAt).getTime() + 86400000).toISOString().split("T")[0] : ""}
                          value={campaign.cardExpiresAt}
                          onChange={(e) => setCampaign({ ...campaign, cardExpiresAt: e.target.value })}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Sponsor Ad / Promo Interstitial */}
                  <div className="rounded-xl bg-indigo-50/70 border border-indigo-200 p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="text-[11px] font-black uppercase tracking-wider text-indigo-900">
                        🎬 Sponsor Ad / Promo Media (Shown to Customer Before QR Scan)
                      </p>
                      <span className="text-[10px] text-indigo-700 bg-indigo-100 px-2 py-0.5 rounded font-bold">Optional Ad Placement</span>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-12">
                      <div className="sm:col-span-12">
                        <label className="text-[11px] font-bold uppercase text-slate-500">Promo image or video</label>
                        <input
                          type="file"
                          accept="image/jpeg,.jfif,image/png,image/webp,image/avif,.avif,video/mp4,video/webm"
                          disabled={adMediaUploading}
                          onChange={async (event) => {
                            const file = event.currentTarget.files?.[0];
                            event.currentTarget.value = "";
                            if (!file) return;
                            const formData = new FormData();
                            formData.append("media", file);
                            setAdMediaUploading(true);
                            try {
                              const response = await axios.post(
                                `${backendUrl}/api/marketing-cards/admin/campaign-media`,
                                formData,
                                { headers: { token } },
                              );
                              if (!response.data.success) throw new Error(response.data.message);
                              setCampaign((current) => ({
                                ...current,
                                adMediaType: response.data.media.mediaType,
                                adMediaUrl: response.data.media.mediaUrl,
                              }));
                              toast.success("Promo media uploaded.");
                            } catch (error) {
                              toast.error(error.response?.data?.message || error.message || "Promo media upload failed.");
                            } finally {
                              setAdMediaUploading(false);
                            }
                          }}
                          className="mt-1 block w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm file:mr-3 file:rounded file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-xs file:font-bold"
                        />
                        <p className="mt-1 text-[10px] text-slate-500">JPG, PNG, WebP, AVIF, MP4, or WebM, up to 50 MB. {adMediaUploading ? "Uploading..." : campaign.adMediaType !== "NONE" ? `Uploaded ${campaign.adMediaType.toLowerCase()}.` : "Optional."}</p>
                        {campaign.adMediaUrl && (
                          <div className="mt-3 flex items-start gap-3">
                            {campaign.adMediaType === "VIDEO" ? (
                              <video src={campaign.adMediaUrl} controls muted className="max-h-36 max-w-full rounded border border-slate-200" />
                            ) : (
                              <img src={campaign.adMediaUrl} alt="Promo media preview" className="max-h-36 max-w-full rounded border border-slate-200 object-contain" />
                            )}
                            <button
                              type="button"
                              onClick={() => setCampaign((current) => ({ ...current, adMediaType: "NONE", adMediaUrl: "" }))}
                              className="text-xs font-bold text-red-700 hover:underline"
                            >
                              Remove
                            </button>
                          </div>
                        )}
                      </div>

                      {campaign.adMediaType !== "NONE" && (
                        <>
                          <div className="sm:col-span-6">
                            <label className="text-[11px] font-bold uppercase text-slate-500">Ad Headline</label>
                            <input
                              className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                              placeholder="e.g. Exclusive styling perks at our flagship salon!"
                              value={campaign.adHeadline}
                              onChange={(e) => setCampaign({ ...campaign, adHeadline: e.target.value })}
                            />
                          </div>
                          <div className="sm:col-span-6">
                            <label className="text-[11px] font-bold uppercase text-slate-500">External Store / Web Link</label>
                            <input
                              className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                              placeholder="https://partnerbrand.com"
                              value={campaign.adExternalLink}
                              onChange={(e) => setCampaign({ ...campaign, adExternalLink: e.target.value })}
                            />
                          </div>
                          <div className="sm:col-span-12">
                            <label className="text-[11px] font-bold uppercase text-slate-500">Ad Description / Call to Action</label>
                            <textarea
                              rows={2}
                              className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                              placeholder="Brief message introducing the partner reward to the customer..."
                              value={campaign.adDescription}
                              onChange={(e) => setCampaign({ ...campaign, adDescription: e.target.value })}
                            />
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                    </div>
                  </details>}

                  {/* Submit campaign */}
                  <button disabled={working || adMediaUploading}
                    onClick={async () => {
                      if (!campaign.isOwnStore && !campaign.marketingPartnerId) return toast.error("Please select a partner.");
                      if (!campaign.name.trim()) return toast.error("Please enter a campaign name.");
                      if (campaign.targetScopeType === "PROVINCE" && !campaign.targetProvince) return toast.error("Please select a target province.");
                      if (campaign.targetScopeType === "DISTRICT" && !campaign.targetDistrict) return toast.error("Please select a target district.");
                      if (campaign.offers.length === 0 || campaign.offers.some((o) => !o.name.trim())) return toast.error("Please name all offers.");
                      if (campaign.offers.some((offer) => offer.rewardValidityDays !== "" && (!Number.isInteger(Number(offer.rewardValidityDays)) || Number(offer.rewardValidityDays) < 1 || Number(offer.rewardValidityDays) > 2147483647))) return toast.error("Reward validity must be a positive whole number of days, or blank for no expiry.");
                      if (campaign.isOwnStore && campaign.offers.some((offer) => offer.benefitType === "DISCOUNT" && offer.maxDiscountAmount !== null && offer.maxDiscountAmount !== undefined && (!Number.isFinite(Number(offer.maxDiscountAmount)) || Number(offer.maxDiscountAmount) <= 0))) return toast.error("Maximum discount must be greater than zero.");
                      if (campaign.adMediaType !== "NONE" && !campaign.adMediaUrl) return toast.error("Please upload the selected promo media.");
                      if (totalPct > 100) return toast.error("Total percentage cannot exceed 100%.");
                      if (campaign.isOwnStore && (!Number.isInteger(Number(campaign.maxScansPerCustomer)) || Number(campaign.maxScansPerCustomer) < 1 || Number(campaign.maxScansPerCustomer) > 5000)) return toast.error("Own Store campaign cap must be an integer between 1 and 5000.");
                      if (campaign.startsAt && campaign.endsAt && campaign.startsAt > campaign.endsAt) return toast.error("Campaign start date cannot be after its end date.");
                      // Date validation
                      if (campaign.endsAt && campaign.cardExpiresAt) {
                        const end = new Date(campaign.endsAt);
                        const expiry = new Date(campaign.cardExpiresAt);
                        const minExpiry = new Date(end.getTime() + 86400000);
                        if (expiry < minExpiry) return toast.error("Card expiry date must be at least 1 day after the campaign end date.");
                      }
                      const formattedBenefits = campaign.offers.map((o) => ({
                        name: o.name.trim(),
                        description: o.description || null,
                        benefitType: o.benefitType,
                        value: Number(o.value || 0),
                        ...(campaign.isOwnStore && o.benefitType === "DISCOUNT" && o.maxDiscountAmount ? { maxDiscountAmount: Number(o.maxDiscountAmount) } : {}),
                        percentage: o.allocationMode === "PERCENTAGE" ? Number(o.percentage || 0) : 0,
                        quantity: o.allocationMode === "QUANTITY" ? Number(o.quantity || 0) : 0,
                        ...(campaign.isOwnStore ? { productTier: o.productTier || "ALL" } : {}),
                        terms: o.terms || null,
                        rewardValidityDays: o.rewardValidityDays === "" ? null : Number(o.rewardValidityDays),
                      }));
                      if (campaign.isOwnStore && campaign.offers.some((offer) => !["ALL", "S", "A", "B"].includes(String(offer.productTier || "ALL").toUpperCase()))) return toast.error("Choose a valid product tier for each Own Store reward.");
                      if (editingCampaignId) {
                        const result = await submit(
                          `/api/marketing-cards/admin/own-store/campaigns/${editingCampaignId}/rewards`,
                          { benefits: formattedBenefits },
                          "Campaign rewards updated.",
                          "patch",
                        );
                        if (result) cancelEditCampaignRewards();
                        return;
                      }
                      const payload = {
                        isOwnStore: campaign.isOwnStore,
                        maxScansPerCustomer: campaign.isOwnStore ? Number(campaign.maxScansPerCustomer) : 1,
                        marketingPartnerId: campaign.marketingPartnerId,
                        name: campaign.name.trim(),
                        targetScopeType: campaign.targetScopeType,
                        targetProvince: campaign.targetScopeType === "NATIONWIDE" ? null : campaign.targetProvince,
                        targetDistrict: campaign.targetScopeType === "DISTRICT" ? campaign.targetDistrict : null,
                        startsAt: campaign.startsAt || null,
                        endsAt: campaign.endsAt || null,
                        cardExpiresAt: campaign.cardExpiresAt || null,
                        adMediaType: campaign.adMediaType || "NONE",
                        adMediaUrl: campaign.adMediaUrl || null,
                        adHeadline: campaign.adHeadline || null,
                        adDescription: campaign.adDescription || null,
                        adExternalLink: campaign.adExternalLink || null,
                        benefits: formattedBenefits,
                      };
                      const endpoint = campaign.isOwnStore
                        ? "/api/marketing-cards/admin/own-store/campaigns"
                        : "/api/marketing-cards/admin/campaigns";
                      const r = await submit(endpoint, payload, `Campaign created with ${formattedBenefits.length} offer(s).`);
                      if (r) {
                        if (r.campaign?.id) {
                          setBatch((current) => ({ ...current, campaignId: r.campaign.id }));
                        }
                        setCampaign(createInitialCampaign());
                        setSetupStep(2);
                      }
                    }}
                    className="w-full rounded-xl bg-slate-900 py-3 text-sm font-bold text-white shadow-sm hover:bg-slate-800 disabled:opacity-50">
                    {editingCampaignId ? "Update Campaign Rewards" : "Create Campaign with Configured Offers"}
                  </button>
                  {editingCampaignId && (
                    <button type="button" disabled={working} onClick={cancelEditCampaignRewards} className="w-full rounded-xl border border-slate-200 bg-white py-2.5 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                      Cancel reward editing
                    </button>
                  )}
                </div>
              </section>
            </div>
          </div>

          {!editingCampaignId && <div className="flex justify-between gap-3">
            {setupStep > 1 ? (
              <button type="button" onClick={() => setSetupStep((step) => step - 1)} className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50">
                Back
              </button>
            ) : <span />}
            {setupStep < 3 && (
              <button
                type="button"
                onClick={() => setSetupStep((step) => step + 1)}
                disabled={setupStep === 2 && campaigns.length === 0}
                className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-bold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {setupStep === 1 ? "Continue to Generate" : "Continue to Distribute"}
              </button>
            )}
          </div>}
        </div>
      )}

      {/* Invalidate modal */}
      {showInvalidate && (
        <InvalidateModal count={selected.size} working={working} onConfirm={handleInvalidate} onClose={() => !working && setShowInvalidate(false)} />
      )}

      {/* Print Sheet Modal */}
      {printModalData.isOpen && (
        <PrintSheetModal
          {...printModalData}
          onClose={() => setPrintModalData((prev) => ({ ...prev, isOpen: false }))}
        />
      )}
    </div>
  );
};

MarketingCards.propTypes = {
  token: PropTypes.string.isRequired,
};

export default MarketingCards;
