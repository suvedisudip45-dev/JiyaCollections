/* eslint-disable react/prop-types */
import { useMemo, useState } from "react";

const getReportRow = (record) => {
  const order = record?.order && typeof record.order === "object" ? record.order : record || {};
  const address = order.address || {};
  const timestamp = order.date || record?.assignedAt || record?.createdAt || order.createdAt;
  const numericTimestamp = Number(timestamp);
  const date = new Date(Number.isFinite(numericTimestamp) && numericTimestamp > 0 ? numericTimestamp : timestamp);
  const deliveryStatus = String(
    record?.delivery?.ncmStatus ||
    record?.delivery?.state ||
    order.deliveryOrder?.ncmStatus ||
    order.deliveryOrder?.state ||
    order.fulfillmentStatus ||
    (record?.order ? record.status : "") ||
    order.status ||
    "Unknown"
  ).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  const items = Array.isArray(order.items) ? order.items : [];
  const customerName = address.name || `${address.firstName || ""} ${address.lastName || ""}`.trim() || "Customer";

  return {
    id: order.id || order._id || record?.orderId || "",
    reference: order.orderReference || order.id || order._id || record?.orderId || "—",
    date,
    customerName,
    phone: address.phone || "—",
    destination: [address.street, address.city, address.state].filter(Boolean).join(", ") || "—",
    products: items.map((item) => `${item.name || "Product"} ×${Number(item.quantity || 0)}`).join(", ") || "—",
    amount: Number(order.amount) || 0,
    deliveryStatus,
    paymentStatus: order.payment || order.paymentStatus === "PAID" ? "Paid" : "Unpaid",
  };
};

const formatDate = (date) => (
  Number.isNaN(date.getTime()) ? "—" : date.toLocaleDateString()
);

