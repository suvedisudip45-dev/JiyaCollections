/* eslint-disable no-unused-vars */
import React, { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ShopContext } from "../context/ShopContext";
import { getStorefrontName } from "../constants/storefrontContent";
import { clearAuthTokens } from "../auth/tokenStorage";
import { getOrderFinancialSummary } from "../utils/orderAmount";
import { logFrontendWarning, runLoggedApiRequest, trackFrontendEvent } from "../utils/apiLogger";
import Title from "../components/Title";
import axios from "axios";
import { toast } from "react-toastify";
import Pagination from "../components/Pagination";
import {
  Package,
  Truck,
  CheckCircle2,
  Clock,
  AlertCircle,
  Search,
  RotateCcw,
  Copy,
  FileText,
  MapPin,
  Calendar,
  CreditCard,
  ChevronRight,
  Printer,
  X,
  ShoppingBag,
  ExternalLink,
  Box,
  Layers,
  Sparkles,
  Star,
  Gift,
} from "lucide-react";

const parseOrderItems = (items) => {
  if (typeof items === "string") {
    try {
      items = JSON.parse(items);
    } catch {
      return [];
    }
  }
  return Array.isArray(items)
    ? items.filter((item) => item && typeof item === "object" && !Array.isArray(item))
    : [];
};

const getCustomerItemProductCode = (item) => item?.productCode || item?.skuCode || item?.product?.skuCode || null;

const parseObject = (value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const formatCurrencyAmount = (currency, cents) => (
  `${currency}${(cents / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}`
);

const getReturnCustomerPayableCents = (request) => {
  const exchangeSettlement = parseObject(request.refundPolicySnapshot).exchangeSettlement;
  if (exchangeSettlement?.customerPayableAmount !== undefined) {
    return toCurrencyCents(exchangeSettlement.customerPayableAmount);
  }
  return toCurrencyCents(request.approvedRefundAmount ?? request.totalRefundAmount ?? 0);
};

const getExchangeCustomerSettlementCents = (request) => (
  request.customerSettlementAmountOverride !== null &&
  request.customerSettlementAmountOverride !== undefined
    ? toCurrencyCents(request.customerSettlementAmountOverride)
    : toCurrencyCents(request.priceDifference || 0) + toCurrencyCents(request.customerExchangeCharge || 0)
);

const getCompletedReturnQuantityMap = (order, returnRequests) => {
  const orderId = String(order.id || order._id || "");
  const quantities = new Map();
  for (const request of returnRequests) {
    if (
      String(request.orderId || "") !== orderId ||
      String(request.refundStatus || "").toUpperCase() !== "COMPLETED"
    ) continue;
    for (const item of parseOrderItems(request.items)) {
      const key = getRequestClaimKey(item);
      quantities.set(key, (quantities.get(key) || 0) + Math.max(0, Number(item.quantity || 0)));
    }
  }
  return quantities;
};

const getCustomerSettlementSummaries = (orderId, returnRequests, exchangeRequests, currency) => {
  const summaries = [];
  for (const request of returnRequests) {
    if (String(request.orderId || "") !== String(orderId || "")) continue;
    const lifecycleStatus = String(request.lifecycleStatus || "").toUpperCase();
    if (["REJECTED_BY_ADMIN", "INSPECTED_FAILED", "CANCELLED", "CLOSED_UNFULFILLED"].includes(lifecycleStatus)) continue;

    const policy = parseObject(request.refundPolicySnapshot);
    const exchangeSettlement = parseObject(policy.exchangeSettlement);
    const isExchangeConversion = Object.keys(exchangeSettlement).length > 0;
    const customerPayableCents = getReturnCustomerPayableCents(request);
    const customerReceivableCents = toCurrencyCents(exchangeSettlement.customerReceivableAmount || 0);
    const isCompleted = String(request.refundStatus || "").toUpperCase() === "COMPLETED" ||
      lifecycleStatus === "REFUNDED";
    let amountLabel = "Return amount pending approval";
    if (customerReceivableCents > 0) {
      amountLabel = `You owe ${formatCurrencyAmount(currency, customerReceivableCents)}`;
    } else if (customerPayableCents > 0) {
      amountLabel = `${isCompleted ? "Refund paid to you" : "Refund due to you"} ${formatCurrencyAmount(currency, customerPayableCents)}`;
    } else if (request.approvedRefundAmount !== null && request.approvedRefundAmount !== undefined) {
      amountLabel = "No customer balance";
    }

    const details = [String(request.lifecycleStatus || "REQUESTED").replace(/_/g, " ")];
    const returnChargeCents = toCurrencyCents(policy.customerReturnCharge || 0);
    if (returnChargeCents > 0) details.push(`Return charge ${formatCurrencyAmount(currency, returnChargeCents)}`);
    const deliveryFeeCents = toCurrencyCents(policy.originalDeliveryFee || 0);
    const refundedDeliveryFeeCents = toCurrencyCents(policy.originalDeliveryFeeRefunded || 0);
    if (deliveryFeeCents > refundedDeliveryFeeCents) {
      details.push(`Original delivery fee not refunded: ${formatCurrencyAmount(currency, deliveryFeeCents - refundedDeliveryFeeCents)}`);
    }
    if (request.refundPayer) details.push(`Refund payer: ${String(request.refundPayer).toLowerCase()}`);
    if (isExchangeConversion) details.push("Converted from exchange");

    summaries.push({
      id: `return-${request.id}`,
      title: "Return",
      amountLabel,
      details: details.join(" · ") || String(request.lifecycleStatus || "REQUESTED").replace(/_/g, " "),
      settled: isCompleted,
    });
  }

  for (const request of exchangeRequests) {
    if (String(request.orderId || "") !== String(orderId || "")) continue;
    const status = String(request.status || "REQUESTED").toUpperCase();
    if (["REJECTED", "CANCELLED", "CLOSED_UNFULFILLED", "CONVERTED_TO_RETURN"].includes(status)) continue;
    if (status === "REQUESTED") {
      summaries.push({
        id: `exchange-${request.id}`,
        title: "Exchange",
        amountLabel: "Amount pending approval",
        details: "Exchange request is awaiting review",
        settled: false,
      });
      continue;
    }

    const settlementCents = getExchangeCustomerSettlementCents(request);
    const isSettled = Boolean(request.replacementDeliveredAt) || status === "COMPLETED";
    const amountLabel = settlementCents > 0
      ? `${isSettled ? "Collected from you" : "You owe"} ${formatCurrencyAmount(currency, settlementCents)}`
      : settlementCents < 0
        ? `${isSettled ? "Refund paid to you" : "Refund due to you"} ${formatCurrencyAmount(currency, Math.abs(settlementCents))}`
        : "No customer balance";
    const details = [
      `Product difference ${formatCurrencyAmount(currency, toCurrencyCents(request.priceDifference || 0))}`,
      `Exchange charge ${formatCurrencyAmount(currency, toCurrencyCents(request.customerExchangeCharge || 0))}`,
      status.replace(/_/g, " "),
    ];
    summaries.push({
      id: `exchange-${request.id}`,
      title: "Exchange",
      amountLabel,
      details: details.join(" · "),
      settled: isSettled,
    });
  }
  return summaries;
};

const getCustomerPaymentDisplay = (order, currency, hasDeliveryOccurred, returnRequests = []) => {
  const completedReturnQuantities = getCompletedReturnQuantityMap(order, returnRequests);
  const orderItems = parseOrderItems(order.items);
  const orderedQuantities = new Map();
  for (const item of orderItems) {
    const key = getRequestClaimKey(item);
    orderedQuantities.set(key, (orderedQuantities.get(key) || 0) + Math.max(0, Number(item.quantity || 0)));
  }
  const hasCompletedFullReturn = orderedQuantities.size > 0 && [...orderedQuantities].every(([key, quantity]) => (
    (completedReturnQuantities.get(key) || 0) >= quantity
  ));
  const completedRefundCents = returnRequests
    .filter((request) =>
      String(request.orderId || "") === String(order.id || order._id || "") &&
      String(request.refundStatus || "").toUpperCase() === "COMPLETED"
    )
    .reduce((total, request) => total + getReturnCustomerPayableCents(request), 0);
  if (hasCompletedFullReturn) {
    return {
      label: completedRefundCents > 0 ? "Refunded" : "Returned",
      detail: completedRefundCents > 0
        ? `Return refund paid: ${formatCurrencyAmount(currency, completedRefundCents)}`
        : "Return completed; no refund payable",
      paid: false,
      refunded: completedRefundCents > 0,
    };
  }
  const partialReturnDetail = completedReturnQuantities.size > 0
    ? completedRefundCents > 0
      ? `Partial return refund paid: ${formatCurrencyAmount(currency, completedRefundCents)}`
      : "Some items returned"
    : null;
  if (partialReturnDetail && completedRefundCents > 0) {
    return {
      label: "Partially refunded",
      detail: partialReturnDetail,
      paid: false,
      refunded: true,
    };
  }

  const isCod = /cod|cash/i.test(String(order.paymentMethod || ""));
  const ncmCodStillDue = isCod &&
    order.deliveryOrder?.ncmOrderId !== null &&
    order.deliveryOrder?.ncmOrderId !== undefined &&
    Number(order.deliveryOrder?.codAmount || 0) > 0;
  const ncmPaymentStatusSyncedAt = Date.parse(order.deliveryOrder?.ncmPaymentStatusSyncedAt || "");
  const ncmCollectionConfirmed = ncmCodStillDue &&
    ["COD TRANSFER PENDING", "COMPLETED"].includes(String(order.deliveryOrder?.ncmPaymentStatus || "").trim().toUpperCase()) &&
    Number.isFinite(ncmPaymentStatusSyncedAt) &&
    ncmPaymentStatusSyncedAt <= Date.now();
  const paymentConfirmed = ncmCodStillDue ? ncmCollectionConfirmed : Boolean(order.payment);
  const amountDue = `${currency}${Number(
    ncmCodStillDue ? order.deliveryOrder.codAmount : order.amount || 0
  ).toLocaleString()}`;
  if (paymentConfirmed) {
    return {
      label: isCod ? "COD paid" : "Paid",
      detail: [
        ncmCollectionConfirmed
          ? "Collected by NCM"
          : isCod && String(order.distributorCollectionStatus || "").toUpperCase() === "POSTED"
            ? "Collected by the distributor"
            : "Payment received",
        partialReturnDetail,
      ].filter(Boolean).join(" · "),
      paid: true,
    };
  }
  if (isCod && hasDeliveryOccurred) {
    return {
      label: "COD paid",
      detail: ["Paid on successful delivery", partialReturnDetail].filter(Boolean).join(" · "),
      paid: true,
    };
  }
  return {
    label: `Amount due: ${amountDue}`,
    detail: [partialReturnDetail, isCod ? "Pay on delivery" : String(order.paymentMethod || "Payment pending").replaceAll("_", " ")].filter(Boolean).join(" · "),
    paid: false,
  };
};

const toCustomerDisplayItems = (items = []) => {
  const displayItems = [];
  const comboBundleRows = new Map();

  parseOrderItems(items).forEach((item) => {
    if (!item.comboBundleId) {
      displayItems.push(item);
      return;
    }

    let bundle = comboBundleRows.get(item.comboBundleId);
    if (!bundle) {
      bundle = {
        ...item,
        isComboBundle: true,
        name: item.comboBundleName || "Combo Bundle",
        category: item.comboBundleCategory || item.category || "",
        description: item.comboBundleDescription || "",
        image: item.comboBundleImage || item.image,
        quantity: Number(item.comboBundleQuantity || item.quantity || 1),
        purchasedUnitPrice: Number(item.comboBundleUnitPrice || 0),
        price: Number(item.comboBundleUnitPrice || 0),
        lineTotal: 0,
        componentCount: 0,
      };
      comboBundleRows.set(item.comboBundleId, bundle);
      displayItems.push(bundle);
    }
    bundle.lineTotal += Number(item.lineTotal || Number(item.purchasedUnitPrice || item.price || 0) * Number(item.quantity || 1));
    bundle.componentCount += 1;
  });

  return displayItems;
};

const getOrderItemKey = (item) => `${item.productId || item._id || item.id}|${item.size || ""}|${item.color || ""}|${item.sourceExchangeRequestId || ""}`;
const getOrderLineKey = (item, index) => `${getOrderItemKey(item)}|${index}`;
const getCheckoutLineKey = (item, index) => `${item.checkoutOrderId || item.orderId || ""}|${getOrderLineKey(item, index)}`;
const getCheckoutVariantKey = (item) => `${item.checkoutOrderId || item.orderId || ""}|${getOrderItemKey(item)}`;
const getRequestClaimKey = (item) => [
  String(item.productId || item._id || item.id || ""),
  String(item.size || "").trim().toLowerCase(),
  String(item.color || "").trim().toLowerCase(),
  String(item.sourceExchangeRequestId || ""),
].join("|");
const toCurrencyCents = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) : 0;
};
const allocateLineValueInCents = (lineTotalCents, lineQuantity, offsetQuantity, quantity) => {
  if (
    !Number.isInteger(lineQuantity) || lineQuantity <= 0 ||
    !Number.isInteger(offsetQuantity) || offsetQuantity < 0 ||
    !Number.isInteger(quantity) || quantity <= 0 ||
    offsetQuantity + quantity > lineQuantity
  ) return 0;
  const baseCentsPerUnit = Math.trunc(lineTotalCents / lineQuantity);
  const residualCents = lineTotalCents - baseCentsPerUnit * lineQuantity;
  const cumulativeValue = (units) => baseCentsPerUnit * units + Math.min(units, residualCents);
  return cumulativeValue(offsetQuantity + quantity) - cumulativeValue(offsetQuantity);
};
const getAcceptedLineNetCents = (item) => toCurrencyCents(
  item.returnableNetLineTotal ??
  item.lineTotal ??
  (Number(item.purchasedUnitPrice ?? item.price ?? 0) * Number(item.quantity || 0)),
);
const getReturnExchangeDeadline = (order, item) => {
  const deliveredAt = item.returnExchangeDeliveredAt ||
    order.delivery?.deliveredAt ||
    order.distributorDelivery?.deliveredAt ||
    order.deliveryOrder?.deliveredAt ||
    order.dateNum ||
    order.date;
  const deliveredAtTime = new Date(deliveredAt).getTime();
  const configuredWindowDays = item.returnExchangeWindowDays ?? item.product?.returnExchangeWindowDays;
  const windowDays = Number(configuredWindowDays);
  if (
    configuredWindowDays === undefined ||
    configuredWindowDays === null ||
    !Number.isFinite(deliveredAtTime) ||
    !Number.isInteger(windowDays) ||
    windowDays <= 0 ||
    windowDays > 365
  ) {
    return null;
  }
  return deliveredAtTime + windowDays * 24 * 60 * 60 * 1000;
};
const getAvailableOrderItems = (order, returnRequests, exchangeRequests) => {
  const claims = new Map();
  const addClaims = (requests, isReturn) => {
    for (const request of requests) {
      if (request.orderId !== order.id) continue;
      const status = String(isReturn ? request.lifecycleStatus : request.status || "").toUpperCase();
      if (isReturn
        ? ["REJECTED_BY_ADMIN", "INSPECTED_FAILED", "CANCELLED"].includes(status)
        : ["REJECTED", "CANCELLED"].includes(status)) continue;
      for (const item of parseArray(request.items)) {
        const key = getRequestClaimKey(item);
        claims.set(key, (claims.get(key) || 0) + Number(item.quantity || 0));
      }
    }
  };
  addClaims(returnRequests, true);
  addClaims(exchangeRequests, false);

  const currentItems = (order.items || []).map((item) => ({ ...item }));
  for (const request of exchangeRequests) {
    if (request.orderId !== order.id || !request.replacementDeliveredAt) continue;
    for (const item of parseArray(request.replacementItems)) {
      const quantity = Number(item.quantity || 0);
      if (!Number.isInteger(quantity) || quantity <= 0) continue;
      const unitPrice = Number(item.unitPrice ?? item.purchasedUnitPrice ?? item.price ?? 0);
      currentItems.push({
        ...item,
        quantity,
        price: unitPrice,
        purchasedUnitPrice: unitPrice,
        returnableNetLineTotal: Math.round(unitPrice * 100) * quantity / 100,
        returnExchangeWindowDays: Number(item.returnExchangeWindowDays ?? 7),
        sourceExchangeRequestId: request.id,
        returnExchangeDeliveredAt: request.replacementDeliveredAt,
      });
    }
  }

  const now = Date.now();
  return currentItems.map((item) => {
    const key = getRequestClaimKey(item);
    const claimedQuantity = claims.get(key) || 0;
    const availableQuantity = Math.max(0, Number(item.quantity || 0) - claimedQuantity);
    const returnExchangeExpiresAt = getReturnExchangeDeadline(order, item);
    const configuredWindowDays = item.returnExchangeWindowDays ?? item.product?.returnExchangeWindowDays;
    return {
      ...item,
      availableQuantity,
      claimedQuantity: claims.get(key) || 0,
      returnExchangeExpiresAt,
      ...(configuredWindowDays === undefined || configuredWindowDays === null
        ? {}
        : { returnExchangeWindowDays: Number(configuredWindowDays) }),
    };
  }).filter((item) => (
    item.availableQuantity > 0 &&
    item.returnExchangeExpiresAt !== null &&
    now <= item.returnExchangeExpiresAt
  ));
};
const getInitialItemQuantities = (items = []) => Object.fromEntries(
  items.map((item, index) => [getCheckoutLineKey(item, index), index === 0 ? 1 : 0])
);
const parseArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }
};
const getProductId = (product) => product?._id || product?.id || "";
const getProductVariants = (product) => parseArray(product?.variants);
const getAvailableVariantQuantity = (product, size, color) => {
  const variants = getProductVariants(product);
  if (!variants.length) return Math.max(0, Number(product?.stockQuantity || 0));
  const variant = variants.find((item) =>
    String(item.size || "").toLowerCase() === String(size || "").toLowerCase() &&
    String(item.color || "").toLowerCase() === String(color || "").toLowerCase()
  );
  return Math.max(0, Number(variant?.quantity || 0));
};

