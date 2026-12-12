/* eslint-disable no-unused-vars, react/prop-types */
import React, { useCallback, useState, useEffect, useRef } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { backendUrl, currency } from "../App";
import { Link } from "react-router-dom";
import AccountingPostingStatusBanner from "../components/AccountingPostingStatusBanner";
import NepaliDateRangePicker from "../components/NepaliDateRangePicker";
import { getCurrentNepaliDateRange, getNepaliDateRangeForDate } from "../utils/nepaliDate";

const FinanceDashboard = ({ token }) => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [calendarReady, setCalendarReady] = useState(false);
  const [calendarError, setCalendarError] = useState("");
  const [calendarRetry, setCalendarRetry] = useState(0);
  const [calendars, setCalendars] = useState([]);
  const [costDetailsView, setCostDetailsView] = useState(null);
  const [dateRange, setDateRange] = useState(() => getCurrentNepaliDateRange());
  const [reportError, setReportError] = useState("");
  const dashboardRequestId = useRef(0);

  useEffect(() => {
    let active = true;
    setCalendarReady(false);
    setCalendarError("");
    setLoading(true);
    if (!token) return () => { active = false; };
    axios.get(`${backendUrl}/api/finance/nepali-calendar/years`, { headers: { token } })
      .then((response) => {
        if (!response.data?.success || !Array.isArray(response.data.years) || !response.data.currentDate) {
          throw new Error(response.data?.message || "Could not load the configured Nepali calendar.");
        }
        if (active) {
          setCalendars(response.data.years);
        }
        if (active) {
          setDateRange(getNepaliDateRangeForDate(response.data.currentDate));
        }
        if (active) setCalendarReady(true);
      })
      .catch((error) => {
        console.error("Load configured Nepali date error:", error);
        if (active) {
          const message = error.response?.data?.message || error.message || "Could not load the configured Nepali calendar.";
          setCalendarError(message);
          setLoading(false);
          toast.error(message);
        }
      });
    return () => { active = false; };
  }, [calendarRetry, token]);

  const fetchDashboardData = useCallback(async ({ startDate, endDate }) => {
    const requestId = ++dashboardRequestId.current;
    try {
      setLoading(true);
      setData(null);
      setReportError("");
      const res = await axios.get(`${backendUrl}/api/finance/dashboard`, {
        headers: { token },
        params: { startDate, endDate, calendar: "BS" },
      });
      if (res.data.success) {
        if (requestId === dashboardRequestId.current) setData(res.data.data);
      } else {
        throw new Error(res.data.message || "Failed to load financial data");
      }
    } catch (err) {
      console.error(err);
      if (requestId === dashboardRequestId.current) {
        const message = err.response?.data?.message || err.message || "Failed to load financial data";
        setReportError(message);
        toast.error(message);
      }
    } finally {
      if (requestId === dashboardRequestId.current) setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (token && calendarReady) fetchDashboardData(dateRange);
  }, [token, dateRange, calendarReady, fetchDashboardData]);

  if (calendarError) {
    return (
      <div className="mx-auto mt-10 max-w-2xl rounded-2xl border border-rose-200 bg-white p-6 text-center shadow-xs">
        <p role="alert" className="text-sm font-semibold text-rose-800">{calendarError}</p>
        <button
          type="button"
          onClick={() => setCalendarRetry((attempt) => attempt + 1)}
          className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
        >
          Retry calendar
        </button>
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="flex flex-col items-center gap-3">
          <div className="w-10 h-10 border-4 border-slate-200 border-t-emerald-600 rounded-full animate-spin"></div>
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider">
            Loading Financial Analytics Engine...
          </p>
        </div>
      </div>
    );
  }

  if (reportError && !data) {
    return (
      <div className="mx-auto mt-10 max-w-2xl rounded-2xl border border-rose-200 bg-white p-6 text-center shadow-xs">
        <p role="alert" className="text-sm font-semibold text-rose-800">{reportError}</p>
        <button
          type="button"
          onClick={() => fetchDashboardData(dateRange)}
          className="mt-4 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
        >
          Retry
        </button>
      </div>
    );
  }

  const revenue = data?.revenue || {};
  const costs = data?.costsAndExpenses || {};
  const profit = data?.profitability || {};
  const breakEven = data?.breakEven || {};
  const bs = data?.balanceSheetSnapshot || {};
  const analytics = data?.analytics || {};
  const postedAccounting = data?.postedAccounting || null;
  const postedIncome = postedAccounting?.incomeStatement || {};
  const postedVat = postedAccounting?.vat || {};
  const postedBalanceSheet = postedAccounting?.balanceSheet || {};
  const costDetails = costs.details || {};
  const openCostDetails = (title, groups) => {
    const rows = groups.flatMap(({ category, entries }) =>
      (Array.isArray(entries) ? entries : []).map((entry) => ({ ...entry, detailCategory: category }))
    );
    setCostDetailsView({ title, rows });
  };
  const getDetailAmount = (entry) => Number(entry.totalAmount ?? entry.amount ?? 0);
  const formatDetailAmount = (value) => Number(value || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const formatDetailDate = (value) => {
    if (!value) return "—";
    const date = new Date(typeof value === "number" || /^\d+$/.test(String(value)) ? Number(value) : value);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleDateString();
  };

  return (
    <div className="space-y-8 pb-12">
      {/* Header & Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 bg-white p-6 rounded-2xl border border-slate-200/80 shadow-xs">
        <div>
          <div className="flex items-center gap-2">
            <span className="px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider bg-amber-50 text-amber-800 rounded-lg border border-amber-200/60">
              Operational analytics
            </span>
            <span className="text-xs font-medium text-slate-500">
              Estimates are not posted GL
            </span>
          </div>
          <h1 className="text-2xl font-black text-slate-900 mt-1">
            Financial &amp; Executive Analytics
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Operational analytics and estimates; posted journal totals are shown separately.
          </p>
        </div>

        <div className="flex items-end gap-3">
          <NepaliDateRangePicker
            startDate={dateRange.startDate}
            endDate={dateRange.endDate}
            onApply={setDateRange}
            calendars={calendars}
          />
          <button
            onClick={() => fetchDashboardData(dateRange)}
            className="mb-1 rounded-xl bg-slate-900 p-2 text-white shadow-xs transition-colors hover:bg-slate-800"
            title="Refresh Analytics"
            aria-label="Refresh Analytics"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
          </button>
        </div>
      </div>

      <AccountingPostingStatusBanner status={data?.accountingPostingStatus} />

      {postedAccounting && (
        <section className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-6 shadow-xs">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-slate-900">Posted Ledger Summary</h2>
              <p className="mt-1 text-xs text-slate-600">
                Authoritative financial totals from posted journal entries for BS {dateRange.startDate} to {dateRange.endDate}. Operational estimates and pending settlements are shown separately below.
              </p>
            </div>
            <span className="rounded-lg border border-emerald-200 bg-white px-2.5 py-1 text-[11px] font-bold uppercase tracking-wide text-emerald-800">
              Posted journals only
            </span>
          </div>
          <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              ["Net revenue", postedIncome.netRevenue],
              ["COGS", postedIncome.totalCogs],
              ["Operating expenses", postedIncome.totalOperatingExpenses],
              ["Net profit before tax", postedIncome.netProfitBeforeTax],
              ["Output VAT payable", postedVat.outputVat],
              ["Input VAT receivable", postedVat.inputVat],
              ["Inventory (GL)", postedBalanceSheet.inventory],
              ["Accounts payable (GL)", postedBalanceSheet.accountsPayable],
              ["COD receivable (GL)", postedBalanceSheet.codReceivable],
              ["Manufacturer payable (GL)", postedBalanceSheet.manufacturerPayable],
              ["Carrier payable (GL)", postedBalanceSheet.carrierPayable],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl border border-emerald-100 bg-white p-4">
                <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">{label}</p>
                <p className="mt-2 text-lg font-black text-slate-900">{currency}{Number(value || 0).toLocaleString()}</p>
              </div>
            ))}
          </div>
        </section>
      )}

      <section
        role="note"
        aria-label="Operational estimate notice"
        className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-amber-200 bg-amber-50 p-4"
      >
        <div>
          <h2 className="text-sm font-bold text-amber-950">Operational planning metrics below are estimates</h2>
          <p className="mt-1 max-w-4xl text-xs text-amber-900">
            Profitability and financial statements above use posted journals. ROI, break-even, and net-worth figures below use operational records and may differ from the ledger.
            Activity metrics use the selected BS period; the asset and liability snapshot reflects current operational balances.
          </p>
        </div>
        <Link to="/statements" className="text-xs font-bold text-amber-950 underline underline-offset-2">
          View posted financial statements
        </Link>
      </section>

      {/* TOP ROW: EXECUTIVE METRICS CARDS */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* ROI CARD */}
        <div className="bg-gradient-to-br from-slate-900 to-slate-800 text-white p-5 rounded-2xl shadow-sm relative overflow-hidden">
          <div className="absolute top-0 right-0 p-4 opacity-10">
            <svg className="w-24 h-24" fill="currentColor" viewBox="0 0 24 24">
              <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 14h-2v-2h2v2zm0-4h-2V7h2v5z" />
            </svg>
          </div>
          <div className="flex items-center justify-between text-slate-400 text-xs font-semibold uppercase tracking-wider">
            <span>Annualized ROI</span>
            <span className="px-2 py-0.5 rounded-full text-[10px] bg-emerald-500/20 text-emerald-300 font-bold">
              Return on Capital
            </span>
          </div>
          <div className="mt-3 flex items-baseline gap-2">
            <span className="text-3xl font-black text-white">
              {analytics.roiPercentage || 0}%
            </span>
            <span className="text-xs text-emerald-400 font-medium">annualized</span>
          </div>
          <p className="text-[11px] text-slate-400 mt-2">
            Invested Base: {currency}{(analytics.totalInvestedCapital || 0).toLocaleString()}
          </p>
        </div>

        {/* GROSS PROFIT MARGIN */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-xs">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold uppercase tracking-wider">
            <span>Gross Profit Margin</span>
            <span className="p-1.5 rounded-lg bg-emerald-50 text-emerald-600">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6" />
              </svg>
            </span>
          </div>
          <div className="mt-3 flex items-baseline gap-2">
            <span className="text-3xl font-black text-slate-900">
              {profit.grossProfitMargin || 0}%
            </span>
            <span className="text-xs text-slate-500">
              ({currency}{(profit.grossProfit || 0).toLocaleString()})
            </span>
          </div>
          <p className="text-[11px] text-slate-400 mt-2">
            Taxable Sales: {currency}{(revenue.taxableRevenue || 0).toLocaleString()}
          </p>
        </div>

        {/* NET PROFIT MARGIN */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-xs">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold uppercase tracking-wider">
            <span>Net Profit Margin</span>
            <span className="p-1.5 rounded-lg bg-indigo-50 text-indigo-600">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" />
              </svg>
            </span>
          </div>
          <div className="mt-3 flex items-baseline gap-2">
            <span className={`text-3xl font-black ${profit.netProfitBeforeTax >= 0 ? "text-emerald-600" : "text-rose-600"}`}>
              {profit.netProfitMargin || 0}%
            </span>
            <span className="text-xs text-slate-500">
              ({currency}{(profit.netProfitBeforeTax || 0).toLocaleString()})
            </span>
          </div>
          <p className="text-[11px] text-slate-400 mt-2">
            Posted ledger, before income tax
          </p>
        </div>

        {/* FINANCIAL HEALTH SCORE */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-xs">
          <div className="flex items-center justify-between text-slate-500 text-xs font-semibold uppercase tracking-wider">
            <span>Solvency Health Score</span>
            <span className="text-xs font-bold text-slate-700">{analytics.healthScore || 0}/100</span>
          </div>
          <div className="mt-3">
            <div className="w-full bg-slate-100 rounded-full h-3 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-500 ${
                  analytics.healthScore >= 75 ? "bg-emerald-500" : analytics.healthScore >= 50 ? "bg-amber-500" : "bg-rose-500"
                }`}
                style={{ width: `${analytics.healthScore || 0}%` }}
              ></div>
            </div>
          </div>
          <p className="text-[11px] text-slate-400 mt-3 flex items-center justify-between">
            <span>Status:</span>
            <span className="font-bold text-slate-800">
              {analytics.healthScore >= 75 ? "Excellent Solvency" : analytics.healthScore >= 50 ? "Moderate Liquidity" : "Tight Cashflow"}
            </span>
          </p>
        </div>
      </div>

      {/* ROW 2: BREAK-EVEN SIMULATOR & REVENUE/COST ANALYSIS */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* BREAK-EVEN ANALYSIS WIDGET */}
        <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-xs lg:col-span-2">
          <div className="flex items-center justify-between pb-4 border-b border-slate-100">
            <div>
              <h2 className="text-base font-bold text-slate-900">Break-Even Point (BEP) Analysis</h2>
              <p className="text-xs text-slate-400">Fixed costs coverage vs variable contribution margin</p>
            </div>
            <span className="px-3 py-1 bg-amber-50 text-amber-700 font-bold text-xs rounded-xl border border-amber-200/60">
              CMR: {breakEven.contributionMarginRatio || 0}%
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mt-6">
            <div className="p-4 bg-slate-50 rounded-xl border border-slate-100">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Monthly Fixed Costs</p>
              <p className="text-xl font-black text-slate-900 mt-1">
                {currency}{(breakEven.fixedCosts || 0).toLocaleString()}
              </p>
              <p className="text-[10px] text-slate-400 mt-1">Rent, salaries, software &amp; utilities</p>
            </div>

            <div className="p-4 bg-slate-50 rounded-xl border border-slate-100">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">BEP Target Revenue</p>
              <p className="text-xl font-black text-amber-600 mt-1">
                {currency}{(breakEven.breakEvenRevenue || 0).toLocaleString()}
              </p>
              <p className="text-[10px] text-slate-400 mt-1">Zero-profit revenue threshold</p>
            </div>

            <div className="p-4 bg-slate-50 rounded-xl border border-slate-100">
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">BEP Unit Volume</p>
              <p className="text-xl font-black text-indigo-600 mt-1">
                {breakEven.breakEvenUnits || 0} units
              </p>
              <p className="text-[10px] text-slate-400 mt-1">Minimum sales volume needed</p>
            </div>
          </div>

          {/* PACING GAUGE */}
          <div className="mt-6 pt-4 border-t border-slate-100">
            <div className="flex items-center justify-between text-xs font-semibold text-slate-700 mb-2">
              <span>Current Revenue vs BEP Threshold</span>
              <span>
                {currency}{(revenue.taxableRevenue || 0).toLocaleString()} / {currency}{(breakEven.breakEvenRevenue || 0).toLocaleString()}
              </span>
            </div>
            <div className="w-full bg-slate-100 h-3 rounded-full overflow-hidden">
              <div
                className="bg-emerald-500 h-full rounded-full transition-all duration-500"
                style={{ width: `${Math.min(100, breakEven.currentRevenuePacingPercent || 0)}%` }}
              ></div>
            </div>
            <p className="text-[11px] text-slate-400 mt-2">
              {breakEven.currentRevenuePacingPercent >= 100
                ? "🎉 Break-even achieved for this period! All additional sales generate pure profit."
                : `Paced at ${breakEven.currentRevenuePacingPercent || 0}% of target to clear fixed overheads.`}
            </p>
          </div>
        </div>

        {/* LIVE ASSETS & LIABILITIES SNAPSHOT */}
        <div className="bg-white p-6 rounded-2xl border border-slate-200/80 shadow-xs flex flex-col justify-between">
          <div>
            <h2 className="text-base font-bold text-slate-900">Live Assets &amp; Net Worth</h2>
            <p className="text-xs text-slate-400">Balance sheet assets vs liabilities</p>

            <div className="space-y-3 mt-5">
              <div className="flex items-center justify-between p-3 bg-emerald-50/50 rounded-xl border border-emerald-100">
                <span className="text-xs font-medium text-emerald-900">Liquid Cash &amp; Bank</span>
                <span className="text-xs font-bold text-emerald-950">{currency}{(bs.liquidCash || 0).toLocaleString()}</span>
              </div>

              <div className="flex items-center justify-between p-3 bg-blue-50/50 rounded-xl border border-blue-100">
                <span className="text-xs font-medium text-blue-900">Inventory at Cost</span>
                <span className="text-xs font-bold text-blue-950">{currency}{(bs.inventoryValuation || 0).toLocaleString()}</span>
              </div>

              <div className="flex items-center justify-between p-3 bg-indigo-50/50 rounded-xl border border-indigo-100">
                <span className="text-xs font-medium text-indigo-900">Fixed Assets (Book Value)</span>
                <span className="text-xs font-bold text-indigo-950">{currency}{(bs.fixedAssetsBookValue || 0).toLocaleString()}</span>
              </div>

              <div className="flex items-center justify-between p-3 bg-rose-50/50 rounded-xl border border-rose-100">
                <span className="text-xs font-medium text-rose-900">Total Debt &amp; Liabilities</span>
                <span className="text-xs font-bold text-rose-950">{currency}{(bs.totalLiabilities || 0).toLocaleString()}</span>
              </div>
            </div>
          </div>

          <div className="mt-6 pt-4 border-t border-slate-100 flex items-center justify-between">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Net Business Equity</span>
            <span className="text-lg font-black text-slate-900">{currency}{(bs.netEquity || 0).toLocaleString()}</span>
          </div>
        </div>
      </div>

      <section className="rounded-2xl border border-slate-200/80 bg-white p-6 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">Operational Cost Detail</h2>
            <p className="mt-1 text-xs text-slate-500">
              Operational costing and shipment-level batch charges; these subledger figures are not posted journal totals. Compare with the Posted Ledger Summary above.
            </p>
          </div>
          <span className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-600">
            {revenue.unitsSold || 0} units in period
          </span>
        </div>
        <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          {[
            { label: "Product COGS", value: costs.directCOGS, style: "bg-blue-50 border-blue-100 text-blue-900", details: [{ category: "Product COGS", entries: costDetails.productCOGS }] },
            { label: "Stock-transfer logistics", value: costs.deliveryAndOtherOverheads, style: "bg-amber-50 border-amber-100 text-amber-900", details: [{ category: "Stock-transfer logistics", entries: costDetails.deliveryAndOtherOverheads }] },
            { label: "Fixed overhead", value: costs.fixedOverheads, style: "bg-slate-50 border-slate-100 text-slate-800", details: [{ category: "Fixed overhead", entries: costDetails.fixedOverheads }] },
            { label: "Marketing", value: costs.marketingSpend, style: "bg-violet-50 border-violet-100 text-violet-900", details: [{ category: "Marketing", entries: costDetails.marketingSpend }] },
            {
              label: "Total operating expenses",
              value: costs.totalOperatingExpenses,
              style: "bg-rose-50 border-rose-100 text-rose-900",
              details: [
                { category: "Stock-transfer logistics", entries: costDetails.deliveryAndOtherOverheads },
                { category: "Fixed overhead", entries: costDetails.fixedOverheads },
                { category: "Marketing", entries: costDetails.marketingSpend },
              ],
            },
          ].map((row) => (
            <div key={row.label} className={`rounded-xl border p-4 ${row.style}`}>
              <p className="text-[11px] font-bold uppercase tracking-wide opacity-70">{row.label}</p>
              <p className="mt-2 text-lg font-black">{currency}{Number(row.value || 0).toLocaleString()}</p>
              <button
                type="button"
                onClick={() => openCostDetails(row.label, row.details)}
                className="mt-2 text-[11px] font-bold underline decoration-current/40 underline-offset-2 hover:decoration-current"
              >
                View details
              </button>
            </div>
          ))}
        </div>
      </section>

      {costDetailsView && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setCostDetailsView(null);
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="cost-details-title"
            className="max-h-[90vh] w-full max-w-6xl overflow-hidden rounded-2xl bg-white shadow-2xl"
          >
            <header className="flex items-start justify-between gap-4 border-b border-slate-200 p-5">
              <div>
                <h2 id="cost-details-title" className="text-lg font-black text-slate-900">{costDetailsView.title} details</h2>
                <p className="mt-1 text-xs text-slate-500">
                  Itemized cost entries for BS {dateRange.startDate} to {dateRange.endDate}. Amounts follow the same cost rules as the dashboard totals.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCostDetailsView(null)}
                aria-label="Close cost details"
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-50"
              >
                Close
              </button>
            </header>
            <div className="max-h-[calc(90vh-150px)] overflow-auto">
              {!costDetailsView.rows.length ? (
                <p className="p-8 text-center text-sm text-slate-500">No itemized entries for this category in the selected period.</p>
              ) : (
                <table className="w-full min-w-[850px] text-left text-xs">
                  <thead className="sticky top-0 bg-slate-50 text-[10px] uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="px-4 py-3">Date</th>
                      <th className="px-4 py-3">Order / shipment</th>
                      <th className="px-4 py-3">Cost detail</th>
                      <th className="px-4 py-3">Quantity / rate</th>
                      <th className="px-4 py-3">Source / vendor</th>
                      <th className="px-4 py-3 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {costDetailsView.rows.map((entry) => {
                      const isProductionCost = entry.orderId || entry.productId;
                      const detail = isProductionCost
                        ? [entry.detailCategory, entry.productName, entry.size, entry.color].filter(Boolean).join(" · ")
                        : entry.transferId
                          ? [entry.detailCategory, "Batch transportation and logistics"].filter(Boolean).join(" · ")
                          : [entry.detailCategory, entry.title, entry.category].filter(Boolean).join(" · ");
                      return (
                        <tr key={`${entry.detailCategory}-${entry.id}`} className="align-top hover:bg-slate-50/70">
                          <td className="whitespace-nowrap px-4 py-3 text-slate-600">{formatDetailDate(entry.date)}</td>
                          <td className="px-4 py-3 font-mono text-[10px] text-slate-700">
                            {entry.orderId
                              ? `Order #${String(entry.orderId).slice(0, 10)}`
                              : entry.transferId
                                ? `Transfer #${String(entry.transferId).slice(0, 10)}`
                                : entry.invoiceNumber || "—"}
                          </td>
                          <td className="max-w-sm px-4 py-3 font-semibold text-slate-800">{detail}</td>
                          <td className="whitespace-nowrap px-4 py-3 text-slate-600">
                            {entry.transferId
                              ? "One dispatched batch"
                              : entry.quantity
                                ? `${entry.quantity} × ${currency}${formatDetailAmount(entry.unitAmount)}`
                                : "—"}
                          </td>
                          <td className="max-w-xs px-4 py-3 text-slate-600">
                            <p className="font-semibold text-slate-800">
                              {entry.vendorName || entry.source || "Recorded operating expense"}
                            </p>
                            {entry.source && entry.vendorName && <p className="mt-1 text-[10px]">{entry.source}</p>}
                            {entry.trackingNumber && <p className="mt-1 font-mono text-[10px]">Tracking: {entry.trackingNumber}</p>}
                            {entry.manufacturerName && <p className="mt-1 text-[10px]">Manufacturer: {entry.manufacturerName}</p>}
                            {entry.distributorName && <p className="mt-1 text-[10px]">Distributor: {entry.distributorName}</p>}
                            {entry.transferId && <p className="mt-1 font-mono text-[10px]">Transfer: {entry.transferId}</p>}
                            {entry.referenceId && <p className="mt-1 font-mono text-[10px]">Cost layer: {String(entry.referenceId).slice(0, 12)}</p>}
                            {entry.paymentStatus && <p className="mt-1 text-[10px]">Payment: {entry.paymentStatus}</p>}
                            {entry.transferId && entry.paidAmount !== undefined && (
                              <p className="mt-1 text-[10px]">
                                Paid {currency}{formatDetailAmount(entry.paidAmount)} · Outstanding {currency}{formatDetailAmount(entry.outstandingAmount)}
                              </p>
                            )}
                            {entry.notes && <p className="mt-1 break-words text-[10px]">{entry.notes}</p>}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-right font-bold text-slate-900">
                            {currency}{formatDetailAmount(getDetailAmount(entry))}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot className="sticky bottom-0 bg-slate-50">
                    <tr>
                      <td colSpan="5" className="px-4 py-3 text-right text-xs font-bold text-slate-700">Total</td>
                      <td className="px-4 py-3 text-right text-xs font-black text-slate-950">
                        {currency}{formatDetailAmount(costDetailsView.rows.reduce((total, entry) => total + getDetailAmount(entry), 0))}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              )}
            </div>
          </section>
        </div>
      )}

      {/* ROW 3: QUICK NAVIGATION HUBS */}
      <div>
        <p className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-4">
          Financial Management Modules
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          <Link
            to="/treasury"
            className="p-5 bg-white rounded-2xl border border-slate-200/80 hover:border-slate-900 transition-all group shadow-xs"
          >
            <div className="flex items-center gap-3">
              <span className="p-3 bg-emerald-50 text-emerald-600 rounded-xl group-hover:bg-emerald-600 group-hover:text-white transition-colors">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </span>
              <div>
                <p className="text-sm font-bold text-slate-900">Liquid Cash &amp; Treasury</p>
                <p className="text-xs text-slate-400">Manage bank accounts, wallets &amp; transfers</p>
              </div>
            </div>
          </Link>

          <Link
            to="/assets"
            className="p-5 bg-white rounded-2xl border border-slate-200/80 hover:border-slate-900 transition-all group shadow-xs"
          >
            <div className="flex items-center gap-3">
              <span className="p-3 bg-indigo-50 text-indigo-600 rounded-xl group-hover:bg-indigo-600 group-hover:text-white transition-colors">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
                </svg>
              </span>
              <div>
                <p className="text-sm font-bold text-slate-900">Fixed Assets &amp; Depreciation</p>
                <p className="text-xs text-slate-400">IRD tax slabs &amp; damaged asset write-offs</p>
              </div>
            </div>
          </Link>

          <Link
            to="/partners"
            className="p-5 bg-white rounded-2xl border border-slate-200/80 hover:border-slate-900 transition-all group shadow-xs"
          >
            <div className="flex items-center gap-3">
              <span className="p-3 bg-purple-50 text-purple-600 rounded-xl group-hover:bg-purple-600 group-hover:text-white transition-colors">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" />
                </svg>
              </span>
              <div>
                <p className="text-sm font-bold text-slate-900">Partners &amp; Profit Sharing</p>
                <p className="text-xs text-slate-400">Ownership %, dividends &amp; investor debt</p>
              </div>
            </div>
          </Link>

          <Link
            to="/tax"
            className="p-5 bg-white rounded-2xl border border-slate-200/80 hover:border-slate-900 transition-all group shadow-xs"
          >
            <div className="flex items-center gap-3">
              <span className="p-3 bg-amber-50 text-amber-600 rounded-xl group-hover:bg-amber-600 group-hover:text-white transition-colors">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
              </span>
              <div>
                <p className="text-sm font-bold text-slate-900">13% VAT &amp; Tax Optimization</p>
                <p className="text-xs text-slate-400">VAT return reconciler &amp; tax-saving ideas</p>
              </div>
            </div>
          </Link>

          <Link
            to="/returns"
            className="p-5 bg-white rounded-2xl border border-slate-200/80 hover:border-slate-900 transition-all group shadow-xs"
          >
            <div className="flex items-center gap-3">
              <span className="p-3 bg-rose-50 text-rose-600 rounded-xl group-hover:bg-rose-600 group-hover:text-white transition-colors">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M16 15v-1a4 4 0 00-4-4H8m0 0l3 3m-3-3l3-3m9 14V5a2 2 0 00-2-2H6a2 2 0 00-2 2v16l4-2 4 2 4-2 4 2z" />
                </svg>
              </span>
              <div>
                <p className="text-sm font-bold text-slate-900">Returns &amp; Debit Notes</p>
                <p className="text-xs text-slate-400">Customer RMA &amp; vendor debit claims</p>
              </div>
            </div>
          </Link>

          <Link
            to="/statements"
            className="p-5 bg-white rounded-2xl border border-slate-200/80 hover:border-slate-900 transition-all group shadow-xs"
          >
            <div className="flex items-center gap-3">
              <span className="p-3 bg-teal-50 text-teal-600 rounded-xl group-hover:bg-teal-600 group-hover:text-white transition-colors">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
              </span>
              <div>
                <p className="text-sm font-bold text-slate-900">Financial Statements</p>
                <p className="text-xs text-slate-400">Income Statement (P&amp;L) &amp; Balance Sheet</p>
              </div>
            </div>
          </Link>
        </div>
      </div>
    </div>
  );
};

export default FinanceDashboard;
