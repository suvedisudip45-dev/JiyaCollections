import React, { useEffect, useState, useCallback, useRef } from "react";
import axios from "axios";
import { toast } from "react-toastify";
import {
  ShoppingBag,
  PhoneCall,
  Store,
  Plus,
  Search,
  CheckCircle,
  Clock,
  User,
  MapPin,
  DollarSign,
  Printer,
  Trash2,
  RefreshCw,
  X,
  PackageCheck,
  CreditCard,
  Camera,
} from "lucide-react";
import { useManufacturer } from "../context/ManufacturerContext";
import Pagination from "../components/Pagination";

const QRCodeScannerModal = React.lazy(() => import("../components/QRCodeScannerModal"));

const getBillIssueLabel = (invoice) => {
  if (!invoice) return "Not issued";
  const billType = invoice.documentType === "VAT_TAX_INVOICE" ? "VAT bill" : "PAN bill";
  if (invoice.status === "PAPER_ISSUED") return `Physical ${billType} issued`;
  if (invoice.status === "ELECTRONIC_ISSUED") return `Electronic ${billType} issued`;
  if (invoice.status === "ELECTRONIC_PENDING") return `Electronic ${billType} pending IRD acknowledgement`;
  if (invoice.status === "NO_PHYSICAL_COPY") return "No statutory bill selected";
  if (invoice.status === "INTERNAL_ONLY") return "Internal record only";
  if (invoice.status === "PENDING_PAPER_DETAILS") return "Physical bill details pending";
  return "Not issued";
};

const UNIT_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{8}$/i;

const getKathmanduDateKey = () => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kathmandu",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
};

