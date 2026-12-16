/* eslint-disable react/prop-types */
import { useEffect, useRef, useState } from "react";
import axios from "axios";
import { Link } from "react-router-dom";
import { backendUrl, currency } from "../../App";
import { toast } from "react-toastify";
import { usePermissions } from "../../auth/PermissionsContext";
import { getBranchesForLocation, getDistrictsForProvince, useLocationLookups } from "../../utils/locationLookups";

const fieldClass = "mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-indigo-500";
const numericValue = (value, fallback = 0) => (value === null || value === undefined ? fallback : Number(value));

const DistributorProfileSection = ({ distributor, token, onUpdated }) => {
  const [profile, setProfile] = useState({});
  const [rate, setRate] = useState({});
  const [bonusPlans, setBonusPlans] = useState([]);
  const [bonusTiers, setBonusTiers] = useState([{ targetCount: "", bonusAmount: "" }]);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingRate, setSavingRate] = useState(false);
  const [savingBonusPlan, setSavingBonusPlan] = useState(false);
  const [evaluatingGrowth, setEvaluatingGrowth] = useState(false);
  const [growthTerritory, setGrowthTerritory] = useState({ province: "", district: "" });
  const [treasuryAccounts, setTreasuryAccounts] = useState([]);
  const [treasuryAccountError, setTreasuryAccountError] = useState("");
  const [depositAmount, setDepositAmount] = useState("");
  const [depositId, setDepositId] = useState("");
  const [depositForm, setDepositForm] = useState({
    financialAccountId: "",
    amount: "",
    reference: "",
    holdEvidenceFile: null,
    refundEvidenceFile: null,
    notes: "",
  });
  const [savingDeposit, setSavingDeposit] = useState(false);
  const holdEvidenceInput = useRef(null);
  const refundEvidenceInput = useRef(null);
  const [salaryAmount, setSalaryAmount] = useState("");
  const { lookups: locationLookups, lookupError } = useLocationLookups(backendUrl);
  const { can } = usePermissions();
  const canEdit = can("distributor:admin_review");

  useEffect(() => {
    setProfile({
      name: distributor.name || "",
      phone: distributor.phone || "",
      address: distributor.address || "",
      city: distributor.city || "",
      province: distributor.province || "",
      district: distributor.district || "",
      street: distributor.street || "",
      landmark: distributor.landmark || "",
      ncmPickupBranch: distributor.ncmPickupBranch || "",
      pickupAddress: distributor.pickupAddress || "",
      pickupContactName: distributor.pickupContactName || "",
      pickupContactPhone: distributor.pickupContactPhone || "",
      pickupWindow: distributor.pickupWindow || "",
      returnInstructions: distributor.returnInstructions || "",
      hubSaleReturnWindowDays: Number(distributor.hubSaleReturnWindowDays ?? 7),
      storeCode: distributor.storeCode || "",
      initialStockLimit: Number(distributor.initialStockLimit || 0),
      maximumStockLimit: Number(distributor.maximumStockLimit || 0),
      settlementCycle: distributor.settlementCycle || "WEEKLY",
      depositStatus: distributor.depositStatus || "NOT_REQUIRED",
      depositAmount: Number(distributor.depositAmount || 0),
    });
    const generalRate = distributor.deliveryChargeNegotiations?.find((item) => !item.productId && item.status === "APPROVED") || {};
    setRate({
      deliveryCharge: numericValue(generalRate.deliveryCharge),
      returnCharge: numericValue(generalRate.returnCharge),
      stockTransferCharge: numericValue(generalRate.stockTransferCharge ?? generalRate.ncmTransferCharge),
      ncmTransferCharge: numericValue(generalRate.ncmTransferCharge ?? generalRate.stockTransferCharge),
      counterSaleCharge: numericValue(generalRate.counterSaleCharge),
      commissionRate: numericValue(generalRate.commissionRate),
      commissionBasis: ["GROSS_PROFIT", "NET_PROFIT"].includes(generalRate.commissionBasis)
        ? "GROSS_PROFIT"
        : "NET_SALES",
      vatRate: numericValue(generalRate.vatRate),
      vatInclusive: Boolean(generalRate.vatInclusive),
    });
    const activeDeposit = (distributor.deposits || []).find((item) => ["PENDING", "HELD", "REFUND_PENDING"].includes(item.status));
    setDepositId(activeDeposit?.id || "");
  }, [distributor, locationLookups]);

  useEffect(() => {
    let active = true;
    axios.get(`${backendUrl}/api/admin/distributor-rates/bonus-plans`, {
      headers: { token },
      params: { distributorId: distributor.id },
    }).then((response) => {
      if (!active) return;
      const plans = response.data?.plans || [];
      setBonusPlans(plans);
      const plan = plans.find((item) => item.status === "ACTIVE" && !item.effectiveUntil);
      if (plan && Array.isArray(plan.tiers)) {
        setBonusTiers(plan.tiers.map((tier) => ({
          targetCount: String(tier.targetCount),
          bonusAmount: String(tier.bonusAmount),
        })));
      }
    }).catch((error) => {
      console.error("Failed to load distributor bonus plans", error);
      toast.error(error.response?.data?.message || "Unable to load distributor bonus plans.");
    });
    return () => { active = false; };
  }, [distributor.id, token]);

  useEffect(() => {
    let active = true;
    axios.get(`${backendUrl}/api/finance/treasury-accounts`, { headers: { token } })
      .then((response) => {
        if (!Array.isArray(response.data?.accounts)) {
          throw new Error(response.data?.message || "Unable to load Treasury accounts.");
        }
        if (active) {
          setTreasuryAccounts(response.data.accounts);
          setTreasuryAccountError("");
        }
      })
      .catch((error) => {
        if (active) {
          setTreasuryAccounts([]);
          setTreasuryAccountError(error.response?.data?.message || error.message || "Unable to load Treasury accounts.");
        }
      });
    return () => { active = false; };
  }, [token]);

  const updateField = (field, value) => setProfile((current) => {
    if (field === "province") {
      return {
        ...current,
        province: value,
        district: getDistrictsForProvince(locationLookups, value)[0] || "",
        city: "",
        ncmPickupBranch: "",
        street: "",
      };
    }
    if (field === "district") {
      return { ...current, district: value, city: "", ncmPickupBranch: "", street: "" };
    }
    if (field === "city") {
      return { ...current, city: value, ncmPickupBranch: value.toUpperCase(), street: "" };
    }
    return { ...current, [field]: value };
  });

  const selectedBranch = locationLookups?.branches?.find(
    (branch) => branch.name.toLocaleLowerCase() === String(profile.ncmPickupBranch || "").toLocaleLowerCase(),
  );
  const streetOptions = selectedBranch?.coveredAreas || [];

  const evaluateGrowth = async () => {
    setEvaluatingGrowth(true);
    try {
      await axios.post(
        `${backendUrl}/api/admin/distributors/${distributor.id}/growth/evaluate`,
        {},
        { headers: { token } },
      );
      toast.success("Growth recommendations evaluated.");
      onUpdated();
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to evaluate growth.");
    } finally {
      setEvaluatingGrowth(false);
    }
  };

  const reviewGrowth = async (recommendation, decision) => {
    try {
      const body = decision === "APPROVE"
        ? {
            decision,
            ...(recommendation.recommendationType === "STOCK_LIMIT"
              ? { maximumStockLimit: recommendation.proposedValue?.maximumStockLimit }
              : {
                  province: growthTerritory.province,
                  district: growthTerritory.district,
                }),
          }
        : { decision, reviewNotes: "Admin declined growth recommendation." };
      await axios.post(
        `${backendUrl}/api/admin/distributors/${distributor.id}/growth/recommendations/${recommendation.id}/review`,
        body,
        { headers: { token } },
      );
      toast.success(decision === "APPROVE" ? "Growth recommendation approved." : "Growth recommendation rejected.");
      onUpdated();
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to review growth recommendation.");
    }
  };

  const requestDeposit = async (event) => {
    event.preventDefault();
    if (!/^\d+(?:\.\d{1,2})?$/.test(String(depositAmount).trim()) || Number(depositAmount) <= 0) {
      toast.error("Enter a positive deposit amount with no more than two decimal places.");
      return;
    }
    setSavingDeposit(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/admin/distributors/${distributor.id}/deposits/request`,
        { amount: String(depositAmount).trim(), idempotencyKey: crypto.randomUUID(), notes: "Refundable distributor security deposit requested by Admin." },
        { headers: { token } },
      );
      setDepositId(response.data?.deposit?.id || "");
      setDepositAmount("");
      toast.success("Security deposit request created.");
      onUpdated();
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to request the security deposit.");
    } finally {
      setSavingDeposit(false);
    }
  };

  const viewDepositEvidence = async (evidenceDepositId, kind) => {
    const evidenceWindow = window.open("about:blank", "_blank");
    if (!evidenceWindow) {
      toast.error("Allow pop-ups to view deposit evidence.");
      return;
    }
    evidenceWindow.opener = null;
    try {
      const response = await axios.get(
        `${backendUrl}/api/admin/distributors/${distributor.id}/deposits/${evidenceDepositId}/evidence/${kind}`,
        { headers: { token } },
      );
      if (!response.data?.success || !response.data.url) {
        throw new Error(response.data?.message || "Unable to retrieve deposit evidence.");
      }
      evidenceWindow.location.href = response.data.url;
    } catch (error) {
      evidenceWindow.close();
      toast.error(error.response?.data?.message || error.message || "Unable to retrieve deposit evidence.");
    }
  };

  const holdDeposit = async (event) => {
    event.preventDefault();
    if (!depositId || !depositForm.financialAccountId || !depositForm.reference?.trim() || !depositForm.holdEvidenceFile) {
      toast.error("Select a Treasury account, enter the receipt reference, and attach receipt evidence.");
      return;
    }
    setSavingDeposit(true);
    try {
      const formData = new FormData();
      formData.append("financialAccountId", depositForm.financialAccountId);
      formData.append("receivedAmount", depositForm.amount);
      formData.append("receiptReference", depositForm.reference);
      formData.append("notes", depositForm.notes);
      formData.append("evidence", depositForm.holdEvidenceFile);
      await axios.post(
        `${backendUrl}/api/admin/distributors/${distributor.id}/deposits/${depositId}/hold`,
        formData,
        { headers: { token, "Content-Type": "multipart/form-data" } },
      );
      toast.success("Security deposit recorded and held.");
      setDepositForm((current) => ({ ...current, amount: "", reference: "", holdEvidenceFile: null, notes: "" }));
      if (holdEvidenceInput.current) holdEvidenceInput.current.value = "";
      onUpdated();
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to record the deposit.");
    } finally {
      setSavingDeposit(false);
    }
  };

  const refundDeposit = async (event) => {
    event.preventDefault();
    if (!depositId || !depositForm.financialAccountId || !depositForm.reference?.trim() || !depositForm.refundEvidenceFile) {
      toast.error("Select a Treasury account, enter the refund reference, and attach refund evidence.");
      return;
    }
    setSavingDeposit(true);
    try {
      const formData = new FormData();
      formData.append("financialAccountId", depositForm.financialAccountId);
      formData.append("refundAmount", depositForm.amount);
      formData.append("refundReference", depositForm.reference);
      formData.append("notes", depositForm.notes);
      formData.append("evidence", depositForm.refundEvidenceFile);
      await axios.post(
        `${backendUrl}/api/admin/distributors/${distributor.id}/deposits/${depositId}/refund`,
        formData,
        { headers: { token, "Content-Type": "multipart/form-data" } },
      );
      toast.success("Security deposit refund recorded.");
      setDepositForm((current) => ({ ...current, amount: "", reference: "", refundEvidenceFile: null, notes: "" }));
      if (refundEvidenceInput.current) refundEvidenceInput.current.value = "";
      onUpdated();
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to record the deposit refund.");
    } finally {
      setSavingDeposit(false);
    }
  };

  const saveSalary = async (event) => {
    event.preventDefault();
    if (!/^\d+(?:\.\d{1,2})?$/.test(String(salaryAmount).trim()) || Number(salaryAmount) <= 0) {
      toast.error("Enter a positive monthly salary amount.");
      return;
    }
    try {
      await axios.post(
        `${backendUrl}/api/admin/distributors/${distributor.id}/salary-plans`,
        { monthlyAmount: String(salaryAmount).trim(), effectiveFrom: new Date().toISOString(), notes: "Monthly distributor salary plan." },
        { headers: { token } },
      );
      setSalaryAmount("");
      toast.success("Monthly salary plan saved.");
      onUpdated();
    } catch (error) {
      toast.error(error.response?.data?.message || "Unable to save salary plan.");
    }
  };

  const saveProfile = async (event) => {
    event.preventDefault();
    setSavingProfile(true);
    try {
      const response = await axios.put(
        `${backendUrl}/api/admin/distributor-applications/${distributor.id}/profile`,
        profile,
        { headers: { token } },
      );
      if (response.data?.success === false) throw new Error(response.data.message || "Unable to update distributor profile.");
      toast.success("Distributor profile updated.");
      onUpdated();
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to update distributor profile.");
    } finally {
      setSavingProfile(false);
    }
  };

  const saveRate = async (event) => {
    event.preventDefault();
    setSavingRate(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/admin/distributor-rates`,
        { distributorId: distributor.id, ...rate, status: "APPROVED", notes: "Updated from distributor detail profile." },
        { headers: { token } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to update distributor rates.");
      toast.success("Approved distributor rates updated.");
      onUpdated();
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to update distributor rates.");
    } finally {
      setSavingRate(false);
    }
  };

  const setRateValue = (field, value) => setRate((current) => ({ ...current, [field]: Number(value) }));
  const saveBonusPlan = async (event) => {
    event.preventDefault();
    const tiers = bonusTiers
      .filter((tier) => tier.targetCount !== "" || tier.bonusAmount !== "")
      .map((tier) => ({ targetCount: Number(tier.targetCount), bonusAmount: Number(tier.bonusAmount) }));
    if (!tiers.length || tiers.some((tier) => !Number.isInteger(tier.targetCount) || tier.targetCount < 1 || !Number.isFinite(tier.bonusAmount) || tier.bonusAmount <= 0)) {
      toast.error("Every bonus tier needs a whole-delivery target and a positive bonus amount.");
      return;
    }
    setSavingBonusPlan(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/admin/distributor-rates/bonus-plans`,
        { distributorId: distributor.id, tiers, notes: "Monthly completed-delivery target bonus." },
        { headers: { token } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to save the bonus plan.");
      setBonusPlans((current) => [response.data.plan, ...current.map((plan) => (
        plan.status === "ACTIVE" && !plan.effectiveUntil
          ? { ...plan, effectiveUntil: response.data.plan.effectiveFrom }
          : plan
      ))]);
      toast.success("Monthly delivery bonus plan saved.");
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to save the bonus plan.");
    } finally {
      setSavingBonusPlan(false);
    }
  };

  return (
    <div className="space-y-4">
      <section className="grid gap-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:grid-cols-2 xl:grid-cols-4">
        {[
          ["Pickup branch verification", distributor.pickupBranchStatus || "UNVERIFIED"],
          ["Quality rating", `${Number(distributor.qualityRating || 0).toFixed(1)} · ${distributor.ratingCount || 0} ratings`],
          ["Contract period", `${distributor.contractStartDate ? new Date(distributor.contractStartDate).toLocaleDateString() : "—"} to ${distributor.contractExpiryDate ? new Date(distributor.contractExpiryDate).toLocaleDateString() : "—"}`],
          ["Account created", distributor.account?.createdAt ? new Date(distributor.account.createdAt).toLocaleDateString() : "—"],
          ["Security deposit", `${distributor.depositStatus || "NOT_REQUIRED"} · ${currency} ${Number(distributor.depositAmount || 0).toFixed(2)}`],
        ].map(([label, value]) => <div key={label}><p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">{label}</p><p className="mt-1 text-sm font-semibold text-slate-800">{value}</p></div>)}
        <div className="sm:col-span-2 xl:col-span-4"><p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Service coverage</p><div className="mt-2 flex flex-wrap gap-2">{(distributor.locations || []).length ? distributor.locations.map((location) => <span key={location.id} className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700">{location.district}, {location.province}</span>) : <span className="text-xs text-slate-500">No additional covered districts.</span>}</div></div>
      </section>
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-bold text-slate-900">Monthly salary plan</h2>
            <p className="mt-1 text-xs text-slate-500">Optional fixed compensation. Closed calendar months become payable earnings and remain additive to commission and service pay.</p>
          </div>
        </div>
        {(distributor.salaryPlans || []).length ? (
          <div className="mt-3 divide-y divide-slate-100">
            {distributor.salaryPlans.slice(0, 5).map((plan) => (
              <div key={plan.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
                <span className="font-bold text-slate-800">{plan.status}</span>
                <span>{currency}{Number(plan.monthlyAmount || 0).toFixed(2)} / month</span>
                <span>From {new Date(plan.effectiveFrom).toLocaleDateString()}</span>
              </div>
            ))}
          </div>
        ) : <p className="mt-3 text-xs text-slate-500">No salary plan.</p>}
        {canEdit && (
          <form onSubmit={saveSalary} className="mt-3 flex flex-wrap items-end gap-2">
            <label className="text-xs font-semibold text-slate-600">Monthly salary ({currency})
              <input type="number" min="0.01" step="0.01" value={salaryAmount} onChange={(event) => setSalaryAmount(event.target.value)} className={`${fieldClass} w-48`} />
            </label>
            <button type="submit" className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white">Save salary plan</button>
          </form>
        )}
      </section>
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-bold text-slate-900">Performance growth review</h2>
            <p className="mt-1 text-xs leading-5 text-slate-500">Recommendations use the last 90 days of deliveries, returns, remittances, discrepancies, and customer rating. No limit or territory changes automatically.</p>
          </div>
          {canEdit && (
            <button type="button" disabled={evaluatingGrowth} onClick={evaluateGrowth} className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-bold text-indigo-700 disabled:opacity-50">
              {evaluatingGrowth ? "Evaluating…" : "Evaluate growth"}
            </button>
          )}
        </div>
        {(distributor.growthRecommendations || []).filter((item) => item.status === "PENDING").length ? (
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            {distributor.growthRecommendations.filter((item) => item.status === "PENDING").map((recommendation) => (
              <div key={recommendation.id} className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                <p className="font-bold">{recommendation.recommendationType === "STOCK_LIMIT" ? "Increase stock limit" : "Add verified territory"}</p>
                <p className="mt-1 leading-5">{recommendation.reason}</p>
                {recommendation.recommendationType === "STOCK_LIMIT" && (
                  <p className="mt-2">Suggested limit: <strong>{recommendation.proposedValue?.maximumStockLimit || 0} units</strong></p>
                )}
                {recommendation.recommendationType === "TERRITORY" && (
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <select value={growthTerritory.province} onChange={(event) => setGrowthTerritory({ province: event.target.value, district: "" })} className={`${fieldClass} bg-white`}>
                      <option value="">Province</option>
                      {(locationLookups?.provinces || []).map((province) => <option key={province} value={province}>{province}</option>)}
                    </select>
                    <select value={growthTerritory.district} onChange={(event) => setGrowthTerritory((current) => ({ ...current, district: event.target.value }))} className={`${fieldClass} bg-white`}>
                      <option value="">District</option>
                      {getDistrictsForProvince(locationLookups, growthTerritory.province).map((district) => <option key={district} value={district}>{district}</option>)}
                    </select>
                  </div>
                )}
                {canEdit && (
                  <div className="mt-3 flex gap-2">
                    <button type="button" onClick={() => reviewGrowth(recommendation, "APPROVE")} className="rounded-lg bg-emerald-700 px-3 py-2 font-bold text-white">Approve</button>
                    <button type="button" onClick={() => reviewGrowth(recommendation, "REJECT")} className="rounded-lg border border-rose-300 bg-white px-3 py-2 font-bold text-rose-700">Reject</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        ) : <p className="mt-3 text-xs text-slate-500">No pending growth recommendation.</p>}
      </section>
      <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-bold text-slate-900">Refundable security deposit</h2>
            <p className="mt-1 text-xs text-slate-500">Optional. Deposits are accounting liabilities and are posted only through treasury evidence.</p>
          </div>
          <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold text-slate-700">{distributor.depositStatus || "NOT_REQUIRED"}</span>
        </div>
        {treasuryAccountError && <p role="alert" className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{treasuryAccountError}</p>}
        {(distributor.deposits || []).length ? (
          <div className="mt-3 divide-y divide-slate-100">
            {distributor.deposits.slice(0, 5).map((deposit) => (
              <div key={deposit.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
                <span className="font-semibold text-slate-700">{deposit.status}</span>
                <span>Required: {currency} {Number(deposit.requiredAmount || 0).toFixed(2)}</span>
                <span>Held: {currency} {Number(deposit.heldAmount || 0).toFixed(2)}</span>
                <span>Refunded: {currency} {Number(deposit.refundedAmount || 0).toFixed(2)}</span>
                {deposit.receiptReference && <button type="button" onClick={() => viewDepositEvidence(deposit.id, "receipt")} className="font-semibold text-blue-700 underline">Receipt evidence</button>}
                {deposit.refundReference && <button type="button" onClick={() => viewDepositEvidence(deposit.id, "refund")} className="font-semibold text-blue-700 underline">Refund evidence</button>}
              </div>
            ))}
          </div>
        ) : <p className="mt-3 text-xs text-slate-500">No deposit record.</p>}
        {canEdit && (
          <div className="mt-4 grid gap-3 rounded-xl border border-slate-200 p-3 lg:grid-cols-3">
            <form onSubmit={requestDeposit} className="space-y-2">
              <p className="text-xs font-bold text-slate-800">Request deposit</p>
              <input type="number" min="0.01" step="0.01" value={depositAmount} onChange={(event) => setDepositAmount(event.target.value)} placeholder="Required amount" className={fieldClass} />
              <button type="submit" disabled={savingDeposit} className="rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">Request</button>
            </form>
            <form onSubmit={holdDeposit} className="space-y-2">
              <p className="text-xs font-bold text-slate-800">Record held deposit</p>
              <select value={depositForm.financialAccountId} onChange={(event) => setDepositForm((current) => ({ ...current, financialAccountId: event.target.value }))} className={`${fieldClass} bg-white`}>
                <option value="">Treasury account</option>
                {treasuryAccounts.map((account) => <option key={account.id} value={account.id}>{account.accountName} · {currency}{Number(account.currentBalance || 0).toFixed(2)}</option>)}
              </select>
              <input type="number" min="0.01" step="0.01" value={depositForm.amount} onChange={(event) => setDepositForm((current) => ({ ...current, amount: event.target.value }))} placeholder="Received amount" className={fieldClass} />
              <input value={depositForm.reference} onChange={(event) => setDepositForm((current) => ({ ...current, reference: event.target.value }))} placeholder="Bank transfer reference" className={fieldClass} />
              <label className="block text-xs font-semibold text-slate-600">Receipt evidence (JPG/PNG, max 8 MB)
                <input ref={holdEvidenceInput} type="file" accept="image/jpeg,image/png,image/avif,.avif" onChange={(event) => setDepositForm((current) => ({ ...current, holdEvidenceFile: event.target.files?.[0] || null }))} className={`${fieldClass} bg-white`} />
              </label>
              {depositForm.holdEvidenceFile && <p className="text-xs text-slate-600">Attached: {depositForm.holdEvidenceFile.name}</p>}
              <button type="submit" disabled={savingDeposit || !depositId || !treasuryAccounts.length} className="rounded-lg bg-emerald-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">Record held</button>
            </form>
            <form onSubmit={refundDeposit} className="space-y-2">
              <p className="text-xs font-bold text-slate-800">Record deposit refund</p>
              <select value={depositForm.financialAccountId} onChange={(event) => setDepositForm((current) => ({ ...current, financialAccountId: event.target.value }))} className={`${fieldClass} bg-white`}>
                <option value="">Treasury account</option>
                {treasuryAccounts.map((account) => <option key={account.id} value={account.id}>{account.accountName} · {currency}{Number(account.currentBalance || 0).toFixed(2)}</option>)}
              </select>
              <input type="number" min="0.01" step="0.01" value={depositForm.amount} onChange={(event) => setDepositForm((current) => ({ ...current, amount: event.target.value }))} placeholder="Refund amount" className={fieldClass} />
              <input value={depositForm.reference} onChange={(event) => setDepositForm((current) => ({ ...current, reference: event.target.value }))} placeholder="Refund reference" className={fieldClass} />
              <label className="block text-xs font-semibold text-slate-600">Refund evidence (JPG/PNG, max 8 MB)
                <input ref={refundEvidenceInput} type="file" accept="image/jpeg,image/png,image/avif,.avif" onChange={(event) => setDepositForm((current) => ({ ...current, refundEvidenceFile: event.target.files?.[0] || null }))} className={`${fieldClass} bg-white`} />
              </label>
              {depositForm.refundEvidenceFile && <p className="text-xs text-slate-600">Attached: {depositForm.refundEvidenceFile.name}</p>}
              <button type="submit" disabled={savingDeposit || !depositId || !treasuryAccounts.length} className="rounded-lg bg-indigo-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">Record refund</button>
            </form>
          </div>
        )}
      </section>
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(320px,0.8fr)]">
      <form onSubmit={saveProfile} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div><h2 className="font-bold text-slate-900">Business profile</h2><p className="mt-1 text-xs text-slate-500">Update contact, address and pickup details. Changes use the existing audited admin profile endpoint.</p></div>
        {lookupError && <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{lookupError}</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          {[
            ["name", "Business name"], ["phone", "Contact number"], ["province", "Province"], ["district", "District"], ["city", "City / NCM branch"], ["street", "Street / covered area"], ["landmark", "Landmark"], ["pickupContactName", "Pickup contact"], ["pickupContactPhone", "Pickup contact number"], ["pickupWindow", "Pickup window"], ["pickupAddress", "Pickup address"],
          ].map(([field, label]) => (
            <label key={field} className="text-xs font-semibold text-slate-600">{label}
              {["province", "district", "city", "street"].includes(field) ? (
                <select
                  value={profile[field] || ""}
                  onChange={(event) => updateField(field, event.target.value)}
                  disabled={!canEdit || !locationLookups}
                  className={`${fieldClass} bg-white disabled:bg-slate-50`}
                >
                  <option value="">Select {label.toLowerCase()}</option>
                  {(field === "province"
                    ? locationLookups?.provinces || []
                    : field === "district"
                      ? getDistrictsForProvince(locationLookups, profile.province)
                      : field === "city"
                        ? getBranchesForLocation(locationLookups, profile.province, profile.district).map(({ name }) => name)
                        : streetOptions
                  ).map((option) => <option key={option} value={option}>{option}</option>)}
                </select>
              ) : (
                <input value={profile[field] || ""} onChange={(event) => updateField(field, event.target.value)} readOnly={!canEdit} className={`${fieldClass} read-only:bg-slate-50`} />
              )}
            </label>
          ))}
          <label className="text-xs font-semibold text-slate-600 sm:col-span-2">Address<textarea rows={2} value={profile.address || ""} onChange={(event) => updateField("address", event.target.value)} readOnly={!canEdit} className={`${fieldClass} read-only:bg-slate-50`} /></label>
          <label className="text-xs font-semibold text-slate-600 sm:col-span-2">Return instructions<textarea rows={2} value={profile.returnInstructions || ""} onChange={(event) => updateField("returnInstructions", event.target.value)} readOnly={!canEdit} className={`${fieldClass} read-only:bg-slate-50`} /></label>
          <label className="text-xs font-semibold text-slate-600">Hub-sale return window (days)
            <input type="number" min="0" max="365" step="1" value={profile.hubSaleReturnWindowDays ?? 7} onChange={(event) => updateField("hubSaleReturnWindowDays", Number(event.target.value))} readOnly={!canEdit} className={`${fieldClass} read-only:bg-slate-50`} />
            <span className="mt-1 block text-[11px] font-normal leading-4 text-slate-500">The hub must receive the returned item before the deadline. Set to 0 to disable hub-sale returns. Expired returns cannot be overridden.</span>
          </label>
          <label className="text-xs font-semibold text-slate-600">Store code
            <input value={profile.storeCode || ""} onChange={(event) => updateField("storeCode", event.target.value)} readOnly={!canEdit} className={`${fieldClass} read-only:bg-slate-50`} placeholder="Optional unique code" />
          </label>
          <label className="text-xs font-semibold text-slate-600">Settlement cycle
            <select value={profile.settlementCycle || "WEEKLY"} onChange={(event) => updateField("settlementCycle", event.target.value)} disabled={!canEdit} className={`${fieldClass} bg-white disabled:bg-slate-50`}>
              <option value="WEEKLY">Weekly</option>
              <option value="BIWEEKLY">Biweekly</option>
              <option value="MONTHLY">Monthly</option>
            </select>
          </label>
          <label className="text-xs font-semibold text-slate-600">Initial stock limit (units)
            <input type="number" min="0" step="1" value={profile.initialStockLimit ?? 0} onChange={(event) => updateField("initialStockLimit", Number(event.target.value))} readOnly={!canEdit} className={`${fieldClass} read-only:bg-slate-50`} />
          </label>
          <label className="text-xs font-semibold text-slate-600">Maximum stock limit (units)
            <input type="number" min="0" step="1" value={profile.maximumStockLimit ?? 0} onChange={(event) => updateField("maximumStockLimit", Number(event.target.value))} readOnly={!canEdit} className={`${fieldClass} read-only:bg-slate-50`} />
          </label>
        </div>
        <p className="rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-600">
          A maximum limit of zero means no limit is configured. Changes are Admin-audited. Initial stock limit cannot exceed the maximum.
        </p>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
          {distributor.account?.manufacturerProfile ? (
            <Link to={`/manufacturers/${distributor.account.manufacturerProfile.id}`} className="text-xs font-bold text-indigo-700 hover:underline">
              Open separate manufacturer profile · {distributor.account.manufacturerProfile.name}
            </Link>
          ) : <span className="text-xs text-slate-500">No linked manufacturer profile.</span>}
          {canEdit && <button type="submit" disabled={savingProfile} className="rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-bold text-white disabled:opacity-50">{savingProfile ? "Saving…" : "Save profile"}</button>}
        </div>
      </form>

      <form onSubmit={saveRate} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div><h2 className="font-bold text-slate-900">General rate card</h2><p className="mt-1 text-xs text-slate-500">Saving records an approved general rate using the existing rate-card workflow.</p></div>
        <div className="rounded-xl border border-cyan-200 bg-cyan-50 p-4">
          <h3 className="text-sm font-bold text-cyan-950">Stock-transfer compensation</h3>
          <p className="mt-1 text-xs leading-5 text-cyan-900">
            Set the amount paid for each product unit successfully delivered by this distributor, regardless of NCM, self-delivery, phone order, or hub sale. This is additional to the channel-specific delivery or counter-sale compensation and is not the NCM carrier fee.
          </p>
          <label className="mt-3 block text-xs font-bold text-cyan-950">
            Amount per successfully delivered product unit ({currency})
            <input
              type="number"
              min="0"
              step="0.01"
              value={rate.stockTransferCharge ?? 0}
              onChange={(event) => setRateValue("stockTransferCharge", event.target.value)}
              readOnly={!canEdit}
              className={`${fieldClass} border-cyan-300 bg-white read-only:bg-slate-50`}
            />
          </label>
        </div>
        {[
          ["deliveryCharge", `Self-delivery / phone order compensation (${currency})`],
          ["counterSaleCharge", `Hub counter sale compensation (${currency})`],
          ["ncmTransferCharge", `NCM transfer compensation (${currency})`],
          ["returnCharge", `Return service charge (${currency})`],
          ["commissionRate", "Sales commission (%)"],
          ["vatRate", "VAT rate (%)"],
        ].map(([field, label]) => (
          <label key={field} className="block text-xs font-semibold text-slate-600">{label}
            <input type="number" min="0" step="0.01" value={rate[field] ?? 0} onChange={(event) => setRateValue(field, event.target.value)} readOnly={!canEdit} className={`${fieldClass} read-only:bg-slate-50`} />
          </label>
        ))}
        <label className="block text-xs font-semibold text-slate-600">Commission basis
          <select
            value={rate.commissionBasis || "NET_SALES"}
            onChange={(event) => setRate((current) => ({ ...current, commissionBasis: event.target.value }))}
            disabled={!canEdit}
            className={`${fieldClass} bg-white disabled:bg-slate-50`}
          >
            <option value="NET_SALES">Net sales</option>
            <option value="GROSS_PROFIT">Gross profit (net sales less product COGS)</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-xs font-semibold text-slate-600"><input type="checkbox" checked={Boolean(rate.vatInclusive)} onChange={(event) => setRate((current) => ({ ...current, vatInclusive: event.target.checked }))} disabled={!canEdit} /> VAT inclusive</label>
        <p className="text-[11px] leading-5 text-amber-800">Use the rate supported by the distributor&apos;s service invoice or agreement. This rate-card screen does not verify invoice evidence or approve input VAT.</p>
        <p className="rounded-lg bg-blue-50 p-3 text-xs leading-5 text-blue-800">All components are additive: delivery, store dispatch, counter-sale, NCM, return, commission, and monthly bonus pay separately. Net-sales commission excludes delivery charges and tax. Gross-profit commission is net product sales less delivered-unit COGS, excludes operating overhead, and never becomes negative.</p>
        {canEdit && <button type="submit" disabled={savingRate} className="w-full rounded-lg bg-indigo-700 px-4 py-2.5 text-xs font-bold text-white disabled:opacity-50">{savingRate ? "Saving…" : "Save approved rates"}</button>}
      </form>
      </div>
      <form onSubmit={saveBonusPlan} className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div>
          <h2 className="font-bold text-slate-900">Monthly completed-delivery bonus</h2>
          <p className="mt-1 text-xs leading-5 text-slate-500">Each tier adds its bonus once the distributor reaches that many completed self-deliveries in a Kathmandu-time calendar month. Terms take effect now, apply only to full future months, and are locked into the eventual settlement record.</p>
        </div>
        <div className="space-y-2">
          {bonusTiers.map((tier, index) => (
            <div key={index} className="grid grid-cols-[1fr_1fr_auto] items-end gap-2">
              <label className="text-xs font-semibold text-slate-600">Monthly delivery target
                <input type="number" min="1" step="1" value={tier.targetCount} onChange={(event) => setBonusTiers((current) => current.map((item, row) => row === index ? { ...item, targetCount: event.target.value } : item))} readOnly={!canEdit} className={`${fieldClass} read-only:bg-slate-50`} />
              </label>
              <label className="text-xs font-semibold text-slate-600">Additional bonus ({currency})
                <input type="number" min="0.01" step="0.01" value={tier.bonusAmount} onChange={(event) => setBonusTiers((current) => current.map((item, row) => row === index ? { ...item, bonusAmount: event.target.value } : item))} readOnly={!canEdit} className={`${fieldClass} read-only:bg-slate-50`} />
              </label>
              {canEdit && <button type="button" onClick={() => setBonusTiers((current) => current.filter((_, row) => row !== index))} disabled={bonusTiers.length === 1} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-600 disabled:opacity-40">Remove</button>}
            </div>
          ))}
        </div>
        {canEdit && <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => setBonusTiers((current) => [...current, { targetCount: "", bonusAmount: "" }])} disabled={bonusTiers.length >= 10} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 disabled:opacity-40">Add tier</button>
          <button type="submit" disabled={savingBonusPlan || !bonusTiers.length} className="rounded-lg bg-emerald-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">{savingBonusPlan ? "Saving…" : "Save future bonus plan"}</button>
        </div>}
        <div className="space-y-1 border-t border-slate-100 pt-3">
          <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Plan history</p>
          {bonusPlans.length ? bonusPlans.map((plan) => (
            <p key={plan.id} className="text-xs text-slate-600">{new Date(plan.effectiveFrom).toLocaleDateString()} · {plan.status} · {(plan.tiers || []).map((item) => `${item.targetCount} deliveries = ${currency}${Number(item.bonusAmount).toFixed(2)}`).join(" + ")}</p>
          )) : <p className="text-xs text-slate-500">No target bonus plan configured.</p>}
        </div>
      </form>
    </div>
  );
};

export default DistributorProfileSection;
