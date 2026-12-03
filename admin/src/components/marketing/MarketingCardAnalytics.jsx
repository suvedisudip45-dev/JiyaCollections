/* eslint-disable react/prop-types */
import { useCallback, useEffect, useMemo, useState } from "react";
import axios from "axios";
import { AlertCircle, CalendarDays, Gift, MapPin, RefreshCcw } from "lucide-react";
import { backendUrl } from "../../App";

const localDate = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const money = (value) => `Rs ${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const Metric = ({ label, value, note }) => (
  <div className="rounded-xl border border-slate-200 bg-white p-4">
    <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{label}</p>
    <p className="mt-2 text-xl font-black text-slate-900">{value}</p>
    {note && <p className="mt-1 text-[11px] text-slate-500">{note}</p>}
  </div>
);

const MarketingCardAnalytics = ({ token, campaigns }) => {
  const ownStoreCampaigns = useMemo(() => campaigns.filter((campaign) => campaign.isOwnStore), [campaigns]);
  const [filters, setFilters] = useState({ from: "", to: "", campaignId: "", province: "", district: "" });
  const [appliedFilters, setAppliedFilters] = useState({});
  const [metrics, setMetrics] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const fetchAnalytics = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = Object.fromEntries(
        Object.entries(appliedFilters).filter(([, value]) => value !== ""),
      );
      const response = await axios.get(`${backendUrl}/api/marketing-cards/admin/analytics`, {
        headers: { token },
        params,
      });
      if (!response.data?.success) throw new Error(response.data?.message || "Analytics request failed.");
      setMetrics(response.data.metrics);
    } catch (requestError) {
      setError(requestError.response?.data?.message || requestError.message || "Unable to load Own Store analytics.");
    } finally {
      setLoading(false);
    }
  }, [appliedFilters, token]);

  useEffect(() => {
    fetchAnalytics();
  }, [fetchAnalytics]);

  const setPeriod = (period) => {
    const today = new Date();
    const to = period === "all" ? "" : localDate(today);
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    if (period === "week") start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    if (period === "month") start.setDate(1);
    if (period === "year") start.setMonth(0, 1);
    setFilters((current) => ({
      ...current,
      from: period === "all" ? "" : period === "custom" ? current.from : localDate(start),
      to: period === "all" ? "" : period === "custom" ? current.to : to,
    }));
  };

  const metricsList = [
    ["Cards scanned", Number(metrics?.scannedCards || 0).toLocaleString(), "Unique card scans"],
    ["Unique customers", Number(metrics?.uniqueScanners || 0).toLocaleString(), "Distinct customers"],
    ["Rewards redeemed", Number(metrics?.rewardsRedeemed || 0).toLocaleString(), `${metrics?.discountRewardsRedeemed || 0} discount rewards · ${metrics?.giftsRedeemed || 0} gifts redeemed · ${metrics?.giftsFulfilled || 0} fulfilled`],
    ["Actual discounts", money(metrics?.actualDiscountAmount), "Recorded Own Store checkout discount"],
  ];

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-base font-black text-slate-900">Own Store campaign analytics</h2>
        <p className="mt-1 text-xs text-slate-500">
          Own Store scan, reward, location, and actual checkout-discount totals. Partner analytics remain aggregate-only.
        </p>
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          setAppliedFilters(filters);
        }}
        className="grid gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-6"
      >
        <label className="text-[10px] font-bold uppercase text-slate-500">
          Period
          <select onChange={(event) => setPeriod(event.target.value)} defaultValue="all" className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium normal-case text-slate-800">
            <option value="all">All time</option><option value="week">This week</option><option value="month">This month</option><option value="year">This year</option><option value="custom">Custom dates</option>
          </select>
        </label>
        <label className="text-[10px] font-bold uppercase text-slate-500">
          Campaign
          <select value={filters.campaignId} onChange={(event) => setFilters({ ...filters, campaignId: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium normal-case text-slate-800">
            <option value="">All Own Store campaigns</option>
            {ownStoreCampaigns.map((campaign) => <option key={campaign.id} value={campaign.id}>{campaign.name}</option>)}
          </select>
        </label>
        <label className="text-[10px] font-bold uppercase text-slate-500">
          From
          <input type="date" value={filters.from} onChange={(event) => setFilters({ ...filters, from: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium normal-case text-slate-800" />
        </label>
        <label className="text-[10px] font-bold uppercase text-slate-500">
          To
          <input type="date" value={filters.to} onChange={(event) => setFilters({ ...filters, to: event.target.value })} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium normal-case text-slate-800" />
        </label>
        <label className="text-[10px] font-bold uppercase text-slate-500">
          Province
          <input value={filters.province} onChange={(event) => setFilters({ ...filters, province: event.target.value })} placeholder="Any province" className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium normal-case text-slate-800 placeholder:font-normal" />
        </label>
        <div className="flex items-end">
          <label className="min-w-0 flex-1 text-[10px] font-bold uppercase text-slate-500">
            District
            <input value={filters.district} onChange={(event) => setFilters({ ...filters, district: event.target.value })} placeholder="Any district" className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium normal-case text-slate-800 placeholder:font-normal" />
          </label>
          <button type="submit" className="ml-2 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700">Apply</button>
        </div>
      </form>

      {error && <div role="alert" className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-semibold text-red-700"><AlertCircle size={15} />{error}</div>}

      <div className="flex items-center justify-between">
        <p className="text-xs text-slate-500">{loading ? "Updating analytics…" : "Analytics reflect the selected filters."}</p>
        <button onClick={fetchAnalytics} disabled={loading} className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 disabled:opacity-50">
          <RefreshCcw size={13} className={loading ? "animate-spin" : ""} /> Refresh
        </button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {metricsList.map(([label, value, note]) => <Metric key={label} label={label} value={value} note={note} />)}
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
          <header className="flex items-center gap-2 border-b border-slate-200 p-4 text-sm font-bold text-slate-900"><CalendarDays size={16} className="text-indigo-600" />Campaign performance</header>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-[10px] uppercase text-slate-500"><tr><th className="p-3">Campaign</th><th className="p-3 text-right">Scans</th><th className="p-3 text-right">Users</th><th className="p-3 text-right">Redeemed</th><th className="p-3 text-right">Gifts fulfilled</th><th className="p-3 text-right">Actual discount</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {(metrics?.campaigns || []).length ? metrics.campaigns.map((row) => (
                  <tr key={row.campaignId}><td className="p-3 font-semibold text-slate-800">{row.campaignName}</td><td className="p-3 text-right">{(row.scannedCards || 0).toLocaleString()}</td><td className="p-3 text-right">{(row.uniqueScanners || 0).toLocaleString()}</td><td className="p-3 text-right">{(row.redeemedRewards || 0).toLocaleString()}</td><td className="p-3 text-right">{(row.giftsFulfilled || 0).toLocaleString()}</td><td className="p-3 text-right font-bold">{money(row.actualDiscountAmount)}</td></tr>
                )) : <tr><td colSpan="6" className="p-8 text-center text-slate-500">No campaign activity for these filters.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>

        <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
          <header className="flex items-center gap-2 border-b border-slate-200 p-4 text-sm font-bold text-slate-900"><Gift size={16} className="text-emerald-600" />Redeemed offers</header>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-[10px] uppercase text-slate-500"><tr><th className="p-3">Campaign</th><th className="p-3">Offer</th><th className="p-3">Type</th><th className="p-3 text-right">Redeemed</th><th className="p-3 text-right">Fulfilled</th></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {(metrics?.benefits || []).length ? metrics.benefits.map((row) => (
                  <tr key={row.benefitId || `${row.campaignName}-${row.benefitName}`}><td className="p-3">{row.campaignName}</td><td className="p-3 font-semibold">{row.benefitName}</td><td className="p-3">{row.benefitType}</td><td className="p-3 text-right font-bold">{(row.redeemed || 0).toLocaleString()}</td><td className="p-3 text-right">{(row.giftsFulfilled || 0).toLocaleString()}</td></tr>
                )) : <tr><td colSpan="5" className="p-8 text-center text-slate-500">No redeemed offers for these filters.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        <header className="flex items-center gap-2 border-b border-slate-200 p-4 text-sm font-bold text-slate-900"><MapPin size={16} className="text-indigo-600" />Scans by location</header>
        <div className="grid gap-5 p-4 md:grid-cols-2">
          {[
            ["Province", metrics?.geography?.provinces || [], (row) => row.province],
            ["District", metrics?.geography?.districts || [], (row) => `${row.district}, ${row.province}`],
          ].map(([label, rows, getName]) => (
            <div key={label}>
              <h3 className="mb-2 text-xs font-bold text-slate-700">{label}</h3>
              {rows.length ? <div className="max-h-64 space-y-2 overflow-y-auto">
                {rows.map((row) => <div key={getName(row)} className="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2 text-xs"><span>{getName(row)}</span><span className="font-bold">{row.scannedCards.toLocaleString()} cards · {row.uniqueScanners.toLocaleString()} users</span></div>)}
              </div> : <p className="py-5 text-center text-xs text-slate-500">No scan locations recorded.</p>}
            </div>
          ))}
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 p-4">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-900"><CalendarDays size={16} className="text-indigo-600" />Own Store scan records</div>
          <span className="text-[11px] text-slate-500">
            Showing {Math.min(metrics?.scanRecords?.length || 0, 100)} of {(metrics?.scanRecordTotal || 0).toLocaleString()} matching scans · customer identities are hidden
          </span>
        </header>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-[10px] uppercase text-slate-500">
              <tr><th className="p-3">Scanned</th><th className="p-3">Card code</th><th className="p-3">Campaign / offer</th><th className="p-3">Scan location</th><th className="p-3">Redeemed in period</th><th className="p-3 text-right">Actual discount</th></tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(metrics?.scanRecords || []).length ? metrics.scanRecords.map((record) => (
                <tr key={`${record.cardCode}-${record.scannedAt}`}>
                  <td className="whitespace-nowrap p-3">{new Date(record.scannedAt).toLocaleString()}</td>
                  <td className="p-3 font-mono font-bold text-indigo-700">{record.cardCode || "—"}</td>
                  <td className="p-3"><span className="font-semibold">{record.campaignName}</span><span className="block text-[10px] text-slate-500">{record.benefitName ? `${record.benefitName} (${record.benefitType})` : "No assigned offer"}</span></td>
                  <td className="p-3">{record.district}, {record.province}</td>
                  <td className="p-3">{record.redeemedInPeriod ? "Yes" : "No"}</td>
                  <td className="p-3 text-right font-bold">{money(record.actualDiscountAmount)}</td>
                </tr>
              )) : <tr><td colSpan="6" className="p-8 text-center text-slate-500">No scan records for these filters.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};

export default MarketingCardAnalytics;
