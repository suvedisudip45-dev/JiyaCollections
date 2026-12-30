import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { buildNcmCustomerPickupInstruction, createExchangeOrder, createNcmVendorReference, createOrderComment, createOrderOnce, extractNcmDeliveryCharge, getNcmErrorMessage, getNcmResponseRejection, getOrder, getOrderStatus, getShippingRate, normalizeNcmInstruction } from "./ncmClient.js";
import { syncProductStock } from "./stockSyncService.js";
import { postAdminCustomerRefundAccounting } from "./customerRefundAccountingService.js";
import { calculateCustomerReturnRefundPolicy } from "./customerReturnWorkflowService.js";
import {
  allocateLineValueForQuantity,
  resolveOrderLineFinancialValues,
} from "./orderLinePricingService.js";
import { assertDistributorOrderScansComplete } from "./distributorOrderScanService.js";
import {
  getOriginalDeliveryDistributorId,
  isOrderDeliveredForReturnExchange,
  resolveReturnExchangeRoute,
} from "./returnExchangeRouting.js";
import { cancelUnfulfilledMarketingCardGiftForReturn } from "./giftService.js";
import { recordSystemAudit } from "./auditService.js";
import {
  getMarketingCardRewardSnapshot,
  releaseMarketingCardExchangeLock,
  suspendMarketingCardRewardForReturn,
} from "./marketingCardRewardSuspensionService.js";
import {
  buildNcmDistributorPickupRedirectPayload,
  ensureNcmExchangeReplacementCod,
  getDistributorNcmPickupRecipient,
  NCM_DISTRIBUTOR_PICKUP_SELECT,
  redirectNcmReturnPickup,
} from "./ncmReturnPickupService.js";
import {
  postNcmExchangeCodReceivable,
  postOrderExchangeAccounting,
} from "./accountingPostingEngine.js";
import {
  createReturnExchangeSettlementPayable,
  postReturnExchangeSettlementAccounting,
  resolveReturnExchangeSettlementRate,
} from "./returnExchangeSettlementService.js";
import {
  createAdminPortalNotifications,
  createCustomerOrderNotification,
  createPortalNotificationForProfile,
} from "./portalNotificationService.js";
import {
  ACTIVE_EXCHANGE_CLAIM_STATES,
  getDeliveredExchangeReplacementItems,
  lockAndGetOrderReturnExchangeClaims,
} from "./returnExchangeClaims.js";
import { recordNcmStatusHistory } from "./ncmStatusHistoryService.js";
import { getExchangeCustomerSettlementAmount } from "./exchangeCustomerSettlement.js";
import { validateCustomerReturnExchangeEvidence } from "../utils/customerReturnExchangeEvidence.js";
import {
  canAutomaticallyCreateNcmExchange,
  compareNcmReplacementItems,
} from "./ncmExchangeReplacementVerification.js";
import { getNcmCustomerRecipient } from "./ncmExchangeRecipient.js";
import { resolveOrderTaxPoint, resolveOutputVatRatePercent } from "./sellerTaxProfileService.js";
import {
  assertCustomerReturnExchangeWindowOpen,
  recordAdminReturnExchangeWindowOverride,
  snapshotReturnExchangeWindow,
} from "./productReturnExchangeWindow.js";
import {
  confirmHeldExchangeItemsDelivered,
  consumeExchangeReplacementInventory,
  dispatchHeldExchangeItemsToCustomer,
  receiveExchangeItemsIntoHold,
  releaseExchangeReplacementInventory,
  reserveExchangeReplacementInventory,
  restockExchangeItemsFromHold,
} from "./exchangeInventoryService.js";

const ACTIVE_STATUSES = ACTIVE_EXCHANGE_CLAIM_STATES;
const REASONS = new Set(["SIZE_OR_FIT", "DEFECTIVE", "WRONG_ITEM", "DAMAGED_IN_TRANSIT", "STITCHING_DEFECT", "THREADING_ISSUE", "OTHER"]);
const WARRANTY_REASONS = new Set(["STITCHING_DEFECT", "THREADING_ISSUE"]);
const runSerializable = (client, callback) => (
  typeof client.$transaction === "function"
    ? client.$transaction(callback, { isolationLevel: "Serializable" })
    : callback(client)
);
const NCM_EXCHANGE_NORMALIZATION_RETRY_PREFIXES = [
  "NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED:",
  "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED:",
  "NCM_EXCHANGE_COD_AMOUNT_UNAVAILABLE:",
  "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_INCOMPLETE:",
  "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_MISMATCH:",
  "NCM_WAYBILL_LABEL_LOOKUP_FAILED:",
  "NCM_WAYBILL_LABEL_INVALID:",
];

const canRetryNcmExchange = (request) => (
  request.deliveryRoute === "NCM" && (
    ["APPROVED", "NCM_REJECTED", "NCM_MANUAL_REQUIRED"].includes(request.status) ||
    (
      request.status === "NCM_CREATED" &&
      NCM_EXCHANGE_NORMALIZATION_RETRY_PREFIXES.some((prefix) =>
        String(request.ncmSubmissionError || "").startsWith(prefix)
      )
    )
  )
);

const parseCustomerExchangeCharge = (value) => {
  const raw = String(value ?? "0").trim();
  if (!/^\d{1,18}(?:\.\d{1,2})?$/.test(raw)) {
    throw fail("Customer exchange charge must be a non-negative amount with no more than two decimal places.", "INVALID_EXCHANGE_CUSTOMER_CHARGE");
  }
  const amount = new Prisma.Decimal(raw);
  if (!amount.isFinite() || amount.isNegative()) {
    throw fail("Customer exchange charge must be a non-negative amount.", "INVALID_EXCHANGE_CUSTOMER_CHARGE");
  }
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
};

const parseArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const resolveNcmExchangeReplacementCodAmount = async (tx, request) => {
  const settlementAmount = getExchangeCustomerSettlementAmount(request);
  if (request.deliveryRoute !== "NCM" || !settlementAmount.isPositive()) return 0;
  const legacyDistributorCollection = await tx.distributorCashEvent.findFirst({
    where: {
      orderExchangeRequestId: request.id,
      eventType: "EXCHANGE_UPGRADE_COLLECTION",
      status: { in: ["VERIFIED", "POSTED"] },
    },
    select: { id: true },
  });
  if (legacyDistributorCollection) return 0;
  return Number(new Prisma.Decimal(String(request.priceDifferenceCodAmount ?? settlementAmount)).toFixed(2));
};

const getNcmCustomerAddress = (order) => {
  const address = order?.address;
  if (address && typeof address === "object" && !Array.isArray(address)) return address;
  if (typeof address === "string") {
    try {
      const parsed = JSON.parse(address);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      throw fail("The original customer delivery address is invalid for NCM exchange booking.", "NCM_EXCHANGE_CUSTOMER_ADDRESS_INVALID", 409);
    }
  }
  throw fail("The original customer delivery address is unavailable for NCM exchange booking.", "NCM_EXCHANGE_CUSTOMER_ADDRESS_INVALID", 409);
};

const formatExchangeItemsForNcm = (items) => parseArray(items)
  .map((item) => [
    `${Number(item.quantity || 0)} x ${String(item.name || item.productId || "Product").trim()}`,
    item.size ? `Size ${String(item.size).trim()}` : "",
    item.color ? `Color ${String(item.color).trim()}` : "",
  ].filter(Boolean).join(", "))
  .join("; ")
  .slice(0, 350);