const DirectOrders = () => {
  const { token, backendUrl, currency, distributor, storefrontBranding } = useManufacturer();
  const [directOrders, setDirectOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState("");
  const [filterType, setFilterType] = useState("all");
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState(null);

  // Modal State
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [receiptModalOpen, setReceiptModalOpen] = useState(false);
  const [activeReceiptOrder, setActiveReceiptOrder] = useState(null);
  const [deliveryBillOrder, setDeliveryBillOrder] = useState(null);
  const [deliveryBillMedium, setDeliveryBillMedium] = useState("");
  const [deliveryPaperBillNumber, setDeliveryPaperBillNumber] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Direct Order Form State
  const [orderType, setOrderType] = useState("HUB_VISIT"); // "HUB_VISIT" | "PHONE_ORDER"
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [streetAddress, setStreetAddress] = useState("");
  const [city, setCity] = useState(distributor?.city || "Kathmandu");
  const [paymentMethod, setPaymentMethod] = useState("CASH"); // "CASH", "QR_PAYMENT", "COD", "CARD"
  const [tenderReference, setTenderReference] = useState("");
  const [orderNotes, setOrderNotes] = useState("");
  const [billMedium, setBillMedium] = useState("");
  const [paperBillNumber, setPaperBillNumber] = useState("");
  const [dailySummary, setDailySummary] = useState({
    receiptCount: 0,
    totalAmount: "0.00",
    pendingVerificationAmount: "0.00",
    paymentMethods: [],
  });

  // Cart / Line Items in Direct Order Form
  const [cartItems, setCartItems] = useState([]);
  const cartItemsRef = useRef([]);
  const [barcodeCode, setBarcodeCode] = useState("");
  const [qrScannerOpen, setQrScannerOpen] = useState(false);
  const [qrScanTargetSkuId, setQrScanTargetSkuId] = useState("");

  const updateCartItems = (updater) => {
    const next = typeof updater === "function" ? updater(cartItemsRef.current) : updater;
    cartItemsRef.current = next;
    setCartItems(next);
  };

  const getCartUnitPrice = (item, applyProductDiscount = item.applyProductDiscount) => (
    applyProductDiscount
      ? Number(item.productDiscountedPrice ?? item.price ?? 0)
      : Number(item.price || 0)
  );

  const fetchDirectOrders = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const date = getKathmanduDateKey();
      const [ordersRes, summaryRes] = await Promise.all([
        axios.get(`${backendUrl}/api/distributor/orders/direct?page=${page}&limit=10`, {
          headers: { token },
        }),
        axios.get(`${backendUrl}/api/distributor/orders/direct/daily-summary?date=${date}`, {
          headers: { token },
        }),
      ]);

      if (ordersRes.data.success) {
        setDirectOrders(ordersRes.data.orders || []);
        setPagination(ordersRes.data.pagination || null);
      }
      if (summaryRes.data.success) setDailySummary(summaryRes.data);
    } catch (err) {
      toast.error("Failed to load direct orders");
    } finally {
      setLoading(false);
    }
  }, [token, backendUrl, page]);

  useEffect(() => {
    fetchDirectOrders();
  }, [fetchDirectOrders]);

  const handlePageChange = (nextPage) => setPage(nextPage);
  const setOrderChannel = (nextType) => {
    setOrderType(nextType);
    setTenderReference("");
    setBillMedium("");
    setPaperBillNumber("");
    if (nextType === "HUB_VISIT" && paymentMethod === "COD") setPaymentMethod("CASH");
    if (nextType !== "HUB_VISIT") {
      updateCartItems((current) => current.map((item) => ({
        ...item,
        applyProductDiscount: false,
        lineTotal: Number(item.price || 0) * Number(item.quantity || 0),
      })));
    }
  };

  const handleBarcodeLookup = async (event) => {
    event.preventDefault();
    const code = barcodeCode.trim();
    if (!code) {
      toast.error("Enter or scan a SKU code, barcode, or QR code.");
      return;
    }
    if (await handleScannedSaleCode(code)) setBarcodeCode("");
  };

  const handleScannedSaleCode = async (code) => {
    try {
      const response = await axios.get(
        `${backendUrl}/api/distributor/inventory/barcode/${encodeURIComponent(code)}`,
        { headers: { token } },
      );
      const sku = response.data.sku;
      const available = Number(sku.availableQuantity || 0);
      const inventoryUnitId = sku.inventoryUnitId || null;
      const scannedCode = code.toUpperCase();
      if (
        (UNIT_CODE_PATTERN.test(code) && !inventoryUnitId) ||
        (inventoryUnitId && String(sku.unitCode || "").toUpperCase() !== scannedCode)
      ) {
        toast.error("The scanned unit code did not resolve to that exact stock unit. Refresh stock and scan the label again.");
        return false;
      }
      if (available < 1) {
        if (sku.unavailableReason === "DAMAGED") {
          toast.error(`${sku.productName} (${sku.size} / ${sku.color}) is marked damaged and cannot be added to a sale.`);
        } else {
          toast.warning(`${sku.productName} (${sku.size} / ${sku.color}) is not available in hub stock.`);
        }
        return false;
      }
      const current = cartItemsRef.current;
      const existingIndex = current.findIndex((item) => item.inventorySkuId === sku.inventorySkuId);
      if (qrScanTargetSkuId && sku.inventorySkuId !== qrScanTargetSkuId) {
        toast.warning("Scan or enter a code for the selected product variant to increase its quantity.");
        return false;
      }
      if (
        qrScanTargetSkuId &&
        existingIndex >= 0 &&
        current[existingIndex].inventoryUnitIds?.length &&
        !inventoryUnitId
      ) {
        toast.warning("Enter or scan the unique unit QR code to increase this serialized item's quantity.");
        return false;
      }
      if (
        existingIndex >= 0 &&
        inventoryUnitId &&
        (current[existingIndex].inventoryUnitIds || []).includes(inventoryUnitId)
      ) {
        toast.warning(`${sku.productName} (${sku.size} / ${sku.color}) is already in the bill.`);
        return false;
      }
      if (existingIndex >= 0 && Number(current[existingIndex].quantity) >= available) {
        toast.warning(`No more ${sku.productName} (${sku.size} / ${sku.color}) is available in hub stock.`);
        return false;
      }
      if (existingIndex >= 0) {
        const nextQuantity = Number(current[existingIndex].quantity) + 1;
        const next = [...current];
        next[existingIndex] = {
          ...next[existingIndex],
          quantity: nextQuantity,
          ...(inventoryUnitId
            ? {
              inventoryUnitIds: [...(next[existingIndex].inventoryUnitIds || []), inventoryUnitId],
              inventoryUnitCodes: [...(next[existingIndex].inventoryUnitCodes || []), sku.unitCode],
            }
            : {}),
          lineTotal: nextQuantity * getCartUnitPrice(next[existingIndex]),
          maxAvailable: available,
        };
        updateCartItems(next);
      } else {
        updateCartItems([...current, {
          productId: sku.productId,
          inventorySkuId: sku.inventorySkuId,
          name: sku.productName,
          image: sku.image,
          size: sku.size,
          color: sku.color,
          price: Number(sku.price || 0),
          productDiscountPercentage: Number(sku.productDiscountPercentage || 0),
          productDiscountedPrice: Number(sku.productDiscountedPrice ?? sku.price ?? 0),
          applyProductDiscount: false,
          quantity: 1,
          ...(inventoryUnitId
            ? { inventoryUnitIds: [inventoryUnitId], inventoryUnitCodes: [sku.unitCode] }
            : {}),
          lineTotal: Number(sku.price || 0),
          maxAvailable: available,
        }]);
      }
      setQrScanTargetSkuId("");
      toast.success(`Added ${sku.productName} (${sku.size} / ${sku.color}) to the bill.`);
      return true;
    } catch (error) {
      toast.error(error.response?.data?.message || "QR code does not match an active SKU in hub stock.");
      return false;
    }
  };

  const handleRemoveCartItem = (index) => {
    if (cartItemsRef.current[index]?.inventorySkuId === qrScanTargetSkuId) {
      setQrScanTargetSkuId("");
    }
    updateCartItems((current) => current.filter((_, i) => i !== index));
  };

  const handleAdjustCartQuantity = (index, adjustment) => {
    const current = cartItemsRef.current;
    const item = current[index];
    if (!item) return;

    if (adjustment > 0 && item.inventoryUnitIds?.length) {
      setQrScanTargetSkuId(item.inventorySkuId);
      setQrScannerOpen(true);
      toast.info("Scan or enter another unique unit code to increase this item's quantity.");
      return;
    }

    const quantity = Number(item.quantity) + adjustment;
    if (quantity < 1) return;
    if (quantity > Number(item.maxAvailable || 0)) {
      toast.warning(`Only ${item.maxAvailable} units of ${item.name} are available in hub stock.`);
      return;
    }

    const next = [...current];
    next[index] = {
      ...item,
      quantity,
      ...(adjustment < 0 && item.inventoryUnitIds?.length > quantity
        ? {
          inventoryUnitIds: item.inventoryUnitIds.slice(0, quantity),
          inventoryUnitCodes: (item.inventoryUnitCodes || []).slice(0, quantity),
        }
        : {}),
      lineTotal: quantity * getCartUnitPrice(item),
    };
    updateCartItems(next);
  };

  const handleToggleProductDiscount = (index, applyProductDiscount) => {
    const current = cartItemsRef.current;
    const item = current[index];
    if (!item || orderType !== "HUB_VISIT") return;
    const next = [...current];
    next[index] = {
      ...item,
      applyProductDiscount,
      lineTotal: Number(item.quantity) * getCartUnitPrice(item, applyProductDiscount),
    };
    updateCartItems(next);
  };

  const subtotal = cartItems.reduce((sum, item) => sum + item.lineTotal, 0);
  const totalAmount = subtotal;

  const handleCreateDirectOrder = async (e) => {
    e.preventDefault();
    const itemsToSubmit = cartItemsRef.current;
    if (itemsToSubmit.length === 0) {
      toast.error("Please add at least 1 garment to the order.");
      return;
    }
    if (!customerName.trim() || !customerPhone.trim()) {
      toast.error("Customer Name and Phone number are required.");
      return;
    }
    if (customerEmail.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail.trim())) {
      toast.error("Please enter a valid customer email address.");
      return;
    }
    if (orderType === "HUB_VISIT" && !billMedium) {
      toast.error("Choose a physical bill, electronic e-bill, or no statutory bill.");
      return;
    }
    if (orderType === "HUB_VISIT" && billMedium === "PHYSICAL" && !paperBillNumber.trim()) {
      toast.error("Enter the physical bill number from the distributor's active bill range.");
      return;
    }
    setSubmitting(true);
    try {
      const payload = {
        directOrderType: orderType,
        customerName: customerName.trim(),
        customerPhone: customerPhone.trim(),
        customerEmail: customerEmail.trim() || undefined,
        street: streetAddress.trim() || undefined,
        city: city.trim() || distributor?.city || "Kathmandu",
        paymentMethod,
        tenderReference: tenderReference.trim() || undefined,
        ...(orderType === "HUB_VISIT"
          ? {
            billMedium,
            paperBillNumber: billMedium === "PHYSICAL" ? paperBillNumber.trim() : undefined,
          }
          : {}),
        notes: orderNotes.trim(),
        items: itemsToSubmit.map((c) => ({
          productId: c.productId,
          size: c.size,
          color: c.color,
          quantity: c.quantity,
          applyProductDiscount: orderType === "HUB_VISIT" && c.applyProductDiscount === true,
          price: c.price,
          ...(c.inventoryUnitIds?.length ? { inventoryUnitIds: c.inventoryUnitIds } : {}),
          ...(c.inventoryUnitCodes?.length ? { inventoryUnitCodes: c.inventoryUnitCodes } : {}),
        })),
      };

      const res = await axios.post(`${backendUrl}/api/distributor/orders/direct`, payload, {
        headers: { token },
      });

      if (res.data.success) {
        toast.success(res.data.message || "Direct order created successfully!");
        setCreateModalOpen(false);
        setActiveReceiptOrder(res.data.order);
        setReceiptModalOpen(true);
        // Reset form
        updateCartItems([]);
        setQrScanTargetSkuId("");
        setCustomerName("");
        setCustomerPhone("");
        setCustomerEmail("");
        setStreetAddress("");
        setTenderReference("");
        setBillMedium("");
        setPaperBillNumber("");
        setOrderNotes("");
        fetchDirectOrders();
      } else {
        toast.error(res.data.message || "Failed to create direct order");
      }
    } catch (err) {
      toast.error(err.response?.data?.message || "Failed to create direct order");
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateOrderStatus = async (orderId, newStatus, additionalFields = {}) => {
    try {
      const res = await axios.patch(
        `${backendUrl}/api/distributor/orders/direct/status`,
        { orderId, status: newStatus, ...additionalFields },
        { headers: { token } }
      );
      if (res.data.success) {
        toast.success(`Order marked as ${newStatus}!`);
        fetchDirectOrders();
        return true;
      } else {
        toast.error(res.data.message || "Failed to update order status");
      }
    } catch (err) {
      toast.error(err.response?.data?.message || "Error updating order status");
    }
    return false;
  };

  const handleConfirmSelfDelivery = async () => {
    if (!deliveryBillOrder || !deliveryBillMedium) {
      toast.error("Choose a physical bill, electronic e-bill, or no statutory bill.");
      return;
    }
    if (deliveryBillMedium === "PHYSICAL" && !deliveryPaperBillNumber.trim()) {
      toast.error("Enter the physical bill number from the distributor's active bill range.");
      return;
    }

    setSubmitting(true);
    try {
      const updated = await handleUpdateOrderStatus(deliveryBillOrder.id, "Delivered", {
        billMedium: deliveryBillMedium,
        ...(deliveryBillMedium === "PHYSICAL"
          ? { paperBillNumber: deliveryPaperBillNumber.trim() }
          : {}),
      });
      if (updated) {
        setDeliveryBillOrder(null);
        setDeliveryBillMedium("");
        setDeliveryPaperBillNumber("");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const filteredOrders = directOrders.filter((o) => {
    if (filterType === "hub_visit" && o.directOrderType !== "HUB_VISIT") return false;
    if (filterType === "phone_order" && o.directOrderType !== "PHONE_ORDER") return false;
    if (filterType === "delivered" && o.status !== "Delivered") return false;

    if (searchTerm) {
      const term = searchTerm.toLowerCase();
      const name = (o.address?.name || "").toLowerCase();
      const phone = (o.address?.phone || "").toLowerCase();
      const orderId = (o.id || "").toLowerCase();
      return name.includes(term) || phone.includes(term) || orderId.includes(term);
    }
    return true;
  });

  const totalWalkInSales = directOrders.filter((o) => o.directOrderType === "HUB_VISIT").length;
  const totalPhoneSales = directOrders.filter((o) => o.directOrderType === "PHONE_ORDER").length;
  const activeReceiptInvoice = activeReceiptOrder?.salesInvoices?.[0] || null;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-black text-slate-900 flex items-center gap-2">
            <ShoppingBag className="w-6 h-6 text-emerald-600" />
            Direct Hub Orders &amp; Counter Sales
          </h1>
          <p className="text-xs text-slate-500 mt-1">
            Register sales of platform stock at your local shop or by phone. Other shop merchandise is not tracked here.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={fetchDirectOrders}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50 shadow-xs cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
          <button
            onClick={() => {
              setTenderReference("");
              setCreateModalOpen(true);
            }}
            className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-xs cursor-pointer transition-colors"
          >
            <Plus className="w-4 h-4" />
            New Direct Order
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-xs">
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
            Orders on Loaded Page
          </span>
          <p className="text-2xl font-black text-slate-900 mt-1">{directOrders.length}</p>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-xs">
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1">
            <Store className="w-3.5 h-3.5 text-emerald-600" />
            Walk-in Orders on Loaded Page
          </span>
          <p className="text-2xl font-black text-emerald-700 mt-1">
            {totalWalkInSales} <span className="text-xs font-normal text-slate-400">No Courier</span>
          </p>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-xs">
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1">
            <PhoneCall className="w-3.5 h-3.5 text-indigo-600" />
            Phone Orders on Loaded Page
          </span>
          <p className="text-2xl font-black text-indigo-700 mt-1">
            {totalPhoneSales} <span className="text-xs font-normal text-slate-400">Self-Delivered</span>
          </p>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-xs">
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
            Today’s Shop Collections
          </span>
          <p className="text-2xl font-black text-slate-900 mt-1">
            {currency}{Number(dailySummary.totalAmount || 0).toLocaleString()}
          </p>
          <p className="mt-1 text-[10px] leading-relaxed text-slate-500">
            {dailySummary.receiptCount} shop-reported receipts • company remittance is tracked separately
          </p>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-slate-600">
            {(dailySummary.paymentMethods || []).map(({ method, amount }) => (
              <span key={method}>{method.replaceAll("_", " ")}: {currency}{Number(amount).toLocaleString()}</span>
            ))}
          </div>
        </div>
      </div>

      {/* Filters & Search */}
      <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-xs flex flex-col sm:flex-row items-center justify-between gap-3">
        <div className="relative w-full sm:w-72">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            placeholder="Search by customer, phone, order ID..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-3 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:border-emerald-500"
          />
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto w-full sm:w-auto">
          {[
            { id: "all", label: "All Direct Orders" },
            { id: "hub_visit", label: "🏪 Hub Walk-In" },
            { id: "phone_order", label: "📞 Phone Orders" },
            { id: "delivered", label: "✓ Delivered / Paid" },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setFilterType(tab.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold whitespace-nowrap cursor-pointer transition-all ${
                filterType === tab.id
                  ? "bg-slate-900 text-white"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Direct Orders Table */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-hidden">
        {loading ? (
          <div className="p-12 text-center text-slate-400">
            <div className="w-6 h-6 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin mx-auto mb-2" />
            <p className="text-xs">Loading direct sales records...</p>
          </div>
        ) : filteredOrders.length === 0 ? (
          <div className="p-12 text-center text-slate-400">
            <ShoppingBag className="w-12 h-12 mx-auto mb-3 text-slate-300" />
            <p className="font-semibold text-slate-600 text-sm">No direct orders found</p>
            <p className="text-xs text-slate-400 mt-1">
              Create a direct order for walk-in customers or phone-in orders.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-600 uppercase text-[10px] font-bold tracking-wider border-b border-slate-100">
                <tr>
                  <th className="py-3 px-4">Order / Channel</th>
                  <th className="py-3 px-4">Customer Details</th>
                  <th className="py-3 px-4">Garments &amp; Varieties</th>
                  <th className="py-3 px-4 text-center">Amount &amp; Payment</th>
                  <th className="py-3 px-4 text-center">Fulfillment</th>
                  <th className="py-3 px-4 text-right">Receipt / Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-medium">
                {filteredOrders.map((o) => {
                  const isWalkIn = o.directOrderType === "HUB_VISIT";
                  const items = Array.isArray(o.items) ? o.items : [];
                  const address = o.address || {};
                  const invoice = o.salesInvoices?.[0] || null;
                  const dateStr = o.date ? new Date(o.date).toLocaleDateString() : "Today";

                  return (
                    <tr key={o.id} className="hover:bg-slate-50/80 transition-colors">
                      {/* Order / Channel */}
                      <td className="py-3.5 px-4 align-top">
                        <span className="font-bold text-slate-900 block font-mono text-[11px]">
                          #{o.id.slice(-8).toUpperCase()}
                        </span>
                        <span className="text-[10px] text-slate-400 block">{dateStr}</span>
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold mt-1 ${
                            isWalkIn
                              ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                              : "bg-indigo-50 text-indigo-700 border border-indigo-200"
                          }`}
                        >
                          {isWalkIn ? <Store className="w-3 h-3" /> : <PhoneCall className="w-3 h-3" />}
                          {isWalkIn ? "Hub Walk-In (No Courier)" : "Phone (Self Delivery)"}
                        </span>
                        <div className="mt-2 text-[9px] leading-4 text-slate-600">
                          <p className="font-bold text-slate-700">Tax bill: {getBillIssueLabel(invoice)}</p>
                          {invoice?.invoiceNumber && <p>Bill no. {invoice.invoiceNumber}</p>}
                          {invoice && <p>VAT {currency}{Number(invoice.vatAmount || 0).toFixed(2)} · {invoice.billMedium}</p>}
                          {invoice?.providerStatus && invoice.status === "ELECTRONIC_PENDING" && (
                            <p>IRD status: {invoice.providerStatus}</p>
                          )}
                          {(invoice?.adjustments || []).map((adjustment) => (
                            <p key={adjustment.id}>
                              Return credit note: {adjustment.status} · VAT reversed {currency}{Number(adjustment.vatAmount || 0).toFixed(2)}
                              {adjustment.externalDocumentNumber ? ` · ${adjustment.externalDocumentNumber}` : ""}
                            </p>
                          ))}
                        </div>
                      </td>

                      {/* Customer Info */}
                      <td className="py-3.5 px-4 align-top">
                        <p className="font-bold text-slate-800 flex items-center gap-1">
                          <User className="w-3 h-3 text-slate-400" />
                          {[address.firstName, address.lastName].filter(Boolean).join(" ") || address.name || "Counter Customer"}
                        </p>
                        <p className="text-[11px] text-slate-500 font-mono mt-0.5">
                          📞 {address.phone || "N/A"}
                        </p>
                        {!isWalkIn && address.street && (
                          <p className="text-[10px] text-slate-400 mt-0.5 flex items-center gap-1">
                            <MapPin className="w-2.5 h-2.5" />
                            {address.street}, {address.city}
                          </p>
                        )}
                      </td>

                      {/* Items */}
                      <td className="py-3.5 px-4 align-top">
                        <div className="space-y-1 max-w-xs">
                          {items.map((it, idx) => (
                            <div key={idx} className="flex items-center gap-1.5 text-[11px]">
                              <span className="font-bold text-slate-800">{it.name}</span>
                              <span className="px-1.5 py-0.2 rounded bg-slate-100 text-slate-600 text-[10px]">
                                {it.size} {it.color && it.color !== "Standard" ? `• ${it.color}` : ""}
                              </span>
                              <span className="font-bold text-emerald-700">×{it.quantity}</span>
                            </div>
                          ))}
                        </div>
                      </td>

                      {/* Amount & Payment */}
                      <td className="py-3.5 px-4 text-center align-top">
                        <span className="font-bold text-slate-900 block text-sm">
                          {currency}{o.amount}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold mt-1 ${
                            o.customerTender
                              ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                              : o.payment
                              ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                              : "bg-amber-50 text-amber-700 border border-amber-200"
                          }`}
                        >
                          {o.customerTender
                            ? `Reported at shop (${o.customerTender.paymentMethod || o.paymentMethod})`
                            : o.payment ? "✓ Company receipt posted" : "Payment not recorded"}
                        </span>
                        {o.customerTender && (
                          <span className="block mt-1 text-[9px] text-slate-500">
                            Distributor-reported; excluded from online COD evidence reconciliation
                          </span>
                        )}
                      </td>

                      {/* Fulfillment Status */}
                      <td className="py-3.5 px-4 text-center align-top">
                        <span
                          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold ${
                            o.status === "Delivered"
                              ? "bg-emerald-100 text-emerald-800"
                              : o.status === "Dispatched"
                              ? "bg-blue-100 text-blue-800"
                              : "bg-amber-100 text-amber-800"
                          }`}
                        >
                          {o.status === "Delivered" ? <CheckCircle className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                          {o.status}
                        </span>
                        {!isWalkIn && o.status !== "Delivered" && (
                          <button
                            onClick={() => {
                              setDeliveryBillOrder(o);
                              setDeliveryBillMedium("");
                              setDeliveryPaperBillNumber("");
                            }}
                            className="block mx-auto mt-1 text-[10px] font-bold text-emerald-600 hover:text-emerald-800 cursor-pointer underline"
                          >
                            Mark Self-Delivered
                          </button>
                        )}
                      </td>

                      {/* Actions & Receipt */}
                      <td className="py-3.5 px-4 text-right align-top">
                        <button
                          onClick={() => {
                            setActiveReceiptOrder(o);
                            setReceiptModalOpen(true);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold cursor-pointer shadow-2xs transition-colors"
                        >
                          <Printer className="w-3.5 h-3.5" />
                          Receipt
                        </button>
                      </td>
                    </tr>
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
      </div>

      {/* --- CREATE DIRECT ORDER MODAL --- */}
      {createModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-2xl w-full p-6 shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto">
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Create Direct Sale / Order
                </h3>
                <p className="text-xs text-slate-500">
                  Record only platform stock; each sale reduces the shop’s available system inventory.
                </p>
              </div>
              <button
                onClick={() => setCreateModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer p-1 rounded-lg hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Order Channel Selection */}
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setOrderChannel("HUB_VISIT")}
                className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer ${
                  orderType === "HUB_VISIT"
                    ? "bg-emerald-50 border-emerald-500 ring-2 ring-emerald-500/20 shadow-xs"
                    : "bg-slate-50 border-slate-200 hover:bg-slate-100"
                }`}
              >
                <div className="flex items-center gap-2">
                  <Store className={`w-5 h-5 ${orderType === "HUB_VISIT" ? "text-emerald-600" : "text-slate-400"}`} />
                  <span className="font-bold text-xs text-slate-900">Hub Walk-in Purchase</span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  Customer at the local shop counter. Full payment and instant handoff. <strong>No delivery partner needed.</strong>
                </p>
              </button>

              <button
                type="button"
                onClick={() => setOrderChannel("PHONE_ORDER")}
                className={`p-3.5 rounded-2xl border text-left transition-all cursor-pointer ${
                  orderType === "PHONE_ORDER"
                    ? "bg-indigo-50 border-indigo-500 ring-2 ring-indigo-500/20 shadow-xs"
                    : "bg-slate-50 border-slate-200 hover:bg-slate-100"
                }`}
              >
                <div className="flex items-center gap-2">
                  <PhoneCall className={`w-5 h-5 ${orderType === "PHONE_ORDER" ? "text-indigo-600" : "text-slate-400"}`} />
                  <span className="font-bold text-xs text-slate-900">Direct Phone Order</span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  Customer phoned the shop directly. <strong>Delivered by shop staff.</strong>
                </p>
              </button>
            </div>

            <div className="space-y-3 rounded-2xl border border-emerald-200 bg-emerald-50/60 p-4">
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-slate-800">Add items by QR or code</p>
                <p className="mt-1 text-[11px] text-slate-600">
                  Scan each unit's QR to track it individually. You can also enter its 8-character unit code, barcode, or legacy SKU code.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setQrScanTargetSkuId("");
                  setQrScannerOpen(true);
                }}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-700 px-4 py-3 text-sm font-bold text-white shadow-sm hover:bg-emerald-800"
              >
                <Camera className="h-5 w-5" />
                Scan product QR
              </button>
              {qrScanTargetSkuId && (
                <p className="rounded-lg bg-white px-3 py-2 text-[10px] font-medium text-emerald-900">
                  Scan or enter another unique code for the selected serialized item to increase its quantity.
                </p>
              )}
              <form onSubmit={handleBarcodeLookup} className="flex gap-2">
                <input
                  value={barcodeCode}
                  onChange={(event) => setBarcodeCode(event.target.value)}
                  placeholder="Enter 8-character unit code, barcode, or SKU"
                  aria-label="Enter product QR, barcode, or SKU code"
                  className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs outline-none focus:border-emerald-500"
                />
                <button type="submit" className="rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-bold text-slate-800 hover:bg-slate-100">
                  Add code
                </button>
              </form>

              {/* Items in Direct Cart */}
              {cartItems.length > 0 && (
                <div className="bg-white rounded-xl border border-slate-200 divide-y divide-slate-100 overflow-hidden mt-3">
                  {cartItems.map((item, idx) => (
                    <div key={idx} className="p-2.5 flex items-center justify-between text-xs">
                      <div className="min-w-0">
                        <span className="font-bold text-slate-900">{item.name}</span>
                        <span className="text-slate-500 ml-2">
                          [{item.size} {item.color && item.color !== "Standard" ? `• ${item.color}` : ""}]
                        </span>
                        <span className="text-slate-400 text-[10px] ml-2 font-mono">
                          {item.applyProductDiscount
                            ? <><del>{currency}{item.price}</del> {currency}{getCartUnitPrice(item)} each</>
                            : `${currency}${item.price} each`}
                        </span>
                        {orderType === "HUB_VISIT" && Number(item.productDiscountPercentage) > 0 && (
                          <label className="mt-1 flex items-center gap-1.5 text-[10px] font-semibold text-emerald-800">
                            <input
                              type="checkbox"
                              checked={item.applyProductDiscount === true}
                              onChange={(event) => handleToggleProductDiscount(idx, event.target.checked)}
                            />
                            Apply product offer ({Number(item.productDiscountPercentage)}% off · save {currency}
                            {(Number(item.price) - Number(item.productDiscountedPrice)).toFixed(2)} per unit)
                          </label>
                        )}
                      </div>
                      <div className="ml-3 flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          aria-label={`Decrease ${item.name} quantity`}
                          disabled={Number(item.quantity) <= 1}
                          onClick={() => handleAdjustCartQuantity(idx, -1)}
                          className="h-7 w-7 rounded-lg border border-slate-200 font-bold text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          -
                        </button>
                        <span className="min-w-5 text-center font-bold" aria-live="polite">
                          {item.quantity}
                        </span>
                        <button
                          type="button"
                          aria-label={item.inventoryUnitIds?.length
                            ? `Scan another unique unit to increase ${item.name} quantity`
                            : `Increase ${item.name} quantity`}
                          title={item.inventoryUnitIds?.length ? "Scan or enter another unique unit code" : "Increase quantity"}
                          disabled={Number(item.quantity) >= Number(item.maxAvailable || 0)}
                          onClick={() => handleAdjustCartQuantity(idx, 1)}
                          className="h-7 w-7 rounded-lg border border-slate-200 font-bold text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          +
                        </button>
                        <span className="font-bold text-slate-900">{currency}{item.lineTotal}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveCartItem(idx)}
                          className="text-rose-500 hover:text-rose-700 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                  <div className="p-2.5 bg-slate-50 flex justify-between items-center text-xs font-bold border-t border-slate-100">
                    <span>Subtotal:</span>
                    <span className="text-emerald-700 text-sm">{currency}{subtotal}</span>
                  </div>
                </div>
              )}
            </div>

            <form onSubmit={handleCreateDirectOrder} className="space-y-4">
              {/* Customer Details Form */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Customer Full Name *
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Suman Shrestha"
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Customer Phone Number *
                  </label>
                  <input
                    type="tel"
                    required
                    placeholder="e.g. 9841234567"
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
                  />
                </div>

                {orderType === "PHONE_ORDER" && (
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Delivery Address (Street / Area)
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Near New Road Gate, House #42"
                      value={streetAddress}
                      onChange={(e) => setStreetAddress(e.target.value)}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                )}
              </div>

              {orderType === "HUB_VISIT" && (
                <fieldset className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
                  <legend className="px-1 text-xs font-semibold text-slate-700">Customer bill choice *</legend>
                  <div className="flex flex-wrap gap-4 text-xs text-slate-700">
                    <label className="inline-flex items-center gap-2">
                      <input
                        type="radio"
                        name="billMedium"
                        checked={billMedium === "PHYSICAL"}
                        onChange={() => setBillMedium("PHYSICAL")}
                        required={!billMedium}
                      />
                      Customer wants a physical bill
                    </label>
                    <label className="inline-flex items-center gap-2">
                      <input
                        type="radio"
                        name="billMedium"
                        checked={billMedium === "ELECTRONIC"}
                        onChange={() => {
                          setBillMedium("ELECTRONIC");
                          setPaperBillNumber("");
                        }}
                        required={!billMedium}
                      />
                      Electronic e-bill
                    </label>
                    <label className="inline-flex items-center gap-2">
                      <input
                        type="radio"
                        name="billMedium"
                        checked={billMedium === "NONE"}
                        onChange={() => {
                          setBillMedium("NONE");
                          setPaperBillNumber("");
                        }}
                        required={!billMedium}
                      />
                      No statutory bill
                    </label>
                  </div>
                  {billMedium === "PHYSICAL" && (
                    <label className="block text-xs font-semibold text-slate-700">
                      Physical bill number *
                      <input
                        type="text"
                        required
                        maxLength={191}
                        value={paperBillNumber}
                        onChange={(event) => setPaperBillNumber(event.target.value)}
                        placeholder="Enter the serial printed on the bill"
                        className="mt-1 w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-emerald-500"
                      />
                    </label>
                  )}
                  <p className="text-[10px] text-slate-500">
                    Physical bill numbers must come from an active, accepted PAN or VAT bill range assigned to this distributor.
                  </p>
                  {billMedium === "ELECTRONIC" && (
                    <p className="text-[10px] text-amber-700">This records an electronic bill request. It will remain pending until IRD submission is configured and acknowledged.</p>
                  )}
                </fieldset>
              )}

              {/* Tender intent and price summary */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-100">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tender Method
                  </label>
                  <select
                    value={paymentMethod}
                    onChange={(e) => {
                      setPaymentMethod(e.target.value);
                      setTenderReference("");
                    }}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
                  >
                    <option value="CASH">Cash at Counter</option>
                    <option value="QR_PAYMENT">QR / Fonepay / eSewa</option>
                    <option value="CARD">Debit / Credit Card</option>
                    {orderType === "PHONE_ORDER" && <option value="COD">Cash on Delivery (COD)</option>}
                  </select>
                </div>

                <div className="sm:col-span-2 bg-emerald-50 border border-emerald-200 rounded-xl p-2.5 flex flex-col justify-center">
                  <span className="text-[10px] uppercase font-bold text-emerald-800 tracking-wider">
                    Total Payable
                  </span>
                  <span className="text-lg font-black text-emerald-900">
                    {currency}{totalAmount}
                  </span>
                  <span className="text-[10px] text-emerald-800">
                    {orderType === "HUB_VISIT"
                      ? "Choose whether to apply each product's Admin-configured discount; the accepted prices are saved with the sale."
                      : "Phone orders use the Admin catalog price; product discounts are available for in-person hub sales."}
                  </span>
                  <span className="mt-1 text-[10px] text-amber-800">
                    {orderType === "HUB_VISIT"
                      ? "Walk-in tender is recorded from the distributor’s report; separate proof of customer cash is not required. Online COD reconciliation remains separate."
                      : "The distributor collects phone-order payment from the customer. Delivery records it as a distributor receivable for net settlement with Admin, not as company cash or a customer receivable."}
                  </span>
                </div>
              </div>

              {orderType === "HUB_VISIT" && paymentMethod !== "CASH" && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    QR / Card Transaction Reference (optional)
                  </label>
                  <input
                    type="text"
                    maxLength={191}
                    value={tenderReference}
                    onChange={(event) => setTenderReference(event.target.value)}
                    placeholder="Enter a reference if available"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
                  />
                </div>
              )}

              {/* Submit Buttons */}
              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setCreateModalOpen(false)}
                  className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting || cartItems.length === 0}
                  className="px-5 py-2.5 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs cursor-pointer disabled:opacity-50 transition-colors"
                >
                  {submitting ? "Processing..." : "Complete Sale & Print Receipt"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {deliveryBillOrder && (
        <div className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900">Confirm self-delivery</h2>
                <p className="text-[11px] text-slate-500 mt-1">
                  Record the customer&apos;s bill choice before delivery accounting is posted.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDeliveryBillOrder(null)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer p-1"
                aria-label="Close bill choice"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Customer bill choice
              </label>
              <select
                value={deliveryBillMedium}
                onChange={(event) => setDeliveryBillMedium(event.target.value)}
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
              >
                <option value="">Select a bill choice</option>
                <option value="PHYSICAL">Physical bill</option>
                <option value="ELECTRONIC">Electronic e-bill</option>
                <option value="NONE">No statutory bill</option>
              </select>
            </div>

            {deliveryBillMedium === "PHYSICAL" && (
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Physical bill number
                </label>
                <input
                  type="text"
                  maxLength={191}
                  required
                  value={deliveryPaperBillNumber}
                  onChange={(event) => setDeliveryPaperBillNumber(event.target.value)}
                  placeholder="Number from your active bill range"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:border-emerald-500"
                />
              </div>
            )}

            {deliveryBillMedium === "ELECTRONIC" && (
              <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3">
                The e-bill will be recorded as pending IRD acknowledgement; this does not confirm that IRD has issued it.
              </p>
            )}
            {deliveryBillMedium === "NONE" && (
              <p className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3">
                The sale will still be accounted for; no statutory customer bill will be recorded.
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDeliveryBillOrder(null)}
                disabled={submitting}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100 cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmSelfDelivery}
                disabled={submitting || !deliveryBillMedium}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer disabled:opacity-50"
              >
                {submitting ? "Processing..." : "Save choice & mark delivered"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- PRINTABLE RECEIPT MODAL --- */}
      {receiptModalOpen && activeReceiptOrder && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <span className="text-xs font-bold text-slate-900 flex items-center gap-1.5">
                <PackageCheck className="w-4 h-4 text-emerald-600" />
                Customer Purchase Receipt
              </span>
              <button
                onClick={() => setReceiptModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Receipt Printable Canvas */}
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-2xl space-y-3 font-mono text-xs">
              <div className="text-center border-b border-dashed border-slate-300 pb-2">
                <p className="font-bold text-sm text-slate-900">{distributor?.name || `${storefrontBranding.storeName} Hub`}</p>
                <p className="text-[10px] text-slate-500">{distributor?.city}, Nepal • Phone: {distributor?.phone}</p>
                <p className="text-[10px] text-slate-400 mt-1">
                  Receipt: {activeReceiptOrder.orderReference || `#${activeReceiptOrder.id?.slice(-8).toUpperCase()}`} •{" "}
                  {new Date(activeReceiptOrder.customerTender?.occurredAt || activeReceiptOrder.date || Date.now()).toLocaleDateString()}
                </p>
              </div>

              <div>
                <p className="text-[11px] text-slate-700">
                  <strong>Customer:</strong> {[
                    activeReceiptOrder.address?.firstName,
                    activeReceiptOrder.address?.lastName,
                  ].filter(Boolean).join(" ") || activeReceiptOrder.address?.name || "Counter Customer"}
                </p>
                <p className="text-[11px] text-slate-700">
                  <strong>Phone:</strong> {activeReceiptOrder.address?.phone}
                </p>
                <p className="text-[11px] text-slate-700">
                  <strong>Type:</strong>{" "}
                  {activeReceiptOrder.directOrderType === "HUB_VISIT"
                    ? "In-Person Hub Counter Sale"
                    : "Direct Phone Customer Delivery"}
                </p>
              </div>

              <div className="border-t border-b border-dashed border-slate-300 py-2 space-y-1">
                {(activeReceiptOrder.items || []).map((item, i) => (
                  <div key={i} className="space-y-0.5 text-[11px]">
                    <div className="flex justify-between">
                      <span>{item.name} ({item.size}) × {item.quantity}</span>
                      <span>{currency}{item.lineTotal ?? item.price * item.quantity}</span>
                    </div>
                    {Number(item.discountPercentage) > 0 && (
                      <p className="text-[9px] text-emerald-700">
                        Product offer {Number(item.discountPercentage)}% · {currency}{item.originalUnitPrice} → {currency}{item.purchasedUnitPrice ?? item.price} per unit
                      </p>
                    )}
                  </div>
                ))}
              </div>

              <div className="flex justify-between items-center font-bold text-sm text-slate-900 pt-1">
                <span>{activeReceiptOrder.customerTender ? "TENDER REPORTED AT SHOP:" : "AMOUNT TO COLLECT:"}</span>
                <span>{currency}{activeReceiptOrder.amount}</span>
              </div>
              {activeReceiptOrder.customerTender && (
                <div className="border-t border-dashed border-slate-300 pt-2 text-[10px] text-slate-600">
                  <p><strong>Tender:</strong> {activeReceiptOrder.customerTender.paymentMethod}</p>
                  {activeReceiptOrder.customerTender.externalReference && (
                    <p><strong>Transaction reference:</strong> {activeReceiptOrder.customerTender.externalReference}</p>
                  )}
                  <p className="mt-1">Distributor-reported in-store tender; no separate cash evidence is required.</p>
                </div>
              )}
              {activeReceiptInvoice && (
                <div className="border-t border-dashed border-slate-300 pt-2 text-[10px] text-slate-600">
                  <p><strong>VAT bill:</strong> {getBillIssueLabel(activeReceiptInvoice)}</p>
                  {activeReceiptInvoice.invoiceNumber && <p><strong>Bill number:</strong> {activeReceiptInvoice.invoiceNumber}</p>}
                  <p><strong>Taxable amount:</strong> {currency}{Number(activeReceiptInvoice.taxableAmount || 0).toFixed(2)} · <strong>VAT:</strong> {currency}{Number(activeReceiptInvoice.vatAmount || 0).toFixed(2)}</p>
                  {activeReceiptInvoice.status === "ELECTRONIC_PENDING" && (
                    <p>Electronic bill is not issued until IRD acknowledgement. Provider status: {activeReceiptInvoice.providerStatus || "not submitted"}.</p>
                  )}
                  {(activeReceiptInvoice.adjustments || []).map((adjustment) => (
                    <p key={adjustment.id}>
                      Return VAT reversal {currency}{Number(adjustment.vatAmount || 0).toFixed(2)} · credit note {adjustment.externalDocumentNumber || adjustment.internalReference || adjustment.status}
                    </p>
                  ))}
                </div>
              )}
              <p className="text-[10px] text-center text-slate-400 italic">
                Thank you for choosing {storefrontBranding.storeName}!
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setReceiptModalOpen(false)}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100 cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-slate-900 hover:bg-slate-800 text-white cursor-pointer shadow-xs flex items-center gap-1.5"
              >
                <Printer className="w-3.5 h-3.5" />
                Print Receipt
              </button>
            </div>
          </div>
        </div>
      )}
      {qrScannerOpen && (
        <React.Suspense fallback={<div className="fixed inset-0 z-[80] grid place-items-center bg-black/70 text-sm text-white">Opening camera scanner...</div>}>
          <QRCodeScannerModal
            title="Scan product QR labels"
            onScan={handleScannedSaleCode}
            onClose={() => setQrScannerOpen(false)}
          />
        </React.Suspense>
      )}
    </div>
  );
};

export default DirectOrders;