const canCancelBeforeNcmHandoff = (order) => {
  const delivery = order.deliveryOrder || order.delivery || {};
  const distributorStatus = String(order.distributorDelivery?.status || "").toLowerCase();
  const assignment = order.distributorAssignment || {};
  const assignmentStatus = String(assignment.status || "").toLowerCase();
  const status = String(order.status || "").toLowerCase();
  const fulfillmentStatus = String(order.fulfillmentStatus || "").toLowerCase();
  const distributorPostPackingStates = new Set([
    "packed", "package_details_complete", "ready_for_pickup", "picked_up",
    "dispatched", "on_the_way", "out_for_delivery", "customer_not_found",
    "undelivered", "delivered", "returned", "return_requested",
  ]);
  const distributorHasPacked = Boolean(assignment.distributorId && assignment.packedAt) ||
    (assignment.distributorId && distributorPostPackingStates.has(assignmentStatus)) ||
    (assignment.distributorId && distributorPostPackingStates.has(fulfillmentStatus));
  const handedOffStates = new Set([
    "ncm_submission_started", "ncm_created", "pickup_confirmed", "picked_up",
    "in_transit", "arrived_at_destination", "out_for_delivery", "delivered", "return_requested",
  ]);
  return !distributorHasPacked &&
    status !== "cancelled" && status !== "delivered" && status !== "returned" &&
    distributorStatus !== "delivered" && distributorStatus !== "returned" &&
    !delivery.ncmOrderId && !handedOffStates.has(String(delivery.state || "").toLowerCase()) &&
    !handedOffStates.has(fulfillmentStatus);
};

const isDeliveredOrder = (order) => String(order.status || "").toLowerCase() === "delivered" ||
  String(order.fulfillmentStatus || "").toLowerCase() === "delivered" ||
  String(order.distributorDelivery?.status || "").toLowerCase() === "delivered" ||
  String((order.deliveryOrder || order.delivery)?.state || "").toUpperCase() === "DELIVERED";

const getExchangeRouteLabel = (order) => order.deliveryOrder?.ncmOrderId
  ? "NCM courier"
  : order.distributorDelivery?.deliveryType === "SELF_DELIVERY"
    ? "Distributor self-delivery"
    : "Route confirmed during review";