const extractNcmCreatedOrderId = (payload) => {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const id = Number(data?.orderid ?? data?.order_id ?? data?.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const extractStandardExchangeWaybillIds = (responseJson) => {
  const creation = responseJson?.ncmOrderCreation;
  const returnOrderId = extractNcmCreatedOrderId(creation?.returnOrder);
  const replacementOrderId = extractNcmCreatedOrderId(creation?.replacementOrder);
  return returnOrderId && replacementOrderId && returnOrderId !== replacementOrderId
    ? { returnOrderId, replacementOrderId }
    : null;
};

const replacementRecipientMatchesPayload = (payload, recipient) => (
  ["name", "phone", "address"].every((key) =>
    String(payload?.[key] || "").trim().replace(/\s+/g, " ").toLowerCase() ===
    String(recipient?.[key] || "").trim().replace(/\s+/g, " ").toLowerCase()
  )
);

const normalizeDistributorNcmExchangePackageDetails = (details) => {
  const packageWeight = Number(details?.packageWeight);
  const productDescription = String(details?.productDescription || "").trim();
  const deliveryInstruction = String(details?.deliveryInstruction || "").replace(/\s+/g, " ").trim();
  if (!Number.isFinite(packageWeight) || packageWeight < 0.1 || packageWeight > 1000) {
    throw fail("NCM exchange package weight must be between 0.1 and 1000 kg.", "NCM_EXCHANGE_PACKAGE_WEIGHT_INVALID", 400);
  }
  if (!productDescription || productDescription.length > 300) {
    throw fail("Enter a product description of 1 to 300 characters.", "NCM_EXCHANGE_PACKAGE_DESCRIPTION_INVALID", 400);
  }
  if (deliveryInstruction.length > 100) {
    throw fail("NCM delivery instructions cannot exceed 100 characters.", "NCM_EXCHANGE_DELIVERY_INSTRUCTION_INVALID", 400);
  }
  return {
    packageWeight,
    productDescription,
    deliveryInstruction: normalizeNcmInstruction(deliveryInstruction),
  };
};

const buildStandardNcmExchangeOrderPayloads = ({ request, distributor, replacementCodAmount, packageDetails }) => {
  const orderAddress = getNcmCustomerAddress(request.order);
  const customer = getNcmCustomerRecipient(request.order);
  const distributorRecipient = getDistributorNcmPickupRecipient(distributor, { useBusinessContact: true });
  const customerBranch = String(orderAddress.ncmBranch || orderAddress.city || orderAddress.district || "").trim().toUpperCase();
  const distributorBranch = String(distributor.ncmPickupBranch || "").trim().toUpperCase();
  if (!customerBranch || !distributorBranch) {
    throw fail("The customer and original distributor NCM branches are required for automatic exchange booking.", "NCM_EXCHANGE_BRANCH_REQUIRED", 409);
  }

  const returnItems = parseArray(request.items);
  const replacementItems = parseArray(request.replacementItems).length
    ? parseArray(request.replacementItems)
    : returnItems;
  const returnSummary = formatExchangeItemsForNcm(returnItems);
  const returnPayload = {
    name: distributorRecipient.name,
    phone: distributorRecipient.phone,
    phone2: "",
    cod_charge: "0",
    address: distributorRecipient.address,
    fbranch: customerBranch,
    branch: distributorBranch,
    package: `Exchange return ${request.id.slice(0, 8)}: ${returnSummary}`.slice(0, 500),
    package_type: "Box",
    handling: "Non-Fragile",
    vref_id: createNcmVendorReference("X", request.id, "R"),
    instruction: buildNcmCustomerPickupInstruction(customer),
    delivery_type: "Door2Door",
    weight: "1",
  };

  const replacementSummary = formatExchangeItemsForNcm(replacementItems);
  const replacementPayload = {
    name: customer.name,
    phone: customer.phone,
    phone2: String(orderAddress.phone2 || ""),
    cod_charge: String(Number(replacementCodAmount).toFixed(2)),
    address: customer.address,
    fbranch: distributorBranch,
    branch: customerBranch,
    package: `Exchange replacement ${request.id.slice(0, 8)}: ${packageDetails?.productDescription || replacementSummary}${packageDetails ? `; ${replacementSummary}` : ""}`.slice(0, 500),
    package_type: "Box",
    handling: "Non-Fragile",
    vref_id: createNcmVendorReference("X", request.id, "P"),
    instruction: packageDetails?.deliveryInstruction || normalizeNcmInstruction(`Exchange replacement. Verify items: ${replacementSummary}.`),
    delivery_type: "Door2Door",
    weight: String(packageDetails?.packageWeight ?? 1),
  };
  return { returnPayload, replacementPayload };
};

const normalizeNcmExchangeWaybills = async ({
  returnOrderId,
  replacementOrderId,
  replacementCodAmount = 0,
  vendorReference,
  distributor,
  replacementRecipient,
  allowReturnRedirect = true,
  allowReplacementRedirect = true,
  allowMissingReplacementRecipientWhenCodMatches = false,
  redirect,
  fetchLabel,
  fetchOrder,
  initialReturnDetailResult,
  initialReplacementDetailResult,
}) => {
  const returnPickup = await redirectNcmReturnPickup({
    ncmOrderId: returnOrderId,
    vendorReference,
    distributor,
    codCharge: 0,
    useBusinessContact: true,
    allowRedirect: allowReturnRedirect,
    ...(redirect ? { redirect } : {}),
    ...(fetchLabel ? { fetchLabel } : {}),
  });
  let replacementCod;
  try {
    replacementCod = await ensureNcmExchangeReplacementCod({
      ncmOrderId: replacementOrderId,
      expectedCod: replacementCodAmount,
      expectedRecipient: replacementRecipient,
      allowMissingRecipientWhenCodMatches: allowMissingReplacementRecipientWhenCodMatches,
      allowRedirect: allowReplacementRedirect,
      ...(redirect ? { redirect } : {}),
      ...(fetchLabel ? { fetchLabel } : {}),
    });
  } catch (error) {
    error.priorWaybillStates = [{ waybillRole: "RETURN", redirectOutcome: "VERIFIED" }];
    throw error;
  }
  const [latestReturnDetail, latestReplacementDetail] = await Promise.allSettled([
    (fetchOrder || getOrder)(returnOrderId),
    (fetchOrder || getOrder)(replacementOrderId),
  ]);
  const returnDetail = latestReturnDetail.status === "fulfilled" ? latestReturnDetail : initialReturnDetailResult || latestReturnDetail;
  const replacementDetail = latestReplacementDetail.status === "fulfilled" ? latestReplacementDetail : initialReplacementDetailResult || latestReplacementDetail;
  const returnData = returnDetail.status === "fulfilled" ? returnDetail.value.data : null;
  const replacementData = replacementDetail.status === "fulfilled" ? replacementDetail.value.data : null;
  const returnCharge = extractNcmDeliveryCharge(returnData);
  const replacementCharge = extractNcmDeliveryCharge(replacementData);
  const totalCharge = returnCharge !== null && replacementCharge !== null
    ? Number((returnCharge + replacementCharge).toFixed(2))
    : null;

  return {
    returnPickup,
    replacementCod,
    returnDetail,
    replacementDetail,
    returnCharge,
    replacementCharge,
    totalCharge,
  };
};

const normalized = (value) => String(value || "").trim().toLowerCase();
const itemKey = (item) => [item.productId, normalized(item.size), normalized(item.color)].join("|");
const claimItemKey = (item) => `${itemKey(item)}|${String(item.sourceExchangeRequestId || "")}`;
const fail = (message, code, status = 400) => Object.assign(new Error(message), { code, status });

export const buildExchangeConversionReturnItems = ({
  items,
  inspectedItems = [],
  deliveryRoute,
  inspectionResult,
}) => {
  const inspectionRowsByItem = new Map();
  for (const item of parseArray(inspectedItems)) {
    const key = itemKey(item);
    const rows = inspectionRowsByItem.get(key) || [];
    rows.push(item);
    inspectionRowsByItem.set(key, rows);
  }

  return parseArray(items).flatMap((item) => {
    const inspectedRows = inspectionRowsByItem.get(itemKey(item));
    const expectedQuantity = new Prisma.Decimal(String(item.quantity || 0));
    if (
      !expectedQuantity.isFinite() ||
      !expectedQuantity.isInteger() ||
      !expectedQuantity.greaterThan(0)
    ) {
      throw fail("The original exchange item quantity is invalid.", "EXCHANGE_CONVERSION_ITEM_VALUE_INVALID", 409);
    }
    const inspectedQuantity = (inspectedRows || []).reduce(
      (total, row) => total.plus(new Prisma.Decimal(String(row.quantity || 0))),
      new Prisma.Decimal(0),
    );
    if (
      deliveryRoute === "DISTRIBUTOR" &&
      (!inspectedRows || !inspectedQuantity.equals(expectedQuantity))
    ) {
      throw fail("Distributor inspection quantities do not reconcile to the original exchange items.", "EXCHANGE_CONVERSION_INSPECTION_MISMATCH", 409);
    }
    const conditions = inspectedRows?.length
      ? inspectedRows.map((row) => ({
          quantity: new Prisma.Decimal(String(row.quantity || 0)),
          condition: String(row.condition || "").toUpperCase() === "GOOD"
            ? "RESTOCKABLE"
            : String(row.condition || "").toUpperCase(),
        }))
      : [{
          quantity: expectedQuantity,
          condition: String(inspectionResult).toUpperCase() === "RESTOCKABLE"
            ? "RESTOCKABLE"
            : "DAMAGED",
        }];
    const itemNetAmount = item.returnableNetAmount === undefined
      ? new Prisma.Decimal(String(item.unitPrice ?? item.purchasedUnitPrice ?? 0))
        .mul(expectedQuantity)
      : new Prisma.Decimal(String(item.returnableNetAmount));
    if (!itemNetAmount.isFinite() || itemNetAmount.isNegative()) {
      throw fail("The original exchange net line value is invalid.", "EXCHANGE_CONVERSION_ITEM_VALUE_INVALID", 409);
    }
    let claimedQuantity = new Prisma.Decimal(0);
    return conditions.map((condition) => {
      if (
        !condition.quantity.isFinite() ||
        !condition.quantity.isInteger() ||
        !condition.quantity.greaterThan(0)
      ) {
        throw fail("The inspected exchange item quantity is invalid.", "EXCHANGE_CONVERSION_INSPECTION_MISMATCH", 409);
      }
      const refundValue = allocateLineValueForQuantity({
        lineTotal: itemNetAmount.toFixed(2),
        lineQuantity: expectedQuantity.toFixed(0),
        offsetQuantity: claimedQuantity.toFixed(0),
        quantity: condition.quantity.toFixed(0),
      });
      claimedQuantity = claimedQuantity.plus(condition.quantity);
      return {
        ...item,
        quantity: condition.quantity.toNumber(),
        returnableNetAmount: refundValue.toFixed(2),
        refundAmount: refundValue.toNumber(),
        condition: condition.condition,
      };
    });
  });
};

export const normalizeNcmExchangeCodAmount = (value, maximumAmount) => {
  let amount;
  try {
    amount = new Prisma.Decimal(String(value));
  } catch {
    throw fail("Enter a valid replacement COD amount.", "NCM_EXCHANGE_COD_AMOUNT_INVALID");
  }
  const maximum = new Prisma.Decimal(String(maximumAmount || 0)).toDecimalPlaces(2);
  const normalizedAmount = amount.toDecimalPlaces(2);
  if (
    !amount.isFinite() ||
    amount.isNegative() ||
    !amount.equals(normalizedAmount) ||
    normalizedAmount.greaterThan(maximum)
  ) {
    throw fail(
      `Replacement COD must be between 0 and ${maximum.toFixed(2)}.`,
      "NCM_EXCHANGE_COD_AMOUNT_INVALID",
    );
  }
  return normalizedAmount;
};

export const calculateExchangeCancellationSettlement = ({
  approvedReturnRefund,
  verifiedExchangeSettlement = 0,
}) => {
  const returnRefund = new Prisma.Decimal(String(approvedReturnRefund || 0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const exchangeSettlement = new Prisma.Decimal(String(verifiedExchangeSettlement || 0))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  if (!returnRefund.isFinite() || returnRefund.isNegative() || !exchangeSettlement.isFinite()) {
    throw fail("Exchange cancellation amounts must be valid and non-negative for the return refund.", "EXCHANGE_CANCELLATION_AMOUNT_INVALID", 409);
  }
  const netCustomerRefund = returnRefund.plus(exchangeSettlement)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  return {
    approvedReturnRefund: returnRefund.toFixed(2),
    verifiedExchangeSettlement: exchangeSettlement.toFixed(2),
    customerPayableAmount: Prisma.Decimal.max(netCustomerRefund, 0).toFixed(2),
    customerReceivableAmount: Prisma.Decimal.max(netCustomerRefund.negated(), 0).toFixed(2),
    distributorPayableAmount: exchangeSettlement.isNegative() ? exchangeSettlement.abs().toFixed(2) : "0.00",
    distributorReceivableAmount: exchangeSettlement.isPositive() ? exchangeSettlement.toFixed(2) : "0.00",
  };
};

const addEvent = (tx, {
  exchangeRequestId,
  eventType,
  fromStatus = null,
  toStatus = null,
  actorId = null,
  actorRole = "SYSTEM",
  reason = null,
  metadata = undefined,
  idempotencyKey,
}) => tx.orderExchangeEvent.create({
  data: {
    exchangeRequestId,
    eventType,
    fromStatus,
    toStatus,
    actorId,
    actorRole,
    reason,
    ...(metadata === undefined ? {} : { metadata }),
    idempotencyKey,
  },
});

const persistCreatedNcmExchangeWaybill = async ({ requestId, attemptId, leg, ncmOrderId }) =>
  prisma.$transaction(async (tx) => {
    const isReturn = leg === "RETURN";
    const idField = isReturn ? "ncmReturnOrderId" : "ncmReplacementOrderId";
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: requestId, status: "SUBMITTING", [idField]: null },
      data: {
        [idField]: ncmOrderId,
      },
    });
    if (claimed.count !== 1) {
      const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
      if (Number(current?.[idField]) !== ncmOrderId) {
        throw fail("The exchange changed while saving an NCM waybill ID.", "EXCHANGE_NCM_WAYBILL_SAVE_CONFLICT", 409);
      }
      return current;
    }
    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    await addEvent(tx, {
      exchangeRequestId: requestId,
      eventType: isReturn ? "NCM_EXCHANGE_RETURN_WAYBILL_CREATED" : "NCM_EXCHANGE_REPLACEMENT_WAYBILL_CREATED",
      fromStatus: "SUBMITTING",
      toStatus: "SUBMITTING",
      metadata: { leg, ncmOrderId },
      idempotencyKey: `${attemptId}:${leg}:CREATED`,
    });
    return updated;
  }, { isolationLevel: "Serializable" });

export const requestHashFor = ({ orderId, reasonCode, reasonDetails, items, replacementItems, evidenceFingerprints = [] }) => createHash("sha256")
  .update(JSON.stringify({
    orderId,
    reasonCode,
    reasonDetails: String(reasonDetails || "").trim(),
    items: (Array.isArray(items) ? items : [])
      .map((item) => ({
        productId: String(item.productId || ""),
        size: String(item.size || "").trim(),
        color: String(item.color || "").trim(),
        quantity: Number(item.quantity || 0),
        sourceExchangeRequestId: String(item.sourceExchangeRequestId || ""),
      }))
      .sort((left, right) => claimItemKey(left).localeCompare(claimItemKey(right))),
    replacementItems: (Array.isArray(replacementItems) ? replacementItems : [])
      .map((item) => ({
        productId: String(item.productId || ""),
        size: String(item.size || "").trim(),
        color: String(item.color || "").trim(),
        quantity: Number(item.quantity || 0),
      }))
      .sort((left, right) => itemKey(left).localeCompare(itemKey(right))),
    evidenceFingerprints,
  }))
  .digest("hex");

export const buildExchangeNcmReturnComment = (request) => {
  const returnItems = parseArray(request.items)
    .map((item) => `${item.name || item.productId} ${item.size || ""} ${item.color || ""} x${item.quantity}`.trim())
    .join(", ");
  const replacementItems = parseArray(request.replacementItems)
    .map((item) => `${item.name || item.productId} ${item.size || ""} ${item.color || ""} x${item.quantity}`.trim())
    .join(", ");
  return [
    `Exchange return cause: ${request.reasonDetails || request.reasonCode || "Not provided"}`,
    returnItems ? `Returning: ${returnItems}` : "",
    replacementItems ? `Replacement requested: ${replacementItems}` : "",
  ].filter(Boolean).join(" | ").slice(0, 1000);
};

const findRequestDuplicate = async (client, requestKey, customerId, orderId, requestHash) => {
  const existing = await client.orderExchangeRequest.findUnique({ where: { requestKey } });
  if (!existing) return null;
  if (existing.customerId !== customerId || existing.orderId !== orderId) {
    throw fail("This request key was already used for a different order.", "IDEMPOTENCY_KEY_CONFLICT", 409);
  }
  if (existing.requestHash !== requestHash) {
    throw fail("This request key was already used with different exchange details.", "IDEMPOTENCY_KEY_CONFLICT", 409);
  }
  return existing;
};

export const snapshotRequestedItems = (orderItems, requestedItems, priorExchanges) => {
  const purchased = new Map();
  for (const item of parseArray(orderItems)) {
    const productId = String(item.productId || item._id || item.id || "");
    if (!productId) continue;
    const snapshot = {
      productId,
      name: String(item.name || "Product"),
      size: String(item.size || ""),
      color: String(item.color || ""),
      quantity: Math.max(0, Number(item.quantity || 0)),
      unitPrice: Number(item.purchasedUnitPrice ?? item.price ?? 0),
      unitCostPrice: item.unitCostPrice ?? item.agreedUnitCogsVatInclusiveAtAcceptance ?? item.costPrice ?? null,
      returnableNetLineTotal: new Prisma.Decimal(String(
        item.returnableNetLineTotal ??
          (Number(item.purchasedUnitPrice ?? item.price ?? 0) * Math.max(0, Number(item.quantity || 0))),
      )).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
      ...(item.returnExchangeWindowDays === undefined
        ? {}
        : { returnExchangeWindowDays: item.returnExchangeWindowDays }),
      ...(item.sourceExchangeRequestId ? { sourceExchangeRequestId: item.sourceExchangeRequestId } : {}),
      ...(item.returnExchangeDeliveredAt ? { returnExchangeDeliveredAt: item.returnExchangeDeliveredAt } : {}),
    };
    const key = claimItemKey(snapshot);
    const current = purchased.get(key);
    if (current) {
      current.quantity += snapshot.quantity;
      current.returnableNetLineTotal = current.returnableNetLineTotal.plus(snapshot.returnableNetLineTotal);
    }
    else purchased.set(key, snapshot);
  }

  const alreadyRequested = new Map();
  for (const exchange of priorExchanges) {
    for (const item of parseArray(exchange.items)) {
      const key = claimItemKey(item);
      alreadyRequested.set(key, (alreadyRequested.get(key) || 0) + Number(item.quantity || 0));
    }
  }

  const requested = new Map();
  for (const item of requestedItems) {
    const productId = String(item.productId || "");
    const key = claimItemKey({
      productId,
      size: item.size,
      color: item.color,
      sourceExchangeRequestId: item.sourceExchangeRequestId,
    });
    const quantity = Number(item.quantity);
    if (!productId || !Number.isInteger(quantity) || quantity <= 0) {
      throw fail("Choose a product and a positive whole-number quantity for each exchange item.", "INVALID_EXCHANGE_ITEMS");
    }
    requested.set(key, (requested.get(key) || 0) + quantity);
  }

  if (!requested.size) throw fail("Select at least one item to exchange.", "INVALID_EXCHANGE_ITEMS");

  return [...requested.entries()].map(([key, quantity]) => {
    const purchase = purchased.get(key);
    if (!purchase || quantity + (alreadyRequested.get(key) || 0) > purchase.quantity) {
      throw fail("The requested exchange quantity exceeds the quantity purchased or already requested.", "EXCHANGE_QUANTITY_EXCEEDED", 409);
    }
    const returnableNetAmount = allocateLineValueForQuantity({
      lineTotal: purchase.returnableNetLineTotal.toString(),
      lineQuantity: purchase.quantity,
      offsetQuantity: alreadyRequested.get(key) || 0,
      quantity,
    });
    return {
      ...purchase,
      quantity,
      returnableNetLineTotal: purchase.returnableNetLineTotal.toString(),
      returnableNetAmount: returnableNetAmount.toString(),
    };
  });
};

export const snapshotReplacementItems = ({ orderItems, requestedItems, replacementItems, catalogProducts }) => {
  const replacements = Array.isArray(replacementItems) && replacementItems.length
    ? replacementItems
    : requestedItems.map((item) => ({ productId: item.productId, size: item.size, color: item.color, quantity: item.quantity }));
  const requestedQuantity = requestedItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  const snapshots = replacements.map((item) => {
    const productId = String(item.productId || "");
    const quantity = Number(item.quantity);
    if (!productId || !Number.isInteger(quantity) || quantity <= 0) {
      throw fail("Choose a replacement product and a positive whole-number quantity.", "INVALID_EXCHANGE_REPLACEMENT");
    }
    const purchased = parseArray(orderItems).find((orderItem) => String(orderItem.productId || orderItem._id || orderItem.id || "") === productId);
    const catalogProduct = catalogProducts?.get(productId);
    if (!purchased && !catalogProduct) throw fail("Replacement items must use an active catalog product.", "INVALID_EXCHANGE_REPLACEMENT");
    if (catalogProduct && (catalogProduct.costPrice === null || catalogProduct.costPrice === undefined)) {
      throw fail(`The replacement catalog cost is unavailable for ${catalogProduct.name || productId}.`, "EXCHANGE_COST_SNAPSHOT_MISSING", 409);
    }
    return {
      productId,
      name: String(catalogProduct?.name || purchased?.name || "Product"),
      size: String(item.size || ""),
      color: String(item.color || ""),
      quantity,
      unitPrice: Number(catalogProduct?.price ?? purchased?.purchasedUnitPrice ?? purchased?.price ?? 0),
      unitCostPrice: catalogProduct?.costPrice ?? purchased?.unitCostPrice ?? purchased?.agreedUnitCogsVatInclusiveAtAcceptance ?? purchased?.costPrice ?? null,
      returnExchangeWindowDays: Number(
        catalogProduct?.returnExchangeWindowDays ?? purchased?.returnExchangeWindowDays ?? 7,
      ),
    };
  });
  const replacementQuantity = snapshots.reduce((sum, item) => sum + item.quantity, 0);
  if (requestedQuantity !== replacementQuantity) {
    throw fail("Replacement quantities must match the total returned quantity.", "EXCHANGE_REPLACEMENT_QUANTITY_MISMATCH");
  }
  return snapshots;
};

export const calculateExchangeItemValues = ({ requestedItems, replacementItems }) => {
  const totalOf = (items) => items.reduce(
    (total, item) => total.plus(
      new Prisma.Decimal(String(item.unitPrice ?? 0)).mul(
        new Prisma.Decimal(String(item.quantity ?? 0)),
      ),
    ),
    new Prisma.Decimal(0),
  ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  const originalTotalValue = totalOf(requestedItems);
  const replacementTotalValue = totalOf(replacementItems);
  return {
    originalTotalValue,
    replacementTotalValue,
    priceDifference: replacementTotalValue.minus(originalTotalValue)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
  };
};

const adjustReplacementInventory = async ({ tx, manufacturerId, items, direction }) => {
  if (!manufacturerId) throw fail("The order has no manufacturer inventory owner for replacement reservation.", "EXCHANGE_MANUFACTURER_MISSING", 409);
  for (const item of items) {
    const inventory = await tx.manufacturerInventory.findUnique({
      where: { manufacturerId_productId: { manufacturerId, productId: item.productId } },
    });
    if (!inventory) throw fail(`Replacement inventory is missing for ${item.name || item.productId}.`, "EXCHANGE_REPLACEMENT_STOCK_MISSING", 409);
    const variants = parseArray(inventory.variantsStock);
    const hasVariants = variants.length > 0;
    const matches = (variant) => normalized(variant.size || "Standard") === normalized(item.size || "Standard") && normalized(variant.color || "Standard") === normalized(item.color || "Standard");
    if (hasVariants) {
      const selected = variants.find(matches);
      if (!selected) throw fail(`The replacement size/color is unavailable for ${item.name}.`, "EXCHANGE_REPLACEMENT_VARIANT_MISSING", 409);
      const available = Number(selected.quantity || 0) - Number(selected.reservedQty || 0);
      if (direction === "reserve" && available < item.quantity) throw fail(`Insufficient replacement stock for ${item.name} (${item.size || "One size"} / ${item.color || "Standard"}).`, "EXCHANGE_REPLACEMENT_STOCK_UNAVAILABLE", 409);
      if (direction === "validate") continue;
      const updatedVariants = variants.map((variant) => matches(variant)
        ? { ...variant, reservedQty: Math.max(0, Number(variant.reservedQty || 0) + (direction === "reserve" ? item.quantity : -item.quantity)), ...(direction === "consume" ? { quantity: Math.max(0, Number(variant.quantity || 0) - item.quantity) } : {}) }
        : variant);
      await tx.manufacturerInventory.update({
        where: { manufacturerId_productId: { manufacturerId, productId: item.productId } },
        data: {
          ...(direction === "consume" ? { quantity: { decrement: item.quantity } } : {}),
          reservedQty: Math.max(0, inventory.reservedQty + (direction === "reserve" ? item.quantity : -item.quantity)),
          variantsStock: updatedVariants,
        },
      });
    } else {
      const available = inventory.quantity - inventory.reservedQty;
      if (direction === "reserve" && available < item.quantity) throw fail(`Insufficient replacement stock for ${item.name}.`, "EXCHANGE_REPLACEMENT_STOCK_UNAVAILABLE", 409);
      if (direction === "validate") continue;
      await tx.manufacturerInventory.update({
        where: { manufacturerId_productId: { manufacturerId, productId: item.productId } },
        data: {
          ...(direction === "consume" ? { quantity: { decrement: item.quantity } } : {}),
          reservedQty: Math.max(0, inventory.reservedQty + (direction === "reserve" ? item.quantity : -item.quantity)),
        },
      });
    }
  }
};

const reserveDistributorReplacementInventory = async ({ tx, distributorId, items }) => {
  return reserveExchangeReplacementInventory({ tx, distributorId, items });
};

const releaseDistributorReplacementInventory = async ({ tx, request }) => {
  const approval = await tx.orderExchangeEvent.findFirst({
    where: { exchangeRequestId: request.id, eventType: "APPROVE" },
    orderBy: { occurredAt: "desc" },
    select: { metadata: true },
  });
  const reservations = approval?.metadata?.replacementReservations;
  if (!Array.isArray(reservations) || !reservations.length) {
    throw fail("The exchange replacement reservation cannot be verified for release.", "EXCHANGE_RESERVATION_MISSING", 409);
  }
  await releaseExchangeReplacementInventory({ tx, reservations, requestId: request.id });
};

export const createCustomerExchangeRequest = async ({
  customerId,
  orderId,
  requestKey,
  reasonCode,
  reasonDetails,
  items,
  replacementItems,
  evidence = [],
  actorRole = "CUSTOMER",
  actorId,
  customerName: customerNameSnapshot,
  customerPhone: customerPhoneSnapshot,
  client = prisma,
  checkoutRequestId = null,
}) => {
  const code = String(reasonCode || "").trim().toUpperCase();
  const details = String(reasonDetails || "").trim();
  const key = String(requestKey || randomUUID()).trim();
  const requestHash = requestHashFor({
    orderId,
    reasonCode: code,
    reasonDetails: details,
    items,
    replacementItems,
    evidenceFingerprints: evidence.map((image) => image.sha256),
  });
  const isAdminRequest = String(actorRole || "").trim().toUpperCase() === "ADMIN";
  if ((!customerId && !isAdminRequest) || !orderId || key.length > 128 || !REASONS.has(code)) {
    throw fail("Order and a valid exchange reason are required.", "INVALID_EXCHANGE_REQUEST");
  }
  if (details.length > 1000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(details) ||
    !Array.isArray(items) || items.length === 0 || items.length > 100) {
    throw fail("Exchange details or item selection is invalid.", "INVALID_EXCHANGE_REQUEST");
  }
  if (actorRole === "CUSTOMER") validateCustomerReturnExchangeEvidence(evidence);
  else if (!Array.isArray(evidence)) throw fail("Evidence references are invalid.", "INVALID_EXCHANGE_EVIDENCE");
  if (code === "OTHER" && details.length < 5) {
    throw fail("Please explain the reason when selecting Other.", "EXCHANGE_REASON_REQUIRED");
  }

  const previous = await findRequestDuplicate(client, key, customerId, orderId, requestHash);
  if (previous) return { request: previous, duplicate: true };

  let result;
  try {
    result = await runSerializable(client, async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: orderId, ...(isAdminRequest ? {} : { userId: customerId }) },
        include: { deliveryOrder: true, marketingCardOrder: { include: { card: true } } },
      });
      if (!order) throw fail("Order not found.", "ORDER_NOT_FOUND", 404);
      const assignment = await tx.orderAssignment.findUnique({ where: { orderId } });
      const delivered = isOrderDeliveredForReturnExchange({ order, assignment });
      if (!delivered) throw fail("Exchanges can only be requested for delivered orders.", "ORDER_NOT_DELIVERED", 409);
      const warrantyClaim = WARRANTY_REASONS.has(code);
      order.assignment = assignment;
      const delivery = resolveReturnExchangeRoute({
        assignment,
        deliveryOrder: order.deliveryOrder,
        order,
      });
      if (!delivery) throw fail("The delivered order has no supported exchange route.", "EXCHANGE_ROUTE_UNAVAILABLE", 409);
      if (delivery.route === "NCM" && (!Number.isInteger(Number(order.deliveryOrder?.ncmOrderId)) || Number(order.deliveryOrder.ncmOrderId) <= 0)) {
        throw fail("The original delivery has no NCM order ID, so a carrier exchange cannot be created.", "NCM_ORDER_ID_MISSING", 409);
      }
      const originalDistributorId = delivery.route === "NCM"
        ? getOriginalDeliveryDistributorId({ deliveryOrder: order.deliveryOrder, assignment })
        : delivery.distributorId;
      if (delivery.route === "NCM" && !originalDistributorId) {
        throw fail("The original NCM delivery has no assigned distributor for the return leg.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
      }

    const cardId = order.marketingCardOrder?.cardId || null;
    if (cardId) {
      if (order.marketingCardOrder.card.exchangeLockRequestId) {
        const lockedRequest = await tx.orderExchangeRequest.findUnique({ where: { id: order.marketingCardOrder.card.exchangeLockRequestId } });
        if (lockedRequest?.customerId === customerId && lockedRequest.orderId === orderId && lockedRequest.requestHash === requestHash) {
          return { request: lockedRequest, duplicate: true };
        }
        throw fail("An exchange request is already open for this marketing card.", "EXCHANGE_ALREADY_OPEN", 409);
      }
    }

    const previousClaims = await lockAndGetOrderReturnExchangeClaims(tx, orderId);
    const purchasedItems = [
      ...resolveOrderLineFinancialValues(order),
      ...getDeliveredExchangeReplacementItems(previousClaims),
    ];
    let requestedItems = snapshotRequestedItems(
      purchasedItems,
      items || [],
      previousClaims,
    );
    requestedItems = await snapshotReturnExchangeWindow({ client: tx, order, items: requestedItems });
    if (isAdminRequest) {
      requestedItems = recordAdminReturnExchangeWindowOverride(requestedItems);
    } else {
      assertCustomerReturnExchangeWindowOpen(requestedItems);
    }
    const requestedProductsMissingCost = [...new Set(
      requestedItems.filter((item) => item.unitCostPrice === null || item.unitCostPrice === undefined)
        .map((item) => item.productId),
    )];
    if (requestedProductsMissingCost.length) {
      const costProducts = await tx.product.findMany({
        where: { id: { in: requestedProductsMissingCost } },
        select: { id: true, costPrice: true },
      });
      const catalogCosts = new Map(costProducts.map((product) => [product.id, product.costPrice]));
      for (const item of requestedItems) {
        if (item.unitCostPrice !== null && item.unitCostPrice !== undefined) continue;
        const catalogCost = catalogCosts.get(item.productId);
        if (catalogCost === null || catalogCost === undefined) {
          throw fail(`The original cost snapshot is unavailable for ${item.name || item.productId}.`, "EXCHANGE_COST_SNAPSHOT_MISSING", 409);
        }
        item.unitCostPrice = catalogCost;
      }
    }
    const replacementInputs = Array.isArray(replacementItems) && replacementItems.length
      ? replacementItems
      : requestedItems.map((item) => ({ productId: item.productId, size: item.size, color: item.color, quantity: item.quantity }));
    const replacementProductIds = [...new Set(replacementInputs.map((item) => String(item.productId || "")).filter(Boolean))];
    const activeProducts = await tx.product.findMany({
      where: {
        id: { in: replacementProductIds },
        published: true,
        deletedAt: null,
        collaborationLink: null,
      },
      select: { id: true, name: true, price: true, costPrice: true, returnExchangeWindowDays: true },
    });
    if (activeProducts.length !== replacementProductIds.length) {
      throw fail("Choose active catalog products for all replacement items.", "INVALID_EXCHANGE_REPLACEMENT");
    }
    const requestedReplacements = snapshotReplacementItems({
      orderItems: order.items,
      requestedItems,
      replacementItems,
      catalogProducts: new Map(activeProducts.map((product) => [product.id, product])),
    });
    const { originalTotalValue, replacementTotalValue, priceDifference } =
      calculateExchangeItemValues({
        requestedItems,
        replacementItems: requestedReplacements,
      });
    const settlementDistributorId = delivery.route === "NCM"
      ? originalDistributorId
      : delivery.distributorId;
    if (delivery.route === "NCM" && priceDifference.isNegative() && !settlementDistributorId) {
      throw fail("An assigned distributor is required to refund an NCM exchange price difference.", "EXCHANGE_SETTLEMENT_DISTRIBUTOR_MISSING", 409);
    }
    const requestedQuantitiesByProduct = new Map();
    const replacementQuantitiesByProduct = new Map();
    for (const item of requestedItems) {
      requestedQuantitiesByProduct.set(item.productId, (requestedQuantitiesByProduct.get(item.productId) || 0) + item.quantity);
    }
    for (const item of requestedReplacements) {
      replacementQuantitiesByProduct.set(item.productId, (replacementQuantitiesByProduct.get(item.productId) || 0) + item.quantity);
    }
    const variantOnly = requestedQuantitiesByProduct.size === replacementQuantitiesByProduct.size
      && [...requestedQuantitiesByProduct].every(([productId, quantity]) => replacementQuantitiesByProduct.get(productId) === quantity);
    const [customer, manufacturer] = await Promise.all([
      customerId
        ? tx.user.findUnique({ where: { id: customerId }, select: { name: true, phone: true } })
        : null,
      order.manufacturerId ? tx.manufacturer.findUnique({ where: { id: order.manufacturerId }, select: { name: true } }) : null,
    ]);

    const created = await tx.orderExchangeRequest.create({
      data: {
        ...(checkoutRequestId ? { checkoutRequestId } : {}),
        requestKey: key,
        requestHash,
        orderId,
        customerId,
        customerName: customer?.name || String(customerNameSnapshot || "").trim() || "Customer",
        customerPhone: customer?.phone || String(customerPhoneSnapshot || "").trim(),
        manufacturerId: order.manufacturerId || null,
        distributorId: originalDistributorId,
        settlementDistributorId,
        deliveryRoute: delivery.route,
        manufacturerName: manufacturer?.name || null,
        cardId,
        reasonCode: code,
        reasonDetails: details || null,
        items: requestedItems,
        replacementItems: requestedReplacements,
        exchangeType: warrantyClaim
          ? "WARRANTY_REPAIR_SWAP"
          : variantOnly
            ? "VARIANT_SWAP"
            : "DIFFERENT_PRODUCT",
        warrantyClaim,
        warrantyReason: warrantyClaim ? code : null,
        originalTotalValue,
        replacementTotalValue,
        priceDifference,
        priceDifferenceSettlement: priceDifference.greaterThan(0)
          ? delivery.route === "NCM" ? "NCM_COD_COLLECTION" : "DISTRIBUTOR_COD"
          : priceDifference.lessThan(0)
            ? "DISTRIBUTOR_PAYABLE"
            : "NOT_APPLICABLE",
        priceDifferenceCodAmount: priceDifference.greaterThan(0) ? priceDifference : new Prisma.Decimal(0),
        status: "REQUESTED",
      },
    });

    if (cardId) {
      const locked = await tx.marketingCard.updateMany({
        where: { id: cardId, exchangeLockRequestId: null },
        data: { exchangeLockRequestId: created.id },
      });
      if (locked.count !== 1) {
        throw fail("The marketing card changed while the exchange request was being submitted. Refresh and try again.", "CARD_EXCHANGE_LOCK_CONFLICT", 409);
      }
    }
    const marketingCardReward = cardId
      ? await getMarketingCardRewardSnapshot({ client: tx, cardId })
      : null;

    await addEvent(tx, {
      exchangeRequestId: created.id,
      eventType: "REQUESTED",
      toStatus: "REQUESTED",
      actorId: actorId || customerId,
      actorRole,
      reason: details || code,
      metadata: {
        reasonCode: code,
        items: requestedItems,
        replacementItems: requestedReplacements,
        priceDifference: Number(priceDifference.toFixed(2)),
        deliveryRoute: delivery.route,
        distributorId: originalDistributorId,
        marketingCardReward,
        ...(evidence.length ? { evidence } : {}),
      },
      idempotencyKey: `EXCHANGE:${created.id}:REQUESTED`,
    });
    if (actorRole === "CUSTOMER") {
      await createAdminPortalNotifications(tx, {
        category: "CUSTOMER_EXCHANGE",
        title: "New customer exchange request",
        message: `A customer submitted an exchange request for order ${orderId}.`,
        href: "/returns",
        entityType: "OrderExchangeRequest",
        entityId: created.id,
        dedupeKey: `CUSTOMER_EXCHANGE_REQUESTED:${created.id}`,
      });
      if (delivery.route === "DISTRIBUTOR" && delivery.distributorId) {
        await createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: delivery.distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "CUSTOMER_EXCHANGE",
          title: "New customer exchange request",
          message: `A customer submitted an exchange request for order ${orderId}.`,
          href: "/distributor/operations",
          entityType: "OrderExchangeRequest",
          entityId: created.id,
          dedupeKey: `CUSTOMER_EXCHANGE_REQUESTED:${created.id}:${delivery.distributorId}`,
        });
      }
    }
    return { request: created, duplicate: false };
    });
  } catch (error) {
    if (error.code === "P2002") {
      const duplicate = await findRequestDuplicate(client, key, customerId, orderId, requestHash);
      if (duplicate) return { request: duplicate, duplicate: true };
    }
    if (error.code === "P2034") {
      throw fail("The exchange request changed concurrently. Refresh and submit again.", "EXCHANGE_REQUEST_CONFLICT", 409);
    }
    throw error;
  }

  return result;
};

export const addCustomerExchangeEvidence = async ({
  exchangeRequestId,
  customerId,
  requestKey,
  evidence,
  note,
}) => {
  const key = String(requestKey || "").trim();
  const normalizedNote = String(note || "").trim();
  if (!exchangeRequestId || !customerId || !key || key.length > 128) {
    throw fail("A valid customer evidence submission is required.", "INVALID_EXCHANGE_EVIDENCE");
  }
  validateCustomerReturnExchangeEvidence(evidence);
  if (normalizedNote.length > 1000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(normalizedNote)) {
    throw fail("Evidence notes must be plain text and no more than 1,000 characters.", "INVALID_EXCHANGE_EVIDENCE_NOTE");
  }
  const idempotencyKey = `EXCHANGE:${exchangeRequestId}:CUSTOMER_EVIDENCE:${key}`;
  const evidenceFingerprints = evidence.map((image) => image.sha256).sort();

  return prisma.$transaction(async (tx) => {
    const current = await tx.orderExchangeRequest.findFirst({
      where: { id: exchangeRequestId, customerId },
    });
    if (!current) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    const existing = await tx.orderExchangeEvent.findUnique({ where: { idempotencyKey } });
    if (existing) {
      if (JSON.stringify([...(existing.metadata?.evidenceFingerprints || [])].sort()) !== JSON.stringify(evidenceFingerprints)) {
        throw fail("This evidence submission key was already used for different images.", "IDEMPOTENCY_KEY_CONFLICT", 409);
      }
      return {
        request: current,
        duplicate: true,
      };
    }

    if (current.status !== "AWAITING_CUSTOMER_EVIDENCE") {
      throw fail("Additional images can only be submitted after Admin requests evidence.", "EXCHANGE_EVIDENCE_NOT_REQUESTED", 409);
    }
    const updated = await tx.orderExchangeRequest.updateMany({
      where: { id: exchangeRequestId, customerId, status: "AWAITING_CUSTOMER_EVIDENCE" },
      data: { status: "REQUESTED" },
    });
    if (updated.count !== 1) throw fail("The exchange request changed while evidence was being submitted.", "EXCHANGE_EVIDENCE_CONFLICT", 409);
    await addEvent(tx, {
      exchangeRequestId,
      eventType: "CUSTOMER_EVIDENCE_SUBMITTED",
      fromStatus: "AWAITING_CUSTOMER_EVIDENCE",
      toStatus: "REQUESTED",
      actorId: customerId,
      actorRole: "CUSTOMER",
      reason: normalizedNote || "Customer submitted additional product images.",
      metadata: { evidence, evidenceFingerprints },
      idempotencyKey,
    });
    await createAdminPortalNotifications(tx, {
      category: "CUSTOMER_EXCHANGE",
      title: "Additional exchange evidence received",
      message: `A customer submitted additional evidence for exchange request ${exchangeRequestId}.`,
      href: "/returns",
      entityType: "OrderExchangeRequest",
      entityId: exchangeRequestId,
      dedupeKey: `CUSTOMER_EXCHANGE_EVIDENCE:${idempotencyKey}`,
    });
    return {
      request: await tx.orderExchangeRequest.findUnique({ where: { id: exchangeRequestId } }),
      duplicate: false,
    };
  }, { isolationLevel: "Serializable" });
};

export const createAdminExchangeRequest = async ({ adminId, orderId, ...details }) => {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { userId: true, address: true },
  });
  if (!order) throw fail("Order not found.", "ORDER_NOT_FOUND", 404);
  const customer = order.userId
    ? await prisma.user.findUnique({ where: { id: order.userId }, select: { id: true } })
    : null;
  const address = order.address && typeof order.address === "object" && !Array.isArray(order.address)
    ? order.address
    : {};
  const customerName = [address.firstName, address.lastName]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(" ");
  return createCustomerExchangeRequest({
    ...details,
    orderId,
    customerId: customer?.id || null,
    customerName,
    customerPhone: address.phone,
    actorRole: "ADMIN",
    actorId: adminId,
  });
};

export const listCustomerExchangeReplacementOptions = async ({
  customerId,
  orderId,
  search = "",
  client = prisma,
} = {}) => {
  if (!customerId || !orderId) throw fail("Customer and order are required.", "EXCHANGE_ORDER_REQUIRED");

  const order = await client.order.findFirst({
    where: { id: orderId, userId: customerId },
    include: { deliveryOrder: true },
  });
  if (!order) throw fail("Order not found.", "ORDER_NOT_FOUND", 404);
  const assignment = await client.orderAssignment.findUnique({
    where: { orderId },
    select: { distributorId: true, deliveryType: true, status: true },
  });
  if (!isOrderDeliveredForReturnExchange({ order, assignment })) {
    throw fail("Replacement options are available only for delivered orders.", "ORDER_NOT_DELIVERED", 409);
  }
  const delivery = resolveReturnExchangeRoute({
    assignment,
    deliveryOrder: order.deliveryOrder,
    order,
  });
  if (!delivery) throw fail("The delivered order has no supported exchange route.", "EXCHANGE_ROUTE_UNAVAILABLE", 409);
  const distributorId = delivery.route === "NCM"
    ? getOriginalDeliveryDistributorId({ deliveryOrder: order.deliveryOrder, assignment })
    : delivery.distributorId;
  if (!distributorId) {
    throw fail("The original delivery distributor is unavailable for replacement stock.", "EXCHANGE_DISTRIBUTOR_MISSING", 409);
  }

  const originalProductIds = [...new Set(parseArray(order.items)
    .map((item) => String(item.productId || item._id || item.id || "").trim())
    .filter(Boolean))];
  const query = String(search || "").trim().slice(0, 100);
  const productFilter = query.length >= 2
    ? {
        OR: [
          { id: { in: originalProductIds } },
          { id: { contains: query } },
          { name: { contains: query } },
        ],
      }
    : { id: { in: originalProductIds } };
  const balances = await client.inventoryBalance.findMany({
    where: {
      location: {
        distributorId,
        kind: "DISTRIBUTOR",
        inventoryOwner: "PLATFORM",
        isActive: true,
      },
      inventorySku: {
        isActive: true,
        product: {
          is: {
            published: true,
            deletedAt: null,
            collaborationLink: null,
            ...productFilter,
          },
        },
      },
    },
    include: {
      inventorySku: {
        select: {
          id: true,
          productId: true,
          size: true,
          color: true,
          skuCode: true,
          product: { select: { id: true, name: true, price: true, image: true } },
        },
      },
    },
  });

  const productsById = new Map();
  for (const balance of balances) {
    const availableQuantity = Math.max(0, Number(balance.quantityOnHand || 0) - Number(balance.reservedQuantity || 0));
    const sku = balance.inventorySku;
    const product = sku?.product;
    if (!product || !availableQuantity) continue;

    let result = productsById.get(product.id);
    if (!result) {
      result = {
        id: product.id,
        name: product.name,
        price: Number(product.price || 0),
        image: product.image,
        stockQuantity: 0,
        variants: [],
      };
      productsById.set(product.id, result);
    }
    const existingVariant = result.variants.find((variant) => variant.inventorySkuId === sku.id);
    if (existingVariant) existingVariant.quantity += availableQuantity;
    else {
      result.variants.push({
        inventorySkuId: sku.id,
        skuCode: sku.skuCode,
        size: sku.size,
        color: sku.color,
        quantity: availableQuantity,
      });
    }
    result.stockQuantity += availableQuantity;
  }

  const distributor = await client.distributor.findUnique({
    where: { id: distributorId },
    select: { id: true, name: true },
  });
  return {
    distributor,
    products: [...productsById.values()].sort((left, right) => left.name.localeCompare(right.name)),
  };
};

