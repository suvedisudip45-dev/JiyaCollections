import React, { useState, useEffect, useCallback } from "react";
import {
  BarChart3, Gift, Users, CreditCard, MapPin, Calendar, RefreshCcw, AlertCircle,
} from "lucide-react";
import { analyticsApi, campaignsApi, metricsApi } from "../../api";
import { getErrorMessage } from "../../api/client";
import Skeleton from "../../components/common/Skeleton";

const dateInputValue = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const getDateRange = (period) => {
  const today = new Date();
  const to = dateInputValue(today);
  if (period === "all") return { from: "", to: "" };
  if (period === "custom") return null;

  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (period === "week") {
    const daysSinceMonday = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - daysSinceMonday);
  } else if (period === "month") {
    start.setDate(1);
  } else if (period === "year") {
    start.setMonth(0, 1);
  }
  return { from: dateInputValue(start), to };
};

const Stat = ({ label, value, note, icon: Icon, tone }) => (
  <div className="rounded-2xl border border-[var(--mp-line)] bg-white p-5 shadow-sm">
    <div className="flex items-center justify-between">
      <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--mp-muted)]">{label}</span>
      <span className={`flex h-9 w-9 items-center justify-center rounded-xl ${tone}`}>
        <Icon size={17} />
      </span>
    </div>
    <p className="mt-3 text-2xl font-extrabold text-[var(--mp-ink)]">{Number(value || 0).toLocaleString()}</p>
    {note && <p className="mt-1 text-[11px] text-[var(--mp-muted)]">{note}</p>}
  </div>
);

const EmptyRows = ({ columns, message }) => (
  <tr><td colSpan={columns} className="px-4 py-8 text-center text-xs text-[var(--mp-muted)]">{message}</td></tr>
);

