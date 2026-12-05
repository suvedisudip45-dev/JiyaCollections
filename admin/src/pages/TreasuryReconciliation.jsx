import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import PropTypes from "prop-types";
import { toast } from "react-toastify";
import { backendUrl } from "../App";

const emptyMapping = {
  date: "",
  amount: "",
  debit: "",
  credit: "",
  description: "",
  reference: "",
  balance: "",
};

const today = () => {
  const date = new Date();
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
  return date.toISOString().slice(0, 10);
};
const formatDate = (value) => value ? String(value).slice(0, 10) : "—";
const formatAmount = (value) => {
  const amount = String(value ?? "0").trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!match) return `NPR ${amount}`;
  const [, sign, integer, fraction = ""] = match;
  const groupedInteger = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `NPR ${sign}${groupedInteger}.${fraction.padEnd(2, "0").slice(0, 2)}`;
};

const suggestedColumn = (headers, pattern) =>
  headers.find((header) => pattern.test(header.trim().toLowerCase())) || "";

const SummaryItem = ({ label, value }) => (
  <div className="rounded-lg bg-slate-50 p-3">
    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label}</div>
    <div className="mt-1 text-sm font-bold text-slate-900">{value}</div>
  </div>
);

SummaryItem.propTypes = {
  label: PropTypes.string.isRequired,
  value: PropTypes.oneOfType([PropTypes.string, PropTypes.number]).isRequired,
};