export const listCustomerExchangeRequests = async ({ customerId, orderId }) => {
  const requests = await prisma.orderExchangeRequest.findMany({
  where: { customerId, ...(orderId ? { orderId } : {}) },
  select: {
    id: true,
    orderId: true,
    checkoutRequestId: true,
    reasonCode: true,
    reasonDetails: true,
    items: true,
    replacementItems: true,
    priceDifference: true,
    exchangeType: true,
    warrantyClaim: true,
    warrantyReason: true,
    originalTotalValue: true,
    replacementTotalValue: true,
    priceDifferenceSettlement: true,
    priceDifferenceCodAmount: true,
    customerExchangeCharge: true,
    customerSettlementAmountOverride: true,
    exchangeJournalEntryId: true,
    scrapJournalEntryId: true,
    taxCreditNoteNumber: true,
    status: true,
    decisionReason: true,
    decidedAt: true,
    ncmReplacementVerificationStatus: true,
    returnPickupStatus: true,
    returnPickupCompletedAt: true,
    replacementStatus: true,
    replacementDeliveredAt: true,
    manufacturerReceivedAt: true,
    inspectionResult: true,
    inspectedAt: true,
    completedAt: true,
    createdAt: true,
    ncmSubmissionError: true,
    ncmReturnCharge: true,
    ncmReplacementCharge: true,
    ncmTotalCharge: true,
    ncmChargeSource: true,
    ncmChargePayer: true,
    replacementStockReservedAt: true,
    replacementStockReleasedAt: true,
    replacementStockConsumedAt: true,
    replacementStockRecoveredAt: true,
    replacementInventorySource: true,
    returnItemHoldAt: true,
    events: { select: { id: true, eventType: true, fromStatus: true, toStatus: true, actorRole: true, reason: true, metadata: true, occurredAt: true }, orderBy: { occurredAt: "asc" } },
    ncmAttempts: { select: { operation: true, attemptNumber: true, requestJson: true, responseJson: true, httpStatus: true, result: true, errorCode: true, errorMessage: true, startedAt: true, finishedAt: true }, orderBy: { attemptNumber: "asc" } },
    ncmStatusHistory: { select: { id: true, ncmOrderId: true, leg: true, source: true, status: true, event: true, occurredAt: true, rawJson: true, createdAt: true }, orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }] },
  },
  orderBy: { createdAt: "desc" },
  });
  const replacementProductIds = [...new Set(requests.flatMap((request) =>
    parseArray(request.replacementItems).map((item) => String(item.productId || "")).filter(Boolean)
  ))];
  const products = replacementProductIds.length
    ? await prisma.product.findMany({
      where: { id: { in: replacementProductIds } },
      select: { id: true, returnExchangeWindowDays: true },
    })
    : [];
  const returnWindowsByProductId = new Map(products.map((product) => [
    product.id,
    product.returnExchangeWindowDays,
  ]));
  return requests.map((request) => ({
    ...request,
    replacementItems: parseArray(request.replacementItems).map((item) => ({
      ...item,
      returnExchangeWindowDays: Number(
        item.returnExchangeWindowDays ??
        returnWindowsByProductId.get(String(item.productId || "")) ??
        7,
      ),
    })),
  }));
};

export const toAdminExchangeRequestDto = (request, lifetimeReturnedUnits = 0) => ({
  ...request,
  order: request.order
    ? { ...request.order, date: request.order.date == null ? request.order.date : String(request.order.date) }
    : request.order,
  lifetimeReturnedUnits,
});

export const listAdminExchangeRequests = async ({ status, skip = 0, take = 30, orderId }) => {
  const where = {
    ...(status ? { status } : {}),
    ...(orderId ? { orderId } : {}),
  };
  const [requests, total] = await prisma.$transaction([
    prisma.orderExchangeRequest.findMany({
      where,
      include: {
        order: {
          select: {
            id: true,
            status: true,
            amount: true,
            date: true,
            items: true,
            serializedUnitSales: {
              orderBy: { soldAt: "asc" },
              select: {
                id: true,
                exchangeRequestId: true,
                inventoryUnit: {
                  select: {
                    id: true,
                    unitCode: true,
                    inventorySku: { select: { id: true, productId: true, size: true, color: true } },
                  },
                },
              },
            },
            deliveryOrder: { select: { ncmOrderId: true, state: true } },
          },
        },
        customer: { select: { id: true, name: true, phone: true, email: true } },
        events: { orderBy: { occurredAt: "asc" } },
        ncmAttempts: { orderBy: { attemptNumber: "asc" } },
        ncmStatusHistory: { orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }] },
        distributorCashEvents: {
          where: { eventType: { in: ["EXCHANGE_UPGRADE_COLLECTION", "EXCHANGE_DOWNGRADE_REFUND", "DISTRIBUTOR_REFUND_REIMBURSEMENT"] } },
          orderBy: { occurredAt: "desc" },
        },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take,
    }),
    prisma.orderExchangeRequest.count({ where }),
  ]);

  const customerIds = [...new Set(requests.map((request) => request.customerId))];
  const assignments = requests.length ? await prisma.orderAssignment.findMany({
    where: { orderId: { in: requests.map(({ orderId }) => orderId) } },
    select: {
      orderId: true,
      paperBillRequested: true,
      billMedium: true,
      paperBillNumber: true,
      paperBillDocumentType: true,
    },
  }) : [];
  const assignmentsByOrder = new Map(assignments.map((assignment) => [assignment.orderId, assignment]));
  const history = customerIds.length ? await prisma.orderExchangeRequest.findMany({
    where: { customerId: { in: customerIds }, status: { in: ["RETURN_RECEIVED", "INSPECTED", "COMPLETED"] } },
    select: { customerId: true, items: true },
  }) : [];
  const returnedUnitsByCustomer = new Map();
  for (const exchange of history) {
    const returnedUnits = parseArray(exchange.items).reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    returnedUnitsByCustomer.set(exchange.customerId, (returnedUnitsByCustomer.get(exchange.customerId) || 0) + returnedUnits);
  }
  if (customerIds.length) {
    const legacyReturns = await prisma.customerReturn.findMany({
      where: { userId: { in: customerIds }, refundStatus: "COMPLETED" },
      select: { userId: true, items: true },
    });
    for (const legacyReturn of legacyReturns) {
      const returnedUnits = parseArray(legacyReturn.items).reduce((sum, item) => sum + Number(item.quantity || 0), 0);
      returnedUnitsByCustomer.set(legacyReturn.userId, (returnedUnitsByCustomer.get(legacyReturn.userId) || 0) + returnedUnits);
    }
  }
  const journalIds = [...new Set(requests.map((request) => request.exchangeJournalEntryId).filter(Boolean))];
  const journals = journalIds.length ? await prisma.journalEntry.findMany({
    where: { id: { in: journalIds } },
    select: {
      id: true,
      journalNumber: true,
      transactionDate: true,
      accountingPeriodId: true,
      fiscalYearId: true,
    },
  }) : [];
  const accountingPeriodIds = [...new Set(journals.map((journal) => journal.accountingPeriodId).filter(Boolean))];
  const fiscalYearIds = [...new Set(journals.map((journal) => journal.fiscalYearId).filter(Boolean))];
  const [accountingPeriods, fiscalYears] = await Promise.all([
    accountingPeriodIds.length
      ? prisma.accountingPeriod.findMany({
          where: { id: { in: accountingPeriodIds } },
          select: { id: true, periodName: true },
        })
      : [],
    fiscalYearIds.length
      ? prisma.fiscalYear.findMany({
          where: { id: { in: fiscalYearIds } },
          select: { id: true, name: true },
        })
      : [],
  ]);
  const accountingPeriodsById = new Map(accountingPeriods.map((period) => [period.id, period]));
  const fiscalYearsById = new Map(fiscalYears.map((year) => [year.id, year]));
  const journalsById = new Map(journals.map((journal) => [journal.id, {
    ...journal,
    accountingPeriod: accountingPeriodsById.get(journal.accountingPeriodId) || null,
    fiscalYear: fiscalYearsById.get(journal.fiscalYearId) || null,
  }]));

  return {
    total,
    requests: requests.map((request) => toAdminExchangeRequestDto(
      {
        ...request,
        originalPaperBillRequested: Boolean(assignmentsByOrder.get(request.orderId)?.paperBillRequested),
        originalBillMedium: assignmentsByOrder.get(request.orderId)?.billMedium || "NOT_SELECTED",
        originalPaperBillNumber: assignmentsByOrder.get(request.orderId)?.paperBillNumber || null,
        originalPaperBillDocumentType: assignmentsByOrder.get(request.orderId)?.paperBillDocumentType || null,
        journalEntry: journalsById.get(request.exchangeJournalEntryId) || null,
      },
      returnedUnitsByCustomer.get(request.customerId) || 0,
    )),
  };
};

export const listDistributorExchangeRequests = async ({ distributorId }) => {
  if (!distributorId) throw fail("An approved distributor profile is required.", "DISTRIBUTOR_REQUIRED", 403);
  const [assignments, deliveryOrders] = await Promise.all([
    prisma.orderAssignment.findMany({
      where: { distributorId },
      select: { orderId: true },
    }),
    prisma.deliveryOrder.findMany({
      where: { distributorId },
      select: { orderId: true },
    }),
  ]);
  const originalOrderIds = [...new Set([
    ...assignments.map(({ orderId }) => orderId),
    ...deliveryOrders.map(({ orderId }) => orderId),
  ])];
  const ncmOwnership = [
    { distributorId },
    { settlementDistributorId: distributorId },
    ...(originalOrderIds.length ? [{ orderId: { in: originalOrderIds } }] : []),
  ];
  const requests = await prisma.orderExchangeRequest.findMany({
    where: {
      OR: [
        { distributorId, deliveryRoute: "DISTRIBUTOR", status: { in: ["APPROVED_FOR_DISTRIBUTOR", "IN_PROGRESS", "COMPLETED"] } },
        {
          deliveryRoute: "NCM",
          ncmReturnOrderId: { not: null },
          ncmReplacementOrderId: { not: null },
          OR: ncmOwnership,
        },
      ],
    },
    include: {
      order: { select: { id: true, address: true, deliveryOrder: { select: { distributorId: true, ncmOrderId: true } } } },
      events: { orderBy: { occurredAt: "asc" } },
      ncmAttempts: {
        where: { operation: "CREATE_EXCHANGE" },
        orderBy: { startedAt: "desc" },
        take: 5,
        select: {
          id: true,
          operation: true,
          attemptNumber: true,
          requestJson: true,
          responseJson: true,
          result: true,
          errorCode: true,
          errorMessage: true,
          startedAt: true,
          finishedAt: true,
        },
      },
      ncmStatusHistory: {
        orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }],
        select: {
          id: true,
          ncmOrderId: true,
          leg: true,
          source: true,
          status: true,
          event: true,
          occurredAt: true,
          rawJson: true,
          createdAt: true,
        },
      },
      distributorCashEvents: {
        where: { eventType: { in: ["EXCHANGE_UPGRADE_COLLECTION", "EXCHANGE_DOWNGRADE_REFUND", "DISTRIBUTOR_REFUND_REIMBURSEMENT"] } },
        orderBy: { occurredAt: "desc" },
      },
    },
    orderBy: { decidedAt: "asc" },
  });
  const assignedRequests = requests;
  if (!assignedRequests.length) return [];
  const paperBillAssignments = await prisma.orderAssignment.findMany({
    where: {
      orderId: { in: assignedRequests.map(({ orderId }) => orderId) },
      distributorId: { not: null },
    },
    select: {
      orderId: true,
      distributorId: true,
      paperBillRequested: true,
      billMedium: true,
      paperBillNumber: true,
      paperBillDocumentType: true,
    },
  });
  const assignmentsByOrder = new Map(paperBillAssignments.map((assignment) => [assignment.orderId, assignment]));
  return assignedRequests.map((request) => {
    const assignment = assignmentsByOrder.get(request.orderId);
    return {
      ...request,
      originalNcmOrderId: request.order?.deliveryOrder?.ncmOrderId || null,
      originalPaperBillRequested: Boolean(assignment?.paperBillRequested),
      originalBillMedium: assignment?.billMedium || "NOT_SELECTED",
      originalPaperBillNumber: assignment?.paperBillNumber || null,
      originalPaperBillDocumentType: assignment?.paperBillDocumentType || null,
    };
  });
};

export const decideCustomerExchangeRequest = async ({
  requestId,
  adminId,
  decision,
  reason,
  customerExchangeCharge,
  replacementCodAmount,
}) => {
  const normalizedDecision = String(decision || "").trim().toUpperCase();
  const decisionReason = String(reason || "").trim();
  if (!requestId || !["APPROVE", "REJECT", "REQUEST_EVIDENCE"].includes(normalizedDecision) ||
    decisionReason.length < 3 || decisionReason.length > 2000 ||
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(decisionReason)) {
    throw fail("Choose approve or reject and provide a decision reason.", "INVALID_EXCHANGE_DECISION");
  }

  const request = await prisma.$transaction(async (tx) => {
    const current = await tx.orderExchangeRequest.findUnique({
      where: { id: requestId },
      include: { order: { include: { deliveryOrder: true } } },
    });
    if (!current) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (normalizedDecision === "REQUEST_EVIDENCE") {
      if (current.status !== "REQUESTED") {
        throw fail("Only newly submitted exchanges can be sent back for more evidence.", "EXCHANGE_ALREADY_REVIEWED", 409);
      }
      const updated = await tx.orderExchangeRequest.updateMany({
        where: { id: requestId, status: "REQUESTED" },
        data: {
          status: "AWAITING_CUSTOMER_EVIDENCE",
          decisionActorId: adminId,
          decisionReason,
          decidedAt: new Date(),
        },
      });
      if (updated.count !== 1) throw fail("This exchange request was reviewed by another admin.", "EXCHANGE_ALREADY_REVIEWED", 409);
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: "ADMIN_REQUESTED_EVIDENCE",
        fromStatus: "REQUESTED",
        toStatus: "AWAITING_CUSTOMER_EVIDENCE",
        actorId: adminId,
        actorRole: "ADMIN",
        reason: decisionReason,
        idempotencyKey: `EXCHANGE:${requestId}:EVIDENCE_REQUESTED:${randomUUID()}`,
      });
      if (current.customerId) {
        await createCustomerOrderNotification(tx, {
          customerProfileId: current.customerId,
          category: "CUSTOMER_EXCHANGE",
          title: "More exchange photos requested",
          message: "Admin needs more product images before reviewing your exchange request.",
          href: "/orders",
          entityType: "OrderExchangeRequest",
          entityId: requestId,
          dedupeKey: `CUSTOMER_EXCHANGE_EVIDENCE_REQUESTED:${requestId}:${randomUUID()}`,
        });
      }
      return tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    }
    const canRejectNcmRejection = normalizedDecision === "REJECT" && current.status === "NCM_REJECTED";
    if (current.status !== "REQUESTED" && !canRejectNcmRejection) throw fail("This exchange request has already been reviewed.", "EXCHANGE_ALREADY_REVIEWED", 409);
    const assignment = await tx.orderAssignment.findUnique({ where: { orderId: current.orderId } });
    if (normalizedDecision === "APPROVE") {
      const delivered = isOrderDeliveredForReturnExchange({ order: current.order, assignment });
      if (!delivered) throw fail("The original order is no longer eligible for exchange.", "ORDER_NOT_DELIVERED", 409);
    }

    const route = normalizedDecision === "APPROVE"
      ? resolveReturnExchangeRoute({
        assignment,
        deliveryOrder: current.order.deliveryOrder,
        order: current.order,
      })
      : null;
    const originalDistributorId = route?.route === "NCM"
      ? getOriginalDeliveryDistributorId({
        deliveryOrder: current.order.deliveryOrder,
        storedDistributorId: current.distributorId || current.settlementDistributorId,
        assignment,
      })
      : route?.distributorId || null;
    const settlementDistributorId = route?.route === "NCM"
      ? originalDistributorId
      : route?.distributorId || null;
    const priceDifference = new Prisma.Decimal(String(current.priceDifference || 0)).toDecimalPlaces(2);
    const approvedCustomerExchangeCharge = normalizedDecision === "APPROVE"
      ? parseCustomerExchangeCharge(customerExchangeCharge ?? current.customerExchangeCharge ?? 0)
      : new Prisma.Decimal(0);
    const customerSettlementAmount = priceDifference.plus(approvedCustomerExchangeCharge)
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const approvedNcmCodAmount = normalizedDecision === "APPROVE" && route?.route === "NCM"
      ? normalizeNcmExchangeCodAmount(
        replacementCodAmount ?? (customerSettlementAmount.isPositive() ? customerSettlementAmount : 0),
        customerSettlementAmount.isPositive() ? customerSettlementAmount : 0,
      )
      : null;
    const requiresDistributorSettlement = customerSettlementAmount.isNegative();
    const settlementType = customerSettlementAmount.isPositive()
      ? route?.route === "NCM" ? "NCM_COD_COLLECTION" : "DISTRIBUTOR_COD"
      : customerSettlementAmount.isNegative()
        ? "DISTRIBUTOR_PAYABLE"
        : "NOT_APPLICABLE";
    if (normalizedDecision === "APPROVE" && (
      !route ||
      (current.deliveryRoute && current.deliveryRoute !== route.route) ||
      (route.route === "DISTRIBUTOR" && current.distributorId !== route.distributorId) ||
      (route.route === "NCM" && !originalDistributorId) ||
      (route.route === "NCM" && requiresDistributorSettlement && !settlementDistributorId) ||
      (route.route === "NCM" && current.settlementDistributorId && current.settlementDistributorId !== settlementDistributorId)
    )) {
      throw fail("The original delivery route has changed or is unavailable. Review the order before approving this exchange.", "EXCHANGE_ROUTE_CHANGED", 409);
    }
    const requiresStandardNcmExchangeOrders = normalizedDecision === "APPROVE" &&
      route?.route === "NCM" &&
      !canAutomaticallyCreateNcmExchange({
        orderItems: current.order.items,
        requestedItems: parseArray(current.items),
        replacementItems: parseArray(current.replacementItems),
      });
    if (normalizedDecision === "APPROVE" && route.route === "NCM") {
      const distributor = await tx.distributor.findUnique({
        where: { id: originalDistributorId },
        select: NCM_DISTRIBUTOR_PICKUP_SELECT,
      });
      buildNcmDistributorPickupRedirectPayload({
        ncmOrderId: current.order.deliveryOrder?.ncmOrderId,
        vendorReference: current.order.deliveryOrder?.vendorReference,
        distributor,
      });
      if (requiresStandardNcmExchangeOrders) {
        buildStandardNcmExchangeOrderPayloads({
          request: current,
          distributor,
          replacementCodAmount: approvedNcmCodAmount,
        });
      }
    }
    const nextStatus = normalizedDecision === "APPROVE"
      ? route.route === "DISTRIBUTOR"
        ? "APPROVED_FOR_DISTRIBUTOR"
        : "APPROVED"
      : "REJECTED";
    const shippingConfig = normalizedDecision === "APPROVE" ? await tx.shippingConfig.findFirst() : null;
    const now = new Date();
    let distributorReplacementReservations = [];
    if (normalizedDecision === "APPROVE" && !current.replacementStockReservedAt) {
      distributorReplacementReservations = await reserveDistributorReplacementInventory({
        tx,
        distributorId: route.route === "DISTRIBUTOR" ? route.distributorId : originalDistributorId,
        items: parseArray(current.replacementItems).length ? parseArray(current.replacementItems) : parseArray(current.items),
      });
    }
    if (normalizedDecision === "REJECT" && current.replacementStockReservedAt && !current.replacementStockReleasedAt) {
      if (current.replacementInventorySource === "DISTRIBUTOR_LEDGER") {
        await releaseDistributorReplacementInventory({ tx, request: current });
      } else {
        await adjustReplacementInventory({
          tx,
          manufacturerId: current.manufacturerId,
          items: parseArray(current.replacementItems).length ? parseArray(current.replacementItems) : parseArray(current.items),
          direction: "release",
        });
      }
    }
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: current.id, status: current.status },
      data: {
        status: nextStatus,
        decisionActorId: adminId,
        decisionReason,
        decidedAt: now,
        ...(normalizedDecision === "APPROVE" && !current.replacementStockReservedAt ? {
          replacementStockReservedAt: now,
          replacementInventorySource: "DISTRIBUTOR_LEDGER",
        } : {}),
        ...(normalizedDecision === "REJECT" && current.replacementStockReservedAt && !current.replacementStockReleasedAt ? { replacementStockReleasedAt: now } : {}),
        ...(normalizedDecision === "APPROVE" && route.route === "NCM" ? { ncmChargePayer: "MERCHANT" } : {}),
        ...(normalizedDecision === "APPROVE" && route.route === "NCM" ? {
          ncmReplacementVerificationStatus: "PENDING",
        } : {}),
        ...(normalizedDecision === "APPROVE" ? {
          customerExchangeCharge: approvedCustomerExchangeCharge,
          priceDifferenceSettlement: settlementType,
          ...(route.route === "NCM" ? { priceDifferenceCodAmount: approvedNcmCodAmount } : {}),
        } : {}),
        ...(normalizedDecision === "APPROVE" ? {
          logisticsSettlementAmount: resolveReturnExchangeSettlementRate(shippingConfig, route.route, "EXCHANGE"),
        } : {}),
        ...(normalizedDecision === "APPROVE" ? {
          deliveryRoute: route.route,
          distributorId: originalDistributorId,
          ...(route.route === "NCM" ? { ncmChargePayer: "MERCHANT" } : {}),
          settlementDistributorId,
        } : {}),
      },
    });
    if (claimed.count !== 1) throw fail("This exchange request was reviewed by another admin.", "EXCHANGE_ALREADY_REVIEWED", 409);
    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: current.id } });
    if (normalizedDecision === "REJECT" && current.cardId) {
      await releaseMarketingCardExchangeLock({
        client: tx,
        cardId: current.cardId,
        exchangeRequestId: current.id,
        reason: "EXCHANGE_REJECTED",
      });
    }
    await addEvent(tx, {
      exchangeRequestId: current.id,
      eventType: normalizedDecision,
      fromStatus: current.status,
      toStatus: nextStatus,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: decisionReason,
      metadata: normalizedDecision === "APPROVE" ? {
        deliveryRoute: route.route,
        distributorId: originalDistributorId,
        customerExchangeCharge: approvedCustomerExchangeCharge.toFixed(2),
        customerSettlementAmount: customerSettlementAmount.toFixed(2),
        ...(route.route === "NCM" && customerSettlementAmount.isPositive() ? {
          replacementCodAmount: approvedNcmCodAmount.toFixed(2),
          waivedCustomerAmount: customerSettlementAmount.minus(approvedNcmCodAmount).toFixed(2),
        } : {}),
        ...(requiresStandardNcmExchangeOrders ? { ncmBookingStrategy: "STANDARD_RETURN_AND_REPLACEMENT_ORDERS" } : {}),
        ...(distributorReplacementReservations.length ? { replacementReservations: distributorReplacementReservations } : {}),
      } : undefined,
      idempotencyKey: `EXCHANGE:${current.id}:${nextStatus}`,
    });
    if (updated.deliveryRoute === "NCM" && updated.distributorId) {
      await createPortalNotificationForProfile(tx, {
        profileType: "distributor",
        profileId: updated.distributorId,
        recipientRole: "DISTRIBUTOR",
        category: "CUSTOMER_EXCHANGE",
        title: normalizedDecision === "APPROVE" ? "NCM exchange approved" : "Exchange request declined",
        message: normalizedDecision === "APPROVE"
          ? `Exchange for order ${current.orderId} was approved. Open Customer Exchanges to create and submit the NCM exchange orders, then inspect and restock the RTV item when it reaches your hub.`
          : `The exchange request for order ${current.orderId} was declined by Admin.`,
        href: "/distributor/exchanges",
        entityType: "OrderExchangeRequest",
        entityId: current.id,
        dedupeKey: `CUSTOMER_EXCHANGE_REVIEWED:${current.id}:${nextStatus}`,
      });
    } else if (updated.deliveryRoute === "DISTRIBUTOR" && updated.distributorId) {
      await createPortalNotificationForProfile(tx, {
        profileType: "distributor",
        profileId: updated.distributorId,
        recipientRole: "DISTRIBUTOR",
        category: "CUSTOMER_EXCHANGE",
        title: normalizedDecision === "APPROVE" ? "Exchange request approved" : "Exchange request declined",
        message: `The exchange request for order ${current.orderId} was ${normalizedDecision === "APPROVE" ? "approved" : "declined"} by Admin.`,
        href: "/distributor/exchanges",
        entityType: "OrderExchangeRequest",
        entityId: current.id,
        dedupeKey: `CUSTOMER_EXCHANGE_REVIEWED:${current.id}:${nextStatus}`,
      });
    }
    if (current.customerId) {
      await createCustomerOrderNotification(tx, {
        customerProfileId: current.customerId,
        category: "CUSTOMER_EXCHANGE",
        title: normalizedDecision === "APPROVE" ? "Exchange request approved" : "Exchange request declined",
        message: `Your exchange request for order ${current.orderId} was ${normalizedDecision === "APPROVE" ? "approved" : "declined"} by Admin.`,
        href: "/orders",
        entityType: "OrderExchangeRequest",
        entityId: current.id,
        dedupeKey: `CUSTOMER_EXCHANGE_REVIEWED:${current.id}:${nextStatus}`,
      });
    }
    return updated;
  }, { isolationLevel: "Serializable" });

  if (request.status === "NCM_MANUAL_REQUIRED") {
    return { request, ncmSubmission: "MANUAL_NCM_REQUIRED" };
  }
  if (request.status === "APPROVED") {
    const customerSettlementAmount = getExchangeCustomerSettlementAmount(request);
    if (request.deliveryRoute === "NCM" && customerSettlementAmount.isNegative()) {
      return { request, ncmSubmission: "AWAITING_DISTRIBUTOR_SETTLEMENT" };
    }
    if (request.deliveryRoute === "NCM") {
      return { request, ncmSubmission: "AWAITING_DISTRIBUTOR_NCM_SUBMISSION" };
    }
  }
  return { request, ncmSubmission: null };
};

