/* eslint-disable react/prop-types */
/* eslint-disable no-unused-vars */
import React, { useCallback, useEffect, useRef, useState, useMemo } from "react";
import axios from "axios";
import { backendUrl, currency } from "../App";
import { toast } from "react-toastify";
import { assets } from "../assets/assets";
import ShippingLabelModal from "../components/ShippingLabelModal";
import OrderReportModal from "../components/OrderReportModal";
import Pagination from "../components/Pagination";
import { Link, useLocation, useParams, useSearchParams } from "react-router-dom";
import { usePermissions } from "../auth/PermissionsContext";
import { isDeliveredNcmCodOrder } from "../utils/orderPaymentDisplay";
import { getSerializedUnitCodesForItem } from "../utils/serializedUnitCodes";

const ORDERS_PAGE_SIZE = 10;
const ADMIN_ORDER_STATUSES = [
  "All",
  "Order Placed",
  "Packing",
  "Shipped",
  "Out for delivery",
  "Customer Not Found",
  "Delivered",
  "Returned",
  "Cancelled",
];

// ─── Status Badge Styles ──────────────────────────────────────────────────────
const getStatusBadgeStyle = (status) => {
  switch (status) {
    case "Order Placed":      return "bg-blue-50 text-blue-700 border-blue-200";
    case "Packing":           return "bg-amber-50 text-amber-700 border-amber-200";
    case "Shipped":           return "bg-purple-50 text-purple-700 border-purple-200";
    case "Out for delivery":  return "bg-cyan-50 text-cyan-700 border-cyan-200";
    case "Customer Not Found": return "bg-amber-50 text-amber-800 border-amber-300";
    case "Delivered":         return "bg-emerald-50 text-emerald-700 border-emerald-200";
    case "Returned":          return "bg-purple-50 text-purple-700 border-purple-200";
    case "Cancelled":         return "bg-rose-50 text-rose-700 border-rose-200";
    default:                  return "bg-gray-50 text-gray-700 border-gray-200";
  }
};

// ─── Fulfillment Status Styles (Hub Monitor) ──────────────────────────────────
const getFulfillmentBadge = (fs) => {
  switch ((fs || "").toUpperCase()) {
    case "PENDING_ASSIGNMENT":        return "bg-rose-50 text-rose-700 border-rose-200";
    case "ASSIGNED":                   return "bg-amber-50 text-amber-700 border-amber-200";
    case "ACCEPTED":                   return "bg-blue-50 text-blue-700 border-blue-200";
    case "MANUFACTURING":
    case "PREPARING":                  return "bg-indigo-50 text-indigo-700 border-indigo-200";
    case "QUALITY_CHECK":
    case "PACKAGED":
    case "PACKED":                     return "bg-purple-50 text-purple-700 border-purple-200";
    case "SUBMISSION_PENDING":         return "bg-orange-50 text-orange-700 border-orange-200";
    case "READY_FOR_PICKUP":           return "bg-orange-50 text-orange-700 border-orange-200";
    case "NCM_CREATED":
    case "PICKUP_ORDER_CREATED":       return "bg-orange-50 text-orange-700 border-orange-200";
    case "PICKED_UP":
    case "PICKUP_CONFIRMED":           return "bg-teal-50 text-teal-700 border-teal-200";
    case "IN_TRANSIT":                 return "bg-sky-50 text-sky-700 border-sky-200";
    case "ARRIVED_AT_DESTINATION":     return "bg-cyan-50 text-cyan-700 border-cyan-200";
    case "OUT_FOR_DELIVERY":           return "bg-violet-50 text-violet-700 border-violet-200";
    case "CUSTOMER_NOT_FOUND":         return "bg-amber-50 text-amber-800 border-amber-300";
    case "DELIVERED":                  return "bg-emerald-50 text-emerald-700 border-emerald-200";
    case "RETURNED":                   return "bg-purple-50 text-purple-700 border-purple-200";
    case "RETURN_REQUESTED":           return "bg-rose-50 text-rose-700 border-rose-200";
    case "CANCELLED":                  return "bg-rose-50 text-rose-700 border-rose-200";
    case "FAILED":                     return "bg-red-50 text-red-700 border-red-200";
    default:                           return "bg-gray-50 text-gray-700 border-gray-200";
  }
};

const getFulfillmentLabel = (fs) => {
  switch ((fs || "").toUpperCase()) {
    case "PENDING_ASSIGNMENT":        return "Pending Hub";
    case "ASSIGNED":                   return "Hub Assigned";
    case "ACCEPTED":                   return "Hub Accepted";
    case "MANUFACTURING":
    case "PREPARING":                  return "In Production";
    case "QUALITY_CHECK":              return "Quality Check";
    case "PACKAGED":
    case "PACKED":                     return "Packaged";
    case "SUBMISSION_PENDING":         return "NCM Submitting";
    case "NCM_CREATED":
    case "PICKUP_ORDER_CREATED":       return "Courier Booked";
    case "READY_FOR_PICKUP":           return "Ready for Pickup";
    case "PICKED_UP":
    case "PICKUP_CONFIRMED":           return "Picked Up";
    case "IN_TRANSIT":                 return "In Transit";
    case "ARRIVED_AT_DESTINATION":     return "Arrived at Hub";
    case "OUT_FOR_DELIVERY":           return "Out for Delivery";
    case "CUSTOMER_NOT_FOUND":         return "Customer Not Found";
    case "DELIVERED":                  return "Delivered";
    case "RETURNED":                   return "Returned & Refunded";
    case "RETURN_REQUESTED":           return "Return Requested";
    case "CANCELLED":                  return "Cancelled";
    case "FAILED":                     return "Failed";
    default:                           return fs ? fs.replace(/_/g, " ") : "Unknown";
  }
};

const getAdminFulfillmentChoices = (assignment) => {
  if (!assignment) return [];
  const stages = assignment.distributor
    ? ["assigned", "accepted", "quality_check", "letter_ready", "checklist_complete", "packed", "package_details_complete"]
    : ["assigned", "accepted", "preparing", "quality_check", "letter_ready", "checklist_complete", "packed", "package_details_complete"];
  let current = String(assignment.status || "").toLowerCase();
  if (current === "pending_acceptance") current = "assigned";
  if (assignment.distributor && current === "preparing") current = "accepted";
  const currentIndex = stages.indexOf(current);
  if (currentIndex < 0) return [];
  return [stages[currentIndex + 1]].filter(Boolean);
};

const parseFulfillmentNotes = (notes) => {
  if (!notes) return {};
  if (typeof notes === "object") return notes;
  try {
    const parsed = JSON.parse(notes);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

const getAdminChecklistFields = (assignment) => [
  ["productVerified", "Product verified"],
  ["sizeColorVerified", "Size and color verified"],
  ...(!assignment?.distributor
    ? [["stitchingVerified", "Stitching verified"], ["brandingVerified", "Branding verified"]]
    : []),
  ["qualityVerified", "Quality verified"],
  ["customerLetterIncluded", "Customer letter included"],
  ["addressVerified", "Delivery address verified"],
  ["packagingMaterialsVerified", "Packaging materials verified"],
];

const isAdminCreatedOrder = (order) => {
  if (order.orderType === "ADMIN_DIRECT") return true;
  try {
    const reward = typeof order.rewardApplied === "string"
      ? JSON.parse(order.rewardApplied)
      : order.rewardApplied;
    return reward?.adminCreated === true;
  } catch (error) {
    console.warn("Order reward metadata could not be parsed.", { orderId: order._id || order.id, error });
    return false;
  }
};

const getPaymentAccountTypes = (tenderMethod, codReceipt) => {
  if (!codReceipt) return ["BANK", "WALLET"];
  return {
    CASH: ["CASH"],
    BANK_TRANSFER: ["BANK"],
    QR_PAYMENT: ["BANK", "WALLET"],
  }[tenderMethod] || [];
};

const isNcmDeliveryDispatched = (delivery) => {
  if (delivery?.ncmOrderId == null) return false;
  if (delivery.ncmReconciliationRequired) return true;
  const allowedStates = ["BOOKED", "NCM_CREATED", "PICKUP_CONFIRMED", "IN_TRANSIT", "ARRIVED_AT_DESTINATION"];
  const state = String(delivery.state || "").trim().toUpperCase();
  const status = String(delivery.ncmStatus || "")
    .trim()
    .toUpperCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  const dispatchedStatuses = [
    "SENT FOR DELIVERY",
    "OUT FOR DELIVERY",
    "CUSTOMER NOT FOUND",
    "DELIVERY ATTEMPT FAILED",
    "UNDELIVERED",
    "DELIVERED",
    "RETURNED",
    "RETURN REQUESTED",
  ];
  return !allowedStates.includes(state) || dispatchedStatuses.includes(status);
};

const parseRequestOrderItems = (items) => {
  if (Array.isArray(items)) return items.filter((item) => item && typeof item === "object");
  if (typeof items !== "string") return [];
  try {
    const parsed = JSON.parse(items);
    return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item === "object") : [];
  } catch {
    return [];
  }
};

const requestOrderItemKey = (item) => [
  String(item.orderId || ""),
  String(item.productId || item._id || item.id || ""),
  String(item.size || "").trim().toLowerCase(),
  String(item.color || "").trim().toLowerCase(),
].join("|");

const toAdminOrderCardData = (order) => ({
  ...order,
  _id: order.id,
  delivery: order.deliveryOrder || null,
  assignedDistributorId: order.orderAssignment?.distributorId || order.distributorId || null,
  paperBill: order.paperBill || order.orderAssignment || null,
  distributorAssignment: order.orderAssignment || null,
});

const getPaperBillSummary = (record = {}) => {
  const bill = record.paperBill || record;
  const status = bill.paperBillStatus || bill.status || "NOT_SELECTED";
  const documentType = bill.paperBillDocumentType || bill.documentType;
  const billMedium = bill.billMedium || "NOT_SELECTED";
  const number = bill.paperBillNumber || bill.number;
  const requested = bill.paperBillRequested ?? bill.requested ?? false;
  const issued = Boolean(
    number &&
    ["ISSUED", "VOIDED", "CREDITED", "PARTIALLY_CREDITED"].includes(status) &&
    ["VAT_TAX_INVOICE", "PAN_BILL"].includes(documentType)
  );
  const typeLabel = documentType === "VAT_TAX_INVOICE"
    ? "VAT bill"
    : documentType === "PAN_BILL"
      ? "PAN bill"
      : "Internal sales record";
  let label = "Bill choice not recorded";
  if (issued && status === "VOIDED") label = `${typeLabel} voided / reverted`;
  else if (issued) label = `${typeLabel} issued`;
  else if (billMedium === "ELECTRONIC" && status === "ELECTRONIC_PENDING") label = "Electronic e-bill pending IRD confirmation";
  else if (billMedium === "ELECTRONIC" && status === "ELECTRONIC_ISSUED") label = "Electronic e-bill issued";
  else if (requested) label = "Bill requested; number not recorded";
  else if (billMedium === "NONE" || status === "NO_PHYSICAL_COPY") {
    label = billMedium === "LEGACY_NO_PHYSICAL"
      ? "Legacy: no physical copy; e-bill status unknown"
      : "No statutory bill";
  }

  return {
    label,
    number,
    issuedAt: bill.paperBillIssuedAt || bill.issuedAt || null,
    voidedAt: bill.paperBillVoidedAt || bill.voidedAt || null,
    voidReason: bill.paperBillVoidReason || bill.voidReason || null,
    adjustedAt: bill.paperBillAdjustedAt || bill.adjustedAt || null,
    adjustmentReason: bill.paperBillAdjustmentReason || bill.adjustmentReason || null,
    status,
    billMedium,
  };
};

// ─── ORDER CARD — Admin-managed (with full controls) ─────────────────────────
const AdminOrderCard = ({
  order,
  isSelected,
  toggleSelect,
  onPrint,
  customerLoyaltyMap,
}) => {
  const customerFullName = (order.address?.firstName || "")
    .concat(" ")
    .concat(order.address?.lastName || "")
    .trim();

  const isNewOrder = order.status === "Order Placed";
  const orderDateStr = new Date(order.date).toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });

  const itemsSubtotal = (order.items || []).reduce(
    (acc, it) => acc + (Number(it.purchasedUnitPrice ?? it.price ?? 0) * Number(it.quantity || 1)),
    0
  );
  const deliveryFee = Math.max(0, Math.round(Number(order.amount || 0) - itemsSubtotal));

  return (
    <div
      className={`bg-white rounded-xl border transition-all shadow-xs hover:shadow-md ${
        isSelected
          ? "border-indigo-500 ring-2 ring-indigo-200"
          : isNewOrder
          ? "border-blue-300 ring-1 ring-blue-100"
          : "border-gray-200"
      }`}
    >
      {/* Top Bar */}
      <div className="px-5 py-3 border-b border-gray-100 bg-gray-50/60 rounded-t-xl flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2.5">
          <input
            type="checkbox"
            checked={isSelected}
            onChange={() => toggleSelect(order._id)}
            className="rounded text-indigo-600 cursor-pointer w-4 h-4"
          />
          {isNewOrder && (
            <span className="px-2 py-0.5 bg-blue-600 text-white text-[10px] font-extrabold rounded-md uppercase tracking-wider animate-pulse">
              NEW
            </span>
          )}
          <span className="font-mono font-bold text-gray-900">
            #{order.orderReference}
          </span>
          <span className="text-gray-400">•</span>
          <span className="text-gray-500">{orderDateStr}</span>
          {order.address?.source && (
            <span className="px-2 py-0.5 bg-purple-50 text-purple-700 border border-purple-200 rounded-md text-[10px] font-bold">
              {order.address.source}
              {order.address.socialUsername && ` (@${order.address.socialUsername})`}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onPrint([order])}
            className="flex items-center gap-1.5 px-3 py-1 bg-white hover:bg-indigo-50 border border-indigo-200 text-indigo-700 rounded-md text-xs font-semibold shadow-2xs transition-all"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
            </svg>
            Print Courier Slip
          </button>

          <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${getStatusBadgeStyle(order.status)}`}>
            {order.status}
          </span>

        </div>
      </div>

      {/* Body */}
      <div className="p-5 grid grid-cols-1 md:grid-cols-12 gap-5 text-xs">
        {/* Items */}
        <div className="md:col-span-5 space-y-2 border-b md:border-b-0 md:border-r border-gray-100 pb-4 md:pb-0 md:pr-4">
          <div className="flex items-center gap-2 mb-2">
            <img className="w-6 h-6 opacity-70" src={assets.parcel_icon} alt="Parcel" />
            <span className="font-bold text-gray-800 uppercase text-[11px] tracking-wide">
              Order Items ({order.items?.length || 0})
            </span>
          </div>
          <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
            {order.items?.map((item, idx) => (
              <div key={idx} className="flex items-center justify-between p-2 rounded-lg bg-gray-50/80 border border-gray-100">
                <div className="flex items-center gap-2.5">
                  {item.image?.[0] ? (
                    <img src={item.image[0]} alt={item.name} className="w-9 h-9 object-cover rounded border border-gray-200" />
                  ) : (
                    <div className="w-9 h-9 bg-gray-200 rounded flex items-center justify-center text-[10px] text-gray-500">Item</div>
                  )}
                  <div className="min-w-0">
                    <p className="font-bold text-gray-800 line-clamp-1">{item.name}</p>
                    <div className="flex items-center gap-1.5 text-[11px] text-gray-500">
                      <span>Qty: <strong className="text-gray-700">{item.quantity}</strong></span>
                      {item.size && <span className="bg-white border border-gray-200 px-1 py-0.2 rounded text-[10px] font-semibold text-gray-700">{item.size}</span>}
                      {item.color && <span className="bg-white border border-gray-200 px-1 py-0.2 rounded text-[10px] font-medium text-gray-600">{item.color}</span>}
                    </div>
                    {getSerializedUnitCodesForItem(order.serializedUnitSales, item).length > 0 && (
                      <p className="mt-1 break-all font-mono text-[10px] text-slate-600">
                        Unit code(s): {getSerializedUnitCodesForItem(order.serializedUnitSales, item).join(", ")}
                      </p>
                    )}
                  </div>
                </div>
                <div className="text-right whitespace-nowrap">
                  <p className="font-bold text-gray-800">{currency} {((item.purchasedUnitPrice || item.price || 0) * (item.quantity || 1))}</p>
                  <p className="text-[10px] text-gray-500">{item.quantity} x {currency}{item.purchasedUnitPrice || item.price}</p>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Customer */}
        <div className="md:col-span-4 border-b md:border-b-0 md:border-r border-gray-100 pb-4 md:pb-0 md:pr-4">
          <span className="font-bold text-gray-800 uppercase text-[11px] tracking-wide block mb-2">Recipient & Destination</span>
          <div className="space-y-1 text-gray-700">
            <div className="flex items-center gap-2 flex-wrap">
              <p className="font-extrabold text-gray-900 text-sm">{customerFullName}</p>
              {(() => {
                const lvl = customerLoyaltyMap[order.userId] || customerLoyaltyMap[order.address?.email?.toLowerCase()];
                if (!lvl) return null;
                return (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold border flex items-center gap-1"
                    style={{ backgroundColor: `${lvl.color || "#3B82F6"}15`, color: lvl.color || "#3B82F6", borderColor: `${lvl.color || "#3B82F6"}40` }}>
                    <span>{lvl.badgeIcon || "⭐"}</span><span>{lvl.name}</span>
                  </span>
                );
              })()}
            </div>
            <p className="font-semibold text-indigo-700">📞 {order.address?.phone}</p>
            {order.address?.email && <p className="text-gray-500 text-[11px]">✉️ {order.address.email}</p>}
            {order.address?.source && (
              <p className="text-[11px] text-purple-700 font-semibold">Channel: <strong>{order.address.source}</strong>
                {order.address.socialUsername && <span className="text-purple-500"> (@{order.address.socialUsername})</span>}
              </p>
            )}
            <p className="text-gray-700 pt-1">{order.address?.street}</p>
            {order.address?.landmark && (
              <div className="my-1.5 p-1.5 bg-yellow-50/80 border border-yellow-300 rounded text-yellow-900 text-[11px] font-medium flex items-start gap-1">
                <div><span className="font-bold">Landmark: </span>{order.address.landmark}</div>
              </div>
            )}
            <p className="text-gray-600 font-medium">{order.address?.city}, {order.address?.state}</p>
            <p className="text-gray-500 text-[11px]">{order.address?.country || "Nepal"} {order.address?.zipcode ? `(${order.address.zipcode})` : ""}</p>
          </div>
        </div>

        {/* Payment + Status Controls */}
        <div className="md:col-span-3 flex flex-col justify-between">
          <div className="space-y-1 bg-gray-50 p-3 rounded-lg border border-gray-100 text-xs">
            <div className="flex justify-between items-center text-gray-600">
              <span>Items Subtotal:</span>
              <span className="font-semibold text-gray-800">{currency} {itemsSubtotal}</span>
            </div>
            <div className="flex justify-between items-center text-gray-600">
              <span>Delivery Fee:</span>
              <span className="font-semibold text-gray-800">{deliveryFee > 0 ? `${currency} ${deliveryFee}` : "FREE"}</span>
            </div>
            <div className="pt-1.5 border-t border-gray-200 flex justify-between items-center">
              <span className="font-bold text-gray-900">Total:</span>
              <span className="text-base font-extrabold text-indigo-700">{currency} {order.amount}</span>
            </div>
            <div className="pt-1 border-t border-gray-100 flex justify-between items-center text-[11px]">
              <span className="text-gray-500">Method:</span>
              <span className="font-bold text-gray-800">{order.paymentMethod}</span>
            </div>
            <div className="flex justify-between items-center text-[11px]">
              <span className="text-gray-500">Payment:</span>
              <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${order.payment ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"}`}>
                {order.payment ? "Done" : "Pending (COD)"}
              </span>
            </div>
          </div>
          {(() => {
            const bill = getPaperBillSummary(order);
            return (
              <div className="mt-2 rounded-lg border border-slate-200 bg-white p-2.5 text-[10px]">
                <p className="font-bold uppercase tracking-wide text-slate-600">Customer bill</p>
                <p className="mt-1 font-semibold text-slate-800">{bill.label}</p>
                {bill.number && <p className="mt-1 font-mono text-slate-600">No. {bill.number}</p>}
                {bill.issuedAt && <p className="mt-1 text-slate-500">Issued {new Date(bill.issuedAt).toLocaleString()}</p>}
                {bill.voidReason && <p className="mt-1 text-amber-700">{bill.voidReason}</p>}
                {bill.adjustmentReason && <p className="mt-1 text-amber-700">{bill.adjustmentReason}</p>}
              </div>
            );
          })()}

          <p className="mt-3 text-[10px] text-gray-500">Fulfilment is handled by the manufacturer hub.</p>
        </div>
      </div>
    </div>
  );
};

