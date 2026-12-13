/* eslint-disable react/prop-types */
import { useState } from "react";
import axios from "axios";

const backendUrl = import.meta.env.VITE_BACKEND_URL;
const endpoint = `${backendUrl}/api/admin/inventory-ledger/manufacturer-factory-reconciliation`;

const ManufacturerFactoryInventoryReconciliation = ({ token }) => {
  const [report, setReport] = useState(null);
  const [cursor, setCursor] = useState(null);
  const [cursorHistory, setCursorHistory] = useState([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const loadPage = async (nextCursor = null) => {
    setLoading(true);
    setError("");
    try {
      const response = await axios.get(endpoint, {
        params: { limit: 50, ...(nextCursor ? { cursor: nextCursor } : {}) },
        headers: { Authorization: `Bearer ${token}` },
      });
      setReport(response.data);
      setCursor(nextCursor);
      return response.data;
    } catch (requestError) {
      setError(requestError.response?.data?.message || "Factory inventory comparison could not be loaded.");
      return null;
    } finally {
      setLoading(false);
    }
  };

  const runReconciliation = async () => {
    setReport(null);
    setCursorHistory([]);
    setPage(1);
    await loadPage();
  };

  const loadNextPage = async () => {
    if (!report?.nextCursor) return;
    const result = await loadPage(report.nextCursor);
    if (result) {
      setCursorHistory((current) => [...current, cursor]);
      setPage((current) => current + 1);
    }
  };

  const loadPreviousPage = async () => {
    if (!cursorHistory.length) return;
    const previousCursor = cursorHistory[cursorHistory.length - 1];
    const result = await loadPage(previousCursor);
    if (result) {
      setCursorHistory((current) => current.slice(0, -1));
      setPage((current) => Math.max(1, current - 1));
    }
  };

  return (
    <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold text-slate-900">Manufacturer legacy stock vs factory ledger</h2>
          <p className="mt-1 max-w-4xl text-xs leading-5 text-slate-500">
            Read-only comparison of paged ManufacturerInventory rows with factory-location ledger on-hand quantities. Reserved quantities are intentionally not compared across these models. This report does not verify physical stock or legal ownership, repair either source, or discover ledger-only rows without a legacy record.
          </p>
        </div>
        <button
          type="button"
          onClick={runReconciliation}
          disabled={loading}
          className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {loading ? "Checking…" : "Run factory comparison"}
        </button>
      </div>
      {error && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{error}</div>}
      {report && (
        <div className="overflow-x-auto rounded-lg border border-slate-200">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2 text-xs text-slate-600">
            <span>
              Page {page} · {report.items.length} legacy rows · {report.varianceCount} flagged for review
              {report.balanceScanTruncated && " · Balance scan cap reached; page is incomplete"}
            </span>
            <span>Snapshot: {new Date(report.reconciledAt).toLocaleString()}</span>
          </div>
          <table className="min-w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs uppercase text-slate-500">
              <tr>
                <th className="px-3 py-2">Manufacturer / product</th>
                <th className="px-3 py-2">Legacy on-hand</th>
                <th className="px-3 py-2">Factory ledger</th>
                <th className="px-3 py-2">Variance</th>
                <th className="px-3 py-2">Variant comparison</th>
                <th className="px-3 py-2">Status / reasons</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {report.items.map((item) => (
                <tr key={item.legacyInventoryId}>
                  <td className="px-3 py-2">
                    <div className="font-medium text-slate-900">{item.manufacturerName}</div>
                    <div className="text-xs text-slate-700">{item.productName}</div>
                    <div className="font-mono text-[10px] text-slate-500">{item.manufacturerId} · {item.productId}</div>
                  </td>
                  <td className="px-3 py-2">
                    {item.legacyQuantity ?? "Invalid"}
                    <div className="text-[10px] text-slate-500">Reserved legacy: {item.legacyReservedQuantity ?? "Invalid"}</div>
                  </td>
                  <td className="px-3 py-2">{item.factoryLedgerQuantity ?? "Incomplete / invalid"}</td>
                  <td className={`px-3 py-2 font-semibold ${item.quantityVariance ? "text-rose-700" : "text-slate-700"}`}>{item.quantityVariance ?? "—"}</td>
                  <td className="px-3 py-2">
                    {item.variantCoverageStatus === "NOT_CONFIGURED"
                      ? "Not configured"
                      : item.variantMismatches.length
                        ? `${item.variantMismatches.length} mismatch(es)`
                        : item.variantCoverageStatus === "CHECKED" ? "Match" : item.variantCoverageStatus}
                    {item.variantMismatches.length > 0 && (
                      <details className="mt-1 text-[11px]">
                        <summary className="cursor-pointer text-indigo-700">View variant differences</summary>
                        <ul className="mt-1 space-y-1">
                          {item.variantMismatches.map((variant, index) => (
                            <li key={`${variant.size}-${variant.color}-${index}`}>
                              {variant.size}/{variant.color}: legacy {variant.legacyQuantity ?? "missing"}, ledger {variant.factoryLedgerQuantity}
                              {variant.duplicateLegacyRows ? " (duplicate legacy rows)" : ""}
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <span className={`font-semibold ${item.status === "MATCH" ? "text-emerald-700" : "text-rose-700"}`}>{item.status}</span>
                    {item.issues.length > 0 && <div className="mt-1 text-[10px] text-slate-600">{item.issues.map((issue) => issue.replaceAll("_", " ")).join(", ")}</div>}
                  </td>
                </tr>
              ))}
              {!report.items.length && <tr><td colSpan="6" className="px-3 py-6 text-center text-slate-500">No legacy manufacturer inventory rows in this page.</td></tr>}
            </tbody>
          </table>
          <div className="flex items-center justify-between border-t border-slate-200 px-3 py-2 text-sm text-slate-600">
            <span>{report.coverageStatus === "TRUNCATED" ? "Incomplete page" : "Legacy-row page only"} · read-only</span>
            <div className="flex gap-2">
              <button type="button" onClick={loadPreviousPage} disabled={!cursorHistory.length || loading} className="rounded-md border border-slate-300 px-3 py-1.5 disabled:opacity-40">Previous</button>
              <button type="button" onClick={loadNextPage} disabled={!report.nextCursor || loading} className="rounded-md border border-slate-300 px-3 py-1.5 disabled:opacity-40">Next</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export default ManufacturerFactoryInventoryReconciliation;
