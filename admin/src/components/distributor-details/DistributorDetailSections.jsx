/* eslint-disable react/prop-types */
import { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { backendUrl, currency } from "../../App";
import { toast } from "react-toastify";
import Pagination from "../Pagination";
import {
  compareDecimalStrings,
  formatNprAmount,
  maxZeroDecimalString,
  minDecimalStrings,
  subtractDecimalStrings,
} from "../../utils/decimalDisplay";

const pageLimit = 10;
const emptyQuery = {};
const amountText = (value) => `${currency}${formatNprAmount(value ?? "0")}`;
const absoluteDecimalString = (value) => {
  const amount = String(value ?? "0");
  return amount.startsWith("-") ? amount.slice(1) : amount;
};
const dateText = (value) => (value ? new Date(value).toLocaleString() : "—");
const getFileDigest = async (file) => {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};
const returnDispositionOptions = [
  ["RESTOCK_REVIEW", "Restock review"],
  ["REPAIR_REVIEW", "Repair review"],
  ["SALE_REVIEW", "Sale review"],
  ["DONATION_REVIEW", "Donation review"],
  ["DISPOSAL_REVIEW", "Disposal review"],
  ["UNRESOLVED", "Unresolved"],
];
const collectedForReturnLine = (stockReturn, returnLineId) => (stockReturn.collections || [])
  .flatMap((collection) => collection.lines || [])
  .filter((line) => line.stockReturnLineId === returnLineId)
  .reduce((total, line) => total + Number(line.collectedQuantity || 0), 0);
const remainingApprovedReturnQuantity = (stockReturn, line) =>
  Math.max(0, Number(line.approvedQuantity || 0) - collectedForReturnLine(stockReturn, line.id));
const receiptQuantity = (line, field) => (line.shipmentLines || [])
  .flatMap((shipmentLine) => shipmentLine.receiptLines || [])
  .reduce((total, receiptLine) => total + Number(receiptLine[field] || 0), 0);
const listText = (value) => (Array.isArray(value) ? value.map((item) => {
  const name = item.product?.name || item.name || item.productName || item.productId || "Item";
  const variant = [item.size, item.color].filter(Boolean).join(" / ");
  const quantity = item.quantity || item.qty;
  return `${name}${variant ? ` · ${variant}` : ""}${quantity ? ` × ${quantity}` : ""}`;
}).join(", ") : "—");
const saleItemText = (item) => {
  const name = item.name || item.product?.name || item.productName || item.productId || "Item";
  const variant = [item.size, item.color].filter(Boolean).join(" / ");
  const quantity = Number(item.quantity || item.qty || 0);
  const price = item.price ?? item.unitPrice;
  const lineTotal = item.lineTotal ?? (Number(price || 0) * quantity);
  return `${name}${variant ? ` · ${variant}` : ""} · ${quantity} × ${amountText(price)} · line ${amountText(lineTotal)}`;
};
const cashEventHistory = (events) => (
  events?.length ? (
    <details className="mt-2 rounded-lg border border-slate-200 bg-white p-2">
      <summary className="cursor-pointer text-[10px] font-bold text-slate-700">Cash / refund events ({events.length})</summary>
      <div className="mt-2 space-y-1.5">
        {events.map((event) => (
          <div key={event.id} className="border-t border-slate-100 pt-1.5 text-[10px] text-slate-600">
            <p className="font-semibold text-slate-800">
              {event.eventType?.replaceAll("_", " ")} · {amountText(event.amount)} ·{" "}
              {event.eventType === "HUB_SALE_CUSTOMER_TENDER" ? "DISTRIBUTOR_REPORTED" : event.status}
            </p>
            <p>{event.paymentMethod || "Method not recorded"}{event.externalReference ? ` · Ref ${event.externalReference}` : ""} · {dateText(event.occurredAt)}</p>
            {event.expectedAmount != null && <p>Expected {amountText(event.expectedAmount)}</p>}
            {event.notes && <p>{event.notes}</p>}
          </div>
        ))}
      </div>
    </details>
  ) : null
);
const hubSaleTenderSummary = (events = []) => {
  const tender = events?.find((event) => event.eventType === "HUB_SALE_CUSTOMER_TENDER");
  return tender
    ? `${amountText(tender.amount)} reported by distributor (${tender.paymentMethod || "method not recorded"})`
    : "not recorded";
};
const billIssueLabel = (invoice) => {
  const billType = invoice.documentType === "VAT_TAX_INVOICE" ? "VAT bill" : "PAN bill";
  if (invoice.status === "PAPER_ISSUED") return `Physical ${billType} issued`;
  if (invoice.status === "ELECTRONIC_ISSUED") return `Electronic ${billType} issued`;
  if (invoice.status === "ELECTRONIC_PENDING") return `Electronic ${billType} pending IRD acknowledgement`;
  if (invoice.status === "NO_PHYSICAL_COPY") return "No statutory bill selected";
  if (invoice.status === "INTERNAL_ONLY") return "Internal record only";
  return "Not issued";
};
const workflowHistory = (events, ncmStatusHistory = [], ncmAttempts = []) => {
  const hasHistory = events?.length || ncmStatusHistory?.length || ncmAttempts?.length;
  if (!hasHistory) return null;
  return (
    <details className="mt-2 rounded-lg border border-slate-200 bg-white p-2">
      <summary className="cursor-pointer text-[10px] font-bold text-slate-700">Workflow history ({(events?.length || 0) + (ncmStatusHistory?.length || 0) + (ncmAttempts?.length || 0)})</summary>
      <div className="mt-2 space-y-2">
        {(events || []).map((event) => (
          <div key={`event-${event.id}`} className="border-t border-slate-100 pt-1.5 text-[10px] text-slate-600">
            <p className="font-semibold text-slate-800">{event.eventType || event.action} · {event.fromStatus || "—"} → {event.toStatus || "—"} · {dateText(event.occurredAt || event.createdAt)}</p>
            {event.actorRole && <p>Recorded by {event.actorRole}{event.actorId ? ` · ${event.actorId}` : ""}</p>}
            {event.reason && <p>{event.reason}</p>}
            {event.metadata && <pre className="mt-1 whitespace-pre-wrap break-words text-[9px]">{JSON.stringify(event.metadata, null, 2)}</pre>}
          </div>
        ))}
        {(ncmStatusHistory || []).map((event) => (
          <div key={`ncm-${event.id}`} className="border-t border-slate-100 pt-1.5 text-[10px] text-slate-600">
            <p className="font-semibold text-slate-800">NCM {event.leg} · {event.status || event.event || "Status unavailable"} · waybill {event.ncmOrderId}</p>
            <p>{event.source} · {dateText(event.occurredAt)}</p>
          </div>
        ))}
        {(ncmAttempts || []).map((attempt) => (
          <div key={`attempt-${attempt.id}`} className="border-t border-slate-100 pt-1.5 text-[10px] text-slate-600">
            <p className="font-semibold text-slate-800">NCM {attempt.operation?.replaceAll("_", " ")} · attempt {attempt.attemptNumber} · {attempt.result}</p>
            <p>{dateText(attempt.startedAt)}{attempt.httpStatus ? ` · HTTP ${attempt.httpStatus}` : ""}</p>
            {attempt.errorMessage && <p className="text-rose-700">{attempt.errorCode ? `${attempt.errorCode}: ` : ""}{attempt.errorMessage}</p>}
          </div>
        ))}
      </div>
    </details>
  );
};

const stockReturnAuditCsv = ({ stockReturn, carryingExpenses = [] }) => {
  const headers = [
    "Record type",
    "Stock return ID",
    "Record ID",
    "Timestamp",
    "Actor account ID",
    "Status or action",
    "Product",
    "Size",
    "Color",
    "Quantity",
    "Secondary quantity",
    "Amount NPR",
    "Details",
    "Evidence",
  ];
  const rows = [];
  const addRow = (values) => rows.push(headers.map((_, index) => values[index] ?? ""));
  const productDetails = (line) => ({
    product: line.productNameSnapshot || "",
    size: line.sizeSnapshot || "",
    color: line.colorSnapshot || "",
  });
  const jsonCell = (value) => value == null ? "" : JSON.stringify(value);

  addRow([
    "RETURN",
    stockReturn.id,
    stockReturn.id,
    stockReturn.createdAt,
    stockReturn.createdByAccountId,
    stockReturn.status,
    "",
    "",
    "",
    "",
    "",
    "",
    stockReturn.reason,
    "",
  ]);
  for (const line of stockReturn.lines || []) {
    const product = productDetails(line);
    addRow([
      "RETURN_LINE",
      stockReturn.id,
      line.id,
      line.createdAt,
      "",
      "",
      product.product,
      product.size,
      product.color,
      line.requestedQuantity,
      line.approvedQuantity,
      line.layerCogsAmount,
      `held=${line.heldQuantity}; costed=${line.costedQuantity}; uncosted=${line.uncostedQuantity}`,
      "",
    ]);
  }
  for (const collection of stockReturn.collections || []) {
    addRow([
      "COLLECTION",
      stockReturn.id,
      collection.id,
      collection.collectedAt,
      collection.collectedByAccountId,
      collection.status,
      "",
      "",
      "",
      "",
      "",
      "",
      `carrier=${collection.carrier || ""}; tracking=${collection.trackingReference || ""}; collection notes=${collection.collectionNotes || ""}; receipt notes=${collection.receiptNotes || ""}`,
      jsonCell(collection.handoverEvidence),
    ]);
    if (collection.receivedAt || collection.receivedByAccountId) {
      addRow([
        "WAREHOUSE_RECEIPT",
        stockReturn.id,
        collection.id,
        collection.receivedAt,
        collection.receivedByAccountId,
        collection.status,
        "",
        "",
        "",
        "",
        "",
        "",
        collection.receiptNotes,
        "",
      ]);
    }
    for (const line of collection.lines || []) {
      const product = productDetails(line.stockReturnLine || {});
      addRow([
        "COLLECTION_LINE",
        stockReturn.id,
        line.id,
        line.createdAt,
        "",
        "",
        product.product,
        product.size,
        product.color,
        line.collectedQuantity,
        Number(line.receivedGoodQuantity || 0) + Number(line.receivedDamagedQuantity || 0),
        "",
        `good=${line.receivedGoodQuantity}; damaged=${line.receivedDamagedQuantity}; missing=${line.missingQuantity}; damage type=${line.damageType || ""}; notes=${line.receiptNotes || ""}`,
        jsonCell(line.evidence),
      ]);
      for (const discrepancy of line.discrepancies || []) {
        addRow([
          "DISCREPANCY",
          stockReturn.id,
          discrepancy.id,
          discrepancy.createdAt,
          discrepancy.reportedBy,
          discrepancy.status,
          product.product,
          product.size,
          product.color,
          discrepancy.quantity,
          discrepancy.discrepancyType,
          discrepancy.platformLossAmount,
          `custody=${discrepancy.custodyStage || ""}; responsible=${discrepancy.financialResponsibleParty}; details=${discrepancy.details || ""}; resolution=${discrepancy.resolution || ""}`,
          jsonCell(discrepancy.evidence),
        ]);
        for (const review of discrepancy.investigationReviews || []) {
          addRow([
            "DISCREPANCY_INVESTIGATION",
            stockReturn.id,
            review.id,
            review.createdAt,
            review.reviewedBy,
            "INVESTIGATION_NOTE",
            product.product,
            product.size,
            product.color,
            discrepancy.quantity,
            discrepancy.discrepancyType,
            "",
            review.notes,
            jsonCell(review.evidence),
          ]);
        }
      }
    }
    if (collection.inspection) {
      const inspection = collection.inspection;
      addRow([
        "INSPECTION",
        stockReturn.id,
        inspection.id,
        inspection.inspectedAt,
        inspection.inspectedByAccountId,
        "RECORDED",
        "",
        "",
        "",
        "",
        "",
        "",
        inspection.notes,
        "",
      ]);
      for (const line of inspection.lines || []) {
        const collectionLine = collection.lines.find(({ id }) => id === line.collectionLineId);
        const product = productDetails(collectionLine?.stockReturnLine || {});
        addRow([
          "INSPECTION_LINE",
          stockReturn.id,
          line.id,
          line.createdAt,
          inspection.inspectedByAccountId,
          line.recommendedDisposition,
          product.product,
          product.size,
          product.color,
          line.quantity,
          "",
          "",
          line.conditionNotes,
          jsonCell(line.evidence),
        ]);
      }
    }
  }
  for (const event of stockReturn.events || []) {
    addRow([
      "EVENT",
      stockReturn.id,
      event.id,
      event.createdAt,
      event.actorAccountId,
      `${event.action}: ${event.fromStatus || ""} -> ${event.toStatus || ""}`,
      "",
      "",
      "",
      "",
      "",
      "",
      `${event.notes || ""}${event.metadata ? `; metadata=${jsonCell(event.metadata)}` : ""}`,
      "",
    ]);
  }
  for (const expense of carryingExpenses) {
    addRow([
      "CARRYING_EXPENSE",
      stockReturn.id,
      expense.id,
      expense.date,
      "",
      "OUTFLOW / EXPENSE",
      "",
      "",
      "",
      "",
      "",
      expense.amount,
      `${expense.partyName || ""}; invoice=${expense.invoiceNumber || ""}; ${expense.description || ""}`,
      "",
    ]);
  }
  const csvCell = (value) => {
    let text = String(value ?? "");
    if (/^[\t\r ]*[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll("\"", "\"\"")}"`;
  };
  return [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
};

const RecordList = ({ endpoint, responseKey, token, queryParams = emptyQuery, renderRecord, emptyMessage }) => {
  const [records, setRecords] = useState([]);
  const [pagination, setPagination] = useState(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState("");
  const queryString = JSON.stringify(queryParams);

  useEffect(() => {
    let active = true;
    const load = async () => {
      setLoading(true);
      setErrorMessage("");
      try {
        const response = await axios.get(endpoint, {
          params: { ...JSON.parse(queryString), page, limit: pageLimit },
          headers: { token },
        });
        if (!response.data?.success) throw new Error(response.data?.message || "Unable to load this history.");
        if (!active) return;
        setRecords(response.data[responseKey] || []);
        setPagination(response.data.pagination || null);
      } catch (error) {
        if (!active) return;
        console.error(error);
        const message = error.response?.data?.message || error.message || "Unable to load this history.";
        setErrorMessage(message);
        setRecords([]);
        setPagination(null);
        toast.error(message);
      } finally {
        if (active) setLoading(false);
      }
    };
    load();
    return () => { active = false; };
  }, [endpoint, page, queryString, responseKey, token]);

  return (
    <section className="rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="border-b border-slate-100 px-5 py-4">
        <h2 className="font-bold text-slate-900">History</h2>
        <p className="mt-0.5 text-xs text-slate-500">Records are loaded on demand and paginated.</p>
      </div>
      {loading ? (
        <p className="px-5 py-12 text-center text-sm text-slate-500">Loading…</p>
      ) : errorMessage ? (
        <p className="px-5 py-12 text-center text-sm text-rose-600">{errorMessage}</p>
      ) : records.length === 0 ? (
        <p className="px-5 py-12 text-center text-sm text-slate-500">{emptyMessage}</p>
      ) : (
        <div className="divide-y divide-slate-100">
          {records.map((record) => (
            <article key={record.id} className="px-5 py-4">{renderRecord(record)}</article>
          ))}
        </div>
      )}
      {pagination && pagination.total > 0 && (
        <div className="border-t border-slate-100 px-5">
          <Pagination page={pagination.page} totalPages={pagination.totalPages} total={pagination.total} limit={pagination.limit} onPageChange={setPage} loading={loading} />
        </div>
      )}
    </section>
  );
};

export const DistributorInventorySection = ({ distributorId, token, canManageStockReturns = false }) => {
  const [inventory, setInventory] = useState([]);
  const [totals, setTotals] = useState(null);
  const [pagination, setPagination] = useState(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [stockReturns, setStockReturns] = useState([]);
  const [stockReturnsLoading, setStockReturnsLoading] = useState(true);
  const [returnReason, setReturnReason] = useState("");
  const [returnQuantities, setReturnQuantities] = useState({});
  const [approvalQuantities, setApprovalQuantities] = useState({});
  const [reviewNotes, setReviewNotes] = useState({});
  const [collectionDrafts, setCollectionDrafts] = useState({});
  const [receiptDrafts, setReceiptDrafts] = useState({});
  const [inspectionDrafts, setInspectionDrafts] = useState({});
  const [dispositionDrafts, setDispositionDrafts] = useState({});
  const [discrepancyReviewDrafts, setDiscrepancyReviewDrafts] = useState({});
  const [savingReturn, setSavingReturn] = useState(false);
  const [savingReviewId, setSavingReviewId] = useState("");
  const [savingCollectionId, setSavingCollectionId] = useState("");
  const [savingReceiptId, setSavingReceiptId] = useState("");
  const [savingInspectionId, setSavingInspectionId] = useState("");
  const [savingDispositionId, setSavingDispositionId] = useState("");
  const [savingDiscrepancyReviewId, setSavingDiscrepancyReviewId] = useState("");
  const [exportingAuditReportId, setExportingAuditReportId] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const endpoint = `${backendUrl}/api/admin/distributors/${distributorId}/inventory`;
  const returnsEndpoint = `${backendUrl}/api/admin/distributors/${distributorId}/stock-returns`;

  const exportStockReturnAuditReport = async (stockReturnId) => {
    setExportingAuditReportId(stockReturnId);
    try {
      const response = await axios.get(`${returnsEndpoint}/${stockReturnId}/audit-report`, {
        headers: { token },
      });
      if (!response.data?.success) {
        throw new Error(response.data?.message || "Unable to load the stock-return audit report.");
      }
      const csv = `\uFEFF${stockReturnAuditCsv(response.data)}`;
      const blobUrl = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = `stock-return-${stockReturnId.replace(/[^A-Za-z0-9._-]/g, "")}-audit.csv`;
      link.click();
      URL.revokeObjectURL(blobUrl);
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to export the stock-return audit report.");
    } finally {
      setExportingAuditReportId("");
    }
  };

  useEffect(() => {
    let active = true;
    const load = async () => {
      setLoading(true);
      try {
        const response = await axios.get(endpoint, { params: { page, limit: pageLimit }, headers: { token } });
        if (!response.data?.success) throw new Error(response.data?.message || "Unable to load distributor inventory.");
        if (!active) return;
        setInventory(response.data.inventory || []);
        setTotals(response.data.totals || null);
        setPagination(response.data.pagination || null);
      } catch (error) {
        if (!active) return;
        console.error(error);
        toast.error(error.response?.data?.message || error.message || "Unable to load distributor inventory.");
        setInventory([]);
        setTotals(null);
        setPagination(null);
      } finally {
        if (active) setLoading(false);
      }
    };
    load();
    return () => { active = false; };
  }, [endpoint, page, token, refreshKey]);

  useEffect(() => {
    let active = true;
    const loadReturns = async () => {
      setStockReturnsLoading(true);
      try {
        const response = await axios.get(returnsEndpoint, {
          params: { limit: 10 },
          headers: { token },
        });
        if (!response.data?.success) throw new Error(response.data?.message || "Unable to load stock return history.");
        if (active) setStockReturns(response.data.stockReturns || []);
      } catch (error) {
        if (!active) return;
        console.error(error);
        toast.error(error.response?.data?.message || error.message || "Unable to load stock return history.");
        setStockReturns([]);
      } finally {
        if (active) setStockReturnsLoading(false);
      }
    };
    loadReturns();
    return () => { active = false; };
  }, [returnsEndpoint, token, refreshKey]);

  const createReturn = async (event) => {
    event.preventDefault();
    const lines = inventory
      .filter((item) => Number(returnQuantities[item.inventorySkuId] || 0) > 0)
      .map((item) => ({
        inventorySkuId: item.inventorySkuId,
        requestedQuantity: Number(returnQuantities[item.inventorySkuId]),
      }));
    if (!lines.length) {
      toast.error("Enter a return quantity for at least one SKU.");
      return;
    }
    setSavingReturn(true);
    try {
      const response = await axios.post(
        returnsEndpoint,
        { reason: returnReason, lines },
        { headers: { token, "Idempotency-Key": globalThis.crypto.randomUUID() } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to create the return request.");
      toast.success("Stock return request submitted for approval.");
      setReturnReason("");
      setReturnQuantities({});
      setRefreshKey((current) => current + 1);
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to create the return request.");
    } finally {
      setSavingReturn(false);
    }
  };

  const reviewReturn = async (stockReturn, decision) => {
    setSavingReviewId(stockReturn.id);
    try {
      const response = await axios.patch(
        `${returnsEndpoint}/${stockReturn.id}/review`,
        {
          decision,
          notes: reviewNotes[stockReturn.id] || "",
          ...(decision === "APPROVE" ? {
            lines: stockReturn.lines.map((line) => ({
              lineId: line.id,
              approvedQuantity: Number(approvalQuantities[`${stockReturn.id}:${line.id}`] ?? line.requestedQuantity),
            })),
          } : {}),
        },
        { headers: { token } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to review the return request.");
      toast.success(decision === "APPROVE" ? "Approved stock moved to distributor return hold." : "Stock return request rejected.");
      setRefreshKey((current) => current + 1);
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to review the return request.");
    } finally {
      setSavingReviewId("");
    }
  };

  const createCollection = async (stockReturn) => {
    const draft = collectionDrafts[stockReturn.id] || {};
    const lines = stockReturn.lines.map((line) => {
      const alreadyCollected = (stockReturn.collections || []).flatMap((collection) => collection.lines || [])
        .filter((collectionLine) => collectionLine.stockReturnLineId === line.id)
        .reduce((sum, collectionLine) => sum + Number(collectionLine.collectedQuantity), 0);
      const remaining = Math.max(0, Number(line.approvedQuantity || 0) - alreadyCollected);
      return {
        stockReturnLineId: line.id,
        collectedQuantity: Number(draft.quantities?.[line.id] ?? remaining),
      };
    }).filter((line) => line.collectedQuantity > 0);
    if (!lines.length) {
      toast.error("Enter a collection quantity for at least one approved SKU.");
      return;
    }
    setSavingCollectionId(stockReturn.id);
    try {
      const response = await axios.post(
        `${returnsEndpoint}/${stockReturn.id}/collections`,
        {
          carrier: draft.carrier || "",
          trackingReference: draft.trackingReference || "",
          handoverEvidence: String(draft.handoverEvidence || "").split(",").map((url) => url.trim()).filter(Boolean),
          notes: draft.notes || "",
          lines,
        },
        { headers: { token, "Idempotency-Key": globalThis.crypto.randomUUID() } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to record stock collection.");
      toast.success("Collection recorded and stock moved to transit.");
      setRefreshKey((current) => current + 1);
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to record stock collection.");
    } finally {
      setSavingCollectionId("");
    }
  };

  const recordCollectionReceipt = async (stockReturn, collection) => {
    const draft = receiptDrafts[collection.id] || {};
    const lines = collection.lines.map((line) => {
      const lineDraft = draft.lines?.[line.id] || {};
      return {
        collectionLineId: line.id,
        receivedGoodQuantity: Number(lineDraft.receivedGoodQuantity ?? line.collectedQuantity),
        receivedDamagedQuantity: Number(lineDraft.receivedDamagedQuantity || 0),
        missingQuantity: Number(lineDraft.missingQuantity || 0),
        damageType: lineDraft.damageType || null,
        evidence: String(lineDraft.evidence || "").split(",").map((url) => url.trim()).filter(Boolean),
        receiptNotes: lineDraft.receiptNotes || "",
      };
    });
    setSavingReceiptId(collection.id);
    try {
      const response = await axios.post(
        `${returnsEndpoint}/${stockReturn.id}/collections/${collection.id}/receipt`,
        { notes: draft.notes || "", lines },
        { headers: { token, "Idempotency-Key": globalThis.crypto.randomUUID() } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to record warehouse receipt.");
      toast.success("Receipt recorded; stock remains in return quarantine.");
      setRefreshKey((current) => current + 1);
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to record warehouse receipt.");
    } finally {
      setSavingReceiptId("");
    }
  };

  const recordCollectionInspection = async (stockReturn, collection) => {
    const draft = inspectionDrafts[collection.id] || {};
    const lines = collection.lines.flatMap((line) => {
      const receivedQuantity = Number(line.receivedGoodQuantity || 0) + Number(line.receivedDamagedQuantity || 0);
      if (!receivedQuantity) return [];
      const lineDraft = draft.lines?.[line.id] || {};
      return returnDispositionOptions.flatMap(([recommendedDisposition]) => {
        const quantity = Number(lineDraft.quantities?.[recommendedDisposition] || 0);
        return quantity > 0 ? [{
          collectionLineId: line.id,
          recommendedDisposition,
          quantity,
          conditionNotes: lineDraft.conditionNotes || "",
          evidence: String(lineDraft.evidence || "").split(",").map((url) => url.trim()).filter(Boolean),
        }] : [];
      });
    });
    if (!lines.length) {
      toast.error("Enter inspected quantities and a proposed review route.");
      return;
    }
    setSavingInspectionId(collection.id);
    try {
      const response = await axios.post(
        `${returnsEndpoint}/${stockReturn.id}/collections/${collection.id}/inspection`,
        { notes: draft.notes || "", lines },
        { headers: { token, "Idempotency-Key": globalThis.crypto.randomUUID() } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to record warehouse inspection.");
      toast.success("Inspection recommendation recorded; stock remains quarantined.");
      setRefreshKey((current) => current + 1);
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to record warehouse inspection.");
    } finally {
      setSavingInspectionId("");
    }
  };

  const applyCollectionDisposition = async (stockReturn, collection) => {
    const inspection = collection.inspection;
    const lines = (inspection?.lines || []).map((line) => ({
      inspectionLineId: line.id,
      finalDisposition: dispositionDrafts[inspection.id]?.[line.id] ||
        (line.recommendedDisposition === "RESTOCK_REVIEW" ? "RESTOCKED" : "REMAIN_QUARANTINED"),
    }));
    setSavingDispositionId(inspection.id);
    try {
      const response = await axios.post(
        `${returnsEndpoint}/${stockReturn.id}/collections/${collection.id}/disposition`,
        { lines },
        { headers: { token, "Idempotency-Key": globalThis.crypto.randomUUID() } },
      );
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to apply return disposition.");
      toast.success("Final disposition recorded; eligible goods were moved out of quarantine.");
      setRefreshKey((current) => current + 1);
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to apply return disposition.");
    } finally {
      setSavingDispositionId("");
    }
  };

  const recordDiscrepancyInvestigation = async (stockReturn, discrepancy) => {
    const draft = discrepancyReviewDrafts[discrepancy.id] || {};
    const evidence = String(draft.evidence || "").split(",").map((url) => url.trim()).filter(Boolean);
    setSavingDiscrepancyReviewId(discrepancy.id);
    try {
      const response = await axios.post(
        `${returnsEndpoint}/${stockReturn.id}/discrepancies/${discrepancy.id}/reviews`,
        { notes: draft.notes || "", evidence },
        { headers: { token, "Idempotency-Key": globalThis.crypto.randomUUID() } },
      );
      if (!response.data?.success) {
        throw new Error(response.data?.message || "Unable to record the discrepancy investigation.");
      }
      toast.success("Investigation note recorded; discrepancy remains open.");
      setDiscrepancyReviewDrafts((current) => ({ ...current, [discrepancy.id]: { notes: "", evidence: "" } }));
      setRefreshKey((current) => current + 1);
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to record the discrepancy investigation.");
    } finally {
      setSavingDiscrepancyReviewId("");
    }
  };

  const updateCollectionDraft = (returnId, patch) => setCollectionDrafts((current) => ({
    ...current,
    [returnId]: { ...current[returnId], ...patch },
  }));
  const updateCollectionQuantity = (returnId, lineId, value) => setCollectionDrafts((current) => ({
    ...current,
    [returnId]: {
      ...current[returnId],
      quantities: { ...current[returnId]?.quantities, [lineId]: value },
    },
  }));
  const updateReceiptDraft = (collectionId, patch) => setReceiptDrafts((current) => ({
    ...current,
    [collectionId]: { ...current[collectionId], ...patch },
  }));
  const updateReceiptLine = (collectionId, lineId, patch) => setReceiptDrafts((current) => ({
    ...current,
    [collectionId]: {
      ...current[collectionId],
      lines: {
        ...current[collectionId]?.lines,
        [lineId]: { ...current[collectionId]?.lines?.[lineId], ...patch },
      },
    },
  }));
  const updateInspectionDraft = (collectionId, patch) => setInspectionDrafts((current) => ({
    ...current,
    [collectionId]: { ...current[collectionId], ...patch },
  }));
  const updateInspectionLine = (collectionId, lineId, patch) => setInspectionDrafts((current) => ({
    ...current,
    [collectionId]: {
      ...current[collectionId],
      lines: {
        ...current[collectionId]?.lines,
        [lineId]: { ...current[collectionId]?.lines?.[lineId], ...patch },
      },
    },
  }));
  const updateInspectionQuantity = (collectionId, lineId, disposition, value, receivedQuantity) => setInspectionDrafts((current) => {
    const existingQuantities = current[collectionId]?.lines?.[lineId]?.quantities || {};
    const quantities = Object.fromEntries(returnDispositionOptions.map(([key]) => [key, Number(existingQuantities[key] || 0)]));
    if (existingQuantities[disposition] === undefined && !Object.values(existingQuantities).some((quantity) => Number(quantity) > 0)) {
      quantities.UNRESOLVED = receivedQuantity;
    }
    quantities[disposition] = value;
    return {
      ...current,
      [collectionId]: {
        ...current[collectionId],
        lines: {
          ...current[collectionId]?.lines,
          [lineId]: { ...current[collectionId]?.lines?.[lineId], quantities },
        },
      },
    };
  });

  return (
    <section className="space-y-4">
      <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
        <p className="font-bold">Operational return control only</p>
        <p className="mt-1 text-xs leading-5">
          Approval removes units from sellable distributor stock and holds them at the distributor. This phase records cost-layer traces for review only; it does not post an impairment, donation, disposal, or general-ledger entry.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {[
          ["Units on hand", totals?.unitsOnHand ?? "—"],
          ["Available units", totals?.availableUnits ?? "—"],
          ["Defective pieces in hub", totals?.defectivePieces ?? "—"],
          ["Retail value estimate", totals ? amountText(totals.estimatedRetailValue) : "—"],
          ["Cost value estimate", totals ? amountText(totals.estimatedCostValue) : "—"],
        ].map(([label, value]) => (
          <div key={label} className="rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">{label}</p>
            <p className="mt-1 text-lg font-black text-slate-900">{value}</p>
          </div>
        ))}
      </div>
      <p className="text-xs text-slate-500">
        Defective count is current on-hand stock in active, platform-owned DAMAGED locations; items awaiting return or exchange inspection are not included.
      </p>
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="border-b border-slate-100 px-5 py-4">
          <h2 className="font-bold text-slate-900">Current inventory</h2>
          <p className="mt-0.5 text-xs text-slate-500">Value estimates use current product retail and cost prices, not historical cost layers.</p>
        </div>
        {canManageStockReturns && <form onSubmit={createReturn} className="grid gap-3 border-b border-slate-100 bg-slate-50 p-5 md:grid-cols-[minmax(0,1fr)_minmax(260px,1fr)_auto] md:items-end">
          <label className="text-xs font-semibold text-slate-600">
            Return reason
            <textarea rows={2} value={returnReason} onChange={(event) => setReturnReason(event.target.value)} maxLength={2000} required minLength={5} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" placeholder="Reason for collecting this stock" />
          </label>
          <p className="text-xs leading-5 text-slate-600">Choose quantities in the table below. Requests are checked again at approval because distributor stock may change before review.</p>
          <button type="submit" disabled={savingReturn || loading || !inventory.length} className="rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-bold text-white disabled:opacity-50">
            {savingReturn ? "Submitting…" : "Request stock return"}
          </button>
        </form>}
        {loading ? <p className="px-5 py-12 text-center text-sm text-slate-500">Loading inventory…</p> : inventory.length === 0 ? (
          <p className="px-5 py-12 text-center text-sm text-slate-500">No active distributor stock is recorded.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-left text-sm">
              <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <tr><th className="px-5 py-3">Product / SKU</th><th className="px-5 py-3">On hand</th><th className="px-5 py-3">Reserved</th><th className="px-5 py-3">Available</th><th className="px-5 py-3">Retail estimate</th><th className="px-5 py-3">Cost estimate</th>{canManageStockReturns && <th className="px-5 py-3">Return request</th>}</tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {inventory.map((item) => (
                  <tr key={item.inventorySkuId}>
                    <td className="px-5 py-3"><p className="font-semibold text-slate-900">{item.productName}</p><p className="text-xs text-slate-500">{item.size} · {item.color}</p></td>
                    <td className="px-5 py-3">{item.quantity}</td><td className="px-5 py-3">{item.reservedQty}</td><td className="px-5 py-3 font-bold">{item.availableQty}</td>
                    <td className="px-5 py-3">{amountText(item.estimatedRetailValue)}</td><td className="px-5 py-3">{amountText(item.estimatedCostValue)}</td>
                    {canManageStockReturns && <td className="px-5 py-3"><input type="number" min="0" max={item.availableQty} step="1" value={returnQuantities[item.inventorySkuId] || ""} onChange={(event) => setReturnQuantities((current) => ({ ...current, [item.inventorySkuId]: event.target.value }))} className="w-24 rounded-md border border-slate-300 px-2 py-1.5" aria-label={`Return quantity for ${item.productName} ${item.size} ${item.color}`} /></td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pagination && pagination.total > 0 && <div className="border-t border-slate-100 px-5"><Pagination page={pagination.page} totalPages={pagination.totalPages} total={pagination.total} limit={pagination.limit} onPageChange={setPage} loading={loading} /></div>}
      </div>
      <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="border-b border-slate-100 px-5 py-4">
          <h2 className="font-bold text-slate-900">Distributor stock return authorizations</h2>
          <p className="mt-1 text-xs text-slate-500">Inventory remains platform-owned; approval, collection, and receipt track custody only. Received units stay quarantined, and no new inventory value or accounting disposition is posted here.</p>
        </div>
        {stockReturnsLoading ? <p className="px-5 py-8 text-center text-sm text-slate-500">Loading return requests…</p> : stockReturns.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-slate-500">No distributor stock return requests recorded.</p>
        ) : <div className="divide-y divide-slate-100">{stockReturns.map((stockReturn) => (
          <article key={stockReturn.id} className="space-y-3 px-5 py-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div><p className="font-semibold text-slate-900">Request {stockReturn.id.slice(0, 8)} · {stockReturn.status.replaceAll("_", " ")}</p><p className="mt-1 text-xs text-slate-500">{dateText(stockReturn.createdAt)} · {stockReturn.reason}</p></div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={exportingAuditReportId === stockReturn.id}
                  onClick={() => exportStockReturnAuditReport(stockReturn.id)}
                  className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 disabled:opacity-50"
                >
                  {exportingAuditReportId === stockReturn.id ? "Preparing audit report…" : "Export audit CSV"}
                </button>
                {canManageStockReturns && stockReturn.status === "PENDING_APPROVAL" && <>
                  <button type="button" disabled={savingReviewId === stockReturn.id} onClick={() => reviewReturn(stockReturn, "APPROVE")} className="rounded-lg bg-emerald-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">Approve selected quantities</button>
                  <button type="button" disabled={savingReviewId === stockReturn.id} onClick={() => reviewReturn(stockReturn, "REJECT")} className="rounded-lg border border-rose-300 px-3 py-2 text-xs font-bold text-rose-700 disabled:opacity-50">Reject</button>
                </>}
              </div>
            </div>
            <p className="break-all font-mono text-[10px] text-slate-500">Stock return ID: {stockReturn.id}</p>
            {(stockReturn.carryingExpenses || []).length > 0 && (
              <div className="space-y-2 rounded-lg border border-amber-100 bg-amber-50 p-3">
                <div className="flex flex-wrap justify-between gap-2 text-xs">
                  <p className="font-bold text-amber-950">Linked carrying expenses</p>
                  <p className="font-bold text-amber-950">
                    Total {amountText(stockReturn.carryingExpenses.reduce((sum, expense) => sum + Number(expense.amount || 0), 0))}
                  </p>
                </div>
                {stockReturn.carryingExpenses.map((expense) => (
                  <div key={expense.id} className="flex flex-wrap justify-between gap-2 border-t border-amber-200 pt-2 text-[11px] text-amber-950">
                    <span>{dateText(expense.date)} · {expense.partyName || "Payee"}{expense.invoiceNumber ? ` · Ref ${expense.invoiceNumber}` : ""}</span>
                    <span className="font-semibold">{amountText(expense.amount)} · {expense.description || "Direct operating expense"}</span>
                  </div>
                ))}
                <p className="text-[10px] text-amber-800">Operating expenses only; these amounts are not added to inventory carrying value.</p>
              </div>
            )}
            <div className="space-y-2">{stockReturn.lines.map((line) => (
              <div key={line.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs">
                <span className="font-semibold text-slate-800">{line.productNameSnapshot} · {line.sizeSnapshot} / {line.colorSnapshot}</span>
                <span className="text-slate-600">Requested {line.requestedQuantity}{line.approvedQuantity !== null ? ` · Approved ${line.approvedQuantity} · Held ${line.heldQuantity}` : ""}</span>
                {canManageStockReturns && stockReturn.status === "PENDING_APPROVAL" && <label className="text-slate-600">Approve <input type="number" min="0" max={line.requestedQuantity} step="1" value={approvalQuantities[`${stockReturn.id}:${line.id}`] ?? line.requestedQuantity} onChange={(event) => setApprovalQuantities((current) => ({ ...current, [`${stockReturn.id}:${line.id}`]: event.target.value }))} className="ml-1 w-20 rounded border border-slate-300 px-2 py-1" /></label>}
                {line.approvedQuantity !== null && <span className="w-full text-slate-500">Layer COGS snapshot NPR {Number(line.layerCogsAmount).toFixed(2)} · cost traced {line.costedQuantity}/{line.heldQuantity} · non-posting</span>}
              </div>
            ))}</div>
            {canManageStockReturns && stockReturn.status === "PENDING_APPROVAL" && <label className="block text-xs font-semibold text-slate-600">Review notes
              <input value={reviewNotes[stockReturn.id] || ""} onChange={(event) => setReviewNotes((current) => ({ ...current, [stockReturn.id]: event.target.value }))} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" placeholder="Required when rejecting" maxLength={2000} />
            </label>}
            {canManageStockReturns && ["AUTHORIZED_FOR_COLLECTION", "PARTIALLY_COLLECTED", "IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(stockReturn.status)
              && stockReturn.lines.some((line) => remainingApprovedReturnQuantity(stockReturn, line) > 0) && (
                <form onSubmit={(event) => { event.preventDefault(); createCollection(stockReturn); }} className="space-y-3 rounded-xl border border-blue-100 bg-blue-50 p-4">
                  <div>
                    <p className="text-xs font-bold text-blue-950">Record physical collection</p>
                    <p className="mt-1 text-[11px] text-blue-800">Only enter quantities handed to the carrier. Each collection creates a traceable transit location and ledger movement.</p>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="text-[11px] font-semibold text-slate-600">Carrier
                      <input value={collectionDrafts[stockReturn.id]?.carrier || ""} onChange={(event) => updateCollectionDraft(stockReturn.id, { carrier: event.target.value })} maxLength={191} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                    </label>
                    <label className="text-[11px] font-semibold text-slate-600">Tracking / handover reference
                      <input value={collectionDrafts[stockReturn.id]?.trackingReference || ""} onChange={(event) => updateCollectionDraft(stockReturn.id, { trackingReference: event.target.value })} maxLength={191} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                    </label>
                    <label className="text-[11px] font-semibold text-slate-600">Collection notes
                      <input value={collectionDrafts[stockReturn.id]?.notes || ""} onChange={(event) => updateCollectionDraft(stockReturn.id, { notes: event.target.value })} maxLength={2000} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                    </label>
                    <label className="text-[11px] font-semibold text-slate-600">Handover evidence URLs (comma-separated)
                      <input value={collectionDrafts[stockReturn.id]?.handoverEvidence || ""} onChange={(event) => updateCollectionDraft(stockReturn.id, { handoverEvidence: event.target.value })} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" placeholder="https://…" />
                    </label>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {stockReturn.lines.map((line) => {
                      const remaining = remainingApprovedReturnQuantity(stockReturn, line);
                      return <label key={line.id} className="flex items-center justify-between gap-3 rounded-lg bg-white px-3 py-2 text-xs">
                        <span className="font-semibold text-slate-700">{line.productNameSnapshot} · {line.sizeSnapshot}/{line.colorSnapshot} <span className="font-normal text-slate-500">({remaining} remaining)</span></span>
                        <input type="number" min="0" max={remaining} step="1" disabled={remaining === 0} value={collectionDrafts[stockReturn.id]?.quantities?.[line.id] ?? remaining} onChange={(event) => updateCollectionQuantity(stockReturn.id, line.id, event.target.value)} className="w-24 rounded border border-slate-300 px-2 py-1" aria-label={`Collection quantity for ${line.productNameSnapshot}`} />
                      </label>;
                    })}
                  </div>
                  <button type="submit" disabled={savingCollectionId === stockReturn.id} className="rounded-lg bg-blue-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                    {savingCollectionId === stockReturn.id ? "Recording collection…" : "Record collection and dispatch"}
                  </button>
                </form>
              )}
            {(stockReturn.collections || []).length > 0 && <div className="space-y-3 border-t border-slate-100 pt-3">
              <p className="text-xs font-bold text-slate-700">Collection and warehouse receipt history</p>
              {stockReturn.collections.map((collection) => (
                <div key={collection.id} className="space-y-3 rounded-xl border border-slate-200 p-3">
                  <div className="flex flex-wrap justify-between gap-2 text-xs">
                    <div><p className="font-semibold text-slate-800">Collection {collection.id.slice(0, 8)} · {collection.status.replaceAll("_", " ")}</p><p className="mt-1 text-slate-500">{dateText(collection.collectedAt)} · {collection.carrier || "Carrier not specified"} · {collection.trackingReference || "No reference"}</p></div>
                    {collection.receivedAt && <p className="text-slate-500">Received {dateText(collection.receivedAt)}</p>}
                  </div>
                  {Array.isArray(collection.handoverEvidence) && collection.handoverEvidence.length > 0 && <div className="flex flex-wrap gap-2 text-[11px]">
                    {collection.handoverEvidence.map((url, index) => <a key={`${collection.id}:evidence:${index}`} href={url} target="_blank" rel="noreferrer" className="font-semibold text-blue-700 underline">Handover evidence {index + 1}</a>)}
                  </div>}
                  <div className="space-y-2">
                    {collection.lines.map((line) => (
                      <div key={line.id} className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700">
                        <p className="font-semibold">{line.stockReturnLine.productNameSnapshot} · {line.stockReturnLine.sizeSnapshot}/{line.stockReturnLine.colorSnapshot} · collected {line.collectedQuantity}</p>
                        {collection.status === "RECEIVED" && <>
                          <p className="mt-1 text-slate-500">Good {line.receivedGoodQuantity} · damaged {line.receivedDamagedQuantity} · missing {line.missingQuantity}{line.damageType ? ` · ${line.damageType.replaceAll("_", " ")}` : ""}</p>
                          {line.receiptNotes && <p className="mt-1 text-slate-500">Inspection notes: {line.receiptNotes}</p>}
                          {Array.isArray(line.evidence) && line.evidence.length > 0 && <div className="mt-1 flex flex-wrap gap-2">
                            {line.evidence.map((url, index) => <a key={`${line.id}:evidence:${index}`} href={url} target="_blank" rel="noreferrer" className="font-semibold text-blue-700 underline">Receipt evidence {index + 1}</a>)}
                          </div>}
                          {(line.receivedDamagedQuantity > 0 || line.missingQuantity > 0) && <p className="mt-1 font-semibold text-amber-700">Inventory discrepancy recorded; no loss or impairment journal was posted.</p>}
                          {(line.discrepancies || []).map((discrepancy) => (
                            <div key={discrepancy.id} className="mt-2 space-y-2 rounded-md border border-amber-200 bg-amber-50 p-2">
                              <div className="flex flex-wrap justify-between gap-2 text-[11px]">
                                <span className="font-bold text-amber-950">
                                  {discrepancy.discrepancyType.replaceAll("_", " ")} · {discrepancy.quantity} · {discrepancy.status.replaceAll("_", " ")}
                                </span>
                                <span className="text-amber-800">Financial responsibility: {discrepancy.financialResponsibleParty}</span>
                              </div>
                              {discrepancy.details && <p className="text-[11px] text-amber-900">{discrepancy.details}</p>}
                              {(discrepancy.investigationReviews || []).map((review) => (
                                <div key={review.id} className="border-t border-amber-200 pt-2 text-[11px]">
                                  <p className="whitespace-pre-wrap text-amber-950">{review.notes}</p>
                                  <p className="mt-1 text-[10px] text-amber-700">{dateText(review.createdAt)} · Admin {review.reviewedBy}</p>
                                  {Array.isArray(review.evidence) && review.evidence.length > 0 && <div className="mt-1 flex flex-wrap gap-2">
                                    {review.evidence.map((url, index) => <a key={`${review.id}:evidence:${index}`} href={url} target="_blank" rel="noreferrer" className="font-semibold text-blue-700 underline">Investigation evidence {index + 1}</a>)}
                                  </div>}
                                </div>
                              ))}
                              {canManageStockReturns && ["OPEN", "UNDER_REVIEW"].includes(discrepancy.status) && (
                                <form
                                  onSubmit={(event) => { event.preventDefault(); recordDiscrepancyInvestigation(stockReturn, discrepancy); }}
                                  className="space-y-2 border-t border-amber-200 pt-2"
                                >
                                  <label className="block text-[10px] font-semibold text-amber-900">Investigation note
                                    <textarea
                                      value={discrepancyReviewDrafts[discrepancy.id]?.notes || ""}
                                      onChange={(event) => setDiscrepancyReviewDrafts((current) => ({
                                        ...current,
                                        [discrepancy.id]: { ...current[discrepancy.id], notes: event.target.value },
                                      }))}
                                      required
                                      minLength={5}
                                      maxLength={4000}
                                      rows={2}
                                      className="mt-1 w-full rounded border border-amber-200 bg-white px-2 py-1.5 text-xs"
                                      placeholder="Record carrier contact, recount, or other investigation findings"
                                    />
                                  </label>
                                  <label className="block text-[10px] font-semibold text-amber-900">Evidence URLs (comma-separated)
                                    <input
                                      value={discrepancyReviewDrafts[discrepancy.id]?.evidence || ""}
                                      onChange={(event) => setDiscrepancyReviewDrafts((current) => ({
                                        ...current,
                                        [discrepancy.id]: { ...current[discrepancy.id], evidence: event.target.value },
                                      }))}
                                      className="mt-1 w-full rounded border border-amber-200 bg-white px-2 py-1.5 text-xs"
                                      placeholder="https://…"
                                    />
                                  </label>
                                  <button
                                    type="submit"
                                    disabled={savingDiscrepancyReviewId === discrepancy.id}
                                    className="rounded bg-amber-800 px-3 py-1.5 text-[10px] font-bold text-white disabled:opacity-50"
                                  >
                                    {savingDiscrepancyReviewId === discrepancy.id ? "Saving…" : "Record investigation note"}
                                  </button>
                                  <p className="text-[10px] text-amber-800">This keeps the discrepancy under review; it does not assign responsibility, change stock, or post a write-off.</p>
                                </form>
                              )}
                            </div>
                          ))}
                        </>}
                      </div>
                    ))}
                  </div>
                  {canManageStockReturns && collection.status === "IN_TRANSIT" && (
                    <form onSubmit={(event) => { event.preventDefault(); recordCollectionReceipt(stockReturn, collection); }} className="space-y-3 rounded-lg border border-emerald-100 bg-emerald-50 p-3">
                      <div>
                        <p className="text-xs font-bold text-emerald-950">Record warehouse inspection and receipt</p>
                        <p className="mt-1 text-[11px] text-emerald-800">Good plus damaged plus missing must equal the collected quantity. Damaged and missing counts open inventory discrepancies. All physically received stock stays quarantined.</p>
                      </div>
                      <label className="block text-[11px] font-semibold text-slate-600">Receipt notes
                        <input value={receiptDrafts[collection.id]?.notes || ""} onChange={(event) => updateReceiptDraft(collection.id, { notes: event.target.value })} maxLength={2000} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                      </label>
                      {collection.lines.map((line) => {
                        const lineDraft = receiptDrafts[collection.id]?.lines?.[line.id] || {};
                        const damaged = Number(lineDraft.receivedDamagedQuantity || 0) > 0;
                        const missing = Number(lineDraft.missingQuantity || 0) > 0;
                        return <div key={line.id} className="space-y-2 rounded-lg bg-white p-3">
                          <p className="text-xs font-semibold text-slate-800">{line.stockReturnLine.productNameSnapshot} · {line.stockReturnLine.sizeSnapshot}/{line.stockReturnLine.colorSnapshot} · collected {line.collectedQuantity}</p>
                          <div className="grid gap-2 sm:grid-cols-3">
                            <label className="text-[10px] font-semibold text-slate-600">Good received
                              <input type="number" min="0" max={line.collectedQuantity} step="1" value={lineDraft.receivedGoodQuantity ?? line.collectedQuantity} onChange={(event) => updateReceiptLine(collection.id, line.id, { receivedGoodQuantity: event.target.value })} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs" />
                            </label>
                            <label className="text-[10px] font-semibold text-slate-600">Damaged received
                              <input type="number" min="0" max={line.collectedQuantity} step="1" value={lineDraft.receivedDamagedQuantity ?? 0} onChange={(event) => updateReceiptLine(collection.id, line.id, { receivedDamagedQuantity: event.target.value })} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs" />
                            </label>
                            <label className="text-[10px] font-semibold text-slate-600">Missing
                              <input type="number" min="0" max={line.collectedQuantity} step="1" value={lineDraft.missingQuantity ?? 0} onChange={(event) => updateReceiptLine(collection.id, line.id, { missingQuantity: event.target.value })} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs" />
                            </label>
                          </div>
                          {damaged && <label className="block text-[10px] font-semibold text-slate-600">Damage type
                            <select value={lineDraft.damageType || ""} onChange={(event) => updateReceiptLine(collection.id, line.id, { damageType: event.target.value })} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs" required>
                              <option value="">Select damage type</option><option value="STITCH_DAMAGE">Stitch damage</option><option value="DELIVERY_DAMAGE">Delivery damage</option><option value="OTHER_DAMAGE">Other damage</option>
                            </select>
                          </label>}
                          {(damaged || missing) && <>
                            <label className="block text-[10px] font-semibold text-slate-600">Reason / inspection notes (required)
                              <textarea value={lineDraft.receiptNotes || ""} onChange={(event) => updateReceiptLine(collection.id, line.id, { receiptNotes: event.target.value })} minLength={5} maxLength={4000} required rows={2} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs" />
                            </label>
                            <label className="block text-[10px] font-semibold text-slate-600">Evidence URLs (comma-separated)
                              <input value={lineDraft.evidence || ""} onChange={(event) => updateReceiptLine(collection.id, line.id, { evidence: event.target.value })} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs" placeholder="https://…" />
                            </label>
                          </>}
                        </div>;
                      })}
                      <button type="submit" disabled={savingReceiptId === collection.id} className="rounded-lg bg-emerald-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                        {savingReceiptId === collection.id ? "Saving receipt…" : "Record complete receipt"}
                      </button>
                    </form>
                  )}
                  {collection.status === "RECEIVED" && collection.inspection && <div className="space-y-2 rounded-lg border border-violet-100 bg-violet-50 p-3">
                    <div className="flex flex-wrap justify-between gap-2 text-xs">
                      <p className="font-bold text-violet-950">Warehouse inspection recorded · recommendation only</p>
                      <p className="text-violet-700">{dateText(collection.inspection.inspectedAt)}</p>
                    </div>
                    {collection.inspection.notes && <p className="text-xs text-violet-800">{collection.inspection.notes}</p>}
                    <div className="space-y-1">
                      {collection.inspection.lines.map((line) => {
                        const returnLine = collection.lines.find(({ id }) => id === line.collectionLineId);
                        return <p key={line.id} className="text-xs text-violet-900">
                          {returnLine?.stockReturnLine?.productNameSnapshot || "SKU"} · {returnLine?.stockReturnLine?.sizeSnapshot || "—"}/{returnLine?.stockReturnLine?.colorSnapshot || "—"} · {line.quantity} · {line.recommendedDisposition.replaceAll("_", " ")}{line.finalDisposition ? ` → ${line.finalDisposition.replaceAll("_", " ")}` : ""} · {line.conditionNotes}
                        </p>;
                      })}
                    </div>
                    {!collection.inspection.dispositionAppliedAt && canManageStockReturns ? (
                      <div className="space-y-2 border-t border-violet-200 pt-2">
                        <p className="text-[11px] font-semibold text-violet-800">Only a restock-review recommendation may be released to sellable Admin inventory. All other items remain quarantined.</p>
                        {collection.inspection.lines.map((line) => {
                          const returnLine = collection.lines.find(({ id }) => id === line.collectionLineId);
                          const defaultDisposition = line.recommendedDisposition === "RESTOCK_REVIEW" ? "RESTOCKED" : "REMAIN_QUARANTINED";
                          return <label key={line.id} className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-700">
                            <span>{returnLine?.stockReturnLine?.productNameSnapshot || "SKU"} · {line.quantity} units</span>
                            <select
                              value={dispositionDrafts[collection.inspection.id]?.[line.id] || defaultDisposition}
                              onChange={(event) => setDispositionDrafts((current) => ({
                                ...current,
                                [collection.inspection.id]: {
                                  ...current[collection.inspection.id],
                                  [line.id]: event.target.value,
                                },
                              }))}
                              className="rounded border border-slate-300 px-2 py-1"
                            >
                              {line.recommendedDisposition === "RESTOCK_REVIEW" && <option value="RESTOCKED">Release to sellable inventory</option>}
                              <option value="REMAIN_QUARANTINED">Keep quarantined</option>
                            </select>
                          </label>;
                        })}
                        <button type="button" onClick={() => applyCollectionDisposition(stockReturn, collection)} disabled={savingDispositionId === collection.inspection.id} className="rounded-lg bg-violet-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                          {savingDispositionId === collection.inspection.id ? "Applying…" : "Apply final disposition"}
                        </button>
                      </div>
                    ) : collection.inspection.dispositionAppliedAt ? (
                      <p className="text-[11px] font-semibold text-emerald-800">Final disposition applied {dateText(collection.inspection.dispositionAppliedAt)}. Non-restocked goods remain quarantined.</p>
                    ) : (
                      <p className="text-[11px] font-semibold text-violet-800">Inspection is recorded; an authorized Admin must apply the final disposition.</p>
                    )}
                  </div>}
                  {canManageStockReturns && collection.status === "RECEIVED" && !collection.inspection
                    && collection.lines.some((line) => Number(line.receivedGoodQuantity || 0) + Number(line.receivedDamagedQuantity || 0) > 0) && (
                      <form onSubmit={(event) => { event.preventDefault(); recordCollectionInspection(stockReturn, collection); }} className="space-y-3 rounded-lg border border-violet-100 bg-violet-50 p-3">
                        <div>
                          <p className="text-xs font-bold text-violet-950">Record warehouse inspection and recommendation</p>
                          <p className="mt-1 text-[11px] text-violet-800">Allocate every physically received unit to a proposed review route. This is not authorization to sell, donate, scrap, repair, release, or book a financial value; all quantities remain quarantined.</p>
                        </div>
                        <label className="block text-[11px] font-semibold text-slate-600">Overall inspection notes
                          <textarea value={inspectionDrafts[collection.id]?.notes || ""} onChange={(event) => updateInspectionDraft(collection.id, { notes: event.target.value })} maxLength={2000} rows={2} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm" />
                        </label>
                        {collection.lines.filter((line) => Number(line.receivedGoodQuantity || 0) + Number(line.receivedDamagedQuantity || 0) > 0).map((line) => {
                          const receivedQuantity = Number(line.receivedGoodQuantity || 0) + Number(line.receivedDamagedQuantity || 0);
                          const lineDraft = inspectionDrafts[collection.id]?.lines?.[line.id] || {};
                          const quantities = lineDraft.quantities || { UNRESOLVED: receivedQuantity };
                          const allocated = returnDispositionOptions.reduce((sum, [key]) => sum + Number(quantities[key] || 0), 0);
                          return <div key={line.id} className="space-y-2 rounded-lg bg-white p-3">
                            <div className="flex flex-wrap justify-between gap-2 text-xs">
                              <p className="font-semibold text-slate-800">{line.stockReturnLine.productNameSnapshot} · {line.stockReturnLine.sizeSnapshot}/{line.stockReturnLine.colorSnapshot}</p>
                              <p className={allocated === receivedQuantity ? "font-bold text-emerald-700" : "font-bold text-rose-700"}>Physically received {receivedQuantity} · allocated {allocated}</p>
                            </div>
                            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                              {returnDispositionOptions.map(([key, label]) => <label key={key} className="text-[10px] font-semibold text-slate-600">{label}
                                <input type="number" min="0" max={receivedQuantity} step="1" value={quantities[key] ?? 0} onChange={(event) => updateInspectionQuantity(collection.id, line.id, key, event.target.value, receivedQuantity)} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs" />
                              </label>)}
                            </div>
                            <label className="block text-[10px] font-semibold text-slate-600">Observed condition / justification (required for each nonzero route)
                              <textarea value={lineDraft.conditionNotes || ""} onChange={(event) => updateInspectionLine(collection.id, line.id, { conditionNotes: event.target.value })} minLength={5} maxLength={4000} required rows={2} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs" />
                            </label>
                            <label className="block text-[10px] font-semibold text-slate-600">Inspection evidence URLs (comma-separated)
                              <input value={lineDraft.evidence || ""} onChange={(event) => updateInspectionLine(collection.id, line.id, { evidence: event.target.value })} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-xs" placeholder="https://…" />
                            </label>
                          </div>;
                        })}
                        <button type="submit" disabled={savingInspectionId === collection.id} className="rounded-lg bg-violet-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                          {savingInspectionId === collection.id ? "Saving inspection…" : "Record inspection recommendation"}
                        </button>
                      </form>
                    )}
                </div>
              ))}
            </div>}
          </article>
        ))}</div>}
      </section>
    </section>
  );
};

export const DistributorSessionsSection = ({ distributorId, token }) => (
  <RecordList
    endpoint={`${backendUrl}/api/admin/distributors/${distributorId}/login-history`}
    responseKey="logins"
    token={token}
    renderRecord={(session) => (
      <div className="flex flex-wrap justify-between gap-3">
        <div><p className="font-semibold text-slate-900">{String(session.action || "LOGIN").replaceAll("_", " ")} · {session.status}</p><p className="mt-1 text-xs text-slate-500">{session.userAgent || "Client information unavailable"}</p><p className="mt-1 text-xs text-slate-500">IP: {session.ipAddress || "—"} · Portal: {session.portal || "—"} · Role: {session.role || "—"}</p>{session.failureReason && <p className="mt-1 text-xs text-rose-600">Failure: {session.failureReason}</p>}</div>
        <div className="text-right text-xs text-slate-500"><p>{dateText(session.createdAt)}</p></div>
      </div>
    )}
    emptyMessage="No login sessions are recorded."
  />
);

export const DistributorTransfersSection = ({ distributorId, token }) => (
  <RecordList
    endpoint={`${backendUrl}/api/stock-transfers/admin`}
    responseKey="transfers"
    token={token}
    queryParams={{ distributorId }}
    renderRecord={(transfer) => (
      <div className="flex flex-wrap justify-between gap-3">
        <div className="min-w-0 flex-1"><p className="font-semibold text-slate-900">Transfer {transfer.id}</p><p className="mt-1 text-xs text-slate-500">{transfer.manufacturer?.name || "Manufacturer"} → {transfer.distributor?.name || "Distributor"}</p><p className="mt-1 text-xs text-slate-500">{transfer.lines?.length || 0} SKU lines · {transfer.shipments?.length || 0} shipments · {transfer.discrepancies?.length || 0} discrepancies</p>
          <ul className="mt-2 space-y-1 text-xs text-slate-700">{(transfer.lines || []).slice(0, 5).map((line) => <li key={line.id}>{line.inventorySku?.product?.name || "Product"} · {line.inventorySku?.size || "—"} / {line.inventorySku?.color || "—"} · requested {line.requestedQuantity} · dispatched {line.dispatchedQuantity} · received good {receiptQuantity(line, "goodQuantity")} · damaged {receiptQuantity(line, "damagedQuantity")} · missing {receiptQuantity(line, "missingQuantity")}</li>)}</ul>
          {(transfer.shipments || []).slice(0, 3).map((shipment) => <p key={shipment.id} className="mt-2 text-xs text-slate-500">Shipment {shipment.status} · {shipment.bookingMode} · {shipment.trackingNumber || shipment.externalReference || "No tracking"}{shipment.deliveryContactPhone ? ` · local freight contact ${shipment.deliveryContactPhone}` : ""} · freight {amountText(shipment.freightCharge)}</p>)}
        </div>
        <div className="text-right"><p className="text-xs font-bold uppercase text-slate-700">{transfer.status}</p><p className="mt-1 text-xs text-slate-500">Requested {dateText(transfer.requestedAt)}</p><p className="mt-1 text-xs text-slate-500">Updated {dateText(transfer.updatedAt)}</p></div>
      </div>
    )}
    emptyMessage="No stock transfers are recorded for this distributor."
  />
);

export const DistributorHubSalesSection = ({ distributorId, token }) => (
  <RecordList
    endpoint={`${backendUrl}/api/admin/distributors/${distributorId}/hub-sales`}
    responseKey="sales"
    token={token}
    renderRecord={(sale) => (
      <div className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-bold text-slate-900">Sale {sale.orderReference || sale.id}</p>
            <p className="mt-1 text-xs text-slate-500">
              {sale.directOrderType === "HUB_VISIT" ? "Walk-in hub sale" : "Direct phone order"} · {dateText(Number(sale.date))}
            </p>
          </div>
          <div className="text-right">
            <p className="text-xs font-bold uppercase text-slate-700">{sale.status}</p>
            <p className="mt-1 text-sm font-bold text-emerald-800">{amountText(sale.amount)}</p>
          </div>
        </div>

        <div className="grid gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <p className="font-bold text-slate-800">Customer</p>
            <p className="mt-1 text-slate-700">{sale.customer?.name || "Name not recorded"}</p>
            <p className="text-slate-600">{sale.customer?.phone || "Phone not recorded"}</p>
            <p className="break-all text-slate-600">{sale.customer?.email || "Email not recorded"}</p>
            <p className="mt-1 text-slate-500">{[sale.customer?.street, sale.customer?.city, sale.customer?.district, sale.customer?.province].filter(Boolean).join(", ") || "Address not recorded"}</p>
          </div>
          <div>
            <p className="font-bold text-slate-800">Sale and payment</p>
            <p className="mt-1 text-slate-600">Customer tender: {hubSaleTenderSummary(sale.distributorCashEvents)}</p>
            <p className="text-slate-600">Company receipt posted: {sale.payment ? "Yes" : "No"}</p>
            {sale.loyaltyDiscount > 0 && <p className="text-slate-600">Loyalty discount {amountText(sale.loyaltyDiscount)}</p>}
            {sale.directNotes && <p className="mt-1 text-slate-600">Notes: {sale.directNotes}</p>}
          </div>
          <div>
            <p className="font-bold text-slate-800">Tax bill</p>
            {sale.salesInvoices?.[0] ? (
              <>
                <p className="mt-1 text-slate-600">{billIssueLabel(sale.salesInvoices[0])}</p>
                <p className="text-slate-600">Medium {sale.salesInvoices[0].billMedium} · {sale.salesInvoices[0].documentType}</p>
                <p className="text-slate-600">Bill no. {sale.salesInvoices[0].invoiceNumber || "not assigned"}</p>
                <p className="text-slate-600">Taxable {amountText(sale.salesInvoices[0].taxableAmount)} · VAT {amountText(sale.salesInvoices[0].vatAmount)}</p>
                {sale.salesInvoices[0].status === "ELECTRONIC_PENDING" && (
                  <p className="text-amber-700">IRD status: {sale.salesInvoices[0].providerStatus || "not submitted"}</p>
                )}
                {(sale.salesInvoices[0].adjustments || []).map((adjustment) => (
                  <p key={adjustment.id} className="mt-1 text-slate-600">
                    Return VAT reversal {amountText(adjustment.vatAmount)} · credit note {adjustment.externalDocumentNumber || adjustment.internalReference || adjustment.status}
                  </p>
                ))}
              </>
            ) : <p className="mt-1 text-slate-600">Not issued — no invoice record.</p>}
          </div>
          <div>
            <p className="font-bold text-slate-800">Related activity</p>
            <p className="mt-1 text-slate-600">{sale.returns?.length || 0} return record(s) · {sale.exchanges?.length || 0} exchange record(s)</p>
            <p className="text-slate-600">
              {(sale.serializedUnitSales || []).filter((unitSale) => !unitSale.exchangeRequestId).length} original unit(s) ·{" "}
              {(sale.serializedUnitSales || []).filter((unitSale) => unitSale.exchangeRequestId).length} exchange replacement(s)
            </p>
          </div>
        </div>

        <section>
          <h3 className="text-xs font-bold text-slate-800">Purchased product details</h3>
          <ul className="mt-1 space-y-1 text-xs text-slate-700">
            {(sale.items || []).map((item, index) => <li key={`${item.inventorySkuId || item.productId || item._id}-${index}`}>{saleItemText(item)}</li>)}
          </ul>
          {!sale.items?.length && <p className="mt-1 text-xs text-slate-500">Product line details were not recorded.</p>}
          {(sale.serializedUnitSales || []).some((unitSale) => !unitSale.exchangeRequestId) && (
            <details className="mt-2 rounded-lg border border-slate-200 p-2">
              <summary className="cursor-pointer text-[10px] font-bold text-slate-700">
                Original sale unit codes ({(sale.serializedUnitSales || []).filter((unitSale) => !unitSale.exchangeRequestId).length})
              </summary>
              <ul className="mt-2 space-y-1 text-[10px] text-slate-600">
                {sale.serializedUnitSales.filter((unitSale) => !unitSale.exchangeRequestId).map((unitSale) => (
                  <li key={unitSale.id}>
                    {unitSale.inventoryUnit?.inventorySku?.product?.name || "Product"} · {unitSale.inventoryUnit?.inventorySku?.size || "—"} / {unitSale.inventoryUnit?.inventorySku?.color || "—"} · {unitSale.inventoryUnit?.unitCode || unitSale.inventoryUnit?.id} · sold {dateText(unitSale.soldAt)}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>

        {sale.distributorCashEvents?.length > 0 && (
          <section>
            <h3 className="text-xs font-bold text-slate-800">Tender and financial events</h3>
            {cashEventHistory(sale.distributorCashEvents)}
          </section>
        )}

        <section className="space-y-3">
          <h3 className="text-xs font-bold text-slate-800">Returns ({sale.returns?.length || 0})</h3>
          {sale.returns?.length ? sale.returns.map((record) => (
            <article key={record.id} className="rounded-xl border border-amber-200 bg-amber-50/50 p-3">
              <div className="flex flex-wrap justify-between gap-2">
                <div>
                  <p className="text-xs font-bold text-slate-900">Return {record.id}</p>
                  <p className="mt-1 text-[10px] text-slate-600">Customer: {record.customer?.name || "—"} · {record.customer?.phone || "No phone"}{record.customer?.email ? ` · ${record.customer.email}` : ""}</p>
                  <p className="mt-1 text-[10px] text-slate-600">Reason: {record.reason || "—"}{record.notes ? ` · ${record.notes}` : ""}</p>
                </div>
                <div className="text-right text-[10px] text-slate-600">
                  <p className="font-bold uppercase text-slate-800">{record.lifecycleStatus || record.refundStatus}</p>
                  <p>Defective pieces: <b>{record.defectivePieceCount == null ? "Not inspected" : record.defectivePieceCount}</b></p>
                  <p>Refund {amountText(record.approvedRefundAmount ?? record.totalRefundAmount)} · {record.refundPayer || "Payer not recorded"} · {record.refundStatus}</p>
                </div>
              </div>
              <ul className="mt-2 space-y-1 text-[10px] text-slate-700">
                {(record.items || []).map((item, index) => <li key={`${item.productId || item.name}-${index}`}>{saleItemText(item)} · condition {item.condition || "Not recorded"}{item.refundAmount != null ? ` · refund ${amountText(item.refundAmount)}` : ""}</li>)}
              </ul>
              <p className="mt-2 text-[10px] text-slate-600">
                Route {record.deliveryRoute || "—"} · refund {record.refundMethod || "—"} · inspection {record.inspectionResult || "pending"} · inventory {record.inventoryAction || "—"} · received {dateText(record.distributorReceivedAt || record.manufacturerReceivedAt)} · inspected {dateText(record.inspectedAt)}
              </p>
              <p className="mt-1 text-[10px] text-slate-600">
                VAT reversed {amountText(record.vatRefunded)} · tax credit note {record.taxCreditNoteNumber || "not recorded"}
              </p>
              <p className="mt-1 text-[10px] text-slate-600">
                NCM original / return waybill {record.originalNcmOrderId || "—"} / {record.ncmReturnOrderId || "—"} · freight {record.ncmDeliveryCharge == null ? "not recorded" : amountText(record.ncmDeliveryCharge)}
              </p>
              {record.inspectionEvidenceUrl && <a className="mt-1 inline-block text-[10px] font-semibold text-blue-700 underline" href={record.inspectionEvidenceUrl} target="_blank" rel="noreferrer">View inspection evidence</a>}
              {cashEventHistory(record.distributorCashEvents)}
              {workflowHistory(record.events, record.ncmStatusHistory, record.ncmAttempts)}
            </article>
          )) : <p className="text-[10px] text-slate-500">No return records linked to this sale.</p>}
        </section>

        <section className="space-y-3">
          <h3 className="text-xs font-bold text-slate-800">Exchanges ({sale.exchanges?.length || 0})</h3>
          {sale.exchanges?.length ? sale.exchanges.map((record) => (
            <article key={record.id} className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-3">
              <div className="flex flex-wrap justify-between gap-2">
                <div>
                  <p className="text-xs font-bold text-slate-900">Exchange {record.id}</p>
                  <p className="mt-1 text-[10px] text-slate-600">Customer: {record.customer?.name || "—"} · {record.customer?.phone || "No phone"}{record.customer?.email ? ` · ${record.customer.email}` : ""}</p>
                  <p className="mt-1 text-[10px] text-slate-600">Reason: {record.reasonCode || "—"}{record.reasonDetails ? ` · ${record.reasonDetails}` : ""}</p>
                </div>
                <div className="text-right text-[10px] text-slate-600">
                  <p className="font-bold uppercase text-slate-800">{record.status}</p>
                  <p>Defective pieces: <b>{record.defectivePieceCount == null ? "Not inspected" : record.defectivePieceCount}</b> · inspection {record.inspectionResult || "pending"}</p>
                  <p>Difference {amountText(record.priceDifference)} · exchange charge {amountText(record.customerExchangeCharge)}</p>
                  <p>{record.deliveryRoute || "Route not recorded"} · replacement {record.replacementStatus || "not dispatched"}</p>
                </div>
              </div>
              <div className="mt-2 grid gap-2 text-[10px] sm:grid-cols-2">
                <div className="rounded-lg bg-white p-2">
                  <p className="font-bold text-slate-800">Returned product</p>
                  <ul className="mt-1 space-y-1 text-slate-700">{(record.items || []).map((item, index) => <li key={`old-${item.productId || item.name}-${index}`}>{saleItemText(item)} · condition {item.condition || "Not recorded"}{item.conditionNotes ? ` · ${item.conditionNotes}` : ""}</li>)}</ul>
                </div>
                <div className="rounded-lg bg-white p-2">
                  <p className="font-bold text-slate-800">Replacement product</p>
                  <ul className="mt-1 space-y-1 text-slate-700">{(record.replacementItems || []).map((item, index) => <li key={`new-${item.productId || item.name}-${index}`}>{saleItemText(item)}</li>)}</ul>
                  {(sale.serializedUnitSales || []).filter((unitSale) => unitSale.exchangeRequestId === record.id).length > 0 && (
                    <ul className="mt-2 space-y-1 border-t border-slate-100 pt-2 text-slate-600">
                      {(sale.serializedUnitSales || []).filter((unitSale) => unitSale.exchangeRequestId === record.id).map((unitSale) => (
                        <li key={unitSale.id}>Replacement unit QR: {unitSale.inventoryUnit?.unitCode || unitSale.inventoryUnit?.id} · {unitSale.inventoryUnit?.inventorySku?.product?.name || "Product"} · {unitSale.inventoryUnit?.inventorySku?.size || "—"} / {unitSale.inventoryUnit?.inventorySku?.color || "—"}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
              <p className="mt-2 text-[10px] text-slate-600">
                NCM return / replacement waybill {record.ncmReturnOrderId || "—"} / {record.ncmReplacementOrderId || "—"} · replacement delivered {dateText(record.replacementDeliveredAt)} · inspected {dateText(record.inspectedAt)}
              </p>
              <p className="mt-1 text-[10px] text-slate-600">
                Net customer settlement {amountText(record.customerSettlementAmountOverride ?? (Number(record.priceDifference || 0) + Number(record.customerExchangeCharge || 0)))} · NCM COD {amountText(record.priceDifferenceCodAmount)} · NCM payment {record.ncmPaymentStatus || "—"}
              </p>
              {record.inspectionNotes && <p className="mt-1 text-[10px] text-slate-600">Inspection notes: {record.inspectionNotes}</p>}
              {record.ncmSubmissionError && <p className="mt-1 text-[10px] text-rose-700">NCM submission issue: {record.ncmSubmissionError}</p>}
              {cashEventHistory(record.distributorCashEvents)}
              {workflowHistory(record.events, record.ncmStatusHistory, record.ncmAttempts)}
            </article>
          )) : <p className="text-[10px] text-slate-500">No exchange records linked to this sale.</p>}
        </section>
      </div>
    )}
    emptyMessage="No direct hub sales or phone orders are recorded for this distributor."
  />
);

export const DistributorFulfillmentSection = ({ distributorId, token }) => (
  <RecordList
    endpoint={`${backendUrl}/api/order-assignment/admin/all`}
    responseKey="assignments"
    token={token}
    queryParams={{ distributorId }}
    renderRecord={(assignment) => (
      <div className="space-y-2">
        <div className="flex flex-wrap justify-between gap-3">
          <div><p className="font-semibold text-slate-900">Order {assignment.orderId}</p><p className="mt-1 text-xs text-slate-500">Assigned {dateText(assignment.assignedAt)} · Delivered {dateText(assignment.deliveredAt)}</p></div>
          <div className="text-right"><p className="text-xs font-bold uppercase text-slate-700">{assignment.status} · {assignment.deliveryType || "—"}</p><p className="mt-1 text-xs text-slate-500">COD {amountText(assignment.delivery?.codAmount)} · delivery fee {amountText(assignment.order?.deliveryFee)}</p></div>
        </div>
        <p className="text-xs text-slate-600">Items: {listText(assignment.order?.items)}</p>
        {assignment.delivery?.events?.length > 0 && <p className="text-xs text-slate-500">Latest delivery event: {assignment.delivery.events[0].eventType} · {dateText(assignment.delivery.events[0].occurredAt)}</p>}
      </div>
    )}
    emptyMessage="No order assignments are recorded for this distributor."
  />
);

export const DistributorReturnsSection = ({ distributorId, token }) => (
  <RecordList
    endpoint={`${backendUrl}/api/admin/distributors/${distributorId}/returns`}
    responseKey="returns"
    token={token}
    renderRecord={(record) => (
      <div className="flex flex-wrap justify-between gap-3">
        <div><p className="font-semibold text-slate-900">Return {record.id}</p><p className="mt-1 text-xs text-slate-500">Order {record.orderId || "—"} · {record.customerName} · {record.customerPhone || "No phone"}</p><p className="mt-1 text-xs text-slate-600">Reason: {record.reason || "—"}</p><p className="mt-1 text-xs text-slate-500">{listText(record.items)}</p>{record.events?.[0] && <p className="mt-2 text-xs text-slate-500">Latest: {record.events[0].eventType} · {record.events[0].toStatus || "—"} · {dateText(record.events[0].occurredAt)}</p>}</div>
        <div className="text-right"><p className="text-xs font-bold uppercase text-slate-700">{record.lifecycleStatus || record.refundStatus}</p><p className="mt-1 text-xs text-slate-500">Refund {amountText(record.totalRefundAmount)}</p><p className="mt-1 text-xs text-slate-500">Created {dateText(record.createdAt || record.returnDate)}</p></div>
      </div>
    )}
    emptyMessage="No return activity is recorded for this distributor."
  />
);

export const DistributorExchangesSection = ({ distributorId, token }) => (
  <RecordList
    endpoint={`${backendUrl}/api/admin/distributors/${distributorId}/exchanges`}
    responseKey="exchanges"
    token={token}
    renderRecord={(record) => {
      const settlementAmount = Number(record.priceDifference || 0) + Number(record.customerExchangeCharge || 0);
      return (
        <div className="flex flex-wrap justify-between gap-3">
          <div><p className="font-semibold text-slate-900">Exchange {record.id}</p><p className="mt-1 text-xs text-slate-500">Order {record.orderId} · {record.customer?.name || record.customerName} · {record.customer?.phone || record.customerPhone || "No phone"}</p><p className="mt-1 text-xs text-slate-600">Reason: {record.reasonCode} {record.reasonDetails ? `· ${record.reasonDetails}` : ""}</p><p className="mt-1 text-xs text-slate-500">Items: {listText(record.items)} · Replacement: {listText(record.replacementItems)}</p>{record.events?.[0] && <p className="mt-2 text-xs text-slate-500">Latest: {record.events[0].eventType} · {record.events[0].toStatus || "—"} · {dateText(record.events[0].occurredAt)}</p>}</div>
          <div className="text-right"><p className="text-xs font-bold uppercase text-slate-700">{record.status}</p><p className="mt-1 text-xs text-slate-500">Item difference {amountText(record.priceDifference)} · Charge {amountText(record.customerExchangeCharge)}</p><p className="mt-1 text-xs text-slate-500">{settlementAmount > 0 ? `Customer due ${amountText(settlementAmount)}` : settlementAmount < 0 ? `Customer refund ${amountText(Math.abs(settlementAmount))}` : "No customer collection/refund"}</p><p className="mt-1 text-xs text-slate-500">Created {dateText(record.createdAt)}</p></div>
        </div>
      );
    }}
    emptyMessage="No exchange activity is recorded for this distributor."
  />
);

const DistributorCodRemittances = ({ distributorId, token }) => {
  const [data, setData] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [accountByBatch, setAccountByBatch] = useState({});
  const [actualReceivedAmountByRequest, setActualReceivedAmountByRequest] = useState({});
  const [evidenceUrlByBatch, setEvidenceUrlByBatch] = useState({});
  const [loadingEvidenceBatchId, setLoadingEvidenceBatchId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busyBatchId, setBusyBatchId] = useState(null);
  const [postingSettlement, setPostingSettlement] = useState(false);
  const [settlementFormOpen, setSettlementFormOpen] = useState(false);
  const [settlementForm, setSettlementForm] = useState({
    requestedAmount: "",
    setoffAgreementReference: "",
    setoffConfirmed: false,
    notes: "",
  });
  const [payoutFormByRequest, setPayoutFormByRequest] = useState({});
  const payoutRequestKeys = useRef({});
  const endpoint = `${backendUrl}/api/admin/distributors/${distributorId}/finance/remittances`;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [remittanceResponse, accountResponse] = await Promise.all([
        axios.get(endpoint, { headers: { token }, params: { limit: 50 } }),
        axios.get(`${backendUrl}/api/finance/treasury-accounts`, { headers: { token } }),
      ]);
      setData(remittanceResponse.data);
      setAccounts(accountResponse.data?.accounts || []);
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not load distributor remittances.");
      setData(null);
      setAccounts([]);
    } finally {
      setLoading(false);
    }
  }, [endpoint, token]);

  useEffect(() => { load(); }, [load]);

  const loadRemittanceEvidence = async (batchId) => {
    setLoadingEvidenceBatchId(batchId);
    try {
      const response = await axios.get(`${endpoint}/${batchId}/evidence`, { headers: { token } });
      setEvidenceUrlByBatch((current) => ({ ...current, [batchId]: response.data.url }));
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not retrieve remittance evidence.");
    } finally {
      setLoadingEvidenceBatchId(null);
    }
  };

  const review = async (batch, decision) => {
    const reviewNotes = decision === "REJECT"
      ? window.prompt("Why is this remittance being rejected?")?.trim()
      : "";
    if (decision === "REJECT" && !reviewNotes) return;
    const financialAccountId = accountByBatch[batch.id] || accounts.find((account) =>
      account.status === "ACTIVE" &&
      account.currency === "NPR" &&
      ["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase())
    )?.id;
    if (decision === "VERIFY" && !financialAccountId) {
      toast.error("Select an active NPR treasury account before verifying.");
      return;
    }
    setBusyBatchId(batch.id);
    try {
      await axios.post(
        `${backendUrl}/api/admin/distributors/${distributorId}/finance/remittances/${batch.id}/review`,
        { decision, financialAccountId, reviewNotes },
        { headers: { token } }
      );
      toast.success(decision === "VERIFY" ? "Distributor remittance verified and posted." : "Distributor remittance rejected.");
      await load();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not review distributor remittance.");
    } finally {
      setBusyBatchId(null);
    }
  };

  const postUnifiedSettlement = async () => {
    const position = data?.settlementPosition;
    const netBalance = String(position?.netBalance || "0");
    const netBalanceAmount = absoluteDecimalString(netBalance);
    const companyCollects = compareDecimalStrings(netBalance, "0") > 0;
    const maximum = companyCollects
      ? minDecimalStrings(netBalanceAmount, data?.position?.availableToRemit || "0")
      : netBalanceAmount;
    const requestedAmount = settlementForm.requestedAmount.trim();
    const offsetAmount = minDecimalStrings(
      maxZeroDecimalString(position?.outstandingReceivable || "0"),
      maxZeroDecimalString(position?.outstandingPayable || "0"),
    );
    if (
      !/^\d{1,18}(?:\.\d{1,2})?$/.test(requestedAmount) ||
      compareDecimalStrings(requestedAmount, "0") <= 0 ||
      compareDecimalStrings(requestedAmount, maximum) > 0
    ) {
      toast.error(`Enter a positive request amount up to NPR ${formatNprAmount(maximum)}.`);
      return;
    }
    if (compareDecimalStrings(offsetAmount, "0") > 0 && (
      !settlementForm.setoffAgreementReference.trim() ||
      !settlementForm.setoffConfirmed
    )) {
      toast.error("Enter the agreement reference and confirm it authorizes this set-off.");
      return;
    }
    if (!settlementForm.notes.trim()) {
      toast.error("Add a note for the settlement request.");
      return;
    }

    setPostingSettlement(true);
    try {
      await axios.post(
        `${backendUrl}/api/admin/distributors/${distributorId}/finance/settlements`,
        {
          requestedAmount,
          setoffAgreementReference: settlementForm.setoffAgreementReference.trim(),
          setoffConfirmed: settlementForm.setoffConfirmed,
          notes: settlementForm.notes.trim(),
          idempotencyKey: window.crypto.randomUUID(),
        },
        { headers: { token } },
      );
      toast.success("Settlement request was issued to the distributor.");
      setSettlementFormOpen(false);
      setSettlementForm({
        requestedAmount: "",
        setoffAgreementReference: "",
        setoffConfirmed: false,
        notes: "",
      });
      await load();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not post distributor balance settlement.");
    } finally {
      setPostingSettlement(false);
    }
  };

  const reviewSettlementRequest = async (request, decision) => {
    const reviewNotes = decision === "REJECT"
      ? window.prompt("Why is this transfer evidence being rejected?")?.trim()
      : "";
    if (decision === "REJECT" && !reviewNotes) return;
    const actualReceivedAmount = actualReceivedAmountByRequest[request.id]?.trim();
    if (decision === "VERIFY" && (
      !/^\d{1,18}(?:\.\d{1,2})?$/.test(actualReceivedAmount || "") ||
      compareDecimalStrings(actualReceivedAmount, String(request.requestedAmount)) !== 0
    )) {
      toast.error("Enter and confirm the exact amount received in the selected Treasury account.");
      return;
    }
    const financialAccountId = accountByBatch[request.id] || accounts.find((account) =>
      account.status === "ACTIVE" &&
      account.currency === "NPR" &&
      ["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase())
    )?.id;
    if (decision === "VERIFY" && !financialAccountId) {
      toast.error("Select the active NPR treasury account that received the transfer.");
      return;
    }
    setBusyBatchId(request.id);
    try {
      await axios.post(
        `${backendUrl}/api/admin/distributors/${distributorId}/finance/settlement-requests/${request.id}/review`,
        { decision, financialAccountId, reviewNotes, actualReceivedAmount },
        { headers: { token } },
      );
      toast.success(decision === "VERIFY" ? "Distributor transfer evidence acknowledged and posted." : "Transfer evidence rejected.");
      await load();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not review settlement evidence.");
    } finally {
      setBusyBatchId(null);
    }
  };

  const recordPayoutTransfer = async (request) => {
    const form = payoutFormByRequest[request.id] || {};
    if (!form.transferReference?.trim() || !form.financialAccountId || !form.evidenceFile || (form.reason || "").trim().length < 3) {
      toast.error("Enter the transfer reference, select the treasury account, attach evidence, and provide a reason.");
      return;
    }
    setBusyBatchId(request.id);
    try {
      const evidenceDigest = await getFileDigest(form.evidenceFile);
      const fingerprint = JSON.stringify({
        requestId: request.id,
        transferReference: form.transferReference.trim(),
        financialAccountId: form.financialAccountId,
        reason: form.reason.trim(),
        evidenceDigest,
      });
      if (payoutRequestKeys.current[request.id]?.fingerprint !== fingerprint) {
        payoutRequestKeys.current[request.id] = {
          fingerprint,
          key: crypto.randomUUID(),
        };
      }
      const formData = new FormData();
      formData.append("transferReference", form.transferReference.trim());
      formData.append("financialAccountId", form.financialAccountId);
      formData.append("evidence", form.evidenceFile);
      formData.append("reason", form.reason.trim());
      formData.append("evidenceDigest", evidenceDigest);
      formData.append("idempotencyKey", payoutRequestKeys.current[request.id].key);
      const response = await axios.post(
        `${backendUrl}/api/admin/distributors/${distributorId}/finance/settlement-requests/${request.id}/payout`,
        formData,
        { headers: { token } },
      );
      toast.info(response.data?.message || "Company payout request submitted for independent Admin approval.");
      await load();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not record the company payout.");
    } finally {
      setBusyBatchId(null);
    }
  };

  const settlementPosition = data?.settlementPosition || {};
  const netBalance = String(settlementPosition.netBalance || "0");
  const companyCollects = compareDecimalStrings(netBalance, "0") > 0;
  const maximumNetBalance = absoluteDecimalString(netBalance);
  const maximumNetCash = companyCollects
    ? minDecimalStrings(maximumNetBalance, data?.position?.availableToRemit || "0")
    : maximumNetBalance;
  const offsetPreview = minDecimalStrings(
    maxZeroDecimalString(settlementPosition.outstandingReceivable || "0"),
    maxZeroDecimalString(settlementPosition.outstandingPayable || "0"),
  );
  const activeSettlementRequest = (data?.settlementRequests || []).find((request) =>
    ["REQUESTED", "EVIDENCE_SUBMITTED", "PAYMENT_SENT"].includes(request.status)
  );
  const hasPendingRemittance = compareDecimalStrings(settlementPosition.pendingRemittance || "0", "0") > 0;
  const hasPendingSettlementRequests = Number(settlementPosition.pendingSettlementRequests || 0) > 0;
  const settlementBlocked = hasPendingRemittance ||
    hasPendingSettlementRequests ||
    (data?.settlementRequests || []).some((request) => ["REQUESTED", "EVIDENCE_SUBMITTED", "PAYMENT_SENT"].includes(request.status)) ||
    settlementPosition.unifiedSettlementBlocked === true ||
    (companyCollects && compareDecimalStrings(maximumNetCash, "0") <= 0);
  const hasOpenBalance = compareDecimalStrings(settlementPosition.outstandingReceivable || "0", "0") > 0 ||
    compareDecimalStrings(settlementPosition.outstandingPayable || "0", "0") > 0;
  const toggleSettlementForm = () => {
    if (settlementFormOpen) {
      setSettlementFormOpen(false);
      return;
    }
    setSettlementForm({
      requestedAmount: maximumNetCash,
      setoffAgreementReference: "",
      setoffConfirmed: false,
      notes: "",
    });
    setSettlementFormOpen(true);
  };

  return (
    <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-bold text-slate-900">Distributor balance &amp; settlement</h2>
          <p className="mt-1 text-xs text-slate-500">COD, delivery earnings, incentives, refunds, and other posted distributor documents roll into one gross-to-net position.</p>
        </div>
        <button type="button" onClick={load} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">Refresh</button>
      </div>
      {loading ? <p className="py-5 text-center text-xs text-slate-500">Loading COD ledger…</p> : data ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {[
              ["Company receivable", settlementPosition.outstandingReceivable],
              ["Company payable", settlementPosition.outstandingPayable],
              [
                companyCollects ? "Net due to company" : "Net due to distributor",
                maximumNetBalance,
              ],
              ["Pending remittance review", data.position?.pendingRemittance],
              ["Verified customer COD collection", data.position?.verifiedCustomerCollections],
              ["Calculated cash held by distributor", data.position?.cashHeldByDistributor],
              ["Company receipts recorded (not statement-reconciled)", data.position?.companyReceiptRecorded],
              ["Available to remit (COD + hub sales)", data.position?.availableToRemit],
              ["Gross COD", data.codEvidence?.grossCod],
              ["Pending COD remittance", data.codEvidence?.pendingRemittance],
              ["Verified COD remittance", data.codEvidence?.verifiedRemittance],
              ["Collected but unremitted", data.codEvidence?.collectedButUnremitted],
              ["Treasury receipt recorded", data.codEvidence?.treasuryReceiptRecorded],
            ].map(([label, amount]) => (
              <div key={label} className="rounded-xl border border-slate-100 bg-slate-50 p-3">
                <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">{label}</p>
                <p className="mt-1 text-base font-black text-slate-900">{amountText(amount)}</p>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-100 bg-indigo-50 p-3">
            <p className="max-w-3xl text-xs leading-5 text-indigo-950">
              Admin issues one request for the distributor&apos;s current net amount. The distributor submits evidence for money owed to the company; company payouts are recorded by Admin and acknowledged by the distributor.
            </p>
            <button
              type="button"
              disabled={!hasOpenBalance || compareDecimalStrings(maximumNetCash, "0") <= 0 || settlementBlocked || postingSettlement}
              onClick={toggleSettlementForm}
              className="rounded-lg bg-indigo-800 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50"
            >
              {settlementFormOpen ? "Close request form" : "Issue net settlement request"}
            </button>
          </div>
          {activeSettlementRequest && (
            <p className="rounded-lg border border-indigo-200 bg-indigo-50 p-3 text-xs text-indigo-900">
              Request {activeSettlementRequest.id} is in progress ({activeSettlementRequest.status.replaceAll("_", " ")}). Complete or reject it before issuing another request.
            </p>
          )}
          {(hasPendingRemittance || hasPendingSettlementRequests) && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              Clear {hasPendingRemittance ? "the pending distributor remittance review" : ""}
              {hasPendingRemittance && hasPendingSettlementRequests ? " and " : ""}
              {hasPendingSettlementRequests ? "existing distributor settlement request(s)" : ""}
              {" "}before issuing a settlement request.
            </p>
          )}
          {companyCollects && compareDecimalStrings(maximumNetCash, "0") <= 0 && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              No request can be issued until there are verified, unremitted COD collections or open hub-sale receivables available to collect.
            </p>
          )}
          {settlementPosition.unifiedSettlementBlocked && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900">
              <p>
                The net includes {amountText(settlementPosition.excludedLegacyLogisticsPayableTotal)} in legacy return/exchange logistics payables,
                but they are not yet in the accounting subledger. Settle them through Accounts Payable before issuing a settlement request.
              </p>
              <ul className="mt-2 space-y-1">
                {(settlementPosition.excludedLegacyLogisticsPayables || []).map((payable) => (
                  <li key={payable.id}>{payable.title} · {payable.referenceType} · {amountText(payable.remainingBalance)}</li>
                ))}
              </ul>
            </div>
          )}
          {settlementFormOpen && hasOpenBalance && !settlementBlocked && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                postUnifiedSettlement();
              }}
              className="grid gap-3 rounded-xl border border-indigo-200 bg-white p-4 sm:grid-cols-2"
            >
              <div className="rounded-lg bg-slate-50 p-3 text-xs text-slate-700 sm:col-span-2">
                <p><b>Net balance:</b> {amountText(maximumNetBalance)} {companyCollects ? "owed to the company" : "owed to the distributor"}.</p>
                {compareDecimalStrings(offsetPreview, "0") > 0 && <p className="mt-1"><b>Offset preview:</b> {amountText(offsetPreview)} applied to both gross sides when the request is completed.</p>}
                <p className="mt-1 text-[10px] text-slate-500">
                  The request cannot exceed the current net balance. Company collections are limited to verified, unremitted COD collections plus open hub-sale receivables. An uploaded transfer image is not, by itself, proof that funds reached Treasury; Admin must confirm the actual received amount and account.
                </p>
                {companyCollects && <p className="mt-1 text-[10px] font-semibold text-slate-700">Maximum cash request: {amountText(maximumNetCash)}</p>}
              </div>
              <label className="space-y-1 text-xs font-semibold text-slate-700">
                Net request amount (maximum {amountText(maximumNetCash)})
                <input
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  value={settlementForm.requestedAmount}
                  onChange={(event) => setSettlementForm((current) => ({ ...current, requestedAmount: event.target.value }))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  required
                />
              </label>
              <label className="space-y-1 text-xs font-semibold text-slate-700">
                Set-off agreement/reference {compareDecimalStrings(offsetPreview, "0") > 0 ? "(required)" : "(optional)"}
                <input
                  type="text"
                  maxLength={191}
                  value={settlementForm.setoffAgreementReference}
                  onChange={(event) => setSettlementForm((current) => ({ ...current, setoffAgreementReference: event.target.value }))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  required={compareDecimalStrings(offsetPreview, "0") > 0}
                />
              </label>
              {compareDecimalStrings(offsetPreview, "0") > 0 && (
                <label className="flex items-start gap-2 text-xs text-slate-700 sm:col-span-2">
                  <input
                    type="checkbox"
                    checked={settlementForm.setoffConfirmed}
                    onChange={(event) => setSettlementForm((current) => ({ ...current, setoffConfirmed: event.target.checked }))}
                    required
                    className="mt-0.5"
                  />
                  I confirm the referenced agreement permits offsetting these distributor balances.
                </label>
              )}
              <label className="space-y-1 text-xs font-semibold text-slate-700 sm:col-span-2">
                Request note
                <input
                  type="text"
                  maxLength={2000}
                  value={settlementForm.notes}
                  onChange={(event) => setSettlementForm((current) => ({ ...current, notes: event.target.value }))}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  required
                />
              </label>
              <div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-2">
                <p className="text-[10px] text-slate-500">No accounting entry is posted until the transfer is verified or acknowledged.</p>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setSettlementFormOpen(false)} className="rounded-lg border border-slate-300 px-3 py-2 text-[10px] font-bold text-slate-700">Cancel</button>
                  <button type="submit" disabled={postingSettlement} className="rounded-lg bg-indigo-800 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50">
                    {postingSettlement ? "Issuing request…" : "Issue request"}
                  </button>
                </div>
              </div>
            </form>
          )}
          <div className="grid gap-3 lg:grid-cols-2">
            {[["Open receivable documents", settlementPosition.receivableDocuments], ["Open payable documents", settlementPosition.payableDocuments]].map(([label, documents]) => (
              <details key={label} className="rounded-xl border border-slate-100 bg-white p-3">
                <summary className="cursor-pointer text-xs font-bold text-slate-800">{label} ({documents?.length || 0})</summary>
                <div className="mt-2 max-h-64 space-y-2 overflow-auto">
                  {(documents || []).map((document) => (
                    <div key={document.id} className="flex justify-between gap-3 border-t border-slate-100 pt-2 text-[10px]">
                      <div><p className="font-semibold text-slate-800">{document.documentNumber} · {document.sourceType}</p><p className="text-slate-500">{document.sourceId} · {dateText(document.issueDate)}</p></div>
                      <p className="font-bold text-slate-900">{amountText(document.remainingAmount)}</p>
                    </div>
                  ))}
                  {!documents?.length && <p className="pt-2 text-[10px] text-slate-500">No open documents.</p>}
                </div>
              </details>
            ))}
          </div>
          <div className="space-y-2">
            <h3 className="text-xs font-bold text-slate-800">Admin-issued settlement requests</h3>
            {(data.settlementRequests || []).length ? data.settlementRequests.map((request) => (
              <article key={request.id} className="space-y-3 rounded-xl border border-slate-200 bg-white p-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-xs font-bold text-slate-900">
                      {request.direction === "COMPANY_COLLECTS" ? "Distributor pays company" : "Company pays distributor"} · {amountText(request.requestedAmount)}
                    </p>
                    <p className="mt-1 text-[10px] text-slate-500">
                      Request {request.id} · {dateText(request.createdAt)} · {request.status.replaceAll("_", " ")}
                    </p>
                    {request.requestNotes && <p className="mt-1 text-[10px] text-slate-600">{request.requestNotes}</p>}
                    {request.setoffAgreementReference && <p className="mt-1 text-[10px] text-slate-500">Set-off authority: {request.setoffAgreementReference}</p>}
                    {Array.isArray(request.allocationPlan) && request.allocationPlan.length > 0 && (
                      <div className="mt-2 border-t border-slate-100 pt-2">
                        <p className="text-[10px] font-bold text-slate-700">Saved document allocation</p>
                        {request.allocationPlan.map((allocation) => {
                          const document = [
                            ...(settlementPosition.receivableDocuments || []),
                            ...(settlementPosition.payableDocuments || []),
                          ].find((candidate) => candidate.id === allocation.documentId);
                          return (
                            <p key={`${allocation.side}:${allocation.allocationType}:${allocation.documentId}`} className="mt-1 text-[10px] text-slate-600">
                              {allocation.allocationType} · {allocation.side} · {document?.documentNumber || allocation.documentNumber || allocation.documentId} · {document?.sourceType || allocation.sourceType || "source unavailable"} · {amountText(allocation.amount)}
                            </p>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  {request.status === "REQUESTED" && request.direction === "COMPANY_COLLECTS" && (
                    <span className="rounded-full bg-amber-50 px-2.5 py-1 text-[10px] font-bold text-amber-800">Waiting for distributor transfer</span>
                  )}
                  {request.status === "PAYMENT_SENT" && (
                    <span className="rounded-full bg-amber-50 px-2.5 py-1 text-[10px] font-bold text-amber-800">Waiting for distributor acknowledgment</span>
                  )}
                  {request.status === "ACKNOWLEDGED" && (
                    <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-[10px] font-bold text-emerald-800">Receipt acknowledged</span>
                  )}
                </div>

                {request.status === "EVIDENCE_SUBMITTED" && (
                  <div className="space-y-2 rounded-lg border border-sky-200 bg-sky-50 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <p className="text-sky-950">Distributor transfer reference: <b>{request.transferReference || "—"}</b></p>
                      {request.evidenceUrl && <a href={request.evidenceUrl} target="_blank" rel="noreferrer" className="font-semibold text-blue-700 underline">View evidence</a>}
                    </div>
                    <p className="text-[10px] text-sky-950">
                      Uploaded evidence and transfer references are claims, not proof of receipt. Confirm the amount against the selected Treasury account before posting; partial or mismatched receipts are blocked.
                    </p>
                    <div className="flex flex-wrap items-end gap-2">
                      <label className="min-w-52 flex-1 text-[10px] font-semibold text-slate-700">
                        Actual amount received
                        <input
                          type="text"
                          inputMode="decimal"
                          autoComplete="off"
                          value={actualReceivedAmountByRequest[request.id] || ""}
                          onChange={(event) => setActualReceivedAmountByRequest((current) => ({
                            ...current,
                            [request.id]: event.target.value,
                          }))}
                          className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-2 text-xs"
                          required
                        />
                      </label>
                      <label className="min-w-52 flex-1 text-[10px] font-semibold text-slate-700">
                        Treasury account receiving funds
                        <select
                          value={accountByBatch[request.id] || ""}
                          onChange={(event) => setAccountByBatch((current) => ({ ...current, [request.id]: event.target.value }))}
                          className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-2 text-xs"
                        >
                          <option value="">Select an active NPR account</option>
                          {accounts.filter((account) =>
                            account.status === "ACTIVE" &&
                            account.currency === "NPR" &&
                            ["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase())
                          ).map((account) => <option key={account.id} value={account.id}>{account.accountName}</option>)}
                        </select>
                      </label>
                      <button type="button" disabled={busyBatchId === request.id} onClick={() => reviewSettlementRequest(request, "VERIFY")} className="rounded-lg bg-emerald-700 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50">Confirm receipt &amp; post</button>
                      <button type="button" disabled={busyBatchId === request.id} onClick={() => reviewSettlementRequest(request, "REJECT")} className="rounded-lg bg-rose-700 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50">Reject evidence</button>
                    </div>
                  </div>
                )}

                {request.status === "REQUESTED" && request.direction === "COMPANY_PAYS" && (
                  <div className="grid gap-2 rounded-lg border border-violet-200 bg-violet-50 p-3 sm:grid-cols-2">
                    <label className="text-[10px] font-semibold text-slate-700">
                      Completed transfer reference
                      <input
                        value={payoutFormByRequest[request.id]?.transferReference || ""}
                        onChange={(event) => setPayoutFormByRequest((current) => ({
                          ...current,
                          [request.id]: { ...current[request.id], transferReference: event.target.value },
                        }))}
                        maxLength={191}
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-2 text-xs"
                      />
                    </label>
                    <label className="text-[10px] font-semibold text-slate-700">
                      Treasury account paid from
                      <select
                        value={payoutFormByRequest[request.id]?.financialAccountId || ""}
                        onChange={(event) => setPayoutFormByRequest((current) => ({
                          ...current,
                          [request.id]: { ...current[request.id], financialAccountId: event.target.value },
                        }))}
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-2 py-2 text-xs"
                      >
                        <option value="">Select an active NPR account</option>
                        {accounts.filter((account) =>
                          account.status === "ACTIVE" &&
                          account.currency === "NPR" &&
                          ["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase())
                        ).map((account) => <option key={account.id} value={account.id}>{account.accountName}</option>)}
                      </select>
                    </label>
                    <label className="text-[10px] font-semibold text-slate-700 sm:col-span-2">
                      Reason for payout approval *
                      <textarea
                        value={payoutFormByRequest[request.id]?.reason || ""}
                        onChange={(event) => setPayoutFormByRequest((current) => ({
                          ...current,
                          [request.id]: { ...current[request.id], reason: event.target.value },
                        }))}
                        rows={2}
                        maxLength={2000}
                        className="mt-1 block w-full rounded-lg border border-slate-200 bg-white p-2 text-xs"
                      />
                    </label>
                    <label className="text-[10px] font-semibold text-slate-700 sm:col-span-2">
                      Transfer evidence (JPG/PNG)
                      <input
                        type="file"
                        accept="image/jpeg,.jfif,image/png,image/avif,.avif"
                        onChange={(event) => setPayoutFormByRequest((current) => ({
                          ...current,
                          [request.id]: { ...current[request.id], evidenceFile: event.target.files?.[0] || null },
                        }))}
                        className="mt-1 block w-full rounded-lg border border-slate-200 bg-white p-2 text-xs"
                      />
                    </label>
                    <button type="button" disabled={busyBatchId === request.id} onClick={() => recordPayoutTransfer(request)} className="justify-self-start rounded-lg bg-violet-800 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50 sm:col-span-2">
                      {busyBatchId === request.id ? "Submitting…" : "Request payout approval"}
                    </button>
                  </div>
                )}

                {request.transferReference && request.direction === "COMPANY_PAYS" && request.status !== "REQUESTED" && (
                  <div className="flex flex-wrap justify-between gap-2 border-t border-slate-100 pt-2 text-[10px] text-slate-600">
                    <span>Company transfer: {request.transferReference} · {request.financialAccount?.accountName || "Treasury"}</span>
                    {request.evidenceUrl && <a href={request.evidenceUrl} target="_blank" rel="noreferrer" className="font-semibold text-blue-700 underline">View payout evidence</a>}
                  </div>
                )}
              </article>
            )) : <p className="text-xs text-slate-500">No Admin-issued settlement requests.</p>}
          </div>
          <div className="space-y-2">
            <h3 className="text-xs font-bold text-slate-800">Unified settlement history</h3>
            {(data.settlements || []).length ? data.settlements.map((settlement) => (
              <details key={settlement.id} className="rounded-xl border border-slate-100 p-3">
                <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-3 text-xs">
                  <span className="font-bold text-slate-900">{settlement.direction.replaceAll("_", " ")} · {dateText(settlement.postedAt)}</span>
                  <span className="font-black text-slate-900">Cash {amountText(settlement.cashAmount)} · Offset {amountText(settlement.offsetAmount)}</span>
                </summary>
                <div className="mt-2 space-y-1 border-t border-slate-100 pt-2 text-[10px] text-slate-600">
                  <p>Ref {settlement.reference || "—"} · Set-off authority {settlement.setoffAgreementReference || "—"}</p>
                  <p>Journal {settlement.journalEntryId || "—"} · Cash transaction {settlement.cashTransactionId || "—"} · {settlement.financialAccount?.accountName || "No cash account"}</p>
                  {settlement.notes && <p>{settlement.notes}</p>}
                  {(settlement.allocations || []).map((allocation) => (
                    <p key={allocation.id}>
                      {allocation.allocationType || "PAYMENT"} {allocation.document?.side} · {allocation.document?.documentNumber} · {allocation.document?.sourceType} · {amountText(allocation.amount)}
                    </p>
                  ))}
                </div>
              </details>
            )) : <p className="text-xs text-slate-500">No unified settlements have been posted.</p>}
          </div>
          <div className="space-y-2">
            <h3 className="text-xs font-bold text-slate-800">Legacy refund offsets</h3>
            {(data.offsets || []).length ? data.offsets.map((offset) => (
              <div key={offset.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-100 p-3">
                <div>
                  <p className="text-xs font-bold text-slate-900">Admin approved · {dateText(offset.approvedAt)}</p>
                  {offset.notes && <p className="mt-1 text-[10px] text-slate-500">{offset.notes}</p>}
                  <p className="mt-1 text-[10px] text-slate-500">Journal {offset.journalEntryId}</p>
                </div>
                <p className="text-xs font-black text-slate-900">{amountText(offset.amount)}</p>
              </div>
            )) : <p className="text-xs text-slate-500">No approved offsets.</p>}
          </div>
          <div className="space-y-2">
            {(data.remittances || []).map((batch) => (
              <div key={batch.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-100 p-3">
                <div>
                  <p className="text-xs font-bold text-slate-900">{amountText(batch.amount)} · {batch.reference || "No reference"}</p>
                  <p className="mt-1 text-[10px] text-slate-500">
                    {dateText(batch.receivedAt)} · {batch.status} · {batch.settlementScope === "ONLINE_COD" ? "online COD only" : "all receivables"}
                  </p>
                  {batch.hasEvidence && (
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px]">
                      {evidenceUrlByBatch[batch.id] && (
                        <a className="font-semibold text-blue-700 underline" href={evidenceUrlByBatch[batch.id]} target="_blank" rel="noreferrer">
                          Open evidence
                        </a>
                      )}
                      <button
                        type="button"
                        disabled={loadingEvidenceBatchId === batch.id}
                        onClick={() => loadRemittanceEvidence(batch.id)}
                        className="font-semibold text-blue-700 underline disabled:opacity-50"
                      >
                        {loadingEvidenceBatchId === batch.id
                          ? "Preparing link…"
                          : evidenceUrlByBatch[batch.id] ? "Refresh secure link" : "Get secure evidence link"}
                      </button>
                      <span className="text-slate-500">Link expires in 5 minutes.</span>
                    </div>
                  )}
                  {batch.reviewNotes && <p className="mt-1 text-[10px] text-rose-700">Admin note: {batch.reviewNotes}</p>}
                </div>
                {batch.status === "PENDING_REVIEW" && (
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={accountByBatch[batch.id] || ""}
                      onChange={(event) => setAccountByBatch((current) => ({ ...current, [batch.id]: event.target.value }))}
                      className="max-w-48 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[10px]"
                    >
                      <option value="">Select treasury account</option>
                      {accounts.filter((account) =>
                        account.status === "ACTIVE" &&
                        account.currency === "NPR" &&
                        ["CASH", "BANK", "WALLET"].includes(String(account.accountType).toUpperCase())
                      ).map((account) => <option key={account.id} value={account.id}>{account.accountName}</option>)}
                    </select>
                    <button type="button" disabled={busyBatchId === batch.id} onClick={() => review(batch, "VERIFY")} className="rounded-lg bg-emerald-700 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50">Verify</button>
                    <button type="button" disabled={busyBatchId === batch.id} onClick={() => review(batch, "REJECT")} className="rounded-lg bg-rose-700 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50">Reject</button>
                  </div>
                )}
              </div>
            ))}
            {!data.remittances?.length && <p className="py-4 text-center text-xs text-slate-500">No distributor remittances submitted.</p>}
          </div>
        </>
      ) : <p className="py-5 text-center text-xs text-rose-600">Distributor remittance data is unavailable.</p>}
    </section>
  );
};

export const DistributorFinanceSection = ({ distributorId, token }) => {
  const [summary, setSummary] = useState(null);
  const [earningReconciliation, setEarningReconciliation] = useState(null);
  const [loading, setLoading] = useState(true);
  const [historyType, setHistoryType] = useState("transactions");
  const [refreshKey, setRefreshKey] = useState(0);
  const [reloadSummary, setReloadSummary] = useState(0);
  const endpoint = `${backendUrl}/api/admin/distributors/${distributorId}/finance`;
  const reconciliationEndpoint = `${backendUrl}/api/admin/distributors/${distributorId}/finance/earning-reconciliation`;

  const loadSummary = useCallback(async () => {
    setLoading(true);
    try {
      const response = await axios.get(endpoint, { headers: { token } });
      if (!response.data?.success) throw new Error(response.data?.message || "Unable to load financial summary.");
      setSummary(response.data);
    } catch (error) {
      console.error(error);
      toast.error(error.response?.data?.message || error.message || "Unable to load financial summary.");
      setSummary(null);
    } finally {
      setLoading(false);
    }
  }, [endpoint, token]);

  useEffect(() => { loadSummary(); }, [loadSummary, reloadSummary]);

  useEffect(() => {
    let active = true;
    axios.get(reconciliationEndpoint, { headers: { token }, params: { limit: 1000 } })
      .then((response) => {
        if (active && response.data?.success) setEarningReconciliation(response.data.report);
      })
      .catch((error) => {
        console.error(error);
        if (active) {
          setEarningReconciliation(null);
          toast.error(error.response?.data?.message || "Could not load historical earning reconciliation.");
        }
      });
    return () => { active = false; };
  }, [reconciliationEndpoint, token]);

  const historyUrl = historyType === "transactions"
    ? `${backendUrl}/api/admin/distributors/${distributorId}/finance/transactions`
    : historyType === "activity"
      ? `${backendUrl}/api/admin/distributors/${distributorId}/finance/activity`
      : `${backendUrl}/api/admin/distributors/${distributorId}/finance/settlements`;
  const historyResponseKey = historyType === "activity" ? "activities" : historyType;
  const summaryNetBalance = String(summary?.settlementPosition?.netBalance || "0");

  return (
    <div className="space-y-4">
      {loading ? <p className="rounded-xl border border-slate-200 bg-white px-5 py-10 text-center text-sm text-slate-500">Loading financial summary…</p> : summary ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {[
              ["Company receivable", summary.settlementPosition?.outstandingReceivable],
              ["Company payable", summary.settlementPosition?.outstandingPayable],
              [
                compareDecimalStrings(summaryNetBalance, "0") > 0 ? "Net due to company" : "Net due to distributor",
                absoluteDecimalString(summaryNetBalance),
              ],
              ["Pending COD remittance", summary.settlementPosition?.pendingRemittance],
            ].map(([label, value]) => <div key={label} className="rounded-xl border border-slate-200 bg-white p-4"><p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">{label}</p><p className="mt-1 text-lg font-black text-slate-900">{amountText(value)}</p></div>)}
          </div>
          <p className="text-xs text-slate-500">These balances include all open NPR accounting documents. The detailed FIFO settlement documents and settlement history appear below.</p>
          <div className="rounded-2xl border border-slate-200 bg-white p-5">
            <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="font-bold text-slate-900">Earnings overview</h2><p className="mt-1 text-xs text-slate-500">Based on the distributor financial statement and current rate card.</p></div><button type="button" onClick={() => setReloadSummary((value) => value + 1)} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">Refresh</button></div>
            <div className="mt-4 grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
              <p><span className="text-slate-500">Delivery earnings</span><br /><b>{amountText(summary.summary?.grossDeliveryEarnings)}</b></p>
              <p><span className="text-slate-500">Hub counter sales</span><br /><b>{amountText(subtractDecimalStrings(summary.summary?.counterSaleEarnings || "0", summary.summary?.counterSaleReturns || "0"))}</b></p>
              <p><span className="text-slate-500">Return fees</span><br /><b>{amountText(summary.summary?.returnFeesEarned)}</b></p>
              <p><span className="text-slate-500">Incentives</span><br /><b>{amountText(summary.summary?.earnedIncentives)}</b></p>
              <p><span className="text-slate-500">Sales commission</span><br /><b>{amountText(summary.summary?.salesCommissionEarnings)}</b></p>
              <p><span className="text-slate-500">Commission reversals</span><br /><b>{amountText(summary.summary?.salesCommissionReversals)}</b></p>
            </div>
          </div>
        </>
      ) : <p className="rounded-xl border border-rose-200 bg-white px-5 py-10 text-center text-sm text-rose-600">Financial summary is unavailable.</p>}

      <section className="rounded-2xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-bold text-slate-900">Historical earning reconciliation</h2>
            <p className="mt-1 text-xs text-slate-500">Read-only checks for delivery source coverage, immutable snapshots, payable documents, and journal links.</p>
          </div>
          <span className={`rounded-full px-3 py-1 text-xs font-bold ${
            earningReconciliation?.exceptionCount ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800"
          }`}>
            {earningReconciliation ? `${earningReconciliation.exceptionCount} exceptions` : "Loading"}
          </span>
        </div>
        {earningReconciliation?.truncated && (
          <p className="mt-3 text-xs font-semibold text-amber-800">The report reached its scan limit; not all historical earnings and completed delivery sources were examined.</p>
        )}
        {earningReconciliation?.cases?.length > 0 ? (
          <div className="mt-3 space-y-2">
            {earningReconciliation.cases.slice(0, 8).map((record) => (
              <details key={record.earningId || record.sourceKey} className="rounded-lg border border-amber-100 bg-amber-50/50 p-3">
                <summary className="cursor-pointer text-xs font-bold text-slate-800">
                  {record.serviceType} · Order {String(record.orderId).slice(0, 8)} · {amountText(record.payableAmount)} · {record.reasons.join(", ")}
                </summary>
                <p className="mt-2 break-all text-[10px] text-slate-500">Earning {record.earningId || "missing"} · Source {record.sourceKey || "historical row"} · Document {record.accountingDocumentId || "missing"} · Journal {record.journalEntryId || "missing"}</p>
                <p className="mt-1 text-xs leading-5 text-slate-700">{record.remediation}</p>
              </details>
            ))}
            {earningReconciliation.cases.length > 8 && (
              <p className="text-xs text-slate-500">Showing 8 of {earningReconciliation.exceptionCount} reported exceptions.</p>
            )}
          </div>
        ) : earningReconciliation ? (
          <p className="mt-3 text-xs text-emerald-800">No delivery-source, snapshot, or payable-document reconciliation exceptions were found in the scanned records.</p>
        ) : (
          <p className="mt-3 text-xs text-slate-500">Reconciliation report is unavailable.</p>
        )}
        <p className="mt-3 text-[10px] leading-4 text-slate-500">This report does not rewrite posted earnings. Use the existing audited settlement reconciliation workflow for verified legacy backfills; financial corrections require separate accounting documents.</p>
      </section>

      <DistributorCodRemittances distributorId={distributorId} token={token} />

      <div className="flex gap-2">
        {[["transactions", "Financial transactions"], ["settlements", "Earnings requests"], ["activity", "Settlement activity"]].map(([value, label]) => (
          <button key={value} type="button" onClick={() => { setHistoryType(value); setRefreshKey((current) => current + 1); }} className={`rounded-lg px-4 py-2 text-xs font-bold ${historyType === value ? "bg-slate-900 text-white" : "border border-slate-300 bg-white text-slate-600"}`}>{label}</button>
        ))}
      </div>
      <RecordList
        key={`${historyType}-${refreshKey}`}
        endpoint={historyUrl}
        responseKey={historyResponseKey}
        token={token}
        renderRecord={historyType === "transactions"
          ? (record) => <div className="flex flex-wrap justify-between gap-3"><div><p className="font-semibold text-slate-900">{record.description || record.type}</p><p className="mt-1 text-xs text-slate-500">{record.type} · Ref {record.referenceId || "—"} · {dateText(record.date)}</p><p className="mt-1 text-xs text-slate-500">{record.paymentMethod || record.status || ""}</p></div><p className={`font-bold ${compareDecimalStrings(record.netAmount || "0", "0") < 0 ? "text-rose-700" : "text-slate-900"}`}>{amountText(record.netAmount)}</p></div>
          : historyType === "activity"
            ? (record) => {
              const isEarningsRequest = record.activityType === "EARNINGS_REQUEST";
              const isNetRequest = record.activityType === "NET_BALANCE_REQUEST";
              const label = isEarningsRequest
                ? "Earnings settlement request"
                : isNetRequest
                  ? "Admin-issued net-balance request"
                  : "Net-balance settlement";
              const evidence = record.evidenceUrl || record.payouts?.find((payout) => payout.bankEvidenceReference)?.bankEvidenceReference;
              return (
                <div className="flex flex-wrap justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-slate-900">{label} · {record.direction?.replaceAll("_", " ") || record.status}</p>
                    <p className="mt-1 text-xs text-slate-500">Source {record.sourceId} · {dateText(record.occurredAt)} · {record.status?.replaceAll("_", " ")}</p>
                    {record.settlement?.id && <p className="mt-1 break-all text-[10px] text-slate-500">Posted settlement: {record.settlement.id}</p>}
                    {record.metadata?.earningDocumentIds?.length > 0 && (
                      <p className="mt-1 break-all text-[10px] text-slate-500">Source earning documents: {record.metadata.earningDocumentIds.join(", ")}</p>
                    )}
                    {(record.notes || record.requestNotes || record.adminNotes) && (
                      <p className="mt-1 text-xs text-slate-600">{record.notes || record.requestNotes || record.adminNotes}</p>
                    )}
                    {record.settlement?.setoffAgreementReference && (
                      <p className="mt-1 text-xs text-slate-500">Set-off authority: {record.settlement.setoffAgreementReference}</p>
                    )}
                    {record.externalPaymentReference && (
                      <p className="mt-1 text-xs text-slate-500">Transfer reference: {record.externalPaymentReference}</p>
                    )}
                    {record.transferReference && (
                      <p className="mt-1 text-xs text-slate-500">Transfer reference: {record.transferReference}</p>
                    )}
                    {evidence && (
                      <a href={evidence} target="_blank" rel="noreferrer" className="mt-1 inline-block text-xs font-semibold text-blue-700 underline">View evidence</a>
                    )}
                    {(record.settlement?.cashTransactionId || record.cashTransactionId || record.cashTransactions?.length > 0) && (
                      <p className="mt-1 break-all text-[10px] text-slate-500">
                        Cash transaction: {record.settlement?.cashTransactionId || record.cashTransactionId || record.cashTransactions.map((transaction) => transaction.id).join(", ")}
                      </p>
                    )}
                    {(record.settlement?.journalEntryId || record.journalEntryId || record.journalEntries?.length > 0) && (
                      <p className="mt-1 break-all text-[10px] text-slate-500">
                        Journal: {record.settlement?.journalEntryId || record.journalEntryId || record.journalEntries.map((journal) => `${journal.journalNumber || journal.id}`).join(", ")}
                      </p>
                    )}
                  </div>
                  <div className="text-right">
                    <p className="font-bold text-slate-900">{isEarningsRequest || isNetRequest ? "Requested" : "Cash settled"} {amountText(record.requestedAmount)}</p>
                    <p className="text-xs text-slate-600">Paid / received {amountText(record.paidAmount)}</p>
                    <p className="text-xs text-slate-600">Request remaining {amountText(record.remainingAmount)}</p>
                    {record.offsetAmount != null && <p className="text-xs text-slate-600">Offset {amountText(record.offsetAmount)}</p>}
                  </div>
                </div>
              );
            }
            : (record) => <div className="flex flex-wrap justify-between gap-3"><div><p className="font-semibold text-slate-900">Settlement request {record.id}</p><p className="mt-1 text-xs text-slate-500">Requested {dateText(record.requestedAt)}{record.settledAt ? ` · Settled ${dateText(record.settledAt)}` : ""}</p><p className="mt-1 text-xs text-slate-500">{record.notes || record.adminNotes || "No notes"}</p>{record.externalPaymentReference && <p className="mt-1 text-xs text-slate-500">Transfer ref: {record.externalPaymentReference}</p>}</div><div className="text-right"><p className="font-bold text-slate-900">{amountText(record.amount)}</p><p className="text-xs font-bold uppercase text-slate-500">{record.status}</p></div></div>}
        emptyMessage={historyType === "transactions" ? "No financial transactions are recorded." : historyType === "activity" ? "No distributor settlement activity is recorded." : "No earnings settlement requests are recorded."}
      />
    </div>
  );
};