export const submitApprovedExchange = async (
  requestId,
  {
    distributorId = null,
    actorId = null,
    packageDetails = null,
    requireDistributorControl = false,
    adminControl = false,
    readyConfirmed = false,
    adminNormalizationOnly = false,
  } = {},
) => {
  const normalizedPackageDetails = packageDetails
    ? normalizeDistributorNcmExchangePackageDetails(packageDetails)
    : null;
  if (requireDistributorControl && (!distributorId || !actorId || !normalizedPackageDetails)) {
    throw fail("Distributor identity and complete NCM package details are required.", "NCM_EXCHANGE_PACKAGE_DETAILS_REQUIRED", 400);
  }
  const submission = await prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({
      where: { id: requestId },
      include: { order: { include: { deliveryOrder: true } } },
    });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (adminControl && (!actorId || readyConfirmed !== true)) {
      throw fail("Admin identity and confirmation that the exchanged product is ready are required.", "NCM_EXCHANGE_READY_CONFIRMATION_REQUIRED", 400);
    }
    if (adminControl && (
      request.deliveryRoute !== "NCM" ||
      request.status !== "APPROVED" ||
      request.ncmReturnOrderId ||
      request.ncmReplacementOrderId ||
      request.ncmSubmissionAttemptedAt
    )) {
      throw fail("Only an approved NCM exchange with no existing waybills can be booked by Admin.", "NCM_EXCHANGE_ADMIN_BOOKING_NOT_ALLOWED", 409);
    }
    if (adminControl && !request.replacementStockReservedAt) {
      throw fail("The exchanged/replacement product must be reserved and ready before Admin creates the NCM waybills.", "NCM_EXCHANGE_PRODUCT_NOT_READY", 409);
    }
    if (requireDistributorControl && (
      request.deliveryRoute !== "NCM" ||
      (request.distributorId !== distributorId && request.settlementDistributorId !== distributorId)
    )) {
      throw fail("This NCM exchange is not assigned to your distributor hub.", "EXCHANGE_NOT_FOUND", 404);
    }
    if (requireDistributorControl && ["APPROVED", "NCM_REJECTED"].includes(request.status)) {
      await assertDistributorOrderScansComplete({
        tx,
        distributorId,
        contextType: "EXCHANGE_REPLACEMENT",
        contextId: request.id,
      });
    }
    if (adminNormalizationOnly && (
      request.status !== "NCM_CREATED" ||
      !NCM_EXCHANGE_NORMALIZATION_RETRY_PREFIXES.some((prefix) =>
        String(request.ncmSubmissionError || "").startsWith(prefix)
      )
    )) {
      throw fail("Only Admin reconciliation of existing NCM waybills is allowed here; new exchange bookings belong to the assigned distributor.", "NCM_EXCHANGE_DISTRIBUTOR_CONTROLLED", 403);
    }
    if (request.status === "APPROVED") {
      const priorAttempt = await tx.returnExchangeNcmAttempt.findFirst({
        where: { exchangeRequestId: request.id, operation: "CREATE_EXCHANGE" },
        select: { id: true },
      });
      if (
        request.ncmReturnOrderId ||
        request.ncmReplacementOrderId ||
        request.ncmSubmissionAttemptedAt ||
        priorAttempt
      ) {
        throw fail(
          "This approved exchange has prior NCM submission history. Reconcile its outcome before retrying.",
          "EXCHANGE_NCM_OUTCOME_REQUIRES_RECONCILIATION",
          409,
        );
      }
    }
    const customerSettlementAmount = getExchangeCustomerSettlementAmount(request);
    if (request.deliveryRoute === "NCM" && customerSettlementAmount.isNegative()) {
      if (!request.settlementDistributorId) {
        throw fail(
          "Assign a distributor to refund the net exchange amount before submitting it to NCM.",
          "EXCHANGE_SETTLEMENT_DISTRIBUTOR_MISSING",
          409,
        );
      }
      const eventType = "EXCHANGE_DOWNGRADE_REFUND";
      const verifiedEvidence = await tx.distributorCashEvent.findFirst({
        where: {
          orderExchangeRequestId: request.id,
          distributorId: request.settlementDistributorId,
          eventType,
          status: "VERIFIED",
          amount: customerSettlementAmount.abs(),
        },
        select: { id: true },
      });
      if (!verifiedEvidence) {
        throw fail(
          "The distributor's exact-amount exchange refund must be verified before NCM submission.",
          "EXCHANGE_PAYMENT_NOT_VERIFIED",
          409,
        );
      }
    }
    const normalizationFailure = NCM_EXCHANGE_NORMALIZATION_RETRY_PREFIXES.some((prefix) =>
      String(request.ncmSubmissionError || "").startsWith(prefix)
    );
    if (request.status === "NCM_CREATED" && normalizationFailure) {
      const assignment = await tx.orderAssignment.findUnique({
        where: { orderId: request.orderId },
        select: { distributorId: true },
      });
      const originalDistributorId = getOriginalDeliveryDistributorId({
        deliveryOrder: request.order.deliveryOrder,
        storedDistributorId: request.distributorId || request.settlementDistributorId,
        assignment,
      });
      if (!originalDistributorId) {
        throw fail("An assigned distributor is required for the NCM exchange return pickup.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
      }
      const distributor = await tx.distributor.findUnique({
        where: { id: originalDistributorId },
        select: NCM_DISTRIBUTOR_PICKUP_SELECT,
      });
      const previousAttempt = await tx.returnExchangeNcmAttempt.findFirst({
        where: {
          exchangeRequestId: request.id,
          operation: { in: ["CREATE_EXCHANGE", "NORMALIZE_EXCHANGE_WAYBILLS"] },
        },
        orderBy: { startedAt: "desc" },
        select: { responseJson: true },
      });
      const creationAttempt = await tx.returnExchangeNcmAttempt.findFirst({
        where: {
          exchangeRequestId: request.id,
          operation: "CREATE_EXCHANGE",
        },
        orderBy: { startedAt: "desc" },
        select: { requestJson: true, responseJson: true },
      });
      const recoveredWaybillIds = extractStandardExchangeWaybillIds(creationAttempt?.responseJson);
      let requestWithWaybillIds = request;
      if (recoveredWaybillIds) {
        if (
          (request.ncmReturnOrderId && Number(request.ncmReturnOrderId) !== recoveredWaybillIds.returnOrderId) ||
          (request.ncmReplacementOrderId && Number(request.ncmReplacementOrderId) !== recoveredWaybillIds.replacementOrderId)
        ) {
          throw fail(
            "Saved exchange waybill IDs conflict with the successful NCM creation response.",
            "EXCHANGE_NCM_WAYBILL_CONFLICT",
            409,
          );
        }
        const recoveredFields = {};
        if (!request.ncmReturnOrderId) recoveredFields.ncmReturnOrderId = recoveredWaybillIds.returnOrderId;
        if (!request.ncmReplacementOrderId) recoveredFields.ncmReplacementOrderId = recoveredWaybillIds.replacementOrderId;
        if (Object.keys(recoveredFields).length) {
          await tx.orderExchangeRequest.updateMany({
            where: {
              id: request.id,
              status: "NCM_CREATED",
              ncmReturnOrderId: request.ncmReturnOrderId,
              ncmReplacementOrderId: request.ncmReplacementOrderId,
            },
            data: recoveredFields,
          });
          requestWithWaybillIds =
            await tx.orderExchangeRequest.findUnique({ where: { id: request.id } }) || request;
        }
      }
      if (!requestWithWaybillIds.ncmReturnOrderId || !requestWithWaybillIds.ncmReplacementOrderId) {
        throw fail(
          "The exchange waybill IDs could not be recovered from the successful NCM booking response.",
          "EXCHANGE_NCM_IDS_MISSING",
          409,
        );
      }
      const expectedReplacementRecipient = getNcmCustomerRecipient(request.order);
      const createdReplacementOrderId = extractNcmCreatedOrderId(
        creationAttempt?.responseJson?.ncmOrderCreation?.replacementOrder,
      );
      const mayUseCreatedRecipient = (
        creationAttempt?.requestJson?.strategy === "STANDARD_RETURN_AND_REPLACEMENT_ORDERS" &&
        createdReplacementOrderId === Number(requestWithWaybillIds.ncmReplacementOrderId) &&
        replacementRecipientMatchesPayload(
          creationAttempt?.requestJson?.replacementOrder,
          expectedReplacementRecipient,
        )
      );
      const previousNormalizationError = previousAttempt?.responseJson?.normalizationError;
      const previousWaybillStates = previousAttempt?.responseJson?.priorWaybillStates || [];
      const doNotRepeatRedirect = (role) => (
        previousWaybillStates.some((state) => state.waybillRole === role) ||
        (
          previousNormalizationError?.waybillRole === role &&
          ["UNKNOWN", "ACCEPTED", "UNRESOLVED"].includes(previousNormalizationError.redirectOutcome)
        )
      );
      const legacyReturnRedirectUncertain =
        String(request.ncmSubmissionError || "").startsWith("NCM_RETURN_PICKUP_ADDRESS_UPDATE_FAILED:") &&
        !previousNormalizationError;
      const redirectPayload = buildNcmDistributorPickupRedirectPayload({
        ncmOrderId: requestWithWaybillIds.ncmReturnOrderId,
        vendorReference: request.order.deliveryOrder?.vendorReference,
        distributor,
        codCharge: 0,
      });
      const replacementCodAmount = await resolveNcmExchangeReplacementCodAmount(tx, request);
      const attemptNumber = await tx.returnExchangeNcmAttempt.count({
        where: { exchangeRequestId: request.id, operation: "NORMALIZE_EXCHANGE_WAYBILLS" },
      }) + 1;
      const attempt = await tx.returnExchangeNcmAttempt.create({
        data: {
          exchangeRequestId: request.id,
          operation: "NORMALIZE_EXCHANGE_WAYBILLS",
          idempotencyKey: `EXCHANGE:${request.id}:NORMALIZE_EXCHANGE_WAYBILLS:${attemptNumber}`,
          attemptNumber,
          requestUrl: "/api/v2/vendor/order/label -> /api/v2/vendor/order/redirect",
          requestJson: {
            returnWaybill: redirectPayload,
            replacementWaybill: {
              pk: requestWithWaybillIds.ncmReplacementOrderId,
              cod_charge: replacementCodAmount,
            },
          },
          result: "STARTED",
        },
      });
      await addEvent(tx, {
        exchangeRequestId: request.id,
        eventType: "NCM_EXCHANGE_WAYBILL_NORMALIZATION_STARTED",
        fromStatus: "NCM_CREATED",
        toStatus: "NCM_CREATED",
        actorRole: "SYSTEM",
        metadata: {
          returnOrderId: requestWithWaybillIds.ncmReturnOrderId,
          replacementOrderId: requestWithWaybillIds.ncmReplacementOrderId,
          replacementCodAmount,
          attemptNumber,
        },
        idempotencyKey: `${attempt.id}:STARTED`,
      });
      return {
        retryWaybillNormalization: true,
        request: requestWithWaybillIds,
        attempt,
        redirectPayload,
        distributor,
        replacementCodAmount,
        allowMissingReplacementRecipientWhenCodMatches: mayUseCreatedRecipient,
        allowReturnRedirect: !legacyReturnRedirectUncertain && !doNotRepeatRedirect("RETURN"),
        allowReplacementRedirect: !doNotRepeatRedirect("REPLACEMENT"),
      };
    }
    if (!["APPROVED", "NCM_REJECTED", "NCM_MANUAL_REQUIRED"].includes(request.status)) {
      throw fail("Only approved exchanges with a confirmed NCM rejection can be submitted.", "EXCHANGE_NOT_SUBMITTABLE", 409);
    }
    const standardOrderStrategy = Boolean(normalizedPackageDetails) || !canAutomaticallyCreateNcmExchange({
      orderItems: request.order.items,
      requestedItems: parseArray(request.items),
      replacementItems: parseArray(request.replacementItems),
    });
    const ncmOrderId = Number(request.order.deliveryOrder?.ncmOrderId);
    if (!Number.isInteger(ncmOrderId) || ncmOrderId <= 0) {
      throw fail("The original delivery does not have a valid NCM order ID.", "NCM_ORDER_ID_MISSING", 409);
    }
    const assignment = await tx.orderAssignment.findUnique({
      where: { orderId: request.orderId },
      select: { distributorId: true },
    });
    const originalDistributorId = getOriginalDeliveryDistributorId({
      deliveryOrder: request.order.deliveryOrder,
      storedDistributorId: request.distributorId || request.settlementDistributorId,
      assignment,
    });
    if (!originalDistributorId) {
      throw fail("An assigned distributor is required for the NCM exchange return pickup.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
    }
    const distributor = await tx.distributor.findUnique({
      where: { id: originalDistributorId },
      select: NCM_DISTRIBUTOR_PICKUP_SELECT,
    });
    const pickupRedirectPayload = buildNcmDistributorPickupRedirectPayload({
      ncmOrderId,
      vendorReference: request.order.deliveryOrder?.vendorReference,
      distributor,
      codCharge: 0,
      useBusinessContact: true,
    });
    const replacementCodAmount = await resolveNcmExchangeReplacementCodAmount(tx, request);
    const standardOrderPayloads = standardOrderStrategy
      ? buildStandardNcmExchangeOrderPayloads({
        request,
        distributor,
        replacementCodAmount,
        packageDetails: normalizedPackageDetails,
      })
      : null;
    const previousStatus = request.status;
    const attemptedAt = new Date();
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: request.id, status: previousStatus },
      data: {
        status: "SUBMITTING",
        ncmSubmissionAttemptedAt: attemptedAt,
        ncmSubmissionError: null,
      },
    });
    if (claimed.count !== 1) throw fail("Another NCM submission is already in progress.", "EXCHANGE_SUBMISSION_CONFLICT", 409);
    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    const attemptNumber = await tx.returnExchangeNcmAttempt.count({
      where: { exchangeRequestId: request.id, operation: "CREATE_EXCHANGE" },
    }) + 1;
    const requestJson = standardOrderStrategy
      ? {
        strategy: "STANDARD_RETURN_AND_REPLACEMENT_ORDERS",
        originalNcmOrderId: ncmOrderId,
        returnOrder: standardOrderPayloads.returnPayload,
        replacementOrder: standardOrderPayloads.replacementPayload,
        replacementCodCharge: replacementCodAmount,
        ...(normalizedPackageDetails ? { distributorPackageDetails: normalizedPackageDetails } : {}),
      }
      : {
        strategy: "NCM_EXCHANGE_CREATE",
        createExchange: { pk: ncmOrderId },
        returnPickupRedirect: {
          name: pickupRedirectPayload.name,
          phone: pickupRedirectPayload.phone,
          address: pickupRedirectPayload.address,
          vendorOrderid: pickupRedirectPayload.vendorOrderid,
          cod_charge: 0,
        },
        replacementCodCharge: replacementCodAmount,
      };
    const attempt = await tx.returnExchangeNcmAttempt.create({
      data: {
        exchangeRequestId: request.id,
        operation: "CREATE_EXCHANGE",
        idempotencyKey: `EXCHANGE:${request.id}:CREATE_EXCHANGE:${attemptNumber}`,
        attemptNumber,
        requestUrl: standardOrderStrategy
          ? "/api/v1/shipping-rate -> /api/v1/order/create (return + replacement)"
          : "/api/v2/vendor/order/exchange-create -> /api/v2/vendor/order/redirect",
        requestJson,
        result: "STARTED",
      },
    });
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "NCM_SUBMISSION_STARTED",
      fromStatus: previousStatus,
      toStatus: "SUBMITTING",
      actorId: actorId || undefined,
      actorRole: adminControl ? "ADMIN" : requireDistributorControl ? "DISTRIBUTOR" : "SYSTEM",
      metadata: {
        attemptNumber,
        ncmOrderId,
        distributorId: originalDistributorId,
        returnPickupAddressRedirectRequested: true,
        ...(normalizedPackageDetails ? { packageDetails: normalizedPackageDetails } : {}),
      },
      idempotencyKey: `EXCHANGE:${request.id}:SUBMISSION:${attemptNumber}`,
    });
    return {
      request: updated,
      ncmOrderId,
      attempt,
      pickupRedirectPayload,
      distributor,
      distributorId: originalDistributorId,
      replacementCodAmount,
      standardOrderStrategy,
      standardOrderPayloads,
      actorId,
      actorRole: adminControl ? "ADMIN" : requireDistributorControl ? "DISTRIBUTOR" : "SYSTEM",
    };
  }, { isolationLevel: "Serializable" });

  if (submission.retryWaybillNormalization) {
    try {
      const normalizedWaybills = await normalizeNcmExchangeWaybills({
        returnOrderId: submission.request.ncmReturnOrderId,
        replacementOrderId: submission.request.ncmReplacementOrderId,
        replacementCodAmount: submission.replacementCodAmount,
        vendorReference: submission.redirectPayload.vendorOrderid,
        distributor: submission.distributor,
        replacementRecipient: getNcmCustomerRecipient(submission.request.order),
        allowMissingReplacementRecipientWhenCodMatches: submission.allowMissingReplacementRecipientWhenCodMatches,
        allowReturnRedirect: submission.allowReturnRedirect,
        allowReplacementRedirect: submission.allowReplacementRedirect,
      });
      return await prisma.$transaction(async (tx) => {
        const updated = await tx.orderExchangeRequest.update({
          where: { id: requestId },
          data: {
            ncmSubmissionError: null,
            ncmChargePayer: "MERCHANT",
            ncmReturnCharge: normalizedWaybills.returnCharge,
            ncmReplacementCharge: normalizedWaybills.replacementCharge,
            ncmTotalCharge: normalizedWaybills.totalCharge,
          },
        });
        await tx.returnExchangeNcmAttempt.update({
          where: { id: submission.attempt.id },
          data: {
            result: "SUCCESS",
            httpStatus: normalizedWaybills.returnPickup.httpStatus || normalizedWaybills.replacementCod.httpStatus || null,
            responseJson: {
              returnPickupAddressRedirect: normalizedWaybills.returnPickup.data,
              returnPickupLabel: normalizedWaybills.returnPickup.verifiedLabel,
              replacementCodNormalization: normalizedWaybills.replacementCod.data,
              replacementLabel: normalizedWaybills.replacementCod.verifiedLabel,
              replacementRecipientVerificationSource: normalizedWaybills.replacementCod.recipientVerificationSource || "NCM_LABEL",
              returnOrderDetail: normalizedWaybills.returnDetail.status === "fulfilled" ? normalizedWaybills.returnDetail.value.data : null,
              replacementOrderDetail: normalizedWaybills.replacementDetail.status === "fulfilled" ? normalizedWaybills.replacementDetail.value.data : null,
              returnOrderDetailError: normalizedWaybills.returnDetail.status === "rejected" ? getNcmErrorMessage(normalizedWaybills.returnDetail.reason) : null,
              replacementOrderDetailError: normalizedWaybills.replacementDetail.status === "rejected" ? getNcmErrorMessage(normalizedWaybills.replacementDetail.reason) : null,
            },
            finishedAt: new Date(),
          },
        });
        await addEvent(tx, {
          exchangeRequestId: requestId,
          eventType: "NCM_EXCHANGE_WAYBILLS_NORMALIZED",
          fromStatus: "NCM_CREATED",
          toStatus: "NCM_CREATED",
          actorRole: "SYSTEM",
          metadata: {
            returnOrderId: updated.ncmReturnOrderId,
            replacementOrderId: updated.ncmReplacementOrderId,
            returnCharge: updated.ncmReturnCharge,
            replacementCharge: updated.ncmReplacementCharge,
            totalCharge: updated.ncmTotalCharge,
          },
          idempotencyKey: `${submission.attempt.id}:SUCCESS`,
        });
        return updated;
      });
    } catch (error) {
      const errorPrefix = `${error.code || "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED"}:`;
      const errorMessage = `${errorPrefix} ${getNcmErrorMessage(error)}`;
      await prisma.$transaction(async (tx) => {
        await tx.returnExchangeNcmAttempt.update({
          where: { id: submission.attempt.id },
          data: {
            result: "FAILED",
            httpStatus: error.httpStatus || null,
            responseJson: {
              response: error.response || null,
              attemptHistory: error.attemptHistory || [],
              normalizationError: {
                code: error.code || "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED",
                redirectAttempted: Boolean(error.redirectAttempted),
                redirectOutcome: error.redirectOutcome || null,
                waybillRole: error.waybillRole || null,
              },
              priorWaybillStates: error.priorWaybillStates || [],
            },
            errorCode: error.code || "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED",
            errorMessage,
            finishedAt: new Date(),
          },
        });
        await tx.orderExchangeRequest.update({
          where: { id: requestId },
          data: { ncmSubmissionError: errorMessage },
        });
        await addEvent(tx, {
          exchangeRequestId: requestId,
          eventType: "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED",
          fromStatus: "NCM_CREATED",
          toStatus: "NCM_CREATED",
          actorRole: "SYSTEM",
          reason: errorMessage.slice(0, 2000),
          metadata: {
            returnOrderId: submission.request.ncmReturnOrderId,
            replacementOrderId: submission.request.ncmReplacementOrderId,
            errorCode: error.code || null,
          },
          idempotencyKey: `${submission.attempt.id}:FAILED`,
        });
      });
      throw error;
    }
  }

  let createdExchange = null;
  let orderCreationStarted = false;
  let returnRateResponse = null;
  let replacementRateResponse = null;
  let response;
  let returnOrderId = Number(submission.request.ncmReturnOrderId) || null;
  let replacementOrderId = Number(submission.request.ncmReplacementOrderId) || null;
  try {
    if (submission.standardOrderStrategy) {
      const { returnPayload, replacementPayload } = submission.standardOrderPayloads;
      if (!returnOrderId) {
        returnRateResponse = await getShippingRate({
          creation: returnPayload.fbranch,
          destination: returnPayload.branch,
          type: returnPayload.delivery_type,
        });
      }
      if (!replacementOrderId) {
        replacementRateResponse = await getShippingRate({
          creation: replacementPayload.fbranch,
          destination: replacementPayload.branch,
          type: replacementPayload.delivery_type,
        });
      }

      const createStandardOrder = async (leg, payload, existingOrderId) => {
        if (existingOrderId) {
          return {
            ncmOrderId: existingOrderId,
            response: { data: { orderid: existingOrderId }, httpStatus: null },
            attemptHistory: [],
            createdByThisCall: false,
          };
        }
        orderCreationStarted = true;
        const orderResponse = await createOrderOnce(payload);
        const rejection = getNcmResponseRejection(orderResponse.data);
        if (rejection) {
          throw Object.assign(new Error(rejection), {
            code: "NCM_RESPONSE_REJECTED",
            httpStatus: orderResponse.httpStatus,
            response: orderResponse.data,
          });
        }
        const createdOrderId = extractNcmCreatedOrderId(orderResponse.data);
        if (!createdOrderId) {
          throw Object.assign(new Error(`NCM accepted the ${leg.toLowerCase()} exchange booking without returning a valid order ID.`), {
            code: "NCM_EXCHANGE_ORDER_ID_MISSING",
            httpStatus: orderResponse.httpStatus,
            response: orderResponse.data,
          });
        }
        await persistCreatedNcmExchangeWaybill({
          requestId,
          attemptId: submission.attempt.id,
          leg,
          ncmOrderId: createdOrderId,
        });
        return {
          ncmOrderId: createdOrderId,
          response: orderResponse,
          attemptHistory: orderResponse.attemptHistory || [],
          createdByThisCall: true,
        };
      };

      const returnResult = await createStandardOrder(
        "RETURN",
        returnPayload,
        returnOrderId
      );
      returnOrderId = returnResult.ncmOrderId;
      const replacementResult = await createStandardOrder(
        "REPLACEMENT",
        replacementPayload,
        replacementOrderId
      );
      replacementOrderId = replacementResult.ncmOrderId;
      response = {
        data: {
          strategy: "STANDARD_RETURN_AND_REPLACEMENT_ORDERS",
          returnOrder: returnResult.response.data,
          replacementOrder: replacementResult.response.data,
        },
        httpStatus: replacementResult.response.httpStatus || returnResult.response.httpStatus || 200,
        attemptHistory: [
          ...returnResult.attemptHistory,
          ...replacementResult.attemptHistory,
        ],
      };
      createdExchange = {
        response,
        returnOrderId,
        replacementOrderId,
        replacementOrderPayload: replacementResult.createdByThisCall ? replacementPayload : null,
        auditResponse: {
          standardReturnOrder: returnResult.response.data,
          standardReplacementOrder: replacementResult.response.data,
          returnRateQuote: returnRateResponse?.data || null,
          replacementRateQuote: replacementRateResponse?.data || null,
          returnOrderAttemptHistory: returnResult.attemptHistory,
          replacementOrderAttemptHistory: replacementResult.attemptHistory,
        },
      };
    } else {
      response = await createExchangeOrder({
        pk: submission.ncmOrderId,
      });
      const rejection = getNcmResponseRejection(response.data);
      if (rejection) {
        throw Object.assign(new Error(rejection), {
          code: "NCM_RESPONSE_REJECTED",
          httpStatus: response.httpStatus,
          response: response.data,
        });
      }
      returnOrderId = Number(response.data?.ven_order);
      replacementOrderId = Number(response.data?.cust_order);
      if (!Number.isInteger(returnOrderId) || returnOrderId <= 0 || !Number.isInteger(replacementOrderId) || replacementOrderId <= 0) {
        throw Object.assign(new Error("NCM returned an invalid exchange response; verify the exchange in the NCM portal before retrying."), {
          code: "NCM_EXCHANGE_RESPONSE_UNKNOWN",
          httpStatus: response.httpStatus,
          response: response.data,
        });
      }
      createdExchange = { response, returnOrderId, replacementOrderId };
    }

    const [returnDetailResult, replacementDetailResult] = await Promise.allSettled([
      getOrder(returnOrderId),
      getOrder(replacementOrderId),
    ]);
    const returnComment = buildExchangeNcmReturnComment(submission.request);
    const commentResult = await createOrderComment({ orderid: returnOrderId, comments: returnComment }).then(
      (result) => ({ status: "fulfilled", data: result.data, attemptHistory: result.attemptHistory || [] }),
      (error) => ({ status: "rejected", error: getNcmErrorMessage(error), response: error.response || null, attemptHistory: error.attemptHistory || [] }),
    );
    const returnDetail = returnDetailResult.status === "fulfilled" ? returnDetailResult.value.data : null;
    const replacementDetail = replacementDetailResult.status === "fulfilled" ? replacementDetailResult.value.data : null;
    const returnCharge = extractNcmDeliveryCharge(returnDetail);
    const replacementCharge = extractNcmDeliveryCharge(replacementDetail);
    const totalCharge = (
      returnCharge !== null && replacementCharge !== null
        ? Number((returnCharge + replacementCharge).toFixed(2))
        : null
    );
    const auditResponse = {
      ncmOrderCreation: response.data,
      attemptHistory: response.attemptHistory || [],
      returnOrderDetail: returnDetail,
      replacementOrderDetail: replacementDetail,
      returnOrderComment: returnComment,
      returnOrderCommentResponse: commentResult.status === "fulfilled" ? commentResult.data : null,
      returnOrderCommentError: commentResult.status === "rejected" ? commentResult.error : null,
      returnOrderCommentAttemptHistory: commentResult.attemptHistory,
      returnOrderDetailError: returnDetailResult.status === "rejected" ? getNcmErrorMessage(returnDetailResult.reason) : null,
      replacementOrderDetailError: replacementDetailResult.status === "rejected" ? getNcmErrorMessage(replacementDetailResult.reason) : null,
    };
    createdExchange = {
      ...createdExchange,
      returnCharge,
      replacementCharge,
      totalCharge,
      auditResponse,
    };
    const normalizedWaybills = await normalizeNcmExchangeWaybills({
      returnOrderId,
      replacementOrderId,
      replacementCodAmount: submission.replacementCodAmount,
      vendorReference: submission.pickupRedirectPayload.vendorOrderid,
      distributor: submission.distributor,
      replacementRecipient: getNcmCustomerRecipient(submission.request.order),
      allowMissingReplacementRecipientWhenCodMatches: Boolean(
        createdExchange.replacementOrderPayload &&
        replacementRecipientMatchesPayload(
          createdExchange.replacementOrderPayload,
          getNcmCustomerRecipient(submission.request.order),
        )
      ),
      initialReturnDetailResult: returnDetailResult,
      initialReplacementDetailResult: replacementDetailResult,
    });
    const replacementVerification = submission.standardOrderStrategy
      ? {
        result: "MATCH",
        actualItems: parseArray(submission.request.replacementItems).length
          ? parseArray(submission.request.replacementItems)
          : parseArray(submission.request.items),
        verificationSource: "APPROVED_STANDARD_ORDER_PAYLOAD",
      }
      : compareNcmReplacementItems(
        submission.request.replacementItems,
        normalizedWaybills.replacementDetail.status === "fulfilled"
          ? normalizedWaybills.replacementDetail.value.data
          : null,
      );
    const verificationStatus = replacementVerification.result === "MATCH"
      ? "VERIFIED"
      : replacementVerification.result === "MISMATCH"
        ? "MISMATCH"
        : "NEEDS_ADMIN_REVIEW";
    const verificationMessage = verificationStatus === "VERIFIED"
      ? submission.standardOrderStrategy
        ? normalizedWaybills.replacementCod.recipientVerificationSource === "NCM_CREATE_REQUEST"
          ? "NCM accepted the replacement waybill with the approved customer recipient, replacement items, and COD."
          : "The approved replacement items were included in the NCM order package and its recipient and COD were label-verified."
        : "NCM replacement items match the approved exchange plan."
      : verificationStatus === "MISMATCH"
        ? "NCM replacement items differ from the approved replacement plan. Hold fulfillment and resolve with NCM."
        : "NCM replacement item details were unavailable. Admin verification is required before fulfillment can be recorded.";
    const completedAuditResponse = {
      ...auditResponse,
      returnPickupAddressRedirect: normalizedWaybills.returnPickup.data,
      returnPickupLabel: normalizedWaybills.returnPickup.verifiedLabel,
      replacementCodNormalization: normalizedWaybills.replacementCod.data,
      replacementLabel: normalizedWaybills.replacementCod.verifiedLabel,
      replacementRecipientVerificationSource: normalizedWaybills.replacementCod.recipientVerificationSource || "NCM_LABEL",
      returnOrderDetailAfterNormalization: normalizedWaybills.returnDetail.status === "fulfilled" ? normalizedWaybills.returnDetail.value.data : null,
      replacementOrderDetailAfterNormalization: normalizedWaybills.replacementDetail.status === "fulfilled" ? normalizedWaybills.replacementDetail.value.data : null,
      returnOrderDetailAfterNormalizationError: normalizedWaybills.returnDetail.status === "rejected" ? getNcmErrorMessage(normalizedWaybills.returnDetail.reason) : null,
      replacementOrderDetailAfterNormalizationError: normalizedWaybills.replacementDetail.status === "rejected" ? getNcmErrorMessage(normalizedWaybills.replacementDetail.reason) : null,
      replacementItemVerification: replacementVerification,
    };
    const verifiedReturnCharge = normalizedWaybills.returnCharge;
    const verifiedReplacementCharge = normalizedWaybills.replacementCharge;
    const verifiedTotalCharge = verifiedReturnCharge !== null && verifiedReplacementCharge !== null
      ? Number((verifiedReturnCharge + verifiedReplacementCharge).toFixed(2))
      : null;
    createdExchange = {
      ...createdExchange,
      returnCharge: verifiedReturnCharge,
      replacementCharge: verifiedReplacementCharge,
      totalCharge: verifiedTotalCharge,
      replacementVerificationStatus: verificationStatus,
      auditResponse: completedAuditResponse,
    };
    return await prisma.$transaction(async (tx) => {
      const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
      if (!current || current.status !== "SUBMITTING") return current;
      const updated = await tx.orderExchangeRequest.update({
        where: { id: requestId },
        data: {
          status: "NCM_CREATED",
          ncmReturnOrderId: returnOrderId,
          ncmReplacementOrderId: replacementOrderId,
          returnPickupStatus: "AWAITING_PICKUP",
          replacementStatus: "CREATED",
          ncmReplacementVerificationStatus: verificationStatus,
          ncmReturnCharge: verifiedReturnCharge,
          ncmReplacementCharge: verifiedReplacementCharge,
          ncmTotalCharge: verifiedTotalCharge,
          ncmChargeSource: verifiedTotalCharge !== null ? "NCM_ORDER_DETAIL" : "NCM_ORDER_DETAIL_UNAVAILABLE",
          ncmChargePayer: "MERCHANT",
          ncmSubmissionError: verificationStatus === "VERIFIED"
            ? null
            : verificationMessage,
        },
      });
      await tx.returnExchangeNcmAttempt.update({
        where: { id: submission.attempt.id },
        data: { result: "SUCCESS", httpStatus: response.httpStatus, responseJson: completedAuditResponse, finishedAt: new Date() },
      });
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: "NCM_EXCHANGE_CREATED",
        fromStatus: "SUBMITTING",
        toStatus: "NCM_CREATED",
        actorId: submission.actorId || undefined,
        actorRole: submission.actorRole,
        metadata: { returnOrderId, replacementOrderId, returnCharge: updated.ncmReturnCharge, replacementCharge: updated.ncmReplacementCharge, totalCharge: updated.ncmTotalCharge, ncmResponse: response.data },
        idempotencyKey: `EXCHANGE:${requestId}:NCM_CREATED`,
      });
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: verificationStatus === "VERIFIED"
          ? "NCM_REPLACEMENT_VARIANT_VERIFIED"
          : "NCM_REPLACEMENT_VARIANT_REVIEW_REQUIRED",
        fromStatus: "NCM_CREATED",
        toStatus: "NCM_CREATED",
        actorRole: "SYSTEM",
        reason: verificationMessage,
        metadata: replacementVerification,
        idempotencyKey: `EXCHANGE:${requestId}:NCM_REPLACEMENT_VARIANT:${verificationStatus}`,
      });
      return updated;
    });
  } catch (error) {
    if (createdExchange) {
      const normalizationErrorCode = String(error.code || "").startsWith("NCM_")
        ? error.code
        : "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED";
      const errorMessage = `${normalizationErrorCode}: ${getNcmErrorMessage(error)}`;
      const updated = await prisma.$transaction(async (tx) => {
        const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
        if (!current || current.status !== "SUBMITTING") return current;
        const saved = await tx.orderExchangeRequest.update({
          where: { id: requestId },
          data: {
            status: "NCM_CREATED",
            ncmReturnOrderId: createdExchange.returnOrderId,
            ncmReplacementOrderId: createdExchange.replacementOrderId,
            returnPickupStatus: "AWAITING_PICKUP",
            replacementStatus: "CREATED",
            ncmReturnCharge: null,
            ncmReplacementCharge: null,
            ncmTotalCharge: null,
            ncmChargeSource: "NCM_ORDER_DETAIL_UNAVAILABLE",
            ncmChargePayer: "MERCHANT",
            ncmSubmissionError: errorMessage,
          },
        });
        await tx.returnExchangeNcmAttempt.update({
          where: { id: submission.attempt.id },
          data: {
            result: "NORMALIZATION_FAILED",
            httpStatus: error.httpStatus || null,
            responseJson: {
              ...createdExchange.auditResponse,
              normalizationErrorResponse: error.response || null,
              normalizationAttemptHistory: error.attemptHistory || [],
              normalizationError: {
                code: normalizationErrorCode,
                redirectAttempted: Boolean(error.redirectAttempted),
                redirectOutcome: error.redirectOutcome || null,
                waybillRole: error.waybillRole || null,
              },
              priorWaybillStates: error.priorWaybillStates || [],
            },
            errorCode: normalizationErrorCode,
            errorMessage,
            finishedAt: new Date(),
          },
        });
        await addEvent(tx, {
          exchangeRequestId: requestId,
          eventType: "NCM_EXCHANGE_WAYBILL_NORMALIZATION_FAILED",
          fromStatus: "SUBMITTING",
          toStatus: "NCM_CREATED",
          actorRole: "SYSTEM",
          reason: errorMessage.slice(0, 2000),
          metadata: {
            returnOrderId: createdExchange.returnOrderId,
            replacementOrderId: createdExchange.replacementOrderId,
            errorCode: normalizationErrorCode,
          },
          idempotencyKey: `${submission.attempt.id}:WAYBILL_NORMALIZATION_FAILED`,
        });
        await addEvent(tx, {
          exchangeRequestId: requestId,
          eventType: "NCM_EXCHANGE_CREATED",
          fromStatus: "SUBMITTING",
          toStatus: "NCM_CREATED",
          actorRole: "SYSTEM",
          metadata: {
            returnOrderId: createdExchange.returnOrderId,
            replacementOrderId: createdExchange.replacementOrderId,
            waybillNormalizationPending: true,
          },
          idempotencyKey: `EXCHANGE:${requestId}:NCM_CREATED`,
        });
        return saved;
      }, { isolationLevel: "Serializable" });
      throw Object.assign(new Error(errorMessage), {
        code: normalizationErrorCode,
        statusCode: error.statusCode || 502,
        request: updated,
      });
    }
    const explicitRejection = error.code === "NCM_RESPONSE_REJECTED" ||
      /^NCM_HTTP_4\d\d$/.test(String(error.code || "")) ||
      (submission.standardOrderStrategy && !orderCreationStarted);
    const nextStatus = explicitRejection ? "NCM_REJECTED" : "NCM_SUBMISSION_UNKNOWN";
    const errorMessage = getNcmErrorMessage(error);
    return prisma.$transaction(async (tx) => {
      const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
      if (!current || current.status !== "SUBMITTING") return current;
      const updated = await tx.orderExchangeRequest.update({
        where: { id: requestId },
        data: { status: nextStatus, ncmSubmissionError: errorMessage },
      });
      await tx.returnExchangeNcmAttempt.update({
        where: { id: submission.attempt.id },
        data: {
          result: explicitRejection ? "FAILED" : "UNKNOWN",
          httpStatus: error.httpStatus || null,
          responseJson: {
            response: error.response || null,
            attemptHistory: error.attemptHistory || [],
            strategy: submission.standardOrderStrategy ? "STANDARD_RETURN_AND_REPLACEMENT_ORDERS" : "NCM_EXCHANGE_CREATE",
            partialWaybillIds: {
              returnOrderId: current.ncmReturnOrderId || null,
              replacementOrderId: current.ncmReplacementOrderId || null,
            },
          },
          errorCode: error.code || "NCM_EXCHANGE_FAILED",
          errorMessage,
          finishedAt: new Date(),
        },
      });
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: nextStatus,
        fromStatus: "SUBMITTING",
        toStatus: nextStatus,
        actorId: submission.actorId || undefined,
        actorRole: submission.actorRole,
        reason: errorMessage.slice(0, 2000),
        metadata: {
          httpStatus: error.httpStatus || null,
          errorCode: error.code || null,
          response: error.response || null,
          partialWaybillIds: {
            returnOrderId: current.ncmReturnOrderId || null,
            replacementOrderId: current.ncmReplacementOrderId || null,
          },
        },
        idempotencyKey: `EXCHANGE:${requestId}:${nextStatus}:${current.ncmSubmissionAttemptedAt?.getTime() || Date.now()}`,
      });
      if (nextStatus === "NCM_REJECTED" && current.distributorId) {
        await createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: current.distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "CUSTOMER_EXCHANGE",
          title: "NCM exchange booking rejected",
          message: `NCM rejected the exchange booking for order ${current.orderId}. Admin will review the NCM response and create the waybills again when ready.`,
          href: "/distributor/exchanges",
          entityType: "OrderExchangeRequest",
          entityId: current.id,
          dedupeKey: `CUSTOMER_EXCHANGE_NCM_REJECTED:${current.id}:${submission.attempt.id}`,
        });
      }
      return updated;
    });
  }
};