// ─── ORDER CARD — Hub Monitor (read-only) ────────────────────────────────────
const MonitorOrderCard = ({ order, onPrint, customerLoyaltyMap }) => {
  const customerFullName = (order.address?.firstName || "")
    .concat(" ")
    .concat(order.address?.lastName || "")
    .trim();

  const orderDateStr = new Date(order.date).toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });

  const itemsSubtotal = (order.items || []).reduce(
    (acc, it) => acc + (Number(it.purchasedUnitPrice ?? it.price ?? 0) * Number(it.quantity || 1)),
    0
  );

  const fs = order.fulfillmentStatus || "PENDING_ASSIGNMENT";

  return (
    <div className="bg-white rounded-xl border border-gray-200 shadow-xs hover:shadow-md transition-all">
      {/* Top Bar */}
      <div className="px-5 py-3 border-b border-gray-100 bg-slate-50/60 rounded-t-xl flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2.5">
          <span className="font-mono font-bold text-gray-900">#{order.orderReference}</span>
          <span className="text-gray-400">•</span>
          <span className="text-gray-500">{orderDateStr}</span>
          {order.address?.source && (
            <span className="px-1.5 py-0.5 bg-purple-50 text-purple-700 border border-purple-200 rounded text-[10px] font-bold">
              {order.address.source}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {/* Fulfillment Status */}
          <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${getFulfillmentBadge(fs)}`}>
            {getFulfillmentLabel(fs)}
          </span>

          {/* Live NCM Courier Tracking Pill */}
          {order.deliveryOrder?.ncmOrderId && (
            <span
              title={`NCM Order #${order.deliveryOrder.ncmOrderId}`}
              className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-50 text-sky-700 border border-sky-200 text-[10px] font-bold"
            >
              NCM #{order.deliveryOrder.ncmOrderId}
              {order.deliveryOrder.ncmStatus && (
                <span className="ml-1 opacity-75">· {order.deliveryOrder.ncmStatus}</span>
              )}
            </span>
          )}

          {/* Print */}
          <button
            type="button"
            onClick={() => onPrint([order])}
            className="flex items-center gap-1 px-2 py-1 bg-white hover:bg-gray-50 border border-gray-200 text-gray-700 rounded-md text-[11px] font-semibold transition-all"
          >
            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
            </svg>
            Print
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="p-4 grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
        {/* Items summary */}
        <div>
          <span className="text-[10px] font-bold uppercase text-gray-400 tracking-wider block mb-1.5">Items ({order.items?.length || 0})</span>
          <div className="space-y-1 max-h-32 overflow-y-auto">
            {order.items?.map((item, idx) => (
              <div key={idx} className="flex items-center gap-2">
                {item.image?.[0] && <img src={item.image[0]} alt={item.name} className="w-7 h-7 object-cover rounded border border-gray-100 flex-shrink-0" />}
                <span className="text-gray-700 line-clamp-1 flex-1">{item.name}</span>
                <span className="text-gray-500 whitespace-nowrap">×{item.quantity}</span>
                {item.size && <span className="text-[10px] bg-gray-100 px-1 py-0.2 rounded">{item.size}</span>}
                {getSerializedUnitCodesForItem(order.serializedUnitSales, item).length > 0 && (
                  <span className="font-mono text-[9px] text-slate-500">
                    {getSerializedUnitCodesForItem(order.serializedUnitSales, item).join(", ")}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Customer + Destination */}
        <div>
          <span className="text-[10px] font-bold uppercase text-gray-400 tracking-wider block mb-1.5">Customer</span>
          <p className="font-bold text-gray-900">{customerFullName || "—"}</p>
          <p className="text-indigo-700 font-semibold">📞 {order.address?.phone}</p>
          {order.address?.landmark && (
            <p className="text-amber-800 text-[11px] mt-0.5">{order.address.landmark}</p>
          )}
          <p className="text-gray-600 mt-0.5">{order.address?.city}, {order.address?.state}</p>
        </div>

        {/* Financial + Read-only notice */}
        <div>
          <span className="text-[10px] font-bold uppercase text-gray-400 tracking-wider block mb-1.5">Payment</span>
          <p className="font-extrabold text-gray-900 text-sm">{currency} {order.amount}</p>
          <p className="text-gray-500">{order.paymentMethod}</p>
          <span className={`inline-block mt-1 px-1.5 py-0.5 rounded text-[10px] font-bold ${order.payment ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"}`}>
            {order.payment ? "Paid" : "COD - Pending"}
          </span>
          {(() => {
            const bill = getPaperBillSummary(order);
            return (
              <div className="mt-3 rounded-lg border border-slate-200 bg-white p-2.5 text-[10px]">
                <p className="font-bold uppercase tracking-wide text-slate-600">Customer bill</p>
                <p className="mt-1 font-semibold text-slate-800">{bill.label}</p>
                {bill.number && <p className="mt-1 font-mono text-slate-600">No. {bill.number}</p>}
                {bill.issuedAt && <p className="mt-1 text-slate-500">Issued {new Date(bill.issuedAt).toLocaleString()}</p>}
                {bill.voidedAt && <p className="mt-1 text-amber-700">Voided {new Date(bill.voidedAt).toLocaleString()}{bill.voidReason ? ` · ${bill.voidReason}` : ""}</p>}
                {bill.adjustmentReason && <p className="mt-1 text-amber-700">{bill.adjustmentReason}</p>}
              </div>
            );
          })()}
          <div className="mt-3 rounded-lg border border-indigo-100 bg-indigo-50/60 p-2.5 text-[10px]">
            <p className="font-bold uppercase tracking-wide text-indigo-700">Distributor assignment</p>
            {order.distributorAssignment?.initial ? (
              <p className="mt-1 text-gray-600">
                Initially assigned to{" "}
                <span className="font-bold text-gray-900">
                  {order.distributorAssignment.initial.distributorName || "Distributor name unavailable"}
                </span>
              </p>
            ) : (
              <p className="mt-1 text-gray-500">Initial distributor history is not available for this order.</p>
            )}
            {order.distributorAssignment?.changed && (
              <p className="mt-1 text-gray-600">
                {order.distributorAssignment.current?.status === "rejected" ? "Most recently assigned to " : "Currently assigned to "}
                <span className="font-bold text-gray-900">
                  {order.distributorAssignment.current?.distributorName || "Distributor name unavailable"}
                </span>
                {order.distributorAssignment.current?.status === "rejected" && " (rejected)"}
              </p>
            )}
            {!order.distributorAssignment?.changed && order.distributorAssignment?.current && (
              <p className="mt-1 text-gray-600">
                {order.distributorAssignment.current.status === "rejected" ? "Most recently assigned to " : "Current distributor "}
                <span className="font-bold text-gray-900">
                  {order.distributorAssignment.current.distributorName || "name unavailable"}
                </span>
                {order.distributorAssignment.current.status === "rejected" && " (rejected)"}
              </p>
            )}
            {!order.distributorAssignment?.current && (
              <p className="mt-1 text-gray-600">No distributor is currently assigned.</p>
            )}
          </div>
          {/* Read-only notice */}
          <div className="mt-3 p-2 bg-slate-50 border border-slate-200 rounded-lg text-[10px] text-slate-500 flex items-start gap-1.5">
            <span>🔒</span>
            <span>Managed by the assigned distributor hub. Fulfillment status changes are recorded in the order history.</span>
          </div>
        </div>
      </div>
    </div>
  );
};

// ─── MAIN COMPONENT ───────────────────────────────────────────────────────────
const Orders = ({ token }) => {
  // Active tab: "admin" = admin-created orders, "monitor" = all orders hub monitor
  const [activeTab, setActiveTab] = useState("admin");

  // Admin Orders (admin-created only)
  const [adminOrders, setAdminOrders] = useState([]);
  const [loadingAdmin, setLoadingAdmin] = useState(true);
  const [adminPage, setAdminPage] = useState(1);
  const [adminPagination, setAdminPagination] = useState(null);

  // All Orders (hub monitor view)
  const [allOrders, setAllOrders] = useState([]);
  const [loadingMonitor, setLoadingMonitor] = useState(false);
  const [monitorPage, setMonitorPage] = useState(1);
  const [monitorPagination, setMonitorPagination] = useState(null);

  // Shared UI state
  const [selectedStatus, setSelectedStatus] = useState("All");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedOrderIds, setSelectedOrderIds] = useState(new Set());
  const [printOrdersList, setPrintOrdersList] = useState(null);
  const [reportOrders, setReportOrders] = useState(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [customerLoyaltyMap, setCustomerLoyaltyMap] = useState({});

  // Monitor-specific filters
  const [monitorFulfillmentFilter, setMonitorFulfillmentFilter] = useState("All");
  const [monitorSearchQuery, setMonitorSearchQuery] = useState("");

  const fetchCustomerLoyalty = async () => {
    try {
      if (!token) return;
      const res = await axios.get(`${backendUrl}/api/customer/list`, { headers: { token } });
      if (res.data.success && res.data.customers) {
        const map = {};
        res.data.customers.forEach((c) => {
          if (c.id) map[c.id] = c.currentLevel;
          if (c.email) map[c.email.toLowerCase()] = c.currentLevel;
        });
        setCustomerLoyaltyMap(map);
      }
    } catch (e) { console.error("Error fetching loyalty map:", e); }
  };

  // Fetch admin-created orders
  const fetchAdminOrders = async (requestedPage = adminPage) => {
    if (!token) return;
    try {
      setLoadingAdmin(true);
      const response = await axios.post(
        backendUrl + "/api/order/admin-list",
        {},
        {
          headers: { token },
          params: {
            page: requestedPage,
            limit: ORDERS_PAGE_SIZE,
            status: selectedStatus === "All" ? undefined : selectedStatus,
            search: searchQuery.trim() || undefined,
          },
        },
      );
      if (response.data.success) {
        setAdminOrders(response.data.orders || []);
        setAdminPagination(response.data.pagination || null);
      } else {
        toast.error(response.data.message);
      }
    } catch (error) {
      toast.error(error.response?.data?.message || error.message);
    } finally {
      setLoadingAdmin(false);
    }
  };

  // Fetch all orders (hub monitor)
  const fetchAllOrders = async (requestedPage = monitorPage) => {
    if (!token) return;
    try {
      setLoadingMonitor(true);
      const response = await axios.post(
        backendUrl + "/api/order/list",
        {},
        {
          headers: { token },
          params: {
            page: requestedPage,
            limit: ORDERS_PAGE_SIZE,
            fulfillmentStatus: monitorFulfillmentFilter === "All" ? undefined : monitorFulfillmentFilter,
            search: monitorSearchQuery.trim() || undefined,
          },
        },
      );
      if (response.data.success) {
        setAllOrders(response.data.orders || []);
        setMonitorPagination(response.data.pagination || null);
      } else {
        toast.error(response.data.message);
      }
    } catch (error) {
      toast.error(error.response?.data?.message || error.message);
    } finally {
      setLoadingMonitor(false);
    }
  };

  const handleOpenOrderReport = async () => {
    if (!token) return;
    setLoadingReport(true);
    try {
      const isAdminOrdersTab = activeTab === "admin";
      const endpoint = isAdminOrdersTab ? "/api/order/admin-list" : "/api/order/list";
      const params = isAdminOrdersTab
        ? {
            status: selectedStatus === "All" ? undefined : selectedStatus,
            search: searchQuery.trim() || undefined,
          }
        : {
            fulfillmentStatus: monitorFulfillmentFilter === "All" ? undefined : monitorFulfillmentFilter,
            search: monitorSearchQuery.trim() || undefined,
          };
      const orders = [];
      let totalPages = 1;
      for (let page = 1; page <= totalPages; page += 1) {
        const response = await axios.post(
          `${backendUrl}${endpoint}`,
          {},
          { headers: { token }, params: { ...params, page, limit: 50 } },
        );
        if (!response.data.success) {
          throw new Error(response.data.message || "Could not load orders for the report.");
        }
        orders.push(...(response.data.orders || []));
        totalPages = Math.max(1, Number(response.data.pagination?.totalPages) || 1);
      }
      const reportRows = isAdminOrdersTab ? orders : orders.filter((order) => !isAdminCreatedOrder(order));
      if (!reportRows.length) {
        toast.info("No orders match the current list filters.");
        return;
      }
      setReportOrders(reportRows);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Could not prepare the order report.");
    } finally {
      setLoadingReport(false);
    }
  };

  useEffect(() => {
    fetchAdminOrders();
    fetchCustomerLoyalty();
    const interval = setInterval(() => {
      fetchAdminOrders();
      fetchCustomerLoyalty();
      if (activeTab === "monitor") fetchAllOrders();
    }, 15000);
    return () => clearInterval(interval);
  }, [token, activeTab, adminPage, monitorPage, selectedStatus, searchQuery, monitorFulfillmentFilter, monitorSearchQuery]);

  // Lazy-load monitor tab
  useEffect(() => {
    if (activeTab === "monitor" && allOrders.length === 0) {
      fetchAllOrders();
    }
  }, [activeTab, allOrders.length]);

  // ── Admin Orders filtering ──
  const filteredAdminOrders = useMemo(() => {
    return adminOrders.filter((order) => {
      if (selectedStatus !== "All" && order.status !== selectedStatus) return false;
      if (searchQuery.trim()) {
        const query = searchQuery.toLowerCase();
        const fullName = `${order.address?.firstName || ""} ${order.address?.lastName || ""}`.toLowerCase();
        const phone = (order.address?.phone || "").toLowerCase();
        const city = (order.address?.city || "").toLowerCase();
        const orderIds = `${order.orderReference || ""} ${order._id || ""}`.toLowerCase();
        return fullName.includes(query) || phone.includes(query) || city.includes(query) || orderIds.includes(query);
      }
      return true;
    });
  }, [adminOrders, selectedStatus, searchQuery]);

  const newAdminOrders = useMemo(() => adminOrders.filter((o) => o.status === "Order Placed"), [adminOrders]);

  // ── Monitor Orders filtering ──
  const FULFILLMENT_FILTERS = ["All", "PENDING_ASSIGNMENT", "ASSIGNED", "ACCEPTED", "PREPARING", "PACKAGED", "READY_FOR_PICKUP", "IN_TRANSIT", "DELIVERED"];

  const filteredMonitorOrders = useMemo(() => {
    return allOrders.filter((order) => {
      // Exclude admin-created orders from monitor (they're in the admin tab)
      if (isAdminCreatedOrder(order)) return false;

      if (monitorFulfillmentFilter !== "All" && (order.fulfillmentStatus || "PENDING_ASSIGNMENT") !== monitorFulfillmentFilter) return false;

      if (monitorSearchQuery.trim()) {
        const query = monitorSearchQuery.toLowerCase();
        const fullName = `${order.address?.firstName || ""} ${order.address?.lastName || ""}`.toLowerCase();
        const phone = (order.address?.phone || "").toLowerCase();
        const city = (order.address?.city || "").toLowerCase();
        const orderIds = `${order.orderReference || ""} ${order._id || ""}`.toLowerCase();
        return fullName.includes(query) || phone.includes(query) || city.includes(query) || orderIds.includes(query);
      }
      return true;
    });
  }, [allOrders, monitorFulfillmentFilter, monitorSearchQuery]);

  // ── Select/Print helpers ──
  const toggleSelectOrder = (id) => {
    setSelectedOrderIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    const current = filteredAdminOrders;
    if (selectedOrderIds.size === current.length && current.length > 0) {
      setSelectedOrderIds(new Set());
    } else {
      setSelectedOrderIds(new Set(current.map((o) => o._id)));
    }
  };

  const handlePrintSelected = () => {
    const selected = adminOrders.filter((o) => selectedOrderIds.has(o._id));
    if (selected.length === 0) { toast.info("Please select at least one order to print."); return; }
    setPrintOrdersList(selected);
  };

  const handlePrintAllNew = () => {
    if (newAdminOrders.length === 0) { toast.info("No new orders."); return; }
    setPrintOrdersList(newAdminOrders);
  };

  const loading = activeTab === "admin" ? loadingAdmin : loadingMonitor;

  return (
    <div className="pb-16">
      {/* ── Header ── */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6">
        <div>
          <h2 className="font-display text-2xl font-bold tracking-tight text-ink-primary">Order Management</h2>
          <p className="text-xs text-gray-500 mt-0.5">
            {activeTab === "admin"
              ? "Manage your manually created orders (Social Media, Phone, Walk-in)."
              : "Read-only hub monitor for all website & storefront orders fulfilled by manufacturer hubs."}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={handleOpenOrderReport}
            disabled={loadingReport}
            className="flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 shadow-xs transition hover:bg-slate-50 disabled:cursor-wait disabled:opacity-60"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 9V2h12v7M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2M6 14h12v8H6z" />
            </svg>
            {loadingReport ? "Preparing..." : "Print Order Report"}
          </button>
          {activeTab === "admin" && (
            <>
              <Link
                to="/create-order"
                className="flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold shadow-xs transition-all"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 4v16m8-8H4" />
                </svg>
                + Create Order
              </Link>
              <button
                type="button"
                onClick={handlePrintAllNew}
                disabled={newAdminOrders.length === 0}
                className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-bold shadow-sm transition-all ${
                  newAdminOrders.length > 0
                    ? "bg-indigo-600 hover:bg-indigo-700 text-white active:scale-95 ring-2 ring-indigo-200"
                    : "bg-gray-100 text-gray-400 border border-gray-200 cursor-not-allowed"
                }`}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
                </svg>
                Print All New ({newAdminOrders.length})
              </button>
            </>
          )}
          <button
            onClick={() => { activeTab === "admin" ? fetchAdminOrders() : fetchAllOrders(); }}
            className="flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-gray-50 border border-gray-200 rounded-xl text-xs font-semibold text-gray-700 shadow-xs transition-all"
          >
            <svg className="w-3.5 h-3.5 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            Refresh
          </button>
        </div>
      </div>

      {/* ── Primary Tabs ── */}
      <div className="flex items-center gap-0 mb-5 border-b border-gray-200">
        <button
          onClick={() => { setActiveTab("admin"); setSelectedStatus("All"); setSearchQuery(""); setAdminPage(1); }}
          className={`flex items-center gap-2 px-5 py-3 text-sm font-bold border-b-2 transition-all ${
            activeTab === "admin"
              ? "border-brand-500 bg-brand-50/70 text-brand-700"
              : "border-transparent text-gray-500 hover:text-gray-800 hover:bg-gray-50"
          }`}
        >
          <span>📋</span>
          <span>My Created Orders</span>
          <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${activeTab === "admin" ? "bg-indigo-600 text-white" : "bg-gray-200 text-gray-700"}`}>
            {adminOrders.length}
          </span>
        </button>

        <button
          onClick={() => { setActiveTab("monitor"); setMonitorFulfillmentFilter("All"); setMonitorSearchQuery(""); setMonitorPage(1); }}
          className={`flex items-center gap-2 px-5 py-3 text-sm font-bold border-b-2 transition-all ${
            activeTab === "monitor"
              ? "border-brand-500 bg-brand-50/70 text-brand-700"
              : "border-transparent text-gray-500 hover:text-gray-800 hover:bg-gray-50"
          }`}
        >
          <span>Website Orders — Hub Monitor</span>
          <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${activeTab === "monitor" ? "bg-indigo-600 text-white" : "bg-gray-200 text-gray-700"}`}>
            {allOrders.filter((order) => !isAdminCreatedOrder(order)).length}
          </span>
          <span className="px-1.5 py-0.5 bg-rose-50 text-rose-600 border border-rose-200 rounded text-[10px] font-bold">READ ONLY</span>
        </button>
      </div>

      {/* ══════════════ ADMIN ORDERS TAB ══════════════ */}
      {activeTab === "admin" && (
        <>
          {/* New orders banner */}
          {newAdminOrders.length > 0 && (
            <div className="mb-5 bg-gradient-to-r from-indigo-500/10 via-purple-500/10 to-pink-500/10 border border-indigo-200 rounded-2xl p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-indigo-600 text-white flex items-center justify-center font-black text-sm flex-shrink-0">
                  {newAdminOrders.length}
                </div>
                <div>
                  <h4 className="text-sm font-bold text-gray-900">{newAdminOrders.length} New {newAdminOrders.length === 1 ? "Order" : "Orders"} Ready</h4>
                  <p className="text-xs text-gray-600">Print all shipping labels with one click.</p>
                </div>
              </div>
              <button
                type="button"
                onClick={handlePrintAllNew}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl shadow-sm transition-all"
              >
                Print All {newAdminOrders.length} Slips →
              </button>
            </div>
          )}

          {/* Status filter tabs */}
          <div className="bg-white border border-gray-200 rounded-xl p-2.5 mb-5 shadow-sm">
            <div className="flex flex-wrap items-center gap-1.5">
              {ADMIN_ORDER_STATUSES.map((status) => {
                const isActive = selectedStatus === status;
                return (
                  <button
                    key={status}
                    onClick={() => { setSelectedStatus(status); setAdminPage(1); }}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                      isActive ? "bg-indigo-600 text-white shadow-sm" : "bg-gray-50 hover:bg-gray-100 text-gray-600 border border-gray-200/60"
                    }`}
                  >
                    <span>{status === "All" ? "All Orders" : status}</span>
                  </button>
                );
              })}
            </div>

            {/* Search + Select All */}
            <div className="mt-3 pt-3 border-t border-gray-100 flex flex-col sm:flex-row items-center justify-between gap-3">
              <div className="relative flex-1 w-full max-w-lg">
                <svg className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <input
                  type="text"
                  placeholder="Search by customer name, phone, city, order reference..."
                  value={searchQuery}
                  onChange={(e) => { setSearchQuery(e.target.value); setAdminPage(1); }}
                  className="w-full pl-9 pr-3 py-1.5 text-xs bg-gray-50/50 border border-gray-200 rounded-lg focus:bg-white focus:border-indigo-500"
                />
                {searchQuery && (
                  <button onClick={() => { setSearchQuery(""); setAdminPage(1); }} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-xs">✕</button>
                )}
              </div>
              <div className="flex items-center gap-3 w-full sm:w-auto justify-between sm:justify-end text-xs">
                {filteredAdminOrders.length > 0 && (
                  <button type="button" onClick={toggleSelectAll} className="text-gray-600 hover:text-gray-900 font-semibold flex items-center gap-1.5">
                    <input type="checkbox" checked={selectedOrderIds.size === filteredAdminOrders.length && filteredAdminOrders.length > 0} onChange={toggleSelectAll} className="rounded text-indigo-600 cursor-pointer" />
                    <span>Select All ({filteredAdminOrders.length})</span>
                  </button>
                )}
                {selectedOrderIds.size > 0 && (
                  <button type="button" onClick={handlePrintSelected} className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 font-bold rounded-lg transition-all flex items-center gap-1.5">
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
                    </svg>
                    Print Selected ({selectedOrderIds.size})
                  </button>
                )}
                <div className="text-gray-500 whitespace-nowrap">
                  Showing <strong className="text-gray-800">{filteredAdminOrders.length}</strong> on this page of {adminPagination?.total || adminOrders.length}
                </div>
              </div>
            </div>
          </div>

          {/* Orders List */}
          {loadingAdmin ? (
            <div className="bg-white border border-gray-200 rounded-xl p-12 text-center">
              <div className="inline-block animate-spin w-8 h-8 border-4 border-indigo-600 border-t-transparent rounded-full mb-3" />
              <p className="text-sm font-semibold text-gray-700">Loading admin orders...</p>
            </div>
          ) : filteredAdminOrders.length === 0 ? (
            <div className="bg-white border border-gray-200 rounded-xl p-12 text-center">
              <img src={assets.parcel_icon} alt="No orders" className="w-12 h-12 mx-auto opacity-40 mb-3" />
              <h3 className="text-base font-bold text-gray-700">No admin-created orders found</h3>
              <p className="text-xs text-gray-500 mt-1 max-w-sm mx-auto">
                {searchQuery
                  ? "No orders match your search. Try a different keyword."
                  : `No orders under "${selectedStatus}". Use "+ Create Order" to add social media or phone orders.`}
              </p>
              {(selectedStatus !== "All" || searchQuery) && (
                <button onClick={() => { setSelectedStatus("All"); setSearchQuery(""); setAdminPage(1); }}
                  className="mt-3 px-3 py-1.5 bg-indigo-50 text-indigo-600 rounded-lg text-xs font-semibold hover:bg-indigo-100">
                  Reset Filters
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
              <table className="w-full min-w-[780px] text-left text-xs">
                <thead className="bg-gray-50 text-[10px] uppercase tracking-wider text-gray-500">
                  <tr>
                    <th className="px-4 py-3">Order / Date</th>
                    <th className="px-4 py-3">Customer</th>
                    <th className="px-4 py-3">Products</th>
                    <th className="px-4 py-3">Amount</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
              {filteredAdminOrders.map((order, index) => (
                <React.Fragment key={order._id || index}>
                  <tr className="hover:bg-gray-50/80">
                    <td className="px-4 py-3">
                      <input type="checkbox" checked={selectedOrderIds.has(order._id)} onChange={() => toggleSelectOrder(order._id)} aria-label={`Select order ${order._id}`} className="mr-2" />
                      <span className="font-mono font-bold">#{order.orderReference}</span>
                      <p className="mt-1 text-[10px] text-gray-500">{new Date(order.date).toLocaleDateString()}</p>
                    </td>
                    <td className="px-4 py-3">{`${order.address?.firstName || ""} ${order.address?.lastName || ""}`.trim() || "Customer"}</td>
                    <td className="px-4 py-3">
                      {(order.items?.[0]?.name || "Product")}{(order.items?.length || 0) > 1 ? ` +${order.items.length - 1} more` : ""}
                      <span className="ml-1 text-[10px] text-gray-500">({order.items?.reduce((sum, line) => sum + Number(line.quantity || 0), 0) || 0} units)</span>
                    </td>
                    <td className="px-4 py-3 font-semibold">{currency} {order.amount || 0}</td>
                    <td className="px-4 py-3"><span className={`rounded-full border px-2.5 py-1 text-[10px] font-bold ${getStatusBadgeStyle(order.status)}`}>{order.status}</span></td>
                    <td className="px-4 py-3 text-right">
                      <button type="button" onClick={() => setPrintOrdersList([order])} className="mr-2 rounded-lg border border-indigo-200 px-2.5 py-1.5 font-semibold text-indigo-700 hover:bg-indigo-50">Print</button>
                      <Link to={`/orders/${order._id}?source=admin`} state={{ order }} className="rounded-lg bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700">
                        View / Proceed
                      </Link>
                    </td>
                  </tr>
                </React.Fragment>
              ))}
                </tbody>
              </table>
            </div>
          )}
          <Pagination
            page={adminPagination?.page || adminPage}
            totalPages={adminPagination?.totalPages || 1}
            total={adminPagination?.total || adminOrders.length}
            limit={adminPagination?.limit || ORDERS_PAGE_SIZE}
            loading={loadingAdmin}
            onPageChange={setAdminPage}
          />
        </>
      )}

      {/* ══════════════ HUB MONITOR TAB ══════════════ */}
      {activeTab === "monitor" && (
        <>
          {/* Read-only notice banner */}
          <div className="mb-5 bg-slate-50 border border-slate-200 rounded-2xl p-4 flex items-center gap-4">
            <div className="w-10 h-10 rounded-xl bg-slate-200 text-slate-600 flex items-center justify-center flex-shrink-0 text-lg">🔒</div>
            <div>
              <h4 className="text-sm font-bold text-slate-800">Hub Monitor — Read Only</h4>
              <p className="text-xs text-slate-500 mt-0.5">
                  Storefront orders are fulfilled by distributor hubs. This list is for monitoring; authorized order controls and the complete operational history are available in each order detail.
              </p>
            </div>
          </div>

          {/* Fulfillment status filter */}
          <div className="bg-white border border-gray-200 rounded-xl p-2.5 mb-5 shadow-sm">
            <div className="flex flex-wrap items-center gap-1.5">
              {FULFILLMENT_FILTERS.map((fs) => {
                const isActive = monitorFulfillmentFilter === fs;
                return (
                  <button
                    key={fs}
                    onClick={() => { setMonitorFulfillmentFilter(fs); setMonitorPage(1); }}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                      isActive ? "bg-slate-800 text-white shadow-sm" : "bg-gray-50 hover:bg-gray-100 text-gray-600 border border-gray-200/60"
                    }`}
                  >
                    <span>{fs === "All" ? "All Website Orders" : getFulfillmentLabel(fs)}</span>
                  </button>
                );
              })}
            </div>

            <div className="mt-3 pt-3 border-t border-gray-100">
              <div className="relative max-w-lg">
                <svg className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
                <input
                  type="text"
                  placeholder="Search by customer name, phone, city, order ID..."
                  value={monitorSearchQuery}
                  onChange={(e) => { setMonitorSearchQuery(e.target.value); setMonitorPage(1); }}
                  className="w-full pl-9 pr-3 py-1.5 text-xs bg-gray-50/50 border border-gray-200 rounded-lg focus:bg-white focus:border-slate-500"
                />
                {monitorSearchQuery && (
                  <button onClick={() => { setMonitorSearchQuery(""); setMonitorPage(1); }} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-xs">✕</button>
                )}
              </div>
                <p className="text-[10px] text-gray-400 mt-1.5">Showing <strong className="text-gray-700">{filteredMonitorOrders.length}</strong> on this page of {monitorPagination?.total || allOrders.length} website orders</p>
                <p className="text-[10px] text-gray-400">Summary cards below reflect this page; the total above reflects the selected query.</p>
            </div>
          </div>

          {/* Monitor Orders List */}
          {loadingMonitor ? (
            <div className="bg-white border border-gray-200 rounded-xl p-12 text-center">
              <div className="inline-block animate-spin w-8 h-8 border-4 border-slate-600 border-t-transparent rounded-full mb-3" />
              <p className="text-sm font-semibold text-gray-700">Loading website orders...</p>
            </div>
          ) : filteredMonitorOrders.length === 0 ? (
            <div className="bg-white border border-gray-200 rounded-xl p-12 text-center">
              <img src={assets.parcel_icon} alt="No orders" className="w-12 h-12 mx-auto opacity-40 mb-3" />
              <h3 className="text-base font-bold text-gray-700">No website orders found</h3>
              <p className="text-xs text-gray-500 mt-1">
                {monitorSearchQuery || monitorFulfillmentFilter !== "All"
                  ? "No orders match your filters."
                  : "No website/storefront orders yet. They appear here automatically when customers place orders."}
              </p>
              {(monitorFulfillmentFilter !== "All" || monitorSearchQuery) && (
                <button onClick={() => { setMonitorFulfillmentFilter("All"); setMonitorSearchQuery(""); setMonitorPage(1); }}
                  className="mt-3 px-3 py-1.5 bg-slate-50 text-slate-600 rounded-lg text-xs font-semibold hover:bg-slate-100">
                  Reset Filters
                </button>
              )}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
              <table className="w-full min-w-[780px] text-left text-xs">
                <thead className="bg-gray-50 text-[10px] uppercase tracking-wider text-gray-500">
                  <tr>
                    <th className="px-4 py-3">Order / Date</th>
                    <th className="px-4 py-3">Customer</th>
                    <th className="px-4 py-3">Products</th>
                    <th className="px-4 py-3">Amount</th>
                    <th className="px-4 py-3">Fulfillment</th>
                    <th className="px-4 py-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
              {filteredMonitorOrders.map((order, index) => (
                <React.Fragment key={order._id || index}>
                  <tr className="hover:bg-gray-50/80">
                    <td className="px-4 py-3">
                      <span className="font-mono font-bold">#{order.orderReference}</span>
                      <p className="mt-1 text-[10px] text-gray-500">{new Date(order.date).toLocaleDateString()}</p>
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-semibold">{`${order.address?.firstName || ""} ${order.address?.lastName || ""}`.trim() || "Customer"}</p>
                      <p className="mt-1 text-[10px] text-gray-500">{order.address?.city || "Destination unavailable"}</p>
                    </td>
                    <td className="px-4 py-3">
                      {(order.items?.[0]?.name || "Product")}{(order.items?.length || 0) > 1 ? ` +${order.items.length - 1} more` : ""}
                      <span className="ml-1 text-[10px] text-gray-500">({order.items?.reduce((sum, line) => sum + Number(line.quantity || 0), 0) || 0} units)</span>
                    </td>
                    <td className="px-4 py-3 font-semibold">{currency} {order.amount || 0}</td>
                    <td className="px-4 py-3"><span className={`rounded-full border px-2.5 py-1 text-[10px] font-bold ${getFulfillmentBadge(order.fulfillmentStatus || "PENDING_ASSIGNMENT")}`}>{getFulfillmentLabel(order.fulfillmentStatus || "PENDING_ASSIGNMENT")}</span></td>
                    <td className="px-4 py-3 text-right">
                      <Link to={`/orders/${order._id}?source=monitor`} state={{ order }} className="rounded-lg border border-slate-300 px-3 py-1.5 font-bold text-slate-700 hover:bg-slate-50">
                        View details
                      </Link>
                    </td>
                  </tr>
                </React.Fragment>
              ))}
                </tbody>
              </table>
            </div>
          )}
          <Pagination
            page={monitorPagination?.page || monitorPage}
            totalPages={monitorPagination?.totalPages || 1}
            total={monitorPagination?.total || allOrders.length}
            limit={monitorPagination?.limit || ORDERS_PAGE_SIZE}
            loading={loadingMonitor}
            onPageChange={setMonitorPage}
          />
        </>
      )}

      {/* 4x6 Courier Shipping Label Modal */}
      {reportOrders && (
        <OrderReportModal
          orders={reportOrders}
          currency={currency}
          title={activeTab === "admin" ? "Admin Created Orders Report" : "Website Orders Report"}
          onClose={() => setReportOrders(null)}
        />
      )}
      {printOrdersList && (
        <ShippingLabelModal
          orders={printOrdersList}
          currency={currency}
          onClose={() => setPrintOrdersList(null)}
        />
      )}
    </div>
  );
};

export const AdminOrderDetail = ({ token }) => {
  const { orderId } = useParams();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const { can } = usePermissions();
  const canControlOrders = can("order:control");
  const canReadReturns = can("returns:admin_read") || can("returns:admin_create");
  const canReadExchanges = can("exchange:admin_read") || can("exchange:admin_create");
  const canCreateReturns = can("returns:admin_create");
  const canCreateExchanges = can("exchange:admin_create");
  const source = searchParams.get("source") === "monitor" ? "monitor" : "admin";
  const [order, setOrder] = useState(null);
  const [controlDetails, setControlDetails] = useState(null);
  const [controlDetailsError, setControlDetailsError] = useState("");
  const [loading, setLoading] = useState(true);
  const [printOrdersList, setPrintOrdersList] = useState(null);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [cancellationReason, setCancellationReason] = useState("");
  const [cancellationBusy, setCancellationBusy] = useState(false);
  const [fulfillmentDialogOpen, setFulfillmentDialogOpen] = useState(false);
  const [fulfillmentStatus, setFulfillmentStatus] = useState("");
  const [fulfillmentReason, setFulfillmentReason] = useState("");
  const [fulfillmentData, setFulfillmentData] = useState({});
  const [fulfillmentBusy, setFulfillmentBusy] = useState(false);
  const [addressDialogOpen, setAddressDialogOpen] = useState(false);
  const [addressForm, setAddressForm] = useState({});
  const [addressReason, setAddressReason] = useState("");
  const [addressBusy, setAddressBusy] = useState(false);
  const [priceDialogOpen, setPriceDialogOpen] = useState(false);
  const [priceForm, setPriceForm] = useState({ kind: "DISCOUNT", amount: "", reason: "" });
  const [priceAdjustmentKey, setPriceAdjustmentKey] = useState("");
  const [priceAdjustmentBusy, setPriceAdjustmentBusy] = useState(false);
  const [paymentDialogOpen, setPaymentDialogOpen] = useState(false);
  const [paymentMode, setPaymentMode] = useState("PREPAYMENT");
  const [paymentForm, setPaymentForm] = useState({
    tenderMethod: "BANK_TRANSFER",
    financialAccountId: "",
    evidenceReference: "",
    amount: "",
  });
  const [paymentIdempotencyKey, setPaymentIdempotencyKey] = useState("");
  const [paymentAccounts, setPaymentAccounts] = useState([]);
  const [paymentAccountsBusy, setPaymentAccountsBusy] = useState(false);
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [customerReturnRequests, setCustomerReturnRequests] = useState([]);
  const [customerExchangeRequests, setCustomerExchangeRequests] = useState([]);
  const [requestHistoryOrderReferences, setRequestHistoryOrderReferences] = useState({});
  const [returnExchangeRequestsLoading, setReturnExchangeRequestsLoading] = useState(false);
  const [returnExchangeRequestsError, setReturnExchangeRequestsError] = useState("");
  const [requestDialogType, setRequestDialogType] = useState("");
  const [requestCheckoutGroupId, setRequestCheckoutGroupId] = useState(null);
  const [requestOrders, setRequestOrders] = useState([]);
  const [requestEligibleItems, setRequestEligibleItems] = useState([]);
  const [requestSelections, setRequestSelections] = useState({});
  const [requestKey, setRequestKey] = useState("");
  const [replacementProductSearch, setReplacementProductSearch] = useState("");
  const [replacementProductResults, setReplacementProductResults] = useState([]);
  const [replacementProductSelections, setReplacementProductSelections] = useState({});
  const [replacementProductsLoading, setReplacementProductsLoading] = useState(false);
  const [requestForm, setRequestForm] = useState({
    reason: "",
    reasonCode: "SIZE_OR_FIT",
  });
  const [requestBusy, setRequestBusy] = useState(false);
  const requestHistoryLoadId = useRef(0);
  const canRecordOrderPayment = can("finance:receivable_collect") && can("finance:treasury_read");
  const outstandingBalance = Math.max(
    Number(controlDetails?.order?.amount || 0) -
      (controlDetails?.order?.adminPaymentReceipts || []).reduce(
        (total, receipt) => total + Number(receipt.amount || 0),
        0,
      ),
    0,
  );

  const fetchOrderReturnExchangeRequests = useCallback(async () => {
    const loadId = requestHistoryLoadId.current + 1;
    requestHistoryLoadId.current = loadId;
    if (!orderId || (!canReadReturns && !canReadExchanges)) {
      setCustomerReturnRequests([]);
      setCustomerExchangeRequests([]);
      setReturnExchangeRequestsError("");
      setReturnExchangeRequestsLoading(false);
      return;
    }

    setReturnExchangeRequestsLoading(true);
    setReturnExchangeRequestsError("");
    setCustomerReturnRequests([]);
    setCustomerExchangeRequests([]);
    try {
      const historyOrders = [
        { id: orderId, orderReference: order?.orderReference },
        ...requestOrders,
      ];
      const uniqueHistoryOrders = [...new Map(
        historyOrders.filter((historyOrder) => historyOrder?.id).map((historyOrder) => [
          historyOrder.id,
          historyOrder,
        ]),
      ).values()];
      const historyOrderReferences = Object.fromEntries(uniqueHistoryOrders.map((historyOrder) => [
        historyOrder.id,
        historyOrder.orderReference || historyOrder.id,
      ]));
      const [returnsResponses, exchangesResponses] = await Promise.all([
        canReadReturns
          ? Promise.all(uniqueHistoryOrders.map((historyOrder) =>
              axios.get(`${backendUrl}/api/returns/customer/admin/requests/order/${encodeURIComponent(historyOrder.id)}`, {
                headers: { token },
                params: { page: 1, limit: 100 },
              }),
            ))
          : Promise.resolve([]),
        canReadExchanges
          ? Promise.all(uniqueHistoryOrders.map((historyOrder) =>
              axios.get(`${backendUrl}/api/returns/exchange/admin/order/${encodeURIComponent(historyOrder.id)}`, {
                headers: { token },
                params: { page: 1, limit: 100 },
              }),
            ))
          : Promise.resolve([]),
      ]);
      if (requestHistoryLoadId.current !== loadId) return;
      const failedResponse = [...returnsResponses, ...exchangesResponses]
        .find((response) => !response.data.success);
      if (failedResponse) {
        throw new Error(failedResponse.data.message || "Request history could not be loaded.");
      }
      setCustomerReturnRequests(returnsResponses.flatMap((response) => response.data.returns || []));
      setCustomerExchangeRequests(exchangesResponses.flatMap((response) => response.data.requests || []));
      setRequestHistoryOrderReferences(historyOrderReferences);
    } catch (error) {
      if (requestHistoryLoadId.current !== loadId) return;
      setReturnExchangeRequestsError(error.response?.data?.message || error.message || "Request history could not be loaded.");
    } finally {
      if (requestHistoryLoadId.current === loadId) setReturnExchangeRequestsLoading(false);
    }
  }, [canReadExchanges, canReadReturns, order?.orderReference, orderId, requestHistoryLoadId, requestOrders, token]);

  useEffect(() => {
    fetchOrderReturnExchangeRequests();
  }, [fetchOrderReturnExchangeRequests]);

  useEffect(() => {
    if (requestDialogType !== "EXCHANGE" || replacementProductSearch.trim().length < 2) {
      setReplacementProductResults([]);
      setReplacementProductsLoading(false);
      return undefined;
    }
    let active = true;
    const timeout = setTimeout(async () => {
      setReplacementProductsLoading(true);
      try {
        const response = await axios.get(`${backendUrl}/api/product/list`, {
          headers: { token },
          params: { search: replacementProductSearch.trim(), limit: 20 },
        });
        if (active && response.data.success) {
          setReplacementProductResults((response.data.products || []).filter((product) => product.published));
        }
        else if (active) {
          setReplacementProductResults([]);
          toast.error(response.data.message || "Unable to search replacement products.");
        }
      } catch (error) {
        if (active) {
          setReplacementProductResults([]);
          toast.error(error.response?.data?.message || "Unable to search replacement products.");
        }
      } finally {
        if (active) setReplacementProductsLoading(false);
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [replacementProductSearch, requestDialogType, token]);

  const openOrderRequestDialog = async (type) => {
    try {
      const { data } = await axios.get(
        `${backendUrl}/api/returns/customer/admin/checkout-group/${encodeURIComponent(orderId)}`,
        { headers: { token } },
      );
      if (!data.success) throw new Error(data.message || "Request eligibility could not be checked.");
      const eligibleOrders = Array.isArray(data.orders) ? data.orders : [];
      const items = eligibleOrders.flatMap(({ order: childOrder, items: childItems }) =>
        (childItems || []).map((item) => ({
          ...item,
          orderId: childOrder.id,
          orderReference: childOrder.orderReference,
          distributorName: childOrder.assignedDistributor?.name ||
            childOrder.distributorAssignment?.distributor?.name ||
            childOrder.distributorDelivery?.distributor?.name ||
            "Assigned hub",
          deliveryRoute: childOrder.deliveryRoute,
        })),
      );
      if (!items.length) {
        const eligibilityMessages = eligibleOrders
          .map(({ order: childOrder }) => childOrder.eligibilityMessage)
          .filter(Boolean);
        toast.info(eligibilityMessages.length
          ? eligibilityMessages.join(" ")
          : type === "RETURN"
            ? "No delivered hub orders have remaining quantities eligible for return."
            : "No delivered hub orders have remaining quantities eligible for exchange.");
        return;
      }
      setRequestCheckoutGroupId(data.checkoutGroupId || null);
      setRequestOrders(eligibleOrders.map(({ order: childOrder }) => childOrder));
      setRequestEligibleItems(items);
      setRequestSelections(Object.fromEntries(items.map((item) => [
        requestOrderItemKey(item),
        {
          quantity: 0,
          replacementProductId: "",
          replacementSize: String(item.size || ""),
          replacementColor: String(item.color || ""),
        },
      ])));
      setReplacementProductSelections({});
      setReplacementProductSearch("");
      setReplacementProductResults([]);
      setRequestKey(crypto.randomUUID());
      setRequestForm({ reason: "", reasonCode: "SIZE_OR_FIT" });
      setRequestDialogType(type);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Request eligibility could not be checked.");
    }
  };

  const submitOrderRequest = async (event) => {
    event.preventDefault();
    if (requestBusy || !requestDialogType) return;
    const selections = requestEligibleItems
      .map((item) => ({
        item,
        selection: requestSelections[requestOrderItemKey(item)] || {},
        quantity: Number(requestSelections[requestOrderItemKey(item)]?.quantity || 0),
      }))
      .filter(({ quantity }) => quantity > 0);
    if (!selections.length) {
      toast.error("Select a positive quantity for at least one purchased item.");
      return;
    }
    if (selections.some(({ item, quantity }) =>
      !Number.isInteger(quantity) || quantity > Number(item.availableQuantity ?? item.quantity ?? 0))) {
      toast.error("One or more selected quantities exceed the remaining eligible order quantity.");
      return;
    }
    if (requestDialogType === "RETURN" && requestForm.reason.trim().length < 3) {
      toast.warn("Enter a return reason of at least 3 characters.");
      return;
    }
    if (requestDialogType === "EXCHANGE" && requestForm.reasonCode === "OTHER" && requestForm.reason.trim().length < 5) {
      toast.warn("Explain the reason when selecting Other.");
      return;
    }

    setRequestBusy(true);
    const shipmentsByOrderId = new Map();
    for (const { item, selection, quantity } of selections) {
      const shipment = shipmentsByOrderId.get(item.orderId) || {
        orderId: item.orderId,
        items: [],
        replacementItems: [],
      };
      const requestedItem = {
        productId: String(item.productId || item._id || item.id),
        size: String(item.size || ""),
        color: String(item.color || ""),
        quantity,
      };
      shipment.items.push(requestedItem);
      if (requestDialogType === "EXCHANGE") {
        shipment.replacementItems.push({
          productId: String(selection.replacementProductId || requestedItem.productId),
          size: String(selection.replacementSize || "").trim(),
          color: String(selection.replacementColor || "").trim(),
          quantity,
        });
      }
      shipmentsByOrderId.set(item.orderId, shipment);
    }
    const shipments = [...shipmentsByOrderId.values()];
    if (shipments.length > 1 && !requestCheckoutGroupId) {
      toast.error("Selected order items are not part of the same multi-hub checkout.");
      return;
    }
    try {
      const isReturn = requestDialogType === "RETURN";
      const isMultiHub = shipments.length > 1;
      const endpoint = isReturn
        ? isMultiHub ? "/api/returns/customer/admin/multi-hub" : "/api/returns/customer/create"
        : isMultiHub ? "/api/returns/exchange/admin/multi-hub" : "/api/returns/exchange/admin";
      const body = isReturn
        ? isMultiHub
          ? { orderId, requestKey, reason: requestForm.reason.trim(), shipments }
          : {
            orderId: shipments[0].orderId,
            requestKey,
            reason: requestForm.reason.trim(),
            items: shipments[0].items,
          }
        : isMultiHub
          ? {
            orderId,
            requestKey,
            reasonCode: requestForm.reasonCode,
            reasonDetails: requestForm.reason.trim(),
            shipments,
          }
          : {
            orderId: shipments[0].orderId,
            requestKey,
            reasonCode: requestForm.reasonCode,
            reasonDetails: requestForm.reason.trim(),
            items: shipments[0].items,
            replacementItems: shipments[0].replacementItems,
          };
      const { data } = await axios.post(`${backendUrl}${endpoint}`, body, { headers: { token } });
      if (!data.success) throw new Error(data.message || "The request could not be created.");
      toast.success(isMultiHub
        ? `${isReturn ? "Return" : "Exchange"} request created across ${shipments.length} hub orders; each case will be reviewed and processed separately.`
        : isReturn ? "Return request created for review." : "Exchange request created for review.");
      setRequestDialogType("");
      setRequestKey("");
      await fetchOrderReturnExchangeRequests();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "The request could not be created.");
      await fetchOrderReturnExchangeRequests();
    } finally {
      setRequestBusy(false);
    }
  };

  const newOrderControlKey = () =>
    `admin-order-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

  const refreshOrderControlDetails = async () => {
    const { data } = await axios.get(`${backendUrl}/api/order/admin/control/${encodeURIComponent(orderId)}`, {
      headers: { token },
    });
    if (!data.success) throw new Error(data.message || "Order control details could not be refreshed.");
    setControlDetails(data);
    setOrder(toAdminOrderCardData(data.order));
  };

  const openPriceAdjustmentDialog = () => {
    setPriceForm({ kind: "DISCOUNT", amount: "", reason: "" });
    setPriceAdjustmentKey(newOrderControlKey());
    setPriceDialogOpen(true);
  };

  const submitAdminPriceAdjustment = async (event) => {
    event.preventDefault();
    if (!canControlOrders || priceAdjustmentBusy || !priceAdjustmentKey || priceForm.reason.trim().length < 10) return;
    setPriceAdjustmentBusy(true);
    try {
      const { data } = await axios.post(
        `${backendUrl}/api/order/admin/control/${encodeURIComponent(orderId)}/price-adjustment`,
        {
          ...priceForm,
          amount: String(priceForm.amount).trim(),
          reason: priceForm.reason.trim(),
          idempotencyKey: priceAdjustmentKey,
        },
        { headers: { token } },
      );
      if (!data.success) throw new Error(data.message || "Price adjustment failed.");
      toast.success(data.message || "Order price adjusted.");
      setPriceDialogOpen(false);
      await refreshOrderControlDetails();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Price adjustment failed.");
    } finally {
      setPriceAdjustmentBusy(false);
    }
  };

  const openBankPaymentDialog = async () => {
    setPaymentAccountsBusy(true);
    setPaymentAccounts([]);
    try {
      const { data } = await axios.get(`${backendUrl}/api/finance/treasury-accounts`, { headers: { token } });
      if (!data.success) throw new Error(data.message || "Treasury accounts could not be loaded.");
      const eligibleAccounts = (data.accounts || []).filter((account) =>
        account.status === "ACTIVE" &&
        ["BANK", "WALLET"].includes(String(account.accountType || "").toUpperCase()) &&
        String(account.currency || "NPR").toUpperCase() === "NPR" &&
        account.accountingAccount?.id,
      );
      setPaymentAccounts(eligibleAccounts);
      setPaymentMode("PREPAYMENT");
      setPaymentForm({
        tenderMethod: "BANK_TRANSFER",
        financialAccountId: eligibleAccounts[0]?.id || "",
        evidenceReference: "",
        amount: Math.max(
          Number(controlDetails?.order?.amount || 0) -
            (controlDetails?.order?.adminPaymentReceipts || []).reduce(
              (total, receipt) => total + Number(receipt.amount || 0),
              0,
            ),
          0,
        ).toFixed(2),
      });
      setPaymentIdempotencyKey(newOrderControlKey());
      setPaymentDialogOpen(true);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Treasury accounts could not be loaded.");
    } finally {
      setPaymentAccountsBusy(false);
    }
  };

  const openCodReceiptDialog = async () => {
    setPaymentAccountsBusy(true);
    setPaymentAccounts([]);
    try {
      const { data } = await axios.get(`${backendUrl}/api/finance/treasury-accounts`, { headers: { token } });
      if (!data.success) throw new Error(data.message || "Treasury accounts could not be loaded.");
      const eligibleAccounts = (data.accounts || []).filter((account) =>
        account.status === "ACTIVE" &&
        ["CASH", "BANK", "WALLET"].includes(String(account.accountType || "").toUpperCase()) &&
        String(account.currency || "NPR").toUpperCase() === "NPR" &&
        account.accountingAccount?.id,
      );
      const defaultMethod = ["CASH", "BANK_TRANSFER", "QR_PAYMENT"].find((method) =>
        eligibleAccounts.some((account) => getPaymentAccountTypes(method, true).includes(String(account.accountType || "").toUpperCase())),
      ) || "CASH";
      const defaultAccount = eligibleAccounts.find((account) =>
        getPaymentAccountTypes(defaultMethod, true).includes(String(account.accountType || "").toUpperCase()),
      );
      setPaymentAccounts(eligibleAccounts);
      setPaymentMode("COD_RECEIPT");
      setPaymentForm({
        tenderMethod: defaultMethod,
        financialAccountId: defaultAccount?.id || "",
        evidenceReference: "",
        amount: "",
      });
      setPaymentIdempotencyKey(newOrderControlKey());
      setPaymentDialogOpen(true);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Treasury accounts could not be loaded.");
    } finally {
      setPaymentAccountsBusy(false);
    }
  };

  const submitAdminPayment = async (event) => {
    event.preventDefault();
    if (!canControlOrders || !canRecordOrderPayment || paymentBusy || !paymentIdempotencyKey) return;
    setPaymentBusy(true);
    const codReceipt = paymentMode === "COD_RECEIPT";
    try {
      const { data } = await axios.post(
        `${backendUrl}/api/order/admin/control/${encodeURIComponent(orderId)}/${codReceipt ? "cod-receipt" : "bank-payment"}`,
        { ...paymentForm, idempotencyKey: paymentIdempotencyKey },
        { headers: { token } },
      );
      if (!data.success) throw new Error(data.message || "Payment recording failed.");
      toast.success(data.message || "Payment recorded.");
      setPaymentDialogOpen(false);
      await refreshOrderControlDetails();
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Payment recording failed.");
    } finally {
      setPaymentBusy(false);
    }
  };

  const openFulfillmentDialog = () => {
    const notes = parseFulfillmentNotes(controlDetails?.order?.orderAssignment?.notes);
    setFulfillmentStatus("");
    setFulfillmentReason("");
    setFulfillmentData({
      stitchingBrandingCompleted: notes.stitchingBrandingCompleted === true,
      packageWeight: notes.packageWeight || "",
      packageDimensions: notes.packageDimensions || "",
      packageType: notes.packageType || "Box",
      productType: notes.productType || "",
      productDescription: notes.productDescription || "",
      packagingNotes: notes.packagingNotes || "",
      deliveryInstruction: notes.deliveryInstruction || "",
      isFragile: Boolean(notes.isFragile),
      packagingChecklist: notes.packagingChecklist || {},
    });
    setFulfillmentDialogOpen(true);
  };

  const openAddressDialog = () => {
    const address = controlDetails?.order?.address || {};
    setAddressForm({
      firstName: address.firstName || "",
      lastName: address.lastName || "",
      phone: address.phone || "",
      street: address.street || address.address || "",
      landmark: address.landmark || "",
      city: address.city || "",
      district: address.district || "",
      state: address.state || address.province || "",
      zipcode: address.zipcode || "",
      deliveryInstruction: address.deliveryInstruction || "",
      ncmBranch: address.ncmBranch || "",
    });
    setAddressReason("");
    setAddressDialogOpen(true);
  };

  const submitAdminAddressUpdate = async (event) => {
    event.preventDefault();
    if (!canControlOrders || addressBusy || addressReason.trim().length < 10) return;
    setAddressBusy(true);
    try {
      const response = await axios.patch(
        `${backendUrl}/api/order/admin/control/${encodeURIComponent(orderId)}/address`,
        { address: addressForm, reason: addressReason.trim() },
        { headers: { token } },
      );
      if (!response.data.success) throw new Error(response.data.message || "Delivery address update failed.");
      toast.success(response.data.message || "Delivery address updated.");
      setAddressDialogOpen(false);
      const { data } = await axios.get(`${backendUrl}/api/order/admin/control/${encodeURIComponent(orderId)}`, {
        headers: { token },
      });
      if (!data.success) throw new Error(data.message || "The address was updated but order details could not be refreshed.");
      setControlDetails(data);
      setOrder(toAdminOrderCardData(data.order));
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Delivery address update failed.");
    } finally {
      setAddressBusy(false);
    }
  };

  const submitAdminCancellation = async (event) => {
    event.preventDefault();
    if (!canControlOrders || cancellationBusy || cancellationReason.trim().length < 10) return;
    setCancellationBusy(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/order/admin/control/${encodeURIComponent(orderId)}/cancel`,
        { reason: cancellationReason.trim() },
        { headers: { token } },
      );
      if (!response.data.success) throw new Error(response.data.message || "Order cancellation failed.");
      toast.success(response.data.message || "Order cancelled.");
      setCancelDialogOpen(false);
      setCancellationReason("");
      const { data } = await axios.get(`${backendUrl}/api/order/admin/control/${encodeURIComponent(orderId)}`, {
        headers: { token },
      });
      if (!data.success) throw new Error(data.message || "Order was cancelled but the refreshed details could not be loaded.");
      setControlDetails(data);
      setOrder(toAdminOrderCardData(data.order));
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Order cancellation failed.");
    } finally {
      setCancellationBusy(false);
    }
  };

  const submitAdminFulfillmentUpdate = async (event) => {
    event.preventDefault();
    const assignmentId = controlDetails?.order?.orderAssignment?.id;
    if (
      !canControlOrders ||
      !assignmentId ||
      fulfillmentBusy ||
      !fulfillmentStatus ||
      fulfillmentReason.trim().length < 10
    ) return;
    setFulfillmentBusy(true);
    try {
      const response = await axios.put(
        `${backendUrl}/api/order-assignment/admin/control/fulfillment/${encodeURIComponent(assignmentId)}`,
        { ...fulfillmentData, status: fulfillmentStatus, reason: fulfillmentReason.trim() },
        { headers: { token } },
      );
      if (!response.data.success) throw new Error(response.data.message || "Fulfillment update failed.");
      toast.success(response.data.message || "Fulfillment updated.");
      setFulfillmentDialogOpen(false);
      setFulfillmentStatus("");
      setFulfillmentReason("");
      const { data } = await axios.get(`${backendUrl}/api/order/admin/control/${encodeURIComponent(orderId)}`, {
        headers: { token },
      });
      if (!data.success) throw new Error(data.message || "Fulfillment was updated but the latest order details could not be loaded.");
      setControlDetails(data);
      setOrder(toAdminOrderCardData(data.order));
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Fulfillment update failed.");
    } finally {
      setFulfillmentBusy(false);
    }
  };

  useEffect(() => {
    let active = true;
    setControlDetails(null);
    setControlDetailsError("");
    const stateOrder = location.state?.order;
    if (stateOrder?._id === orderId) {
      setOrder(stateOrder);
      setLoading(false);
      if (canControlOrders) {
        axios.get(`${backendUrl}/api/order/admin/control/${encodeURIComponent(orderId)}`, {
          headers: { token },
        }).then(({ data }) => {
          if (!active) return;
          if (!data.success) throw new Error(data.message || "Order control history could not be loaded.");
          setControlDetails(data);
          setOrder(toAdminOrderCardData(data.order));
          setControlDetailsError("");
        }).catch((error) => {
          if (!active) return;
          setControlDetailsError(error.response?.data?.message || error.message || "Order control history could not be loaded.");
        });
      }
      return () => {
        active = false;
      };
    }

    const loadOrder = async () => {
      setLoading(true);
      try {
        if (canControlOrders) {
          const { data } = await axios.get(`${backendUrl}/api/order/admin/control/${encodeURIComponent(orderId)}`, {
            headers: { token },
          });
          if (!active) return;
          if (!data.success) {
            toast.error(data.message || "Could not load order details.");
            setOrder(null);
            return;
          }
          setControlDetails(data);
          setOrder(toAdminOrderCardData(data.order));
          return;
        }
        const endpoint = source === "monitor" ? "/api/order/list" : "/api/order/admin-list";
        const response = await axios.post(`${backendUrl}${endpoint}`, {}, {
          headers: { token },
          params: { orderId, page: 1, limit: 1 },
        });
        const match = (response.data.orders || []).find((item) => item._id === orderId);
        if (!active) return;
        if (!match) {
          toast.error("The requested order was not found or is no longer available.");
          setOrder(null);
          return;
        }
        setOrder(match);
      } catch (error) {
        if (active) {
          toast.error(error.response?.data?.message || error.message || "Could not load order details.");
          if (canControlOrders) setControlDetailsError(error.response?.data?.message || "Order control history could not be loaded.");
          setOrder(null);
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    loadOrder();
    return () => {
      active = false;
    };
  }, [canControlOrders, location.state, orderId, source, token]);

  const renderControlDetails = () => {
    if (!canControlOrders) return null;
    if (controlDetailsError) {
      return <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">{controlDetailsError}</div>;
    }
    if (!controlDetails) return null;

    const operational = controlDetails.order;
    const assignment = operational.orderAssignment;
    const delivery = operational.deliveryOrder;
    const audit = controlDetails.audit || [];
    const events = delivery?.events || [];
    const attempts = controlDetails.deliveryAttempts || [];
    const cashEvents = operational.distributorCashEvents || [];
    const shipments = controlDetails.checkoutShipments || [];
    const dateTime = (value) => value ? new Date(value).toLocaleString() : "—";
    const fulfillmentChoices = getAdminFulfillmentChoices(assignment);
    const deliveryControlLocked = Boolean(delivery || ["cancelled", "delivered"].includes(String(operational.status || "").toLowerCase()));
    const paperBill = getPaperBillSummary(assignment || {});
    const ncmCodPaid = isDeliveredNcmCodOrder(operational);
    const orderIsTerminal = ["cancelled", "delivered", "returned"].includes(String(operational.status || "").toLowerCase());
    const handedOffStates = ["NCM_SUBMISSION_STARTED", "NCM_CREATED", "PICKUP_CONFIRMED", "PICKED_UP", "IN_TRANSIT", "ARRIVED_AT_DESTINATION", "OUT_FOR_DELIVERY", "DELIVERED", "RETURN_REQUESTED"];
    const assignmentHandedOffStates = ["dispatched", "on_the_way", "out_for_delivery", "delivered"];
    const beforeCarrierHandoff = !orderIsTerminal &&
      !delivery?.ncmOrderId &&
      !handedOffStates.includes(String(delivery?.state || "").toUpperCase()) &&
      !assignment?.dispatchedAt &&
      !assignmentHandedOffStates.includes(String(assignment?.status || "").toLowerCase());
    const paymentReceipts = operational.adminPaymentReceipts || [];
    const canAdjustOrderPrice = canControlOrders &&
      beforeCarrierHandoff &&
      !operational.payment &&
      paymentReceipts.length === 0;
    const canUpdateNcmCod = delivery?.ncmOrderId != null &&
      !delivery.ncmReconciliationRequired &&
      !isNcmDeliveryDispatched(delivery);
    const canUpdateSelfDeliveryBalance = String(assignment?.deliveryType || "").toUpperCase() === "SELF_DELIVERY" &&
      !["delivered", "returned", "cancelled"].includes(String(assignment?.status || "").toLowerCase()) &&
      !orderIsTerminal;
    const canRecordBankPayment = canControlOrders &&
      canRecordOrderPayment &&
      (canUpdateNcmCod || canUpdateSelfDeliveryBalance || beforeCarrierHandoff) &&
      !operational.payment &&
      outstandingBalance > 0 &&
      String(operational.orderType || "").toUpperCase() === "ONLINE_STORE";
    const priceAdjustments = operational.adminPriceAdjustments || [];
    const canRecordCodReceipt = canControlOrders &&
      canRecordOrderPayment &&
      !orderIsTerminal &&
      !operational.payment &&
      outstandingBalance > 0 &&
      String(operational.paymentMethod || "COD").trim().toUpperCase() === "COD" &&
      ["ONLINE_STORE", "ADMIN_DIRECT"].includes(String(operational.orderType || "").toUpperCase()) &&
      !isNcmDeliveryDispatched(delivery);
    const orderIsDelivered = String(operational.status || "").toLowerCase() === "delivered" ||
      String(delivery?.state || "").toUpperCase() === "DELIVERED";
    return (
      <section className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900">Order control &amp; history</h2>
            <p className="mt-1 text-xs text-slate-500">Current operational state and recorded delivery, payment, and Admin audit events.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {canAdjustOrderPrice && (
              <button
                type="button"
                onClick={openPriceAdjustmentDialog}
                className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-100"
              >
                Adjust price
              </button>
            )}
            {canRecordBankPayment && (
              <button
                type="button"
                onClick={openBankPaymentDialog}
                disabled={paymentAccountsBusy}
                className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50"
              >
                {paymentAccountsBusy ? "Loading accounts..." : "Record bank / QR payment"}
              </button>
            )}
            {canRecordCodReceipt && (
              <button
                type="button"
                onClick={openCodReceiptDialog}
                disabled={paymentAccountsBusy}
                className="rounded-lg border border-emerald-300 bg-emerald-700 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                {paymentAccountsBusy ? "Loading accounts..." : "Record COD received"}
              </button>
            )}
            {assignment && fulfillmentChoices.length > 0 && !deliveryControlLocked && (
              <button
                type="button"
                onClick={openFulfillmentDialog}
                className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Update fulfillment
              </button>
            )}
            {!deliveryControlLocked && !operational.payment && (
              <button
                type="button"
                onClick={() => setCancelDialogOpen(true)}
                className="rounded-lg border border-rose-200 bg-white px-3 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-50"
              >
                Cancel before carrier handoff
              </button>
            )}
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            ["Order", operational.status],
            ["Fulfillment", operational.fulfillmentStatus],
            ["Payment", operational.payment
              ? `Paid · ${operational.paymentMethod || "Unknown method"}`
              : ncmCodPaid
                ? "Paid by customer · NCM COD"
                : `Unpaid · ${operational.paymentMethod || "Unknown method"}`],
            ["Assignment", assignment ? `${assignment.status} · ${assignment.distributor?.name || assignment.manufacturer?.name || "Hub not identified"}` : "Not assigned"],
            ["Delivery", delivery ? `${delivery.state} · ${delivery.ncmStatus || delivery.deliveryType || "NCM"}` : "No carrier delivery record"],
            ["Order value", `${currency}${Number(operational.amount || 0).toLocaleString()}`],
            ["COD due", operational.payment || ncmCodPaid
              ? `${currency}0`
              : `${currency}${Number(delivery?.ncmOrderId != null ? delivery.codAmount : outstandingBalance).toLocaleString()}`],
            ["Delivery fee", `${currency}${Number(operational.deliveryFee || 0).toLocaleString()}`],
            ["Last updated", dateTime(operational.updatedAt)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-xl bg-slate-50 p-3">
              <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500">{label}</p>
              <p className="mt-1 break-words text-xs font-semibold text-slate-800">{value || "—"}</p>
            </div>
          ))}
        </div>

        {(canReadReturns || canReadExchanges || canCreateReturns || canCreateExchanges) && (
          <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wide text-slate-700">Customer return &amp; exchange requests</h3>
                <p className="mt-1 text-[11px] text-slate-500">Requests created by either the customer or Admin are shown with their current status.</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {(orderIsDelivered || order.checkoutGroupId) && canCreateReturns && (
                  <button
                    type="button"
                    onClick={() => openOrderRequestDialog("RETURN")}
                    className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-800 hover:bg-rose-100"
                  >
                    Request return
                  </button>
                )}
                {(orderIsDelivered || order.checkoutGroupId) && canCreateExchanges && (
                  <button
                    type="button"
                    onClick={() => openOrderRequestDialog("EXCHANGE")}
                    className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-800 hover:bg-blue-100"
                  >
                    Request exchange
                  </button>
                )}
                <button
                  type="button"
                  onClick={fetchOrderReturnExchangeRequests}
                  disabled={returnExchangeRequestsLoading}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 disabled:opacity-50"
                >
                  {returnExchangeRequestsLoading ? "Refreshing..." : "Refresh"}
                </button>
              </div>
            </div>
            {returnExchangeRequestsError && (
              <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">{returnExchangeRequestsError}</p>
            )}
            {returnExchangeRequestsLoading ? (
              <p className="py-3 text-center text-xs text-slate-500">Loading request history...</p>
            ) : (
              <div className="grid gap-3 lg:grid-cols-2">
                {canReadReturns && (
                  <div className="space-y-2">
                    <h4 className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Returns ({customerReturnRequests.length})</h4>
                    {customerReturnRequests.length ? customerReturnRequests.map((request) => {
                      const originEvent = request.events?.find((event) => ["REQUESTED", "AUTO_APPROVED_BY_POLICY"].includes(event.eventType));
                      const origin = String(originEvent?.metadata?.requestedByRole || originEvent?.actorRole || "UNKNOWN").toLowerCase();
                      const relatedOrderLabel = request.orderId && request.orderId !== orderId
                        ? ` · Order #${requestHistoryOrderReferences[request.orderId] || request.orderId.slice(0, 8)}`
                        : "";
                      const items = parseRequestOrderItems(request.items);
                      const evidenceImages = (request.events || []).flatMap((event) => event.metadata?.evidence || []);
                      return (
                        <article key={request.id} className="rounded-lg border border-rose-100 bg-rose-50/40 p-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <strong className="font-mono text-slate-900">RMA-{request.id.slice(0, 8).toUpperCase()}</strong>
                            <span className="rounded-full border border-rose-200 bg-white px-2 py-0.5 text-[10px] font-bold uppercase text-rose-800">{String(request.lifecycleStatus || "REQUESTED").replace(/_/g, " ")}</span>
                          </div>
                          <p className="mt-1 text-[11px] text-slate-500">Requested by {origin} · {dateTime(request.createdAt)}{relatedOrderLabel}</p>
                          <p className="mt-1 text-slate-700">{request.reason || "No reason recorded"}</p>
                          {items.map((item, index) => (
                            <p key={`${request.id}-item-${index}`} className="mt-1 text-[11px] text-slate-600">
                              {item.name || item.productId || "Product"} · {[item.size, item.color].filter(Boolean).join(" / ") || "variant not specified"} · Qty {item.quantity}
                              {(!request.orderId || request.orderId === orderId) && getSerializedUnitCodesForItem(order.serializedUnitSales, item).length > 0 && ` · Unit code(s): ${getSerializedUnitCodesForItem(order.serializedUnitSales, item).join(", ")}`}
                            </p>
                          ))}
                          {evidenceImages.length > 0 && (
                            <div className="mt-2 border-t border-rose-100 pt-2">
                              <p className="mb-1 font-bold text-slate-600">Product evidence ({evidenceImages.length})</p>
                              <div className="flex flex-wrap gap-2">
                                {evidenceImages.map((image, index) => (
                                  <a key={`${request.id}-evidence-${index}`} href={image.url} target="_blank" rel="noreferrer" className="rounded border border-slate-200 bg-white p-1">
                                    <img src={image.url} alt={`Return evidence ${index + 1}`} className="h-14 w-14 rounded object-cover" />
                                  </a>
                                ))}
                              </div>
                            </div>
                          )}
                        </article>
                      );
                    }) : <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">No return requests found.</p>}
                  </div>
                )}
                {canReadExchanges && (
                  <div className="space-y-2">
                    <h4 className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Exchanges ({customerExchangeRequests.length})</h4>
                    {customerExchangeRequests.length ? customerExchangeRequests.map((request) => {
                      const originEvent = request.events?.find((event) => event.eventType === "REQUESTED");
                      const origin = String(originEvent?.actorRole || "UNKNOWN").toLowerCase();
                      const relatedOrderLabel = request.orderId && request.orderId !== orderId
                        ? ` · Order #${requestHistoryOrderReferences[request.orderId] || request.orderId.slice(0, 8)}`
                        : "";
                      const items = parseRequestOrderItems(request.items);
                      const replacementItems = parseRequestOrderItems(request.replacementItems);
                      const evidenceImages = (request.events || []).flatMap((event) => event.metadata?.evidence || []);
                      return (
                        <article key={request.id} className="rounded-lg border border-blue-100 bg-blue-50/40 p-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <strong className="font-mono text-slate-900">EX-{request.id.slice(0, 8).toUpperCase()}</strong>
                            <span className="rounded-full border border-blue-200 bg-white px-2 py-0.5 text-[10px] font-bold uppercase text-blue-800">{String(request.status || "REQUESTED").replace(/_/g, " ")}</span>
                          </div>
                          <p className="mt-1 text-[11px] text-slate-500">Requested by {origin} · {dateTime(request.createdAt)}{relatedOrderLabel}</p>
                          <p className="mt-1 text-slate-700">{String(request.reasonCode || "No reason recorded").replace(/_/g, " ")}{request.reasonDetails ? ` · ${request.reasonDetails}` : ""}</p>
                          {items.map((item, index) => (
                            <p key={`${request.id}-item-${index}`} className="mt-1 text-[11px] text-slate-600">
                              Return: {item.name || item.productId || "Product"} · {[item.size, item.color].filter(Boolean).join(" / ") || "variant not specified"} · Qty {item.quantity}
                              {(!request.orderId || request.orderId === orderId) && getSerializedUnitCodesForItem(order.serializedUnitSales, item).length > 0 && ` · Unit code(s): ${getSerializedUnitCodesForItem(order.serializedUnitSales, item).join(", ")}`}
                            </p>
                          ))}
                          {replacementItems.map((item, index) => (
                            <p key={`${request.id}-replacement-${index}`} className="text-[11px] text-slate-600">
                              Replacement: {item.name || item.productId || "Product"} · {[item.size, item.color].filter(Boolean).join(" / ") || "variant not specified"} · Qty {item.quantity}
                              {(!request.orderId || request.orderId === orderId) && getSerializedUnitCodesForItem(order.serializedUnitSales, item, request.id).length > 0 && ` · Unit code(s): ${getSerializedUnitCodesForItem(order.serializedUnitSales, item, request.id).join(", ")}`}
                            </p>
                          ))}
                          {evidenceImages.length > 0 && (
                            <div className="mt-2 border-t border-blue-100 pt-2">
                              <p className="mb-1 font-bold text-slate-600">Product evidence ({evidenceImages.length})</p>
                              <div className="flex flex-wrap gap-2">
                                {evidenceImages.map((image, index) => (
                                  <a key={`${request.id}-evidence-${index}`} href={image.url} target="_blank" rel="noreferrer" className="rounded border border-slate-200 bg-white p-1">
                                    <img src={image.url} alt={`Exchange evidence ${index + 1}`} className="h-14 w-14 rounded object-cover" />
                                  </a>
                                ))}
                              </div>
                            </div>
                          )}
                        </article>
                      );
                    }) : <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">No exchange requests found.</p>}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <h3 className="text-xs font-bold uppercase tracking-wide text-slate-600">Customer bill</h3>
          <p className="mt-1 text-sm font-semibold text-slate-900">{paperBill.label}</p>
          {paperBill.number && <p className="mt-1 font-mono text-xs text-slate-700">Bill number: {paperBill.number}</p>}
          {paperBill.issuedAt && <p className="mt-1 text-xs text-slate-500">Issued: {dateTime(paperBill.issuedAt)}</p>}
          {paperBill.voidedAt && <p className="mt-1 text-xs text-amber-700">Voided: {dateTime(paperBill.voidedAt)}{paperBill.voidReason ? ` · ${paperBill.voidReason}` : ""}</p>}
          {paperBill.adjustedAt && <p className="mt-1 text-xs text-amber-700">Adjusted: {dateTime(paperBill.adjustedAt)}{paperBill.adjustmentReason ? ` · ${paperBill.adjustmentReason}` : ""}</p>}
        </div>

        {(paymentReceipts.length > 0 || priceAdjustments.length > 0) && (
          <div className="grid gap-3 lg:grid-cols-2">
            {paymentReceipts.length > 0 && (
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3">
                <h3 className="text-xs font-bold uppercase tracking-wide text-emerald-800">Verified customer payments</h3>
                <ul className="mt-2 space-y-2">
                  {paymentReceipts.map((receipt) => (
                    <li key={receipt.id} className="text-xs text-emerald-950">
                      <strong>{currency}{Number(receipt.amount || 0).toLocaleString()} · {String(receipt.tenderMethod || "").replace(/_/g, " ")}</strong>
                      <span className="block text-[11px]">Receipt reference: {receipt.externalPaymentReference} · {receipt.receiptType === "COD_RECEIPT" ? "COD received" : "Prepayment"}</span>
                      <span className="block text-[11px]">Received {dateTime(receipt.receivedAt)} · {receipt.appliedAt ? `Advance applied ${dateTime(receipt.appliedAt)}` : "Held as a customer advance until delivery."}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {priceAdjustments.length > 0 && (
              <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3">
                <h3 className="text-xs font-bold uppercase tracking-wide text-amber-900">Admin price adjustments</h3>
                <ul className="mt-2 space-y-2">
                  {priceAdjustments.map((adjustment) => (
                    <li key={adjustment.id} className="text-xs text-amber-950">
                      <strong>{adjustment.kind === "DISCOUNT" ? "Discount" : "Increase"} {currency}{Number(adjustment.amount || 0).toLocaleString()}</strong>
                      <span className="block text-[11px]">{adjustment.reason} · {dateTime(adjustment.createdAt)}</span>
                      <span className="block text-[10px] text-amber-800">Total {currency}{Number(adjustment.previousTotal || 0).toLocaleString()} → {currency}{Number(adjustment.adjustedTotal || 0).toLocaleString()}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-xs font-bold uppercase tracking-wide text-slate-600">Customer delivery address</h3>
              <p className="mt-2 text-sm font-semibold text-slate-900">
                {[operational.address?.firstName, operational.address?.lastName].filter(Boolean).join(" ") || "—"}
              </p>
              <p className="text-xs text-slate-600">{operational.address?.phone || "—"}</p>
              <p className="mt-1 text-xs text-slate-700">{operational.address?.street || operational.address?.address || "—"}</p>
              <p className="text-xs text-slate-600">
                {[operational.address?.city, operational.address?.district, operational.address?.state || operational.address?.province].filter(Boolean).join(", ")}
              </p>
            </div>
            {delivery?.ncmOrderId ? (
              <p className="max-w-sm text-xs text-sky-800">
                NCM already has this parcel. Use the NCM delivery details redirect action so the carrier and local address remain synchronized.
              </p>
            ) : !["cancelled", "delivered", "returned"].includes(String(operational.status || "").toLowerCase()) && (
              <button
                type="button"
                onClick={openAddressDialog}
                className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-semibold text-indigo-800 hover:bg-indigo-100"
              >
                Update / reroute address
              </button>
            )}
          </div>
        </div>

        {operational.cancelledAt && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
            Cancelled {dateTime(operational.cancelledAt)}{operational.cancellationReason ? ` · ${operational.cancellationReason}` : ""}
          </div>
        )}

        {shipments.length > 1 && (
          <div>
            <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-600">Checkout shipments ({shipments.length})</h3>
            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full min-w-[640px] text-left text-xs">
                <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
                  <tr><th className="px-3 py-2">Order</th><th className="px-3 py-2">Distributor</th><th className="px-3 py-2">Fulfillment</th><th className="px-3 py-2">Delivery</th><th className="px-3 py-2">Payment</th><th className="px-3 py-2 text-right">Amount</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {shipments.map((shipment) => (
                    <tr key={shipment.id} className={shipment.currentShipment ? "bg-indigo-50/60" : ""}>
                      <td className="px-3 py-2 font-mono">{shipment.id.slice(-8)}{shipment.currentShipment ? " · current" : ""}</td>
                      <td className="px-3 py-2">{shipment.distributor?.name || "Unassigned"}</td>
                      <td className="px-3 py-2">{shipment.fulfillmentStatus || "—"}</td>
                      <td className="px-3 py-2">{shipment.deliveryOrder?.state || shipment.orderAssignment?.deliveryType || "—"}</td>
                      <td className="px-3 py-2">{shipment.payment ? "Paid" : "Unpaid"}</td>
                      <td className="px-3 py-2 text-right">{currency}{Number(shipment.amount || 0).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-600">Delivery events</h3>
            {events.length ? (
              <ol className="space-y-2">
                {events.map((event) => (
                  <li key={event.id} className="rounded-xl border border-slate-100 p-3">
                    <p className="text-xs font-semibold text-slate-800">{event.eventType.replace(/_/g, " ")}{event.ncmStatus ? ` · ${event.ncmStatus}` : ""}</p>
                    <p className="mt-1 text-[11px] text-slate-500">{event.fromState || "—"} → {event.toState || "—"} · {event.source} · {dateTime(event.occurredAt)}</p>
                  </li>
                ))}
              </ol>
            ) : <p className="rounded-xl bg-slate-50 p-3 text-xs text-slate-500">No delivery events recorded.</p>}
            {attempts.length > 0 && (
              <div className="mt-3 rounded-xl border border-amber-100 bg-amber-50/60 p-3">
                <h4 className="text-[10px] font-bold uppercase tracking-wide text-amber-900">Carrier request attempts</h4>
                <ul className="mt-2 space-y-1.5">
                  {attempts.map((attempt) => (
                    <li key={attempt.id} className="text-[11px] text-amber-950">
                  {attempt.operation} · {attempt.result}{attempt.httpStatus ? ` · HTTP ${attempt.httpStatus}` : ""}{attempt.errorCode ? ` · ${attempt.errorCode}` : ""} · {dateTime(attempt.startedAt)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <div>
            <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-600">Audit history</h3>
            {audit.length ? (
              <ol className="max-h-[28rem] space-y-2 overflow-y-auto">
                {audit.map((entry) => (
                  <li key={entry.id} className="rounded-xl border border-slate-100 p-3">
                    <p className="text-xs font-semibold text-slate-800">{entry.action.replace(/_/g, " ")}</p>
                    <p className="mt-1 text-[11px] text-slate-500">{entry.actorRole || "System"}{entry.actorId ? ` · ${entry.actorId}` : ""} · {dateTime(entry.createdAt)}</p>
                    {(entry.beforeState || entry.afterState) && (
                      <details className="mt-2 text-[10px] text-slate-500">
                        <summary className="cursor-pointer font-semibold">View recorded change</summary>
                        <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-50 p-2">{JSON.stringify({ before: entry.beforeState, after: entry.afterState }, null, 2)}</pre>
                      </details>
                    )}
                  </li>
                ))}
              </ol>
            ) : <p className="rounded-xl bg-slate-50 p-3 text-xs text-slate-500">No system audit events have been recorded for this order.</p>}
          </div>
        </div>

        {cashEvents.length > 0 && (
          <div>
            <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-600">Distributor cash &amp; accounting events</h3>
            <div className="space-y-2">
              {cashEvents.map((event) => (
                <div key={event.id} className="flex flex-wrap justify-between gap-2 rounded-xl border border-slate-100 p-3 text-xs">
                  <span>{event.eventType.replace(/_/g, " ")} · {event.status} · {dateTime(event.occurredAt)}</span>
                  <strong>{currency}{Number(event.amount || 0).toLocaleString()}</strong>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    );
  };

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-indigo-600">
            {source === "monitor" ? "Storefront order" : "Admin-created order"}
          </p>
          <h1 className="mt-1 break-all font-mono text-xl font-bold text-gray-900">Order ID: {order?._id || order?.id || orderId}</h1>
        </div>
        <Link to="/orders" className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50">
          Back to orders
        </Link>
      </div>
      {loading ? (
        <div className="rounded-xl border border-gray-200 bg-white p-8 text-center text-sm text-gray-500">Loading order details…</div>
      ) : !order ? (
        <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">Order details are unavailable.</div>
      ) : source === "monitor" ? (
        <MonitorOrderCard order={order} onPrint={setPrintOrdersList} customerLoyaltyMap={{}} />
      ) : (
        <AdminOrderCard
          order={order}
          isSelected={false}
          toggleSelect={() => {}}
          onPrint={setPrintOrdersList}
          customerLoyaltyMap={{}}
        />
      )}
      {renderControlDetails()}
      {!canControlOrders && order && (canReadReturns || canReadExchanges || canCreateReturns || canCreateExchanges) && (
        <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Customer return &amp; exchange requests</h2>
              <p className="mt-1 text-xs text-slate-500">Order requests from customers and Admins, with current status and requester.</p>
            </div>
            <div className="flex flex-wrap gap-2">
              {(String(order.status || "").toLowerCase() === "delivered" || String(order.deliveryOrder?.state || order.delivery?.state || "").toUpperCase() === "DELIVERED" || order.checkoutGroupId) && canCreateReturns && (
                <button type="button" onClick={() => openOrderRequestDialog("RETURN")} className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-800">
                  Request return
                </button>
              )}
              {(String(order.status || "").toLowerCase() === "delivered" || String(order.deliveryOrder?.state || order.delivery?.state || "").toUpperCase() === "DELIVERED" || order.checkoutGroupId) && canCreateExchanges && (
                <button type="button" onClick={() => openOrderRequestDialog("EXCHANGE")} className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-800">
                  Request exchange
                </button>
              )}
              <button type="button" onClick={fetchOrderReturnExchangeRequests} disabled={returnExchangeRequestsLoading} className="rounded-lg border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 disabled:opacity-50">
                {returnExchangeRequestsLoading ? "Refreshing..." : "Refresh"}
              </button>
            </div>
          </div>
          {returnExchangeRequestsError && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">{returnExchangeRequestsError}</p>}
          {returnExchangeRequestsLoading ? (
            <p className="py-2 text-center text-xs text-slate-500">Loading request history...</p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {canReadReturns && (
                <div className="space-y-2">
                  <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Returns</h3>
                  {customerReturnRequests.length ? customerReturnRequests.map((request) => {
                    const event = request.events?.find((item) => ["REQUESTED", "AUTO_APPROVED_BY_POLICY"].includes(item.eventType));
                    const origin = event?.metadata?.requestedByRole || event?.actorRole || "UNKNOWN";
                    const orderLabel = request.orderId && request.orderId !== orderId
                      ? ` · Order #${requestHistoryOrderReferences[request.orderId] || request.orderId.slice(0, 8)}`
                      : "";
                    return <p key={request.id} className="rounded-lg bg-rose-50 p-3 text-xs text-slate-700">RMA-{request.id.slice(0, 8).toUpperCase()} · {String(request.lifecycleStatus || "REQUESTED").replace(/_/g, " ")} · by {String(origin).toLowerCase()}{orderLabel}{request.checkoutRequestId ? ` · Group ${request.checkoutRequestId.slice(0, 8).toUpperCase()}` : ""} · {request.reason || "No reason recorded"}</p>;
                  }) : <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">No return requests found.</p>}
                </div>
              )}
              {canReadExchanges && (
                <div className="space-y-2">
                  <h3 className="text-[11px] font-bold uppercase tracking-wide text-slate-500">Exchanges</h3>
                  {customerExchangeRequests.length ? customerExchangeRequests.map((request) => {
                    const event = request.events?.find((item) => item.eventType === "REQUESTED");
                    const orderLabel = request.orderId && request.orderId !== orderId
                      ? ` · Order #${requestHistoryOrderReferences[request.orderId] || request.orderId.slice(0, 8)}`
                      : "";
                    return <p key={request.id} className="rounded-lg bg-blue-50 p-3 text-xs text-slate-700">EX-{request.id.slice(0, 8).toUpperCase()} · {String(request.status || "REQUESTED").replace(/_/g, " ")} · by {String(event?.actorRole || "UNKNOWN").toLowerCase()}{orderLabel}{request.checkoutRequestId ? ` · Group ${request.checkoutRequestId.slice(0, 8).toUpperCase()}` : ""} · {String(request.reasonCode || "No reason recorded").replace(/_/g, " ")}</p>;
                  }) : <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">No exchange requests found.</p>}
                </div>
              )}
            </div>
          )}
        </section>
      )}
      {requestDialogType && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/50 p-4">
          <form onSubmit={submitOrderRequest} className="w-full max-w-xl space-y-4 rounded-2xl bg-white p-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-slate-900">
                  Create customer {requestDialogType === "RETURN" ? "return" : "exchange"} request
                </h2>
                <p className="mt-1 text-xs text-slate-500">
                  {requestCheckoutGroupId
                    ? `One submission can cover eligible items across this checkout's hub orders; each hub case keeps its own review, route, logistics, and accounting.`
                    : "This creates a request for the normal review, logistics, and accounting workflow. It does not complete a return or issue a refund."}
                </p>
              </div>
              <button type="button" onClick={() => setRequestDialogType("")} className="rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-slate-100" aria-label="Close request form">×</button>
            </div>
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-[11px] text-amber-900">
              Admin may create a case after the customer return window, but only for confirmed-delivered, unclaimed quantities. This action opens a case; it does not approve a refund, move inventory, or dispatch a parcel.
            </p>
            {requestOrders.some((childOrder) => childOrder.eligibilityMessage) && (
              <div className="space-y-1 rounded-lg border border-slate-200 bg-slate-50 p-3 text-[10px] text-slate-600">
                {requestOrders.filter((childOrder) => childOrder.eligibilityMessage).map((childOrder) => (
                  <p key={childOrder.id}>Order #{childOrder.orderReference}: {childOrder.eligibilityMessage}</p>
                ))}
              </div>
            )}
            {requestDialogType === "EXCHANGE" && (
              <div className="space-y-2 rounded-lg border border-slate-200 p-3">
                <label className="block text-xs font-semibold text-slate-700">
                  Search replacement products
                  <input
                    value={replacementProductSearch}
                    onChange={(event) => setReplacementProductSearch(event.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 font-normal"
                    placeholder="Search products to exchange for"
                  />
                </label>
                <p className="text-[10px] text-slate-500">
                  {replacementProductsLoading
                    ? "Searching catalog..."
                    : replacementProductSearch.trim().length < 2
                      ? "Leave a line on its purchased product or search a different replacement for each selected item."
                      : replacementProductResults.length
                        ? `${replacementProductResults.length} product(s) found.`
                        : "No active products found."}
                </p>
                <p className="text-[10px] text-slate-500">Replacement stock is confirmed and reserved by the assigned hub during its normal review workflow.</p>
                <label className="block text-xs font-semibold text-slate-700">
                  Exchange reason
                  <select
                    value={requestForm.reasonCode}
                    onChange={(event) => setRequestForm((current) => ({ ...current, reasonCode: event.target.value }))}
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal"
                  >
                    <option value="SIZE_OR_FIT">Size or fit</option>
                    <option value="DEFECTIVE">Defective product</option>
                    <option value="WRONG_ITEM">Wrong item</option>
                    <option value="DAMAGED_IN_TRANSIT">Damaged in transit</option>
                    <option value="STITCHING_DEFECT">Stitching defect</option>
                    <option value="THREADING_ISSUE">Threading issue</option>
                    <option value="OTHER">Other</option>
                  </select>
                </label>
              </div>
            )}
            <div className="max-h-[45vh] space-y-2 overflow-y-auto pr-1">
              {requestEligibleItems.map((item) => {
                const itemKey = requestOrderItemKey(item);
                const selection = requestSelections[itemKey] || {};
                const selectedProduct = replacementProductSelections[itemKey] ||
                  replacementProductResults.find((product) =>
                    String(product._id || product.id) === String(selection.replacementProductId || ""),
                  ) || null;
                const selectedProductId = String(selectedProduct?._id || selectedProduct?.id || "");
                const variants = Array.isArray(selectedProduct?.variants) ? selectedProduct.variants : [];
                const maxQuantity = Number(item.availableQuantity ?? item.quantity ?? 0);
                return (
                  <div key={itemKey} className="rounded-lg border border-slate-200 p-3">
                    <p className="text-[10px] font-bold uppercase tracking-wide text-slate-600">
                      Order #{item.orderReference} · {item.distributorName}
                    </p>
                    <p className="mt-1 text-xs font-semibold text-slate-800">
                      {item.name || item.productId} · {[item.size, item.color].filter(Boolean).join(" / ") || "variant not specified"}
                    </p>
                    <div className="mt-2 grid gap-3 sm:grid-cols-[1fr_100px]">
                      <div className="space-y-2">
                        {requestDialogType === "EXCHANGE" && (
                          <>
                            <label className="block text-[10px] font-semibold text-slate-600">
                              Replacement product
                              <select
                                value={selection.replacementProductId || ""}
                                onChange={(event) => {
                                  const product = replacementProductResults.find((candidate) =>
                                    String(candidate._id || candidate.id) === event.target.value,
                                  ) || null;
                                  const firstAvailable = product?.variants?.find((variant) => Number(variant.quantity || 0) > 0) ||
                                    product?.variants?.[0] || {};
                                  setReplacementProductSelections((current) => ({
                                    ...current,
                                    [itemKey]: product,
                                  }));
                                  setRequestSelections((current) => ({
                                    ...current,
                                    [itemKey]: {
                                      ...current[itemKey],
                                      replacementProductId: product ? String(product._id || product.id) : "",
                                      replacementSize: product ? String(firstAvailable.size || "") : String(item.size || ""),
                                      replacementColor: product ? String(firstAvailable.color || "") : String(item.color || ""),
                                    },
                                  }));
                                }}
                                className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 font-normal"
                              >
                                <option value="">Same as purchased product</option>
                                {replacementProductResults.map((product) => (
                                  <option key={product._id || product.id} value={product._id || product.id}>
                                    {product.name} · {currency}{Number(product.price || 0).toLocaleString()}
                                  </option>
                                ))}
                                {selectedProductId && !replacementProductResults.some((product) =>
                                  String(product._id || product.id) === selectedProductId,
                                ) && <option value={selectedProductId}>{selectedProduct?.name || "Selected product"}</option>}
                              </select>
                            </label>
                            {selectedProductId && variants.length > 0 && (
                              <label className="block text-[10px] font-semibold text-slate-600">
                                Replacement variant
                                <select
                                  value={`${selection.replacementSize || ""}|${selection.replacementColor || ""}`}
                                  onChange={(event) => {
                                    const [size, color] = event.target.value.split("|");
                                    setRequestSelections((current) => ({
                                      ...current,
                                      [itemKey]: { ...current[itemKey], replacementSize: size, replacementColor: color },
                                    }));
                                  }}
                                  className="mt-1 w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 font-normal"
                                >
                                  {variants.map((variant, index) => (
                                    <option key={`${variant.size}-${variant.color}-${index}`} value={`${variant.size || ""}|${variant.color || ""}`}>
                                      {variant.size || "One size"}{variant.color ? ` · ${variant.color}` : ""} · stock {Number(variant.quantity || 0)}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            )}
                            {selectedProductId && variants.length === 0 && (
                              <p className="text-[10px] text-amber-700">No variants are listed; confirm this replacement during review.</p>
                            )}
                          </>
                        )}
                      </div>
                      <label className="block text-[10px] font-semibold text-slate-600">
                        Quantity · {maxQuantity} remaining
                        <input
                          type="number"
                          min="0"
                          max={maxQuantity}
                          step="1"
                          value={selection.quantity ?? 0}
                          onChange={(event) => setRequestSelections((current) => ({
                            ...current,
                            [itemKey]: { ...current[itemKey], quantity: event.target.value },
                          }))}
                          className="mt-1 w-full rounded-md border border-slate-200 px-2 py-1.5 text-sm font-normal"
                        />
                      </label>
                    </div>
                  </div>
                );
              })}
            </div>
            <label className="block text-xs font-semibold text-slate-700">
              {requestDialogType === "RETURN" ? "Return reason" : "Additional details"}
              <textarea
                rows={3}
                maxLength={requestDialogType === "RETURN" ? 2000 : 1000}
                required={requestDialogType === "RETURN" || requestForm.reasonCode === "OTHER"}
                value={requestForm.reason}
                onChange={(event) => setRequestForm((current) => ({ ...current, reason: event.target.value }))}
                placeholder={requestDialogType === "RETURN" ? "Explain why this item is being returned." : "Add context for the customer-return review."}
                className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm font-normal"
              />
            </label>
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button type="button" onClick={() => setRequestDialogType("")} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-600">Cancel</button>
              <button type="submit" disabled={requestBusy} className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">
                {requestBusy ? "Submitting..." : `Create ${requestDialogType === "RETURN" ? "return" : "exchange"} request`}
              </button>
            </div>
          </form>
        </div>
      )}
      {cancelDialogOpen && canControlOrders && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <form onSubmit={submitAdminCancellation} className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-5 shadow-2xl">
            <div>
              <h2 className="text-base font-bold text-slate-900">Cancel order</h2>
              <p className="mt-1 text-xs text-slate-600">This releases eligible stock and gift reservations. Cancellation is blocked after NCM handoff, self-delivery dispatch, or for paid orders, which must use the refund workflow.</p>
            </div>
            <label className="block text-xs font-semibold text-slate-700">
              Cancellation reason
              <textarea
                autoFocus
                required
                minLength={10}
                maxLength={500}
                rows={4}
                value={cancellationReason}
                onChange={(event) => setCancellationReason(event.target.value)}
                placeholder="Record why this order is being cancelled."
                className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm font-normal"
              />
            </label>
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button type="button" onClick={() => setCancelDialogOpen(false)} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-600">Keep order</button>
              <button
                type="submit"
                disabled={cancellationBusy || cancellationReason.trim().length < 10}
                className="rounded-lg bg-rose-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
              >
                {cancellationBusy ? "Cancelling..." : "Confirm cancellation"}
              </button>
            </div>
          </form>
        </div>
      )}
      {priceDialogOpen && canControlOrders && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <form onSubmit={submitAdminPriceAdjustment} className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-5 shadow-2xl">
            <div>
              <h2 className="text-base font-bold text-slate-900">Adjust order price</h2>
              <p className="mt-1 text-xs text-slate-600">The fixed NPR change applies to the final total, including delivery. Original item prices stay unchanged. Adjustments are locked after payment or carrier handoff.</p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-xs font-semibold text-slate-700">
                Adjustment
                <select
                  required
                  value={priceForm.kind}
                  onChange={(event) => setPriceForm((current) => ({ ...current, kind: event.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2.5 text-sm font-normal"
                >
                  <option value="DISCOUNT">Discount</option>
                  <option value="INCREASE">Increase</option>
                </select>
              </label>
              <label className="text-xs font-semibold text-slate-700">
                Fixed amount ({currency})
                <input
                  type="number"
                  required
                  min="0.01"
                  step="0.01"
                  value={priceForm.amount}
                  onChange={(event) => setPriceForm((current) => ({ ...current, amount: event.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2.5 text-sm font-normal"
                />
              </label>
            </div>
            <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
              Current final total: <strong>{currency}{Number(controlDetails?.order?.amount || 0).toLocaleString()}</strong>
            </p>
            <label className="block text-xs font-semibold text-slate-700">
              Reason
              <textarea
                required
                minLength={10}
                maxLength={500}
                rows={3}
                value={priceForm.reason}
                onChange={(event) => setPriceForm((current) => ({ ...current, reason: event.target.value }))}
                placeholder="Record the reason for this price change."
                className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm font-normal"
              />
            </label>
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button type="button" onClick={() => setPriceDialogOpen(false)} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-600">Cancel</button>
              <button type="submit" disabled={priceAdjustmentBusy || !priceForm.amount || priceForm.reason.trim().length < 10} className="rounded-lg bg-amber-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">
                {priceAdjustmentBusy ? "Saving..." : "Apply price adjustment"}
              </button>
            </div>
          </form>
        </div>
      )}
      {paymentDialogOpen && canControlOrders && canRecordOrderPayment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <form onSubmit={submitAdminPayment} className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-5 shadow-2xl">
            <div>
              <h2 className="text-base font-bold text-slate-900">
                {paymentMode === "COD_RECEIPT" ? "Record COD received" : "Record bank / QR prepayment"}
              </h2>
              <p className="mt-1 text-xs text-slate-600">
                {paymentMode === "COD_RECEIPT"
                  ? "Confirm the remaining COD balance was received by Admin and select the Treasury account. NCM COD can be updated only before the parcel is sent out for delivery."
                  : "Verify the money reached the selected Treasury account before recording it. Partial or full payments are accepted; self-delivery COD updates until completion and NCM updates only before out-for-delivery."}
              </p>
            </div>
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm">
              <span className="text-xs font-semibold text-emerald-800">
                {paymentMode === "COD_RECEIPT" ? "Remaining COD to record" : "Remaining order balance"}
              </span>
              <strong className="mt-1 block text-lg text-emerald-950">{currency}{outstandingBalance.toLocaleString()}</strong>
            </div>
            {paymentMode !== "COD_RECEIPT" && (
              <label className="block text-xs font-semibold text-slate-700">
                Verified payment amount (NPR)
                <input
                  type="number"
                  required
                  min="0.01"
                  max={outstandingBalance.toFixed(2)}
                  step="0.01"
                  value={paymentForm.amount}
                  onChange={(event) => setPaymentForm((current) => ({ ...current, amount: event.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2.5 text-sm font-normal"
                />
              </label>
            )}
            <label className="block text-xs font-semibold text-slate-700">
              Payment method
              <select
                required
                value={paymentForm.tenderMethod}
                onChange={(event) => {
                  const tenderMethod = event.target.value;
                  const account = paymentAccounts.find((entry) =>
                    getPaymentAccountTypes(tenderMethod, paymentMode === "COD_RECEIPT")
                      .includes(String(entry.accountType || "").toUpperCase()),
                  );
                  setPaymentForm((current) => ({
                    ...current,
                    tenderMethod,
                    financialAccountId: account?.id || "",
                  }));
                }}
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2.5 text-sm font-normal"
              >
                {paymentMode === "COD_RECEIPT" && <option value="CASH">Cash</option>}
                <option value="BANK_TRANSFER">Bank transfer</option>
                <option value="QR_PAYMENT">QR payment</option>
              </select>
            </label>
            <label className="block text-xs font-semibold text-slate-700">
              {paymentMode === "COD_RECEIPT" ? "Treasury account received into" : "Deposit to Treasury account"}
              <select
                required
                value={paymentForm.financialAccountId}
                onChange={(event) => setPaymentForm((current) => ({ ...current, financialAccountId: event.target.value }))}
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2.5 text-sm font-normal"
              >
                <option value="">Select an active mapped Treasury account</option>
                {paymentAccounts
                  .filter((account) => getPaymentAccountTypes(paymentForm.tenderMethod, paymentMode === "COD_RECEIPT")
                    .includes(String(account.accountType || "").toUpperCase()))
                  .map((account) => (
                  <option key={account.id} value={account.id}>{account.accountName} · {account.accountingAccount.accountCode}</option>
                  ))}
              </select>
            </label>
            <label className="block text-xs font-semibold text-slate-700">
              {paymentForm.tenderMethod === "CASH" ? "Receipt reference / note" : "Payment reference"}
              <input
                required
                minLength={3}
                maxLength={191}
                value={paymentForm.evidenceReference}
                onChange={(event) => setPaymentForm((current) => ({ ...current, evidenceReference: event.target.value }))}
                placeholder={paymentForm.tenderMethod === "CASH" ? "Receipt number or record reference" : "Transaction ID or verified payment reference"}
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2.5 text-sm font-normal"
              />
            </label>
            <p className="rounded-lg bg-slate-50 p-3 text-[11px] text-slate-600">
              {paymentMode === "COD_RECEIPT"
                ? "This records receipt of the remaining COD balance and leaves delivery status unchanged."
                : "Only record funds verified in the selected Treasury account. The unpaid balance remains COD and the payment is held as a customer advance until delivery accounting recognizes the sale."}
            </p>
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button type="button" onClick={() => setPaymentDialogOpen(false)} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-600">Cancel</button>
              <button
                type="submit"
                disabled={paymentBusy || !paymentForm.financialAccountId || paymentForm.evidenceReference.trim().length < 3 || paymentAccounts.length === 0}
                className="rounded-lg bg-emerald-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
              >
                {paymentBusy ? "Recording..." : paymentMode === "COD_RECEIPT" ? "Confirm COD received" : "Confirm verified payment"}
              </button>
            </div>
          </form>
        </div>
      )}
      {addressDialogOpen && canControlOrders && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <form onSubmit={submitAdminAddressUpdate} className="max-h-[94vh] w-full max-w-2xl space-y-4 overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl">
            <div>
              <h2 className="text-base font-bold text-slate-900">Update delivery address</h2>
              <p className="mt-1 text-xs text-slate-600">For self-delivery already with the rider, this updates the active destination and notifies the assigned hub. NCM-booked parcels must be redirected in NCM delivery details.</p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {[
                ["firstName", "First name"],
                ["lastName", "Last name"],
                ["phone", "Phone"],
                ["landmark", "Landmark"],
                ["city", "City"],
                ["district", "District"],
                ["state", "Province"],
                ["zipcode", "Postal code"],
                ["ncmBranch", "NCM destination branch"],
              ].map(([field, label]) => (
                <label key={field} className="text-xs font-semibold text-slate-700">
                  {label}{["firstName", "phone", "city", "district", "state"].includes(field) ? " *" : ""}
                  <input
                    required={["firstName", "phone", "city", "district", "state"].includes(field)}
                    maxLength={field === "phone" ? 40 : field === "zipcode" ? 20 : 120}
                    value={addressForm[field] || ""}
                    onChange={(event) => setAddressForm((current) => ({ ...current, [field]: event.target.value }))}
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal"
                  />
                </label>
              ))}
              <label className="text-xs font-semibold text-slate-700 sm:col-span-2">
                Street address *
                <textarea
                  required
                  maxLength={500}
                  rows={2}
                  value={addressForm.street || ""}
                  onChange={(event) => setAddressForm((current) => ({ ...current, street: event.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm font-normal"
                />
              </label>
              <label className="text-xs font-semibold text-slate-700 sm:col-span-2">
                Delivery instructions
                <textarea
                  maxLength={500}
                  rows={2}
                  value={addressForm.deliveryInstruction || ""}
                  onChange={(event) => setAddressForm((current) => ({ ...current, deliveryInstruction: event.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm font-normal"
                />
              </label>
            </div>
            <label className="block text-xs font-semibold text-slate-700">
              Reason for address change
              <textarea
                required
                minLength={10}
                maxLength={500}
                rows={3}
                value={addressReason}
                onChange={(event) => setAddressReason(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm font-normal"
              />
            </label>
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button type="button" onClick={() => setAddressDialogOpen(false)} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-600">Cancel</button>
              <button type="submit" disabled={addressBusy || addressReason.trim().length < 10} className="rounded-lg bg-indigo-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">
                {addressBusy ? "Saving..." : "Save address"}
              </button>
            </div>
          </form>
        </div>
      )}
      {fulfillmentDialogOpen && canControlOrders && controlDetails?.order?.orderAssignment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <form onSubmit={submitAdminFulfillmentUpdate} className="w-full max-w-lg space-y-4 rounded-2xl bg-white p-5 shadow-2xl">
            <div>
              <h2 className="text-base font-bold text-slate-900">Update fulfillment stage</h2>
              <p className="mt-1 text-xs text-slate-600">Admin updates follow the same fulfillment sequence, checklist, gift/card, and packing validation as the assigned hub. Delivery and carrier states cannot be changed here.</p>
            </div>
            <label className="block text-xs font-semibold text-slate-700">
              New fulfillment stage
              <select
                required
                value={fulfillmentStatus}
                onChange={(event) => setFulfillmentStatus(event.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal"
              >
                <option value="">Select a stage</option>
                {getAdminFulfillmentChoices(controlDetails.order.orderAssignment).map((stage) => (
                  <option key={stage} value={stage}>{stage.replace(/_/g, " ")}</option>
                ))}
              </select>
            </label>
            {!controlDetails.order.orderAssignment.distributor && (
              <label className="flex items-center gap-2 text-xs font-semibold text-slate-700">
                <input
                  type="checkbox"
                  checked={fulfillmentData.stitchingBrandingCompleted === true}
                  onChange={(event) => setFulfillmentData((current) => ({
                    ...current,
                    stitchingBrandingCompleted: event.target.checked,
                  }))}
                />
                Manufacturer confirmed stitching and branding
              </label>
            )}
            {["letter_ready", "checklist_complete"].includes(fulfillmentStatus) && (
              <fieldset className="space-y-2 rounded-xl border border-slate-200 p-3">
                <legend className="px-1 text-xs font-semibold text-slate-700">
                  {fulfillmentStatus === "letter_ready" ? "Customer letter confirmation" : "Packing checklist"}
                </legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {getAdminChecklistFields(controlDetails.order.orderAssignment).map(([key, label]) => (
                    <label key={key} className="flex items-center gap-2 text-[11px] text-slate-700">
                      <input
                        type="checkbox"
                        checked={fulfillmentData.packagingChecklist?.[key] === true}
                        onChange={(event) => setFulfillmentData((current) => ({
                          ...current,
                          packagingChecklist: {
                            ...current.packagingChecklist,
                            [key]: event.target.checked,
                          },
                        }))}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {fulfillmentStatus === "package_details_complete" && (
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-xs font-semibold text-slate-700">
                  Package weight (kg)
                  <input
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={fulfillmentData.packageWeight || ""}
                    onChange={(event) => setFulfillmentData((current) => ({ ...current, packageWeight: event.target.value }))}
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal"
                  />
                </label>
                <label className="text-xs font-semibold text-slate-700">
                  Package type
                  <select
                    value={fulfillmentData.packageType || "Box"}
                    onChange={(event) => setFulfillmentData((current) => ({ ...current, packageType: event.target.value }))}
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal"
                  >
                    {["Box", "Polybag", "Envelope", "Carton", "Gift Box"].map((type) => <option key={type}>{type}</option>)}
                  </select>
                </label>
                <label className="text-xs font-semibold text-slate-700">
                  Dimensions
                  <input
                    value={fulfillmentData.packageDimensions || ""}
                    onChange={(event) => setFulfillmentData((current) => ({ ...current, packageDimensions: event.target.value }))}
                    placeholder="30 × 20 × 10 cm"
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal"
                  />
                </label>
                <label className="text-xs font-semibold text-slate-700">
                  Product type
                  <input
                    value={fulfillmentData.productType || ""}
                    onChange={(event) => setFulfillmentData((current) => ({ ...current, productType: event.target.value }))}
                    className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal"
                  />
                </label>
                <label className="text-xs font-semibold text-slate-700 sm:col-span-2">
                  Product description
                  <textarea
                    rows={2}
                    value={fulfillmentData.productDescription || ""}
                    onChange={(event) => setFulfillmentData((current) => ({ ...current, productDescription: event.target.value }))}
                    className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm font-normal"
                  />
                </label>
                <label className="text-xs font-semibold text-slate-700 sm:col-span-2">
                  Delivery / packing instructions
                  <textarea
                    rows={2}
                    value={fulfillmentData.deliveryInstruction || ""}
                    onChange={(event) => setFulfillmentData((current) => ({ ...current, deliveryInstruction: event.target.value }))}
                    className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm font-normal"
                  />
                </label>
                <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 sm:col-span-2">
                  <input
                    type="checkbox"
                    checked={fulfillmentData.isFragile === true}
                    onChange={(event) => setFulfillmentData((current) => ({ ...current, isFragile: event.target.checked }))}
                  />
                  Package is fragile
                </label>
              </div>
            )}
            <label className="block text-xs font-semibold text-slate-700">
              Reason for Admin update
              <textarea
                required
                minLength={10}
                maxLength={500}
                rows={3}
                value={fulfillmentReason}
                onChange={(event) => setFulfillmentReason(event.target.value)}
                placeholder="Explain the operational reason for this stage update."
                className="mt-1 w-full rounded-lg border border-slate-200 p-3 text-sm font-normal"
              />
            </label>
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
              <button type="button" onClick={() => setFulfillmentDialogOpen(false)} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-600">Cancel</button>
              <button
                type="submit"
                disabled={fulfillmentBusy || !fulfillmentStatus || fulfillmentReason.trim().length < 10}
                className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
              >
                {fulfillmentBusy ? "Saving..." : "Update fulfillment"}
              </button>
            </div>
          </form>
        </div>
      )}
      {printOrdersList && (
        <ShippingLabelModal
          orders={printOrdersList}
          currency={currency}
          onClose={() => setPrintOrdersList(null)}
        />
      )}
    </section>
  );
};

export default Orders;