const ReportsPage = () => {
  const [metrics, setMetrics] = useState(null);
  const [lifecycle, setLifecycle] = useState(null);
  const [campaigns, setCampaigns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [period, setPeriod] = useState("all");
  const [filters, setFilters] = useState({ from: "", to: "", campaignId: "", province: "", district: "" });

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = Object.fromEntries(
        Object.entries(filters).filter(([, value]) => value !== ""),
      );
      const [analyticsRes, campaignsRes, lifecycleRes] = await Promise.all([
        analyticsApi.get(params),
        campaignsApi.list(),
        metricsApi.get(),
      ]);
      if (!analyticsRes.data?.success) throw new Error(analyticsRes.data?.message || "Analytics response was unsuccessful.");
      if (!campaignsRes.data?.success) throw new Error(campaignsRes.data?.message || "Campaign response was unsuccessful.");
      if (!lifecycleRes.data?.success) throw new Error(lifecycleRes.data?.message || "Card metrics response was unsuccessful.");
      setMetrics(analyticsRes.data.metrics);
      setCampaigns(campaignsRes.data.campaigns || []);
      setLifecycle(lifecycleRes.data.metrics);
    } catch (err) {
      setError(getErrorMessage(err, "Failed to load report analytics."));
    } finally {
      setLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const updatePeriod = (value) => {
    setPeriod(value);
    const range = getDateRange(value);
    if (range) setFilters((current) => ({ ...current, ...range }));
  };
  const updateFilter = (key, value) => {
    setFilters((current) => ({ ...current, [key]: value }));
  };

  if (loading && !metrics) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-10 w-48" />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[...Array(4)].map((_, index) => <Skeleton key={index} className="h-32 rounded-2xl" />)}
        </div>
        <Skeleton className="h-80 w-full rounded-3xl" />
      </div>
    );
  }

  if (error && !metrics) {
    return (
      <div className="mx-auto max-w-lg rounded-3xl border border-red-200 bg-red-50 p-8 text-center text-red-700">
        <AlertCircle size={36} className="mx-auto mb-2 text-red-500" />
        <h3 className="text-base font-bold">Failed to load reports</h3>
        <p className="mt-1 text-xs">{error}</p>
        <button onClick={fetchData} className="mt-3 rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white hover:bg-red-700">
          Try Again
        </button>
      </div>
    );
  }

  const campaignsById = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  const rows = metrics?.campaigns || [];
  const physical = lifecycle?.physical || {};
  const totalCards = lifecycle?.totalCards || 0;
  const activated = lifecycle?.activated || 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h2 className="text-xl font-extrabold text-[var(--mp-ink)]">Marketing Analytics & Reports</h2>
          <p className="mt-0.5 text-xs text-[var(--mp-muted)]">
            Scan activity, unique customers, redemptions, offers, and scan locations
          </p>
        </div>
        <button
          onClick={fetchData}
          disabled={loading}
          className="flex items-center gap-2 rounded-xl border border-[var(--mp-line)] px-3 py-2 text-xs font-semibold text-[var(--mp-ink-2)] hover:bg-white disabled:opacity-60"
        >
          <RefreshCcw size={14} className={loading ? "animate-spin" : ""} />
          Refresh
        </button>
      </div>

      <section className="grid grid-cols-1 gap-4 rounded-2xl border border-[var(--mp-line)] bg-white p-4 sm:grid-cols-2 lg:grid-cols-5">
        <label className="text-[10px] font-bold uppercase tracking-wider text-[var(--mp-muted)]">
          Period
          <select
            value={period}
            onChange={(event) => updatePeriod(event.target.value)}
            className="mt-1 block w-full rounded-xl border border-[var(--mp-line)] bg-white px-3 py-2 text-xs font-semibold normal-case text-[var(--mp-ink)]"
          >
            <option value="all">All time</option>
            <option value="today">Today</option>
            <option value="week">This week</option>
            <option value="month">This month</option>
            <option value="year">This year</option>
            <option value="custom">Custom dates</option>
          </select>
        </label>
        <label className="text-[10px] font-bold uppercase tracking-wider text-[var(--mp-muted)]">
          Campaign
          <select
            value={filters.campaignId}
            onChange={(event) => updateFilter("campaignId", event.target.value)}
            className="mt-1 block w-full rounded-xl border border-[var(--mp-line)] bg-white px-3 py-2 text-xs font-semibold normal-case text-[var(--mp-ink)]"
          >
            <option value="">All campaigns</option>
            {campaigns.map((campaign) => <option key={campaign.id} value={campaign.id}>{campaign.name}</option>)}
          </select>
        </label>
        <label className="text-[10px] font-bold uppercase tracking-wider text-[var(--mp-muted)]">
          From
          <input
            type="date"
            value={filters.from}
            onChange={(event) => { setPeriod("custom"); updateFilter("from", event.target.value); }}
            className="mt-1 block w-full rounded-xl border border-[var(--mp-line)] bg-white px-3 py-2 text-xs font-semibold normal-case text-[var(--mp-ink)]"
          />
        </label>
        <label className="text-[10px] font-bold uppercase tracking-wider text-[var(--mp-muted)]">
          To
          <input
            type="date"
            value={filters.to}
            onChange={(event) => { setPeriod("custom"); updateFilter("to", event.target.value); }}
            className="mt-1 block w-full rounded-xl border border-[var(--mp-line)] bg-white px-3 py-2 text-xs font-semibold normal-case text-[var(--mp-ink)]"
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-[10px] font-bold uppercase tracking-wider text-[var(--mp-muted)]">
            Province
            <input
              value={filters.province}
              onChange={(event) => updateFilter("province", event.target.value)}
              placeholder="Any"
              className="mt-1 block w-full rounded-xl border border-[var(--mp-line)] bg-white px-3 py-2 text-xs font-semibold normal-case text-[var(--mp-ink)] placeholder:font-normal"
            />
          </label>
          <label className="text-[10px] font-bold uppercase tracking-wider text-[var(--mp-muted)]">
            District
            <input
              value={filters.district}
              onChange={(event) => updateFilter("district", event.target.value)}
              placeholder="Any"
              className="mt-1 block w-full rounded-xl border border-[var(--mp-line)] bg-white px-3 py-2 text-xs font-semibold normal-case text-[var(--mp-ink)] placeholder:font-normal"
            />
          </label>
        </div>
      </section>

      {error && (
        <div role="alert" className="flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-semibold text-red-700">
          <AlertCircle size={15} />{error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Cards scanned" value={metrics?.scannedCards} note="Unique cards linked after scan" icon={CreditCard} tone="bg-blue-50 text-blue-600" />
        <Stat label="Unique customers" value={metrics?.uniqueScanners} note="Distinct customers who scanned" icon={Users} tone="bg-teal-50 text-teal-600" />
        <Stat label="Rewards redeemed" value={metrics?.rewardsRedeemed} note={`${metrics?.discountRewardsRedeemed || 0} discounts · ${metrics?.giftsRedeemed || 0} gifts`} icon={Gift} tone="bg-emerald-50 text-emerald-600" />
        <Stat label="Card inventory" value={totalCards} note={`${activated.toLocaleString()} customer activations · ${totalCards ? ((activated / totalCards) * 100).toFixed(1) : "0.0"}%`} icon={BarChart3} tone="bg-violet-50 text-violet-600" />
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <section className="rounded-3xl border border-[var(--mp-line)] bg-white p-5 shadow-sm">
          <h3 className="mb-4 text-sm font-bold text-[var(--mp-ink)]">Physical card status · all time</h3>
          <div className="space-y-3">
            {[
              ["Generated / In Stock", "GENERATED"],
              ["Assigned", "ASSIGNED"],
              ["Received", "RECEIVED"],
              ["Attached to Garment", "ATTACHED"],
              ["Available", "AVAILABLE"],
              ["Cancelled", "CANCELLED"],
            ].map(([label, key]) => {
              const count = physical[key] || 0;
              const percent = totalCards ? Math.round((count / totalCards) * 100) : 0;
              return (
                <div key={key}>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="text-[var(--mp-ink-2)]">{label}</span>
                    <span className="font-bold">{count.toLocaleString()} ({percent}%)</span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-[var(--mp-bg)]">
                    <div className="h-full rounded-full bg-brand-500" style={{ width: `${percent}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="overflow-hidden rounded-3xl border border-[var(--mp-line)] bg-white shadow-sm">
          <div className="border-b border-[var(--mp-line)] p-5">
            <h3 className="flex items-center gap-2 text-sm font-bold text-[var(--mp-ink)]"><BarChart3 size={16} className="text-brand-600" />Campaign performance</h3>
            <p className="mt-1 text-[11px] text-[var(--mp-muted)]">Scans and redemptions for the selected date and location.</p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[var(--mp-bg)] text-[10px] uppercase text-[var(--mp-muted)]">
                <tr>
                  <th className="px-4 py-3">Campaign</th><th className="px-4 py-3 text-right">Scanned</th>
                  <th className="px-4 py-3 text-right">Users</th><th className="px-4 py-3 text-right">Redeemed</th>
                  <th className="px-4 py-3 text-right">Discount / Gift</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--mp-line)]">
                {rows.length ? rows.map((row) => (
                  <tr key={row.campaignId}>
                    <td className="px-4 py-3 font-semibold text-[var(--mp-ink)]">{campaignsById.get(row.campaignId)?.name || row.campaignName}</td>
                    <td className="px-4 py-3 text-right font-bold">{(row.scannedCards || 0).toLocaleString()}</td>
                    <td className="px-4 py-3 text-right">{(row.uniqueScanners || 0).toLocaleString()}</td>
                    <td className="px-4 py-3 text-right">{(row.redeemedRewards || 0).toLocaleString()}</td>
                    <td className="px-4 py-3 text-right">{row.discounts || 0} / {row.gifts || 0}</td>
                  </tr>
                )) : <EmptyRows columns={5} message="No campaign scans or redemptions for these filters." />}
              </tbody>
            </table>
          </div>
        </section>

        <section className="overflow-hidden rounded-3xl border border-[var(--mp-line)] bg-white shadow-sm">
          <div className="border-b border-[var(--mp-line)] p-5">
            <h3 className="flex items-center gap-2 text-sm font-bold text-[var(--mp-ink)]"><Gift size={16} className="text-emerald-600" />Redeemed offers</h3>
            <p className="mt-1 text-[11px] text-[var(--mp-muted)]">Offer names and types are data-driven, including future offer types.</p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[var(--mp-bg)] text-[10px] uppercase text-[var(--mp-muted)]">
                <tr><th className="px-4 py-3">Offer</th><th className="px-4 py-3">Campaign</th><th className="px-4 py-3">Type</th><th className="px-4 py-3 text-right">Redeemed</th></tr>
              </thead>
              <tbody className="divide-y divide-[var(--mp-line)]">
                {metrics?.benefits?.length ? metrics.benefits.map((benefit) => (
                  <tr key={benefit.benefitId || `${benefit.campaignName}-${benefit.benefitName}`}>
                    <td className="px-4 py-3 font-semibold">{benefit.benefitName}</td>
                    <td className="px-4 py-3">{benefit.campaignName}</td>
                    <td className="px-4 py-3">{benefit.benefitType}</td>
                    <td className="px-4 py-3 text-right font-bold">{benefit.redeemed.toLocaleString()}</td>
                  </tr>
                )) : <EmptyRows columns={4} message="No redeemed offers for these filters." />}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <section className="overflow-hidden rounded-3xl border border-[var(--mp-line)] bg-white shadow-sm">
        <div className="border-b border-[var(--mp-line)] p-5">
          <h3 className="flex items-center gap-2 text-sm font-bold text-[var(--mp-ink)]"><MapPin size={16} className="text-brand-600" />Scan locations</h3>
          <p className="mt-1 text-[11px] text-[var(--mp-muted)]">Location is based on the customer province/district snapshot captured when the card was scanned.</p>
        </div>
        <div className="grid grid-cols-1 gap-0 divide-y divide-[var(--mp-line)] md:grid-cols-2 md:divide-x md:divide-y-0">
          {[
            { title: "By province", rows: metrics?.geography?.provinces || [], label: (row) => row.province },
            { title: "By district", rows: metrics?.geography?.districts || [], label: (row) => `${row.district}, ${row.province}` },
          ].map((group) => (
            <div key={group.title} className="p-5">
              <h4 className="mb-3 text-xs font-bold text-[var(--mp-ink-2)]">{group.title}</h4>
              {group.rows.length ? (
                <div className="max-h-72 space-y-2 overflow-y-auto">
                  {group.rows.map((row) => (
                    <div key={group.label(row)} className="flex items-center justify-between rounded-xl bg-[var(--mp-bg)] px-3 py-2.5 text-xs">
                      <span className="font-medium text-[var(--mp-ink)]">{group.label(row)}</span>
                      <span className="text-right font-bold text-brand-700">{row.scannedCards.toLocaleString()} cards · {row.uniqueScanners.toLocaleString()} users</span>
                    </div>
                  ))}
                </div>
              ) : <p className="py-6 text-center text-xs text-[var(--mp-muted)]">No location data for this period.</p>}
            </div>
          ))}
        </div>
      </section>

      {metrics?.scansByDate?.length > 0 && (
        <section className="overflow-hidden rounded-3xl border border-[var(--mp-line)] bg-white shadow-sm">
          <div className="border-b border-[var(--mp-line)] p-5">
            <h3 className="flex items-center gap-2 text-sm font-bold text-[var(--mp-ink)]"><Calendar size={16} className="text-brand-600" />Daily scans</h3>
          </div>
          <div className="grid grid-cols-2 gap-2 p-4 sm:grid-cols-4 lg:grid-cols-7">
            {metrics.scansByDate.slice(-14).map((item) => (
              <div key={item.date} className="rounded-xl bg-[var(--mp-bg)] p-3 text-center">
                <p className="text-[10px] text-[var(--mp-muted)]">{new Date(`${item.date}T00:00:00`).toLocaleDateString()}</p>
                <p className="mt-1 text-sm font-extrabold text-[var(--mp-ink)]">{item.scannedCards.toLocaleString()}</p>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};

export default ReportsPage;