const TreasuryReconciliation = ({ accounts, token }) => {
  const [history, setHistory] = useState([]);
  const [historyError, setHistoryError] = useState("");
  const [historyLoading, setHistoryLoading] = useState(false);
  const [csvText, setCsvText] = useState("");
  const [fileName, setFileName] = useState("");
  const [headers, setHeaders] = useState([]);
  const [previewRows, setPreviewRows] = useState([]);
  const [rowCount, setRowCount] = useState(0);
  const [mapping, setMapping] = useState(emptyMapping);
  const [amountMode, setAmountMode] = useState("amount");
  const [bankAccountId, setBankAccountId] = useState("");
  const [periodStart, setPeriodStart] = useState(today());
  const [periodEnd, setPeriodEnd] = useState(today());
  const [statementOpeningBalance, setStatementOpeningBalance] = useState("");
  const [statementClosingBalance, setStatementClosingBalance] = useState("");
  const [bookOpeningBalance, setBookOpeningBalance] = useState("");
  const [bankBusy, setBankBusy] = useState(false);
  const [bankResult, setBankResult] = useState(null);
  const [cashAccountId, setCashAccountId] = useState("");
  const [countedBalance, setCountedBalance] = useState("");
  const [cashNotes, setCashNotes] = useState("");
  const [cashBusy, setCashBusy] = useState(false);
  const cashAccounts = accounts.filter((account) => account.accountType === "CASH" && account.status === "ACTIVE");
  const bankAccounts = accounts.filter((account) => ["BANK", "WALLET"].includes(account.accountType) && account.status === "ACTIVE");

  const fetchHistory = useCallback(async () => {
    try {
      setHistoryLoading(true);
      setHistoryError("");
      const response = await axios.get(`${backendUrl}/api/finance/treasury-reconciliations`, {
        headers: { token },
        params: { limit: 20 },
      });
      if (!response.data?.success) {
        throw new Error(response.data?.message || "Reconciliation history could not be loaded.");
      }
      setHistory(response.data.reconciliations || []);
    } catch (error) {
      setHistoryError(error.response?.data?.message || error.message || "Reconciliation history could not be loaded.");
    } finally {
      setHistoryLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (token) fetchHistory();
  }, [fetchHistory, token]);

  const resetStatement = () => {
    setCsvText("");
    setFileName("");
    setHeaders([]);
    setPreviewRows([]);
    setRowCount(0);
    setMapping(emptyMapping);
    setBankResult(null);
  };

  const handleFile = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const response = await axios.post(
        `${backendUrl}/api/finance/treasury-reconciliations/statement-preview`,
        { csvText: text },
        { headers: { token } },
      );
      if (!response.data?.success) {
        throw new Error(response.data?.message || "Statement CSV could not be read.");
      }
      const nextHeaders = response.data.headers || [];
      const suggestedAmount = suggestedColumn(nextHeaders, /amount|amt/);
      const suggestedDebit = suggestedColumn(nextHeaders, /debit|withdrawal/);
      const suggestedCredit = suggestedColumn(nextHeaders, /credit|deposit/);
      setCsvText(text);
      setFileName(file.name);
      setHeaders(nextHeaders);
      setPreviewRows(response.data.previewRows || []);
      setRowCount(response.data.rowCount || 0);
      setMapping({
        date: suggestedColumn(nextHeaders, /date|posted/),
        amount: suggestedAmount,
        debit: suggestedDebit,
        credit: suggestedCredit,
        description: suggestedColumn(nextHeaders, /description|details|narration/),
        reference: suggestedColumn(nextHeaders, /reference|^ref(?:\s*(?:no|number|id))?$/),
        balance: suggestedColumn(nextHeaders, /balance/),
      });
      setAmountMode(suggestedAmount || (!suggestedDebit && !suggestedCredit) ? "amount" : "debit_credit");
      setBankResult(null);
    } catch (error) {
      setCsvText("");
      setHeaders([]);
      setPreviewRows([]);
      toast.error(error.response?.data?.message || error.message || "Statement CSV could not be read.");
    } finally {
      event.target.value = "";
    }
  };

  const updateMapping = (key, value) => setMapping((current) => ({ ...current, [key]: value }));

  const handleBankReconciliation = async (event) => {
    event.preventDefault();
    if (!csvText) return toast.warn("Choose a valid CSV statement first.");
    if (!bankAccountId) return toast.warn("Select the bank or wallet account.");
    if (!mapping.date || (amountMode === "amount" ? !mapping.amount : !mapping.debit && !mapping.credit)) {
      return toast.warn("Map the statement date and amount columns.");
    }
    try {
      setBankBusy(true);
      const response = await axios.post(
        `${backendUrl}/api/finance/treasury-reconciliations/bank-statement`,
        {
          financialAccountId: bankAccountId,
          periodStart,
          periodEnd,
          statementOpeningBalance,
          statementClosingBalance,
          bookOpeningBalance,
          csvText,
          sourceFileName: fileName,
          mapping: {
            ...mapping,
            amount: amountMode === "amount" ? mapping.amount : "",
            debit: amountMode === "debit_credit" ? mapping.debit : "",
            credit: amountMode === "debit_credit" ? mapping.credit : "",
          },
        },
        { headers: { token } },
      );
      if (!response.data?.success) {
        throw new Error(response.data?.message || "Bank statement reconciliation could not be saved.");
      }
      setBankResult(response.data.reconciliation);
      toast.success("Statement reconciliation saved. Treasury and GL balances were not changed.");
      await fetchHistory();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Bank statement reconciliation could not be saved.");
    } finally {
      setBankBusy(false);
    }
  };

  const handleCashCount = async (event) => {
    event.preventDefault();
    if (!cashAccountId) return toast.warn("Select the physical cash account.");
    try {
      setCashBusy(true);
      const response = await axios.post(
        `${backendUrl}/api/finance/treasury-reconciliations/cash-count`,
        { financialAccountId: cashAccountId, countedBalance, countedAt: today(), notes: cashNotes },
        { headers: { token } },
      );
      if (!response.data?.success) {
        throw new Error(response.data?.message || "Cash count could not be saved.");
      }
      const status = response.data.reconciliation.status;
      toast.success(status === "RECONCILED"
        ? "Cash count recorded and matched to the Treasury book balance."
        : "Cash count recorded with a variance. Treasury and GL balances were not changed.");
      setCountedBalance("");
      setCashNotes("");
      await fetchHistory();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Cash count could not be saved.");
    } finally {
      setCashBusy(false);
    }
  };

  const selectColumn = (label, key, required = false) => (
    <label className="block text-xs font-semibold text-slate-600">
      {label}{required ? " *" : ""}
      <select
        required={required}
        value={mapping[key]}
        onChange={(event) => updateMapping(key, event.target.value)}
        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal text-slate-800"
      >
        <option value="">Not mapped</option>
        {headers.map((header) => <option key={`${key}-${header}`} value={header}>{header}</option>)}
      </select>
    </label>
  );

  return (
    <section className="space-y-5 rounded-2xl border border-slate-200/80 bg-white p-6 shadow-xs">
      <div>
        <h2 className="text-base font-bold text-slate-900">Cash &amp; Bank Reconciliation</h2>
        <p className="mt-1 text-xs text-slate-500">
          Import a mapped bank CSV or record a physical cash count. This records evidence and matching results only; it never adjusts Treasury or GL balances.
        </p>
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <form onSubmit={handleBankReconciliation} className="space-y-4 rounded-xl border border-slate-200 p-4">
          <div>
            <h3 className="text-sm font-bold text-slate-800">Bank / Wallet Statement</h3>
            <p className="mt-1 text-xs text-slate-500">CSV only, up to 5 MB and 10,000 rows. Keep the original statement in your records.</p>
          </div>
          <label className="block text-xs font-semibold text-slate-600">
            Statement CSV
            <input type="file" accept=".csv,text/csv" onChange={handleFile} className="mt-1 block w-full text-sm font-normal" />
          </label>
          {headers.length > 0 && (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-xs font-semibold text-slate-600">
                  Treasury account *
                  <select required value={bankAccountId} onChange={(event) => setBankAccountId(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal">
                    <option value="">Select account</option>
                    {bankAccounts.map((account) => <option key={account.id} value={account.id}>{account.accountName} ({account.accountType})</option>)}
                  </select>
                </label>
                <label className="block text-xs font-semibold text-slate-600">
                  Amount format
                  <select value={amountMode} onChange={(event) => setAmountMode(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal">
                    <option value="amount">Signed amount column</option>
                    <option value="debit_credit">Separate debit / credit columns</option>
                  </select>
                </label>
                <label className="block text-xs font-semibold text-slate-600">
                  Statement period start *
                  <input required type="date" value={periodStart} onChange={(event) => setPeriodStart(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal" />
                </label>
                <label className="block text-xs font-semibold text-slate-600">
                  Statement period end *
                  <input required type="date" value={periodEnd} onChange={(event) => setPeriodEnd(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal" />
                </label>
                <label className="block text-xs font-semibold text-slate-600">
                  Statement opening balance (NPR) *
                  <input required type="number" step="0.01" value={statementOpeningBalance} onChange={(event) => setStatementOpeningBalance(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal" />
                </label>
                <label className="block text-xs font-semibold text-slate-600">
                  Statement closing balance (NPR) *
                  <input required type="number" step="0.01" value={statementClosingBalance} onChange={(event) => setStatementClosingBalance(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal" />
                </label>
                <label className="block text-xs font-semibold text-slate-600">
                  Book opening balance (NPR) *
                  <input required type="number" step="0.01" value={bookOpeningBalance} onChange={(event) => setBookOpeningBalance(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal" />
                </label>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {selectColumn("Date column", "date", true)}
                {amountMode === "amount"
                  ? selectColumn("Signed amount column", "amount", true)
                  : <>{selectColumn("Debit column", "debit")}{selectColumn("Credit column", "credit")}</>}
                {selectColumn("Description column", "description")}
                {selectColumn("Reference column", "reference")}
                {selectColumn("Running balance column", "balance")}
              </div>
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>{fileName} · {rowCount} statement rows</span>
                <button type="button" onClick={resetStatement} className="font-semibold text-rose-700">Clear CSV</button>
              </div>
              <div className="overflow-x-auto rounded-lg border border-slate-200">
                <table className="min-w-full text-left text-xs">
                  <thead className="bg-slate-50 text-slate-500">
                    <tr>{headers.map((header) => <th key={`preview-${header}`} className="px-3 py-2 font-semibold">{header}</th>)}</tr>
                  </thead>
                  <tbody>
                    {previewRows.map((row, index) => (
                      <tr key={`preview-row-${index}`} className="border-t border-slate-100">
                        {headers.map((header) => <td key={`${index}-${header}`} className="max-w-40 truncate px-3 py-2 text-slate-700">{row[header]}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <button disabled={bankBusy} type="submit" className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">
                {bankBusy ? "Reconciling…" : "Save statement reconciliation"}
              </button>
            </>
          )}
          {bankResult && (
            <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
              <div className={`text-sm font-bold ${bankResult.status === "RECONCILED" ? "text-emerald-700" : "text-amber-700"}`}>
                {bankResult.status === "RECONCILED" ? "Reconciled within NPR 0.01" : "Variance requires review"}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <SummaryItem label="Matched statement lines" value={`${bankResult.summaryJson?.matchedLineCount || 0} / ${bankResult.summaryJson?.statementLineCount || 0}`} />
                <SummaryItem label="Unmatched statement lines" value={bankResult.summaryJson?.unmatchedStatementLineCount || 0} />
                <SummaryItem label="Outstanding book movement" value={formatAmount(bankResult.summaryJson?.outstandingBookMovement)} />
                <SummaryItem label="Adjusted balance variance" value={formatAmount(bankResult.summaryJson?.adjustedBalanceVariance)} />
              </div>
              {bankResult.lines?.some((line) => !line.matchedCashTransactionId) && (
                <div>
                  <div className="mb-1 text-xs font-bold text-slate-700">Unmatched statement lines</div>
                  <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
                    <table className="min-w-full text-left text-xs">
                      <thead className="bg-slate-50 text-slate-500">
                        <tr><th className="px-3 py-2">Date</th><th className="px-3 py-2">Description / reference</th><th className="px-3 py-2">Amount</th></tr>
                      </thead>
                      <tbody>
                        {bankResult.lines.filter((line) => !line.matchedCashTransactionId).map((line) => (
                          <tr key={line.id || line.lineNumber} className="border-t border-slate-100">
                            <td className="whitespace-nowrap px-3 py-2">{formatDate(line.transactionDate)}</td>
                            <td className="px-3 py-2">{line.description || line.reference || "—"}</td>
                            <td className="whitespace-nowrap px-3 py-2">{formatAmount(line.amount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
              {bankResult.summaryJson?.unmatchedBookTransactions?.length > 0 && (
                <div>
                  <div className="mb-1 text-xs font-bold text-slate-700">Book transactions absent from statement</div>
                  <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
                    <table className="min-w-full text-left text-xs">
                      <thead className="bg-slate-50 text-slate-500">
                        <tr><th className="px-3 py-2">Date</th><th className="px-3 py-2">Reference / transaction</th><th className="px-3 py-2">Amount</th></tr>
                      </thead>
                      <tbody>
                        {bankResult.summaryJson.unmatchedBookTransactions.map((transaction) => (
                          <tr key={transaction.id} className="border-t border-slate-100">
                            <td className="whitespace-nowrap px-3 py-2">{transaction.date}</td>
                            <td className="max-w-52 truncate px-3 py-2">{transaction.reference || transaction.id}</td>
                            <td className="whitespace-nowrap px-3 py-2">{formatAmount(transaction.amount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </form>

        <form onSubmit={handleCashCount} className="space-y-4 rounded-xl border border-slate-200 p-4">
          <div>
            <h3 className="text-sm font-bold text-slate-800">Physical Cash Count</h3>
            <p className="mt-1 text-xs text-slate-500">Compare the counted cash with the current Treasury book balance. A variance needs an explanation.</p>
          </div>
          <label className="block text-xs font-semibold text-slate-600">
            Cash account *
            <select required value={cashAccountId} onChange={(event) => setCashAccountId(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal">
              <option value="">Select cash account</option>
              {cashAccounts.map((account) => <option key={account.id} value={account.id}>{account.accountName}</option>)}
            </select>
          </label>
          <div className="rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
            Current book balance: <strong>{formatAmount(cashAccounts.find((account) => account.id === cashAccountId)?.currentBalance)}</strong>
          </div>
          <label className="block text-xs font-semibold text-slate-600">
            Physical cash counted (NPR) *
            <input required min="0" type="number" step="0.01" value={countedBalance} onChange={(event) => setCountedBalance(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal" />
          </label>
          <label className="block text-xs font-semibold text-slate-600">
            Notes / variance explanation
            <textarea rows="3" value={cashNotes} onChange={(event) => setCashNotes(event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal" />
          </label>
          <button disabled={cashBusy} type="submit" className="rounded-lg bg-slate-800 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">
            {cashBusy ? "Recording…" : "Record physical cash count"}
          </button>
        </form>
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-slate-800">Recent Reconciliation Records</h3>
          <button type="button" onClick={fetchHistory} disabled={historyLoading} className="text-xs font-semibold text-emerald-700 disabled:opacity-50">
            {historyLoading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
        {historyError && <p role="alert" className="text-sm text-rose-700">{historyError}</p>}
        {!historyLoading && !historyError && history.length === 0 && <p className="text-sm text-slate-500">No reconciliation records yet.</p>}
        {history.length > 0 && (
          <div className="overflow-x-auto rounded-xl border border-slate-200">
            <table className="min-w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-500">
                <tr>
                  <th className="px-4 py-3 font-semibold">Recorded</th>
                  <th className="px-4 py-3 font-semibold">Type / Account</th>
                  <th className="px-4 py-3 font-semibold">Period / File</th>
                  <th className="px-4 py-3 font-semibold">Result</th>
                  <th className="px-4 py-3 font-semibold">Variance</th>
                </tr>
              </thead>
              <tbody>
                {history.map((item) => {
                  const summary = item.summaryJson || {};
                  const variance = item.reconciliationType === "CASH_COUNT"
                    ? summary.variance
                    : summary.adjustedBalanceVariance;
                  return (
                    <tr key={item.id} className="border-t border-slate-100">
                      <td className="whitespace-nowrap px-4 py-3 text-slate-600">{new Date(item.createdAt).toLocaleString()}</td>
                      <td className="px-4 py-3 text-slate-700">
                        <div className="font-semibold">{item.reconciliationType === "CASH_COUNT" ? "Cash count" : "Bank statement"}</div>
                        <div className="text-slate-500">{item.financialAccount?.accountName || "Treasury account"}</div>
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        <div>{item.periodStart ? `${formatDate(item.periodStart)} – ${formatDate(item.periodEnd)}` : "—"}</div>
                        <div className="max-w-48 truncate text-slate-500">{item.sourceFileName || item.notes || "—"}</div>
                      </td>
                      <td className={`px-4 py-3 font-bold ${item.status === "RECONCILED" ? "text-emerald-700" : "text-amber-700"}`}>{item.status}</td>
                      <td className="whitespace-nowrap px-4 py-3 font-semibold text-slate-700">{variance == null ? "—" : formatAmount(variance)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <p className="text-[11px] leading-5 text-slate-500">
        Reconciliation records are evidence snapshots, not accounting entries. They do not update a Treasury balance, journal, or approval workflow.
      </p>
    </section>
  );
};

TreasuryReconciliation.propTypes = {
  accounts: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string.isRequired,
    accountName: PropTypes.string.isRequired,
    accountType: PropTypes.string.isRequired,
    status: PropTypes.string,
    currentBalance: PropTypes.oneOfType([PropTypes.string, PropTypes.number]),
  })).isRequired,
  token: PropTypes.string.isRequired,
};

export default TreasuryReconciliation;