export const submitDistributorApprovedExchange = ({
  requestId,
  distributorId,
  actorId,
  packageDetails,
}) => submitApprovedExchange(requestId, {
  distributorId,
  actorId,
  packageDetails,
  requireDistributorControl: true,
});

export const submitAdminApprovedExchange = ({
  requestId,
  actorId,
  readyConfirmed,
}) => submitApprovedExchange(requestId, {
  actorId,
  readyConfirmed,
  adminControl: true,
});

export const registerNcmExchangeWaybills = async ({
  requestId,
  adminId,
  ncmReturnOrderId,
  ncmReplacementOrderId,
  returnPickupMode,
  replacementItemsVerified = false,
  reason,
  allowUnknownOutcome = false,
}) => {
  const returnId = Number(ncmReturnOrderId);
  const replacementId = Number(ncmReplacementOrderId);
  const normalizedPickupMode = String(returnPickupMode || "").trim().toUpperCase();
  const registrationReason = String(reason || "").trim();
  if (
    !requestId ||
    !Number.isSafeInteger(returnId) ||
    returnId <= 0 ||
    !Number.isSafeInteger(replacementId) ||
    replacementId <= 0 ||
    returnId === replacementId ||
    !["CUSTOMER_DOOR_PICKUP", "CUSTOMER_DROPOFF_AT_BRANCH"].includes(normalizedPickupMode) ||
    registrationReason.length < 5
  ) {
    throw fail("Enter separate NCM waybill IDs, choose the customer-origin mode, and explain what was verified.", "INVALID_NCM_EXCHANGE_IDS");
  }

  const registration = await prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({
      where: { id: requestId },
      include: { order: { include: { deliveryOrder: true } } },
    });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    const allowedStatuses = allowUnknownOutcome
      ? ["SUBMITTING", "NCM_SUBMISSION_UNKNOWN"]
      : ["NCM_REJECTED", "NCM_MANUAL_REQUIRED"];
    const staleVerification = request.status === "NCM_WAYBILLS_VERIFYING" &&
      Date.now() - request.updatedAt.getTime() >= 120000;
    if (!allowedStatuses.includes(request.status) && !staleVerification) {
      throw fail(
        allowUnknownOutcome
          ? "Only an exchange with an unknown NCM result can be resolved with waybill IDs."
          : "Manual waybill registration is available only after NCM confirms that automatic exchange creation was rejected.",
        allowUnknownOutcome ? "EXCHANGE_NOT_UNKNOWN" : "EXCHANGE_NOT_MANUALLY_REGISTERABLE",
        409,
      );
    }
    const customerSettlementAmount = getExchangeCustomerSettlementAmount(request);
    if (request.deliveryRoute === "NCM" && customerSettlementAmount.isNegative()) {
      const verifiedRefund = await tx.distributorCashEvent.findFirst({
        where: {
          orderExchangeRequestId: request.id,
          distributorId: request.settlementDistributorId,
          eventType: "EXCHANGE_DOWNGRADE_REFUND",
          status: "VERIFIED",
          amount: customerSettlementAmount.abs(),
        },
        select: { id: true },
      });
      if (!verifiedRefund) {
        throw fail(
          "The exact distributor downgrade refund must be verified before registering NCM exchange waybills.",
          "EXCHANGE_PAYMENT_NOT_VERIFIED",
          409,
        );
      }
    }
    if (request.deliveryRoute === "NCM") {
      await assertDistributorOrderScansComplete({
        tx,
        distributorId: request.distributorId || request.settlementDistributorId,
        contextType: "EXCHANGE_REPLACEMENT",
        contextId: request.id,
      });
    }
    if (
      request.status === "SUBMITTING" &&
      request.ncmSubmissionAttemptedAt &&
      Date.now() - request.ncmSubmissionAttemptedAt.getTime() < 120000
    ) {
      throw fail("The NCM exchange request may still be in progress. Wait two minutes before resolving it manually.", "NCM_SUBMISSION_STILL_ACTIVE", 409);
    }
    if (
      (request.ncmReturnOrderId && Number(request.ncmReturnOrderId) !== returnId) ||
      (request.ncmReplacementOrderId && Number(request.ncmReplacementOrderId) !== replacementId)
    ) {
      throw fail("Submitted NCM waybill IDs must match any IDs already recorded for this exchange.", "EXCHANGE_NCM_IDS_ALREADY_REGISTERED", 409);
    }
    const originalNcmOrderId = Number(request.order?.deliveryOrder?.ncmOrderId);
    if (
      !Number.isSafeInteger(originalNcmOrderId) ||
      originalNcmOrderId <= 0 ||
      returnId === originalNcmOrderId ||
      replacementId === originalNcmOrderId
    ) {
      throw fail("The original delivery must have a valid NCM ID distinct from both exchange waybills.", "NCM_ORDER_ID_MISSING", 409);
    }

    const priorVerification = staleVerification
      ? await tx.returnExchangeNcmAttempt.findFirst({
        where: { exchangeRequestId: request.id, operation: "REGISTER_EXCHANGE_WAYBILLS" },
        orderBy: { startedAt: "desc" },
        select: { requestJson: true },
      })
      : null;
    const previousStatus = staleVerification
      ? priorVerification?.requestJson?.previousStatus || "NCM_REJECTED"
      : request.status === "SUBMITTING" ? "NCM_SUBMISSION_UNKNOWN" : request.status;
    const [existingExchange, existingReturn, existingShipment, existingDelivery] = await Promise.all([
      tx.orderExchangeRequest.findFirst({
        where: {
          id: { not: request.id },
          OR: [
            { ncmReturnOrderId: { in: [returnId, replacementId] } },
            { ncmReplacementOrderId: { in: [returnId, replacementId] } },
          ],
        },
        select: { id: true },
      }),
      tx.customerReturn.findFirst({
        where: {
          OR: [
            { ncmReturnOrderId: { in: [returnId, replacementId] } },
            { ncmReturnPickupOrderId: { in: [returnId, replacementId] } },
            { ncmReturnDropoffOrderId: { in: [returnId, replacementId] } },
          ],
        },
        select: { id: true },
      }),
      tx.stockTransferShipment.findFirst({
        where: { ncmOrderId: { in: [String(returnId), String(replacementId)] } },
        select: { id: true },
      }),
      tx.deliveryOrder.findFirst({
        where: { ncmOrderId: { in: [returnId, replacementId] } },
        select: { id: true },
      }),
    ]);
    if (existingExchange || existingReturn || existingShipment || existingDelivery) {
      throw fail("One of these NCM waybill IDs is already linked to another delivery, return, or shipment.", "NCM_EXCHANGE_ORDER_ID_CONFLICT", 409);
    }

    const claimed = await tx.orderExchangeRequest.updateMany({
      where: {
        id: request.id,
        status: request.status,
        ncmReturnOrderId: request.ncmReturnOrderId,
        ncmReplacementOrderId: request.ncmReplacementOrderId,
      },
      data: { status: "NCM_WAYBILLS_VERIFYING" },
    });
    if (claimed.count !== 1) throw fail("This NCM exchange outcome is already being resolved.", "EXCHANGE_NCM_RESOLUTION_CONFLICT", 409);
    const attemptNumber = await tx.returnExchangeNcmAttempt.count({
      where: { exchangeRequestId: request.id, operation: "REGISTER_EXCHANGE_WAYBILLS" },
    }) + 1;
    const attempt = await tx.returnExchangeNcmAttempt.create({
      data: {
        exchangeRequestId: request.id,
        operation: "REGISTER_EXCHANGE_WAYBILLS",
        idempotencyKey: `EXCHANGE:${request.id}:REGISTER_EXCHANGE_WAYBILLS:${attemptNumber}`,
        attemptNumber,
        requestUrl: "/api/v2/vendor/order/label/<return-waybill> and /api/v2/vendor/order/label/<replacement-waybill>",
        requestJson: {
          returnOrderId: returnId,
          replacementOrderId: replacementId,
          returnPickupMode: normalizedPickupMode,
          reason: registrationReason,
          source: allowUnknownOutcome ? "UNKNOWN_OUTCOME_RESOLUTION" : "MANUAL_AFTER_CONFIRMED_REJECTION",
          previousStatus,
        },
        result: "STARTED",
      },
    });
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "NCM_EXCHANGE_WAYBILL_VERIFICATION_STARTED",
      fromStatus: request.status,
      toStatus: "NCM_WAYBILLS_VERIFYING",
      actorId: adminId,
      actorRole: "ADMIN",
      reason: registrationReason,
      metadata: { returnOrderId: returnId, replacementOrderId: replacementId },
      idempotencyKey: `${attempt.id}:STARTED`,
    });
    return {
      request,
      attempt,
      previousStatus,
      originalNcmOrderId,
    };
  }, { isolationLevel: "Serializable" });

  try {
    const assignment = await prisma.orderAssignment.findUnique({
      where: { orderId: registration.request.orderId },
      select: { distributorId: true },
    });
    const distributorId = getOriginalDeliveryDistributorId({
      deliveryOrder: registration.request.order.deliveryOrder,
      storedDistributorId: registration.request.distributorId || registration.request.settlementDistributorId,
      assignment,
    });
    if (!distributorId) {
      throw fail("The original delivery distributor is required to verify the exchange return label.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
    }
    const distributor = await prisma.distributor.findUnique({
      where: { id: distributorId },
      select: NCM_DISTRIBUTOR_PICKUP_SELECT,
    });
    if (!distributor) {
      throw fail("The original delivery distributor profile is unavailable.", "NCM_RETURN_DISTRIBUTOR_REQUIRED", 409);
    }
    const returnPickup = await redirectNcmReturnPickup({
      ncmOrderId: returnId,
      vendorReference: registration.request.order.deliveryOrder?.vendorReference,
      distributor,
      codCharge: 0,
      useBusinessContact: true,
      allowRedirect: false,
    });
    const replacementCodAmount = await resolveNcmExchangeReplacementCodAmount(prisma, registration.request);
    const replacementCod = await ensureNcmExchangeReplacementCod({
      ncmOrderId: replacementId,
      expectedCod: replacementCodAmount,
      expectedRecipient: getNcmCustomerRecipient(registration.request.order),
      allowRedirect: false,
    });
    const [returnDetail, replacementDetail] = await Promise.allSettled([
      getOrder(returnId),
      getOrder(replacementId),
    ]);
    const replacementVerification = compareNcmReplacementItems(
      registration.request.replacementItems,
      replacementDetail.status === "fulfilled" ? replacementDetail.value.data : null,
    );
    if (replacementVerification.result === "MISMATCH") {
      throw fail("The NCM replacement waybill does not match the approved product, variant, or quantity.", "NCM_REPLACEMENT_ITEMS_MISMATCH", 409);
    }
    if (replacementVerification.result === "UNVERIFIABLE" && !replacementItemsVerified) {
      throw fail("The NCM order details do not expose replacement items. Confirm in the NCM portal that the replacement matches the approved plan.", "NCM_REPLACEMENT_ITEMS_UNVERIFIED", 409);
    }
    const returnCharge = returnDetail.status === "fulfilled"
      ? extractNcmDeliveryCharge(returnDetail.value.data)
      : null;
    const replacementCharge = replacementDetail.status === "fulfilled"
      ? extractNcmDeliveryCharge(replacementDetail.value.data)
      : null;
    const totalCharge = returnCharge !== null && replacementCharge !== null
      ? Number((returnCharge + replacementCharge).toFixed(2))
      : null;

    return await prisma.$transaction(async (tx) => {
      const current = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
      if (!current || current.status !== "NCM_WAYBILLS_VERIFYING") {
        throw fail("The exchange changed while its NCM waybills were being verified.", "EXCHANGE_NCM_RESOLUTION_CONFLICT", 409);
      }
      const [existingExchange, existingReturn, existingShipment, existingDelivery] = await Promise.all([
        tx.orderExchangeRequest.findFirst({
          where: {
            id: { not: requestId },
            OR: [
              { ncmReturnOrderId: { in: [returnId, replacementId] } },
              { ncmReplacementOrderId: { in: [returnId, replacementId] } },
            ],
          },
          select: { id: true },
        }),
        tx.customerReturn.findFirst({
          where: {
            OR: [
              { ncmReturnOrderId: { in: [returnId, replacementId] } },
              { ncmReturnPickupOrderId: { in: [returnId, replacementId] } },
              { ncmReturnDropoffOrderId: { in: [returnId, replacementId] } },
            ],
          },
          select: { id: true },
        }),
        tx.stockTransferShipment.findFirst({
          where: { ncmOrderId: { in: [String(returnId), String(replacementId)] } },
          select: { id: true },
        }),
        tx.deliveryOrder.findFirst({
          where: { ncmOrderId: { in: [returnId, replacementId] } },
          select: { id: true },
        }),
      ]);
      if (existingExchange || existingReturn || existingShipment || existingDelivery) {
        throw fail("One of these NCM waybill IDs is already linked to another delivery, return, or shipment.", "NCM_EXCHANGE_ORDER_ID_CONFLICT", 409);
      }
      const updated = await tx.orderExchangeRequest.update({
        where: { id: requestId },
        data: {
          status: "NCM_CREATED",
          ncmReturnOrderId: returnId,
          ncmReplacementOrderId: replacementId,
          returnPickupStatus: "AWAITING_PICKUP",
          replacementStatus: "CREATED",
          ncmReplacementVerificationStatus: "VERIFIED",
          ncmReturnCharge: returnCharge,
          ncmReplacementCharge: replacementCharge,
          ncmTotalCharge: totalCharge,
          ncmChargeSource: totalCharge !== null ? "NCM_ORDER_DETAIL" : "NCM_ORDER_DETAIL_UNAVAILABLE",
          ncmChargePayer: "MERCHANT",
          ncmSubmissionError: null,
        },
      });
      await tx.returnExchangeNcmAttempt.update({
        where: { id: registration.attempt.id },
        data: {
          result: "SUCCESS",
          responseJson: {
            returnPickupLabel: returnPickup.verifiedLabel,
            replacementLabel: replacementCod.verifiedLabel,
            returnOrderDetail: returnDetail.status === "fulfilled" ? returnDetail.value.data : null,
            replacementOrderDetail: replacementDetail.status === "fulfilled" ? replacementDetail.value.data : null,
            returnOrderDetailError: returnDetail.status === "rejected" ? getNcmErrorMessage(returnDetail.reason) : null,
            replacementOrderDetailError: replacementDetail.status === "rejected" ? getNcmErrorMessage(replacementDetail.reason) : null,
            replacementItemVerification: {
              ...replacementVerification,
              verificationSource: replacementVerification.result === "MATCH" ? "NCM_ORDER_DETAILS" : "ADMIN_ATTESTATION",
            },
          },
          finishedAt: new Date(),
        },
      });
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: "NCM_EXCHANGE_WAYBILLS_REGISTERED",
        fromStatus: "NCM_WAYBILLS_VERIFYING",
        toStatus: "NCM_CREATED",
        actorId: adminId,
        actorRole: "ADMIN",
        reason: registrationReason,
        metadata: {
          returnOrderId: returnId,
          replacementOrderId: replacementId,
          returnPickupMode: normalizedPickupMode,
          distributorId,
          returnAddressVerified: true,
          returnCodCharge: 0,
          returnPickupOriginAttestedByAdmin: true,
          replacementCodAmount,
          replacementRecipientVerified: true,
          replacementItemsVerified: true,
          replacementVerificationSource: replacementVerification.result === "MATCH" ? "NCM_ORDER_DETAILS" : "ADMIN_ATTESTATION",
          returnCharge,
          replacementCharge,
          totalCharge,
          originalNcmOrderId: registration.originalNcmOrderId,
          manualRegistration: true,
        },
        idempotencyKey: `${registration.attempt.id}:SUCCESS`,
      });
      return updated;
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    const errorMessage = `${error.code || "NCM_EXCHANGE_WAYBILL_VERIFICATION_FAILED"}: ${getNcmErrorMessage(error)}`;
    await prisma.$transaction(async (tx) => {
      await tx.orderExchangeRequest.updateMany({
        where: { id: requestId, status: "NCM_WAYBILLS_VERIFYING" },
        data: { status: registration.previousStatus, ncmSubmissionError: errorMessage },
      });
      await tx.returnExchangeNcmAttempt.update({
        where: { id: registration.attempt.id },
        data: {
          result: "FAILED",
          httpStatus: error.httpStatus || null,
          responseJson: error.response || null,
          errorCode: error.code || "NCM_EXCHANGE_WAYBILL_VERIFICATION_FAILED",
          errorMessage,
          finishedAt: new Date(),
        },
      });
      await addEvent(tx, {
        exchangeRequestId: requestId,
        eventType: "NCM_EXCHANGE_WAYBILL_VERIFICATION_FAILED",
        fromStatus: "NCM_WAYBILLS_VERIFYING",
        toStatus: registration.previousStatus,
        actorId: adminId,
        actorRole: "ADMIN",
        reason: errorMessage.slice(0, 2000),
        metadata: { returnOrderId: returnId, replacementOrderId: replacementId },
        idempotencyKey: `${registration.attempt.id}:FAILED`,
      });
    });
    throw error;
  }
};

