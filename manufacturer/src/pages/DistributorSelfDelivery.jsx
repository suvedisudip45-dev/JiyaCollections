import React, { useCallback, useEffect, useState, useRef } from "react";
import { Link } from "react-router-dom";
import axios from "axios";
import { toast } from "react-toastify";
import {
  RotateCcw,
  RotateCw,
  Search,
  CheckSquare,
  Clock3,
  ExternalLink,
  Package,
  Camera,
  Printer,
} from "lucide-react";
import { backendUrl, useManufacturer, currency } from "../context/ManufacturerContext";
import DistributorCourierSlip from "../components/DistributorCourierSlip";
import DistributorDamageClaimsPanel from "../components/DistributorDamageClaimsPanel";
import OtpInput from "../components/OtpInput";
import OrderBoundScanPanel from "../components/OrderBoundScanPanel";
import { getExchangeSettlementAmount } from "../utils/exchangeSettlementAmount";

const PAGE_SIZE = 25;
const DISPATCHABLE_STATUSES = new Set([
  "assigned",
  "pending_acceptance",
  "accepted",
  "packed",
  "package_details_complete",
  "ready_for_pickup",
  "on_hold",
]);

const formatDate = (value) => {
  if (!value) return "—";
  const date = new Date(typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
};
const isHubSaleOrder = (order) =>
  order?.orderType === "DIRECT_DISTRIBUTOR" &&
  String(order?.directOrderType || "").toUpperCase() === "HUB_VISIT";
const isHubSaleReturn = (request, orderRefs) =>
  isHubSaleOrder(request?.order) ||
  isHubSaleOrder(orderRefs.find((orderRef) => orderRef.orderId === request?.orderId)?.order);
const getHubSaleReturnDeadline = (request) => {
  const order = request?.order;
  const days = Number(order?.hubSaleReturnWindowDaysSnapshot);
  const soldAt = Number(order?.date);
  if (
    !isHubSaleOrder(order) ||
    !Number.isInteger(days) ||
    days < 0 ||
    !Number.isFinite(soldAt) ||
    soldAt <= 0
  ) return null;
  if (days === 0) return "Returns are disabled for this sale.";
  return new Date(soldAt + days * 24 * 60 * 60 * 1000).toLocaleString();
};

const getCustomerName = (address = {}) =>
  String(address.name || `${address.firstName || ""} ${address.lastName || ""}`).trim() || "Customer";

const isReturnProceeded = (request) => Boolean(
  request?.ncmSubmissionAttemptedAt ||
  request?.ncmReturnOrderId ||
  request?.ncmReturnPickupOrderId ||
  request?.ncmReturnDropoffOrderId ||
  request?.returnPickupCompletedAt ||
  request?.manufacturerReceivedAt ||
  request?.distributorReceivedAt ||
  request?.inspectedAt
);

const isExchangeProceeded = (request) => Boolean(
  request?.ncmSubmissionAttemptedAt ||
  request?.ncmReturnOrderId ||
  request?.ncmReplacementOrderId ||
  request?.returnPickupCompletedAt ||
  request?.manufacturerReceivedAt ||
  request?.replacementDeliveredAt ||
  request?.inspectedAt
);

const formatNcmAttemptResult = (attempt) => {
  if (!attempt) return "No NCM submission recorded";
  return `Attempt ${attempt.attemptNumber} · ${attempt.result}${attempt.httpStatus ? ` · HTTP ${attempt.httpStatus}` : ""}`;
};

const formatNcmStatusEvent = (event) => {
  const metadata = event.metadata || {};
  return {
    status: metadata.status || metadata.event || event.eventType.replace(/^NCM_(RETURN|REPLACEMENT)_/, "").replaceAll("_", " "),
    timestamp: metadata.timestamp || metadata.occurredAt || event.occurredAt,
    source: metadata.source || event.actorRole || "NCM",
  };
};

const inspectionItemsFromScanProgress = (progress) => progress.lines.flatMap((line) => ["GOOD", "DAMAGED"]
  .filter((condition) => Number(line.conditionCounts?.[condition] || 0) > 0)
  .map((condition) => ({
    productId: line.productId,
    name: line.productName,
    size: line.size,
    color: line.color,
    quantity: Number(line.conditionCounts[condition] || 0),
    condition,
  })));

const DistributorSelfDelivery = ({ view = "deliveries" }) => {
  const { token, manufacturer: distributor } = useManufacturer();
  const isExchangeDashboard = view === "exchanges";
  const [orders, setOrders] = useState([]);
  const [customerReturnRequests, setCustomerReturnRequests] = useState([]);
  const [exchangeRequests, setExchangeRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState("all");
  const [updatingId, setUpdatingId] = useState(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState(null);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [batchResults, setBatchResults] = useState([]);
  const [dispatching, setDispatching] = useState(false);
  const [slipOrders, setSlipOrders] = useState([]);
  const [deliveryOtpOrder, setDeliveryOtpOrder] = useState(null);
  const [deliveryOtpRequired, setDeliveryOtpRequired] = useState(true);
  const [deliveryOtpCode, setDeliveryOtpCode] = useState("");
  const [deliveryPaymentMethod, setDeliveryPaymentMethod] = useState("CASH");
  const [deliveryCollectionConfirmed, setDeliveryCollectionConfirmed] = useState(false);
  const [deliveryIsCod, setDeliveryIsCod] = useState(false);
  const [deliveryOtpIssued, setDeliveryOtpIssued] = useState(false);
  const [deliveryCollectionAmount, setDeliveryCollectionAmount] = useState("");
  const [deliveryItemsDraft, setDeliveryItemsDraft] = useState([]);
  const [deliveryAttemptKey, setDeliveryAttemptKey] = useState("");
  const [routeDrivers, setRouteDrivers] = useState([]);
  const [routeManifests, setRouteManifests] = useState([]);
  const [selectedRouteDriverId, setSelectedRouteDriverId] = useState("");
  const [creatingManifest, setCreatingManifest] = useState(false);

  // Return QA Modal state
  const [returnOrder, setReturnOrder] = useState(null);
  const [returnRequestId, setReturnRequestId] = useState("");
  const [returnReason, setReturnReason] = useState("");
  const [returnItems, setReturnItems] = useState([]);
  const returnItemsRef = useRef([]);
  const [returnEvidenceFile, setReturnEvidenceFile] = useState(null);
  const [damageType, setDamageType] = useState("DELIVERY_DAMAGE");
  const [damageNotes, setDamageNotes] = useState("");
  const [submittingReturn, setSubmittingReturn] = useState(false);
  const [refundAdjustmentId, setRefundAdjustmentId] = useState(null);
  const [refundAdjustmentForm, setRefundAdjustmentForm] = useState({ amount: "", reason: "" });
  const [submittingRefundAdjustment, setSubmittingRefundAdjustment] = useState(false);
  const [refundPaymentToSubmit, setRefundPaymentToSubmit] = useState(null);
  const [refundPaymentForm, setRefundPaymentForm] = useState({
    amount: "",
    paymentMethod: "CASH",
    externalReference: "",
    evidenceFile: null,
    idempotencyKey: "",
  });
  const [submittingRefundPayment, setSubmittingRefundPayment] = useState(false);
  const [ncmReturnToInspect, setNcmReturnToInspect] = useState(null);
  const [ncmReturnInspectionItems, setNcmReturnInspectionItems] = useState([]);
  const [ncmReturnInspectionNotes, setNcmReturnInspectionNotes] = useState("");
  const [submittingNcmReturnInspection, setSubmittingNcmReturnInspection] = useState(false);
  const [exchangeToInspect, setExchangeToInspect] = useState(null);
  const [exchangeInspectionItems, setExchangeInspectionItems] = useState([]);
  const [exchangeInspectionNotes, setExchangeInspectionNotes] = useState("");
  const [submittingExchange, setSubmittingExchange] = useState(false);
  const [exchangeDeliveryOtpRequest, setExchangeDeliveryOtpRequest] = useState(null);
  const [exchangeDeliveryOtpCode, setExchangeDeliveryOtpCode] = useState("");
  const [exchangeDeliveryOtpLength, setExchangeDeliveryOtpLength] = useState(6);
  const [requestingExchangeDeliveryOtp, setRequestingExchangeDeliveryOtp] = useState(false);
  const [ncmExchangePackageForms, setNcmExchangePackageForms] = useState({});
  const [submittingNcmExchangeId, setSubmittingNcmExchangeId] = useState(null);
  const [expandedReturnId, setExpandedReturnId] = useState(null);
  const [expandedExchangeId, setExpandedExchangeId] = useState(null);
  const [exchangePaymentToSubmit, setExchangePaymentToSubmit] = useState(null);
  const [exchangePaymentForm, setExchangePaymentForm] = useState({
    amount: "",
    paymentMethod: "MOBILE_WALLET",
    externalReference: "",
    evidenceFile: null,
    idempotencyKey: "",
  });
  const [submittingExchangePayment, setSubmittingExchangePayment] = useState(false);
  const [scanProgressByContext, setScanProgressByContext] = useState({});

  const updateScanProgress = useCallback((contextType, contextId, progress) => {
    setScanProgressByContext((current) => ({
      ...current,
      [`${contextType}:${contextId}`]: progress,
    }));
  }, []);
  const handleBoundScanProgress = useCallback((progress) => {
    updateScanProgress(progress.contextType, progress.contextId, progress);
  }, [updateScanProgress]);


  const updateReturnItems = useCallback((updater) => {
    const next = typeof updater === "function" ? updater(returnItemsRef.current) : updater;
    returnItemsRef.current = next;
    setReturnItems(next);
  }, []);

  const handleReturnScanProgress = useCallback((progress) => {
    updateScanProgress("CUSTOMER_RETURN", returnRequestId, progress);
    const scannedItems = inspectionItemsFromScanProgress(progress).map((item) => ({
      ...item,
      maxQuantity: progress.lines.find((line) =>
        line.productId === item.productId && line.size === item.size && line.color === item.color
      )?.expectedQuantity || 0,
    }));
    updateReturnItems(scannedItems);
  }, [returnRequestId, updateScanProgress, updateReturnItems]);

  const handleNcmReturnScanProgress = useCallback((progress) => {
    updateScanProgress("NCM_RETURN", progress.contextId, progress);
    setNcmReturnInspectionItems(inspectionItemsFromScanProgress(progress));
  }, [updateScanProgress]);

  const handleExchangeReturnScanProgress = useCallback((progress) => {
    updateScanProgress("EXCHANGE_RETURN", progress.contextId, progress);
    setExchangeInspectionItems(inspectionItemsFromScanProgress(progress));
  }, [updateScanProgress]);
  const loadOrders = useCallback(async ({ preserveBatchResults = false } = {}) => {
    if (!preserveBatchResults) setBatchResults([]);
    setLoading(true);
    try {
      if (isExchangeDashboard) {
        setOrders([]);
        setPagination(null);
        setSelectedIds(new Set());
        setCustomerReturnRequests([]);
        setExchangeRequests([]);
        const [returnsResult, exchangesResult] = await Promise.allSettled([
          axios.get(`${backendUrl}/api/returns/customer/manufacturer`, { headers: { token } }),
          axios.get(`${backendUrl}/api/returns/exchange/distributor`, { headers: { token } }),
        ]);
        if (returnsResult.status === "fulfilled") {
          setCustomerReturnRequests(returnsResult.value.data.returns || []);
        } else {
          setCustomerReturnRequests([]);
          toast.error(returnsResult.reason?.response?.data?.message || "Could not load approved return requests.");
        }
        if (exchangesResult.status === "fulfilled") {
          setExchangeRequests(exchangesResult.value.data.requests || []);
        } else {
          setExchangeRequests([]);
          toast.error(exchangesResult.reason?.response?.data?.message || "Could not load approved exchange requests.");
        }
        return;
      }

      const response = await axios.get(
        `${backendUrl}/api/distributor/orders/assigned`,
        {
          headers: { token },
          params: {
            status: statusFilter !== "all" ? statusFilter : undefined,
            page,
            limit: PAGE_SIZE,
          },
        }
      );
      setOrders(response.data.orders || []);
      setPagination(response.data.pagination || null);
      setSelectedIds(new Set());
      const [driversResult, manifestsResult] = await Promise.allSettled([
        axios.get(`${backendUrl}/api/distributor/logistics/drivers`, { headers: { token } }),
        axios.get(`${backendUrl}/api/distributor/logistics/manifests`, { headers: { token } }),
      ]);
      if (driversResult.status === "fulfilled") setRouteDrivers(driversResult.value.data.drivers || []);
      if (manifestsResult.status === "fulfilled") setRouteManifests(manifestsResult.value.data.manifests || []);
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not load assigned deliveries.");
    } finally {
      setLoading(false);
    }
  }, [isExchangeDashboard, token, statusFilter, page]);

  useEffect(() => {
    loadOrders();
  }, [loadOrders]);

  const handleStatusUpdate = async (orderRef, nextStatus, deliveryPayment = {}) => {
    setUpdatingId(orderRef.assignmentId);
    const sendRequest = () => axios.patch(
      `${backendUrl}/api/distributor/orders/${orderRef.assignmentId}/status`,
      { status: nextStatus, ...deliveryPayment },
      { headers: { token } }
    );
    try {
      let response;
      try {
        response = await sendRequest();
      } catch (firstError) {
        if (firstError.response?.status !== 503) throw firstError;
        await new Promise((resolve) => setTimeout(resolve, 800));
        response = await sendRequest();
      }
      toast.success(response.data.message || `Status updated to ${nextStatus}.`);
      if (nextStatus === "Delivered") {
        setDeliveryOtpOrder(null);
        setDeliveryOtpCode("");
        setDeliveryOtpIssued(false);
        setDeliveryPaymentMethod("CASH");
        setDeliveryCollectionConfirmed(false);
        setDeliveryCollectionAmount("");
        setDeliveryItemsDraft([]);
        setDeliveryAttemptKey("");
      }
      await loadOrders();
    } catch (error) {
      toast.error(error.response?.data?.message || "Failed to update delivery status.");
    } finally {
      setUpdatingId(null);
    }
  };

  const handleDeliveryStart = async (orderRef) => {
    const order = orderRef.order || {};
    const isUnpaidCod = String(order.paymentMethod || "COD").trim().toUpperCase() === "COD" && !order.payment;
    const remainingItems = orderRef.remainingItems?.length ? orderRef.remainingItems : order.items || [];
    const draft = remainingItems.map((item) => ({
      productId: item.productId || item._id || item.id,
      size: item.size || "Standard",
      color: item.color || "Standard",
      name: item.productName || item.name || "Product",
      availableQuantity: Number(item.quantity ?? item.qty ?? 1),
      quantity: Number(item.quantity ?? item.qty ?? 1),
    }));
    setDeliveryItemsDraft(draft);
    setDeliveryAttemptKey(globalThis.crypto?.randomUUID?.() || `delivery-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    setDeliveryIsCod(isUnpaidCod);
    setDeliveryOtpIssued(false);
    setDeliveryCollectionConfirmed(false);
    setDeliveryOtpCode("");
    setDeliveryPaymentMethod("CASH");
    setDeliveryOtpRequired(false);
    setDeliveryCollectionAmount("");
    setDeliveryOtpOrder(orderRef);
  };

  const handleDeliveryConfirmationSubmit = async (event) => {
    event.preventDefault();
    if (!deliveryOtpOrder) return;
    const deliveredItems = deliveryItemsDraft
      .filter((item) => Number(item.quantity) > 0)
      .map(({ productId, size, color, quantity }) => ({
        productId,
        size,
        color,
        quantity: Number(quantity),
      }));
    if (!deliveredItems.length) {
      toast.error("Enter a delivered quantity for at least one item.");
      return;
    }
    if (deliveryIsCod && !deliveryOtpIssued) {
      setUpdatingId(deliveryOtpOrder.assignmentId);
      try {
        const response = await axios.post(
          `${backendUrl}/api/distributor/orders/${deliveryOtpOrder.orderId}/delivery-otp`,
          { deliveredItems },
          { headers: { token } }
        );
        setDeliveryOtpRequired(response.data.otpRequired !== false);
        setDeliveryCollectionAmount(String(response.data.expectedCollectionAmount || ""));
        setDeliveryOtpIssued(true);
        setDeliveryCollectionConfirmed(false);
        toast.success(response.data.message || "COD amount prepared for this delivery attempt.");
      } catch (error) {
        toast.error(error.response?.data?.message || "Could not prepare this delivery attempt.");
      } finally {
        setUpdatingId(null);
      }
      return;
    }
    if (deliveryIsCod && deliveryOtpRequired && !/^\d{6}$/.test(deliveryOtpCode.trim())) {
      toast.error("Enter the 6-digit code provided by the customer.");
      return;
    }
    if (deliveryIsCod && !deliveryOtpRequired && !deliveryCollectionConfirmed) {
      toast.error("Confirm that you collected the COD amount for this attempt.");
      return;
    }
    await handleStatusUpdate(deliveryOtpOrder, "Delivered", {
      deliveredItems,
      idempotencyKey: deliveryAttemptKey,
      ...(deliveryIsCod ? {
        collectionAmount: deliveryCollectionAmount,
        ...(deliveryOtpRequired ? { otpCode: deliveryOtpCode.trim() } : { collectionConfirmed: true }),
      } : {}),
      paymentMethod: deliveryPaymentMethod,
    });
  };

  const handleBulkDispatch = async () => {
    const assignmentIds = orders
      .filter(({ assignmentId, status }) => selectedIds.has(assignmentId) && DISPATCHABLE_STATUSES.has(String(status || "").toLowerCase()))
      .map(({ assignmentId }) => assignmentId);
    if (!assignmentIds.length || dispatching) return;
    const count = assignmentIds.length;
    if (!window.confirm(`Dispatch ${count} selected self-delivery order${count === 1 ? "" : "s"}?`)) return;

    setDispatching(true);
    setBatchResults([]);
    try {
      const response = await axios.post(
        `${backendUrl}/api/distributor/orders/self-delivery/bulk-dispatch`,
        { assignmentIds },
        { headers: { token } }
      );
      const results = response.data?.results || [];
      setBatchResults(results);
      const succeeded = results.filter((result) => result.success).length;
      if (succeeded === results.length && results.length > 0) {
        toast.success(response.data.message || `Dispatched ${succeeded} orders.`);
      } else if (succeeded > 0) {
        toast.warning(response.data.message || `Dispatched ${succeeded} of ${results.length} orders.`);
      } else {
        toast.error(response.data?.message || "None of the selected orders could be dispatched.");
      }
      await loadOrders({ preserveBatchResults: true });
    } catch (error) {
      toast.error(error.response?.data?.message || "Failed to dispatch selected orders.");
    } finally {
      setDispatching(false);
    }
  };

  const handleCreateManifest = async () => {
    const assignmentIds = orders
      .filter(({ assignmentId }) => selectedIds.has(assignmentId))
      .map(({ assignmentId }) => assignmentId);
    if (!assignmentIds.length) {
      toast.error("Select at least one assigned order.");
      return;
    }
    setCreatingManifest(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/distributor/logistics/manifests`,
        {
          name: `Local route ${new Date().toLocaleDateString()}`,
          driverId: selectedRouteDriverId || undefined,
          assignmentIds,
          idempotencyKey: `ui-manifest-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        },
        { headers: { token } },
      );
      toast.success(`Manifest ${response.data.manifest.manifestCode} created.`);
      await loadOrders({ preserveBatchResults: true });
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not create the delivery manifest.");
    } finally {
      setCreatingManifest(false);
    }
  };

  const openReturnModal = (orderRef, approvedReturn) => {
    setReturnOrder(orderRef);
    setReturnEvidenceFile(null);
    setReturnRequestId(approvedReturn?.id || "");
    setReturnReason(approvedReturn?.reason || "Customer Return Request");
    setDamageType("DELIVERY_DAMAGE");
    setDamageNotes("");
    const items = (approvedReturn?.items || orderRef.order?.items || []).map((item) => ({
      productId: item.productId || item._id || item.id,
      name: item.name || "Product",
      size: item.size || "Standard",
      color: item.color || "Standard",
      quantity: 0,
      maxQuantity: Number(item.quantity || 1),
      condition: "GOOD",
    }));
    updateReturnItems(items);
  };

  const handleReturnSubmit = async (e) => {
    e.preventDefault();
    if (!returnOrder || !returnEvidenceFile) {
      toast.error("Upload a JPG or PNG photo of the returned goods.");
      return;
    }
    const submittedReturnItems = returnItemsRef.current;
    if (!scanProgressByContext[`CUSTOMER_RETURN:${returnRequestId}`]?.complete) {
      toast.error("Scan every Admin-approved returned unit before submitting the inspection.");
      return;
    }
    const approvedQuantities = new Map();
    const returnedQuantities = new Map();
    const variantKey = (item) => JSON.stringify([
      item.productId,
      String(item.size || "Standard").trim().replace(/\s+/g, " ").toLowerCase(),
      String(item.color || "Standard").trim().replace(/\s+/g, " ").toLowerCase(),
    ]);
    submittedReturnItems.forEach((item) => {
      const key = variantKey(item);
      if (!approvedQuantities.has(key)) approvedQuantities.set(key, Number(item.maxQuantity || 0));
      returnedQuantities.set(key, (returnedQuantities.get(key) || 0) + Number(item.quantity || 0));
    });
    if ([...approvedQuantities].some(([key, quantity]) => returnedQuantities.get(key) !== quantity)) {
      toast.error("Scan or enter the full Admin-approved return quantity for every product variant.");
      return;
    }
    setSubmittingReturn(true);
    try {
      const formData = new FormData();
      formData.append("returnRequestId", returnRequestId);
      formData.append("reason", returnReason);
      formData.append("damageType", damageType);
      if (damageNotes) formData.append("damageNotes", damageNotes);
      formData.append("items", JSON.stringify(submittedReturnItems.filter((item) => Number(item.quantity) > 0).map((item) => ({
        productId: item.productId,
        size: item.size,
        color: item.color,
        quantity: Number(item.quantity),
        condition: item.condition,
      }))));
      formData.append("evidence", returnEvidenceFile);
      const response = await axios.post(
        `${backendUrl}/api/distributor/orders/${returnOrder.assignmentId}/return`,
        formData,
        { headers: { token } }
      );
      toast.success(response.data.message || "Customer return and QA recorded successfully.");
      setReturnOrder(null);
      setReturnRequestId("");
      setReturnEvidenceFile(null);
      await loadOrders();
    } catch (error) {
      toast.error(error.response?.data?.message || "Failed to process customer return.");
    } finally {
      setSubmittingReturn(false);
    }
  };

  const openRefundAdjustment = (request) => {
    setRefundAdjustmentId(request.id);
    setRefundAdjustmentForm({ amount: String(request.approvedRefundAmount || ""), reason: "" });
  };

  const submitRefundAdjustment = async (event) => {
    event.preventDefault();
    if (!refundAdjustmentId || submittingRefundAdjustment) return;
    setSubmittingRefundAdjustment(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/returns/customer/distributor/${refundAdjustmentId}/refund-adjustment`,
        {
          amount: refundAdjustmentForm.amount,
          reason: refundAdjustmentForm.reason,
          idempotencyKey: window.crypto.randomUUID(),
        },
        { headers: { token } },
      );
      toast.success(response.data.message || "Refund adjustment submitted for Admin review.");
      setRefundAdjustmentId(null);
      await loadOrders();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not request the refund adjustment.");
    } finally {
      setSubmittingRefundAdjustment(false);
    }
  };

  const openRefundPayment = (request) => {
    setRefundPaymentToSubmit(request);
    setRefundPaymentForm({
      amount: Number(request.approvedRefundAmount || 0).toFixed(2),
      paymentMethod: "CASH",
      externalReference: "",
      evidenceFile: null,
      idempotencyKey: window.crypto.randomUUID(),
    });
  };

  const submitRefundPayment = async (event) => {
    event.preventDefault();
    if (!refundPaymentToSubmit || submittingRefundPayment) return;
    if (!refundPaymentForm.evidenceFile) {
      toast.error("Upload a JPG or PNG screenshot or receipt for the customer refund.");
      return;
    }
    setSubmittingRefundPayment(true);
    try {
      const formData = new FormData();
      formData.append("amount", refundPaymentForm.amount);
      formData.append("paymentMethod", refundPaymentForm.paymentMethod);
      formData.append("externalReference", refundPaymentForm.externalReference);
      formData.append("idempotencyKey", refundPaymentForm.idempotencyKey);
      formData.append("evidence", refundPaymentForm.evidenceFile);
      const response = await axios.post(
        `${backendUrl}/api/returns/customer/distributor/${refundPaymentToSubmit.id}/refund-payment`,
        formData,
        { headers: { token } },
      );
      toast.success(response.data.message || "Customer refund payment submitted for Admin verification.");
      setRefundPaymentToSubmit(null);
      await loadOrders();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not submit the customer refund payment.");
    } finally {
      setSubmittingRefundPayment(false);
    }
  };

  const openExchangeInspection = (request) => {
    setExchangeToInspect(request);
    setExchangeInspectionNotes("");
    setExchangeInspectionItems((request.items || []).map((item) => ({
      productId: item.productId,
      name: item.name || "Product",
      size: item.size || "Standard",
      color: item.color || "Standard",
      quantity: Number(item.quantity || 1),
      condition: "GOOD",
    })));
  };

  const handleExchangeAction = async (request, action, items, notes, additionalData = {}) => {
    if (action === "DISPATCH" && !scanProgressByContext[`EXCHANGE_REPLACEMENT:${request.id}`]?.complete) {
      toast.error("Scan every approved replacement unit before dispatch.");
      return;
    }
    setUpdatingId(request.id);
    try {
      const response = await axios.post(
        `${backendUrl}/api/returns/exchange/distributor/${request.id}/process`,
        { action, items, notes, ...additionalData },
        { headers: { token } }
      );
      toast.success(response.data.message || (
        action === "RECEIVE_AND_INSPECT" ? "Returned items received and inspected." :
          action === "DISPATCH" ? "Replacement dispatched." :
            action === "SYNC_PAYMENT_STATUS" ? "NCM replacement payment status refreshed." : "Replacement marked delivered."
      ));
      if (action === "DELIVER" && request.deliveryRoute !== "NCM") {
        setExchangeDeliveryOtpRequest(null);
        setExchangeDeliveryOtpCode("");
      }
      setExchangeToInspect(null);
      await loadOrders();
    } catch (error) {
      toast.error(error.response?.data?.message || "Failed to update the exchange.");
    } finally {
      setUpdatingId(null);
      setSubmittingExchange(false);
    }
  };

  const requestExchangeDeliveryOtp = async (request) => {
    if (requestingExchangeDeliveryOtp) return;
    setRequestingExchangeDeliveryOtp(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/returns/exchange/distributor/${request.id}/delivery-otp`,
        {},
        { headers: { token } },
      );
      setExchangeDeliveryOtpRequest(request);
      setExchangeDeliveryOtpCode("");
      setExchangeDeliveryOtpLength(Number(response.data.codeLength || 6));
      toast.success(response.data.message || "Customer handoff code requested.");
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not request the customer handoff code.");
    } finally {
      setRequestingExchangeDeliveryOtp(false);
    }
  };

  const submitExchangeDeliveryConfirmation = async (event, request) => {
    event.preventDefault();
    if (exchangeDeliveryOtpCode.length !== exchangeDeliveryOtpLength) {
      toast.error("Enter the complete customer handoff code.");
      return;
    }
    await handleExchangeAction(request, "DELIVER", undefined, undefined, {
      deliveryOtpCode: exchangeDeliveryOtpCode,
    });
  };

  const submitExchangeInspection = async (event) => {
    event.preventDefault();
    if (!exchangeToInspect) return;
    if (!scanProgressByContext[`EXCHANGE_RETURN:${exchangeToInspect.id}`]?.complete) {
      toast.error("Scan every approved returned exchange unit before inspection.");
      return;
    }
    setSubmittingExchange(true);
    await handleExchangeAction(
      exchangeToInspect,
      "RECEIVE_AND_INSPECT",
      exchangeInspectionItems,
      exchangeInspectionNotes
    );
  };

  const submitNcmExchangeBooking = async (request) => {
    if (!scanProgressByContext[`EXCHANGE_REPLACEMENT:${request.id}`]?.complete) {
      toast.error("Scan every approved replacement unit before submitting the exchange to NCM.");
      return;
    }
    const form = ncmExchangePackageForms[request.id] || {};
    const packageDetails = {
      packageWeight: form.packageWeight || "1",
      productDescription: String(form.productDescription || "").trim(),
      deliveryInstruction: String(form.deliveryInstruction || "").trim(),
    };
    const weight = Number(packageDetails.packageWeight);
    if (!Number.isFinite(weight) || weight < 0.1 || weight > 1000) {
      toast.error("Package weight must be between 0.1 and 1000 kg.");
      return;
    }
    if (!packageDetails.productDescription || packageDetails.productDescription.length > 300) {
      toast.error("Enter a product description of 1 to 300 characters.");
      return;
    }
    if (packageDetails.deliveryInstruction.length > 100) {
      toast.error("Delivery instructions cannot exceed 100 characters.");
      return;
    }
    setSubmittingNcmExchangeId(request.id);
    try {
      const response = await axios.post(
        `${backendUrl}/api/returns/exchange/distributor/${request.id}/submit-ncm`,
        { packageDetails },
        { headers: { token } },
      );
      toast.success(response.data.message || "NCM return and replacement waybills submitted.");
      await loadOrders();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not submit the NCM exchange.");
    } finally {
      setSubmittingNcmExchangeId(null);
    }
  };

  const beginExchangeDispatch = (request) => {
    if (!scanProgressByContext[`EXCHANGE_REPLACEMENT:${request.id}`]?.complete) {
      toast.error("Scan every approved replacement unit before dispatch.");
      return;
    }
    handleExchangeAction(request, "DISPATCH");
  };

  const openExchangePaymentEvidence = (request) => {
    setExchangePaymentToSubmit(request);
    setExchangePaymentForm({
      amount: Math.abs(getExchangeSettlementAmount(request)).toFixed(2),
      paymentMethod: "MOBILE_WALLET",
      externalReference: "",
      evidenceFile: null,
      idempotencyKey: window.crypto.randomUUID(),
    });
  };

  const submitExchangePaymentEvidence = async (event) => {
    event.preventDefault();
    if (!exchangePaymentToSubmit || submittingExchangePayment) return;
    if (!exchangePaymentForm.evidenceFile) {
      toast.error("Upload a JPG or PNG screenshot of the customer payment.");
      return;
    }
    setSubmittingExchangePayment(true);
    try {
      const formData = new FormData();
      formData.append("amount", exchangePaymentForm.amount);
      formData.append("paymentMethod", exchangePaymentForm.paymentMethod);
      formData.append("externalReference", exchangePaymentForm.externalReference);
      formData.append("idempotencyKey", exchangePaymentForm.idempotencyKey);
      formData.append("evidence", exchangePaymentForm.evidenceFile);
      const response = await axios.post(
        `${backendUrl}/api/returns/exchange/distributor/${exchangePaymentToSubmit.id}/payment-evidence`,
        formData,
        { headers: { token } },
      );
      toast.success(response.data.message || "Exchange payment screenshot submitted for Admin verification.");
      setExchangePaymentToSubmit(null);
      await loadOrders();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not submit exchange payment evidence.");
    } finally {
      setSubmittingExchangePayment(false);
    }
  };

  const filteredOrders = orders.filter((o) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    const orderId = (o.orderId || "").toLowerCase();
    const customer = getCustomerName(o.order?.address || {}).toLowerCase();
    const city = (o.order?.address?.city || "").toLowerCase();
    const phone = String(o.order?.address?.phone || "").toLowerCase();
    return orderId.includes(q) || customer.includes(q) || city.includes(q) || phone.includes(q);
  });

  const dispatchableOrders = filteredOrders.filter((orderRef) =>
    DISPATCHABLE_STATUSES.has(String(orderRef.status || "").toLowerCase())
  );
  const selectedDispatchableCount = orders.filter(({ assignmentId, status }) =>
    selectedIds.has(assignmentId) && DISPATCHABLE_STATUSES.has(String(status || "").toLowerCase())
  ).length;
  const allVisibleSelected = filteredOrders.length > 0 &&
    filteredOrders.every(({ assignmentId }) => selectedIds.has(assignmentId));
  const toggleSelectVisible = () => {
    setSelectedIds((current) => {
      const next = new Set(current);
      filteredOrders.forEach(({ assignmentId }) => {
        if (allVisibleSelected) next.delete(assignmentId);
        else next.add(assignmentId);
      });
      return next;
    });
  };
  const toggleSelected = (assignmentId) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(assignmentId)) next.delete(assignmentId);
      else next.add(assignmentId);
      return next;
    });
  };

  const openApprovedReturn = async (returnRecord) => {
    let orderRef = orders.find((order) => order.orderId === returnRecord.orderId);
    if (!orderRef) {
      try {
        const response = await axios.get(`${backendUrl}/api/distributor/orders/assigned`, {
          headers: { token },
        });
        const allOrders = response.data.orders || [];
        orderRef = allOrders.find((order) => order.orderId === returnRecord.orderId);
        if (orderRef) setOrders(allOrders);
      } catch (error) {
        toast.error(error.response?.data?.message || "Could not load the assigned delivery for this return.");
        return;
      }
      if (!orderRef) {
        toast.error("The assigned delivery for this approved return is not available in your hub.");
        return;
      }
    }
    openReturnModal(orderRef, returnRecord);
  };

  const openNcmReturnInspection = (request) => {
    setNcmReturnToInspect(request);
    setNcmReturnInspectionNotes("");
    setNcmReturnInspectionItems((request.items || []).map((item) => ({
      productId: item.productId,
      name: item.name || "Product",
      size: item.size || "Standard",
      color: item.color || "Standard",
      quantity: Number(item.quantity || 1),
      condition: "GOOD",
    })));
  };

  const submitNcmReturnInspection = async (event) => {
    event.preventDefault();
    if (!ncmReturnToInspect || submittingNcmReturnInspection) return;
    if (!scanProgressByContext[`NCM_RETURN:${ncmReturnToInspect.id}`]?.complete) {
      toast.error("Scan every approved NCM return unit before inspection.");
      return;
    }
    if (ncmReturnInspectionItems.some((item) => item.condition === "DAMAGED") && ncmReturnInspectionNotes.trim().length < 5) {
      toast.error("Add inspection notes when a returned item is damaged.");
      return;
    }
    setSubmittingNcmReturnInspection(true);
    try {
      const response = await axios.post(
        `${backendUrl}/api/returns/customer/distributor/${ncmReturnToInspect.id}/inspection`,
        { items: ncmReturnInspectionItems, notes: ncmReturnInspectionNotes },
        { headers: { token } },
      );
      toast.success(response.data.message || "NCM return received and inspected; good units were restocked.");
      setNcmReturnToInspect(null);
      setNcmReturnInspectionItems([]);
      setNcmReturnInspectionNotes("");
      await loadOrders();
    } catch (error) {
      toast.error(error.response?.data?.message || "Could not record the NCM return inspection.");
    } finally {
      setSubmittingNcmReturnInspection(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-[#dedbd3] pb-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#171717]">
            {isExchangeDashboard ? "Customer Returns & Exchanges" : "Self-Delivery Management"}
          </h1>
          <p className="text-xs text-[#575757] mt-1">
            {isExchangeDashboard
              ? "Review and process admin-approved customer returns and exchanges routed to your hub."
              : `Dispatch, track, and complete local customer deliveries fulfilled by ${distributor?.name || "Hub"}.`}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {!isExchangeDashboard && (
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-[#575757]" />
              <input
                type="text"
                placeholder="Search order or customer..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-8 pr-3 py-1.5 text-xs bg-[#ffffff] border border-[#dedbd3] rounded-xl focus:outline-none focus:border-[#171717] w-48 sm:w-64"
              />
            </div>
          )}
          <button
            onClick={loadOrders}
            className="p-2 text-[#575757] hover:text-[#171717] bg-[#ffffff] border border-[#dedbd3] rounded-xl"
          >
            <RotateCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {isExchangeDashboard && (
        <DistributorDamageClaimsPanel
          token={token}
          returnRequests={customerReturnRequests}
          exchangeRequests={exchangeRequests}
        />
      )}

      {isExchangeDashboard && (customerReturnRequests.length > 0 || exchangeRequests.length > 0) && (
        <section className="rounded-2xl border border-[#dedbd3] bg-[#ffffff] p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-[#171717]">Return & exchange workflow</h2>
              <p className="mt-1 text-[11px] text-[#575757]">Admin-approved returns and exchanges routed to your hub. Admin handles all customer refunds.</p>
            </div>
            <span className="rounded-full bg-amber-50 px-2.5 py-1 text-[10px] font-bold text-amber-800">
              {customerReturnRequests.length + exchangeRequests.length} request(s)
            </span>
          </div>
          <div className="space-y-5">
            <div className="space-y-2">
              <h3 className="text-sm font-bold text-rose-900">Customer returns</h3>
              <div className="overflow-x-auto rounded-xl border border-rose-200">
                <table className="w-full min-w-[760px] text-left text-[11px]">
                  <thead className="bg-rose-50 text-rose-950">
                    <tr>
                      <th className="px-3 py-2">Request</th>
                      <th className="px-3 py-2">Order</th>
                      <th className="px-3 py-2">Customer</th>
                      <th className="px-3 py-2">Route</th>
                      <th className="px-3 py-2">Status</th>
                      <th className="px-3 py-2">Progress</th>
                      <th className="px-3 py-2">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-rose-100 bg-white">
                    {customerReturnRequests.map((request) => {
                      const proceeded = isReturnProceeded(request);
                      return (
                        <tr key={request.id}>
                          <td className="px-3 py-2 font-semibold">RMA-{String(request.id).slice(0, 8).toUpperCase()}</td>
                          <td className="px-3 py-2">#{String(request.orderId || "").slice(0, 8).toUpperCase()}</td>
                          <td className="px-3 py-2">{request.customerName || "Customer"}</td>
                          <td className="px-3 py-2">{request.deliveryRoute || "—"}</td>
                          <td className="px-3 py-2">{request.lifecycleStatus || "—"}</td>
                          <td className="px-3 py-2">
                            <span className={`rounded-full px-2 py-1 font-bold ${proceeded ? "bg-slate-100 text-slate-700" : "bg-emerald-100 text-emerald-800"}`}>
                              {proceeded ? "Already proceeded" : "New"}
                            </span>
                          </td>
                          <td className="px-3 py-2">
                            <button type="button" onClick={() => setExpandedReturnId(expandedReturnId === request.id ? null : request.id)} className="rounded border border-rose-300 px-2 py-1 font-bold text-rose-800">
                              {expandedReturnId === request.id ? "Hide details" : "View details"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
            {customerReturnRequests.map((request) => expandedReturnId === request.id ? (
              <article key={request.id} className="rounded-xl border border-rose-200 bg-rose-50/40 p-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-xs font-bold text-[#171717]">Return · Order #{String(request.orderId || "").slice(0, 8).toUpperCase()}</p>
                    <p className="mt-1 text-[11px] text-[#575757]">{request.customerName || "Customer"} · {request.reason}</p>
                    {getHubSaleReturnDeadline(request) && (
                      <p className="mt-1 text-[11px] font-semibold text-amber-900">
                        Hub return deadline: {getHubSaleReturnDeadline(request)}
                      </p>
                    )}
                    <p className="mt-2 text-[11px] text-[#575757]">
                      {(Array.isArray(request.items) ? request.items : []).map((item) =>
                        `${item.name || "Product"} ${item.size || "One size"}/${item.color || "Default"} ×${item.quantity}${request.inspectedAt && item.condition ? ` · ${item.condition}${item.conditionNotes ? ` (${item.conditionNotes})` : ""}` : ""}`
                      ).join(", ")}
                    </p>
                  </div>
                  <span className="shrink-0 rounded-full bg-white px-2 py-1 text-[10px] font-bold text-rose-800">{request.lifecycleStatus}</span>
                </div>
                {request.deliveryRoute === "NCM" && (() => {
                  const latestAttempt = request.ncmAttempts?.[0];
                  const ncmStatusEvents = (request.events || []).filter((event) =>
                    event.eventType.startsWith("NCM_") ||
                    event.eventType === "DISTRIBUTOR_NCM_RETURN_INSPECTED"
                  );
                  return (
                    <div className="mt-3 rounded-lg border border-blue-200 bg-blue-50 p-2 text-[10px] text-blue-950">
                      <p className="font-bold">NCM return record</p>
                      <p>Original waybill: {request.originalNcmOrderId || "Not recorded"} · Return waybill: {request.ncmReturnOrderId || "Not created"}</p>
                      <p>Pickup: {request.returnPickupStatus || "Pending"} · Charge: {request.ncmDeliveryCharge == null ? "Not recorded" : `${currency}${Number(request.ncmDeliveryCharge).toFixed(2)}`}</p>
                      <p>{formatNcmAttemptResult(latestAttempt)}</p>
                      {request.ncmSubmissionError && <p className="mt-1 text-rose-800">{request.ncmSubmissionError}</p>}
                      {request.ncmAttempts?.length > 0 && (
                        <details className="mt-1">
                          <summary className="cursor-pointer font-bold">NCM attempt history ({request.ncmAttempts.length})</summary>
                          <div className="mt-1 space-y-1">
                            {request.ncmAttempts.map((attempt) => (
                              <div key={attempt.id}>
                                <p>{formatNcmAttemptResult(attempt)} · {formatDate(attempt.startedAt)}</p>
                                {attempt.errorMessage && <p className="text-rose-800">{attempt.errorMessage}</p>}
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                      {ncmStatusEvents.length > 0 && (
                        <details className="mt-1">
                          <summary className="cursor-pointer font-bold">NCM status history ({ncmStatusEvents.length})</summary>
                          <div className="mt-1 space-y-1">
                            {ncmStatusEvents.map((event) => {
                              const status = formatNcmStatusEvent(event);
                              return (
                                <div key={event.id}>
                                  <p>{status.status} · {formatDate(status.timestamp)} · {status.source}</p>
                                  {event.reason && <p className="text-rose-800">{event.reason}</p>}
                                </div>
                              );
                            })}
                          </div>
                        </details>
                      )}
                      {request.ncmStatusHistory?.length > 0 && (
                        <details className="mt-1">
                          <summary className="cursor-pointer font-bold">Raw NCM status history ({request.ncmStatusHistory.length})</summary>
                          <div className="mt-1 space-y-1">
                            {request.ncmStatusHistory.map((entry) => (
                              <div key={entry.id}>
                                <p>{entry.status || entry.event || "Unknown status"} · {entry.leg} · {formatDate(entry.occurredAt)} · {entry.source}</p>
                                <pre className="mt-1 whitespace-pre-wrap break-all">{JSON.stringify(entry.rawJson, null, 2)}</pre>
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                    </div>
                  );
                })()}
                {request.deliveryRoute === "NCM" && request.lifecycleStatus === "RECEIVED_AT_WAREHOUSE" && (
                  request.inspectedAt ? (
                    <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 p-2 text-[11px] font-semibold text-emerald-900">
                      Hub receipt and quality inspection recorded · {request.inspectionResult}. {(Array.isArray(request.items) ? request.items : [])
                        .filter((item) => item.condition)
                        .map((item) => `${item.quantity} ${item.name || item.productId} ${item.size || "Standard"}/${item.color || "Standard"}: ${item.condition}${item.conditionNotes ? ` (${item.conditionNotes})` : ""}`)
                        .join("; ") || "Item conditions recorded"} Good units were restocked; damaged units were quarantined with discrepancies. Admin will finalize the customer refund.
                    </p>
                  ) : (
                    <button
                      type="button"
                      onClick={() => openNcmReturnInspection(request)}
                      className="mt-3 rounded-lg bg-rose-700 px-3 py-2 text-[10px] font-bold text-white hover:bg-rose-800"
                    >
                      Receive & inspect NCM return
                    </button>
                  )
                )}
                {ncmReturnToInspect?.id === request.id && (
                  <form onSubmit={submitNcmReturnInspection} className="mt-3 space-y-3 rounded-xl border border-rose-200 bg-white p-3">
                    <p className="text-[11px] font-bold text-rose-950">Confirm physical receipt and inspect each returned variant</p>
                    <OrderBoundScanPanel
                      key={`NCM_RETURN:${request.id}`}
                      contextType="NCM_RETURN"
                      contextId={request.id}
                      conditionRequired
                      onProgress={handleNcmReturnScanProgress}
                    />
                    <div className="space-y-2">
                      {ncmReturnInspectionItems.map((item, index) => (
                        <label key={`${item.productId}-${item.size}-${item.color}-${index}`} className="grid gap-2 text-[11px] sm:grid-cols-[1fr_auto] sm:items-center">
                          <span className="font-semibold text-slate-800">{item.name} · {item.size}/{item.color} · Qty {item.quantity}</span>
                          <span className={`font-bold ${item.condition === "GOOD" ? "text-emerald-700" : "text-rose-700"}`}>{item.condition === "GOOD" ? "Good · restock" : "Damaged · quarantine"}</span>
                        </label>
                      ))}
                    </div>
                    {ncmReturnInspectionItems.some((item) => item.condition === "DAMAGED") && (
                      <textarea
                        required
                        minLength={5}
                        value={ncmReturnInspectionNotes}
                        onChange={(event) => setNcmReturnInspectionNotes(event.target.value)}
                        className="w-full rounded-lg border border-slate-300 p-2 text-[11px]"
                        placeholder="Describe the damage (required)"
                      />
                    )}
                    <div className="flex justify-end gap-2">
                      <button type="button" onClick={() => setNcmReturnToInspect(null)} className="rounded-lg border border-slate-300 px-3 py-2 text-[10px] font-bold text-slate-700">Cancel</button>
                      <button type="submit" disabled={submittingNcmReturnInspection || !scanProgressByContext[`NCM_RETURN:${request.id}`]?.complete} className="rounded-lg bg-rose-700 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50">
                        {submittingNcmReturnInspection ? "Saving..." : "Confirm receipt & inspection"}
                      </button>
                    </div>
                  </form>
                )}
                {request.lifecycleStatus === "DISTRIBUTOR_RETURN_PENDING" && (
                  <>
                    <p className="mt-2 text-[11px] font-semibold text-indigo-900">
                      Admin-approved customer refund: {currency}{Number(request.approvedRefundAmount || 0).toFixed(2)}. Refund payer: {isHubSaleReturn(request, orders) ? "selling distributor" : request.refundPayer === "DISTRIBUTOR" ? "distributor" : "Admin"}.
                    </p>
                    <button type="button" onClick={() => openApprovedReturn(request)} className="mt-3 rounded-lg bg-rose-700 px-3 py-2 text-[10px] font-bold text-white hover:bg-rose-800">
                      Receive & inspect
                    </button>
                  </>
                )}
                {request.lifecycleStatus === "REFUND_PENDING" && (
                  <div className="mt-3">
                    {request.refundPayer === "DISTRIBUTOR" ? (
                      <>
                        <p className="text-[11px] font-semibold text-[#171717]">
                          Admin-approved amount to return: {currency}{Number(request.approvedRefundAmount || 0).toFixed(2)} · {isHubSaleReturn(request, orders)
                            ? "For a hub sale, refund the customer directly. The company reduces the distributor receivable and reverses the sale earnings; no separate reimbursement is posted."
                            : "Distributor pays the customer; reimbursement is posted to distributor settlement after Admin verifies evidence."}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          {!isHubSaleReturn(request, orders) && (
                            <button type="button" onClick={() => openRefundAdjustment(request)} className="rounded-lg border border-amber-300 bg-white px-3 py-2 text-[10px] font-bold text-amber-900">
                              Request amount adjustment
                            </button>
                          )}
                          <button type="button" onClick={() => openRefundPayment(request)} className="rounded-lg bg-emerald-700 px-3 py-2 text-[10px] font-bold text-white">
                            Pay customer & submit evidence
                          </button>
                        </div>
                        {refundAdjustmentId === request.id && (
                          <form onSubmit={submitRefundAdjustment} className="mt-3 grid gap-2 rounded-lg border border-amber-200 bg-white p-3">
                            <label className="text-[10px] font-bold text-slate-700">
                              Proposed customer refund amount
                              <input
                                type="number"
                                min="0.01"
                                step="0.01"
                                max={Number(request.totalRefundAmount || 0)}
                                required
                                value={refundAdjustmentForm.amount}
                                onChange={(event) => setRefundAdjustmentForm((current) => ({ ...current, amount: event.target.value }))}
                                className="mt-1 w-full rounded border border-slate-300 p-2 text-xs"
                              />
                            </label>
                            <label className="text-[10px] font-bold text-slate-700">
                              Reason (required)
                              <textarea
                                required
                                minLength={5}
                                value={refundAdjustmentForm.reason}
                                onChange={(event) => setRefundAdjustmentForm((current) => ({ ...current, reason: event.target.value }))}
                                className="mt-1 w-full rounded border border-slate-300 p-2 text-xs"
                              />
                            </label>
                            <p className="text-[10px] text-amber-900">Do not pay a different amount until Admin approves this request.</p>
                            <div className="flex justify-end gap-2">
                              <button type="button" onClick={() => setRefundAdjustmentId(null)} className="rounded border border-slate-300 px-3 py-1.5 text-[10px]">Cancel</button>
                              <button type="submit" disabled={submittingRefundAdjustment} className="rounded bg-amber-700 px-3 py-1.5 text-[10px] font-bold text-white disabled:opacity-50">
                                {submittingRefundAdjustment ? "Submitting…" : "Submit for Admin review"}
                              </button>
                            </div>
                          </form>
                        )}
                      </>
                    ) : (
                      <span className="text-[11px] font-semibold text-[#171717]">
                        Admin-approved refund: {currency}{Number(request.approvedRefundAmount || 0).toFixed(2)} · Admin pays the customer.
                      </span>
                    )}
                  </div>
                )}
                {request.lifecycleStatus === "DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW" && (() => {
                  const adjustment = [...(request.events || [])].reverse().find((event) => event.eventType === "DISTRIBUTOR_REFUND_ADJUSTMENT_REQUESTED");
                  return (
                    <p className="mt-3 text-[11px] font-semibold text-amber-800">
                      Adjustment pending Admin review: {currency}{Number(adjustment?.metadata?.proposedAmount || 0).toFixed(2)} requested (currently approved {currency}{Number(request.approvedRefundAmount || 0).toFixed(2)}). Do not pay until reviewed.
                    </p>
                  );
                })()}
                {request.lifecycleStatus === "DISTRIBUTOR_REFUND_REVIEW" && (
                  <p className="mt-3 text-[11px] font-semibold text-amber-800">Refund evidence submitted · awaiting Admin verification.</p>
                )}
                {request.lifecycleStatus === "REFUNDED" && (
                  <p className="mt-3 text-[11px] font-semibold text-emerald-800">Customer refund verified and completed.</p>
                )}

                {refundPaymentToSubmit && (
                  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
                    <form onSubmit={submitRefundPayment} className="w-full max-w-md space-y-3 rounded-2xl border border-[#dedbd3] bg-white p-5 shadow-xl">
                      <h3 className="text-sm font-bold text-[#171717]">Record customer refund payment</h3>
                      <p className="text-xs text-slate-600">
                        Pay exactly {currency}{Number(refundPaymentToSubmit.approvedRefundAmount || 0).toFixed(2)}. Any different amount requires Admin approval first.
                      </p>
                      <label className="block text-xs font-semibold">
                        Amount paid
                        <input value={refundPaymentForm.amount} readOnly className="mt-1 w-full rounded border border-slate-300 bg-slate-100 p-2" />
                      </label>
                      <label className="block text-xs font-semibold">
                        Payment method
                        <select value={refundPaymentForm.paymentMethod} onChange={(event) => setRefundPaymentForm((current) => ({ ...current, paymentMethod: event.target.value }))} className="mt-1 w-full rounded border border-slate-300 p-2">
                          <option value="CASH">Cash</option>
                        </select>
                      </label>
                      <label className="block text-xs font-semibold">
                        Transaction reference {refundPaymentForm.paymentMethod !== "CASH" && "(required)"}
                        <input
                          required={refundPaymentForm.paymentMethod !== "CASH"}
                          value={refundPaymentForm.externalReference}
                          onChange={(event) => setRefundPaymentForm((current) => ({ ...current, externalReference: event.target.value }))}
                          className="mt-1 w-full rounded border border-slate-300 p-2"
                        />
                      </label>
                      <label className="block text-xs font-semibold">
                        Payment receipt / screenshot (JPG/PNG, max 8 MB)
                        <input type="file" accept=".jpg,.jpeg,.png,.avif,image/jpeg,image/png,image/avif" required onChange={(event) => setRefundPaymentForm((current) => ({ ...current, evidenceFile: event.target.files?.[0] || null }))} className="mt-1 w-full rounded border border-slate-300 p-2" />
                      </label>
                      <div className="flex justify-end gap-2 pt-2">
                        <button type="button" onClick={() => setRefundPaymentToSubmit(null)} className="rounded border border-slate-300 px-3 py-2 text-xs">Cancel</button>
                        <button type="submit" disabled={submittingRefundPayment} className="rounded bg-emerald-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                          {submittingRefundPayment ? "Submitting…" : "Submit payment evidence"}
                        </button>
                      </div>
                    </form>
                  </div>
                )}
              </article>
            ) : null)}
            <div className="space-y-2">
              <h3 className="text-sm font-bold text-indigo-900">Customer exchanges</h3>
              <div className="overflow-x-auto rounded-xl border border-indigo-200">
                <table className="w-full min-w-[760px] text-left text-[11px]">
                  <thead className="bg-indigo-50 text-indigo-950">
                    <tr>
                      <th className="px-3 py-2">Request</th>
                      <th className="px-3 py-2">Order</th>
                      <th className="px-3 py-2">Customer</th>
                      <th className="px-3 py-2">Route</th>
                      <th className="px-3 py-2">Status</th>
                      <th className="px-3 py-2">Progress</th>
                      <th className="px-3 py-2">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-indigo-100 bg-white">
                    {exchangeRequests.map((request) => {
                      const proceeded = isExchangeProceeded(request);
                      return (
                        <tr key={request.id}>
                          <td className="px-3 py-2 font-semibold">EX-{String(request.id).slice(0, 8).toUpperCase()}</td>
                          <td className="px-3 py-2">#{String(request.orderId || "").slice(0, 8).toUpperCase()}</td>
                          <td className="px-3 py-2">{request.customerName || "Customer"}</td>
                          <td className="px-3 py-2">{request.deliveryRoute || "—"}</td>
                          <td className="px-3 py-2">{request.status || "—"}</td>
                          <td className="px-3 py-2">
                            <span className={`rounded-full px-2 py-1 font-bold ${proceeded ? "bg-slate-100 text-slate-700" : "bg-emerald-100 text-emerald-800"}`}>
                              {proceeded ? "Already proceeded" : "New"}
                            </span>
                          </td>
                          <td className="px-3 py-2">
                            <button type="button" onClick={() => setExpandedExchangeId(expandedExchangeId === request.id ? null : request.id)} className="rounded border border-indigo-300 px-2 py-1 font-bold text-indigo-800">
                              {expandedExchangeId === request.id ? "Hide details" : "View details"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
            {exchangeRequests.map((request) => {
              const difference = Number(request.priceDifference || 0);
              const exchangeCharge = Number(request.customerExchangeCharge || 0);
              const settlementAmount = getExchangeSettlementAmount(request);
              const ncmCodAmount = Number(request.priceDifferenceCodAmount ?? Math.max(settlementAmount, 0));
              const hasAdminSettlementOverride = request.customerSettlementAmountOverride !== null &&
                request.customerSettlementAmountOverride !== undefined;
              const hasSettlementAmount = settlementAmount !== 0;
              const isNcmExchange = request.deliveryRoute === "NCM";
              const expectedSettlementEventType = settlementAmount > 0
                ? "EXCHANGE_UPGRADE_COLLECTION"
                : "EXCHANGE_DOWNGRADE_REFUND";
              const paymentEvidence = request.distributorCashEvents?.find((event) =>
                event.eventType === expectedSettlementEventType,
              );
              const replacementScanProgress = scanProgressByContext[`EXCHANGE_REPLACEMENT:${request.id}`];
              const settlementVerified = !hasSettlementAmount || request.distributorCashEvents?.some((event) =>
                event.eventType === expectedSettlementEventType &&
                ["VERIFIED", "POSTED"].includes(event.status) &&
                Number(event.amount) === Math.abs(settlementAmount),
              );
              const replacementDispatched = Boolean(request.replacementStockConsumedAt) ||
                ["DISPATCHED", "DELIVERED"].includes(String(request.replacementStatus || "").toUpperCase());
              const replacementDelivered = Boolean(request.replacementDeliveredAt) ||
                request.replacementStatus === "DELIVERED" ||
                request.status === "COMPLETED";
              const selfDeliverySteps = [
                {
                  title: "Customer settlement",
                  complete: settlementVerified,
                  detail: !hasSettlementAmount
                    ? "No collection or refund is required."
                    : settlementVerified
                      ? "The exact net amount is verified by Admin."
                      : paymentEvidence?.status === "PENDING_VERIFICATION"
                        ? "Payment evidence is waiting for Admin verification."
                        : `Record evidence for exactly NPR ${Math.abs(settlementAmount).toFixed(2)}.`,
                },
                {
                  title: "Scan and dispatch the replacement",
                  complete: replacementDispatched,
                  detail: replacementDispatched
                    ? "The approved replacement has been dispatched."
                    : replacementScanProgress?.complete
                      ? "All approved replacement variants are scanned; ready to dispatch."
                      : "Scan each approved replacement product, variant, and quantity before dispatch.",
                },
                {
                  title: "Confirm customer handoff",
                  complete: replacementDelivered,
                  detail: replacementDelivered
                    ? "Replacement delivery is confirmed; collect the original item next."
                    : replacementDispatched
                      ? "Request the customer handoff code and confirm receipt."
                      : "Available after the replacement is dispatched.",
                },
                {
                  title: "Receive and inspect the original item",
                  complete: Boolean(request.inspectedAt),
                  detail: request.inspectedAt
                    ? "The original item was classified for restock or damage."
                    : replacementDelivered
                      ? "Scan the returned original and choose restockable or damaged for each unit."
                      : "Available only after the customer receives the replacement.",
                },
              ];
              const isNcmUpgradeCod = request.deliveryRoute === "NCM" && settlementAmount > 0;
              const isNcmDowngradeRefund = request.deliveryRoute === "NCM" && settlementAmount < 0;
              const verifiedDowngradeRefund = request.distributorCashEvents?.some((event) =>
                event.eventType === "EXCHANGE_DOWNGRADE_REFUND" &&
                event.status === "VERIFIED" &&
                Number(event.amount) === Math.abs(settlementAmount),
              );
              const hasExchangeWaybills = Boolean(request.ncmReturnOrderId || request.ncmReplacementOrderId);
              const canSubmitNcmBooking = request.deliveryRoute === "NCM"
                && ["APPROVED", "NCM_REJECTED", "NCM_MANUAL_REQUIRED"].includes(request.status)
                && !request.ncmReturnOrderId
                && !request.ncmReplacementOrderId;
              const latestNcmAttempt = request.ncmAttempts?.[0];
              const ncmStatusEvents = (request.events || []).filter((event) =>
                event.eventType.startsWith("NCM_") ||
                event.eventType === "DISTRIBUTOR_RETURN_INSPECTED"
              );
              const savedPackageDetails = latestNcmAttempt?.requestJson?.distributorPackageDetails;
              const returnInspectionEvent = [...(request.events || [])].reverse().find((event) =>
                ["DISTRIBUTOR_NCM_RETURN_INSPECTED", "DISTRIBUTOR_RETURN_INSPECTED"].includes(event.eventType),
              );
              const returnInspectionItems = returnInspectionEvent?.metadata?.inspectedItems || [];
              const ncmPackageForm = ncmExchangePackageForms[request.id] || {
                packageWeight: "1",
                productDescription: (request.replacementItems || request.items || [])
                  .map((item) => `${item.name || "Product"} ${item.size || ""} ${item.color || ""}`.trim())
                  .join(", ")
                  .slice(0, 300),
                deliveryInstruction: "",
              };
              const canInspectReturn = request.deliveryRoute === "NCM"
                ? Boolean(request.manufacturerReceivedAt && !request.inspectedAt)
                : !isNcmExchange && replacementDelivered && !request.inspectedAt;
              if (expandedExchangeId !== request.id) return null;
              return (
              <article key={request.id} className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-3">
                <p className="text-xs font-bold text-[#171717]">Exchange · Order #{String(request.orderId || "").slice(0, 8).toUpperCase()}</p>
                <p className="mt-1 text-[11px] text-[#575757]">{request.customerName || "Customer"} · {request.reasonDetails || request.reasonCode}</p>
                <p className="mt-2 text-[10px] font-semibold text-indigo-800">
                  Return: {request.returnPickupStatus || "Awaiting return"} · Replacement: {request.replacementStatus || "Reserved"}
                </p>
                <p className="mt-2 text-[11px] text-[#575757]">
                  Returned: {(Array.isArray(request.items) ? request.items : []).map((item) => `${item.name || "Product"} ${item.size || "One size"}/${item.color || "Default"} ×${item.quantity}`).join(", ")}
                </p>
                <p className="mt-2 text-[11px] text-[#575757]">
                  Replacement: {(Array.isArray(request.replacementItems) ? request.replacementItems : []).map((item) => `${item.name || "Product"} ${item.size || "One size"}/${item.color || "Default"} ×${item.quantity}`).join(", ")}
                </p>
                {!isNcmExchange && (
                  <ol className="mt-3 grid gap-2 rounded-lg border border-indigo-200 bg-white p-3 sm:grid-cols-2">
                    {selfDeliverySteps.map((step, index) => (
                      <li key={step.title} className="rounded-md bg-indigo-50/70 p-2 text-[10px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-indigo-950">{index + 1}. {step.title}</span>
                          <span className={`rounded-full px-2 py-0.5 font-bold ${step.complete ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-900"}`}>
                            {step.complete ? "Complete" : "Pending"}
                          </span>
                        </div>
                        <p className="mt-1 text-slate-700">{step.detail}</p>
                      </li>
                    ))}
                  </ol>
                )}
                {request.deliveryRoute === "NCM" && hasExchangeWaybills && (
                  <div className="mt-2 rounded-lg border border-blue-200 bg-blue-50 p-2 text-[10px] text-blue-950">
                    <p className="font-bold">NCM shipment record</p>
                    <p>Return waybill: {request.ncmReturnOrderId || "Not created"} · {request.returnPickupStatus || "Pending"}</p>
                    <p>Replacement waybill: {request.ncmReplacementOrderId || "Not created"} · {request.replacementStatus || "Pending"}</p>
                    <p>{formatNcmAttemptResult(latestNcmAttempt)}</p>
                    {request.ncmSubmissionError && <p className="mt-1 text-rose-800">{request.ncmSubmissionError}</p>}
                    {savedPackageDetails && (
                      <p className="mt-1">
                        Package {savedPackageDetails.packageWeight} kg · {savedPackageDetails.productDescription}
                        {savedPackageDetails.deliveryInstruction ? ` · Instruction: ${savedPackageDetails.deliveryInstruction}` : ""}
                      </p>
                    )}
                    {request.ncmAttempts?.length > 0 && (
                      <details className="mt-1">
                        <summary className="cursor-pointer font-bold">NCM attempt history ({request.ncmAttempts.length})</summary>
                        <div className="mt-1 space-y-1">
                          {request.ncmAttempts.map((attempt) => (
                            <div key={attempt.id}>
                              <p>{formatNcmAttemptResult(attempt)} · {formatDate(attempt.startedAt)}</p>
                              {attempt.errorMessage && <p className="text-rose-800">{attempt.errorMessage}</p>}
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                    {ncmStatusEvents.length > 0 && (
                      <details className="mt-1">
                        <summary className="cursor-pointer font-bold">NCM status history ({ncmStatusEvents.length})</summary>
                        <div className="mt-1 space-y-1">
                          {ncmStatusEvents.map((event) => {
                            const status = formatNcmStatusEvent(event);
                            return (
                              <div key={event.id}>
                                <p>{status.status} · {formatDate(status.timestamp)} · {status.source}</p>
                                {event.reason && <p className="text-rose-800">{event.reason}</p>}
                              </div>
                            );
                          })}
                        </div>
                      </details>
                    )}
                    {request.ncmStatusHistory?.length > 0 && (
                      <details className="mt-1">
                        <summary className="cursor-pointer font-bold">Raw NCM status history ({request.ncmStatusHistory.length})</summary>
                        <div className="mt-1 space-y-1">
                          {request.ncmStatusHistory.map((entry) => (
                            <div key={entry.id}>
                              <p>{entry.status || entry.event || "Unknown status"} · {entry.leg} · {formatDate(entry.occurredAt)} · {entry.source}</p>
                              <pre className="mt-1 whitespace-pre-wrap break-all">{JSON.stringify(entry.rawJson, null, 2)}</pre>
                            </div>
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                )}
                {canSubmitNcmBooking && (
                  <div className="mt-3 space-y-2 rounded-lg border border-blue-200 bg-white p-3">
                    <p className="text-[11px] font-bold text-blue-950">Create NCM return and replacement waybills</p>
                    <OrderBoundScanPanel
                      key={`EXCHANGE_REPLACEMENT:${request.id}`}
                      contextType="EXCHANGE_REPLACEMENT"
                      contextId={request.id}
                      title="Scan replacement items to deliver"
                      scannerTitle="Scan replacement item labels"
                      instruction="Scan each approved replacement item's QR/barcode or enter its SKU. Product, size, color, and quantity must match before you can dispatch it."
                      onProgress={handleBoundScanProgress}
                    />
                    {isNcmDowngradeRefund && !verifiedDowngradeRefund && (
                      <p className="text-[10px] text-amber-900">Admin must verify the exact customer refund before booking.</p>
                    )}
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="text-[10px] font-semibold text-slate-700">
                        Replacement package weight (kg)
                        <input
                          required
                          type="number"
                          min="0.1"
                          max="1000"
                          step="0.1"
                          value={ncmPackageForm.packageWeight}
                          onChange={(event) => setNcmExchangePackageForms((current) => ({
                            ...current,
                            [request.id]: { ...ncmPackageForm, packageWeight: event.target.value },
                          }))}
                          className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-xs"
                        />
                      </label>
                      <label className="text-[10px] font-semibold text-slate-700">
                        Replacement product description
                        <input
                          required
                          maxLength={300}
                          value={ncmPackageForm.productDescription}
                          onChange={(event) => setNcmExchangePackageForms((current) => ({
                            ...current,
                            [request.id]: { ...ncmPackageForm, productDescription: event.target.value },
                          }))}
                          className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-xs"
                          placeholder="Describe the exchanged product"
                        />
                      </label>
                    </div>
                    <label className="block text-[10px] font-semibold text-slate-700">
                      Replacement delivery instructions (up to 100 characters)
                      <textarea
                        maxLength={100}
                        rows={2}
                        value={ncmPackageForm.deliveryInstruction}
                        onChange={(event) => setNcmExchangePackageForms((current) => ({
                          ...current,
                          [request.id]: { ...ncmPackageForm, deliveryInstruction: event.target.value },
                        }))}
                        className="mt-1 w-full rounded-md border border-slate-300 px-2 py-2 text-xs"
                        placeholder="Optional instructions for NCM"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={submittingNcmExchangeId === request.id || !scanProgressByContext[`EXCHANGE_REPLACEMENT:${request.id}`]?.complete}
                      onClick={() => submitNcmExchangeBooking(request)}
                      className="rounded-md bg-blue-800 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50"
                    >
                      {submittingNcmExchangeId === request.id ? "Submitting..." : "Submit exchange to NCM"}
                    </button>
                  </div>
                )}
                <p className="mt-2 text-[11px] text-[#575757]">
                  {hasAdminSettlementOverride
                    ? `Admin-approved final exchange amount: ${settlementAmount > 0 ? `collect NPR ${settlementAmount.toFixed(2)}` : settlementAmount < 0 ? `refund NPR ${Math.abs(settlementAmount).toFixed(2)}` : "NPR 0.00; nothing to collect or refund"}`
                    : `Item price difference: NPR ${difference.toFixed(2)} · Customer exchange charge: NPR ${exchangeCharge.toFixed(2)} · Net ${settlementAmount > 0 ? `due NPR ${settlementAmount.toFixed(2)}` : settlementAmount < 0 ? `refund NPR ${Math.abs(settlementAmount).toFixed(2)}` : "NPR 0.00; nothing to collect or refund"}`}
                </p>
                {request.originalPaperBillRequested && (
                  <p className="mt-2 text-[11px] text-[#575757]">
                    Original {request.originalPaperBillDocumentType === "VAT_TAX_INVOICE" ? "VAT invoice" : "PAN bill"}: {request.originalPaperBillNumber || "number not recorded"}. The original bill remains the only bill for this exchange.
                    {request.replacementPaperBillNumber ? ` Legacy replacement-bill record: ${request.replacementPaperBillNumber}.` : ""}
                  </p>
                )}
                {hasSettlementAmount && (
                  <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
                    <p className="text-[11px] font-semibold text-amber-900">
                      {isNcmUpgradeCod
                        ? `NCM collects the approved NPR ${settlementAmount.toFixed(2)} net exchange amount as COD when delivering the replacement; no distributor payment evidence is needed.`
                        : settlementAmount > 0
                        ? `Collect the NPR ${settlementAmount.toFixed(2)} net exchange amount from the customer.`
                        : `Pay the customer NPR ${Math.abs(settlementAmount).toFixed(2)} net for the exchange.`}
                      {" "}{isNcmDowngradeRefund
                        ? "For this downgrade, NCM handles transport; upload refund evidence for Admin verification."
                        : isNcmUpgradeCod
                          ? ""
                          : "Admin must verify payment evidence before you can mark the replacement delivered."}
                    </p>
                    {!isNcmUpgradeCod && paymentEvidence && (
                      <p className={`mt-2 text-[10px] font-semibold ${paymentEvidence.status === "VERIFIED" ? "text-emerald-800" : paymentEvidence.status === "REJECTED" ? "text-rose-800" : "text-amber-800"}`}>
                        Evidence {paymentEvidence.status.replace(/_/g, " ").toLowerCase()} · {paymentEvidence.externalReference || "No transaction reference"}
                      </p>
                    )}
                    {!isNcmUpgradeCod && paymentEvidence?.evidenceUrl && <a href={paymentEvidence.evidenceUrl} target="_blank" rel="noreferrer" className="mt-1 inline-block text-[10px] font-semibold text-blue-700 underline">View submitted screenshot</a>}
                    {!isNcmUpgradeCod && paymentEvidence?.status !== "PENDING_VERIFICATION" && paymentEvidence?.status !== "VERIFIED" && (
                      <button type="button" onClick={() => openExchangePaymentEvidence(request)} className="mt-2 rounded-lg bg-amber-800 px-3 py-2 text-[10px] font-bold text-white">
                        {paymentEvidence?.status === "REJECTED" ? "Resubmit payment evidence" : "Record payment & upload evidence"}
                      </button>
                    )}
                  </div>
                )}
                {canInspectReturn && (
                  <button
                    type="button"
                    onClick={() => openExchangeInspection(request)}
                    disabled={updatingId === request.id}
                    className="mt-3 rounded-lg bg-indigo-700 px-3 py-2 text-[10px] font-bold text-white hover:bg-indigo-800 disabled:opacity-50"
                  >
                    {request.deliveryRoute === "NCM" ? "Receive & inspect NCM return" : "Receive & inspect return"}
                  </button>
                )}
                {request.deliveryRoute === "NCM" && request.inspectedAt && (
                  <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 p-2 text-[10px] font-semibold text-emerald-900">
                    Returned item inspected · {returnInspectionItems.map((item) =>
                      `${item.quantity} ${item.name || item.productId} ${item.size || "Standard"}/${item.color || "Standard"}: ${item.condition}${item.conditionNotes ? ` (${item.conditionNotes})` : ""}`
                    ).join("; ") || request.inspectionResult}. Good units are restocked to your hub; damaged units are held in the damaged location with an open discrepancy. Admin reconciles NCM carrier status.
                  </p>
                )}
                {!isNcmExchange && request.inspectedAt && (
                  <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 p-2 text-[10px] font-semibold text-emerald-900">
                    Original item received after replacement delivery · {returnInspectionItems.map((item) =>
                      `${item.quantity} ${item.name || item.productId} ${item.size || "Standard"}/${item.color || "Standard"}: ${item.condition === "DAMAGED" ? "damaged" : "restockable"}${item.conditionNotes ? ` (${item.conditionNotes})` : ""}`
                    ).join("; ") || request.inspectionResult}. Restockable units return to distributor stock; damaged units are held with an open discrepancy.
                  </p>
                )}
                {!isNcmExchange && !request.replacementStockConsumedAt && (
                  <>
                    <OrderBoundScanPanel
                      key={`EXCHANGE_REPLACEMENT:${request.id}`}
                      contextType="EXCHANGE_REPLACEMENT"
                      contextId={request.id}
                      title="Scan replacement items to deliver"
                      scannerTitle="Scan replacement item labels"
                      instruction="Scan each approved replacement item's QR/barcode or enter its SKU. Product, size, color, and quantity must match before you can dispatch it."
                      onProgress={handleBoundScanProgress}
                    />
                    <button
                      type="button"
                      onClick={() => beginExchangeDispatch(request)}
                      disabled={updatingId === request.id || !scanProgressByContext[`EXCHANGE_REPLACEMENT:${request.id}`]?.complete}
                      className="mt-3 rounded-lg bg-indigo-700 px-3 py-2 text-[10px] font-bold text-white hover:bg-indigo-800 disabled:opacity-50"
                    >
                      {updatingId === request.id ? "Updating..." : "Dispatch reserved replacement"}
                    </button>
                  </>
                )}
                {request.replacementStatus === "DISPATCHED" && !isNcmExchange && (
                  exchangeDeliveryOtpRequest?.id === request.id ? (
                    <form onSubmit={(event) => submitExchangeDeliveryConfirmation(event, request)} className="mt-3 space-y-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3">
                      <p className="text-[10px] leading-4 text-emerald-950">
                        Enter the verification code sent to the customer. Do not mark the replacement delivered until the customer confirms receipt.
                      </p>
                      <OtpInput
                        id={`exchange-delivery-otp-${request.id}`}
                        label="Customer exchange handoff code"
                        value={exchangeDeliveryOtpCode}
                        onChange={setExchangeDeliveryOtpCode}
                        length={exchangeDeliveryOtpLength}
                        theme="light"
                      />
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="submit"
                          disabled={updatingId === request.id || exchangeDeliveryOtpCode.length !== exchangeDeliveryOtpLength}
                          className="rounded-lg bg-emerald-700 px-3 py-2 text-[10px] font-bold text-white disabled:opacity-50"
                        >
                          {updatingId === request.id ? "Verifying..." : "Verify & mark delivered"}
                        </button>
                        <button
                          type="button"
                          onClick={() => requestExchangeDeliveryOtp(request)}
                          disabled={requestingExchangeDeliveryOtp}
                          className="rounded-lg border border-emerald-300 px-3 py-2 text-[10px] font-bold text-emerald-900 disabled:opacity-50"
                        >
                          {requestingExchangeDeliveryOtp ? "Requesting..." : "Send a new code"}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setExchangeDeliveryOtpRequest(null);
                            setExchangeDeliveryOtpCode("");
                          }}
                          className="rounded-lg border border-slate-300 px-3 py-2 text-[10px] font-bold text-slate-700"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    <button
                      type="button"
                      onClick={() => requestExchangeDeliveryOtp(request)}
                      disabled={requestingExchangeDeliveryOtp || updatingId === request.id}
                      className="mt-3 rounded-lg bg-emerald-700 px-3 py-2 text-[10px] font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                    >
                      {requestingExchangeDeliveryOtp ? "Requesting code..." : "Request customer handoff code"}
                    </button>
                  )
                )}
                {isNcmExchange && request.replacementStatus === "DELIVERED" && !request.replacementDeliveredAt && (
                  <button
                    type="button"
                    onClick={() => handleExchangeAction(request, "DELIVER")}
                    disabled={updatingId === request.id}
                    className="mt-3 rounded-lg bg-emerald-700 px-3 py-2 text-[10px] font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                  >
                    {updatingId === request.id ? "Updating..." : "Confirm NCM replacement delivered"}
                  </button>
                )}
                {isNcmExchange && request.status === "COMPLETED" && request.ncmReplacementOrderId && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <p className="text-[10px] text-slate-600">
                      NCM payment: {ncmCodAmount > 0 ? request.ncmPaymentStatus || "Not reported" : "Not required"}
                      {ncmCodAmount > 0 && ` · checked ${request.ncmPaymentStatusSyncedAt ? new Date(request.ncmPaymentStatusSyncedAt).toLocaleString() : "not yet"}`}
                    </p>
                    {ncmCodAmount > 0 && (
                      <button
                        type="button"
                        onClick={() => handleExchangeAction(request, "SYNC_PAYMENT_STATUS")}
                        disabled={updatingId === request.id}
                        className="rounded-lg border border-slate-300 px-3 py-2 text-[10px] font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                      >
                        {updatingId === request.id ? "Refreshing..." : "Refresh NCM payment status"}
                      </button>
                    )}
                  </div>
                )}
              </article>
              );
            })}
          </div>
        </section>
      )}

      {isExchangeDashboard && loading && (
        <div className="rounded-2xl border border-[#dedbd3] bg-white p-8 text-center text-xs text-[#575757]">
          Loading customer returns and exchanges...
        </div>
      )}
      {isExchangeDashboard && !loading && customerReturnRequests.length === 0 && exchangeRequests.length === 0 && (
        <div className="rounded-2xl border border-[#dedbd3] bg-white p-8 text-center text-xs text-[#575757]">
          No customer returns or exchange requests are currently routed to this hub.
        </div>
      )}

      {!isExchangeDashboard && (
        <>
      {/* Filter Chips */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {[
          { key: "all", label: "All Orders" },
          { key: "on_hold", label: "On hold" },
          { key: "assigned", label: "Assigned" },
          { key: "dispatched", label: "Dispatched" },
          { key: "on_the_way", label: "On The Way" },
          { key: "delivered", label: "Delivered" },
          { key: "returned", label: "Returned" },
        ].map((f) => (
          <button
            key={f.key}
            onClick={() => {
              setStatusFilter(f.key);
              setPage(1);
            }}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-all border ${
              statusFilter === f.key
                ? "bg-[#171717] text-white border-[#171717]"
                : "bg-[#ffffff] text-[#575757] border-[#dedbd3] hover:bg-[#f8f7f4]"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-3 rounded-2xl border border-sky-200 bg-sky-50 p-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-56 flex-1">
          <p className="text-xs font-bold text-sky-950">Route manifest</p>
          <p className="mt-1 text-[11px] text-sky-900">
            Group selected deliveries into a printable, sequenced driver run.
          </p>
          <select
            value={selectedRouteDriverId}
            onChange={(event) => setSelectedRouteDriverId(event.target.value)}
            className="mt-2 w-full max-w-sm rounded-lg border border-sky-200 bg-white px-3 py-2 text-xs"
          >
            <option value="">Assign later</option>
            {routeDrivers.filter((driver) => driver.status === "ACTIVE").map((driver) => (
              <option key={driver.id} value={driver.id}>{driver.name} — {driver.phone}</option>
            ))}
          </select>
        </div>
        <button
          type="button"
          onClick={handleCreateManifest}
          disabled={!selectedIds.size || creatingManifest}
          className="inline-flex items-center gap-2 rounded-xl bg-sky-800 px-4 py-2.5 text-xs font-bold text-white disabled:opacity-50"
        >
          <Camera className="h-4 w-4" />
          {creatingManifest ? "Creating..." : "Create route manifest"}
        </button>
      </div>

      {routeManifests.length > 0 && (
        <div className="rounded-2xl border border-slate-200 bg-white p-4">
          <p className="text-xs font-bold uppercase tracking-wider text-slate-700">Recent route manifests</p>
          <div className="mt-3 grid gap-2 lg:grid-cols-2">
            {routeManifests.slice(0, 6).map((manifest) => (
              <div key={manifest.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 p-3">
                <div>
                  <p className="text-xs font-bold text-slate-900">{manifest.manifestCode}</p>
                  <p className="mt-1 text-[10px] text-slate-500">
                    {manifest.status} · {manifest.stops?.length || 0} stops · {manifest.driver?.name || "Unassigned"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-[11px] font-bold text-slate-700"
                >
                  <Printer className="h-3 w-3" /> Print
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {(dispatchableOrders.length > 0 || selectedIds.size > 0) && (
        <div className="flex flex-col gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2 text-xs text-amber-950">
            <CheckSquare className="mt-0.5 h-4 w-4 shrink-0" />
            <p>Select order slips to print and attach outside each package. Dispatch only applies to selected orders that are ready.</p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setSlipOrders(orders.filter(({ assignmentId }) => selectedIds.has(assignmentId)))}
              disabled={!selectedIds.size}
              className="inline-flex items-center gap-2 rounded-xl border border-[#171717] bg-white px-4 py-2.5 text-xs font-bold text-[#171717] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Printer className="h-3.5 w-3.5" /> Print slips ({selectedIds.size})
            </button>
            {dispatchableOrders.length > 0 && (
              <button
                type="button"
                onClick={handleBulkDispatch}
                disabled={!selectedDispatchableCount || dispatching}
                className="shrink-0 rounded-xl bg-[#171717] px-4 py-2.5 text-xs font-bold text-white hover:bg-[#262626] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {dispatching ? "Dispatching orders..." : `Dispatch selected (${selectedDispatchableCount})`}
              </button>
            )}
          </div>
        </div>
      )}

      {batchResults.some((result) => !result.success) && (
        <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
          <p className="font-bold">Some orders need attention:</p>
          <ul className="mt-1 list-inside list-disc space-y-1">
            {batchResults.filter((result) => !result.success).map((result) => (
              <li key={result.assignmentId}>
                {String(result.orderId || result.assignmentId).slice(0, 12)} — {result.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Orders List */}
      {loading ? (
        <div className="bg-[#ffffff] border border-[#dedbd3] rounded-2xl p-8 text-center text-xs text-[#575757]">
          Loading self-delivery orders...
        </div>
      ) : !filteredOrders.length ? (
        <div className="bg-[#ffffff] border border-[#dedbd3] rounded-2xl p-8 text-center text-xs text-[#575757]">
          No self-delivery orders found matching filter.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-[#dedbd3] bg-white shadow-sm">
          <table className="w-full min-w-[1120px] text-left text-xs">
            <thead className="bg-[#f8f7f4] text-[10px] uppercase tracking-wider text-[#575757]">
              <tr>
                <th className="w-10 px-3 py-3">
                  <input
                    type="checkbox"
                    aria-label="Select all visible orders"
                    checked={allVisibleSelected}
                    onChange={toggleSelectVisible}
                  />
                </th>
                <th className="px-4 py-3">Order / Products</th>
                <th className="px-4 py-3">Customer / Destination</th>
                <th className="px-4 py-3">Payment / COD</th>
                <th className="px-4 py-3">Delivery status</th>
                <th className="px-4 py-3">Created</th>
                <th className="px-4 py-3">Expected delivery charge income</th>
                <th className="px-4 py-3">Details</th>
                <th className="px-4 py-3">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#dedbd3]/70">
              {filteredOrders.map((orderRef) => {
                const currentStatus = String(orderRef.status || "").toLowerCase().replaceAll(" ", "_");
                const order = orderRef.order || {};
                const isUnpaidCod = String(order.paymentMethod || "COD").trim().toUpperCase() === "COD" && !order.payment;
                const displayAmount = isUnpaidCod ? order.codAmountDue : order.amount;
                const address = order.address || {};
                const deliveryInstruction = String(
                  address.deliveryInstruction ||
                  address.deliveryInstructions ||
                  address.instructions ||
                  address.orderNotes ||
                  ""
                ).trim();
                const items = Array.isArray(order.items) ? order.items : [];
                const firstImage = items.find((item) => item?.image)?.image;
                const image = Array.isArray(firstImage) ? firstImage[0] : firstImage;
                const canDispatch = DISPATCHABLE_STATUSES.has(currentStatus);
                const statusLabel = currentStatus === "on_hold"
                  ? "On hold"
                  : currentStatus.replaceAll("_", " ");

                return (
                  <tr key={orderRef.assignmentId} className="hover:bg-[#f8f7f4]/70">
                    <td className="px-3 py-3 align-top">
                      <input
                        type="checkbox"
                        aria-label={`Select slip for order ${orderRef.orderId}`}
                        checked={selectedIds.has(orderRef.assignmentId)}
                        onChange={() => toggleSelected(orderRef.assignmentId)}
                      />
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex min-w-64 items-start gap-3">
                        {image
                          ? <img src={image} alt="" className="h-11 w-11 shrink-0 rounded-lg border border-[#dedbd3] object-cover" />
                          : <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-[#f8f7f4] text-[#575757]"><Package className="h-5 w-5" /></div>}
                        <div>
                          <p className="font-bold text-[#171717]">
                            #{String(orderRef.orderId || "").slice(0, 12).toUpperCase()}
                          </p>
                          <p className="mt-1 max-w-xs text-[#575757]">
                            {items.map((item) =>
                              `${item.name || "Product"}${item.size || item.color ? ` (${item.size || "One size"}/${item.color || "Default"})` : ""} ×${item.quantity || 1}`
                            ).join(", ") || "Order items unavailable"}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-[#171717]">{getCustomerName(address)}</p>
                      <p className="mt-1 text-[#575757]">{address.phone || "No phone"}</p>
                      <p className="mt-1 max-w-xs text-[#575757]">
                        {[address.street, address.city, address.district, address.province].filter(Boolean).join(", ") || "No destination"}
                      </p>
                      {deliveryInstruction && (
                        <div className="mt-2 max-w-xs rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-amber-950" role="note">
                          <p className="text-[10px] font-extrabold uppercase tracking-wide">Customer delivery instructions</p>
                          <p className="mt-1 whitespace-pre-wrap break-words text-xs font-semibold">{deliveryInstruction}</p>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`rounded-full px-2 py-1 text-[10px] font-bold ${order.payment ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-800"}`}>
                        {order.payment ? "Paid" : String(order.paymentMethod || "COD").toUpperCase() === "COD" ? "COD due" : `Unpaid · ${order.paymentMethod || "Unknown"}`}
                      </span>
                      <p className="mt-1 font-semibold text-[#171717]">
                        {displayAmount != null && Number.isFinite(Number(displayAmount))
                          ? `${currency}${Number(displayAmount).toLocaleString()}`
                          : "COD amount unavailable"}
                      </p>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`whitespace-nowrap rounded-full px-2 py-1 text-[10px] font-bold capitalize ${
                        currentStatus === "delivered" ? "bg-emerald-50 text-emerald-700" :
                          currentStatus === "on_hold" ? "bg-amber-50 text-amber-800" :
                            currentStatus === "dispatched" || currentStatus === "on_the_way" ? "bg-sky-50 text-sky-800" :
                              currentStatus === "returned" ? "bg-rose-50 text-rose-700" : "bg-[#f1f0ec] text-[#575757]"
                      }`}>
                        {statusLabel}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-[#575757]">
                      <span className="inline-flex items-center gap-1">
                        <Clock3 className="h-3 w-3" />
                        {formatDate(order.date || orderRef.assignedAt)}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 font-semibold text-emerald-800">
                      {currency}{Number(orderRef.expectedDeliveryCharge || 0).toLocaleString()}
                    </td>
                    <td className="px-4 py-3">
                      <Link to={`/orders/${orderRef.assignmentId}`} className="inline-flex items-center gap-1 font-bold text-[#171717] hover:text-[#575757]">
                        Open <ExternalLink className="h-3 w-3" />
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      {canDispatch && (
                        <button
                          type="button"
                          onClick={() => handleStatusUpdate(orderRef, "Dispatched")}
                          disabled={updatingId === orderRef.assignmentId || dispatching}
                          className="whitespace-nowrap rounded-lg bg-[#171717] px-3 py-2 text-[10px] font-bold text-white hover:bg-[#262626] disabled:opacity-50"
                        >
                          {updatingId === orderRef.assignmentId ? "Updating..." : "Mark dispatched"}
                        </button>
                      )}
                      {(currentStatus === "dispatched" || currentStatus === "partially_delivered") && (
                        <button
                          type="button"
                          onClick={() => handleStatusUpdate(orderRef, "On the Way")}
                          disabled={updatingId === orderRef.assignmentId || dispatching}
                          className="whitespace-nowrap rounded-lg bg-amber-600 px-3 py-2 text-[10px] font-bold text-white hover:bg-amber-700 disabled:opacity-50"
                        >
                          {updatingId === orderRef.assignmentId ? "Updating..." : "Mark on the way"}
                        </button>
                      )}
                      {(currentStatus === "on_the_way" || currentStatus === "customer_not_found" || currentStatus === "undelivered") && (
                        <button
                          type="button"
                          onClick={() => handleDeliveryStart(orderRef)}
                          disabled={updatingId === orderRef.assignmentId || dispatching}
                          className="whitespace-nowrap rounded-lg bg-emerald-700 px-3 py-2 text-[10px] font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                        >
                          {updatingId === orderRef.assignmentId ? "Requesting..." : "Mark delivered & collect"}
                        </button>
                      )}
                      {currentStatus === "partially_delivered" && (
                        <span className="font-bold text-amber-700">Partial delivery recorded</span>
                      )}
                      {currentStatus === "delivered" && <span className="font-bold text-emerald-700">Delivered</span>}
                      {currentStatus === "returned" && <span className="font-bold text-rose-700">Returned</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!loading && pagination?.pages > 1 && (
        <div className="flex items-center justify-between gap-3 text-xs text-[#575757]">
          <span>
            Page {pagination.page} of {pagination.pages} · {pagination.total} orders
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((current) => Math.max(1, current - 1))}
              className="rounded-lg border border-[#dedbd3] bg-white px-3 py-2 font-semibold disabled:opacity-50"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={page >= pagination.pages}
              onClick={() => setPage((current) => Math.min(pagination.pages, current + 1))}
              className="rounded-lg border border-[#dedbd3] bg-white px-3 py-2 font-semibold disabled:opacity-50"
            >
              Next
            </button>
          </div>
        </div>
      )}
        </>
      )}

      {/* Customer Return QA Modal */}
      {!isExchangeDashboard && slipOrders.length > 0 && (
        <DistributorCourierSlip orders={slipOrders} onClose={() => setSlipOrders([])} />
      )}

      {!isExchangeDashboard && deliveryOtpOrder && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-3 sm:items-center sm:p-4">
          <form
            onSubmit={handleDeliveryConfirmationSubmit}
            className="my-auto w-full max-w-md space-y-4 rounded-2xl border border-[#dedbd3] bg-white p-4 shadow-2xl sm:p-6"
          >
            <div>
              <h2 className="text-base font-bold text-[#171717]">
                {deliveryIsCod
                  ? deliveryOtpIssued
                    ? deliveryOtpRequired ? "Verify customer COD delivery attempt" : "Confirm customer COD collection"
                    : "Review COD delivery attempt"
                  : "Confirm delivered items"}
              </h2>
              <p className="mt-1 text-xs leading-5 text-[#575757]">
                {deliveryIsCod
                  ? !deliveryOtpIssued
                    ? "Select the quantities to deliver. The next step calculates the COD amount and requests customer verification if enabled."
                    : deliveryOtpRequired
                    ? "A one-time code was queued for SMS. Ask the customer to read it to you only at handoff."
                    : "SMS verification is disabled. Confirm only after handing over the selected items and collecting the amount below."
                  : "Enter only the quantities physically handed to the customer. Remaining units stay open for another attempt."}
                {deliveryIsCod && deliveryOtpIssued && (
                  <> Collect {currency}{Number(deliveryCollectionAmount || 0).toLocaleString()} for this attempt.</>
                )}
              </p>
            </div>
            <div className="max-h-64 space-y-2 overflow-y-auto rounded-lg border border-[#dedbd3] p-3">
              {deliveryItemsDraft.map((item, index) => (
                <div key={`${item.productId}-${item.size}-${item.color}`} className="grid grid-cols-[1fr_5rem] items-center gap-3 text-xs">
                  <div className="min-w-0">
                    <p className="truncate font-semibold text-[#171717]">{item.name}</p>
                    <p className="text-[#686868]">{item.size} / {item.color} · {item.availableQuantity} remaining</p>
                  </div>
                  <input
                    type="number"
                    min="0"
                    max={item.availableQuantity}
                    step="1"
                    value={item.quantity}
                    disabled={deliveryIsCod && deliveryOtpIssued}
                    aria-label={`Delivered quantity for ${item.name}`}
                    onChange={(event) => {
                      const value = Number(event.target.value);
                      setDeliveryItemsDraft((current) => current.map((entry, entryIndex) =>
                        entryIndex === index
                          ? { ...entry, quantity: Number.isSafeInteger(value) ? Math.min(item.availableQuantity, Math.max(0, value)) : 0 }
                          : entry));
                    }}
                    className="w-full rounded-lg border border-[#dedbd3] px-2 py-2 text-center"
                  />
                </div>
              ))}
            </div>
            {deliveryIsCod && deliveryOtpIssued && deliveryOtpRequired ? (
              <div>
                <label htmlFor="delivery-otp-code" className="mb-1 block text-xs font-bold text-[#171717]">
                  Customer verification code
                </label>
                <OtpInput
                  id="delivery-otp-code"
                  label="Customer verification code"
                  value={deliveryOtpCode}
                  onChange={setDeliveryOtpCode}
                  length={6}
                  theme="light"
                  autoFocus
                />
              </div>
            ) : deliveryIsCod && deliveryOtpIssued ? (
              <label className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-950">
                <input
                  type="checkbox"
                  checked={deliveryCollectionConfirmed}
                  onChange={(event) => setDeliveryCollectionConfirmed(event.target.checked)}
                  className="mt-1"
                />
                <span>I confirm that I handed over the selected items and collected the attempt COD amount shown above.</span>
              </label>
            ) : null}
            {deliveryIsCod && deliveryOtpIssued ? (
            <div>
              <label htmlFor="delivery-payment-method" className="mb-1 block text-xs font-bold text-[#171717]">
                Customer payment method
              </label>
              <select
                id="delivery-payment-method"
                value={deliveryPaymentMethod}
                onChange={(event) => setDeliveryPaymentMethod(event.target.value)}
                className="w-full rounded-lg border border-[#dedbd3] bg-white px-3 py-2 text-xs"
              >
                <option value="CASH">Cash</option>
              </select>
            </div>
            ) : null}
            <div className="flex justify-end gap-2 border-t border-[#dedbd3] pt-3">
              <button
                type="button"
                onClick={() => {
                  setDeliveryOtpOrder(null);
                  setDeliveryOtpCode("");
                  setDeliveryCollectionConfirmed(false);
                  setDeliveryOtpIssued(false);
                  setDeliveryItemsDraft([]);
                  setDeliveryAttemptKey("");
                }}
                disabled={updatingId === deliveryOtpOrder.assignmentId}
                className="rounded-lg border border-[#dedbd3] px-3 py-2 text-xs font-semibold text-[#575757] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={updatingId === deliveryOtpOrder.assignmentId || (
                  deliveryIsCod && deliveryOtpIssued && (deliveryOtpRequired ? deliveryOtpCode.length !== 6 : !deliveryCollectionConfirmed)
                )}
                className="rounded-lg bg-emerald-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
              >
                {updatingId === deliveryOtpOrder.assignmentId
                  ? "Confirming..."
                  : deliveryIsCod
                    ? deliveryOtpIssued
                      ? deliveryOtpRequired ? "Verify & confirm attempt" : "Confirm collection & delivery"
                      : "Prepare COD for attempt"
                    : "Confirm delivered quantities"}
              </button>
            </div>
          </form>
        </div>
      )}

      {isExchangeDashboard && exchangeToInspect && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form onSubmit={submitExchangeInspection} className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-2xl bg-white p-5 shadow-2xl space-y-4">
            <div>
              <h2 className="text-base font-bold text-[#171717]">Receive and inspect original exchange item</h2>
              <p className="mt-1 text-xs text-[#575757]">The scanned replacement has been delivered. Scan each original item returned by the customer and classify it as restockable or damaged.</p>
            </div>
            <OrderBoundScanPanel
              key={`EXCHANGE_RETURN:${exchangeToInspect.id}`}
              contextType="EXCHANGE_RETURN"
              contextId={exchangeToInspect.id}
              conditionRequired
              onProgress={handleExchangeReturnScanProgress}
            />
            <div className="space-y-2">
              {exchangeInspectionItems.map((item) => (
                <div key={`${item.productId}-${item.size}-${item.color}`} className="flex items-center justify-between gap-3 rounded-xl border border-[#dedbd3] p-3 text-xs">
                  <span className="font-semibold text-[#171717]">{item.quantity} × {item.name} ({item.size}/{item.color})</span>
                  <span className={`font-bold ${item.condition === "GOOD" ? "text-emerald-700" : "text-rose-700"}`}>{item.condition === "GOOD" ? "Restockable · return to stock" : "Damaged · record discrepancy"}</span>
                </div>
              ))}
            </div>
            <textarea
              value={exchangeInspectionNotes}
              onChange={(event) => setExchangeInspectionNotes(event.target.value)}
              placeholder="Inspection notes (required for damaged items)"
              className="min-h-20 w-full rounded-lg border border-[#dedbd3] p-3 text-xs focus:outline-none focus:border-[#171717]"
            />
            <div className="flex justify-end gap-2 border-t border-[#dedbd3] pt-3">
              <button type="button" onClick={() => setExchangeToInspect(null)} className="rounded-lg border border-[#dedbd3] px-3 py-2 text-xs text-[#575757]">Cancel</button>
              <button type="submit" disabled={submittingExchange || !scanProgressByContext[`EXCHANGE_RETURN:${exchangeToInspect.id}`]?.complete} className="rounded-lg bg-indigo-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">
                {submittingExchange ? "Processing..." : "Confirm receipt & inspection"}
              </button>
            </div>
          </form>
        </div>
      )}

      {isExchangeDashboard && exchangePaymentToSubmit && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form onSubmit={submitExchangePaymentEvidence} className="w-full max-w-lg rounded-2xl bg-white p-5 shadow-2xl space-y-4">
            <div>
              <h2 className="text-base font-bold text-[#171717]">
                {exchangePaymentToSubmit.deliveryRoute === "NCM" ? "Record NCM exchange payment" : "Record self-delivery exchange payment"}
              </h2>
              <p className="mt-1 text-xs text-[#575757]">
                {getExchangeSettlementAmount(exchangePaymentToSubmit) > 0
                  ? "Record the net exchange amount received from the customer, including the exchange charge."
                  : "Record the net exchange refund paid to the customer after applying the exchange charge."}
                {" "}The screenshot is stored securely for Admin verification.
              </p>
            </div>
            <label className="block text-xs font-semibold text-[#575757]">
              Amount
              <input value={exchangePaymentForm.amount} readOnly className="mt-1 w-full rounded-lg border border-[#dedbd3] bg-[#f8f7f4] p-2 text-xs font-semibold" />
            </label>
            <label className="block text-xs font-semibold text-[#575757]">
              Payment method
              <select value={exchangePaymentForm.paymentMethod} onChange={(event) => setExchangePaymentForm((current) => ({ ...current, paymentMethod: event.target.value }))} className="mt-1 w-full rounded-lg border border-[#dedbd3] bg-white p-2 text-xs">
                <option value="MOBILE_WALLET">Mobile wallet</option>
                <option value="BANK_TRANSFER">Bank transfer</option>
                <option value="CARD">Card</option>
                <option value="CASH">Cash</option>
              </select>
            </label>
            {exchangePaymentForm.paymentMethod !== "CASH" && (
              <label className="block text-xs font-semibold text-[#575757]">
                Transaction reference
                <input required value={exchangePaymentForm.externalReference} onChange={(event) => setExchangePaymentForm((current) => ({ ...current, externalReference: event.target.value }))} className="mt-1 w-full rounded-lg border border-[#dedbd3] p-2 text-xs" />
              </label>
            )}
            <label className="block text-xs font-semibold text-[#575757]">
              Payment screenshot (JPG/PNG)
              <input required type="file" accept="image/jpeg,.jfif,image/png,image/avif,.avif" onChange={(event) => setExchangePaymentForm((current) => ({ ...current, evidenceFile: event.target.files?.[0] || null }))} className="mt-1 block w-full text-xs" />
            </label>
            <div className="flex justify-end gap-2 border-t border-[#dedbd3] pt-3">
              <button type="button" onClick={() => setExchangePaymentToSubmit(null)} className="rounded-lg border border-[#dedbd3] px-3 py-2 text-xs text-[#575757]">Cancel</button>
              <button type="submit" disabled={submittingExchangePayment} className="rounded-lg bg-amber-800 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">
                {submittingExchangePayment ? "Submitting..." : "Submit for Admin verification"}
              </button>
            </div>
          </form>
        </div>
      )}

      {isExchangeDashboard && returnOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/40 p-2 backdrop-blur-xs sm:p-4">
          <div className="my-auto flex max-h-[calc(100dvh-1rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-[#dedbd3] bg-[#ffffff] shadow-xl animate-in fade-in zoom-in-95 duration-150 sm:max-h-[calc(100dvh-2rem)]">
            <div className="flex shrink-0 items-center justify-between border-b border-[#dedbd3] bg-[#f8f7f4] px-4 py-4 sm:px-6">
              <div className="flex items-center gap-2">
                <RotateCcw className="w-4 h-4 text-[#171717]" />
                <h3 className="text-sm font-bold text-[#171717]">
                  Process Customer Return QA (Order #{returnOrder.orderId?.slice(0, 8)})
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setReturnOrder(null);
                }}
                className="text-[#575757] p-1"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleReturnSubmit} className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-4 text-xs sm:p-6">
              <div>
                <label className="block font-bold text-[#171717] mb-1">Return Reason</label>
                <input
                  type="text"
                  value={returnReason}
                  onChange={(e) => setReturnReason(e.target.value)}
                  placeholder="e.g., Customer requested size change / defective item"
                  className="w-full p-2 border border-[#dedbd3] rounded-lg focus:outline-none focus:border-[#171717]"
                  required
                />
              </div>

              <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-3">
                <p className="font-bold text-indigo-950">
                  Admin-approved customer refund: {currency}{Number(customerReturnRequests.find((request) => request.id === returnRequestId)?.approvedRefundAmount || 0).toFixed(2)}
                </p>
                {isHubSaleOrder(returnOrder.order) ? (
                  <p className="mt-2 text-[10px] leading-5 text-indigo-900">
                    You refund the customer directly. Once the return is accepted, the company reduces your hub-sale receivable and reverses all earnings on that sale. No separate reimbursement is posted.
                  </p>
                ) : (
                  <p className="mt-2 text-[10px] leading-5 text-indigo-900">
                    Refund payer: {customerReturnRequests.find((request) => request.id === returnRequestId)?.refundPayer === "DISTRIBUTOR" ? "you, the assigned distributor" : "Admin"}. Admin locked the payer when approving this return. A refund amount change must be requested and approved before payment.
                    </p>
                )}
              </div>

              <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3">
                <OrderBoundScanPanel
                  key={`CUSTOMER_RETURN:${returnRequestId}`}
                  contextType="CUSTOMER_RETURN"
                  contextId={returnRequestId}
                  conditionRequired
                  onProgress={handleReturnScanProgress}
                />
              </div>

              <div>
                <label className="block font-bold text-[#171717] mb-1.5">Inspected Return Items &amp; QA Condition</label>
                <div className="space-y-2 max-h-48 overflow-y-auto">
                  {returnItems.map((item, idx) => (
                    <div key={idx} className="p-2.5 bg-[#f8f7f4] rounded-xl border border-[#dedbd3] space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-[#171717]">
                          {item.name} ({item.size}/{item.color})
                        </span>
                        <span className="text-[11px] text-[#575757]">
                          {item.condition === "GOOD" ? "Good / restock" : "Damaged / quarantine"} · Scanned: {item.quantity}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {returnItems.some((i) => i.condition === "DAMAGED" && Number(i.quantity) > 0) && (
                <div className="space-y-2">
                  <div>
                    <label className="block font-bold text-rose-600 mb-1">Damage Classification</label>
                    <select
                      value={damageType}
                      onChange={(e) => setDamageType(e.target.value)}
                      className="w-full p-2 border border-[#dedbd3] rounded-lg bg-[#ffffff]"
                    >
                      <option value="DELIVERY_DAMAGE">Delivery Transit Damage</option>
                      <option value="STITCH_DAMAGE">Stitching / Manufacturing Flaw</option>
                      <option value="OTHER_DAMAGE">Other Damage</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-bold text-[#171717] mb-1">Damage Description</label>
                    <input
                      type="text"
                      value={damageNotes}
                      onChange={(e) => setDamageNotes(e.target.value)}
                      placeholder="e.g., Torn seams near collar"
                      className="w-full p-2 border border-[#dedbd3] rounded-lg focus:outline-none focus:border-[#171717]"
                    />
                  </div>
                </div>
              )}

              <label className="block">
                <span className="mb-1 block font-bold text-[#171717]">Returned goods photo (JPG or PNG, max 8 MB)</span>
                <input
                  type="file"
                  accept=".jpg,.jpeg,.jfif,.png,.avif,image/jpeg,image/png,image/avif"
                  onChange={(event) => setReturnEvidenceFile(event.target.files?.[0] || null)}
                  required
                  className="w-full rounded-lg border border-[#dedbd3] p-2 file:mr-3 file:rounded-md file:border-0 file:bg-[#f1f0ec] file:px-3 file:py-1.5 file:text-[10px] file:font-semibold"
                />
                <span className="mt-1 block text-[10px] text-[#575757]">Capture the returned item and its condition for Admin review.</span>
              </label>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#dedbd3]">
                <button
                  type="button"
                  onClick={() => {
                    setReturnOrder(null);
                    setReturnEvidenceFile(null);
                  }}
                  className="px-3.5 py-1.5 border border-[#dedbd3] rounded-lg text-[#575757]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingReturn || !scanProgressByContext[`CUSTOMER_RETURN:${returnRequestId}`]?.complete}
                  className="px-4 py-1.5 bg-[#171717] text-white font-bold rounded-lg hover:bg-[#262626] transition-colors disabled:opacity-50"
                >
                  {submittingReturn ? "Processing..." : "Process Return & Restock"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

    </div>
  );
};

export default DistributorSelfDelivery;
