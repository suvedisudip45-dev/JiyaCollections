import { createHash } from "node:crypto";
import { logger } from "../utils/logger.js";

const NCM_VENDOR_REFERENCE_MAX_LENGTH = 13;
const NCM_INSTRUCTION_MAX_LENGTH = 100;

export const createNcmVendorReference = (prefix, id, suffix = "") => {
  const normalizedPrefix = String(prefix || "N").replace(/[^A-Z0-9]/gi, "").toUpperCase().slice(0, 2);
  const normalizedSuffix = String(suffix || "").replace(/[^A-Z0-9]/gi, "").toUpperCase().slice(0, 2);
  const hashLength = NCM_VENDOR_REFERENCE_MAX_LENGTH - normalizedPrefix.length - normalizedSuffix.length;
  const idHash = createHash("sha256").update(String(id || "")).digest("hex");
  return `${normalizedPrefix}${idHash.slice(0, hashLength)}${normalizedSuffix}`;
};

export const normalizeNcmInstruction = (value) =>
  String(value ?? "").replace(/\s+/g, " ").trim().slice(0, NCM_INSTRUCTION_MAX_LENGTH);

export const buildNcmCustomerPickupInstruction = ({ name, phone, address }) => {
  const customerName = String(name || "Customer").trim().slice(0, 20);
  const customerPhone = String(phone || "").trim().slice(0, 16);
  const suffix = " (No COD)";
  const prefix = `Pickup ${customerName} ${customerPhone} at `;
  const addressLength = Math.max(0, NCM_INSTRUCTION_MAX_LENGTH - prefix.length - suffix.length);
  const customerAddress = String(address || "").replace(/\s+/g, " ").trim();
  return `${prefix}${customerAddress.slice(0, addressLength)}${suffix}`;
};

export const normalizeNcmPackageName = (value, fallback = "Box") => {
  const packageName = String(value ?? "").trim() || fallback;
  return packageName.slice(0, 50);
};

export const validateNcmPackageName = (value, fallback = "Box") => {
  const packageName = String(value ?? "").trim() || fallback;
  if (packageName.length > 50) {
    throw Object.assign(new Error("NCM package name cannot exceed 50 characters."), {
      code: "NCM_PACKAGE_NAME_TOO_LONG",
    });
  }
  return packageName;
};