export const verifyNcmExchangeReplacementItems = async ({
  requestId,
  adminId,
  reason,
  verifiedInNcmPortal = false,
}) => {
  const verificationReason = String(reason || "").trim();
  if (!requestId || verificationReason.length < 5) {
    throw fail("Record how the replacement waybill was verified.", "NCM_REPLACEMENT_VERIFICATION_REASON_REQUIRED");
  }
  const request = await prisma.orderExchangeRequest.findUnique({
    where: { id: requestId },
    include: { order: true },
  });
  if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
  if (
    request.deliveryRoute !== "NCM" ||
    !request.ncmReplacementOrderId ||
    !["NCM_CREATED", "IN_PROGRESS", "RETURN_PICKUP_COMPLETE", "RETURN_RECEIVED", "INSPECTED"].includes(request.status)
  ) {
    throw fail("Only an active NCM exchange with a replacement waybill can be verified.", "NCM_REPLACEMENT_NOT_VERIFIABLE", 409);
  }
  if (request.ncmReplacementVerificationStatus === "COD_UPDATE_PENDING") {
    throw fail("An NCM replacement COD update is unresolved. Reconcile that update before verifying the replacement again.", "NCM_EXCHANGE_COD_UPDATE_IN_PROGRESS", 409);
  }
  if (request.ncmReplacementVerificationStatus === "VERIFIED") {
    return { request, duplicate: true };
  }

  const response = await getOrder(request.ncmReplacementOrderId);
  const comparison = compareNcmReplacementItems(
    request.replacementItems,
    response.data,
  );
  if (comparison.result === "MISMATCH") {
    await prisma.$transaction(async (tx) => {
      const changed = await tx.orderExchangeRequest.updateMany({
        where: {
          id: request.id,
          OR: [
            { ncmReplacementVerificationStatus: null },
            { ncmReplacementVerificationStatus: { not: "VERIFIED" } },
          ],
        },
        data: { ncmReplacementVerificationStatus: "MISMATCH" },
      });
      if (changed.count) {
        await addEvent(tx, {
          exchangeRequestId: request.id,
          eventType: "NCM_REPLACEMENT_VARIANT_MISMATCH",
          fromStatus: request.status,
          toStatus: request.status,
          actorId: adminId,
          actorRole: "ADMIN",
          reason: verificationReason,
          metadata: { replacementOrderId: request.ncmReplacementOrderId, comparison },
          idempotencyKey: `EXCHANGE:${request.id}:NCM_REPLACEMENT_VARIANT:MISMATCH:${request.ncmReplacementOrderId}:${randomUUID()}`,
        });
      }
    });
    throw fail("The NCM replacement waybill does not match the approved product, variant, or quantity.", "NCM_REPLACEMENT_ITEMS_MISMATCH", 409);
  }
  if (comparison.result === "UNVERIFIABLE" && !verifiedInNcmPortal) {
    await prisma.$transaction(async (tx) => {
      const changed = await tx.orderExchangeRequest.updateMany({
        where: {
          id: request.id,
          OR: [
            { ncmReplacementVerificationStatus: null },
            { ncmReplacementVerificationStatus: { not: "VERIFIED" } },
          ],
        },
        data: { ncmReplacementVerificationStatus: "NEEDS_ADMIN_REVIEW" },
      });
      if (changed.count) {
        await addEvent(tx, {
          exchangeRequestId: request.id,
          eventType: "NCM_REPLACEMENT_VARIANT_UNVERIFIABLE",
          fromStatus: request.status,
          toStatus: request.status,
          actorId: adminId,
          actorRole: "ADMIN",
          reason: verificationReason,
          metadata: { replacementOrderId: request.ncmReplacementOrderId, comparison },
          idempotencyKey: `EXCHANGE:${request.id}:NCM_REPLACEMENT_VARIANT:UNVERIFIABLE:${request.ncmReplacementOrderId}:${randomUUID()}`,
        });
      }
    });
    throw fail("The NCM order details do not expose replacement items. Confirm the product, variant, and quantity in the NCM portal.", "NCM_REPLACEMENT_ITEMS_UNVERIFIED", 409);
  }

  return prisma.$transaction(async (tx) => {
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: {
        id: request.id,
        status: { in: ["NCM_CREATED", "IN_PROGRESS", "RETURN_PICKUP_COMPLETE", "RETURN_RECEIVED", "INSPECTED"] },
        OR: [
          { ncmReplacementVerificationStatus: null },
          { ncmReplacementVerificationStatus: { not: "VERIFIED" } },
        ],
      },
      data: { ncmReplacementVerificationStatus: "VERIFIED", ncmSubmissionError: null },
    });
    if (claimed.count !== 1) {
      const current = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
      if (current?.ncmReplacementVerificationStatus === "VERIFIED") return { request: current, duplicate: true };
      throw fail("The NCM exchange changed while its replacement was being verified.", "NCM_REPLACEMENT_VERIFICATION_CONFLICT", 409);
    }
    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "NCM_REPLACEMENT_VARIANT_VERIFIED",
      fromStatus: request.status,
      toStatus: request.status,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: verificationReason,
      metadata: {
        replacementOrderId: request.ncmReplacementOrderId,
        comparison,
        verificationSource: comparison.result === "MATCH" ? "NCM_ORDER_DETAILS" : "ADMIN_ATTESTATION",
      },
      idempotencyKey: `EXCHANGE:${request.id}:NCM_REPLACEMENT_VARIANT:VERIFIED`,
    });
    return { request: updated, duplicate: false };
  }, { isolationLevel: "Serializable" });
};

export const resolveUnknownExchangeSubmission = async ({ requestId, adminId, outcome, ncmReturnOrderId, ncmReplacementOrderId, returnPickupMode, reason }) => {
  const resolution = String(outcome || "").trim().toUpperCase();
  const resolutionReason = String(reason || "").trim();
  if (!requestId || !["FOUND", "NOT_CREATED"].includes(resolution) || resolutionReason.length < 5) {
    throw fail("Choose the verified NCM outcome and provide investigation notes.", "INVALID_NCM_RESOLUTION");
  }
  if (resolution === "FOUND") {
    return registerNcmExchangeWaybills({
      requestId,
      adminId,
      ncmReturnOrderId,
      ncmReplacementOrderId,
      returnPickupMode,
      reason: resolutionReason,
      allowUnknownOutcome: true,
    });
  }
  return prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (!["SUBMITTING", "NCM_SUBMISSION_UNKNOWN"].includes(request.status)) {
      throw fail("Only an exchange with an unknown NCM result can be resolved here.", "EXCHANGE_NOT_UNKNOWN", 409);
    }
    if (request.status === "SUBMITTING" && request.ncmSubmissionAttemptedAt && Date.now() - request.ncmSubmissionAttemptedAt.getTime() < 120000) {
      throw fail("The NCM exchange request may still be in progress. Wait two minutes before resolving it manually.", "NCM_SUBMISSION_STILL_ACTIVE", 409);
    }
    if (
      request.deliveryRoute === "NCM" &&
      getExchangeCustomerSettlementAmount(request).isNegative()
    ) {
      const verifiedRefund = await tx.distributorCashEvent.findFirst({
        where: {
          orderExchangeRequestId: request.id,
          distributorId: request.settlementDistributorId,
          eventType: "EXCHANGE_DOWNGRADE_REFUND",
          status: "VERIFIED",
          amount: getExchangeCustomerSettlementAmount(request).abs(),
        },
        select: { id: true },
      });
      if (!verifiedRefund) {
        throw fail("The exact distributor downgrade refund must be verified before creating NCM exchange waybills.", "EXCHANGE_PAYMENT_NOT_VERIFIED", 409);
      }
    }

    const nextStatus = "NCM_REJECTED";
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: request.id, status: request.status },
      data: {
        status: nextStatus,
        ncmSubmissionError: resolutionReason,
      },
    });
    if (claimed.count !== 1) throw fail("This NCM result was already resolved.", "EXCHANGE_NCM_RESOLUTION_CONFLICT", 409);
    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "NCM_OUTCOME_CONFIRMED_NOT_CREATED",
      fromStatus: request.status,
      toStatus: nextStatus,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: resolutionReason,
      metadata: {
        knownReturnOrderId: request.ncmReturnOrderId || null,
        knownReplacementOrderId: request.ncmReplacementOrderId || null,
        resolutionScope: request.ncmReturnOrderId || request.ncmReplacementOrderId
          ? "MISSING_WAYBILL_CONFIRMED_NOT_CREATED"
          : "NO_EXCHANGE_WAYBILL_CREATED",
      },
      idempotencyKey: `EXCHANGE:${request.id}:NCM_RESOLUTION:${request.ncmSubmissionAttemptedAt?.getTime() || request.updatedAt.getTime()}`,
    });
    return updated;
  }, { isolationLevel: "Serializable" });
};

export const mapExchangeNcmStatus = (status, event) => {
  const value = normalized(status || event).replace(/[_-]+/g, " ");
  if (["pickup failed", "failed pickup", "pickup unsuccessful", "not picked up", "customer unavailable"].includes(value)) return "PICKUP_FAILED";
  if (["delivery failed", "failed delivery", "delivery unsuccessful", "customer refused", "not delivered"].includes(value)) return "DELIVERY_FAILED";
  if (["cancelled", "canceled", "order cancelled", "order canceled"].includes(value)) return "CANCELLED";
  if (["pickup complete", "pickup completed"].includes(value)) return "PICKUP_COMPLETE";
  if (["returned", "returned to vendor", "sent to vendor"].includes(value)) return "DELIVERED_TO_VENDOR";
  if (["delivered", "delivery complete", "delivery completed"].includes(value)) return "DELIVERED";
  if (["sent for pickup", "pickup order created", "drop off order created"].includes(value)) return "PICKUP_PENDING";
  if (["sent for delivery", "dispatched", "arrived", "out for delivery", "in transit"].includes(value)) return "IN_TRANSIT";
  return String(status || event || "UNKNOWN").slice(0, 64);
};

const ncmStatusRank = (status) => ({
  CREATED: 0,
  AWAITING_PICKUP: 0,
  PICKUP_PENDING: 1,
  PICKUP_COMPLETE: 2,
  IN_TRANSIT: 3,
  DELIVERED: 4,
  DELIVERED_TO_VENDOR: 5,
}[String(status || "").toUpperCase()] ?? -1);

export const isExchangeReturnReceiptConfirmed = ({ mappedStatus, currentStatus }) => (
  mappedStatus === "DELIVERED_TO_VENDOR" ||
  (mappedStatus === "DELIVERED" && ncmStatusRank(currentStatus) >= ncmStatusRank("PICKUP_COMPLETE"))
);

export const applyExchangeNcmStatus = async ({
  ncmOrderId,
  status,
  event,
  timestamp,
  rawJson = null,
  source = "NCM_WEBHOOK",
  postExchangeCod = postNcmExchangeCodReceivable,
}) => {
  const numericId = Number(ncmOrderId);
  if (!Number.isInteger(numericId) || numericId <= 0) return false;
  const request = await prisma.orderExchangeRequest.findFirst({
    where: { OR: [{ ncmReturnOrderId: numericId }, { ncmReplacementOrderId: numericId }] },
  });
  if (!request) return false;

  const isReturnLeg = request.ncmReturnOrderId === numericId;
  const happenedAt = timestamp && !Number.isNaN(new Date(timestamp).getTime()) ? new Date(timestamp) : new Date();
  await recordNcmStatusHistory({
    tx: prisma,
    ncmOrderId: numericId,
    contextType: "ORDER_EXCHANGE",
    leg: isReturnLeg ? "RETURN" : "REPLACEMENT",
    source,
    status,
    event,
    timestamp,
    rawJson: rawJson || { status, event, timestamp },
    exchangeRequestId: request.id,
  });
  if (request.ncmSubmissionAttemptedAt && happenedAt < request.ncmSubmissionAttemptedAt) return false;
  const updated = await prisma.$transaction(async (tx) => {
    const current = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    if (!current) return null;
    const fromStatus = current.status;
    const currentLegStatus = isReturnLeg ? current.returnPickupStatus : current.replacementStatus;
    const mappedLegStatus = mapExchangeNcmStatus(status, event);
    if (
      !isReturnLeg &&
      mappedLegStatus === "DELIVERED" &&
      current.ncmReplacementVerificationStatus !== "VERIFIED"
    ) {
      await addEvent(tx, {
        exchangeRequestId: current.id,
        eventType: "NCM_REPLACEMENT_DELIVERY_HELD_UNVERIFIED",
        fromStatus: current.status,
        toStatus: current.status,
        actorRole: source,
        reason: "Carrier reports delivery, but the replacement item has not been verified against the approved plan.",
        metadata: {
          ncmOrderId: numericId,
          status,
          event,
          verificationStatus: current.ncmReplacementVerificationStatus,
          occurredAt: happenedAt.toISOString(),
        },
        idempotencyKey: `EXCHANGE_NCM_HELD:${numericId}:${timestamp || status || event || "NO_TIMESTAMP"}`,
      }).catch((error) => {
        if (error.code !== "P2002") throw error;
      });
      return current;
    }
    const returnReceiptConfirmed = isReturnLeg && isExchangeReturnReceiptConfirmed({
      mappedStatus: mappedLegStatus,
      currentStatus: currentLegStatus,
    });
    const requestedLegStatus = isReturnLeg
      ? mappedLegStatus === "DELIVERED"
        ? (returnReceiptConfirmed ? "DELIVERED_TO_VENDOR" : currentLegStatus)
        : mappedLegStatus
      : ["returned to vendor", "returned to sender", "returned to origin"].includes(
          normalized(status || event).replace(/[_-]+/g, " "),
        )
        ? "RETURNED_TO_VENDOR"
        : mappedLegStatus === "DELIVERED_TO_VENDOR"
          ? currentLegStatus
        : mappedLegStatus === "PICKUP_COMPLETE"
          ? "IN_TRANSIT"
        : mappedLegStatus === "PICKUP_FAILED"
          ? "DELIVERY_FAILED"
          : mappedLegStatus;
    const isExceptionStatus = ["PICKUP_FAILED", "DELIVERY_FAILED", "RETURNED_TO_VENDOR", "CANCELLED"].includes(requestedLegStatus);
    const isStaleStatus = !isExceptionStatus && ncmStatusRank(requestedLegStatus) >= 0 && ncmStatusRank(currentLegStatus) > ncmStatusRank(requestedLegStatus);
    const appliedLegStatus = isStaleStatus ? currentLegStatus : requestedLegStatus;
    const patch = isReturnLeg
      ? {
          returnPickupStatus: appliedLegStatus,
          ...(appliedLegStatus === "PICKUP_COMPLETE" ? { returnPickupCompletedAt: current.returnPickupCompletedAt || happenedAt } : {}),
          ...(returnReceiptConfirmed ? { manufacturerReceivedAt: current.manufacturerReceivedAt || happenedAt } : {}),
        }
      : {
          replacementStatus: appliedLegStatus,
          ...(appliedLegStatus === "DELIVERED" ? {} : {}),
        };

    const replacementJustDelivered = !isReturnLeg && appliedLegStatus === "DELIVERED" && !current.replacementDeliveredAt;
    const replacementJustHandedToCarrier = !isReturnLeg &&
      ["IN_TRANSIT", "DELIVERED"].includes(appliedLegStatus) &&
      !current.replacementStockConsumedAt;
    if (
      current.replacementInventorySource === "DISTRIBUTOR_LEDGER" &&
      replacementJustHandedToCarrier &&
      current.replacementStockReservedAt
    ) {
      const approval = await tx.orderExchangeEvent.findFirst({
        where: { exchangeRequestId: current.id, eventType: "APPROVE" },
        orderBy: { occurredAt: "desc" },
        select: { metadata: true },
      });
      await consumeExchangeReplacementInventory({
        tx,
        request: current,
        reservations: approval?.metadata?.replacementReservations,
        actorId: source,
        actorRole: "SYSTEM",
      });
      patch.replacementStockConsumedAt = happenedAt;
    } else if (
      current.replacementInventorySource !== "DISTRIBUTOR_LEDGER" &&
      replacementJustDelivered &&
      current.replacementStockReservedAt &&
      !current.replacementStockConsumedAt
    ) {
      const replacementItems = parseArray(current.replacementItems).length ? parseArray(current.replacementItems) : parseArray(current.items);
      await adjustReplacementInventory({ tx, manufacturerId: current.manufacturerId, items: replacementItems, direction: "consume" });
      for (const item of replacementItems) {
        const product = await tx.product.findUnique({ where: { id: item.productId }, select: { id: true, name: true, stockQuantity: true } });
        const updatedProduct = await syncProductStock(item.productId, { client: tx, throwOnError: true });
        if (product && updatedProduct) {
          await tx.stockLog.create({
            data: {
              productId: item.productId,
              productName: product.name,
              variantLabel: item.size && item.color ? `${item.size} / ${item.color}` : "",
              previousQty: product.stockQuantity,
              newQty: updatedProduct.stockQuantity,
              changeQty: -Number(item.quantity || 0),
              reason: `Exchange replacement delivered (${current.id.slice(0, 8)})`,
              orderId: current.orderId,
              source: "exchange",
            },
          });
        }
      }
      patch.replacementStockConsumedAt = happenedAt;
    }

    const returnReceivedAt = returnReceiptConfirmed
      ? current.manufacturerReceivedAt || happenedAt
      : current.manufacturerReceivedAt;
    const replacementDeliveredAt = patch.replacementDeliveredAt || current.replacementDeliveredAt;
    let exchangeStatus = current.status;
    if (returnReceivedAt && replacementDeliveredAt && current.inspectionResult) exchangeStatus = "COMPLETED";
    else if (returnReceivedAt && current.inspectionResult) exchangeStatus = "INSPECTED";
    else if (returnReceivedAt) exchangeStatus = "RETURN_RECEIVED";
    else if (current.returnPickupCompletedAt || (isReturnLeg && appliedLegStatus === "PICKUP_COMPLETE")) exchangeStatus = "RETURN_PICKUP_COMPLETE";
    else if (["NCM_CREATED", "IN_PROGRESS"].includes(current.status)) exchangeStatus = "IN_PROGRESS";

    const result = await tx.orderExchangeRequest.update({
      where: { id: current.id },
      data: { ...patch, status: exchangeStatus, ...(exchangeStatus === "COMPLETED" ? { completedAt: current.completedAt || happenedAt } : {}) },
    });
    if (exchangeStatus === "COMPLETED" && current.status !== "COMPLETED") {
      await postOrderExchangeAccounting({ exchangeRequest: result, client: tx });
      if (current.returnItemHoldAt) {
        const inspection = await tx.orderExchangeEvent.findFirst({
          where: {
            exchangeRequestId: current.id,
            eventType: { in: ["DISTRIBUTOR_RETURN_INSPECTED", "MANUFACTURER_RETURN_INSPECTED"] },
          },
          orderBy: { occurredAt: "desc" },
          select: { metadata: true },
        });
        const inspectedItems = inspection?.metadata?.inspectedItems || parseArray(current.items).map((item) => ({
          ...item,
          condition: String(current.inspectionResult || "").toUpperCase() === "DAMAGED" ? "DAMAGED" : "GOOD",
        }));
        await restockExchangeItemsFromHold({
          tx,
          request: current,
          items: inspectedItems,
          actorId: "NCM_STATUS_WEBHOOK",
          actorRole: "SYSTEM",
          purpose: "EXCHANGE_COMPLETED",
        });
      }
      const logisticsPayable = await createReturnExchangeSettlementPayable(tx, result, "EXCHANGE");
      if (logisticsPayable) {
        await postReturnExchangeSettlementAccounting({
          operation: "EXCHANGE",
          requestId: result.id,
          payable: logisticsPayable,
          client: tx,
        });
      }
      await releaseMarketingCardExchangeLock({
        client: tx,
        cardId: current.cardId,
        exchangeRequestId: current.id,
        reason: "EXCHANGE_COMPLETED",
      });
    }
    const eventKey = `EXCHANGE_NCM:${numericId}:${mappedLegStatus}:${timestamp || "NO_TIMESTAMP"}`;
    await addEvent(tx, {
      exchangeRequestId: current.id,
      eventType: `NCM_${isReturnLeg ? "RETURN" : "REPLACEMENT"}_${mappedLegStatus}`.slice(0, 64),
      fromStatus,
      toStatus: exchangeStatus,
      actorRole: source,
      metadata: { ncmOrderId: numericId, status, event, occurredAt: happenedAt.toISOString() },
      idempotencyKey: eventKey,
    }).catch((error) => {
      if (error.code !== "P2002") throw error;
    });

    if (isReturnLeg && returnReceiptConfirmed && !current.manufacturerReceivedAt) {
      const distributorId = current.distributorId || current.settlementDistributorId;
      if (distributorId) {
        await createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "CUSTOMER_EXCHANGE",
          title: "NCM exchange return delivered",
          message: `NCM return order #${numericId} for exchange ${current.id.slice(0, 8)} is marked delivered. Receive and inspect it at your hub.`,
          href: "/distributor/deliveries",
          entityType: "OrderExchangeRequest",
          entityId: current.id,
          dedupeKey: `CUSTOMER_EXCHANGE_NCM_RETURN_RECEIVED:${current.id}`,
        });
      }
    }

    return result;
  }, { isolationLevel: "Serializable" });
  return Boolean(updated);
};

