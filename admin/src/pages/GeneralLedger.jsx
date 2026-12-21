/* eslint-disable react/prop-types */
import { useState, useEffect, useCallback } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import { backendUrl } from "../App";
import AccountingPostingStatusBanner from "../components/AccountingPostingStatusBanner";
import PostedLedgerBasisNotice from "../components/PostedLedgerBasisNotice";
import { formatNepaliDate, getCurrentNepaliDateRange } from "../utils/nepaliDate";
import { compareDecimalStrings, formatNprAmount } from "../utils/decimalDisplay";

const GeneralLedger = ({ token }) => {
  const [accounts, setAccounts] = useState([]);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [dateRange, setDateRange] = useState(() => getCurrentNepaliDateRange({ fiscalYear: true }));
  const { startDate, endDate } = dateRange;
  const [calendarYears, setCalendarYears] = useState([]);
  const [statementData, setStatementData] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pagination, setPagination] = useState(null);
  const [loading, setLoading] = useState(false);

  // Load Accounts list on mount
  useEffect(() => {
    let active = true;
    const fetchAccounts = async () => {
      try {
        const [res, calendarResponse] = await Promise.all([
          axios.get(`${backendUrl}/api/accounting/chart-of-accounts`, { headers: { token } }),
          axios.get(`${backendUrl}/api/finance/nepali-calendar/years`, { headers: { token } }),
        ]);
        if (res.data.success && active) {
          const accs = res.data.accounts || [];
          setAccounts(accs);
          if (accs.length > 0) setSelectedAccountId((current) => current || accs[0].id);
        }
        if (!calendarResponse.data?.success) throw new Error(calendarResponse.data?.message || "Could not load the configured Nepali calendar.");
        if (active && Array.isArray(calendarResponse.data.years)) setCalendarYears(calendarResponse.data.years);
        if (active && calendarResponse.data.currentDate) {
          const [year, month] = calendarResponse.data.currentDate.split("-").map(Number);
          const startYear = month >= 4 ? year : year - 1;
          setDateRange({
            startDate: `${startYear}-04-01`,
            endDate: calendarResponse.data.currentDate,
          });
        }
      } catch (err) {
        console.error(err);
        toast.error(err.response?.data?.message || err.message || "Failed to load General Ledger data.");
      }
    };
    fetchAccounts();
    return () => { active = false; };
  }, [token]);

  const fetchStatement = useCallback(async (accId = selectedAccountId, requestedPage = currentPage) => {
    if (!accId) return;
    try {
      setLoading(true);
      const params = { calendar: "BS", page: requestedPage, limit: 50 };
      if (startDate) params.startDate = startDate;
      if (endDate) params.endDate = endDate;

      const res = await axios.get(
        `${backendUrl}/api/accounting/general-ledger/${accId}`,
        {
          headers: { token },
          params,
        }
      );

      if (res.data.success) {
        setStatementData(res.data);
        setPagination(res.data.pagination || null);
      } else {
        toast.error(res.data.message || "Failed to load ledger statement");
      }
    } catch (err) {
      console.error(err);
      toast.error("Error connecting to General Ledger");
    } finally {
      setLoading(false);
    }
  }, [currentPage, endDate, selectedAccountId, startDate, token]);

  useEffect(() => {
    if (selectedAccountId) {
      fetchStatement(selectedAccountId, currentPage);
    }
  }, [currentPage, fetchStatement, selectedAccountId]);

  const applyFilters = () => {
    if (currentPage === 1) {
      fetchStatement(selectedAccountId, 1);
    } else {
      setCurrentPage(1);
    }
  };

  const selectedAccount = statementData?.account || accounts.find((a) => a.id === selectedAccountId);
  const metrics = statementData?.metrics || {};
  const statementLines = statementData?.statementLines || [];

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight">General Ledger Statement</h1>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-purple-100 text-purple-800 border border-purple-200">
              Account-Level Drilldown
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Running debit/credit transactions, opening/closing balances, and detailed journal references
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={() => fetchStatement(selectedAccountId, currentPage)}
            className="px-3.5 py-2 border border-slate-300 hover:bg-slate-50 text-slate-700 text-xs font-medium rounded-xl flex items-center gap-1.5 transition-colors shadow-xs"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            Refresh Statement
          </button>
        </div>
      </div>

      <AccountingPostingStatusBanner status={statementData?.accountingPostingStatus} />
      {statementData && <PostedLedgerBasisNotice reportBasis={statementData.reportBasis} />}

      {/* Control Bar: Account Selector & Date Range */}
      <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-xs grid grid-cols-1 md:grid-cols-4 gap-4 items-end">
        <div className="md:col-span-2">
          <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-1">
            Select General Ledger Account
          </label>
          <div className="flex gap-2">
            <select
              value={selectedAccountId}
              onChange={(e) => {
                setSelectedAccountId(e.target.value);
                setCurrentPage(1);
              }}
              className="w-full px-3 py-2 text-xs font-semibold bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-slate-900 focus:bg-white text-slate-900"
            >
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  [{acc.accountCode}] {acc.accountName} — {acc.accountType} ({acc.normalBalance})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-1">
            From Date (BS)
          </label>
          <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]{4}-[0-9]{2}-[0-9]{2}"
            value={startDate}
            onChange={(e) => {
              setDateRange((range) => ({ ...range, startDate: e.target.value }));
              setCurrentPage(1);
            }}
            className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-slate-900 focus:bg-white"
          />
        </div>

        <div>
          <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-1">
            To Date (BS)
          </label>
          <div className="flex items-center gap-2">
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]{4}-[0-9]{2}-[0-9]{2}"
              value={endDate}
              onChange={(e) => {
                setDateRange((range) => ({ ...range, endDate: e.target.value }));
                setCurrentPage(1);
              }}
              className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-slate-900 focus:bg-white"
            />
            <button
              onClick={applyFilters}
              className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-xl shadow-xs"
            >
              Filter
            </button>
          </div>
        </div>
      </div>

      {/* Account Metric Cards */}
      {selectedAccount && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-xs">
            <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Opening Balance</div>
            <div className="text-2xl font-mono font-bold text-slate-900 mt-1">
              Rs {formatNprAmount(metrics.openingBalance ?? "0")}
            </div>
            <div className="text-[11px] text-slate-400 mt-1">Prior to {startDate}</div>
          </div>

          <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-xs">
            <div className="text-[10px] font-bold text-blue-500 uppercase tracking-wider">Period Debits (Dr)</div>
            <div className="text-2xl font-mono font-bold text-blue-700 mt-1">
              Rs {formatNprAmount(metrics.totalPeriodDebit ?? "0")}
            </div>
            <div className="text-[11px] text-slate-400 mt-1">Debit activity in period</div>
          </div>

          <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-xs">
            <div className="text-[10px] font-bold text-purple-500 uppercase tracking-wider">Period Credits (Cr)</div>
            <div className="text-2xl font-mono font-bold text-purple-700 mt-1">
              Rs {formatNprAmount(metrics.totalPeriodCredit ?? "0")}
            </div>
            <div className="text-[11px] text-slate-400 mt-1">Credit activity in period</div>
          </div>

          <div className="bg-white p-5 rounded-2xl border border-slate-200/80 shadow-xs">
            <div className="text-[10px] font-bold text-emerald-600 uppercase tracking-wider">Closing Balance</div>
            <div className="text-2xl font-mono font-bold text-emerald-700 mt-1">
              Rs {formatNprAmount(metrics.closingBalance ?? "0")}
            </div>
            <div className="text-[11px] text-slate-400 mt-1">
              Normal: <strong className="text-slate-700 font-mono">{selectedAccount.normalBalance}</strong>
            </div>
          </div>
        </div>
      )}

      {/* Ledger Activity Table */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-hidden">
        <div className="p-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-slate-900">
              Account Transaction Ledger
            </h2>
            <p className="text-[11px] text-slate-400">
              Account: <span className="font-mono font-bold text-slate-800">[{selectedAccount?.accountCode}]</span> {selectedAccount?.accountName} ({selectedAccount?.accountType})
            </p>
          </div>
          <span className="text-xs text-slate-500 font-medium">
            {pagination
              ? pagination.total === 0
                ? "No journal postings in range"
                : `Showing ${(pagination.page - 1) * pagination.limit + 1}-${Math.min(pagination.page * pagination.limit, pagination.total)} of ${pagination.total} journal postings`
              : `${statementLines.length} journal postings in range`}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs text-slate-600">
            <thead className="bg-slate-50 border-b border-slate-200 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
              <tr>
                <th className="py-3 px-4">Date</th>
                <th className="py-3 px-4">Journal #</th>
                <th className="py-3 px-4">Source Type</th>
                <th className="py-3 px-4">Description / Reference</th>
                <th className="py-3 px-4 text-right">Debit (Dr)</th>
                <th className="py-3 px-4 text-right">Credit (Cr)</th>
                <th className="py-3 px-4 text-right">Running Balance</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-medium">
              {loading ? (
                <tr>
                  <td colSpan="7" className="py-12 text-center text-slate-400 text-xs">
                    <div className="w-8 h-8 border-2 border-slate-200 border-t-slate-800 rounded-full animate-spin mx-auto mb-2"></div>
                    Loading ledger statement...
                  </td>
                </tr>
              ) : statementLines.length === 0 ? (
                <tr>
                  <td colSpan="7" className="py-12 text-center text-slate-400 text-xs">
                    No transactions recorded for this account in the selected period.
                  </td>
                </tr>
              ) : (
                statementLines.map((line, idx) => (
                  <tr key={line.id || idx} className="hover:bg-slate-50/80 transition-colors">
                    <td className="py-3 px-4 text-slate-500 whitespace-nowrap">
                      {line.date ? formatNepaliDate(line.date, calendarYears) : "—"}
                    </td>
                    <td className="py-3 px-4 font-mono font-bold text-slate-900 whitespace-nowrap">
                      {line.journalNumber}
                    </td>
                    <td className="py-3 px-4">
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-slate-100 text-slate-700">
                        {line.sourceType}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-slate-800">
                      <div>{line.description || "—"}</div>
                      {(line.referenceNumber || line.customerName || line.supplierName) && (
                        <div className="text-[10px] text-slate-400 flex flex-wrap gap-2 mt-0.5">
                          {line.referenceNumber && <span>Ref: {line.referenceNumber}</span>}
                          {line.customerName && <span>Customer: {line.customerName}</span>}
                          {line.supplierName && <span>Supplier: {line.supplierName}</span>}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-semibold text-slate-900">
                      {compareDecimalStrings(line.debit ?? "0", "0") > 0
                        ? `Rs ${formatNprAmount(line.debit)}`
                        : "—"}
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-semibold text-slate-900">
                      {compareDecimalStrings(line.credit ?? "0", "0") > 0
                        ? `Rs ${formatNprAmount(line.credit)}`
                        : "—"}
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-bold text-slate-900 bg-slate-50/60">
                      Rs {formatNprAmount(line.runningBalance ?? "0")}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
            {statementData && statementLines.length > 0 && (
              <tfoot className="bg-slate-50 border-t border-slate-200 font-mono font-bold text-xs text-slate-900">
                <tr>
                  <td colSpan="4" className="py-3 px-4 text-right uppercase text-[10px] text-slate-500">
                    Period Totals &amp; Closing:
                  </td>
                  <td className="py-3 px-4 text-right text-blue-700">
                    Rs {formatNprAmount(metrics.totalPeriodDebit ?? "0")}
                  </td>
                  <td className="py-3 px-4 text-right text-purple-700">
                    Rs {formatNprAmount(metrics.totalPeriodCredit ?? "0")}
                  </td>
                  <td className="py-3 px-4 text-right text-emerald-700 bg-emerald-50/40">
                    Rs {formatNprAmount(metrics.closingBalance ?? "0")}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        {pagination && pagination.totalPages > 1 && (
          <div className="flex flex-col gap-2 border-t border-slate-100 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-[11px] text-slate-500">
              Detail rows are paginated; opening, period, and closing metrics cover the full selected range.
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={!pagination.hasPreviousPage || loading}
                onClick={() => setCurrentPage((page) => page - 1)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Previous
              </button>
              <span className="min-w-20 text-center text-xs text-slate-600">
                Page {pagination.page} of {pagination.totalPages}
              </span>
              <button
                type="button"
                disabled={!pagination.hasNextPage || loading}
                onClick={() => setCurrentPage((page) => page + 1)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default GeneralLedger;