const Orders = () => {
  const { backendUrl, token, setToken, currency, navigate, storefrontContent } = useContext(ShopContext);
  const storeName = getStorefrontName(storefrontContent);
  const [orders, setOrders] = useState([]);
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Search & Filter State
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [sortBy, setSortBy] = useState("newest");

  // Modals
  const [trackingOrder, setTrackingOrder] = useState(null);
  const [trackingLoading, setTrackingLoading] = useState(false);
  const [activeDeliveryData, setActiveDeliveryData] = useState(null);

  const [invoiceOrder, setInvoiceOrder] = useState(null);
  const [copiedId, setCopiedId] = useState(null);
  const [exchangeRequests, setExchangeRequests] = useState([]);
  const [exchangeViewRequest, setExchangeViewRequest] = useState(null);
  const [returnRequests, setReturnRequests] = useState([]);
  const [cancelOrderTarget, setCancelOrderTarget] = useState(null);
  const [reviewOrderTarget, setReviewOrderTarget] = useState(null);
  const [reviewRating, setReviewRating] = useState(5);
  const [reviewComment, setReviewComment] = useState("");
  const [cancelReason, setCancelReason] = useState("");
  const [exchangeOrderTarget, setExchangeOrderTarget] = useState(null);
  const [exchangeReasonCode, setExchangeReasonCode] = useState("SIZE_OR_FIT");
  const [exchangeReasonDetails, setExchangeReasonDetails] = useState("");
  const [exchangeQuantities, setExchangeQuantities] = useState({});
  const [replacementVariants, setReplacementVariants] = useState({});
  const [exchangeMode, setExchangeMode] = useState("VARIANT_SWAP");
  const [exchangeProductSearch, setExchangeProductSearch] = useState("");
  const [exchangeProductsByOrderId, setExchangeProductsByOrderId] = useState({});
  const [exchangeVariantsByOrderId, setExchangeVariantsByOrderId] = useState({});
  const [exchangeDistributorsByOrderId, setExchangeDistributorsByOrderId] = useState({});
  const [exchangeProductsLoading, setExchangeProductsLoading] = useState(false);
  const [replacementProducts, setReplacementProducts] = useState({});
  const [exchangeRequestKey, setExchangeRequestKey] = useState("");
  const [exchangeEvidenceFiles, setExchangeEvidenceFiles] = useState([]);
  const [returnOrderTarget, setReturnOrderTarget] = useState(null);
  const [returnReason, setReturnReason] = useState("");
  const [returnQuantities, setReturnQuantities] = useState({});
  const [returnRequestKey, setReturnRequestKey] = useState("");
  const [returnEvidenceFiles, setReturnEvidenceFiles] = useState([]);
  const [followupEvidenceFiles, setFollowupEvidenceFiles] = useState({});
  const [followupEvidenceKeys, setFollowupEvidenceKeys] = useState({});
  const exchangeViewSettlementAmount = exchangeViewRequest
    ? getExchangeCustomerSettlementCents(exchangeViewRequest) / 100
    : 0;
  const exchangeViewSettlementIsSettled = Boolean(exchangeViewRequest?.replacementDeliveredAt) ||
    String(exchangeViewRequest?.status || "").toUpperCase() === "COMPLETED";
  const [actionLoading, setActionLoading] = useState(false);
  const invoiceFinancialSummary = invoiceOrder
    ? getOrderFinancialSummary(invoiceOrder)
    : null;

  const loadOrderData = useCallback(async (isManualRefresh = false) => {
    if (!token) {
      setLoading(false);
      navigate("/login", { replace: true });
      return;
    }

    if (isManualRefresh) setRefreshing(true);

    try {
      const response = await runLoggedApiRequest({
        operation: "orders.list",
        method: "POST",
        request: () => axios.post(
          `${backendUrl}/api/order/userorders`,
          {},
          { headers: { token }, params: { page, limit: 10 } }
        ),
      });

      if (response.data.success) {
        if (!Array.isArray(response.data.orders)) {
          logFrontendWarning("orders.list.invalid-response");
          throw new Error("The orders response did not contain a valid order list.");
        }
        // Keep orders intact as individual order records (do NOT flatten items)
        const formattedOrders = response.data.orders
          .filter((order) => order && typeof order === "object" && !Array.isArray(order))
          .map((order) => {
            let parsedReward = null;
            if (order.rewardApplied) {
              try {
                parsedReward =
                  typeof order.rewardApplied === "string"
                    ? JSON.parse(order.rewardApplied)
                    : order.rewardApplied;
              } catch {
                parsedReward = null;
              }
            }

            const items = parseOrderItems(order.items);

            return {
              ...order,
              id: order._id || order.id,
              items,
              displayItems: toCustomerDisplayItems(items),
              parsedReward,
              dateNum: Number(order.date || 0),
            };
          });

        setOrders(formattedOrders);
        setPagination(response.data.pagination || null);
        try {
          const exchangeResponse = await runLoggedApiRequest({
            operation: "exchange-requests.list",
            method: "GET",
            request: () => axios.get(`${backendUrl}/api/returns/exchange/customer`, { headers: { token } }),
          });
          if (exchangeResponse.data.success) setExchangeRequests(exchangeResponse.data.requests || []);
          const returnResponse = await runLoggedApiRequest({
            operation: "return-requests.list",
            method: "GET",
            request: () => axios.get(`${backendUrl}/api/returns/customer/requests`, { headers: { token } }),
          });
          if (returnResponse.data.success) setReturnRequests(returnResponse.data.returns || []);
        } catch {
          logFrontendWarning("orders.supporting-requests.unavailable");
        }
      } else {
        const msg = (response.data.message || "").toLowerCase();
        if (
          msg.includes("not authorized") ||
          msg.includes("jwt") ||
          msg.includes("user not found") ||
          msg.includes("invalid token")
        ) {
          clearAuthTokens();
          setToken("");
          navigate("/login", { replace: true });
          return;
        }
        toast.error(response.data.message || "Failed to load orders");
      }
    } catch (error) {
      if (error.response?.status !== 401) {
        toast.error(error.response?.data?.message || "Failed to load orders");
      }
    } finally {
      setLoading(false);
      if (isManualRefresh) setRefreshing(false);
    }
  }, [backendUrl, navigate, page, setToken, token]);

  useEffect(() => {
    if (!token) {
      navigate("/login", { replace: true });
      return;
    }
    loadOrderData();
    const interval = setInterval(() => loadOrderData(), 20000);
    return () => clearInterval(interval);
  }, [loadOrderData, navigate, token]);

  useEffect(() => {
    if (!exchangeOrderTarget) {
      setExchangeProductsByOrderId({});
      setExchangeVariantsByOrderId({});
      setExchangeDistributorsByOrderId({});
      setExchangeProductsLoading(false);
      return undefined;
    }
    const search = exchangeMode === "DIFFERENT_PRODUCT" && exchangeProductSearch.trim().length >= 2
      ? exchangeProductSearch.trim()
      : "";
    const exchangeOrders = exchangeOrderTarget.orders || [];
    let active = true;
    const timeout = setTimeout(async () => {
      setExchangeProductsLoading(true);
      try {
        const responses = await Promise.all(exchangeOrders.map(async (order) => {
          const response = await runLoggedApiRequest({
            operation: "exchange-replacement-options.list",
            method: "GET",
            request: () => axios.get(`${backendUrl}/api/returns/exchange/customer/replacement-options`, {
              headers: { token },
              params: { orderId: order.id, search },
            }),
          });
          if (!response.data.success) throw new Error(response.data.message || "Unable to load replacement stock.");
          const products = response.data.products || [];
          return {
            orderId: order.id,
            products,
            variants: Object.fromEntries(products.map((product) => [
              getProductId(product),
              getProductVariants(product),
            ])),
            distributor: response.data.distributor || null,
          };
        }));
        if (active) {
          setExchangeProductsByOrderId(Object.fromEntries(responses.map((result) => [result.orderId, result.products])));
          setExchangeVariantsByOrderId(Object.fromEntries(responses.map((result) => [result.orderId, result.variants])));
          setExchangeDistributorsByOrderId(Object.fromEntries(responses.map((result) => [result.orderId, result.distributor])));
        }
      } catch (error) {
        if (active) {
          setExchangeProductsByOrderId({});
          setExchangeVariantsByOrderId({});
          setExchangeDistributorsByOrderId({});
          toast.error(error.response?.data?.message || "Unable to load available replacement stock");
        }
      } finally {
        if (active) setExchangeProductsLoading(false);
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [backendUrl, exchangeMode, exchangeOrderTarget, exchangeProductSearch, token]);

  const handlePageChange = (nextPage) => setPage(nextPage);

  const submitOrderCancellation = async (event) => {
    event.preventDefault();
    if (!cancelOrderTarget || actionLoading) return;
    setActionLoading(true);
    try {
      const response = await runLoggedApiRequest({
        operation: "order.cancel",
        method: "POST",
        request: () => axios.post(
          `${backendUrl}/api/order/${cancelOrderTarget.id}/cancel`,
          { reason: cancelReason },
          { headers: { token } }
        ),
      });
      if (!response.data.success) throw new Error(response.data.message || "Cancellation failed");
      trackFrontendEvent("order.cancel.succeeded");
      toast.success(response.data.message || "Order cancelled");
      setCancelOrderTarget(null);
      setCancelReason("");
      await loadOrderData(true);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to cancel this order");
    } finally {
      setActionLoading(false);
    }
  };

  const submitDistributorReview = async (event) => {
    event.preventDefault();
    if (!reviewOrderTarget || actionLoading) return;
    setActionLoading(true);
    try {
      const response = await runLoggedApiRequest({
        operation: "distributor-review.submit",
        method: "POST",
        request: () => axios.post(
          `${backendUrl}/api/review/distributor/${reviewOrderTarget.id}`,
          { rating: reviewRating, comment: reviewComment },
          { headers: { token } }
        ),
      });
      if (!response.data.success) throw new Error(response.data.message || "Review submission failed");
      trackFrontendEvent("distributor-review.succeeded");
      toast.success(response.data.message || "Hub review saved");
      setReviewOrderTarget(null);
      setReviewComment("");
      await loadOrderData(true);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to save your review");
    } finally {
      setActionLoading(false);
    }
  };

  const submitExchangeRequest = async (event) => {
    event.preventDefault();
    if (!exchangeOrderTarget || actionLoading) return;
    const items = (exchangeOrderTarget.items || [])
      .map((item, index) => ({
        lineKey: getCheckoutLineKey(item, index),
        orderId: item.checkoutOrderId,
        productId: item.productId || item._id || item.id,
        size: item.size || "",
        color: item.color || "",
        quantity: Number(exchangeQuantities[getCheckoutLineKey(item, index)] || 0),
        ...(item.sourceExchangeRequestId ? { sourceExchangeRequestId: item.sourceExchangeRequestId } : {}),
        sourceItem: item,
      }))
      .filter((item) => item.quantity > 0);
    const replacementItems = items.map((item) => {
      if (exchangeMode === "DIFFERENT_PRODUCT") {
        const selection = replacementProducts[item.lineKey];
        return {
          productId: selection?.id || "",
          size: selection?.size || "",
          color: selection?.color || "",
          quantity: item.quantity,
        };
      }
      const key = getCheckoutVariantKey(item.sourceItem);
      const replacement = replacementVariants[key];
      const availableVariants = exchangeVariantsByOrderId[item.orderId]?.[item.productId] || [];
      const selectedVariant = (replacement
        ? availableVariants.find((variant) => variant.size === replacement.size && variant.color === replacement.color)
        : null) ||
        availableVariants.find((variant) => variant.size === item.size && variant.color === item.color) ||
        availableVariants[0];
      return {
        productId: item.productId,
        size: selectedVariant?.size || "",
        color: selectedVariant?.color || "",
        quantity: item.quantity,
      };
    });
    if (!items.length) return toast.warn("Select at least one product quantity to exchange.");
    if (!exchangeEvidenceFiles.length) return toast.warn("Add at least one clear product image for Admin review.");
    if (replacementItems.some((item) => !item.productId)) return toast.warn("Choose an active replacement product for every selected item.");
    if (exchangeMode === "VARIANT_SWAP" && items.some((item) => {
      const key = getCheckoutVariantKey(item.sourceItem);
      const replacement = replacementVariants[key];
      const availableVariants = exchangeVariantsByOrderId[item.orderId]?.[item.productId] || [];
      const selectedVariant = (replacement
        ? availableVariants.find((variant) => variant.size === replacement.size && variant.color === replacement.color)
        : null) ||
        availableVariants.find((variant) => variant.size === item.size && variant.color === item.color) ||
        availableVariants[0];
      return !selectedVariant || Number(selectedVariant.quantity || 0) < item.quantity;
    })) {
      return toast.warn("Choose a replacement SKU with enough available stock from the distributor who delivered your order.");
    }
    if (exchangeMode === "DIFFERENT_PRODUCT" && items.some((item) => {
      const product = replacementProducts[item.lineKey];
      return !product || getAvailableVariantQuantity(product, product.size, product.color) < item.quantity;
    })) {
      return toast.warn("Choose a replacement SKU with enough available stock from the distributor who delivered your order.");
    }
    if (exchangeReasonCode === "OTHER" && exchangeReasonDetails.trim().length < 5) return toast.warn("Please explain the reason for your exchange request.");

    setActionLoading(true);
    try {
      const shipments = exchangeOrderTarget.orders
        .map((order) => {
          const orderItems = items.filter((item) => item.orderId === order.id);
          if (!orderItems.length) return null;
          return {
            orderId: order.id,
            items: orderItems.map(({ lineKey, orderId, sourceItem, ...item }) => item),
            replacementItems: replacementItems
              .filter((_, index) => items[index].orderId === order.id)
              .map(({ productId, size, color, quantity }) => ({ productId, size, color, quantity })),
          };
        })
        .filter(Boolean);
      const isMultiHub = shipments.length > 1;
      const formData = new FormData();
      formData.append("orderId", isMultiHub ? exchangeOrderTarget.anchorOrderId : shipments[0].orderId);
      formData.append("requestKey", exchangeRequestKey);
      formData.append("reasonCode", exchangeReasonCode);
      formData.append("reasonDetails", exchangeReasonDetails);
      if (isMultiHub) {
        formData.append("shipments", JSON.stringify(shipments));
      } else {
        formData.append("items", JSON.stringify(shipments[0].items));
        formData.append("replacementItems", JSON.stringify(shipments[0].replacementItems));
      }
      exchangeEvidenceFiles.forEach((file) => formData.append("images", file));
      const response = await runLoggedApiRequest({
        operation: isMultiHub ? "exchange-request.submit-multi-hub" : "exchange-request.submit",
        method: "POST",
        request: () => isMultiHub
          ? axios.post(`${backendUrl}/api/returns/exchange/customer/multi-hub`, formData, { headers: { token } })
          : axios.post(`${backendUrl}/api/returns/exchange/customer`, formData, { headers: { token } }),
      });
      if (!response.data.success) throw new Error(response.data.message || "Exchange request failed");
      trackFrontendEvent("exchange-request.succeeded");
      toast.success(isMultiHub
        ? `Exchange submitted across ${shipments.length} hub orders. Each hub will process its own parcel.`
        : "Exchange request submitted for admin review.");
      setExchangeOrderTarget(null);
      setExchangeReasonDetails("");
      setExchangeEvidenceFiles([]);
      setExchangeQuantities({});
      setReplacementProducts({});
      setExchangeProductSearch("");
      setExchangeMode("VARIANT_SWAP");
      setExchangeEvidenceFiles([]);
      setExchangeRequestKey("");
      setExchangeProductsByOrderId({});
      setExchangeVariantsByOrderId({});
      setExchangeDistributorsByOrderId({});
      await loadOrderData(true);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to submit exchange request");
    } finally {
      setActionLoading(false);
    }
  };

  const getEligibleCheckoutOrders = async (order) => {
    let checkoutOrders = [order];
    let checkoutGroupId = order.checkoutGroupId || null;
    if (checkoutGroupId) {
      const response = await runLoggedApiRequest({
        operation: "checkout-group.orders.list",
        method: "GET",
        request: () => axios.get(
          `${backendUrl}/api/returns/customer/checkout-group/${encodeURIComponent(order.id)}`,
          { headers: { token } },
        ),
      });
      if (!response.data.success || !Array.isArray(response.data.orders)) {
        throw new Error(response.data.message || "Unable to load this checkout's hub shipments.");
      }
      checkoutOrders = response.data.orders;
      checkoutGroupId = response.data.checkoutGroupId;
    }
    const eligibleOrders = checkoutOrders
      .filter(isDeliveredOrder)
      .map((childOrder) => ({
        ...childOrder,
        items: getAvailableOrderItems(childOrder, returnRequests, exchangeRequests),
      }))
      .filter((childOrder) => childOrder.items.length > 0);
    return { checkoutGroupId, eligibleOrders };
  };

  const openExchangeRequest = async (order) => {
    setActionLoading(true);
    try {
      const { checkoutGroupId, eligibleOrders } = await getEligibleCheckoutOrders(order);
      const items = eligibleOrders.flatMap((childOrder) => childOrder.items.map((item) => ({
        ...item,
        checkoutOrderId: childOrder.id,
        checkoutOrderReference: childOrder.orderReference,
        checkoutDistributorName: childOrder.distributorDelivery?.distributor?.name ||
          childOrder.distributorAssignment?.distributor?.name ||
          childOrder.assignedDistributor?.name ||
          "Assigned hub",
      })));
      if (!items.length) {
        toast.info("No unclaimed items remain within the delivered hub orders' return and exchange periods.");
        return;
      }
      setExchangeOrderTarget({
        ...order,
        id: order.id,
        anchorOrderId: order.id,
        checkoutGroupId,
        orders: eligibleOrders,
        items,
      });
      setExchangeMode("VARIANT_SWAP");
      setExchangeProductSearch("");
      setExchangeProductsByOrderId({});
      setExchangeVariantsByOrderId({});
      setExchangeDistributorsByOrderId({});
      setReplacementProducts({});
      setExchangeReasonCode("SIZE_OR_FIT");
      setExchangeReasonDetails("");
      setExchangeQuantities(getInitialItemQuantities(items));
      setReplacementVariants(Object.fromEntries(items.map((item) => {
        const key = getCheckoutVariantKey(item);
        return [key, { size: item.size || "", color: item.color || "" }];
      })));
      setExchangeRequestKey(crypto.randomUUID());
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to load this checkout's hub shipments.");
    } finally {
      setActionLoading(false);
    }
  };

  const submitReturnRequest = async (event) => {
    event.preventDefault();
    if (!returnOrderTarget || actionLoading) return;
    const items = (returnOrderTarget.items || [])
      .map((item, index) => ({
        orderId: item.checkoutOrderId,
        productId: item.productId || item._id || item.id,
        size: item.size || "",
        color: item.color || "",
        quantity: Number(returnQuantities[getCheckoutLineKey(item, index)] || 0),
        ...(item.sourceExchangeRequestId ? { sourceExchangeRequestId: item.sourceExchangeRequestId } : {}),
      }))
      .filter((item) => item.quantity > 0);
    if (!items.length) return toast.warn("Select at least one product quantity to return.");
    if (returnReason.trim().length < 5) return toast.warn("Please provide a return reason of at least five characters.");
    if (!returnEvidenceFiles.length) return toast.warn("Add at least one clear product image for Admin review.");

    setActionLoading(true);
    try {
      const shipments = returnOrderTarget.orders
        .map((order) => ({
          orderId: order.id,
          items: items.filter((item) => item.orderId === order.id)
            .map(({ orderId, ...item }) => item),
        }))
        .filter((shipment) => shipment.items.length > 0);
      const isMultiHub = shipments.length > 1;
      const formData = new FormData();
      formData.append("orderId", isMultiHub ? returnOrderTarget.anchorOrderId : shipments[0].orderId);
      formData.append("requestKey", returnRequestKey);
      formData.append("reason", returnReason.trim());
      if (isMultiHub) formData.append("shipments", JSON.stringify(shipments));
      else formData.append("items", JSON.stringify(shipments[0].items));
      returnEvidenceFiles.forEach((file) => formData.append("images", file));
      const response = await runLoggedApiRequest({
        operation: isMultiHub ? "return-request.submit-multi-hub" : "return-request.submit",
        method: "POST",
        request: () => isMultiHub
          ? axios.post(`${backendUrl}/api/returns/customer/multi-hub`, formData, { headers: { token } })
          : axios.post(`${backendUrl}/api/returns/customer/request`, formData, { headers: { token } }),
      });
      if (!response.data.success) throw new Error(response.data.message || "Return request failed");
      trackFrontendEvent("return-request.succeeded");
      toast.success(isMultiHub
        ? `Return submitted across ${shipments.length} hub orders. Each hub will process its own parcel.`
        : "Return request submitted for admin review.");
      setReturnOrderTarget(null);
      setReturnReason("");
      setReturnEvidenceFiles([]);
      setReturnQuantities({});
      setReturnRequestKey("");
      setReturnEvidenceFiles([]);
      await loadOrderData(true);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to submit return request");
    } finally {
      setActionLoading(false);
    }
  };

  const submitAdditionalEvidence = async (type, request) => {
    const key = `${type}:${request.id}`;
    const files = followupEvidenceFiles[key] || [];
    if (!files.length || actionLoading) return toast.warn("Choose at least one product image.");
    setActionLoading(true);
    try {
      const formData = new FormData();
      formData.append("requestKey", followupEvidenceKeys[key] || crypto.randomUUID());
      files.forEach((file) => formData.append("images", file));
      const endpoint = type === "RETURN"
        ? `/api/returns/customer/requests/${encodeURIComponent(request.id)}/evidence`
        : `/api/returns/exchange/customer/${encodeURIComponent(request.id)}/evidence`;
      const response = await axios.post(`${backendUrl}${endpoint}`, formData, { headers: { token } });
      if (!response.data.success) throw new Error(response.data.message || "Additional images could not be submitted.");
      toast.success("Additional product images sent to Admin for review.");
      setFollowupEvidenceFiles((current) => ({ ...current, [key]: [] }));
      setFollowupEvidenceKeys((current) => ({ ...current, [key]: "" }));
      if (type === "EXCHANGE") setExchangeViewRequest(null);
      await loadOrderData(true);
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Additional images could not be submitted.");
    } finally {
      setActionLoading(false);
    }
  };

  const handleEvidenceFileSelection = (event, updateFiles, updateRequestKey) => {
    const files = Array.from(event.target.files || []);
    const validExtension = (file) => /\.(jpe?g|png)$/i.test(file.name);
    if (files.length > 5 || files.some((file) => file.size > 8 * 1024 * 1024 || !validExtension(file))) {
      toast.warn("Choose up to 5 JPG, JPEG, or PNG images, each no larger than 8 MB.");
      event.target.value = "";
      return;
    }
    updateFiles(files);
    if (updateRequestKey) updateRequestKey(crypto.randomUUID());
  };

  const openReturnRequest = async (order) => {
    setActionLoading(true);
    try {
      const { checkoutGroupId, eligibleOrders } = await getEligibleCheckoutOrders(order);
      const items = eligibleOrders.flatMap((childOrder) => childOrder.items.map((item) => ({
        ...item,
        checkoutOrderId: childOrder.id,
        checkoutOrderReference: childOrder.orderReference,
        checkoutDistributorName: childOrder.distributorDelivery?.distributor?.name ||
          childOrder.distributorAssignment?.distributor?.name ||
          childOrder.assignedDistributor?.name ||
          "Assigned hub",
      })));
      if (!items.length) {
        toast.info("No unclaimed items remain within the delivered hub orders' return and exchange periods.");
        return;
      }
      setReturnOrderTarget({
        ...order,
        id: order.id,
        anchorOrderId: order.id,
        checkoutGroupId,
        orders: eligibleOrders,
        items,
      });
      setReturnReason("");
      setReturnQuantities(getInitialItemQuantities(items));
      setReturnRequestKey(crypto.randomUUID());
    } catch (error) {
      toast.error(error.response?.data?.message || error.message || "Unable to load this checkout's hub shipments.");
    } finally {
      setActionLoading(false);
    }
  };


  // Order Metrics Summary Report
  const metrics = useMemo(() => {
    const totalOrders = orders.length;
    const totalItems = orders.reduce((sum, o) => {
      const items = o.items || [];
      return sum + items.reduce((iSum, it) => iSum + Number(it.quantity || 1), 0);
    }, 0);
    const activeOrders = orders.filter((o) => {
      const s = String(o.status || "").toLowerCase();
      const f = String(o.fulfillmentStatus || "").toLowerCase();
      return (
        !s.includes("delivered") &&
        !s.includes("cancelled") &&
        !f.includes("delivered") &&
        !f.includes("failed")
      );
    }).length;
    const deliveredOrders = orders.filter((o) => {
      const s = String(o.status || "").toLowerCase();
      const f = String(o.fulfillmentStatus || "").toLowerCase();
      return s.includes("delivered") || f.includes("delivered");
    }).length;

    return { totalOrders, totalItems, activeOrders, deliveredOrders };
  }, [orders]);

  // Filter & Sort Orders
  const filteredOrders = useMemo(() => {
    return orders
      .filter((order) => {
        // Status filter
        const s = String(order.status || "").toLowerCase();
        const f = String(order.fulfillmentStatus || "").toLowerCase();
        const isDelivered = s.includes("delivered") || f.includes("delivered");
        const isCancelled = s.includes("cancelled") || f.includes("failed");
        const isActive = !isDelivered && !isCancelled;

        if (statusFilter === "active" && !isActive) return false;
        if (statusFilter === "delivered" && !isDelivered) return false;
        if (statusFilter === "cancelled" && !isCancelled) return false;

        // Search term filter
        if (searchTerm.trim()) {
          const query = searchTerm.toLowerCase().trim();
          const matchId = String(order.id || "").toLowerCase().includes(query) ||
            String(order.orderReference || "").toLowerCase().includes(query);
          const matchCity = String(order.address?.city || "").toLowerCase().includes(query);
          const matchItems = (order.items || []).some(
            (item) =>
              String(item.name || "").toLowerCase().includes(query) ||
              String(item.category || "").toLowerCase().includes(query) ||
              String(item.subCategory || "").toLowerCase().includes(query)
          );
          if (!matchId && !matchCity && !matchItems) return false;
        }

        return true;
      })
      .sort((a, b) => {
        if (sortBy === "newest") return b.dateNum - a.dateNum;
        if (sortBy === "oldest") return a.dateNum - b.dateNum;
        if (sortBy === "highest") return (b.amount || 0) - (a.amount || 0);
        if (sortBy === "lowest") return (a.amount || 0) - (b.amount || 0);
        return 0;
      });
  }, [orders, statusFilter, searchTerm, sortBy]);

  // Open Tracking Modal
  const handleOpenTracking = async (order) => {
    trackFrontendEvent("order.tracking.opened");
    setTrackingOrder(order);
    const isSelfDelivery = order.distributorDelivery?.deliveryType === "SELF_DELIVERY";
    setActiveDeliveryData(isSelfDelivery ? order.distributorDelivery : order.delivery || null);

    if (isSelfDelivery) {
      setTrackingLoading(false);
      return;
    }

    const lookupId = order.deliveryOrder?.id || order.deliveryJobId || order.delivery?.id || order.id;
    if (lookupId) {
      setTrackingLoading(true);
      try {
        const response = await runLoggedApiRequest({
          operation: "customer-delivery.track",
          method: "GET",
          request: () => axios.get(`${backendUrl}/api/delivery/customer/${lookupId}`, {
            headers: { token },
          }),
        });
        if (response.data.success && response.data.delivery) {
          setActiveDeliveryData(response.data.delivery);
        } else {
          logFrontendWarning("customer-delivery.tracking.no-delivery-data");
        }
      } catch {
        logFrontendWarning("customer-delivery.tracking.using-order-snapshot");
      } finally {
        setTrackingLoading(false);
      }
    }
  };

  const copyOrderId = (id) => {
    navigator.clipboard.writeText(id);
    setCopiedId(id);
    toast.success("Order ID copied to clipboard!");
    setTimeout(() => setCopiedId(null), 2500);
  };

  // Helper for Status Badges
  const getStatusBadge = (status = "", fulfillmentStatus = "", order = {}) => {
    const s = String(status || "").toLowerCase();
    const f = String(fulfillmentStatus || "").toLowerCase();
    const distributorStatus = String(order.distributorDelivery?.status || "").toLowerCase().replaceAll(" ", "_");

    if (order.distributorDelivery?.deliveryType === "SELF_DELIVERY") {
      if (distributorStatus === "delivered") {
        return { label: "Delivered by Distributor", bg: "bg-emerald-50 text-emerald-700 border-emerald-200", dot: "bg-emerald-500", icon: CheckCircle2 };
      }
      if (distributorStatus === "customer_not_found" || distributorStatus === "undelivered") {
        return { label: "Customer Not Found / Delivery Attempt Failed", bg: "bg-amber-50 text-amber-800 border-amber-300", dot: "bg-amber-500 animate-ping", icon: AlertCircle };
      }
      if (distributorStatus === "on_the_way") {
        return { label: "Out for Delivery", bg: "bg-blue-50 text-blue-700 border-blue-200", dot: "bg-blue-500", icon: Truck };
      }
      if (distributorStatus === "dispatched") {
        return { label: "Dispatched by Distributor", bg: "bg-indigo-50 text-indigo-700 border-indigo-200", dot: "bg-indigo-500", icon: Box };
      }
      if (["accepted", "packed", "ready_for_pickup"].includes(distributorStatus)) {
        return { label: "Preparing at Distributor Hub", bg: "bg-amber-50 text-amber-700 border-amber-200", dot: "bg-amber-500 animate-pulse", icon: Clock };
      }
    }

    if (s.includes("returned") || f.includes("returned")) {
      return {
        label: "Returned & Refunded",
        bg: "bg-purple-50 text-purple-700 border-purple-200",
        dot: "bg-purple-500",
        icon: RotateCcw,
      };
    }
    if (s.includes("return_requested") || f.includes("return_requested") || s.includes("return requested")) {
      return {
        label: "Return Under Review",
        bg: "bg-orange-50 text-orange-700 border-orange-200",
        dot: "bg-orange-500",
        icon: RotateCcw,
      };
    }
    if (s.includes("exchange_requested") || f.includes("exchange_requested") || s.includes("exchange requested")) {
      return {
        label: "Exchange Under Review",
        bg: "bg-teal-50 text-teal-700 border-teal-200",
        dot: "bg-teal-500",
        icon: RotateCcw,
      };
    }
    if (s.includes("not found") || s.includes("undelivered") || f.includes("customer_not_found") || f.includes("undelivered")) {
      return {
        label: "Customer Not Found / Delivery Attempt Failed",
        bg: "bg-amber-50 text-amber-800 border-amber-300",
        dot: "bg-amber-500 animate-ping",
        icon: AlertCircle,
      };
    }
    if (s.includes("delivered") || f.includes("delivered")) {
      return {
        label: "Delivered",
        bg: "bg-emerald-50 text-emerald-700 border-emerald-200",
        dot: "bg-emerald-500",
        icon: CheckCircle2,
      };
    }
    if (s.includes("cancelled") || f.includes("failed")) {
      return {
        label: "Cancelled",
        bg: "bg-rose-50 text-rose-700 border-rose-200",
        dot: "bg-rose-500",
        icon: AlertCircle,
      };
    }
    if (s.includes("shipped") || s.includes("out for delivery") || f.includes("in_transit")) {
      return {
        label: s.includes("out for delivery") ? "Out for Delivery" : "In Transit",
        bg: "bg-blue-50 text-blue-700 border-blue-200",
        dot: "bg-blue-500",
        icon: Truck,
      };
    }
    if (f.includes("ready_for_pickup") || f.includes("picked_up")) {
      return {
        label: "Handed to Courier",
        bg: "bg-indigo-50 text-indigo-700 border-indigo-200",
        dot: "bg-indigo-500",
        icon: Box,
      };
    }
    if (f.includes("manufacturing") || f.includes("quality_check") || f.includes("packed")) {
      return {
        label: "Processing in Factory",
        bg: "bg-amber-50 text-amber-700 border-amber-200",
        dot: "bg-amber-500 animate-pulse",
        icon: Clock,
      };
    }
    return {
      label: status || "Order Placed",
      bg: "bg-slate-100 text-slate-800 border-slate-200",
      dot: "bg-slate-500",
      icon: Package,
    };
  };

  // Calculate Tracking Progress Stage (1 to 5)
  const calculateTrackingStage = (order, deliveryData) => {
    if (order.distributorDelivery?.deliveryType === "SELF_DELIVERY") {
      const distributorStatus = String(order.distributorDelivery.status || "").toLowerCase().replaceAll(" ", "_");
      if (distributorStatus === "delivered") return 5;
      if (distributorStatus === "on_the_way") return 4;
      if (distributorStatus === "dispatched") return 3;
      if (["accepted", "packed", "ready_for_pickup"].includes(distributorStatus)) return 2;
      return 1;
    }
    const s = (order.status || "").toLowerCase();
    const f = (order.fulfillmentStatus || "").toLowerCase();
    const dState = (deliveryData?.state || deliveryData?.ncmStatus || "").toLowerCase();

    if (s.includes("delivered") || f.includes("delivered") || dState.includes("delivered")) return 5;
    if (s.includes("out for delivery") || dState.includes("out_for_delivery") || dState.includes("reached")) return 4;
    if (s.includes("shipped") || f.includes("in_transit") || dState.includes("in_transit") || dState.includes("dispatched") || dState.includes("picked_up")) return 3;
    if (f.includes("manufacturing") || f.includes("quality_check") || f.includes("packed") || f.includes("assigned") || s.includes("processing")) return 2;
    return 1; // Order Placed
  };

  const invoiceExchanges = invoiceOrder
    ? exchangeRequests.filter((request) => request.orderId === invoiceOrder.id)
    : [];
  const invoiceReturns = invoiceOrder
    ? returnRequests.filter((request) => request.orderId === invoiceOrder.id)
    : [];
  const invoiceRequestableItems = invoiceOrder
    ? getAvailableOrderItems(invoiceOrder, returnRequests, exchangeRequests)
    : [];
  const invoiceCanRequestMore = invoiceRequestableItems.length > 0 || Boolean(invoiceOrder?.checkoutGroupId);
  const invoiceSettlementSummaries = invoiceOrder
    ? getCustomerSettlementSummaries(invoiceOrder.id, invoiceReturns, invoiceExchanges, currency)
    : [];
  const exchangePriceSummary = useMemo(() => {
    if (!exchangeOrderTarget) return { orders: [], complete: false };
    const selectedItems = (exchangeOrderTarget.items || [])
      .map((item, index) => ({
        item,
        lineKey: getCheckoutLineKey(item, index),
        claimKey: `${item.checkoutOrderId}|${getRequestClaimKey(item)}`,
        quantity: Number(exchangeQuantities[getCheckoutLineKey(item, index)] || 0),
      }))
      .filter(({ quantity }) => quantity > 0);
    const selectedByClaimKey = new Map();
    for (const selected of selectedItems) {
      const current = selectedByClaimKey.get(selected.claimKey) || {
        quantity: 0,
        claimedQuantity: Number(selected.item.claimedQuantity || 0),
        orderId: selected.item.checkoutOrderId,
      };
      current.quantity += selected.quantity;
      selectedByClaimKey.set(selected.claimKey, current);
    }
    const originalCentsByOrder = new Map();
    for (const [claimKey, selection] of selectedByClaimKey.entries()) {
      const matchingOrderItems = (exchangeOrderTarget.items || [])
        .filter((item) => `${item.checkoutOrderId}|${getRequestClaimKey(item)}` === claimKey);
      const lineTotalCents = matchingOrderItems.reduce((sum, item) => sum + getAcceptedLineNetCents(item), 0);
      const lineQuantity = matchingOrderItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
      const lineCreditCents = allocateLineValueInCents(
        lineTotalCents,
        lineQuantity,
        selection.claimedQuantity,
        selection.quantity,
      );
      originalCentsByOrder.set(
        selection.orderId,
        (originalCentsByOrder.get(selection.orderId) || 0) + lineCreditCents,
      );
    }
    const complete = selectedItems.length > 0 &&
      (exchangeMode !== "DIFFERENT_PRODUCT" ||
        selectedItems.every(({ lineKey }) => Boolean(replacementProducts[lineKey]?.id)));
    const replacementCentsByOrder = new Map();
    if (exchangeMode === "DIFFERENT_PRODUCT") {
      for (const { item, lineKey, quantity } of selectedItems) {
        replacementCentsByOrder.set(
          item.checkoutOrderId,
          (replacementCentsByOrder.get(item.checkoutOrderId) || 0) +
            Math.round(Number(replacementProducts[lineKey]?.price || 0) * quantity * 100),
        );
      }
    }
    const orders = (exchangeOrderTarget.orders || [])
      .filter((order) => originalCentsByOrder.has(order.id))
      .map((order) => {
        const originalCents = originalCentsByOrder.get(order.id) || 0;
        const replacementCents = exchangeMode === "DIFFERENT_PRODUCT"
          ? replacementCentsByOrder.get(order.id) || 0
          : originalCents;
        return {
          orderId: order.id,
          orderReference: order.orderReference,
          distributorName: order.distributorDelivery?.distributor?.name ||
            order.distributorAssignment?.distributor?.name ||
            "Assigned hub",
          routeLabel: getExchangeRouteLabel(order),
          original: originalCents / 100,
          replacement: replacementCents / 100,
          difference: (replacementCents - originalCents) / 100,
        };
      });
    return { orders, complete };
  }, [exchangeOrderTarget, exchangeMode, exchangeQuantities, replacementProducts]);

  return (
    <div className="min-h-screen bg-slate-50/50 py-10 px-4 sm:px-6 lg:px-8 border-t">
      <div className="max-w-6xl mx-auto space-y-8">
        {/* Page Header */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight flex items-center gap-3">
              <ShoppingBag className="w-7 h-7 text-slate-900" />
              <span>MY ORDER HISTORY & TRACKING</span>
            </div>
          </div>

          <button
            onClick={() => loadOrderData(true)}
            disabled={refreshing}
            className="self-start md:self-auto flex items-center gap-2 px-4 py-2 bg-white border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 hover:bg-slate-50 shadow-xs transition cursor-pointer disabled:opacity-60"
          >
            <RotateCcw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin text-slate-900" : "text-slate-500"}`} />
            <span>{refreshing ? "Refreshing..." : "Refresh Status"}</span>
          </button>
        </div>

        {/* Order History Report Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/80 shadow-xs flex items-center gap-3 sm:gap-4">
            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-slate-100 flex items-center justify-center shrink-0">
              <Package className="w-5 h-5 sm:w-6 sm:h-6 text-slate-800" />
            </div>
            <div>
              <p className="text-[11px] sm:text-xs font-semibold uppercase tracking-wider text-slate-400">Total Orders</p>
              <h3 className="text-lg sm:text-2xl font-black text-slate-900">{metrics.totalOrders}</h3>
            </div>
          </div>

          <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/80 shadow-xs flex items-center gap-3 sm:gap-4">
            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-indigo-50 flex items-center justify-center shrink-0">
              <ShoppingBag className="w-5 h-5 sm:w-6 sm:h-6 text-indigo-600" />
            </div>
            <div>
              <p className="text-[11px] sm:text-xs font-semibold uppercase tracking-wider text-slate-400">Total Items</p>
              <h3 className="text-lg sm:text-2xl font-black text-slate-900">
                {metrics.totalItems}
              </h3>
            </div>
          </div>

          <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/80 shadow-xs flex items-center gap-3 sm:gap-4">
            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-blue-50 flex items-center justify-center shrink-0">
              <Truck className="w-5 h-5 sm:w-6 sm:h-6 text-blue-600" />
            </div>
            <div>
              <p className="text-[11px] sm:text-xs font-semibold uppercase tracking-wider text-slate-400">In-Transit</p>
              <h3 className="text-lg sm:text-2xl font-black text-slate-900">{metrics.activeOrders}</h3>
            </div>
          </div>

          <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/80 shadow-xs flex items-center gap-3 sm:gap-4">
            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-emerald-50 flex items-center justify-center shrink-0">
              <CheckCircle2 className="w-5 h-5 sm:w-6 sm:h-6 text-emerald-600" />
            </div>
            <div>
              <p className="text-[11px] sm:text-xs font-semibold uppercase tracking-wider text-slate-400">Delivered</p>
              <h3 className="text-lg sm:text-2xl font-black text-slate-900">{metrics.deliveredOrders}</h3>
            </div>
          </div>
        </div>

        {/* Filter and Search Controls */}
        <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-xs flex flex-col md:flex-row items-center justify-between gap-4">
          {/* Status Tabs */}
          <div className="flex items-center gap-1.5 p-1 bg-slate-100 rounded-xl w-full md:w-auto overflow-x-auto">
            {[
              { key: "all", label: "All Orders", count: orders.length },
              { key: "active", label: "In-Transit", count: metrics.activeOrders },
              { key: "delivered", label: "Delivered", count: metrics.deliveredOrders },
              { key: "cancelled", label: "Cancelled", count: orders.filter((o) => (o.status || "").toLowerCase().includes("cancel")).length },
            ].map((tab) => (
              <button
                key={tab.key}
                onClick={() => setStatusFilter(tab.key)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                  statusFilter === tab.key
                    ? "bg-white text-slate-900 shadow-xs"
                    : "text-slate-500 hover:text-slate-900 hover:bg-slate-200/60"
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`text-[10px] px-1.5 py-0.2 rounded-full ${
                    statusFilter === tab.key ? "bg-slate-900 text-white" : "bg-slate-200 text-slate-600"
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            ))}
          </div>

          {/* Search & Sort */}
          <div className="flex flex-col sm:flex-row items-center gap-3 w-full md:w-auto">
            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search order reference, item name..."
                className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-3 py-2 text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:border-slate-900 focus:bg-white transition"
              />
              {searchTerm && (
                <button
                  onClick={() => setSearchTerm("")}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              className="w-full sm:w-auto bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-700 focus:outline-none focus:border-slate-900 cursor-pointer"
            >
              <option value="newest">Sort: Newest First</option>
              <option value="oldest">Sort: Oldest First</option>
              <option value="highest">Sort: Highest Amount</option>
              <option value="lowest">Sort: Lowest Amount</option>
            </select>
          </div>
        </div>

        {/* Orders Listing */}
        {loading ? (
          <div className="space-y-4">
            {[1, 2, 3].map((n) => (
              <div key={n} className="bg-white rounded-2xl border border-slate-200 p-6 animate-pulse space-y-4">
                <div className="h-6 bg-slate-200 rounded w-1/3"></div>
                <div className="h-20 bg-slate-100 rounded-xl"></div>
                <div className="h-10 bg-slate-100 rounded-xl"></div>
              </div>
            ))}
          </div>
        ) : filteredOrders.length === 0 ? (
          <div className="bg-white rounded-3xl border border-slate-200/80 p-12 text-center max-w-md mx-auto space-y-4 shadow-sm">
            <div className="w-16 h-16 bg-slate-100 rounded-2xl flex items-center justify-center mx-auto text-slate-400">
              <ShoppingBag className="w-8 h-8" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900">No Orders Found</h3>
              <p className="text-xs text-slate-500 mt-1">
                {searchTerm || statusFilter !== "all"
                  ? "Try adjusting your search terms or status filter."
                  : "You haven't placed any apparel orders yet."}
              </p>
            </div>
            <Link
              to="/shop"
              className="inline-flex items-center gap-2 px-5 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-xl transition shadow-sm"
            >
              <span>Explore Shop</span>
              <ChevronRight className="w-4 h-4" />
            </Link>
          </div>
        ) : (
          <div className="space-y-6">
            <div className="hidden overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-xs md:block">
              <table className="w-full min-w-[1050px] border-collapse text-left">
                <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-500">
                  <tr>
                    <th className="px-4 py-3">Order Reference</th><th className="px-4 py-3">Product</th><th className="px-4 py-3">Order Status</th><th className="px-4 py-3 text-right">Total Amount</th><th className="px-4 py-3">Payment Status</th><th className="px-4 py-3">Return / Exchange Balance</th><th className="px-4 py-3">Delivered Date</th><th className="px-4 py-3">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {filteredOrders.map((order) => {
                    const statusBadge = getStatusBadge(order.status, order.fulfillmentStatus, order);
                    const displayItems = order.displayItems || toCustomerDisplayItems(order.items || []);
                    const productNames = displayItems.map((item) => item.name || "Product");
                    const deliveredAt = order.distributorDelivery?.deliveredAt || order.deliveryOrder?.deliveredAt || order.delivery?.deliveredAt;
                    const hasDeliveryOccurred = Boolean(deliveredAt) ||
                      String(order.status || "").toLowerCase() === "delivered" ||
                      String(order.distributorDelivery?.status || "").toLowerCase() === "delivered";
                    const paymentDisplay = getCustomerPaymentDisplay(order, currency, hasDeliveryOccurred, returnRequests);
                    const settlementSummaries = getCustomerSettlementSummaries(order.id, returnRequests, exchangeRequests, currency);

                    return (
                      <tr key={order.id} className="align-top hover:bg-slate-50/70">
                        <td className="whitespace-nowrap px-4 py-4 font-mono font-bold text-slate-900">#{order.orderReference}</td>
                        <td className="max-w-56 px-4 py-4"><p className="line-clamp-2 font-semibold text-slate-800">{productNames[0] || "Order items"}</p>{productNames.length > 1 && <p className="mt-1 text-[10px] text-slate-500">+{productNames.length - 1} more product{productNames.length === 2 ? "" : "s"}</p>}{order.assignedGift && <p className="mt-1 inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700"><Gift className="h-3 w-3" /> Gift included: {order.assignedGift.name}</p>}</td>
                        <td className="whitespace-nowrap px-4 py-4"><span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-bold ${statusBadge.bg}`}><span className={`h-1.5 w-1.5 rounded-full ${statusBadge.dot}`} />{statusBadge.label}</span></td>
                        <td className="whitespace-nowrap px-4 py-4 text-right font-bold text-slate-900">{currency}{Number(order.amount || 0).toLocaleString()}</td>
                        <td className="whitespace-nowrap px-4 py-4"><span className={`font-semibold ${paymentDisplay.refunded ? "text-purple-700" : paymentDisplay.paid ? "text-emerald-700" : "text-amber-700"}`}>{paymentDisplay.label}</span><span className="mt-0.5 block text-[10px] text-slate-500">{paymentDisplay.detail}</span></td>
                        <td className="min-w-56 px-4 py-4">
                          {settlementSummaries.length ? (
                            <div className="space-y-2">
                              {settlementSummaries.map((summary) => (
                                <div key={summary.id}>
                                  <p className={`font-semibold ${summary.amountLabel.startsWith("You owe") ? "text-rose-700" : summary.settled ? "text-emerald-700" : "text-indigo-700"}`}>
                                    {summary.title}: {summary.amountLabel}
                                  </p>
                                </div>
                              ))}
                            </div>
                          ) : <span className="text-slate-400">—</span>}
                        </td>
                        <td className="whitespace-nowrap px-4 py-4 text-slate-600">{deliveredAt ? new Date(deliveredAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "—"}</td>
                        <td className="px-4 py-4">
                          <button type="button" onClick={() => setInvoiceOrder(order)} className="rounded-lg bg-slate-900 px-3 py-1.5 text-[10px] font-bold text-white hover:bg-slate-700">View</button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="space-y-3 md:hidden">
              {filteredOrders.map((order) => {
                const statusBadge = getStatusBadge(order.status, order.fulfillmentStatus, order);
                const displayItems = order.displayItems || toCustomerDisplayItems(order.items || []);
                const deliveredAt = order.distributorDelivery?.deliveredAt || order.deliveryOrder?.deliveredAt || order.delivery?.deliveredAt;
                const hasDeliveryOccurred = Boolean(deliveredAt) ||
                  String(order.status || "").toLowerCase() === "delivered" ||
                  String(order.distributorDelivery?.status || "").toLowerCase() === "delivered";
                const paymentDisplay = getCustomerPaymentDisplay(order, currency, hasDeliveryOccurred, returnRequests);
                const settlementSummaries = getCustomerSettlementSummaries(order.id, returnRequests, exchangeRequests, currency);

                return (
                  <article key={order.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Order reference</p>
                        <p className="mt-0.5 break-all font-mono text-sm font-bold text-slate-900">#{order.orderReference}</p>
                      </div>
                      <span className={`inline-flex max-w-[45%] shrink-0 items-center gap-1.5 whitespace-normal rounded-full border px-2 py-1 text-right text-[10px] font-bold leading-tight ${statusBadge.bg}`}>
                        <span className={`h-1.5 w-1.5 rounded-full ${statusBadge.dot}`} />
                        {statusBadge.label}
                      </span>
                    </div>

                    <div className="mt-3 border-t border-slate-100 pt-3">
                      <p className="break-words text-xs font-semibold text-slate-800">{displayItems[0]?.name || "Order items"}</p>
                      {displayItems.length > 1 && (
                        <p className="mt-0.5 text-[11px] text-slate-500">
                          +{displayItems.length - 1} more item{displayItems.length === 2 ? "" : "s"}
                        </p>
                      )}
                      {order.assignedGift && (
                        <p className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                          <Gift className="h-3 w-3" /> Gift included
                        </p>
                      )}
                    </div>

                    <div className="mt-3 grid grid-cols-2 gap-3 border-t border-slate-100 pt-3">
                      <div className="min-w-0">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Total</p>
                        <p className="mt-0.5 text-sm font-bold text-slate-900">{currency}{Number(order.amount || 0).toLocaleString()}</p>
                      </div>
                      <div className="min-w-0">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Payment</p>
                        <p className={`mt-0.5 text-xs font-semibold ${paymentDisplay.refunded ? "text-purple-700" : paymentDisplay.paid ? "text-emerald-700" : "text-amber-700"}`}>
                          {paymentDisplay.label}
                        </p>
                        <p className="text-[10px] text-slate-500">{paymentDisplay.detail}</p>
                      </div>
                      {deliveredAt && (
                        <div className="col-span-2 min-w-0">
                          <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Delivered</p>
                          <p className="mt-0.5 text-xs text-slate-700">
                            {new Date(deliveredAt).toLocaleDateString("en-US", { dateStyle: "medium" })}
                          </p>
                        </div>
                      )}
                    </div>

                    {settlementSummaries.length > 0 && (
                      <div className="mt-3 space-y-2 border-t border-slate-100 pt-3">
                        <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">Return / exchange balance</p>
                        {settlementSummaries.map((summary) => (
                          <div key={summary.id} className="rounded-lg bg-slate-50 p-2.5">
                            <p className={`text-xs font-semibold ${summary.amountLabel.startsWith("You owe") ? "text-rose-700" : summary.settled ? "text-emerald-700" : "text-indigo-700"}`}>
                              {summary.title}: {summary.amountLabel}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={() => setInvoiceOrder(order)}
                      className="mt-3 min-h-11 w-full rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white hover:bg-slate-700"
                    >
                      View order details
                    </button>
                  </article>
                );
              })}
            </div>
            <Pagination
              page={pagination?.page || page}
              totalPages={pagination?.totalPages || 0}
              total={pagination?.total || 0}
              onPageChange={handlePageChange}
              loading={loading}
            />
          </div>
        )}
      </div>

      {cancelOrderTarget && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => !actionLoading && setCancelOrderTarget(null)}>
          <form onSubmit={submitOrderCancellation} onClick={(event) => event.stopPropagation()} className="w-full max-w-md bg-white rounded-2xl shadow-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div><h2 className="text-base font-bold text-slate-900">Cancel order</h2><p className="text-xs text-slate-500 mt-1">#{cancelOrderTarget.orderReference}</p></div>
              <button type="button" disabled={actionLoading} onClick={() => setCancelOrderTarget(null)} className="p-1 text-slate-400 hover:text-slate-800" aria-label="Close"> <X className="w-5 h-5" /></button>
            </div>
            <p className="text-xs text-slate-600">You can cancel before the distributor packs the order or it is handed to the delivery partner. Orders with recorded payment activity must go through the approved refund workflow.</p>
            <label className="block text-xs font-semibold text-slate-700">Reason
              <textarea required minLength={3} maxLength={1000} value={cancelReason} onChange={(event) => setCancelReason(event.target.value)} rows={3} className="mt-1 w-full border border-slate-300 rounded-lg p-3 font-normal" placeholder="Why are you cancelling this order?" />
            </label>
            <div className="flex gap-2"><button type="button" disabled={actionLoading} onClick={() => setCancelOrderTarget(null)} className="flex-1 py-2.5 border border-slate-300 rounded-lg text-xs font-bold">Keep order</button><button type="submit" disabled={actionLoading} className="flex-1 py-2.5 bg-rose-700 text-white rounded-lg text-xs font-bold disabled:opacity-50">{actionLoading ? "Cancelling..." : "Confirm cancellation"}</button></div>
          </form>
        </div>
      )}

      {reviewOrderTarget && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => !actionLoading && setReviewOrderTarget(null)}>
          <form onSubmit={submitDistributorReview} onClick={(event) => event.stopPropagation()} className="w-full max-w-md bg-white rounded-2xl shadow-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-slate-900">Rate your delivery hub</h2>
                <p className="text-xs text-slate-500 mt-1">Order #{reviewOrderTarget.orderReference}</p>
              </div>
              <button type="button" disabled={actionLoading} onClick={() => setReviewOrderTarget(null)} className="p-1 text-slate-400 hover:text-slate-800" aria-label="Close review form"><X className="w-5 h-5" /></button>
            </div>
            <p className="text-xs text-slate-600">Your verified order rating helps choose a reliable hub when no stocked hub serves the customer’s province.</p>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-2">Your rating</label>
              <div className="flex gap-2" role="radiogroup" aria-label="Hub rating">
                {[1, 2, 3, 4, 5].map((rating) => (
                  <button
                    key={rating}
                    type="button"
                    role="radio"
                    aria-checked={reviewRating === rating}
                    aria-label={`${rating} star${rating === 1 ? "" : "s"}`}
                    onClick={() => setReviewRating(rating)}
                    className={`p-1 rounded focus:outline-none focus:ring-2 focus:ring-amber-400 ${reviewRating >= rating ? "text-amber-500" : "text-slate-300"}`}
                  >
                    <Star className="w-7 h-7 fill-current" />
                  </button>
                ))}
              </div>
            </div>
            <label className="block text-xs font-semibold text-slate-700">Review (optional)
              <textarea maxLength={2000} value={reviewComment} onChange={(event) => setReviewComment(event.target.value)} rows={4} className="mt-1 w-full border border-slate-300 rounded-lg p-3 font-normal" placeholder="Share how your hub handled the order." />
            </label>
            <div className="flex gap-2">
              <button type="button" disabled={actionLoading} onClick={() => setReviewOrderTarget(null)} className="flex-1 py-2.5 border border-slate-300 rounded-lg text-xs font-bold">Cancel</button>
              <button type="submit" disabled={actionLoading} className="flex-1 py-2.5 bg-slate-900 text-white rounded-lg text-xs font-bold disabled:opacity-50">{actionLoading ? "Saving..." : "Save review"}</button>
            </div>
          </form>
        </div>
      )}

      {exchangeOrderTarget && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => !actionLoading && setExchangeOrderTarget(null)}>
          <form onSubmit={submitExchangeRequest} onClick={(event) => event.stopPropagation()} className="w-full max-w-xl max-h-[90vh] overflow-y-auto bg-white rounded-2xl shadow-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div><h2 className="text-base font-bold text-slate-900">Request an exchange</h2><p className="text-xs text-slate-500 mt-1">Checkout group · {exchangeOrderTarget.orders.length} delivered hub order{exchangeOrderTarget.orders.length === 1 ? "" : "s"}</p></div>
              <button type="button" disabled={actionLoading} onClick={() => setExchangeOrderTarget(null)} className="p-1 text-slate-400 hover:text-slate-800" aria-label="Close"><X className="w-5 h-5" /></button>
            </div>
            <p className="text-xs text-slate-600">Choose items from one or more delivered hub orders. Each hub will process its own return and replacement leg. The first product is selected by default; Admin approval is required.</p>
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-[11px] text-amber-900">Your replacement variant is recorded and stock-checked. NCM&apos;s exchange endpoint accepts only the original order ID, so the admin must verify the generated replacement waybill matches your selected variant.</p>
            {Object.values(exchangeDistributorsByOrderId).some((distributor) => distributor?.name) && (
              <p className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-[11px] font-semibold text-emerald-900">
                Replacement availability is checked separately at each original hub: {[...new Set(Object.values(exchangeDistributorsByOrderId).map((distributor) => distributor?.name).filter(Boolean))].join(", ")}.
              </p>
            )}
            <div className="grid grid-cols-2 gap-2 rounded-lg bg-slate-100 p-1">
              <button type="button" onClick={() => setExchangeMode("VARIANT_SWAP")} className={`rounded-md px-2 py-2 text-xs font-bold ${exchangeMode === "VARIANT_SWAP" ? "bg-white text-slate-900 shadow-sm" : "text-slate-500"}`}>Exchange size/color</button>
              <button type="button" onClick={() => setExchangeMode("DIFFERENT_PRODUCT")} className={`rounded-md px-2 py-2 text-xs font-bold ${exchangeMode === "DIFFERENT_PRODUCT" ? "bg-white text-slate-900 shadow-sm" : "text-slate-500"}`}>Exchange for another product</button>
            </div>
            {exchangeMode === "DIFFERENT_PRODUCT" && (
              <div className="space-y-2 rounded-lg border border-slate-200 p-3">
                <label className="block text-xs font-semibold text-slate-700">Search products available from each selected item&apos;s original hub
                  <input value={exchangeProductSearch} onChange={(event) => setExchangeProductSearch(event.target.value)} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 font-normal" placeholder="Enter at least 2 characters" />
                </label>
                <p className="text-[10px] text-slate-500">{exchangeProductsLoading ? "Searching each hub's available stock..." : exchangeProductSearch.trim().length < 2 ? "Enter at least 2 characters to search." : Object.values(exchangeProductsByOrderId).some((products) => products.length) ? "Replacement products are listed only for hubs that have the selected stock." : "No replacement products with available stock were found at the selected hubs."}</p>
              </div>
            )}
            <div className="space-y-2">
              {(exchangeOrderTarget.items || []).map((item, index) => {
                const lineKey = getCheckoutLineKey(item, index);
                const selected = Number(exchangeQuantities[lineKey] || 0) > 0;
                const requestedQuantity = Number(exchangeQuantities[lineKey] || 0);
                const requiredVariantQuantity = Math.max(1, requestedQuantity);
                const productId = String(item.productId || item._id || item.id || "");
                const orderId = item.checkoutOrderId;
                const orderProducts = exchangeProductsByOrderId[orderId] || [];
                const orderVariants = exchangeVariantsByOrderId[orderId] || {};
                const availableVariants = (orderVariants[productId] || [])
                  .filter((variant) => Number(variant.quantity || 0) >= requiredVariantQuantity);
                const variantKey = getCheckoutVariantKey(item);
                const replacement = replacementVariants[variantKey] ||
                  availableVariants.find((variant) => variant.size === (item.size || "") && variant.color === (item.color || "")) ||
                  availableVariants[0] ||
                  { size: item.size || "", color: item.color || "" };
                const replacementProduct = replacementProducts[lineKey];
                const replacementProductVariants = getProductVariants(replacementProduct)
                  .filter((variant) => Number(variant.quantity || 0) >= requiredVariantQuantity);
                const replacementStock = getAvailableVariantQuantity(replacementProduct, replacementProduct?.size, replacementProduct?.color);
                return (
                  <div key={lineKey} className={`grid gap-3 rounded-lg border p-3 transition-colors sm:grid-cols-[1fr_92px] ${selected ? "border-blue-300 bg-blue-50/40" : "border-slate-200"}`}>
                    <div>
                      <p className="mb-1 text-[10px] font-bold uppercase tracking-wide text-blue-700">Order #{item.checkoutOrderReference} · {item.checkoutDistributorName}</p>
                      <p className="text-xs font-semibold text-slate-800">{item.name || "Product"}</p>
                      <p className="text-[11px] text-slate-500">Purchased {item.size || "One size"}{item.color ? ` · ${item.color}` : ""} · Qty {Number(item.quantity || 1)}</p>
                      <p className="text-[10px] text-slate-500">Eligible through {new Date(item.returnExchangeExpiresAt).toLocaleDateString("en-US", { dateStyle: "medium" })}</p>
                      {exchangeMode === "VARIANT_SWAP" ? (
                        <div className="mt-2">
                          {exchangeProductsLoading ? (
                            <p className="rounded-md bg-slate-50 p-2 text-[10px] text-slate-600">Loading available replacement SKUs…</p>
                          ) : availableVariants.length ? (
                            <label className="block text-[10px] font-semibold text-slate-500">Available replacement SKU / variant
                              <select
                                value={availableVariants.find((variant) => variant.size === replacement.size && variant.color === replacement.color)?.inventorySkuId || ""}
                                onChange={(event) => {
                                  const variant = availableVariants.find((candidate) => candidate.inventorySkuId === event.target.value);
                                  if (variant) setReplacementVariants((current) => ({ ...current, [variantKey]: { size: variant.size, color: variant.color } }));
                                }}
                                className="mt-1 w-full border border-slate-300 rounded-md px-2 py-1.5 text-xs text-slate-900"
                              >
                                {availableVariants.map((variant) => (
                                  <option key={variant.inventorySkuId} value={variant.inventorySkuId}>
                                    {variant.size && variant.size !== "Standard" ? variant.size : "One size"} · {variant.color && variant.color !== "Standard" ? variant.color : "Default color"}{variant.skuCode ? ` · ${variant.skuCode}` : ""} · available {Number(variant.quantity || 0)}
                                  </option>
                                ))}
                              </select>
                            </label>
                          ) : (
                            <p className="rounded-md bg-amber-50 p-2 text-[10px] text-amber-800">
                            No replacement variants have enough available stock at {exchangeDistributorsByOrderId[orderId]?.name || "the original distributor"} for this quantity.
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="mt-2 space-y-2">
                          <label className="block text-[10px] font-semibold text-slate-500">Replacement product
                            <select value={replacementProduct?.id || ""} onChange={(event) => {
                              const product = orderProducts.find((candidate) =>
                                getProductId(candidate) === event.target.value &&
                                getProductVariants(candidate).some((variant) => Number(variant.quantity || 0) >= requiredVariantQuantity)
                              );
                              if (!product) {
                                setReplacementProducts((current) => ({ ...current, [lineKey]: null }));
                                return;
                              }
                              const productVariants = getProductVariants(product)
                                .filter((variant) => Number(variant.quantity || 0) >= requiredVariantQuantity);
                              const defaultVariant = productVariants[0] || {};
                              setReplacementProducts((current) => ({
                                ...current,
                                [lineKey]: {
                                  id: getProductId(product),
                                  name: product.name,
                                  price: Number(product.price || 0),
                                  stockQuantity: Number(product.stockQuantity || 0),
                                  size: defaultVariant.size || parseArray(product.sizes)[0] || "",
                                  color: defaultVariant.color || parseArray(product.colors)[0] || "",
                                  variants: product.variants,
                                  sizes: product.sizes,
                                  colors: product.colors,
                                },
                              }));
                            }} className="mt-1 w-full border border-slate-300 rounded-md px-2 py-1.5 text-xs text-slate-900">
                              <option value="">Choose available product</option>
                              {orderProducts.filter((product) => getProductVariants(product)
                                .some((variant) => Number(variant.quantity || 0) >= requiredVariantQuantity))
                                .map((product) => <option key={getProductId(product)} value={getProductId(product)}>{product.name} · {currency}{Number(product.price || 0).toLocaleString()} · available {Number(product.stockQuantity || 0)}</option>)}
                            </select>
                          </label>
                          {replacementProduct && (
                            <>
                              {replacementProductVariants.length ? (
                                <label className="block text-[10px] font-semibold text-slate-500">Available size/color variants
                                  <select value={replacementProductVariants.findIndex((variant) => variant.size === replacementProduct.size && variant.color === replacementProduct.color)} onChange={(event) => {
                                    const nextVariant = replacementProductVariants[Number(event.target.value)];
                                    if (nextVariant) setReplacementProducts((current) => ({ ...current, [lineKey]: { ...current[lineKey], size: nextVariant.size || "", color: nextVariant.color || "" } }));
                                  }} className="mt-1 w-full border border-slate-300 rounded-md px-2 py-1.5 text-xs text-slate-900">
                                    {replacementProductVariants.map((variant, variantIndex) => <option key={variant.inventorySkuId || `${variant.size}-${variant.color}-${variantIndex}`} value={variantIndex}>{variant.size && variant.size !== "Standard" ? variant.size : "One size"}{variant.color && variant.color !== "Standard" ? ` · ${variant.color}` : " · Default color"}{variant.skuCode ? ` · ${variant.skuCode}` : ""} · available {Number(variant.quantity || 0)}</option>)}
                                  </select>
                                </label>
                              ) : (
                                <p className="rounded-md bg-amber-50 p-2 text-[10px] text-amber-800">No replacement variants have enough available stock for this quantity.</p>
                              )}
                              <p className="text-[10px] text-slate-600">Catalog stock for selected variant: {replacementStock}</p>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                    <label className="text-[10px] font-semibold text-slate-500">Qty<input type="number" min="0" max={Number(item.availableQuantity ?? item.quantity ?? 1)} step="1" value={exchangeQuantities[lineKey] ?? 0} onChange={(event) => setExchangeQuantities((current) => ({ ...current, [lineKey]: event.target.value }))} className="mt-1 w-full border border-slate-300 rounded-md px-2 py-1.5 text-xs text-slate-900" /></label>
                  </div>
                );
              })}
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
              <p className="font-bold text-slate-800">Per-hub exchange value estimate</p>
              <div className="mt-2 space-y-2">
                {exchangePriceSummary.orders.map((order) => {
                  const differenceLabel = order.difference > 0
                    ? order.routeLabel === "NCM courier"
                      ? "Estimated NCM COD due at replacement delivery"
                      : order.routeLabel === "Distributor self-delivery"
                        ? "Estimated amount due for this hub order"
                        : "Estimated amount due after route review"
                    : order.difference < 0
                      ? order.routeLabel === "NCM courier"
                        ? "Estimated refund from this order's assigned distributor"
                        : "Estimated refund/credit for this hub order"
                      : "No price difference for this hub order";
                  return (
                    <div key={order.orderId} className="rounded-md border border-slate-200 bg-white p-2">
                      <p className="font-semibold text-slate-700">Order #{order.orderReference} · {order.distributorName} · {order.routeLabel}</p>
                      <div className="mt-1 grid grid-cols-2 gap-2 text-slate-600">
                        <p>Original item credit<br /><span className="font-semibold text-slate-900">{currency}{order.original.toLocaleString("en-NP")}</span></p>
                        <p>Replacement value<br /><span className="font-semibold text-slate-900">{exchangePriceSummary.complete ? `${currency}${order.replacement.toLocaleString("en-NP")}` : "Select replacement product(s)"}</span></p>
                      </div>
                      {exchangePriceSummary.complete && <p className="mt-1 font-semibold text-slate-900">{differenceLabel}{order.difference ? `: ${currency}${Math.abs(order.difference).toLocaleString("en-NP")}` : ""}</p>}
                    </div>
                  );
                })}
              </div>
              <p className="mt-2 text-[10px] text-slate-500">Each hub order settles independently; a credit from one hub does not offset an amount due to another. These are item-price differences only. Admin sets any separate exchange charge during review, and carrier charges are confirmed separately. Final amounts appear after review.</p>
              {exchangePriceSummary.orders.some((order) => order.routeLabel === "NCM courier" && order.difference > 0) &&
                <p className="mt-1 text-[10px] text-slate-500">For NCM orders, Admin-approved upgrade COD is collected on that child order&apos;s replacement waybill. Each return pickup has no COD.</p>}
              {exchangePriceSummary.orders.some((order) => order.routeLabel === "NCM courier" && order.difference < 0) &&
                <p className="mt-1 text-[10px] text-slate-500">For an NCM-routed price decrease, the assigned distributor refunds the difference and submits proof for Admin verification.</p>}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-xs font-semibold text-slate-700">Cause
                <select value={exchangeReasonCode} onChange={(event) => setExchangeReasonCode(event.target.value)} className="mt-1 w-full border border-slate-300 rounded-lg p-2.5 font-normal">
                  <option value="SIZE_OR_FIT">Size or fit</option><option value="DEFECTIVE">Defective product</option><option value="WRONG_ITEM">Wrong item</option><option value="DAMAGED_IN_TRANSIT">Damaged in transit</option><option value="STITCHING_DEFECT">Stitching defect (warranty)</option><option value="THREADING_ISSUE">Threading issue (warranty)</option><option value="OTHER">Other</option>
                </select>
              </label>
              <label className="text-xs font-semibold text-slate-700">Details{exchangeReasonCode === "OTHER" ? " *" : ""}
                <textarea value={exchangeReasonDetails} onChange={(event) => setExchangeReasonDetails(event.target.value)} required={exchangeReasonCode === "OTHER"} maxLength={1000} rows={2} className="mt-1 w-full border border-slate-300 rounded-lg p-2.5 font-normal" placeholder="Add details for the admin" />
              </label>
            </div>
            <label className="block rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs font-semibold text-blue-950">
              Product photos for Admin review (required)
              <input
                type="file"
                required
                multiple
                accept=".jpg,.jpeg,.png,image/jpeg,image/png"
                onChange={(event) => handleEvidenceFileSelection(event, setExchangeEvidenceFiles, setExchangeRequestKey)}
                className="mt-2 block w-full text-xs file:mr-3 file:rounded-md file:border-0 file:bg-white file:px-3 file:py-2 file:text-xs file:font-semibold"
              />
              <span className="mt-1 block text-[10px] font-normal text-blue-800">
                JPG, JPEG, or PNG only; up to 5 images, 8 MB each. {exchangeEvidenceFiles.length} selected.
              </span>
            </label>
            <div className="flex gap-2"><button type="button" disabled={actionLoading} onClick={() => setExchangeOrderTarget(null)} className="flex-1 py-2.5 border border-slate-300 rounded-lg text-xs font-bold">Back</button><button type="submit" disabled={actionLoading} className="flex-1 py-2.5 bg-slate-900 text-white rounded-lg text-xs font-bold disabled:opacity-50">{actionLoading ? "Submitting..." : "Submit across selected hubs"}</button></div>
          </form>
        </div>
      )}

      {returnOrderTarget && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => !actionLoading && setReturnOrderTarget(null)}>
          <form onSubmit={submitReturnRequest} onClick={(event) => event.stopPropagation()} className="w-full max-w-xl max-h-[90vh] overflow-y-auto bg-white rounded-2xl shadow-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div><h2 className="text-base font-bold text-slate-900">Request a return</h2><p className="text-xs text-slate-500 mt-1">Checkout group · {returnOrderTarget.orders.length} delivered hub order{returnOrderTarget.orders.length === 1 ? "" : "s"}</p></div>
              <button type="button" disabled={actionLoading} onClick={() => setReturnOrderTarget(null)} className="p-1 text-slate-400 hover:text-slate-800" aria-label="Close"><X className="w-5 h-5" /></button>
            </div>
            <p className="text-xs text-slate-600">Select items from one or more delivered hub orders. Admin approval is required; each hub processes its parcel, inspection, refund, and stock adjustment separately.</p>
            <p className="text-[11px] text-slate-500">The first product and its purchased size/color are selected by default. Change quantities to choose another product or include more than one.</p>
            <div className="space-y-2">
              {(returnOrderTarget.items || []).map((item, index) => {
                const key = getOrderItemKey(item);
                const lineKey = getCheckoutLineKey(item, index);
                const selected = Number(returnQuantities[lineKey] || 0) > 0;
                return (
                  <div key={`${item.checkoutOrderId}-${key}-${index}`} className={`grid grid-cols-[1fr_92px] items-center gap-3 rounded-lg border p-3 transition-colors ${selected ? "border-rose-300 bg-rose-50/40" : "border-slate-200"}`}>
                    <div><p className="mb-1 text-[10px] font-bold uppercase tracking-wide text-rose-700">Order #{item.checkoutOrderReference} · {item.checkoutDistributorName}</p><p className="text-xs font-semibold text-slate-800">{item.name || "Product"}</p><p className="text-[11px] text-slate-500">{item.size || "One size"}{item.color ? ` · ${item.color}` : ""} · Purchased {Number(item.quantity || 1)}</p><p className="text-[10px] text-slate-500">Eligible through {new Date(item.returnExchangeExpiresAt).toLocaleDateString("en-US", { dateStyle: "medium" })}</p></div>
                    <label className="text-[10px] font-semibold text-slate-500">Qty<input type="number" min="0" max={Number(item.availableQuantity ?? item.quantity ?? 1)} step="1" value={returnQuantities[lineKey] ?? 0} onChange={(event) => setReturnQuantities((current) => ({ ...current, [lineKey]: event.target.value }))} className="mt-1 w-full border border-slate-300 rounded-md px-2 py-1.5 text-xs text-slate-900" /></label>
                  </div>
                );
              })}
            </div>
            <label className="block text-xs font-semibold text-slate-700">Cause of return
              <textarea required minLength={5} maxLength={2000} value={returnReason} onChange={(event) => setReturnReason(event.target.value)} rows={3} className="mt-1 w-full border border-slate-300 rounded-lg p-3 font-normal" placeholder="Describe why you are returning these items" />
            </label>
            <label className="block rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-950">
              Product photos for Admin review (required)
              <input
                type="file"
                required
                multiple
                accept=".jpg,.jpeg,.png,image/jpeg,image/png"
                onChange={(event) => handleEvidenceFileSelection(event, setReturnEvidenceFiles, setReturnRequestKey)}
                className="mt-2 block w-full text-xs file:mr-3 file:rounded-md file:border-0 file:bg-white file:px-3 file:py-2 file:text-xs file:font-semibold"
              />
              <span className="mt-1 block text-[10px] font-normal text-rose-800">
                JPG, JPEG, or PNG only; up to 5 images, 8 MB each. {returnEvidenceFiles.length} selected.
              </span>
            </label>
            <div className="flex gap-2"><button type="button" disabled={actionLoading} onClick={() => setReturnOrderTarget(null)} className="flex-1 py-2.5 border border-slate-300 rounded-lg text-xs font-bold">Back</button><button type="submit" disabled={actionLoading} className="flex-1 py-2.5 bg-rose-700 text-white rounded-lg text-xs font-bold disabled:opacity-50">{actionLoading ? "Submitting..." : "Submit across selected hubs"}</button></div>
          </form>
        </div>
      )}

      {/* Systematic Live Delivery Tracking Modal */}
      {trackingOrder && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
          onClick={() => setTrackingOrder(null)}
        >
          <div
            className="bg-white w-full max-w-xl rounded-2xl shadow-2xl overflow-hidden my-8"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="p-5 bg-slate-900 text-white flex items-center justify-between">
              <div>
                <p className="text-[10px] uppercase font-bold tracking-wider text-slate-400">
                  Live Delivery Tracking
                </p>
                <h3 className="text-base sm:text-lg font-black text-white flex items-center gap-2 mt-0.5">
                  <Truck className="w-5 h-5 text-emerald-400" />
                  <span>Order #{trackingOrder.orderReference}</span>
                </h3>
              </div>
              <button
                onClick={() => setTrackingOrder(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-6 max-h-[75vh] overflow-y-auto text-xs">
              {/* Active Route Box */}
              {(() => {
                const distributorDelivery = trackingOrder.distributorDelivery;
                const isSelfDelivery = distributorDelivery?.deliveryType === "SELF_DELIVERY";
                const deliveryStatus = String(distributorDelivery?.status || trackingOrder.status || "Processing").replaceAll("_", " ");
                const hasDeliveryOccurred = Boolean(
                  distributorDelivery?.deliveredAt ||
                  trackingOrder.deliveryOrder?.deliveredAt ||
                  String(distributorDelivery?.status || "").toLowerCase() === "delivered" ||
                  String(trackingOrder.deliveryOrder?.state || "").toUpperCase() === "DELIVERED" ||
                  String(trackingOrder.status || "").toLowerCase() === "delivered",
                );
                const paymentDisplay = getCustomerPaymentDisplay(trackingOrder, currency, hasDeliveryOccurred);
                return (
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-semibold">Delivery Provider:</span>
                  <span className={`font-bold px-2 py-0.5 rounded border ${
                    isSelfDelivery
                      ? "text-indigo-700 bg-indigo-50 border-indigo-200"
                      : "text-emerald-700 bg-emerald-50 border-emerald-200"
                  }`}>
                    {isSelfDelivery
                      ? `${distributorDelivery.distributor?.name || "Local Distributor"} · Self delivery`
                      : "Nepal Can Move (NCM) Logistics"}
                  </span>
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-semibold">{isSelfDelivery ? "Delivery Status:" : "Courier Consignment / AWB:"}</span>
                  <span className="font-mono font-bold text-slate-900">
                    {isSelfDelivery
                      ? deliveryStatus
                      : activeDeliveryData?.ncmOrderId || activeDeliveryData?.id || trackingOrder.deliveryJobId || "Processing in Hub"}
                  </span>
                </div>

                <div className="flex items-center justify-between">
                  <span className="text-slate-500 font-semibold">Destination City:</span>
                  <span className="font-bold text-slate-900">{trackingOrder.address?.city || "Nepal Hub"}</span>
                </div>

                {!isSelfDelivery && activeDeliveryData?.originBranchName && activeDeliveryData?.destinationBranchName && (
                  <div className="pt-2 border-t border-slate-200 flex items-center justify-between text-[11px] text-slate-600">
                    <span>Origin: <strong>{activeDeliveryData.originBranchName}</strong></span>
                    <span>→</span>
                    <span>Hub: <strong>{activeDeliveryData.destinationBranchName}</strong></span>
                  </div>
                )}
                <div className="pt-2 border-t border-slate-200 flex items-center justify-between text-[11px]">
                  <span className="text-slate-500 font-semibold">Payment:</span>
                  <div className="text-right">
                    <strong className={paymentDisplay.paid ? "text-emerald-700" : "text-amber-700"}>
                      {paymentDisplay.label}
                    </strong>
                    <span className="block text-[10px] text-slate-500">{paymentDisplay.detail}</span>
                  </div>
                </div>
              </div>
                );
              })()}

              {(() => {
                const isCustomerNotFound =
                  String(trackingOrder.status || "").toLowerCase().includes("not found") ||
                  String(trackingOrder.status || "").toLowerCase().includes("undelivered") ||
                  String(trackingOrder.fulfillmentStatus || "").toLowerCase().includes("customer_not_found") ||
                  String(trackingOrder.distributorDelivery?.status || "").toLowerCase().includes("customer_not_found");
                if (!isCustomerNotFound) return null;
                return (
                  <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-900 flex items-start gap-3">
                    <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-bold text-amber-950">Delivery Attempt Unsuccessful</p>
                      <p className="mt-1 text-amber-800 leading-relaxed">
                        The delivery agent attempted delivery but could not contact you at the delivery address. Please keep your phone reachable for the next delivery attempt or contact customer support for assistance.
                      </p>
                    </div>
                  </div>
                );
              })()}

              {/* 5-Step Visual Stepper */}
              <div>
                <h4 className="font-bold text-slate-900 uppercase tracking-wider text-[11px] mb-4">
                  Order Progression Timeline
                </h4>
                {(() => {
                  const stage = calculateTrackingStage(trackingOrder, activeDeliveryData);
                  const isSelfDelivery = trackingOrder.distributorDelivery?.deliveryType === "SELF_DELIVERY";
                  const distributorDelivery = trackingOrder.distributorDelivery || {};
                  const formatTime = (value, fallback) => value ? new Date(value).toLocaleString() : fallback;
                  const steps = isSelfDelivery ? [
                    {
                      num: 1,
                      title: "Order Placed & Confirmed",
                      desc: "Your order has been validated and recorded.",
                      time: new Date(trackingOrder.dateNum).toLocaleString(),
                    },
                    {
                      num: 2,
                      title: "Preparing at Distributor Hub",
                      desc: `Your order is prepared for local delivery by ${distributorDelivery.distributor?.name || "the assigned distributor"}.`,
                      time: stage >= 2 ? "Completed" : "Pending",
                    },
                    {
                      num: 3,
                      title: "Dispatched by Distributor",
                      desc: "The distributor has dispatched your order for local delivery.",
                      time: formatTime(distributorDelivery.dispatchedAt, stage >= 3 ? "Dispatched" : "Pending dispatch"),
                    },
                    {
                      num: 4,
                      title: "Out for Delivery",
                      desc: "The distributor is delivering your order to the delivery address.",
                      time: formatTime(distributorDelivery.onTheWayAt, stage >= 4 ? "Out for delivery" : "Pending"),
                    },
                    {
                      num: 5,
                      title: "Delivered to Customer",
                      desc: "Your order has been handed to you.",
                      time: formatTime(distributorDelivery.deliveredAt, stage >= 5 ? "Delivered" : "Pending delivery"),
                    },
                  ] : [
                    {
                      num: 1,
                      title: "Order Placed & Confirmed",
                      desc: "Your order has been validated and recorded.",
                      time: new Date(trackingOrder.dateNum).toLocaleString(),
                    },
                    {
                      num: 2,
                      title: "Factory Manufacturing & Quality Check",
                      desc: "Assigned to regional apparel hub for sizing, packaging & quality audit.",
                      time: stage >= 2 ? "Completed" : "In Queue",
                    },
                    {
                      num: 3,
                      title: "Dispatched to NCM Logistics",
                      desc: "Handed over to courier hub for transit.",
                      time: activeDeliveryData?.pickedUpAt ? new Date(activeDeliveryData.pickedUpAt).toLocaleString() : stage >= 3 ? "In Transit" : "Pending Handover",
                    },
                    {
                      num: 4,
                      title: "Out for Doorstep Delivery",
                      desc: "Arrived at local city branch and assigned to delivery agent.",
                      time: stage >= 4 ? "Active" : "Pending Arrival",
                    },
                    {
                      num: 5,
                      title: "Delivered to Customer",
                      desc: "Package safely handed to recipient.",
                      time: activeDeliveryData?.deliveredAt ? new Date(activeDeliveryData.deliveredAt).toLocaleString() : stage >= 5 ? "Delivered" : "Estimated 1-3 Days",
                    },
                  ];

                  return (
                    <div className="space-y-4 relative before:absolute before:left-3.5 before:top-2 before:bottom-2 before:w-0.5 before:bg-slate-200">
                      {steps.map((step) => {
                        const isDone = stage >= step.num;
                        const isCurrent = stage === step.num;

                        return (
                          <div key={step.num} className="relative flex items-start gap-4 pl-1">
                            <div
                              className={`w-6 h-6 rounded-full flex items-center justify-center font-bold text-[11px] shrink-0 z-10 ${
                                isDone
                                  ? "bg-emerald-600 text-white ring-4 ring-emerald-50"
                                  : isCurrent
                                  ? "bg-slate-900 text-white ring-4 ring-slate-100"
                                  : "bg-white border-2 border-slate-300 text-slate-400"
                              }`}
                            >
                              {isDone ? <CheckCircle2 className="w-3.5 h-3.5" /> : step.num}
                            </div>
                            <div className="flex-1">
                              <div className="flex items-center justify-between">
                                <p className={`font-bold ${isDone ? "text-slate-900" : "text-slate-500"}`}>
                                  {step.title}
                                </p>
                                <span className="text-[10px] text-slate-400 font-medium">{step.time}</span>
                              </div>
                              <p className="text-[11px] text-slate-500 mt-0.5">{step.desc}</p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>

              {/* Event Log if available */}
              {trackingOrder.distributorDelivery?.deliveryType !== "SELF_DELIVERY" &&
                activeDeliveryData?.events && activeDeliveryData.events.length > 0 && (
                <div className="pt-4 border-t border-slate-200 space-y-2">
                  <h4 className="font-bold text-slate-900 uppercase tracking-wider text-[11px]">
                    Detailed Carrier Events Log
                  </h4>
                  <div className="space-y-2 bg-slate-50 p-3 rounded-xl max-h-36 overflow-y-auto">
                    {activeDeliveryData.events.map((ev, i) => (
                      <div key={i} className="flex items-center justify-between text-[11px] text-slate-600">
                        <span className="font-semibold text-slate-800">
                          {String(ev.toState || ev.eventType || ev.ncmStatus || "").replaceAll("_", " ")}
                        </span>
                        <span className="text-slate-400">{new Date(ev.occurredAt).toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="p-4 bg-slate-50 border-t border-slate-100 flex items-center justify-end">
              <button
                onClick={() => setTrackingOrder(null)}
                className="px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-xl cursor-pointer transition"
              >
                Close Tracking
              </button>
            </div>
          </div>
        </div>
      )}

      {exchangeViewRequest && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setExchangeViewRequest(null)}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="exchange-details-title"
            className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="flex items-start justify-between gap-3 border-b border-slate-200 bg-slate-50 p-5">
              <div>
                <h2 id="exchange-details-title" className="text-base font-bold text-slate-900">Exchange request details</h2>
                <p className="mt-1 text-xs text-slate-500">
                  Order #{orders.find((order) => order.id === exchangeViewRequest.orderId)?.orderReference || exchangeViewRequest.orderId}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setExchangeViewRequest(null)}
                className="rounded-lg p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-900"
                aria-label="Close exchange details"
              >
                <X className="h-5 w-5" />
              </button>
            </header>

            <div className="space-y-5 p-5 text-xs">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-slate-200 p-3">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Status</p>
                  <p className="mt-1 font-bold text-slate-900">{String(exchangeViewRequest.status || "Requested").replace(/_/g, " ")}</p>
                </div>
                <div className="rounded-xl border border-slate-200 p-3">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Requested</p>
                  <p className="mt-1 font-semibold text-slate-800">{exchangeViewRequest.createdAt ? new Date(exchangeViewRequest.createdAt).toLocaleString() : "—"}</p>
                </div>
                <div className="rounded-xl border border-slate-200 p-3">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Reason</p>
                  <p className="mt-1 font-semibold text-slate-800">{String(exchangeViewRequest.reasonCode || "—").replace(/_/g, " ")}</p>
                  {exchangeViewRequest.reasonDetails && <p className="mt-1 text-slate-600">{exchangeViewRequest.reasonDetails}</p>}
                </div>
                <div className="rounded-xl border border-slate-200 p-3">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Item price difference</p>
                  <p className="mt-1 font-semibold text-slate-800">{currency}{Number(exchangeViewRequest.priceDifference || 0).toLocaleString()}</p>
                </div>
                {exchangeViewRequest.status !== "REQUESTED" && (
                  <>
                    <div className="rounded-xl border border-slate-200 p-3">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Exchange charge</p>
                      <p className="mt-1 font-semibold text-slate-800">{currency}{Number(exchangeViewRequest.customerExchangeCharge || 0).toLocaleString()}</p>
                    </div>
                    <div className="rounded-xl border border-slate-200 p-3">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Net amount</p>
                      <p className="mt-1 font-semibold text-slate-800">
                        {String(exchangeViewRequest.status || "").toUpperCase() === "CONVERTED_TO_RETURN"
                          ? "Converted to a return; see the return balance"
                          : exchangeViewSettlementAmount > 0
                          ? `${exchangeViewSettlementIsSettled ? "Collected from you" : "You owe"} ${formatCurrencyAmount(currency, toCurrencyCents(exchangeViewSettlementAmount))}`
                          : exchangeViewSettlementAmount < 0
                            ? `${exchangeViewSettlementIsSettled ? "Refund paid to you" : "Refund due to you"} ${formatCurrencyAmount(currency, Math.abs(toCurrencyCents(exchangeViewSettlementAmount)))}`
                            : "No collection/refund"}
                      </p>
                    </div>
                  </>
                )}
              </div>
              {exchangeViewRequest.deliveryRoute === "NCM" && exchangeViewRequest.ncmReplacementVerificationStatus !== "VERIFIED" && (
                <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-900">
                  NCM replacement verification: {String(exchangeViewRequest.ncmReplacementVerificationStatus || "PENDING ADMIN REVIEW").replace(/_/g, " ")}. Delivery completion is held until the replacement matches the approved plan.
                </p>
              )}

              {[["Items requested for exchange", exchangeViewRequest.items], ["Replacement items", exchangeViewRequest.replacementItems]].map(([title, items]) => (
                <div key={title}>
                  <h3 className="mb-2 font-bold text-slate-900">{title}</h3>
                  {Array.isArray(items) && items.length ? (
                    <div className="overflow-x-auto rounded-xl border border-slate-200">
                      <table className="w-full text-left">
                        <thead className="bg-slate-50 text-[10px] uppercase text-slate-500">
                          <tr><th className="px-3 py-2">Product</th><th className="px-3 py-2">Size / Color</th><th className="px-3 py-2 text-right">Quantity</th></tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {items.map((item, index) => (
                            <tr key={`${item.productId || item.name || "item"}-${index}`}>
                              <td className="px-3 py-2 font-semibold text-slate-800">{item.name || item.productName || item.productId || "Product"}</td>
                              <td className="px-3 py-2 text-slate-600">{[item.size, item.color].filter(Boolean).join(" / ") || "—"}</td>
                              <td className="px-3 py-2 text-right font-bold text-slate-800">{item.quantity || 0}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : <p className="rounded-xl bg-slate-50 p-3 text-slate-500">No item details available.</p>}
                </div>
              ))}

              {(exchangeViewRequest.ncmSubmissionError || exchangeViewRequest.decisionReason || exchangeViewRequest.ncmTotalCharge > 0) && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3">
                  <h3 className="font-bold text-amber-950">Delivery and review notes</h3>
                  {exchangeViewRequest.decisionReason && <p className="mt-1 text-amber-900">{exchangeViewRequest.decisionReason}</p>}
                  {exchangeViewRequest.ncmSubmissionError && <p className="mt-1 text-rose-800">Carrier update: {exchangeViewRequest.ncmSubmissionError}</p>}
                  {Number(exchangeViewRequest.ncmTotalCharge || 0) > 0 && <p className="mt-1 text-amber-900">Carrier charges: {currency}{Number(exchangeViewRequest.ncmTotalCharge).toLocaleString()} ({exchangeViewRequest.ncmChargePayer || "payer not specified"})</p>}
                </div>
              )}

              {Array.isArray(exchangeViewRequest.events) && exchangeViewRequest.events.length > 0 && (
                <div>
                  <h3 className="mb-2 font-bold text-slate-900">Request history</h3>
                  <ol className="space-y-2 border-l-2 border-slate-200 pl-4">
                    {exchangeViewRequest.events.map((event, index) => (
                      <li key={`${event.eventType || event.toStatus || "event"}-${index}`} className="relative">
                        <span className="absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full bg-slate-400" />
                        <p className="font-semibold text-slate-800">{String(event.toStatus || event.eventType || "Update").replace(/_/g, " ")}</p>
                        {event.reason && <p className="mt-0.5 text-slate-600">{event.reason}</p>}
                        {event.metadata?.evidence?.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-2">
                            {event.metadata.evidence.map((image, imageIndex) => (
                              <a key={`${index}-${imageIndex}`} href={image.url} target="_blank" rel="noreferrer" className="block rounded-md border border-slate-200 bg-white p-1">
                                <img src={image.url} alt={`Exchange product evidence ${imageIndex + 1}`} className="h-20 w-20 rounded object-cover" />
                              </a>
                            ))}
                          </div>
                        )}
                        <p className="mt-0.5 text-[10px] text-slate-400">{event.occurredAt ? new Date(event.occurredAt).toLocaleString() : ""}</p>
                      </li>
                    ))}
                  </ol>
                </div>
              )}
              {exchangeViewRequest.status === "AWAITING_CUSTOMER_EVIDENCE" && (
                <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3">
                  <p className="font-bold text-amber-950">Admin requested more product images</p>
                  <input
                    type="file"
                    multiple
                    accept=".jpg,.jpeg,.png,image/jpeg,image/png"
                    onChange={(event) => {
                      const key = `EXCHANGE:${exchangeViewRequest.id}`;
                      handleEvidenceFileSelection(
                        event,
                        (files) => setFollowupEvidenceFiles((current) => ({ ...current, [key]: files })),
                        (requestKey) => setFollowupEvidenceKeys((current) => ({ ...current, [key]: requestKey })),
                      );
                    }}
                    className="block w-full text-xs text-slate-700 file:mr-3 file:rounded-md file:border-0 file:bg-white file:px-3 file:py-2 file:text-xs file:font-semibold"
                  />
                  <button
                    type="button"
                    disabled={actionLoading || !(followupEvidenceFiles[`EXCHANGE:${exchangeViewRequest.id}`] || []).length}
                    onClick={() => submitAdditionalEvidence("EXCHANGE", exchangeViewRequest)}
                    className="rounded-lg bg-amber-800 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
                  >
                    {actionLoading ? "Uploading..." : "Send additional images"}
                  </button>
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Detailed Order Receipt / Invoice Modal */}
      {invoiceOrder && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center overflow-y-auto bg-black/60 backdrop-blur-xs sm:items-center sm:p-4"
          onClick={() => setInvoiceOrder(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="order-details-title"
            className="my-0 flex max-h-[100dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:my-4 sm:max-h-[calc(100dvh-2rem)] sm:rounded-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header / Actions */}
            <div className="flex shrink-0 items-center justify-between gap-3 bg-slate-900 p-3 text-white print:hidden sm:p-4">
              <div className="flex min-w-0 items-center gap-2">
                <FileText className="h-5 w-5 shrink-0 text-emerald-400" />
                <span id="order-details-title" className="truncate text-sm font-bold">Order details</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="flex min-h-10 items-center gap-1.5 rounded-lg bg-slate-800 px-2.5 py-2 text-xs font-semibold text-white transition hover:bg-slate-700 sm:px-3"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Print receipt</span>
                  <span className="sm:hidden">Print</span>
                </button>
                <button
                  type="button"
                  onClick={() => setInvoiceOrder(null)}
                  aria-label="Close order details"
                  className="flex min-h-10 min-w-10 items-center justify-center rounded-lg text-slate-300 transition hover:bg-slate-800 hover:text-white"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>

            {/* Printable Invoice Area */}
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-slate-50 p-3 text-sm text-slate-700 sm:space-y-5 sm:p-5 md:p-6" id="printable-invoice">
              {/* Brand & Invoice Details */}
              <div className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:flex-row sm:items-center sm:p-5">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-emerald-700">Order receipt</p>
                  <h2 className="mt-1 text-xl font-black tracking-tight text-slate-900 sm:text-2xl">{storeName}</h2>
                  <p className="mt-1 text-xs text-slate-500">Premium Apparel · Nepal</p>
                </div>
                <div className="min-w-0 sm:text-right">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Reference</p>
                  <p className="break-all font-mono text-sm font-bold text-slate-900 sm:text-base">#{invoiceOrder.orderReference}</p>
                  <p className="mt-1 text-xs text-slate-500">{new Date(invoiceOrder.dateNum).toLocaleDateString()}</p>
                  <p className="mt-2 text-xs font-bold leading-relaxed">
                    {(() => {
                      const hasDeliveryOccurred = Boolean(
                        invoiceOrder.distributorDelivery?.deliveredAt ||
                        invoiceOrder.deliveryOrder?.deliveredAt ||
                        String(invoiceOrder.distributorDelivery?.status || "").toLowerCase() === "delivered" ||
                        String(invoiceOrder.deliveryOrder?.state || "").toUpperCase() === "DELIVERED" ||
                        String(invoiceOrder.status || "").toLowerCase() === "delivered",
                      );
                      const paymentDisplay = getCustomerPaymentDisplay(invoiceOrder, currency, hasDeliveryOccurred);
                      return (
                        <span className={`inline-flex rounded-full px-2.5 py-1 ${paymentDisplay.paid ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
                          Payment: {paymentDisplay.label} · {paymentDisplay.detail}
                        </span>
                      );
                    })()}
                  </p>
                </div>
              </div>

              {/* Customer & Shipping Information */}
              <div className="grid grid-cols-1 gap-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:grid-cols-2 sm:gap-6 sm:p-5">
                <div className="min-w-0">
                  <h4 className="mb-2 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Customer
                  </h4>
                  <p className="break-words font-semibold text-slate-900">
                    {invoiceOrder.address?.firstName} {invoiceOrder.address?.lastName}
                  </p>
                  <p className="mt-1 break-words text-xs text-slate-600">{invoiceOrder.address?.phone || "Phone unavailable"}</p>
                  {invoiceOrder.address?.email && (
                    <p className="mt-0.5 break-words text-xs text-slate-500">{invoiceOrder.address.email}</p>
                  )}
                </div>
                <div className="min-w-0 border-t border-slate-100 pt-4 sm:border-l sm:border-t-0 sm:pl-6 sm:pt-0">
                  <h4 className="mb-2 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Delivery address
                  </h4>
                  <p className="break-words text-xs leading-relaxed text-slate-700">{invoiceOrder.address?.street || "Address unavailable"}</p>
                  <p className="break-words text-xs leading-relaxed text-slate-600">
                    {invoiceOrder.address?.city}, {invoiceOrder.address?.state} {invoiceOrder.address?.zipcode}
                  </p>
                  <p className="break-words text-xs leading-relaxed text-slate-600">{invoiceOrder.address?.country || "Nepal"}</p>
                </div>
              </div>

              {invoiceOrder.assignedGift && (
                <div className="flex items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-emerald-950">
                  <Gift className="h-5 w-5 shrink-0 text-emerald-700" />
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">Gift included with this shipment</p>
                    <p className="mt-0.5 font-bold">{invoiceOrder.assignedGift.name}</p>
                  </div>
                </div>
              )}

              {/* Itemized Table */}
              <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
                <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3 sm:px-5">
                  <h3 className="text-sm font-bold text-slate-900">Items in this order</h3>
                  <span className="text-[11px] text-slate-500">
                    {(invoiceOrder.displayItems || toCustomerDisplayItems(invoiceOrder.items)).length} line(s)
                  </span>
                </div>
              <div className="hidden overflow-x-auto px-4 sm:block sm:px-5">
                <table className="w-full min-w-[560px] border-collapse text-left">
                  <thead>
                    <tr className="border-b-2 border-slate-200 text-[11px] uppercase tracking-wider text-slate-400">
                      <th className="py-2.5">Item Description</th>
                      <th className="py-2.5 text-center">Size / Color</th>
                      <th className="py-2.5 text-right">Unit Price</th>
                      <th className="py-2.5 text-center">Qty</th>
                      <th className="py-2.5 text-right">Line Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(invoiceOrder.displayItems || toCustomerDisplayItems(invoiceOrder.items)).map((item, idx) => {
                      const unitPrice = Number(item.purchasedUnitPrice ?? item.price ?? 0);
                      const qty = Number(item.quantity || 1);
                      const lineTotal = Number(item.lineTotal || unitPrice * qty);
                      const productCode = item.isComboBundle ? null : getCustomerItemProductCode(item);

                      return (
                        <tr key={idx} className="text-xs">
                          <td className="py-3">
                            <span className="font-semibold text-slate-900">{item.name}</span>
                            {productCode && <span className="mt-0.5 block text-[10px] font-medium text-slate-500">Product code: {productCode}</span>}
                          </td>
                          <td className="py-3 text-center text-slate-600">
                            {[item.size, item.color].filter(Boolean).join(" / ") || "-"}
                          </td>
                          <td className="py-3 text-right font-mono text-slate-700">
                            {currency}{unitPrice.toLocaleString()}
                          </td>
                          <td className="py-3 text-center font-bold">{qty}</td>
                          <td className="py-3 text-right font-mono font-bold text-slate-900">
                            {currency}{lineTotal.toLocaleString()}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="space-y-2.5 p-3 sm:hidden">
                {(invoiceOrder.displayItems || toCustomerDisplayItems(invoiceOrder.items)).map((item, idx) => {
                  const unitPrice = Number(item.purchasedUnitPrice ?? item.price ?? 0);
                  const quantity = Number(item.quantity || 1);
                  const lineTotal = Number(item.lineTotal || unitPrice * quantity);
                  const variant = [item.size, item.color].filter(Boolean).join(" · ");
                  const productCode = item.isComboBundle ? null : getCustomerItemProductCode(item);

                  return (
                    <article key={`${item.productId || item.id || "item"}-${idx}`} className="rounded-xl border border-slate-200 p-3">
                      <div className="flex items-start justify-between gap-3">
                        <p className="min-w-0 break-words text-sm font-semibold text-slate-900">{item.name || "Product"}</p>
                        <p className="shrink-0 text-sm font-bold text-slate-900">{currency}{lineTotal.toLocaleString()}</p>
                      </div>
                      {productCode && <p className="mt-1 text-[11px] text-slate-500">Product code: <span className="font-medium text-slate-700">{productCode}</span></p>}
                      {variant && <p className="mt-1 text-xs text-slate-600">{variant}</p>}
                      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-500">
                        <span>Qty: {quantity}</span>
                        <span>Unit: {currency}{unitPrice.toLocaleString()}</span>
                      </div>
                    </article>
                  );
                })}
              </div>
              </section>

              {/* Financial Calculation */}
              <div className="flex flex-col items-start justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:flex-row sm:items-center sm:p-5">
                <div className="text-[11px] text-slate-500 max-w-xs">
                  <p>Thank you for choosing {storeName}.</p>
                  <p>Return and exchange eligibility varies by product. Check your order history for each item&apos;s deadline.</p>
                </div>

                <div className="w-full space-y-1.5 text-xs sm:w-60">
                  <div className="flex justify-between text-slate-600">
                    <span>Items Subtotal:</span>
                    <span className="font-mono">
                      {currency}{invoiceFinancialSummary.itemsSubtotal.toLocaleString()}
                    </span>
                  </div>

                  <div className="flex justify-between text-slate-600">
                    <span>Delivery Charge:</span>
                    <span className="font-mono">
                      {currency}{invoiceFinancialSummary.deliveryFee.toLocaleString()}
                    </span>
                  </div>

                  {invoiceFinancialSummary.otherAdjustment !== 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>Other adjustment:</span>
                      <span className="font-mono">
                        {invoiceFinancialSummary.otherAdjustment > 0 ? "+" : "-"}
                        {currency}{Math.abs(invoiceFinancialSummary.otherAdjustment).toLocaleString()}
                      </span>
                    </div>
                  )}

                  {invoiceFinancialSummary.discountLines.map((discount) => (
                    <div key={discount.key} className="flex justify-between text-emerald-600 font-semibold">
                      <span>{discount.label}:</span>
                      <span className="font-mono">-{currency}{discount.amount.toLocaleString()}</span>
                    </div>
                  ))}

                  {invoiceFinancialSummary.roundingAdjustment !== 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>Rounding adjustment:</span>
                      <span className="font-mono">
                        {invoiceFinancialSummary.roundingAdjustment > 0 ? "+" : "-"}
                        {currency}{Math.abs(invoiceFinancialSummary.roundingAdjustment).toLocaleString()}
                      </span>
                    </div>
                  )}

                  {invoiceFinancialSummary.unclassifiedCharge > 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>Other order adjustment:</span>
                      <span className="font-mono">
                        +{currency}{invoiceFinancialSummary.unclassifiedCharge.toLocaleString()}
                      </span>
                    </div>
                  )}

                  <div className="flex justify-between border-t border-slate-200 pt-2 text-base font-black text-slate-900">
                    <span>Grand Total:</span>
                    <span className="font-mono text-emerald-600">
                      {currency}{invoiceFinancialSummary.finalPayable.toLocaleString()}
                    </span>
                  </div>
                </div>

                {(invoiceReturns.length > 0 || invoiceExchanges.length > 0 || invoiceSettlementSummaries.length > 0) && (
                  <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
                    <div>
                      <h3 className="text-sm font-bold text-slate-900">Return & exchange activity</h3>
                      <p className="mt-0.5 text-xs text-slate-500">Request status, evidence, and any amount due or payable.</p>
                    </div>
                    {invoiceExchanges.map((request) => (
                      <button
                        key={request.id}
                        type="button"
                        onClick={() => {
                          setExchangeViewRequest(request);
                          setInvoiceOrder(null);
                        }}
                        className="flex w-full items-center justify-between gap-3 rounded-xl border border-slate-200 p-3 text-left transition hover:border-indigo-200 hover:bg-indigo-50/50"
                      >
                        <span>
                          <span className="block text-xs font-semibold text-slate-900">Exchange request</span>
                          <span className="mt-0.5 block text-[11px] text-slate-500">Open the request and delivery history</span>
                        </span>
                        <span className="shrink-0 rounded-full bg-indigo-50 px-2.5 py-1 text-[10px] font-bold text-indigo-800">
                          {String(request.status || "REQUESTED").replace(/_/g, " ")}
                        </span>
                      </button>
                    ))}
                    {invoiceReturns.map((request) => {
                      const evidenceImages = (request.events || []).flatMap((event) => event.metadata?.evidence || []);
                      const latestEvidenceRequest = [...(request.events || [])].reverse()
                        .find((event) => event.eventType === "ADMIN_REQUESTED_EVIDENCE");
                      const uploadKey = `RETURN:${request.id}`;
                      return (
                        <article key={request.id} className="space-y-2 rounded-xl border border-rose-100 bg-rose-50/40 p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-xs font-semibold text-slate-900">Return request</p>
                            <span className="rounded-full bg-rose-50 px-2.5 py-1 text-[10px] font-bold text-rose-800">
                              {String(request.lifecycleStatus || "REQUESTED").replace(/_/g, " ")}
                            </span>
                          </div>
                          {latestEvidenceRequest?.reason && (
                            <p className="text-xs text-amber-900">Admin note: {latestEvidenceRequest.reason}</p>
                          )}
                          {evidenceImages.length > 0 && (
                            <div className="flex flex-wrap gap-2">
                              {evidenceImages.map((image, index) => (
                                <a key={`${request.id}-evidence-${index}`} href={image.url} target="_blank" rel="noreferrer" className="rounded-md border border-slate-200 bg-white p-1">
                                  <img src={image.url} alt={`Return product evidence ${index + 1}`} className="h-16 w-16 rounded object-cover" />
                                </a>
                              ))}
                            </div>
                          )}
                          {request.lifecycleStatus === "AWAITING_CUSTOMER_EVIDENCE" && (
                            <div className="space-y-2 rounded-lg bg-amber-50 p-2.5">
                              <p className="text-[11px] font-semibold text-amber-950">Admin requested additional product images.</p>
                              <input
                                type="file"
                                multiple
                                accept=".jpg,.jpeg,.png,image/jpeg,image/png"
                                onChange={(event) => handleEvidenceFileSelection(
                                  event,
                                  (files) => setFollowupEvidenceFiles((current) => ({ ...current, [uploadKey]: files })),
                                  (requestKey) => setFollowupEvidenceKeys((current) => ({ ...current, [uploadKey]: requestKey })),
                                )}
                                className="block w-full text-xs file:mr-2 file:rounded-md file:border-0 file:bg-white file:px-2 file:py-1.5 file:text-[10px] file:font-semibold"
                              />
                              <button
                                type="button"
                                disabled={actionLoading || !(followupEvidenceFiles[uploadKey] || []).length}
                                onClick={() => submitAdditionalEvidence("RETURN", request)}
                                className="rounded-md bg-amber-800 px-3 py-2 text-[11px] font-bold text-white disabled:opacity-50"
                              >
                                {actionLoading ? "Uploading..." : "Send additional images"}
                              </button>
                            </div>
                          )}
                        </article>
                      );
                    })}
                    {invoiceSettlementSummaries.length > 0 && (
                      <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
                        <h4 className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Balances</h4>
                        {invoiceSettlementSummaries.map((summary) => (
                          <div key={summary.id}>
                            <p className={`text-xs font-semibold ${summary.amountLabel.startsWith("You owe") ? "text-rose-700" : summary.settled ? "text-emerald-700" : "text-indigo-700"}`}>
                              {summary.title}: {summary.amountLabel}
                            </p>
                            <p className="mt-0.5 text-[10px] text-slate-500">{summary.details}</p>
                          </div>
                        ))}
                      </div>
                    )}
                    {isDeliveredOrder(invoiceOrder) && !invoiceCanRequestMore && (
                      <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
                        No items are currently eligible for another return or exchange.
                      </p>
                    )}
                  </section>
                )}
              </div>
            </div>

            <div className="shrink-0 border-t border-slate-200 bg-white p-3 print:hidden sm:p-4">
              <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
                <button
                  type="button"
                  onClick={() => {
                    const order = invoiceOrder;
                    setInvoiceOrder(null);
                    handleOpenTracking(order);
                  }}
                  className="flex min-h-11 items-center justify-center rounded-lg bg-slate-900 px-3 py-2 text-center text-xs font-bold text-white hover:bg-slate-700 sm:w-auto"
                >
                  <span className="inline-flex items-center gap-1.5"><Truck className="h-3.5 w-3.5" />Track order</span>
                </button>
                {canCancelBeforeNcmHandoff(invoiceOrder) && (
                  <button
                    type="button"
                    onClick={() => {
                      setCancelOrderTarget(invoiceOrder);
                      setCancelReason("");
                      setInvoiceOrder(null);
                    }}
                    className="min-h-11 rounded-lg border border-rose-200 bg-white px-3 py-2 text-center text-xs font-bold text-rose-700 hover:bg-rose-50 sm:w-auto"
                  >
                    Cancel order
                  </button>
                )}
                {isDeliveredOrder(invoiceOrder) && invoiceCanRequestMore && (
                  <button
                    type="button"
                    onClick={() => {
                      openExchangeRequest(invoiceOrder);
                      setInvoiceOrder(null);
                    }}
                    className="min-h-11 rounded-lg border border-blue-200 bg-white px-3 py-2 text-center text-xs font-bold text-blue-800 hover:bg-blue-50 sm:w-auto"
                  >
                    Request exchange
                  </button>
                )}
                {isDeliveredOrder(invoiceOrder) && invoiceCanRequestMore && (
                  <button
                    type="button"
                    onClick={() => {
                      openReturnRequest(invoiceOrder);
                      setInvoiceOrder(null);
                    }}
                    className="min-h-11 rounded-lg border border-rose-200 bg-white px-3 py-2 text-center text-xs font-bold text-rose-800 hover:bg-rose-50 sm:w-auto"
                  >
                    Request return
                  </button>
                )}
                {isDeliveredOrder(invoiceOrder) && Boolean(invoiceOrder.assignedDistributorId) && (
                  <button
                    type="button"
                    onClick={() => {
                      setReviewOrderTarget(invoiceOrder);
                      setReviewRating(invoiceOrder.distributorReview?.rating || 5);
                      setReviewComment(invoiceOrder.distributorReview?.comment || "");
                      setInvoiceOrder(null);
                    }}
                    className="min-h-11 rounded-lg border border-amber-200 bg-white px-3 py-2 text-center text-xs font-bold text-amber-800 hover:bg-amber-50 sm:w-auto"
                  >
                    {invoiceOrder.distributorReview ? "View / edit hub rating" : "Rate hub"}
                  </button>
                )}
              </div>
              <div className="mt-3 flex justify-end">
                <button
                  type="button"
                  onClick={() => setInvoiceOrder(null)}
                  className="min-h-11 w-full rounded-xl bg-slate-900 px-5 py-2 text-xs font-bold text-white transition hover:bg-slate-800 sm:w-auto"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Orders;