export const recordExchangeInspection = async ({ requestId, adminId, result, notes }) => {
  const inspectionResult = String(result || "").trim().toUpperCase();
  const inspectionNotes = String(notes || "").trim();
  const allowedResults = new Set(["RESTOCKABLE", "DAMAGED"]);
  if (!requestId || !allowedResults.has(inspectionResult)) {
    throw fail("Choose a valid inspection result.", "INVALID_EXCHANGE_INSPECTION");
  }
  if (inspectionResult === "DAMAGED" && inspectionNotes.length < 5) {
    throw fail("Add inspection notes for damaged items.", "EXCHANGE_INSPECTION_NOTES_REQUIRED");
  }

  const record = await prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (request.deliveryRoute === "NCM") {
      throw fail("The assigned distributor must inspect NCM exchange returns and restock good units.", "EXCHANGE_INSPECTION_ASSIGNED_TO_DISTRIBUTOR", 403);
    }
    if (!request.manufacturerReceivedAt) {
      throw fail("The returned product must be received by the manufacturer before inspection.", "EXCHANGE_RETURN_NOT_RECEIVED", 409);
    }
    if (request.inspectedAt) throw fail("This exchange return has already been inspected.", "EXCHANGE_ALREADY_INSPECTED", 409);

    const nextStatus = request.replacementDeliveredAt ? "COMPLETED" : "INSPECTED";
    const inspectedAt = new Date();
    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: request.id, inspectedAt: null, manufacturerReceivedAt: { not: null } },
      data: {
        status: nextStatus,
        inspectionResult,
        inspectionNotes: inspectionNotes || null,
        inspectedAt,
        ...(nextStatus === "COMPLETED" ? { completedAt: inspectedAt } : {}),
      },
    });
    if (claimed.count !== 1) throw fail("Another admin is already recording the inspection.", "EXCHANGE_INSPECTION_CONFLICT", 409);

    const inspectedItems = parseArray(request.items).map((item) => ({
      ...item,
      condition: inspectionResult === "DAMAGED" ? "DAMAGED" : "GOOD",
      conditionNotes: inspectionNotes || null,
    }));
    const custody = await receiveExchangeItemsIntoHold({
      tx,
      requestId: request.id,
      distributorId: request.distributorId || request.settlementDistributorId,
      items: inspectedItems,
      actorId: adminId,
      actorRole: "ADMIN",
      purpose: "OLD_ITEM",
      reason: `Admin inspected and received the exchange item: ${inspectionNotes || inspectionResult}.`,
    });
    await tx.orderExchangeRequest.update({
      where: { id: request.id },
      data: { returnItemHoldAt: inspectedAt },
    });

    const updated = await tx.orderExchangeRequest.findUnique({ where: { id: request.id } });
    if (nextStatus === "COMPLETED") {
      await restockExchangeItemsFromHold({
        tx,
        request,
        items: inspectedItems,
        actorId: adminId,
        actorRole: "ADMIN",
        purpose: "EXCHANGE_COMPLETED",
      });
      await postOrderExchangeAccounting({ exchangeRequest: updated, client: tx });
      const logisticsPayable = await createReturnExchangeSettlementPayable(tx, updated, "EXCHANGE");
      if (logisticsPayable) {
        await postReturnExchangeSettlementAccounting({
          operation: "EXCHANGE",
          requestId: updated.id,
          payable: logisticsPayable,
          client: tx,
        });
      }
    }
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "MANUFACTURER_RETURN_INSPECTED",
      fromStatus: request.status,
      toStatus: nextStatus,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: inspectionNotes || inspectionResult,
      metadata: {
        inspectionResult,
        inspectedItems,
        custodyTransferId: custody.transfer.id,
        holdLocationId: custody.transfer.destinationLocationId,
      },
      idempotencyKey: `EXCHANGE:${request.id}:INSPECTED`,
    });
    return updated;
  }, { isolationLevel: "Serializable" });
  return record;
};

export const resolveCustomerExchangeException = async ({
  requestId,
  adminId,
  actorContext,
  action,
  reason,
  evidenceReference = null,
}) => {
  const normalizedAction = String(action || "").trim().toUpperCase();
  const resolutionReason = String(reason || "").trim();
  const evidence = String(evidenceReference || "").trim();
  if (!requestId || !adminId || !["RETRY", "CLOSE_UNFULFILLED", "CONVERT_TO_RETURN"].includes(normalizedAction) || resolutionReason.length < 5) {
    throw fail("Choose a valid exchange exception action and provide an Admin note of at least five characters.", "INVALID_EXCHANGE_EXCEPTION_RESOLUTION");
  }
  if (evidence.length > 1000) throw fail("Evidence reference must be 1000 characters or fewer.", "INVALID_EXCHANGE_EXCEPTION_EVIDENCE");

  const resolution = await prisma.$transaction(async (tx) => {
    const current = await tx.orderExchangeRequest.findUnique({
      where: { id: requestId },
      include: { order: { include: { deliveryOrder: true } } },
    });
    if (!current) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (current.status === "CONVERTED_TO_RETURN") {
      const convertedReturn = await tx.customerReturn.findUnique({
        where: { sourceExchangeRequestId: current.id },
      });
      if (convertedReturn) return { request: current, returnRecord: convertedReturn, replayed: true };
    }
    if (![
      "APPROVED",
      "APPROVED_FOR_DISTRIBUTOR",
      "NCM_REJECTED",
      "NCM_MANUAL_REQUIRED",
      "NCM_CREATED",
      "IN_PROGRESS",
      "RETURN_PICKUP_COMPLETE",
      "RETURN_RECEIVED",
      "INSPECTED",
    ].includes(current.status)) {
      throw fail("Only an approved exchange awaiting fulfillment or Admin resolution can use these actions.", "EXCHANGE_EXCEPTION_NOT_ACTIONABLE", 409);
    }
    if (["CLOSED_UNFULFILLED", "RETURNED_TO_CUSTOMER", "COMPLETED"].includes(current.status)) {
      throw fail("This exchange is already resolved and cannot be changed.", "EXCHANGE_EXCEPTION_ALREADY_RESOLVED", 409);
    }
    if (current.exchangeJournalEntryId) {
      throw fail("Exchange accounting is already posted. Use a reviewed accounting correction instead of this exception action.", "EXCHANGE_EXCEPTION_ACCOUNTING_ALREADY_POSTED", 409);
    }
    const now = new Date();
    const cashEvents = await tx.distributorCashEvent.findMany({
      where: {
        orderExchangeRequestId: current.id,
        eventType: { in: ["EXCHANGE_UPGRADE_COLLECTION", "EXCHANGE_DOWNGRADE_REFUND"] },
        status: { in: ["PENDING_VERIFICATION", "VERIFIED", "POSTED"] },
      },
      orderBy: { occurredAt: "desc" },
    });
    if (cashEvents.some((event) => event.status === "PENDING_VERIFICATION")) {
      throw fail("Resolve pending distributor payment evidence before closing or converting the exchange.", "EXCHANGE_EXCEPTION_PAYMENT_REVIEW_REQUIRED", 409);
    }
    const verifiedEvents = cashEvents.filter((event) => ["VERIFIED", "POSTED"].includes(event.status));
    if (verifiedEvents.length > 1) {
      throw fail("Multiple verified exchange cash events require finance reconciliation before this exchange can be resolved.", "EXCHANGE_EXCEPTION_PAYMENT_RECONCILIATION_REQUIRED", 409);
    }
    const verifiedCashEvent = verifiedEvents[0] || null;
    if (verifiedCashEvent && (verifiedCashEvent.status === "POSTED" || verifiedCashEvent.journalEntryId)) {
      throw fail("Exchange cash has already been posted. Reconcile the existing settlement before resolving this case.", "EXCHANGE_EXCEPTION_PAYMENT_ALREADY_POSTED", 409);
    }

    if (normalizedAction === "RETRY") {
      const eventType = "ADMIN_EXCHANGE_RETRY_REQUESTED";
      const ncmRetryRequested = canRetryNcmExchange(current);
      await addEvent(tx, {
        exchangeRequestId: current.id,
        eventType,
        fromStatus: current.status,
        toStatus: current.status,
        actorId: adminId,
        actorRole: "ADMIN",
        reason: resolutionReason,
        metadata: {
          evidenceReference: evidence || null,
          returnPickupStatus: current.returnPickupStatus || null,
          replacementStatus: current.replacementStatus || null,
          ncmRetryRequested,
          externalRetryRequired: !ncmRetryRequested,
        },
        idempotencyKey: `EXCHANGE:${current.id}:${eventType}:${randomUUID()}`,
      });
      if (ncmRetryRequested && current.deliveryRoute === "NCM" && current.distributorId) {
        await createPortalNotificationForProfile(tx, {
          profileType: "distributor",
          profileId: current.distributorId,
          recipientRole: "DISTRIBUTOR",
          category: "CUSTOMER_EXCHANGE",
          title: "NCM exchange ready to resubmit",
          message: `Admin reviewed the NCM exchange retry for order ${current.orderId}. Open Customer Exchanges and submit it with the exchange package details.`,
          href: "/distributor/exchanges",
          entityType: "OrderExchangeRequest",
          entityId: current.id,
          dedupeKey: `CUSTOMER_EXCHANGE_RETRY_APPROVED:${current.id}:${Date.now()}`,
        });
      }
      await recordSystemAudit(actorContext, {
        action: "CUSTOMER_EXCHANGE_RETRY_REQUESTED",
        entityType: "OrderExchangeRequest",
        entityId: current.id,
        beforeState: { status: current.status, returnPickupStatus: current.returnPickupStatus, replacementStatus: current.replacementStatus },
        afterState: { status: current.status, retryRequested: true },
      }, { client: tx });
      return {
        request: await tx.orderExchangeRequest.findUnique({
          where: { id: current.id },
          include: { events: { orderBy: { occurredAt: "asc" } } },
        }),
        replayed: false,
        ncmRetryRequested,
      };
    }

    const hasPhysicalReturn = Boolean(current.manufacturerReceivedAt || current.inspectedAt);
    const hasReplacementDelivered = Boolean(current.replacementDeliveredAt || current.replacementStatus === "DELIVERED");
    const replacementItems = parseArray(current.replacementItems).length
      ? parseArray(current.replacementItems)
      : parseArray(current.items);
    const hasReplacementReservation = Boolean(
      current.replacementStockReservedAt &&
      !current.replacementStockReleasedAt &&
      !current.replacementStockConsumedAt
    );
    const releaseUnconsumedReservation = async () => {
      if (!hasReplacementReservation || current.replacementStockConsumedAt) return;
      if (current.replacementInventorySource === "DISTRIBUTOR_LEDGER") {
        await releaseDistributorReplacementInventory({ tx, request: current });
      } else if (current.manufacturerId) {
        await adjustReplacementInventory({
          tx,
          manufacturerId: current.manufacturerId,
          items: replacementItems,
          direction: "release",
        });
      }
    };

    if (normalizedAction === "CLOSE_UNFULFILLED") {
      if (hasPhysicalReturn || hasReplacementDelivered ||
        (current.replacementStockConsumedAt && !current.replacementStockRecoveredAt)) {
        throw fail("A physically received return or dispatched/delivered replacement cannot be closed as unfulfilled.", "EXCHANGE_EXCEPTION_PHYSICAL_HANDOFF_RECORDED", 409);
      }
      if (["SUBMITTING", "NCM_SUBMISSION_UNKNOWN", "NCM_WAYBILLS_VERIFYING"].includes(current.status)) {
        throw fail("Reconcile the uncertain NCM handoff before closing this exchange.", "EXCHANGE_EXCEPTION_NCM_RECONCILIATION_REQUIRED", 409);
      }
      if (current.deliveryRoute === "NCM" && (current.ncmReturnOrderId || current.ncmReplacementOrderId)) {
        const returnFailed = ["PICKUP_FAILED", "CANCELLED"].includes(String(current.returnPickupStatus || "").toUpperCase());
        const replacementStopped = ["DELIVERY_FAILED", "RETURNED_TO_VENDOR", "CANCELLED"].includes(String(current.replacementStatus || "").toUpperCase());
        if (!returnFailed || !replacementStopped) {
          throw fail("Confirm NCM has stopped both exchange legs before closing the request as unfulfilled.", "EXCHANGE_NCM_CANCELLATION_NOT_CONFIRMED", 409);
        }
      }
      await releaseUnconsumedReservation();
      const claimed = await tx.orderExchangeRequest.updateMany({
        where: {
          id: current.id,
          status: current.status,
          ...(
            current.replacementStockConsumedAt && current.replacementStockRecoveredAt
              ? {}
              : { replacementStockConsumedAt: null }
          ),
        },
        data: {
          status: "CLOSED_UNFULFILLED",
          decisionActorId: adminId,
          decisionReason: resolutionReason,
          ...(hasReplacementReservation ? { replacementStockReleasedAt: now } : {}),
        },
      });
      if (claimed.count !== 1) throw fail("Exchange changed while Admin was closing it. Refresh and retry.", "EXCHANGE_EXCEPTION_CONFLICT", 409);
      await releaseMarketingCardExchangeLock({
        client: tx,
        cardId: current.cardId,
        exchangeRequestId: current.id,
        reason: "EXCHANGE_CLOSED_UNFULFILLED",
      });
      await addEvent(tx, {
        exchangeRequestId: current.id,
        eventType: "CLOSED_UNFULFILLED",
        fromStatus: current.status,
        toStatus: "CLOSED_UNFULFILLED",
        actorId: adminId,
        actorRole: "ADMIN",
        reason: resolutionReason,
        metadata: {
          evidenceReference: evidence || null,
          noReturnHandoverConfirmed: true,
          noReplacementDeliveryConfirmed: true,
          accountingEffect: "NONE",
        },
        idempotencyKey: `EXCHANGE:${current.id}:CLOSED_UNFULFILLED`,
      });
      await recordSystemAudit(actorContext, {
        action: "CUSTOMER_EXCHANGE_CLOSED_UNFULFILLED",
        entityType: "OrderExchangeRequest",
        entityId: current.id,
        beforeState: { status: current.status },
        afterState: { status: "CLOSED_UNFULFILLED", accountingEffect: "NONE" },
      }, { client: tx });
      return {
        request: await tx.orderExchangeRequest.findUnique({
          where: { id: current.id },
          include: { events: { orderBy: { occurredAt: "asc" } } },
        }),
        replayed: false,
      };
    }

    if (!hasPhysicalReturn || !current.inspectedAt || !["RESTOCKABLE", "DAMAGED"].includes(String(current.inspectionResult || "").toUpperCase())) {
      throw fail("Only an exchange with a physically received and inspected original item can be converted to a return.", "EXCHANGE_CONVERSION_INSPECTION_REQUIRED", 409);
    }
    if (
      hasReplacementDelivered ||
      (current.replacementStockConsumedAt && !current.replacementStockRecoveredAt) ||
      (current.replacementStatus === "DISPATCHED" && !current.replacementStockRecoveredAt)
    ) {
      throw fail("The replacement is delivered or has left inventory. Reconcile its recovery before converting this exchange to a return.", "EXCHANGE_CONVERSION_REPLACEMENT_RECOVERY_REQUIRED", 409);
    }
    if (
      current.deliveryRoute === "NCM" &&
      current.ncmReplacementOrderId &&
      !current.replacementStockRecoveredAt &&
      !["DELIVERY_FAILED", "RETURNED_TO_VENDOR", "CANCELLED"].includes(String(current.replacementStatus || "").toUpperCase())
    ) {
      throw fail("Wait for NCM to confirm the replacement was not delivered or was returned before converting this exchange.", "EXCHANGE_CONVERSION_NCM_STATUS_REQUIRED", 409);
    }

    const orderPricing = await tx.order.findUnique({
      where: { id: current.orderId },
      select: { id: true, deliveryFee: true, date: true },
    });
    if (!orderPricing) throw fail("Original order not found for exchange conversion.", "ORDER_NOT_FOUND", 404);
    const items = parseArray(current.items);
    if (!items.length) throw fail("The exchange has no original item snapshot to convert.", "EXCHANGE_CONVERSION_ITEMS_MISSING", 409);
    const itemValue = items.reduce((total, item) => {
      const unitPrice = new Prisma.Decimal(String(item.unitPrice ?? item.purchasedUnitPrice ?? 0));
      const quantity = new Prisma.Decimal(String(item.quantity || 0));
      if (!unitPrice.isFinite() || unitPrice.isNegative() || !quantity.isInteger() || quantity.lessThanOrEqualTo(0)) {
        throw fail("The original exchange item price snapshot is invalid.", "EXCHANGE_CONVERSION_ITEM_VALUE_INVALID", 409);
      }
      const returnableNetAmount = item.returnableNetAmount === undefined
        ? unitPrice.mul(quantity)
        : new Prisma.Decimal(String(item.returnableNetAmount));
      if (!returnableNetAmount.isFinite() || returnableNetAmount.isNegative()) {
        throw fail("The original exchange net line value is invalid.", "EXCHANGE_CONVERSION_ITEM_VALUE_INVALID", 409);
      }
      return total.plus(returnableNetAmount);
    }, new Prisma.Decimal(0)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const recordedValue = new Prisma.Decimal(String(current.originalTotalValue || 0))
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    if (!itemValue.equals(recordedValue)) {
      throw fail("The exchange item value snapshot does not match the items being converted.", "EXCHANGE_CONVERSION_ITEM_VALUE_MISMATCH", 409);
    }
    const taxPoint = await resolveOrderTaxPoint(orderPricing, { client: tx });
    const vatRate = await resolveOutputVatRatePercent(taxPoint, { client: tx });
    const shippingConfig = await tx.shippingConfig.findFirst();
    const refundPolicy = calculateCustomerReturnRefundPolicy({
      productValue: itemValue,
      chargeRatePercent: shippingConfig?.customerReturnChargeRate ?? 0,
      originalDeliveryFee: orderPricing.deliveryFee ?? 0,
      vatRatePercent: vatRate,
    });

    let signedVerifiedSettlement = new Prisma.Decimal(0);
    if (verifiedCashEvent) {
      const expectedSettlement = getExchangeCustomerSettlementAmount(current);
      const eventAmount = new Prisma.Decimal(String(verifiedCashEvent.amount))
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      const expectedEventType = expectedSettlement.isPositive()
        ? "EXCHANGE_UPGRADE_COLLECTION"
        : "EXCHANGE_DOWNGRADE_REFUND";
      if (
        expectedSettlement.isZero() ||
        verifiedCashEvent.eventType !== expectedEventType ||
        !eventAmount.equals(expectedSettlement.abs())
      ) {
        throw fail("Verified exchange cash does not match the approved exchange settlement; reconcile it before conversion.", "EXCHANGE_CONVERSION_PAYMENT_MISMATCH", 409);
      }
      signedVerifiedSettlement = expectedSettlement.isNegative() ? eventAmount.negated() : eventAmount;
    }
    const settlementAmounts = calculateExchangeCancellationSettlement({
      approvedReturnRefund: refundPolicy.approvedRefundAmount.toFixed(2),
      verifiedExchangeSettlement: signedVerifiedSettlement.toFixed(2),
    });
    const settlementSnapshot = {
      exchangeRequestId: current.id,
      verifiedExchangeSettlement: settlementAmounts.verifiedExchangeSettlement,
      customerPayableAmount: settlementAmounts.customerPayableAmount,
      customerReceivableAmount: settlementAmounts.customerReceivableAmount,
      distributorPayableAmount: settlementAmounts.distributorPayableAmount,
      distributorReceivableAmount: settlementAmounts.distributorReceivableAmount,
      distributorId: verifiedCashEvent?.distributorId || current.distributorId || current.settlementDistributorId || null,
      cashEventId: verifiedCashEvent?.id || null,
      evidenceReference: evidence || verifiedCashEvent?.externalReference || null,
    };
    const distributorInspection = await tx.orderExchangeEvent.findFirst({
      where: {
        exchangeRequestId: current.id,
        eventType: { in: ["DISTRIBUTOR_RETURN_INSPECTED", "MANUFACTURER_RETURN_INSPECTED"] },
      },
      orderBy: { occurredAt: "desc" },
      select: { metadata: true },
    });
    const returnItems = buildExchangeConversionReturnItems({
      items,
      inspectedItems: distributorInspection?.metadata?.inspectedItems,
      deliveryRoute: current.deliveryRoute,
      inspectionResult: current.inspectionResult,
    });
    if (current.returnItemHoldAt) {
      const inspectedCustodyItems = distributorInspection?.metadata?.inspectedItems || items.map((item) => ({
        ...item,
        condition: String(current.inspectionResult).toUpperCase() === "RESTOCKABLE" ? "GOOD" : "DAMAGED",
        conditionNotes: current.inspectionNotes || resolutionReason,
      }));
      await restockExchangeItemsFromHold({
        tx,
        request: current,
        items: inspectedCustodyItems,
        actorId: adminId,
        actorRole: "ADMIN",
        purpose: "EXCHANGE_CONVERTED_TO_RETURN",
      });
    }
    let restockedInventoryCost = new Prisma.Decimal(0);
    let damagedInventoryCost = new Prisma.Decimal(0);
    for (const item of returnItems) {
      if (item.condition === "MISSING" || item.condition === "DISPUTED") {
        throw fail("Resolve missing or disputed item quantities before converting the exchange to a refund.", "EXCHANGE_CONVERSION_INSPECTION_DISPUTED", 409);
      }
      const unitCost = new Prisma.Decimal(String(item.unitCostPrice ?? ""));
      if (!unitCost.isFinite() || unitCost.isNegative()) {
        throw fail("A verified original item cost is required for return accounting.", "EXCHANGE_CONVERSION_COST_MISSING", 409);
      }
      const itemCost = unitCost.mul(new Prisma.Decimal(String(item.quantity || 0)));
      if (item.condition === "DAMAGED") damagedInventoryCost = damagedInventoryCost.plus(itemCost);
      else restockedInventoryCost = restockedInventoryCost.plus(itemCost);
    }

    const claimed = await tx.orderExchangeRequest.updateMany({
      where: { id: current.id, status: current.status, exchangeJournalEntryId: null },
      data: {
        status: "CONVERTED_TO_RETURN",
        decisionActorId: adminId,
        decisionReason: resolutionReason,
        ...(hasReplacementReservation ? { replacementStockReleasedAt: now } : {}),
      },
    });
    if (claimed.count !== 1) throw fail("Exchange changed while Admin was converting it. Refresh and retry.", "EXCHANGE_EXCEPTION_CONFLICT", 409);
    if (hasReplacementReservation && !current.replacementStockConsumedAt) {
      if (current.replacementInventorySource === "DISTRIBUTOR_LEDGER") {
        await releaseDistributorReplacementInventory({ tx, request: current });
      }
      else if (current.manufacturerId) {
        await adjustReplacementInventory({
          tx,
          manufacturerId: current.manufacturerId,
          items: replacementItems,
          direction: "release",
        });
      }
    }

    const customer = await tx.user.findUnique({
      where: { id: current.customerId },
      select: { id: true, name: true, phone: true },
    });
    if (!customer) throw fail("Exchange customer not found for return conversion.", "EXCHANGE_CONVERSION_CUSTOMER_MISSING", 409);
    const returnRequestKey = `EXCHANGE-TO-RETURN:${current.id}`;
    const returnRecord = await tx.customerReturn.create({
      data: {
        sourceExchangeRequestId: current.id,
        requestKey: returnRequestKey,
        requestHash: createHash("sha256").update(`${current.id}:${resolutionReason}`).digest("hex"),
        orderId: current.orderId,
        userId: customer.id,
        manufacturerId: current.manufacturerId,
        distributorId: current.deliveryRoute === "NCM" ? current.settlementDistributorId : current.distributorId,
        deliveryRoute: current.deliveryRoute,
        customerName: customer.name || current.customerName || "Customer",
        customerPhone: customer.phone || current.customerPhone || "",
        items: returnItems,
        totalRefundAmount: itemValue.toNumber(),
        approvedRefundAmount: refundPolicy.approvedRefundAmount,
        vatRefunded: refundPolicy.vatRefunded.toNumber(),
        refundMethod: "PAYABLE",
        refundPayer: "ADMIN",
        refundStatus: "PENDING",
        inventoryAction: returnItems.every((item) => item.condition !== "DAMAGED")
          ? "RESTOCKED"
          : returnItems.some((item) => item.condition !== "DAMAGED") ? "PARTIAL" : "WRITTEN_OFF_DAMAGED",
        reason: `Exchange ${current.id} converted to a customer return.`,
        notes: resolutionReason,
        lifecycleStatus: "REFUND_PENDING",
        adminReviewerId: adminId,
        adminNotes: resolutionReason,
        approvedAt: now,
        inspectedAt: current.inspectedAt,
        inspectionResult: returnItems.every((item) => item.condition !== "DAMAGED") ? "RESTOCKABLE" : "DAMAGED",
        refundPolicySnapshot: {
          ...refundPolicy.snapshot,
          sourceExchangeRequestId: current.id,
          exchangeSettlement: settlementSnapshot,
        },
      },
    });
    const rewardSnapshot = await suspendMarketingCardRewardForReturn({
      client: tx,
      orderId: current.orderId,
      customerId: customer.id,
      returnId: returnRecord.id,
    });
    await cancelUnfulfilledMarketingCardGiftForReturn(tx, {
      orderId: current.orderId,
      returnId: returnRecord.id,
    });
    const refundAccounting = await postAdminCustomerRefundAccounting({
      client: tx,
      returnRecord: { ...returnRecord, userId: customer.id },
      restockedInventoryCost: restockedInventoryCost.toNumber(),
      damagedInventoryCost: damagedInventoryCost.toNumber(),
    });
    if (refundAccounting.journalEntry) {
      await tx.customerReturn.update({
        where: { id: returnRecord.id },
        data: {
          accountingJournalEntryId: refundAccounting.journalEntry.id,
          ...(refundPolicy.approvedRefundAmount.greaterThan(0)
            ? { taxCreditNoteNumber: `CN-${refundAccounting.journalEntry.journalNumber}` }
            : {}),
        },
      });
    }
    await tx.customerReturnEvent.create({
      data: {
        customerReturnId: returnRecord.id,
        eventType: "CONVERTED_FROM_EXCHANGE",
        fromStatus: null,
        toStatus: "REFUND_PENDING",
        actorId: adminId,
        actorRole: "ADMIN",
        reason: resolutionReason,
        metadata: {
          sourceExchangeRequestId: current.id,
          approvedReturnRefund: settlementAmounts.approvedReturnRefund,
          exchangeSettlement: settlementSnapshot,
          marketingCardReward: rewardSnapshot,
        },
        idempotencyKey: `RETURN:${returnRecord.id}:CONVERTED_FROM_EXCHANGE`,
      },
    });
    await releaseMarketingCardExchangeLock({
      client: tx,
      cardId: current.cardId,
      exchangeRequestId: current.id,
      reason: "EXCHANGE_CONVERTED_TO_RETURN",
    });
    await addEvent(tx, {
      exchangeRequestId: current.id,
      eventType: "CONVERTED_TO_RETURN",
      fromStatus: current.status,
      toStatus: "CONVERTED_TO_RETURN",
      actorId: adminId,
      actorRole: "ADMIN",
      reason: resolutionReason,
      metadata: {
        customerReturnId: returnRecord.id,
        evidenceReference: evidence || null,
        approvedReturnRefund: settlementAmounts.approvedReturnRefund,
        exchangeSettlement: settlementSnapshot,
        customerPayableAmount: settlementAmounts.customerPayableAmount,
        customerReceivableAmount: settlementAmounts.customerReceivableAmount,
      },
      idempotencyKey: `EXCHANGE:${current.id}:CONVERTED_TO_RETURN`,
    });
    await recordSystemAudit(actorContext, {
      action: "CUSTOMER_EXCHANGE_CONVERTED_TO_RETURN",
      entityType: "OrderExchangeRequest",
      entityId: current.id,
      beforeState: { status: current.status, replacementStatus: current.replacementStatus },
      afterState: {
        status: "CONVERTED_TO_RETURN",
        customerReturnId: returnRecord.id,
        approvedReturnRefund: settlementAmounts.approvedReturnRefund,
        customerPayableAmount: settlementAmounts.customerPayableAmount,
        customerReceivableAmount: settlementAmounts.customerReceivableAmount,
      },
    }, { client: tx });
    return {
      request: await tx.orderExchangeRequest.findUnique({ where: { id: current.id } }),
      returnRecord: await tx.customerReturn.findUnique({ where: { id: returnRecord.id } }),
      journalEntry: refundAccounting.journalEntry,
      payable: refundAccounting.payable,
      replayed: false,
    };
  }, { isolationLevel: "Serializable" });

  const { ncmRetryRequested, ...result } = resolution;
  if (ncmRetryRequested) {
    return {
      ...result,
      ncmSubmission: "AWAITING_DISTRIBUTOR_SUBMISSION",
    };
  }
  return result;
};

const validateCustodyItemQuantities = (expectedItems, receivedItems, { requireCondition = false } = {}) => {
  if (!Array.isArray(receivedItems) || !receivedItems.length) {
    throw fail("Record the exact exchange items physically received.", "EXCHANGE_CUSTODY_ITEMS_REQUIRED", 409);
  }
  const expected = new Map();
  for (const item of parseArray(expectedItems)) {
    const quantity = Number(item.quantity);
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      throw fail("The approved exchange item quantities are invalid.", "EXCHANGE_CUSTODY_ITEMS_INVALID", 409);
    }
    const key = itemKey(item);
    expected.set(key, (expected.get(key) || 0) + quantity);
  }
  const actual = new Map();
  const items = [];
  for (const item of receivedItems) {
    const quantity = Number(item.quantity);
    const condition = String(item.condition || "GOOD").trim().toUpperCase();
    if (
      !Number.isSafeInteger(quantity) ||
      quantity <= 0 ||
      (requireCondition && !["GOOD", "DAMAGED"].includes(condition))
    ) {
      throw fail("Each received item needs a positive whole quantity and a Good or Damaged condition.", "EXCHANGE_CUSTODY_ITEMS_INVALID", 409);
    }
    const key = itemKey(item);
    actual.set(key, (actual.get(key) || 0) + quantity);
    items.push({ ...item, condition });
  }
  if (expected.size !== actual.size || [...expected].some(([key, quantity]) => actual.get(key) !== quantity)) {
    throw fail("Received quantities must exactly match the approved exchange items.", "EXCHANGE_CUSTODY_QUANTITY_MISMATCH", 409);
  }
  return items;
};

