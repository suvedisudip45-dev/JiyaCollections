import React, { useEffect, useState, useCallback } from "react";
import { Link } from "react-router-dom";
import axios from "axios";
import { toast } from "react-toastify";
import {
  Package,
  CheckCircle,
  Search,
  ArrowRight,
  AlertCircle,
  RefreshCw,
  Printer,
  MapPin,
  Phone,
  Layers,
  ShieldCheck,
  ChevronRight,
} from "lucide-react";
import { useManufacturer } from "../context/ManufacturerContext";
import StatusBadge from "../components/StatusBadge";
import ShippingLabelModal from "../components/ShippingLabelModal";
import OrderReportModal from "../components/OrderReportModal";
import Pagination from "../components/Pagination";

const Orders = () => {
  const { token, backendUrl, currency, setStats, distributor, platformFeatures } = useManufacturer();
  const loyaltyEnabled = Boolean(platformFeatures?.loyaltyEnabled);
  const marketingCardsEnabled = Boolean(platformFeatures?.marketingCardsEnabled);
  const lettersEnabled = Boolean(platformFeatures?.lettersEnabled);
  const [assignments, setAssignments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState("all");
  const [searchTerm, setSearchTerm] = useState("");
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState(null);


  const distributorPickupReadiness = (() => {
    const branch = (distributor?.ncmPickupBranch || "").trim();
    const pickupAddress = (distributor?.pickupAddress || "").trim();
    const pickupContactName = (distributor?.pickupContactName || "").trim();
    const pickupContactPhone = (distributor?.pickupContactPhone || "").trim();
    const pickupWindow = (distributor?.pickupWindow || "").trim();

    const missingFields = [];
    if (!branch) missingFields.push("NCM pickup branch assignment");
    if (!pickupAddress) missingFields.push("pickup address");
    if (!pickupContactName) missingFields.push("contact name");
    if (!pickupContactPhone) missingFields.push("contact phone");
    if (!pickupWindow) missingFields.push("pickup window");

    return {
      isReady: !missingFields.length,
      missingFields,
      branch,
    };
  })();

  // Reject Modal State
  const [rejectModalOpen, setRejectModalOpen] = useState(false);
  const [selectedAssignmentId, setSelectedAssignmentId] = useState(null);
  const [rejectReason, setRejectReason] = useState("");

  // Shipping Label Print State
  const [printOrdersList, setPrintOrdersList] = useState(null);
  const [reportOrders, setReportOrders] = useState(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [selectedOrderIds, setSelectedOrderIds] = useState(new Set());

  const fetchOrders = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const res = await axios.get(`${backendUrl}/api/order-assignment/my?page=${page}&limit=10`, {
        headers: { token },
      });
      if (res.data.success) {
        const list = res.data.assignments || [];
        setAssignments(list);
        setPagination(res.data.pagination || null);
        const pending = list.filter((a) => a.status === "assigned").length;
        const accepted = list.filter((a) => a.status === "accepted").length;
        const preparing = list.filter((a) => ["preparing", "quality_check", "letter_ready", "checklist_complete"].includes(a.status)).length;
        const packed = list.filter((a) => ["packed", "package_details_complete"].includes(a.status)).length;
        const ready = list.filter((a) => a.status === "ready_for_pickup").length;
        const delivered = list.filter((a) => a.status === "delivered").length;

        setStats({
          pending,
          accepted,
          preparing,
          packed,
          ready,
          delivered,
          total: list.length,
          active: accepted + preparing + packed + ready,
        });
      } else {
        setAssignments([]);
        setPagination(null);
        setStats({ pending: 0, accepted: 0, preparing: 0, packed: 0, ready: 0, delivered: 0, total: 0, active: 0 });
        toast.error(res.data.message || "Failed to load orders");
      }
    } catch (err) {
      setAssignments([]);
      setPagination(null);
      setStats({ pending: 0, accepted: 0, preparing: 0, packed: 0, ready: 0, delivered: 0, total: 0, active: 0 });
      toast.error(err.response?.data?.message || "Failed to load orders");
    } finally {
      setLoading(false);
    }
  }, [token, backendUrl, setStats, page]);

  useEffect(() => {
    fetchOrders();
    const interval = setInterval(() => fetchOrders(), 15000);
    return () => clearInterval(interval);
  }, [fetchOrders]);

  const handlePageChange = (nextPage) => setPage(nextPage);

  const handleOpenOrderReport = async () => {
    if (!token) return;
    setLoadingReport(true);
    try {
      const assignmentsForReport = [];
      let totalPages = 1;
      for (let requestedPage = 1; requestedPage <= totalPages; requestedPage += 1) {
        const response = await axios.get(`${backendUrl}/api/order-assignment/my`, {
          headers: { token },
          params: { page: requestedPage, limit: 50 },
        });
        if (!response.data.success) {
          throw new Error(response.data.message || "Could not load orders for the report.");
        }
        assignmentsForReport.push(...(response.data.assignments || []));
        totalPages = Math.max(1, Number(response.data.pagination?.totalPages) || 1);
      }

      const productionStatuses = ["accepted", "preparing", "quality_check", "letter_ready", "checklist_complete"];
      const readyStatuses = ["packed", "package_details_complete", "ready_for_pickup"];
      const completedStatuses = ["picked_up", "in_transit", "arrived_at_destination", "out_for_delivery", "delivered"];
      const rejectedStatuses = ["rejected", "cancelled"];
      const query = searchTerm.toLowerCase();
      const reportRows = assignmentsForReport.filter((item) => {
        if (activeTab === "pending" && item.status !== "assigned") return false;
        if (activeTab === "delivery_queue" && item.status !== "on_hold") return false;
        if (activeTab === "production" && !productionStatuses.includes(item.status)) return false;
        if (activeTab === "ready" && !readyStatuses.includes(item.status)) return false;
        if (activeTab === "completed" && !completedStatuses.includes(item.status)) return false;
        if (activeTab === "rejected" && !rejectedStatuses.includes(item.status)) return false;
        if (query) {
          const order = item.order || {};
          const address = order.address || {};
          const orderId = (order.id || item.orderId || "").toLowerCase();
          const name = (address.name || address.firstName || "").toLowerCase();
          const phone = (address.phone || "").toLowerCase();
          const city = (address.city || "").toLowerCase();
          if (![orderId, name, phone, city].some((value) => value.includes(query))) return false;
        }
        return true;
      });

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

  const handleRejectSubmit = async (e) => {
    e.preventDefault();
    if (!selectedAssignmentId) return;
    try {
      const res = await axios.post(
        `${backendUrl}/api/order-assignment/reject/${selectedAssignmentId}`,
        { reason: rejectReason || "Out of capacity" },
        { headers: { token } }
      );

      if (res.data.success) {
        toast.info("Order declined. Auto-reallocating to next nearest hub.");
        setRejectModalOpen(false);
        setRejectReason("");
        setSelectedAssignmentId(null);
        fetchOrders();
      }
    } catch (err) {
      toast.error(err.response?.data?.message || "Failed to reject order");
    }
  };

  const toggleSelectOrder = (id) => {
    setSelectedOrderIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handlePrintSelected = () => {
    const selected = assignments
      .filter((a) => a.status !== "on_hold" && selectedOrderIds.has(a.id))
      .map((a) => a.order || { id: a.orderId });
    if (selected.length === 0) {
      toast.warning("Please select at least 1 order to print shipping labels.");
      return;
    }
    setPrintOrdersList(selected);
  };

  // Filter logic
  const hubAssignments = assignments;
  const filteredOrders = hubAssignments.filter((item) => {
    // 1. Tab filter
    if (activeTab === "pending" && item.status !== "assigned") return false;
    if (activeTab === "delivery_queue" && item.status !== "on_hold") return false;
    if (
      activeTab === "production" &&
      !["accepted", "preparing", "quality_check", "letter_ready", "checklist_complete"].includes(item.status)
    )
      return false;
    if (
      activeTab === "ready" &&
      !["packed", "package_details_complete", "ready_for_pickup"].includes(item.status)
    )
      return false;
    if (
      activeTab === "completed" &&
      item.status !== "picked_up" &&
      item.status !== "in_transit" &&
      item.status !== "arrived_at_destination" &&
      item.status !== "out_for_delivery" &&
      item.status !== "delivered"
    )
      return false;
    if (
      activeTab === "rejected" &&
      item.status !== "rejected" &&
      item.status !== "cancelled"
    )
      return false;

    // 2. Search term
    if (searchTerm) {
      const term = searchTerm.toLowerCase();
      const orderId = (item.order?.id || item.orderId || "").toLowerCase();
      const name = (item.order?.address?.name || item.order?.address?.firstName || "").toLowerCase();
      const phone = (item.order?.address?.phone || "").toLowerCase();
      const city = (item.order?.address?.city || "").toLowerCase();
      return orderId.includes(term) || name.includes(term) || phone.includes(term) || city.includes(term);
    }
    return true;
  });

  const tabCounts = {
    all: hubAssignments.length,
    pending: hubAssignments.filter((a) => a.status === "assigned").length,
    delivery_queue: hubAssignments.filter((a) => a.status === "on_hold").length,
    production: hubAssignments.filter((a) => ["accepted", "preparing", "quality_check", "letter_ready", "checklist_complete"].includes(a.status)).length,
    ready: hubAssignments.filter((a) => ["packed", "package_details_complete", "ready_for_pickup"].includes(a.status)).length,
    completed: hubAssignments.filter((a) => ["picked_up", "in_transit", "arrived_at_destination", "out_for_delivery", "delivered"].includes(a.status)).length,
    rejected: hubAssignments.filter((a) => ["rejected", "cancelled"].includes(a.status)).length,
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-black text-slate-900 flex items-center gap-2">
            <Package className="w-6 h-6 text-emerald-600" />
            Distributor Hub Orders
          </h1>
          <p className="text-xs text-slate-500 mt-1">
            Accept, pack, and dispatch customer orders assigned to your distributor hub. Print courier slips for delivery.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleOpenOrderReport}
            disabled={loadingReport}
            className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 shadow-xs hover:bg-slate-50 disabled:cursor-wait disabled:opacity-60"
          >
            <Printer className="h-3.5 w-3.5" />
            {loadingReport ? "Preparing..." : "Print Order Report"}
          </button>
          {selectedOrderIds.size > 0 && (
            <button
              onClick={handlePrintSelected}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-xs cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              Print Slips ({selectedOrderIds.size})
            </button>
          )}

          <button
            onClick={fetchOrders}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50 shadow-xs cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1 border-b border-slate-200">
        {[
          { id: "all", label: "All Assigned Orders", count: tabCounts.all },
          { id: "pending", label: "Pending Acceptance", count: tabCounts.pending, color: "text-rose-600" },
          { id: "delivery_queue", label: "Delivery Queue", count: tabCounts.delivery_queue },
          { id: "production", label: "Processing & QA", count: tabCounts.production },
          { id: "ready", label: "Packed & Ready for Courier", count: tabCounts.ready },
          { id: "completed", label: "Delivered / In Transit", count: tabCounts.completed },
          { id: "rejected", label: "Declined", count: tabCounts.rejected },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`flex items-center gap-2 px-3.5 py-2 text-xs font-bold border-b-2 whitespace-nowrap cursor-pointer transition-all ${
              activeTab === tab.id
                ? "border-emerald-600 text-emerald-800 bg-emerald-50/50 rounded-t-xl"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            <span>{tab.label}</span>
            <span
              className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono ${
                activeTab === tab.id
                  ? "bg-emerald-600 text-white"
                  : "bg-slate-100 text-slate-600"
              }`}
            >
              {tab.count}
            </span>
          </button>
        ))}
      </div>

      {/* Search Bar */}
      <div className="bg-white p-3 rounded-2xl border border-slate-200/80 shadow-xs">
        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            placeholder="Search by customer name, phone number, order ID, city..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-3 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:border-emerald-500"
          />
        </div>
      </div>

      {/* Orders List */}
      {loading ? (
        <div className="bg-white rounded-2xl border border-slate-200/80 p-12 text-center text-slate-400">
          <div className="w-6 h-6 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin mx-auto mb-2" />
          <p className="text-xs">Loading fulfillment pipeline...</p>
        </div>
      ) : filteredOrders.length === 0 ? (
        <div className="bg-white rounded-2xl border border-slate-200/80 p-12 text-center text-slate-400">
          <Package className="w-12 h-12 mx-auto mb-3 text-slate-300" />
          <p className="font-semibold text-slate-600 text-sm">No orders in this stage</p>
          <p className="text-xs text-slate-400 mt-1">
            New customer orders assigned to your distributor hub will appear here automatically.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-slate-200/80 bg-white shadow-xs">
          <table className="w-full min-w-[850px] text-left text-xs">
            <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-500">
              <tr>
                <th className="px-4 py-3">Order / Date</th>
                <th className="px-4 py-3">Customer / Destination</th>
                <th className="px-4 py-3">Products</th>
                <th className="px-4 py-3">Total</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
          {filteredOrders.map((item) => {
            const order = item.order || {};
            const items = Array.isArray(order.items) ? order.items : [];
            const address = order.address || {};
            const isSelected = selectedOrderIds.has(item.id);
            const isNewAssigned = item.status === "assigned";
            const isReadOnly = ["on_hold", "ready_for_pickup", "picked_up", "in_transit", "arrived_at_destination", "out_for_delivery", "delivered", "return_requested"].includes(String(item.status || "").toLowerCase()) ||
              Boolean(item.delivery?.ncmOrderId || item.delivery?.pickedUpAt || item.delivery?.deliveredAt);
            const pickupReadyForThisOrder = distributorPickupReadiness.isReady;
            const dispatchWarningText = distributorPickupReadiness.missingFields.length
              ? `Pickup blocked: ${distributorPickupReadiness.missingFields[0]} missing.`
              : "Dispatch ready: all required pickup details are complete.";
            const benefits = order.fulfillmentBenefits || {};
            const isExpanded = false;
            return (
              <React.Fragment key={item.id}>
              <tr className="hover:bg-slate-50/80">
                <td className="px-4 py-3">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => toggleSelectOrder(item.id)}
                    aria-label={`Select order ${order.id || item.orderId} for shipping label`}
                    className="mr-2"
                  />
                  <p className="font-mono font-bold text-slate-900">#{(order.id || item.orderId || "").slice(-8).toUpperCase()}</p>
                  <p className="mt-1 text-[10px] text-slate-500">{new Date(item.assignedAt || item.createdAt).toLocaleDateString()}</p>
                </td>
                <td className="px-4 py-3">
                  <p className="font-semibold text-slate-800">{address.name || `${address.firstName || ""} ${address.lastName || ""}`.trim() || "Customer"}</p>
                  <p className="mt-1 text-[10px] text-slate-500">{address.city || "Destination unavailable"}{address.state ? `, ${address.state}` : ""}</p>
                </td>
                <td className="px-4 py-3 text-slate-700">
                  {(items[0]?.name || "Product")}{items.length > 1 ? ` +${items.length - 1} more` : ""}
                  <span className="ml-1 text-[10px] text-slate-500">({items.reduce((sum, line) => sum + Number(line.quantity || 0), 0)} units)</span>
                </td>
                <td className="px-4 py-3 font-semibold">{currency}{order.amount || 0}</td>
                <td className="px-4 py-3"><StatusBadge status={item.status} deliveryStatus={item.delivery?.ncmStatus} /></td>
                <td className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => setPrintOrdersList([order])}
                    className="mr-2 rounded-lg border border-slate-200 px-2.5 py-1.5 font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    Slip
                  </button>
                  {item.status === "assigned" && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedAssignmentId(item.id);
                        setRejectModalOpen(true);
                      }}
                      className="mr-2 rounded-lg border border-rose-200 px-2.5 py-1.5 font-semibold text-rose-700 hover:bg-rose-50"
                    >
                      Reject
                    </button>
                  )}
                  <Link
                    to={`/orders/${item.id}`}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-3 py-1.5 font-bold text-white hover:bg-emerald-800"
                  >
                    {isReadOnly ? "View Details" : "View / Proceed"}
                  </Link>
                </td>
              </tr>
              {isExpanded && (
                <tr>
                  <td colSpan={6} className="bg-slate-50/70 p-4">
                    <div className="rounded-xl border border-slate-200 bg-white shadow-xs">
                      <div className="p-5 grid grid-cols-1 md:grid-cols-12 gap-5 text-xs">
                        <div className="md:col-span-5 space-y-2.5 border-b md:border-b-0 md:border-r border-slate-100 pb-4 md:pb-0 md:pr-4">
                    <div className="flex items-center gap-1.5 text-slate-400 uppercase text-[10px] font-bold tracking-wider">
                      <Layers className="w-3.5 h-3.5 text-emerald-600" />
                      <span>Garment Varieties to Produce ({items.length})</span>
                    </div>

                    <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                      {items.map((it, idx) => (
                        <div
                          key={idx}
                          className="flex items-center justify-between p-2 rounded-xl bg-slate-50 border border-slate-100"
                        >
                          <div className="flex items-center gap-2.5">
                            {it.image && it.image[0] ? (
                              <img
                                src={it.image[0]}
                                alt={it.name}
                                className="w-10 h-10 object-cover rounded-lg border border-slate-200"
                              />
                            ) : (
                              <div className="w-10 h-10 bg-slate-200 rounded-lg flex items-center justify-center text-slate-400">
                                <Package className="w-5 h-5" />
                              </div>
                            )}
                            <div>
                              <p className="font-bold text-slate-900 line-clamp-1">{it.name}</p>
                              <div className="flex items-center gap-1.5 mt-0.5">
                                <span className="bg-white border border-slate-200 px-1.5 py-0.2 rounded font-bold text-slate-800 text-[10px]">
                                  Size: {it.size || "Standard"}
                                </span>
                                {it.color && it.color !== "Standard" && (
                                  <span className="bg-white border border-slate-200 px-1.5 py-0.2 rounded text-slate-600 text-[10px]">
                                    Color: {it.color}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="text-right whitespace-nowrap">
                            <span className="font-black text-slate-900 text-sm">
                              ×{it.quantity}
                            </span>
                            <p className="text-[10px] text-slate-400">
                              {currency}{it.price} each
                            </p>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Column 2: Customer Address & Destination (4 cols) */}
                  <div className="md:col-span-4 space-y-2 border-b md:border-b-0 md:border-r border-slate-100 pb-4 md:pb-0 md:pr-4">
                    <div className="flex items-center gap-1.5 text-slate-400 uppercase text-[10px] font-bold tracking-wider">
                      <MapPin className="w-3.5 h-3.5 text-indigo-600" />
                      <span>Destination &amp; Customer</span>
                    </div>

                    <div className="space-y-1 text-slate-700">
                      <p className="font-bold text-slate-900 text-sm">
                        {address.name || `${address.firstName || ""} ${address.lastName || ""}`.trim() || "Customer"}
                      </p>
                      <p className="font-mono font-bold text-indigo-700 flex items-center gap-1">
                        <Phone className="w-3 h-3" /> {address.phone || "No phone provided"}
                      </p>
                      <p className="text-slate-600 font-medium">{address.street || "Direct delivery"}</p>

                      {address.landmark && (
                        <div className="p-1.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-900 text-[11px] font-medium">
                            <strong>Landmark:</strong> {address.landmark}
                        </div>
                      )}

                      <p className="text-slate-700 font-bold">
                        {address.city}, {address.state || "Nepal"}
                      </p>
                    </div>

                    {/* Payment Snapshot */}
                    <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-[11px]">
                      <span className="text-slate-500">COD / Total:</span>
                      <span className="font-bold text-slate-900">
                        {currency}{order.amount || 0} ({order.payment ? "PAID" : "Collect Cash"})
                      </span>
                    </div>
                  </div>

                  {/* Column 3: Production Action Stepper (3 cols) */}
                  <div className="md:col-span-3 flex flex-col justify-between space-y-3">
                    <div className="space-y-2">
                      {loyaltyEnabled && (benefits.loyaltyTier !== "Standard customer" || benefits.totalDiscount > 0 || benefits.giftDescription || benefits.handwrittenCard || benefits.customPerk) && (
                        <div className="rounded-xl border border-teal-200 bg-teal-50/60 p-2.5 space-y-1.5">
                          <p className="text-[10px] font-bold uppercase tracking-wider text-teal-800">Customer benefits</p>
                          <p className="text-[11px] font-bold text-slate-900">{benefits.loyaltyTier}</p>
                          {benefits.totalDiscount > 0 && <p className="text-[10px] text-teal-800">Discount applied: {currency}{benefits.totalDiscount.toLocaleString()}</p>}
                          {benefits.giftDescription && <p className="text-[10px] text-slate-700">Gift: {benefits.giftDescription}</p>}
                          {lettersEnabled && benefits.handwrittenCard && <p className="text-[10px] font-semibold text-amber-800">Include handwritten thank-you card</p>}
                          {benefits.customPerk && <p className="text-[10px] text-slate-700">{benefits.customPerk}</p>}
                        </div>
                      )}

                      {(() => {
                        let parsedChecklist = null;
                        try {
                          if (item.notes) {
                            const parsed = JSON.parse(item.notes);
                            parsedChecklist = parsed?.packagingChecklist || null;
                          }
                        } catch {}

                        if (!parsedChecklist) return null;

                        return (
                          <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-2 text-[10px] space-y-1">
                            <div className="flex items-center gap-1 font-bold text-emerald-800">
                              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                              <span>Packaging Checklist Verified</span>
                            </div>
                            <div className="flex flex-wrap gap-1 text-[10px] text-slate-700">
                              {loyaltyEnabled && parsedChecklist.loyaltyGift && <span className="bg-white px-1.5 py-0.5 rounded border border-emerald-100">🎁 Loyalty Gift</span>}
                              {lettersEnabled && parsedChecklist.thankYouLetter && <span className="bg-white px-1.5 py-0.5 rounded border border-emerald-100">✍️ Thank-You Letter</span>}
                              {lettersEnabled && parsedChecklist.additionalLetter && <span className="bg-white px-1.5 py-0.5 rounded border border-emerald-100">📄 Additional Letter</span>}
                              {marketingCardsEnabled && parsedChecklist.marketingCard && (
                                <span className="bg-amber-100/70 px-1.5 py-0.5 rounded border border-amber-200 text-amber-900 font-semibold">
                                  💳 Partner Card: {parsedChecklist.marketingCardId || "Enclosed"}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })()}

                      <span className="text-slate-400 uppercase text-[10px] font-bold tracking-wider block">
                        Fulfillment Stage Action
                      </span>

                      {item.status === "packed" && (
                        <div
                          className={`rounded-xl border p-2 text-[10px] font-semibold ${
                            pickupReadyForThisOrder
                              ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                              : "border-amber-200 bg-amber-50 text-amber-800"
                          }`}
                        >
                          <div className="flex items-center gap-1.5">
                            {pickupReadyForThisOrder ? (
                              <CheckCircle className="w-3.5 h-3.5" />
                            ) : (
                              <AlertCircle className="w-3.5 h-3.5" />
                            )}
                            <span>{dispatchWarningText}</span>
                          </div>
                        </div>
                      )}

                      {/* The detail page is the only place where fulfillment can advance. */}
                      {!['ready_for_pickup', 'picked_up', 'in_transit', 'arrived_at_destination', 'out_for_delivery', 'delivered'].includes(item.status) && (
                        <Link
                          to={`/orders/${item.id}`}
                          className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs shadow-xs cursor-pointer transition-colors flex items-center justify-center gap-1.5"
                        >
                          <ArrowRight className="w-4 h-4" />
                          <span>Open fulfillment workflow</span>
                        </Link>
                      )}

                      {item.status === "ready_for_pickup" && (
                        <div className="space-y-2">
                          <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-xl text-amber-800 text-[11px] font-semibold text-center">
                            Awaiting Delivery Fleet Pickup
                          </div>
                          <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-600 text-[11px] text-center">
                            Delivery progress will update automatically from Nepal Can Move.
                          </div>
                        </div>
                      )}

                      {["picked_up", "in_transit", "arrived_at_destination", "out_for_delivery", "delivered"].includes(item.status) && (() => {
                        const delivery = item.delivery || {};
                        const statusDisplay = {
                          picked_up: { label: "Picked Up by Courier", color: "bg-teal-50 border-teal-200 text-teal-800" },
                          in_transit: { label: "In Transit / Dispatched", color: "bg-slate-50 border-slate-200 text-slate-800" },
                          arrived_at_destination: { label: "Arrived at Destination Hub", color: "bg-teal-50 border-teal-200 text-teal-800" },
                          out_for_delivery: { label: "Out for Delivery", color: "bg-amber-50 border-amber-200 text-amber-800" },
                          delivered: { label: "Delivered to Customer", color: "bg-emerald-50 border-emerald-200 text-emerald-800" },
                        };
                        const info = statusDisplay[item.status] || { label: item.status, color: "bg-slate-50 border-slate-200 text-slate-800" };
                        return (
                          <div className={`rounded-xl border p-2.5 ${info.color} space-y-2`}>
                            <div className="font-bold text-[11px] flex items-center gap-1.5">
                              <span>{info.label}</span>
                            </div>

                            {/* NCM Courier Tracking Info */}
                            {delivery.ncmOrderId && (
                              <div className="space-y-1.5 pt-1.5 border-t border-current/10">
                                <div className="flex items-center justify-between text-[10px]">
                                  <span className="opacity-70">NCM Waybill:</span>
                                  <span className="font-mono font-black">#{delivery.ncmOrderId}</span>
                                </div>
                                {delivery.ncmStatus && (
                                  <div className="flex items-center justify-between text-[10px]">
                                    <span className="opacity-70">Courier Status:</span>
                                    <span className="font-bold">{delivery.ncmStatus}</span>
                                  </div>
                                )}
                                {(delivery.originBranchName || delivery.destinationBranchName) && (
                                  <div className="flex items-center gap-1 text-[10px]">
                                    <span className="font-bold">{delivery.originBranchName || "Hub"}</span>
                                    <span className="opacity-50">→</span>
                                    <span className="font-bold">{delivery.destinationBranchName || "Destination"}</span>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>

                    <Link
                      to={`/orders/${item.id}`}
                      className="text-[11px] text-slate-500 hover:text-slate-900 font-bold flex items-center justify-end gap-1 pt-1"
                    >
                      <span>Full Audit Log</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </Link>
                  </div>
                </div>
              </div>
                  </td>
                </tr>
              )}
              </React.Fragment>
            );
          })}
            </tbody>
          </table>
        </div>
      )}

      <Pagination
        page={pagination?.page || page}
        totalPages={pagination?.totalPages || 0}
        total={pagination?.total || 0}
        onPageChange={handlePageChange}
        loading={loading}
      />

      {/* Decline / Reallocation Modal */}
      {rejectModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-base font-bold text-slate-900">
                Decline &amp; Reallocate Order
              </h3>
              <button
                onClick={() => setRejectModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 font-bold"
              >
                ✕
              </button>
            </div>

            <p className="text-xs text-slate-500">
              Declining will return this order for distributor reallocation based on hub coverage and stock.
            </p>

            <form onSubmit={handleRejectSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Reason for Declining
                </label>
                <select
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
                >
                  <option value="Out of fabric stock">Out of fabric stock</option>
                  <option value="Sewing capacity full">Sewing capacity full</option>
                  <option value="Temporary maintenance">Temporary maintenance</option>
                  <option value="Delivery radius issue">Delivery radius issue</option>
                </select>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRejectModalOpen(false)}
                  className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl font-bold text-xs shadow-xs cursor-pointer"
                >
                  Confirm &amp; Reallocate
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 4x6 Thermal Courier Label Modal */}
      {reportOrders && (
        <OrderReportModal
          orders={reportOrders}
          currency={currency}
          title="Distributor Orders Report"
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

export default Orders;