export const validateCodTransferBankDetails = ({ bankName, bankAccountName, bankAccountNumber } = {}) => {
  const bankTextPattern = /^[\p{L}\p{M}][\p{L}\p{M}\s.'’&()-]*$/u;
  const digitPattern = /^\d+$/;
  const normalized = {
    bankName: typeof bankName === "string" ? bankName.trim() : "",
    bankAccountName: typeof bankAccountName === "string" ? bankAccountName.trim() : "",
    bankAccountNumber: typeof bankAccountNumber === "string" ? bankAccountNumber.trim() : "",
  };

  if (!normalized.bankName || !bankTextPattern.test(normalized.bankName) || normalized.bankName.length > 191) {
    throw Object.assign(new Error("Bank name must contain text only and be 191 characters or fewer."), {
      code: "INVALID_COD_BANK_DETAILS",
      statusCode: 400,
    });
  }
  if (!normalized.bankAccountName || !bankTextPattern.test(normalized.bankAccountName) || normalized.bankAccountName.length > 191) {
    throw Object.assign(new Error("Account holder name must contain text only and be 191 characters or fewer."), {
      code: "INVALID_COD_BANK_DETAILS",
      statusCode: 400,
    });
  }
  if (!normalized.bankAccountNumber || !digitPattern.test(normalized.bankAccountNumber) || normalized.bankAccountNumber.length > 64) {
    throw Object.assign(new Error("Bank account number must contain digits only and be 64 characters or fewer."), {
      code: "INVALID_COD_BANK_DETAILS",
      statusCode: 400,
    });
  }
  return normalized;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

const getConfig = () => {
  const rawBaseUrl = String(process.env.NCM_API_BASE_URL || "").trim();
  if (!rawBaseUrl) {
    throw Object.assign(new Error("NCM_API_BASE_URL is not configured."), {
      code: "NCM_API_BASE_URL_MISSING",
    });
  }

  let baseUrl;
  try {
    baseUrl = new URL(rawBaseUrl);
  } catch {
    throw Object.assign(new Error("NCM_API_BASE_URL must be an absolute HTTPS URL."), {
      code: "NCM_API_BASE_URL_INVALID",
    });
  }
  if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password) {
    throw Object.assign(new Error("NCM_API_BASE_URL must be an HTTPS URL without embedded credentials."), {
      code: "NCM_API_BASE_URL_INVALID",
    });
  }

  return {
    baseUrl: baseUrl.toString().replace(/\/$/, ""),
    token: process.env.NCM_API_TOKEN || "",
  };
};

const sanitizeUrl = (url) => url.replace(/([?&]token=)[^&]+/i, "$1[REDACTED]");

export const getNcmErrorMessage = (error) => {
  const response = error?.response;
  const detail = response && typeof response === "object"
    ? response.Error || response.error || response.detail || response.message || response.Message || response.raw
    : response;
  const readableDetail = detail && typeof detail === "object" ? JSON.stringify(detail) : String(detail || "").trim();
  return `${error?.message || "NCM request failed"}${readableDetail ? `: ${readableDetail}` : ""}`.slice(0, 4000);
};

export const extractNcmCharge = (payload) => {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const charge = Number(
    data?.delivery_charge ?? data?.deliveryCharge ?? data?.shipping_charge ?? data?.shippingCharge ?? data?.charge ?? data?.amount,
  );
  return Number.isFinite(charge) && charge >= 0 ? charge : null;
};

export const extractNcmDeliveryCharge = (payload) => {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const rawCharge = data?.delivery_charge ?? data?.deliveryCharge;
  if (rawCharge === undefined || rawCharge === null || rawCharge === "") return null;
  const charge = Number(rawCharge);
  return Number.isFinite(charge) && charge >= 0 ? Number(charge.toFixed(2)) : null;
};

export const extractNcmPaymentStatus = (payload) => {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  if (!data || typeof data !== "object") return null;
  const raw = data.payment_status ?? data.paymentStatus ?? data.cod_payment_status ?? data.codPaymentStatus;
  const status = String(raw || "").trim().toUpperCase();
  return status || null;
};

export const isNcmCustomerCodCollectionConfirmed = (status) =>
  ["COD TRANSFER PENDING", "COMPLETED"].includes(String(status || "").trim().toUpperCase());

export const isNcmCodRemittanceConfirmed = (status) =>
  String(status || "").trim().toUpperCase() === "COMPLETED";

export const extractNcmDeliveryPricing = (payload, { allowGenericDiscount = false } = {}) => {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  if (!data || typeof data !== "object") return null;

  const readAmount = (keys) => {
    for (const key of keys) {
      if (data[key] === undefined || data[key] === null || data[key] === "") continue;
      const amount = Number(data[key]);
      if (Number.isFinite(amount) && amount >= 0) return Number(amount.toFixed(2));
    }
    return null;
  };
  const grossCharge = readAmount([
    "delivery_charge_before_discount",
    "deliveryChargeBeforeDiscount",
    "original_delivery_charge",
    "originalDeliveryCharge",
    "regular_delivery_charge",
    "regularDeliveryCharge",
    "base_delivery_charge",
    "baseDeliveryCharge",
    "list_delivery_charge",
    "listDeliveryCharge",
    "gross_delivery_charge",
    "grossDeliveryCharge",
  ]);
  const netCharge = readAmount([
    "net_delivery_charge",
    "netDeliveryCharge",
    "discounted_delivery_charge",
    "discountedDeliveryCharge",
    "final_delivery_charge",
    "finalDeliveryCharge",
    "payable_delivery_charge",
    "payableDeliveryCharge",
    "delivery_charge_after_discount",
    "deliveryChargeAfterDiscount",
  ]);
  const listedCharge = readAmount([
    "delivery_charge",
    "deliveryCharge",
    "shipping_charge",
    "shippingCharge",
    "charge",
    "amount",
  ]);
  const discountKeys = [
    "delivery_discount",
    "deliveryDiscount",
    "delivery_discount_amount",
    "deliveryDiscountAmount",
    "discount_amount",
    "discountAmount",
  ];
  if (allowGenericDiscount) discountKeys.push("discount");
  const reportedDiscount = readAmount(discountKeys);

  if (grossCharge === null && netCharge === null && listedCharge === null) return null;

  const explicitGross = grossCharge;
  let actualNetCharge = netCharge;
  let originalCharge = explicitGross;
  if (actualNetCharge === null && listedCharge !== null) {
    if (explicitGross !== null && listedCharge < explicitGross) {
      actualNetCharge = listedCharge;
    } else {
      actualNetCharge = Math.max(0, listedCharge - (reportedDiscount || 0));
      if (originalCharge === null) originalCharge = listedCharge;
    }
  }
  if (originalCharge === null) {
    originalCharge = actualNetCharge + (reportedDiscount || 0);
  }
  const discountAmount = reportedDiscount === null
    ? Number(Math.max(0, originalCharge - actualNetCharge).toFixed(2))
    : reportedDiscount;
  if (discountAmount > originalCharge || actualNetCharge > originalCharge) return null;

  return {
    chargeBeforeDiscount: Number(originalCharge.toFixed(2)),
    discountAmount: Number(discountAmount.toFixed(2)),
    actualCharge: Number(actualNetCharge.toFixed(2)),
  };
};

export const getNcmResponseRejection = (payload) => {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  if (data?.success === false) return String(data.detail || data.message || data.error || "NCM rejected the request");
  if (data?.vendor_return === false) return String(data.message || "NCM did not mark this order for return");
  if (data?.Error) return typeof data.Error === "string" ? data.Error : JSON.stringify(data.Error);
  const message = String(data?.detail || data?.error || data?.message || data?.Message || "").trim();
  return /^(error|failed|failure|invalid|rejected)\b/i.test(message) ? message : null;
};

const requestNcmOnce = async (path, { method = "GET", query, body } = {}) => {
  const { baseUrl, token } = getConfig();
  const timeoutMs = Number(process.env.NCM_API_TIMEOUT_MS || DEFAULT_REQUEST_TIMEOUT_MS);
  if (!token) {
    throw Object.assign(new Error("NCM_API_TOKEN is not configured"), {
      code: "NCM_API_TOKEN_MISSING",
    });
  }

  const url = new URL(`${baseUrl}${path}`);
  Object.entries(query || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, value);
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    logger.info("NCM request started", {
      method,
      path: url.pathname,
    });

    const response = await fetch(url, {
      method,
      signal: controller.signal,
      headers: {
        Authorization: `Token ${token}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text.slice(0, 2000) };
    }

    if (!response.ok) {
      const error = new Error(`NCM request failed with HTTP ${response.status}`);
      error.code = `NCM_HTTP_${response.status}`;
      error.httpStatus = response.status;
      error.response = data;

      logger.error("NCM request failed", {
        method,
        path: url.pathname,
        httpStatus: response.status,
      });
      throw error;
    }

    logger.info("NCM request succeeded", {
      method,
      path: url.pathname,
      httpStatus: response.status,
    });

    return { data, httpStatus: response.status, url: sanitizeUrl(url.toString()) };
  } catch (error) {
    logger.error("NCM request exception", {
      method,
      path: url.pathname,
      errorName: error.name,
      errorCode: error.code,
    });
    if (error.name === "AbortError") {
      const timeoutError = new Error("NCM request timed out");
      timeoutError.code = "NCM_TIMEOUT";
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
};

const requestNcm = async (path, options = {}) => {
  const configuredAttempts = Number(process.env.NCM_HTTP_MAX_ATTEMPTS || 3);
  const maximumAttempts = Number.isInteger(configuredAttempts) ? Math.max(1, Math.min(5, configuredAttempts)) : 3;
  const configuredDelay = Number(process.env.NCM_HTTP_RETRY_DELAY_MS || 200);
  const delayBaseMs = Number.isFinite(configuredDelay) ? Math.max(0, configuredDelay) : 200;
  const attemptHistory = [];

  for (let attemptNumber = 1; attemptNumber <= maximumAttempts; attemptNumber += 1) {
    try {
      const result = await requestNcmOnce(path, options);
      attemptHistory.push({ attemptNumber, httpStatus: result.httpStatus, result: "SUCCESS", response: result.data });
      return { ...result, attemptHistory };
    } catch (error) {
      const isServerFailure = Number(error.httpStatus) >= 500 && Number(error.httpStatus) < 600;
      const isReadOnlyRequest = String(options.method || "GET").toUpperCase() === "GET";
      attemptHistory.push({
        attemptNumber,
        httpStatus: error.httpStatus || null,
        result: isServerFailure ? "SERVER_ERROR" : "FAILED",
        errorCode: error.code || null,
        errorMessage: error.message,
        response: error.response || null,
      });
      error.attemptHistory = attemptHistory;
      if (!isReadOnlyRequest || !isServerFailure || attemptNumber === maximumAttempts) {
        if (!isReadOnlyRequest && (!error.httpStatus || isServerFailure)) {
          error.outcomeUnknown = true;
        }
        throw error;
      }
      const delayMs = delayBaseMs * (2 ** (attemptNumber - 1));
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error("NCM request attempts exhausted");
};

export const getBranches = () => requestNcm("/api/v2/branches");
export const getAssignedBranches = () => requestNcm("/api/v2/vendor/assigned-branches");
export const getVendorStaffs = (query) => requestNcm("/api/v2/vendor/staffs", { query });

export const getNcmBranchRows = (response) => {
  const payload = response?.data ?? response;
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.results)) return payload.results;
  if (Array.isArray(payload?.branches)) return payload.branches;
  return [];
};

export const getNcmBranchName = (branch) => String(
  typeof branch === "string"
    ? branch
    : branch?.name || branch?.branch_name || branch?.branchName || branch?.branch || branch?.code || ""
).trim().toUpperCase();

export const getNcmCoveredAreas = (branch) => {
  const raw = branch?.areas_covered ?? branch?.covered_areas ?? branch?.coveredAreas ?? [];
  const values = Array.isArray(raw) ? raw : String(raw || "").split(/[,;|]/);
  return [...new Set(values
    .map((value) => typeof value === "object" ? value?.name || value?.area || value?.title : value)
    .map((value) => String(value || "").trim().toUpperCase())
    .filter(Boolean))].sort();
};

export const shippingRateTypeForNcm = (deliveryType = "Door2Door") => ({
  Door2Door: "Pickup/Collect",
  Branch2Door: "Send Branch2Door",
  Door2Branch: "D2B",
  Branch2Branch: "B2B",
}[deliveryType] || "Pickup/Collect");
export const getShippingRate = ({ creation, destination, type }) =>
  requestNcm("/api/v1/shipping-rate", {
    query: { creation, destination, type: shippingRateTypeForNcm(type) },
  });
export const createOrder = (payload) => requestNcm("/api/v1/order/create", { method: "POST", body: payload });
export const createOrderOnce = (payload) =>
  requestNcmOnce("/api/v1/order/create", { method: "POST", body: payload });
export const getOrder = (orderId) => requestNcm("/api/v1/order", { query: { id: orderId } });
export const getOrderStatus = (orderId) =>
  requestNcm("/api/v1/order/status", { query: { id: orderId } });
export const getBulkOrderStatuses = (orders) =>
  requestNcm("/api/v1/orders/statuses", { method: "POST", body: { orders } });
export const getOrderComments = (orderId) =>
  requestNcm("/api/v1/order/comment", { query: { id: orderId } });
export const getBulkOrderComments = () => requestNcm("/api/v1/order/getbulkcomments");
export const createOrderComment = ({ orderid, comments }) =>
  requestNcm("/api/v1/comment", { method: "POST", body: { orderid, comments } });
export const requestOrderReturn = ({ pk, comment }) =>
  requestNcm("/api/v2/vendor/order/return", { method: "POST", body: { pk, comment } });
export const requestOrderReturnOnce = ({ pk, comment }) =>
  requestNcmOnce("/api/v2/vendor/order/return", { method: "POST", body: { pk, comment } });
export const createExchangeOrder = ({ pk }) =>
  requestNcm("/api/v2/vendor/order/exchange-create", { method: "POST", body: { pk } });
export const redirectOrder = (payload) =>
  requestNcm("/api/v2/vendor/order/redirect", { method: "POST", body: payload });
export const getOrderLabel = (orderId) => requestNcm(`/api/v2/vendor/order/label/${orderId}`);
export const getOrderLabels = (ids) => requestNcm("/api/v2/vendor/order/label/", { method: "POST", body: { ids } });
export const configureWebhook = ({ webhook_url }) =>
  requestNcm("/api/v2/vendor/webhook", { method: "POST", body: { webhook_url } });
export const testWebhook = ({ webhook_url }) =>
  requestNcm("/api/v2/vendor/webhook/test", { method: "POST", body: { webhook_url } });
export const createVendorTicket = (payload) =>
  requestNcm("/api/v2/vendor/ticket/create/new", { method: "POST", body: payload });
export const createCodTransferTicket = (bankDetails) => {
  const payload = validateCodTransferBankDetails(bankDetails);
  return requestNcm("/api/v2/vendor/ticket/cod/create", {
    method: "POST",
    body: payload,
  });
};
export const closeVendorTicket = (ticketId) =>
  requestNcm(`/api/v2/vendor/ticket/close/${ticketId}`, { method: "POST", body: { pk: ticketId } });
export const getTicketDetail = (ticketId) => requestNcm(`/api/v1/tickets/${ticketId}/detail`);
export const createTicketResponse = (ticketId, message) =>
  requestNcm(`/api/v1/vendor/tickets/${ticketId}/response`, { method: "POST", body: { message } });
export const getVendorCustomers = (query) => requestNcm("/api/v2/vendor/customers", { query });
export const getVendorCustomerDetail = (customerId) => requestNcm(`/api/v2/vendor/customers/${customerId}/detail`);
export const getCustomerRatings = (phone) => requestNcm("/api/v2/vendor/ratings", { query: { phone } });

export { requestNcm };