const assertExchangeReplacementStopped = (request) => {
  if (
    request.replacementDeliveredAt ||
    request.replacementStatus === "DELIVERED" ||
    request.status === "COMPLETED" ||
    request.exchangeJournalEntryId
  ) {
    throw fail("A delivered or accounted-for replacement must be handled through the standard customer-return workflow.", "EXCHANGE_REPLACEMENT_ALREADY_COMPLETED", 409);
  }
  if (request.replacementStockConsumedAt && !request.replacementStockRecoveredAt) {
    throw fail("Admin must record the physical recovery of the dispatched replacement before returning the original item.", "EXCHANGE_REPLACEMENT_RECOVERY_REQUIRED", 409);
  }
  if (
    request.deliveryRoute === "NCM" &&
    request.ncmReplacementOrderId &&
    !request.replacementStockRecoveredAt &&
    !["DELIVERY_FAILED", "RETURNED_TO_VENDOR", "CANCELLED"].includes(String(request.replacementStatus || "").toUpperCase())
  ) {
    throw fail("Confirm NCM has stopped or returned the replacement before sending the original item back to the customer.", "EXCHANGE_NCM_REPLACEMENT_NOT_STOPPED", 409);
  }
};

export const recordExchangeReplacementRecovery = async ({
  requestId,
  adminId,
  items: receivedItems,
  reason,
  evidenceReference,
  actorContext,
}) => {
  const recoveryReason = String(reason || "").trim();
  const evidence = String(evidenceReference || "").trim();
  if (!requestId || !adminId || recoveryReason.length < 5 || evidence.length < 3 || evidence.length > 1000) {
    throw fail("Provide an Admin note of at least five characters and a verifiable recovery evidence reference.", "INVALID_EXCHANGE_RECOVERY", 400);
  }

  return prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (request.replacementStockRecoveredAt) return { request, replayed: true };
    if (
      !request.replacementStockConsumedAt ||
      request.replacementDeliveredAt ||
      request.replacementStatus === "DELIVERED"
    ) {
      throw fail("Only a dispatched but undelivered replacement can be recorded as recovered.", "EXCHANGE_REPLACEMENT_NOT_RECOVERABLE", 409);
    }
    if (request.status === "COMPLETED" || request.exchangeJournalEntryId) {
      throw fail("A completed or accounted-for exchange must be handled through the standard customer-return workflow.", "EXCHANGE_REPLACEMENT_ALREADY_COMPLETED", 409);
    }
    const replacementItems = parseArray(request.replacementItems).length
      ? parseArray(request.replacementItems)
      : parseArray(request.items);
    const inspectedItems = validateCustodyItemQuantities(replacementItems, receivedItems, { requireCondition: true })
      .map((item) => ({
        ...item,
        conditionNotes: String(item.conditionNotes || recoveryReason).trim(),
      }));
    if (inspectedItems.some((item) => item.condition === "DAMAGED") && recoveryReason.length < 5) {
      throw fail("Add inspection notes when a recovered replacement is damaged.", "EXCHANGE_DAMAGE_NOTES_REQUIRED", 400);
    }
    const custody = await receiveExchangeItemsIntoHold({
      tx,
      requestId: request.id,
      distributorId: request.distributorId || request.settlementDistributorId,
      items: inspectedItems,
      actorId: adminId,
      actorRole: "ADMIN",
      purpose: "REPLACEMENT_RECOVERY",
      reason: `Admin received the undelivered replacement with evidence ${evidence}: ${recoveryReason}`,
    });
    await restockExchangeItemsFromHold({
      tx,
      request,
      items: inspectedItems,
      actorId: adminId,
      actorRole: "ADMIN",
      purpose: "REPLACEMENT_RECOVERY_INSPECTED",
    });
    const recoveredAt = new Date();
    const updated = await tx.orderExchangeRequest.update({
      where: { id: request.id },
      data: {
        replacementStockRecoveredAt: recoveredAt,
        replacementStatus: "RECOVERED_TO_DISTRIBUTOR",
      },
    });
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "ADMIN_REPLACEMENT_RECOVERED",
      fromStatus: request.status,
      toStatus: updated.status,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: recoveryReason,
      metadata: {
        evidenceReference: evidence,
        inspectedItems,
        custodyTransferId: custody.transfer.id,
        holdLocationId: custody.transfer.destinationLocationId,
      },
      idempotencyKey: `EXCHANGE:${request.id}:ADMIN_REPLACEMENT_RECOVERED`,
    });
    await recordSystemAudit(actorContext, {
      action: "CUSTOMER_EXCHANGE_REPLACEMENT_RECOVERED",
      entityType: "OrderExchangeRequest",
      entityId: request.id,
      beforeState: { replacementStatus: request.replacementStatus, replacementStockRecoveredAt: null },
      afterState: { replacementStatus: updated.replacementStatus, replacementStockRecoveredAt: recoveredAt, evidenceReference: evidence },
    }, { client: tx });
    return { request: updated, replayed: false };
  }, { isolationLevel: "Serializable" });
};

export const dispatchExchangeOriginalItemToCustomer = async ({
  requestId,
  adminId,
  deliveryMode,
  trackingReference,
  reason,
  actorContext,
}) => {
  const dispatchReason = String(reason || "").trim();
  const evidence = String(trackingReference || "").trim();
  if (!requestId || !adminId || dispatchReason.length < 5 || evidence.length < 3) {
    throw fail("Provide delivery tracking/evidence and an Admin note before returning the original item.", "INVALID_EXCHANGE_RETURN_DISPATCH", 400);
  }

  return prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (!request.returnItemHoldAt) {
      throw fail("The original item must be physically received and inspected before it can be returned to the customer.", "EXCHANGE_RETURN_ITEM_NOT_HELD", 409);
    }
    if (["CLOSED_UNFULFILLED", "CONVERTED_TO_RETURN", "RETURNED_TO_CUSTOMER", "COMPLETED"].includes(request.status)) {
      throw fail("This exchange is already resolved and cannot dispatch its original item.", "EXCHANGE_EXCEPTION_ALREADY_RESOLVED", 409);
    }
    assertExchangeReplacementStopped(request);
    const dispatched = await dispatchHeldExchangeItemsToCustomer({
      tx,
      request,
      deliveryMode,
      trackingReference: evidence,
      adminId,
    });
    if (dispatched.replayed) {
      return { request, transfer: dispatched.transfer, shipment: dispatched.shipment, replayed: true };
    }
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "ADMIN_ORIGINAL_ITEM_RETURN_DISPATCHED",
      fromStatus: request.status,
      toStatus: request.status,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: dispatchReason,
      metadata: {
        transferId: dispatched.transfer.id,
        shipmentId: dispatched.shipment.id,
        deliveryMode,
        trackingReference: evidence,
      },
      idempotencyKey: `EXCHANGE:${request.id}:ADMIN_ORIGINAL_ITEM_RETURN_DISPATCHED`,
    });
    await recordSystemAudit(actorContext, {
      action: "CUSTOMER_EXCHANGE_ORIGINAL_ITEM_RETURN_DISPATCHED",
      entityType: "OrderExchangeRequest",
      entityId: request.id,
      beforeState: { status: request.status, returnItemHoldAt: request.returnItemHoldAt },
      afterState: { status: request.status, transferId: dispatched.transfer.id, trackingReference: evidence },
    }, { client: tx });
    return { request, transfer: dispatched.transfer, shipment: dispatched.shipment, replayed: false };
  }, { isolationLevel: "Serializable" });
};

export const confirmExchangeOriginalItemDelivered = async ({
  requestId,
  adminId,
  evidenceReference,
  reason,
  actorContext,
}) => {
  const evidence = String(evidenceReference || "").trim();
  const confirmationReason = String(reason || "").trim();
  if (!requestId || !adminId || evidence.length < 3 || evidence.length > 1000 || confirmationReason.length < 5) {
    throw fail("Provide delivery evidence and an Admin confirmation note.", "INVALID_EXCHANGE_RETURN_DELIVERY_CONFIRMATION", 400);
  }

  return prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
    if (!request) throw fail("Exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
    if (request.status === "RETURNED_TO_CUSTOMER") return { request, replayed: true, journalEntry: null };
    if (!request.returnItemHoldAt) {
      throw fail("The original item was not recorded in exchange custody.", "EXCHANGE_RETURN_ITEM_NOT_HELD", 409);
    }
    if (request.exchangeJournalEntryId || request.status === "COMPLETED") {
      throw fail("A completed exchange must be handled through the standard customer-return workflow.", "EXCHANGE_EXCEPTION_ACCOUNTING_ALREADY_POSTED", 409);
    }
    assertExchangeReplacementStopped(request);
    const transfer = await tx.stockTransfer.findFirst({
      where: { exchangeRequestId: request.id, transferKind: "CUSTOMER_EXCHANGE_RETURN" },
      include: { shipments: true },
      orderBy: { createdAt: "desc" },
    });
    if (!transfer) throw fail("No old-item shipment exists for this exchange.", "EXCHANGE_RETURN_SHIPMENT_MISSING", 409);
    const shipment = transfer.shipments?.[0];
    if (shipment?.status === "DELIVERED") {
      if (request.status === "RETURNED_TO_CUSTOMER") return { request, replayed: true, journalEntry: null };
      throw fail("The shipment is delivered but the exchange resolution is incomplete; reconcile before retrying.", "EXCHANGE_RETURN_DELIVERY_RECONCILIATION_REQUIRED", 409);
    }
    const cashEvents = await tx.distributorCashEvent.findMany({
      where: {
        orderExchangeRequestId: request.id,
        eventType: { in: ["EXCHANGE_UPGRADE_COLLECTION", "EXCHANGE_DOWNGRADE_REFUND"] },
        status: { in: ["PENDING_VERIFICATION", "VERIFIED", "POSTED"] },
      },
      orderBy: { occurredAt: "desc" },
    });
    if (cashEvents.some((event) => event.status === "PENDING_VERIFICATION")) {
      throw fail("Review pending exchange payment evidence before confirming the exchange cancellation.", "EXCHANGE_EXCEPTION_PAYMENT_REVIEW_REQUIRED", 409);
    }
    const verifiedEvents = cashEvents.filter((event) => ["VERIFIED", "POSTED"].includes(event.status));
    if (verifiedEvents.some((event) => event.status === "POSTED") || verifiedEvents.length > 1) {
      throw fail("Posted or conflicting exchange payments require Finance reconciliation before cancellation.", "EXCHANGE_EXCEPTION_PAYMENT_RECONCILIATION_REQUIRED", 409);
    }
    const verifiedCashEvent = verifiedEvents[0] || null;
    const expectedSettlement = getExchangeCustomerSettlementAmount(request);
    if (verifiedCashEvent) {
      const expectedEventType = expectedSettlement.isPositive()
        ? "EXCHANGE_UPGRADE_COLLECTION"
        : "EXCHANGE_DOWNGRADE_REFUND";
      if (
        expectedSettlement.isZero() ||
        verifiedCashEvent.eventType !== expectedEventType ||
        !new Prisma.Decimal(String(verifiedCashEvent.amount)).equals(expectedSettlement.abs())
      ) {
        throw fail("Verified exchange cash does not match the approved settlement; reconcile it before confirming cancellation.", "EXCHANGE_CONVERSION_PAYMENT_MISMATCH", 409);
      }
    }
    const now = new Date();
    const delivered = await confirmHeldExchangeItemsDelivered({
      tx,
      request,
      transfer,
      adminId,
      evidenceReference: evidence,
    });
    const settlementAmounts = calculateExchangeCancellationSettlement({
      approvedReturnRefund: "0.00",
      verifiedExchangeSettlement: verifiedCashEvent
        ? expectedSettlement.toFixed(2)
        : "0.00",
    });
    let journalEntry = null;
    let customerPayable = null;
    if (verifiedCashEvent) {
      const accountingSettlement = {
        exchangeRequestId: request.id,
        customerPayableAmount: settlementAmounts.customerPayableAmount,
        customerReceivableAmount: settlementAmounts.customerReceivableAmount,
        distributorPayableAmount: settlementAmounts.distributorPayableAmount,
        distributorReceivableAmount: settlementAmounts.distributorReceivableAmount,
        distributorId: verifiedCashEvent.distributorId,
        cashEventId: verifiedCashEvent.id,
      };
      const accounting = await postAdminCustomerRefundAccounting({
        client: tx,
        returnRecord: {
          id: `EXCHANGE-CANCEL-${request.id}`,
          orderId: request.orderId,
          userId: request.customerId,
          customerName: request.customerName || "Customer",
          totalRefundAmount: 0,
          approvedRefundAmount: 0,
          vatRefunded: 0,
          refundPayer: "ADMIN",
          refundMethod: "PAYABLE",
          completedAt: now,
          refundPolicySnapshot: { exchangeSettlement: accountingSettlement },
        },
      });
      journalEntry = accounting.journalEntry;
      customerPayable = accounting.payable;
    }
    const hasReplacementReservation = Boolean(request.replacementStockReservedAt && !request.replacementStockReleasedAt);
    if (hasReplacementReservation && !request.replacementStockConsumedAt) {
      await releaseDistributorReplacementInventory({ tx, request });
    }
    const updated = await tx.orderExchangeRequest.update({
      where: { id: request.id },
      data: {
        status: "RETURNED_TO_CUSTOMER",
        decisionActorId: adminId,
        decisionReason: confirmationReason,
        ...(hasReplacementReservation && !request.replacementStockConsumedAt
          ? { replacementStockReleasedAt: now }
          : {}),
      },
    });
    await releaseMarketingCardExchangeLock({
      client: tx,
      cardId: request.cardId,
      exchangeRequestId: request.id,
      reason: "EXCHANGE_CANCELLED_ORIGINAL_ITEM_RETURNED",
    });
    await addEvent(tx, {
      exchangeRequestId: request.id,
      eventType: "ADMIN_ORIGINAL_ITEM_RETURN_DELIVERED",
      fromStatus: request.status,
      toStatus: updated.status,
      actorId: adminId,
      actorRole: "ADMIN",
      reason: confirmationReason,
      metadata: {
        shipmentId: delivered.shipment.id,
        evidenceReference: evidence,
        verifiedExchangeSettlement: settlementAmounts.verifiedExchangeSettlement,
        customerPayableAmount: settlementAmounts.customerPayableAmount,
        customerReceivableAmount: settlementAmounts.customerReceivableAmount,
        distributorPayableAmount: settlementAmounts.distributorPayableAmount,
        distributorReceivableAmount: settlementAmounts.distributorReceivableAmount,
        journalEntryId: journalEntry?.id || null,
        customerPayableId: customerPayable?.id || null,
      },
      idempotencyKey: `EXCHANGE:${request.id}:ADMIN_ORIGINAL_ITEM_RETURN_DELIVERED`,
    });
    await recordSystemAudit(actorContext, {
      action: "CUSTOMER_EXCHANGE_ORIGINAL_ITEM_RETURN_DELIVERED",
      entityType: "OrderExchangeRequest",
      entityId: request.id,
      beforeState: { status: request.status },
      afterState: {
        status: updated.status,
        customerPayableAmount: settlementAmounts.customerPayableAmount,
        customerReceivableAmount: settlementAmounts.customerReceivableAmount,
        journalEntryId: journalEntry?.id || null,
        customerPayableId: customerPayable?.id || null,
      },
    }, { client: tx });
    return { request: updated, replayed: false, journalEntry, customerPayable };
  }, { isolationLevel: "Serializable" });
};

export const reconcileCustomerExchange = async (
  requestId,
  { refreshNcmCharges = false, fetchOrder = getOrder } = {},
) => {
  const request = await prisma.orderExchangeRequest.findUnique({ where: { id: requestId } });
  if (!request || !request.ncmReturnOrderId || !request.ncmReplacementOrderId) {
    throw fail("NCM exchange order IDs are not available for reconciliation.", "EXCHANGE_NCM_IDS_MISSING", 409);
  }
  const [returnStatuses, replacementStatuses] = await Promise.all([
    getOrderStatus(request.ncmReturnOrderId),
    getOrderStatus(request.ncmReplacementOrderId),
  ]);
  if (!Array.isArray(returnStatuses.data) || !Array.isArray(replacementStatuses.data)) {
    throw fail("NCM returned an invalid status-history response for this exchange.", "EXCHANGE_NCM_STATUS_INVALID", 502);
  }

  const histories = [
    { leg: "return", ncmOrderId: request.ncmReturnOrderId, entries: returnStatuses.data },
    { leg: "replacement", ncmOrderId: request.ncmReplacementOrderId, entries: replacementStatuses.data },
  ];
  let processedStatusCount = 0;
  let skippedStatusCount = 0;
  let totalStatusCount = 0;
  const latestNcmStatuses = {};

  for (const history of histories) {
    const entries = history.entries
      .map((item, index) => ({
        status: typeof item?.status === "string" ? item.status.trim() : "",
        event: typeof item?.event === "string" ? item.event.trim() : "",
        timestamp: item?.added_time,
        index,
        time: item?.added_time ? new Date(item.added_time).getTime() : Number.NaN,
      }))
      .sort((left, right) => {
        if (!Number.isFinite(left.time)) return Number.isFinite(right.time) ? 1 : left.index - right.index;
        if (!Number.isFinite(right.time)) return -1;
        return left.time - right.time || left.index - right.index;
      });
    totalStatusCount += entries.length;
    const latestEntry = [...entries].reverse().find(
      (item) => (item.status || item.event) && Number.isFinite(item.time),
    );
    latestNcmStatuses[history.leg] = latestEntry?.status || latestEntry?.event || null;

    for (const item of entries) {
      if (!(item.status || item.event) || !Number.isFinite(item.time)) {
        skippedStatusCount += 1;
        continue;
      }
      if (request.ncmSubmissionAttemptedAt && item.time < request.ncmSubmissionAttemptedAt.getTime()) {
        skippedStatusCount += 1;
        continue;
      }
      const applied = await applyExchangeNcmStatus({
        ncmOrderId: history.ncmOrderId,
        status: item.status,
        event: item.event,
        timestamp: item.timestamp,
        rawJson: item,
        source: "NCM_POLL",
      });
      if (applied) processedStatusCount += 1;
      else skippedStatusCount += 1;
    }
  }

  let chargeRefresh = null;
  if (refreshNcmCharges && request.ncmChargeSource !== "NCM_ORDER_DETAIL") {
    const details = await Promise.allSettled([
      fetchOrder(request.ncmReturnOrderId),
      fetchOrder(request.ncmReplacementOrderId),
    ]);
    const exactCharges = details.map((result) => (
      result.status === "fulfilled" ? extractNcmDeliveryCharge(result.value.data) : null
    ));
    const hasExactCharges = exactCharges.every((charge) => charge !== null);
    chargeRefresh = {
      source: hasExactCharges ? "NCM_ORDER_DETAIL" : "NCM_ORDER_DETAIL_UNAVAILABLE",
      charges: hasExactCharges
        ? exactCharges.map((charge) => Number(charge.toFixed(2)))
        : null,
    };
    await prisma.$transaction(async (tx) => {
      const latest = await tx.orderExchangeRequest.findUnique({ where: { id: requestId } });
      if (!latest) throw fail("NCM exchange request not found.", "EXCHANGE_NOT_FOUND", 404);
      const updated = await tx.orderExchangeRequest.update({
        where: { id: requestId },
        data: chargeRefresh.charges
          ? {
            ncmReturnCharge: chargeRefresh.charges[0],
            ncmReplacementCharge: chargeRefresh.charges[1],
            ncmTotalCharge: Number(chargeRefresh.charges.reduce((total, charge) => total + charge, 0).toFixed(2)),
            ncmChargeSource: chargeRefresh.source,
          }
          : {
            ncmReturnCharge: null,
            ncmReplacementCharge: null,
            ncmTotalCharge: null,
            ncmChargeSource: chargeRefresh.source,
          },
      });
      if (chargeRefresh.source === "NCM_ORDER_DETAIL" && latest.status === "COMPLETED") {
        const payable = await createReturnExchangeSettlementPayable(tx, updated, "EXCHANGE");
        if (payable) {
          await postReturnExchangeSettlementAccounting({
            operation: "EXCHANGE",
            requestId: updated.id,
            payable,
            client: tx,
          });
        }
      }
    }, { isolationLevel: "Serializable" });
  }

  const partial = skippedStatusCount > 0 || totalStatusCount === 0;
  return {
    request: await prisma.orderExchangeRequest.findUnique({
      where: { id: requestId },
      include: { events: { orderBy: { occurredAt: "asc" } } },
    }),
    latestNcmStatuses,
    processedStatusCount,
    skippedStatusCount,
    ncmChargeRefreshStatus: chargeRefresh?.source || null,
    ncmChargeRefreshMessage: chargeRefresh
      ? chargeRefresh.source === "NCM_ORDER_DETAIL"
        ? "Exact NCM exchange charges were verified."
        : "Exact NCM exchange charges are still unavailable; no estimated carrier fee was accrued."
      : null,
    partial,
    message: totalStatusCount === 0
      ? "NCM returned no status-history entries; no exchange state was changed."
      : partial
        ? `Reconciled ${processedStatusCount} of ${totalStatusCount} NCM status entries; ${skippedStatusCount} were missing usable status/timestamp data or were older than the exchange submission.`
        : `Reconciled ${processedStatusCount} NCM status entries.`,
  };
};