const OrderReportModal = ({ orders, currency, title, onClose }) => {
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [minAmount, setMinAmount] = useState("");
  const [maxAmount, setMaxAmount] = useState("");
  const [deliveryStatus, setDeliveryStatus] = useState("All");
  const rows = useMemo(() => (orders || []).map(getReportRow), [orders]);
  const deliveryStatuses = useMemo(
    () => [...new Set(rows.map((row) => row.deliveryStatus))].sort((a, b) => a.localeCompare(b)),
    [rows],
  );
  const filteredRows = useMemo(() => rows.filter((row) => {
    if (Number.isNaN(row.date.getTime())) return false;
    if (dateFrom && row.date < new Date(`${dateFrom}T00:00:00`)) return false;
    if (dateTo && row.date > new Date(`${dateTo}T23:59:59.999`)) return false;
    if (minAmount !== "" && row.amount < Number(minAmount)) return false;
    if (maxAmount !== "" && row.amount > Number(maxAmount)) return false;
    if (deliveryStatus !== "All" && row.deliveryStatus !== deliveryStatus) return false;
    return true;
  }), [rows, dateFrom, dateTo, minAmount, maxAmount, deliveryStatus]);
  const totalAmount = filteredRows.reduce((total, row) => total + row.amount, 0);

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/60 p-3 sm:p-6">
      <style>{`
        @page { size: landscape; margin: 12mm; }
        @media print {
          body * { visibility: hidden !important; }
          .order-report-print, .order-report-print * { visibility: visible !important; }
          .order-report-print { position: absolute !important; inset: 0 !important; width: 100% !important; max-width: none !important; max-height: none !important; overflow: visible !important; border: 0 !important; box-shadow: none !important; }
          .order-report-screen-only { display: none !important; }
          .order-report-table { min-width: 0 !important; font-size: 9pt !important; }
          .order-report-table th, .order-report-table td { padding: 5px !important; }
          .order-report-table thead { display: table-header-group; }
          .order-report-table tr { break-inside: avoid; }
        }
      `}</style>
      <section className="order-report-print flex max-h-[92vh] w-full max-w-7xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl">
        <header className="order-report-screen-only flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-lg font-bold text-slate-900">{title}</h2>
            <p className="mt-1 text-xs text-slate-500">Filter the complete matching order set, then print or save as PDF.</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg px-3 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-100">Close</button>
        </header>

        <div className="order-report-screen-only grid grid-cols-2 gap-3 border-b border-slate-200 bg-slate-50 p-4 md:grid-cols-5">
          <label className="text-xs font-semibold text-slate-700">From
            <input type="date" value={dateFrom} max={dateTo || undefined} onChange={(event) => setDateFrom(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-normal" />
          </label>
          <label className="text-xs font-semibold text-slate-700">To
            <input type="date" value={dateTo} min={dateFrom || undefined} onChange={(event) => setDateTo(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-normal" />
          </label>
          <label className="text-xs font-semibold text-slate-700">Minimum amount
            <input type="number" min="0" step="0.01" value={minAmount} onChange={(event) => setMinAmount(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-normal" />
          </label>
          <label className="text-xs font-semibold text-slate-700">Maximum amount
            <input type="number" min="0" step="0.01" value={maxAmount} onChange={(event) => setMaxAmount(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-normal" />
          </label>
          <label className="col-span-2 text-xs font-semibold text-slate-700 md:col-span-1">Delivery status
            <select value={deliveryStatus} onChange={(event) => setDeliveryStatus(event.target.value)} className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 font-normal">
              <option value="All">All statuses</option>
              {deliveryStatuses.map((status) => <option key={status} value={status}>{status}</option>)}
            </select>
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3 text-sm">
          <div className="text-slate-600">
            <strong className="text-slate-900">{filteredRows.length}</strong> orders
            <span className="mx-2 text-slate-300">|</span>
            Total: <strong className="text-slate-900">{currency}{totalAmount.toLocaleString()}</strong>
          </div>
          <button type="button" onClick={() => window.print()} disabled={!filteredRows.length} className="order-report-screen-only rounded-lg bg-emerald-700 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50">
            Print report
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto p-5">
          <div className="mb-4">
            <h1 className="text-xl font-bold text-slate-900">{title}</h1>
            <p className="mt-1 text-xs text-slate-500">
              Generated {new Date().toLocaleString()} · {filteredRows.length} orders · Total {currency}{totalAmount.toLocaleString()}
              {(dateFrom || dateTo) && ` · Date: ${dateFrom || "Any"} to ${dateTo || "Any"}`}
              {(minAmount !== "" || maxAmount !== "") && ` · Amount: ${minAmount || "0"} to ${maxAmount || "Any"}`}
              {deliveryStatus !== "All" && ` · Delivery: ${deliveryStatus}`}
            </p>
          </div>
          <table className="order-report-table w-full min-w-[1000px] border-collapse text-left text-xs">
            <thead>
              <tr className="bg-slate-100 text-[10px] uppercase tracking-wide text-slate-600">
                {["Order", "Date", "Customer", "Phone", "Destination", "Items", "Amount", "Delivery status", "Payment"].map((heading) => (
                  <th key={heading} className="border border-slate-300 px-2 py-2">{heading}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filteredRows.map((row) => (
                <tr key={row.id || `${row.reference}-${row.date.getTime()}`} className="break-inside-avoid">
                  <td className="border border-slate-300 px-2 py-2 font-mono">{row.reference}</td>
                  <td className="border border-slate-300 px-2 py-2">{formatDate(row.date)}</td>
                  <td className="border border-slate-300 px-2 py-2">{row.customerName}</td>
                  <td className="border border-slate-300 px-2 py-2">{row.phone}</td>
                  <td className="border border-slate-300 px-2 py-2">{row.destination}</td>
                  <td className="border border-slate-300 px-2 py-2">{row.products}</td>
                  <td className="border border-slate-300 px-2 py-2 text-right">{currency}{row.amount.toLocaleString()}</td>
                  <td className="border border-slate-300 px-2 py-2">{row.deliveryStatus}</td>
                  <td className="border border-slate-300 px-2 py-2">{row.paymentStatus}</td>
                </tr>
              ))}
              {!filteredRows.length && (
                <tr><td colSpan={9} className="border border-slate-300 px-4 py-8 text-center text-slate-500">No orders match these report filters.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};

export default OrderReportModal;
