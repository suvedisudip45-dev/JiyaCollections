import { createHash } from "node:crypto";
import { prisma } from "../config/db.js";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { postJournalEntry } from "./accountingPostingEngine.js";
import { accountingDecimal, parseNprAmountString, serializeAccountingDecimal } from "./accountingDecimal.js";
import { pricingSnapshotAmounts, withAdminOrderPriceAdjustment } from "./checkoutPricingService.js";
import { recordSystemAudit } from "./auditService.js";
import { validateTreasuryAccountTypeMapping } from "./treasuryAccountingService.js";
import { getOrderGrossPayableAmount, getOrderOutstandingAmount } from "./orderPaymentBalanceService.js";
import { invalidateCustomerStatusCaches } from "./storefrontRedisCache.js";
import {
  ensureNcmOrderCodAmount,
  verifyNcmCodReceiptWindow,
} from "./ncmReturnPickupService.js";

const fail = (message, code, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });
const CARRIER_HANDOFF_STATES = new Set([
  "NCM_SUBMISSION_STARTED",
  "NCM_CREATED",
  "PICKUP_CONFIRMED",
  "PICKED_UP",
  "IN_TRANSIT",
  "ARRIVED_AT_DESTINATION",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "RETURN_REQUESTED",
]);
const ASSIGNMENT_HANDOFF_STATES = new Set([
  "dispatched",
  "on_the_way",
  "out_for_delivery",
  "delivered",
]);

const NCM_DELIVERY_DISPATCH_STATUSES = new Set([
  "SENT FOR DELIVERY",
  "OUT FOR DELIVERY",
  "CUSTOMER NOT FOUND",
  "DELIVERY ATTEMPT FAILED",
  "UNDELIVERED",
  "DELIVERED",
  "RETURNED",
  "RETURN REQUESTED",
]);

const isNcmBeforeDeliveryCutoff = (delivery) => {
  const state = String(delivery?.state || "").trim().toUpperCase();
  const ncmStatus = String(delivery?.ncmStatus || "")
    .trim()
    .toUpperCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  return Boolean(delivery?.ncmOrderId) &&
    !delivery.ncmReconciliationRequired &&
    ["BOOKED", "NCM_CREATED", "PICKUP_CONFIRMED", "PICKED_UP", "IN_TRANSIT", "ARRIVED_AT_DESTINATION"].includes(state) &&
    !NCM_DELIVERY_DISPATCH_STATUSES.has(ncmStatus);
};

const loadEditableOrder = async (tx, orderId, { allowNcmBeforeDeliveryCutoff = false } = {}) => {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: {
      deliveryOrder: {
        select: {
          id: true,
          state: true,
          ncmOrderId: true,
          ncmStatus: true,
          ncmReconciliationRequired: true,
          itemAmount: true,
          codAmount: true,
        },
      },
      adminPaymentReceipts: { select: { id: true } },
    },
  });
  if (!order) throw fail("Order not found.", "ORDER_NOT_FOUND", 404);
  if (!["ONLINE_STORE", "ADMIN_DIRECT"].includes(String(order.orderType || "").toUpperCase())) {
    throw fail("Only storefront and Admin customer orders can be adjusted or prepaid here.", "ORDER_TYPE_NOT_SUPPORTED", 409);
  }
  if (["cancelled", "delivered", "returned"].includes(String(order.status || "").toLowerCase())) {
    throw fail("Cancelled, delivered, or returned orders cannot be adjusted or prepaid.", "ORDER_NOT_EDITABLE", 409);
  }

  const delivery = order.deliveryOrder;
  const assignment = await tx.orderAssignment.findUnique({
    where: { orderId },
    select: { id: true, status: true, dispatchedAt: true, deliveryType: true },
  });
  const ncmBeforeCutoff = allowNcmBeforeDeliveryCutoff && isNcmBeforeDeliveryCutoff(delivery);
  const selfDeliveryBeforeCompletion = allowNcmBeforeDeliveryCutoff &&
    String(assignment?.deliveryType || "").toUpperCase() === "SELF_DELIVERY" &&
    !["delivered", "returned", "cancelled"].includes(String(assignment?.status || "").toLowerCase());
  if (
    (!ncmBeforeCutoff && !selfDeliveryBeforeCompletion && (
      delivery?.ncmOrderId != null ||
      CARRIER_HANDOFF_STATES.has(String(delivery?.state || "").toUpperCase())
    )) ||
    (!ncmBeforeCutoff && !selfDeliveryBeforeCompletion && (
      assignment?.dispatchedAt ||
      ASSIGNMENT_HANDOFF_STATES.has(String(assignment?.status || "").toLowerCase())
    ))
  ) {
    throw fail("This order has reached carrier or driver handoff. Reconcile delivery before changing its price or payment.", "ORDER_HANDOFF_LOCKED", 409);
  }

  if (delivery?.id && !ncmBeforeCutoff && !selfDeliveryBeforeCompletion) {
    const attempt = await tx.ncmRequestAttempt.findFirst({
      where: {
        deliveryOrderId: delivery.id,
        OR: [
          { result: { in: ["STARTED", "UNKNOWN", "SUCCESS"] } },
          { result: "FAILED", OR: [{ httpStatus: null }, { httpStatus: { gte: 500 } }] },
        ],
      },
      select: { id: true },
    });
    if (attempt) {
      throw fail("NCM submission may have reached the carrier. Reconcile the delivery before changing its price or payment.", "ORDER_HANDOFF_RECONCILIATION_REQUIRED", 409);
    }
  }
  return order;
};

const runSerializable = async (client, execute) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await client.$transaction(execute, { isolationLevel: "Serializable" });
    } catch (error) {
      if (error?.code !== "P2034" || attempt >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
};

const auditActor = ({ actorId, actorRole, requestContext }) => ({
  actorId,
  actorRole: actorRole || "ADMIN",
  portalSource: "ADMIN",
  ...requestContext,
});

const markNcmPaymentReconciliationRequired = async (client, delivery, reason) => {
  const result = await runSerializable(client, async (tx) => tx.deliveryOrder.updateMany({
    where: { id: delivery.id, ncmOrderId: delivery.ncmOrderId },
    data: {
      ncmReconciliationRequired: true,
      ncmReconciliationReason: String(reason || "NCM COD/payment state requires reconciliation.").slice(0, 1000),
    },
  }));
  if (result.count !== 1) {
    throw fail(
      "NCM payment state could not be marked for reconciliation. Stop delivery and reconcile the waybill manually.",
      "NCM_PAYMENT_RECONCILIATION_MARK_FAILED",
      500,
    );
  }
};

export const adjustAdminOrderPrice = async ({
  orderId,
  kind,
  amount,
  reason,
  idempotencyKey,
  actorId,
  actorRole,
  requestContext = {},
  client = prisma,
  writeAudit = recordSystemAudit,
} = {}) => {
  const normalizedKind = String(kind || "").trim().toUpperCase();
  const normalizedReason = String(reason || "").trim();
  const normalizedKey = String(idempotencyKey || "").trim();
  if (!orderId || !actorId || !["DISCOUNT", "INCREASE"].includes(normalizedKind)) {
    throw fail("Order, administrator, and a valid adjustment type are required.", "INVALID_ORDER_PRICE_ADJUSTMENT");
  }
  if (normalizedReason.length < 10 || normalizedReason.length > 500) {
    throw fail("A price adjustment reason between 10 and 500 characters is required.", "INVALID_ORDER_PRICE_ADJUSTMENT");
  }
  if (!normalizedKey || normalizedKey.length > 191 || /\s/.test(normalizedKey)) {
    throw fail("A valid price adjustment idempotency key is required.", "IDEMPOTENCY_KEY_REQUIRED");
  }
  let exactAmount;
  try {
    exactAmount = parseNprAmountString(amount, "Adjustment amount", { allowZero: false });
  } catch (error) {
    throw fail(error.message, error.code || "INVALID_ORDER_PRICE_ADJUSTMENT");
  }

  return runSerializable(client, async (tx) => {
    const replay = await tx.orderPriceAdjustment.findUnique({ where: { idempotencyKey: normalizedKey } });
    if (replay) {
      if (
        replay.orderId !== orderId ||
        replay.kind !== normalizedKind ||
        !accountingDecimal(replay.amount).equals(exactAmount) ||
        replay.reason !== normalizedReason
      ) {
        throw fail("This idempotency key was already used for a different price adjustment.", "IDEMPOTENCY_KEY_CONFLICT", 409);
      }
      return { adjustment: replay, alreadyProcessed: true };
    }

    const order = await loadEditableOrder(tx, orderId);
    if (order.payment || order.adminPaymentReceipts?.length) {
      throw fail("Order price cannot change after any payment has been recorded.", "ORDER_PRICE_LOCKED_AFTER_PAYMENT", 409);
    }

    const previousTotal = accountingDecimal(pricingSnapshotAmounts(order).finalPayableTotal, "Current order total");
    const deliveryFee = accountingDecimal(pricingSnapshotAmounts(order).deliveryFee || "0", "Delivery fee");
    const adjustedTotal = normalizedKind === "DISCOUNT"
      ? previousTotal.minus(exactAmount)
      : previousTotal.plus(exactAmount);
    if (!adjustedTotal.greaterThan(deliveryFee)) {
      throw fail("The adjusted total must remain greater than the delivery fee.", "ORDER_PRICE_ADJUSTMENT_EXCEEDS_MERCHANDISE_TOTAL");
    }

    const adjustment = await tx.orderPriceAdjustment.create({
      data: {
        orderId,
        idempotencyKey: normalizedKey,
        kind: normalizedKind,
        amount: exactAmount,
        reason: normalizedReason,
        previousTotal,
        adjustedTotal,
        createdBy: actorId,
      },
    });
    const locationPricingSnapshot = withAdminOrderPriceAdjustment(order.locationPricingSnapshot, {
      id: adjustment.id,
      kind: normalizedKind,
      amount: exactAmount,
      reason: normalizedReason,
      createdAt: adjustment.createdAt,
    });
    await tx.order.update({
      where: { id: orderId },
      data: { locationPricingSnapshot },
    });
    if (order.deliveryOrder) {
      const deliveryUpdate = await tx.deliveryOrder.updateMany({
        where: {
          id: order.deliveryOrder.id,
          state: order.deliveryOrder.state,
          ncmOrderId: null,
        },
        data: {
          itemAmount: Number(adjustedTotal.toString()),
          codAmount: String(order.paymentMethod || "COD").toUpperCase() === "COD"
            ? Number(adjustedTotal.toString())
            : 0,
        },
      });
      if (deliveryUpdate.count !== 1) {
        throw fail("Delivery changed while the order price was being updated. Refresh and retry.", "ORDER_PRICE_UPDATE_CONFLICT", 409);
      }
    }

    await writeAudit(auditActor({ actorId, actorRole, requestContext }), {
      action: "ORDER_ADMIN_PRICE_ADJUSTED",
      entityType: "Order",
      entityId: orderId,
      beforeState: { total: previousTotal.toFixed(2) },
      afterState: {
        total: adjustedTotal.toFixed(2),
        kind: normalizedKind,
        amount: exactAmount.toFixed(2),
        reason: normalizedReason,
        adjustmentId: adjustment.id,
      },
    }, { client: tx });

    return { adjustment, previousTotal: previousTotal.toFixed(2), adjustedTotal: adjustedTotal.toFixed(2), alreadyProcessed: false };
  });
};

const COD_RECEIPT_NCM_STATES = new Set([
  "BOOKED",
  "NCM_CREATED",
  "PICKUP_CONFIRMED",
  "IN_TRANSIT",
  "ARRIVED_AT_DESTINATION",
]);
const UNCERTAIN_NCM_SUBMISSION_STATES = new Set([
  "NCM_SUBMISSION_STARTED",
  "NCM_SUBMISSION_PENDING",
  "SUBMISSION_PENDING",
]);

const loadCodReceiptOrder = async (tx, orderId) => {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: {
      deliveryOrder: {
        select: {
          id: true,
          state: true,
          ncmOrderId: true,
          ncmStatus: true,
          ncmReconciliationRequired: true,
          itemAmount: true,
          codAmount: true,
        },
      },
      adminPaymentReceipts: { select: { id: true } },
    },
  });
  if (!order) throw fail("Order not found.", "ORDER_NOT_FOUND", 404);
  if (!["ONLINE_STORE", "ADMIN_DIRECT"].includes(String(order.orderType || "").toUpperCase())) {
    throw fail("COD receipts are available only for customer orders.", "ORDER_TYPE_NOT_SUPPORTED", 409);
  }
  if (["cancelled", "delivered", "returned"].includes(String(order.status || "").toLowerCase())) {
    throw fail("A cancelled, delivered, or returned order cannot receive a COD payment.", "ORDER_NOT_EDITABLE", 409);
  }
  if (order.payment) {
    throw fail("This order is already fully paid.", "ORDER_PAYMENT_ALREADY_RECORDED", 409);
  }
  if (String(order.paymentMethod || "COD").trim().toUpperCase() !== "COD") {
    throw fail("Only unpaid COD orders can be recorded through this workflow.", "ORDER_PAYMENT_NOT_COD", 409);
  }

  const delivery = order.deliveryOrder;
  if (delivery?.ncmOrderId != null) {
    const deliveryState = String(delivery.state || "").trim().toUpperCase();
    const ncmStatus = String(delivery.ncmStatus || "")
      .trim()
      .toUpperCase()
      .replace(/[_-]+/g, " ")
      .replace(/\s+/g, " ");
    if (
      delivery.ncmReconciliationRequired ||
      !COD_RECEIPT_NCM_STATES.has(deliveryState) ||
      NCM_DELIVERY_DISPATCH_STATUSES.has(ncmStatus)
    ) {
      throw fail("COD can be recorded for an NCM order only before it is sent out for delivery.", "NCM_COD_RECEIPT_LOCKED", 409);
    }
  } else {
    if (delivery && UNCERTAIN_NCM_SUBMISSION_STATES.has(String(delivery.state || "").toUpperCase())) {
      throw fail("NCM submission is not reconciled. Confirm the carrier state before recording the COD receipt.", "NCM_COD_RECEIPT_RECONCILIATION_REQUIRED", 409);
    }
    if (delivery?.id) {
      const attempt = await tx.ncmRequestAttempt.findFirst({
        where: {
          deliveryOrderId: delivery.id,
          OR: [
            { result: { in: ["STARTED", "UNKNOWN", "SUCCESS"] } },
            { result: "FAILED", OR: [{ httpStatus: null }, { httpStatus: { gte: 500 } }] },
          ],
        },
        select: { id: true },
      });
      if (attempt) {
        throw fail("NCM submission may have reached the carrier. Reconcile it before recording the COD receipt.", "NCM_COD_RECEIPT_RECONCILIATION_REQUIRED", 409);
      }
    }
  }

  const assignment = await tx.orderAssignment.findUnique({
    where: { orderId },
    select: { status: true },
  });
  if (String(assignment?.status || "").toLowerCase() === "delivered") {
    throw fail("COD cannot be recorded after the assigned delivery is complete.", "ORDER_NOT_EDITABLE", 409);
  }
  return order;
};

const loadReceiptTreasuryAccount = async (tx, financialAccountId, method, { codReceipt = false } = {}) => {
  const treasury = await tx.financialAccount.findUnique({
    where: { id: financialAccountId },
    include: { accountingAccount: { select: { id: true, accountCode: true, isActive: true } } },
  });
  const accountType = String(treasury?.accountType || "").toUpperCase();
  const supportedTypes = codReceipt
    ? { CASH: ["CASH"], BANK_TRANSFER: ["BANK"], QR_PAYMENT: ["BANK", "WALLET"] }[method] || []
    : ["BANK", "WALLET"];
  if (!treasury || treasury.status !== "ACTIVE" || !supportedTypes.includes(accountType)) {
    throw fail(
      codReceipt
        ? "Choose an active Treasury account that matches the selected payment method."
        : "Choose an active bank or wallet Treasury account.",
      "TREASURY_ACCOUNT_NOT_FOUND",
      409,
    );
  }
  if (String(treasury.currency || "NPR").toUpperCase() !== "NPR" || !treasury.accountingAccount?.isActive) {
    throw fail("The selected Treasury account must be NPR-denominated and mapped to an active GL account.", "TREASURY_ACCOUNT_NOT_MAPPED", 409);
  }
  try {
    validateTreasuryAccountTypeMapping(treasury.accountType, treasury.accountingAccount.accountCode);
  } catch (error) {
    throw fail(error.message, "TREASURY_ACCOUNT_NOT_MAPPED", 409);
  }
  return treasury;
};

const recordAdminOrderPaymentReceipt = async ({
  orderId,
  tenderMethod,
  amount: requestedAmount,
  financialAccountId,
  evidenceReference,
  idempotencyKey,
  actorId,
  actorRole,
  requestContext = {},
  client = prisma,
  ensureParty = ensureAccountingParty,
  postJournal = postJournalEntry,
  writeAudit = recordSystemAudit,
  paymentMode = "PREPAYMENT",
  updateNcmCod = ensureNcmOrderCodAmount,
  verifyNcmReceiptWindow = verifyNcmCodReceiptWindow,
} = {}) => {
  const method = String(tenderMethod || "").trim().toUpperCase();
  const reference = String(evidenceReference || "").trim();
  const key = String(idempotencyKey || "").trim();
  const isCodReceipt = paymentMode === "COD_RECEIPT";
  const allowedTenderMethods = isCodReceipt
    ? ["CASH", "BANK_TRANSFER", "QR_PAYMENT"]
    : ["BANK_TRANSFER", "QR_PAYMENT"];
  if (!orderId || !actorId || !allowedTenderMethods.includes(method)) {
    throw fail(
      isCodReceipt
        ? "Order, administrator, and a valid cash, bank, or QR payment method are required."
        : "Order, administrator, and a valid bank or QR payment method are required.",
      "INVALID_ORDER_PAYMENT",
    );
  }
  if (!financialAccountId || reference.length < 3 || reference.length > 191) {
    throw fail("Select a Treasury account and provide a payment reference of 3 to 191 characters.", "INVALID_ORDER_PAYMENT");
  }
  if (!key || key.length > 191 || /\s/.test(key)) {
    throw fail("A valid payment idempotency key is required.", "IDEMPOTENCY_KEY_REQUIRED");
  }
  const receiptType = isCodReceipt ? "COD_RECEIPT" : "PREPAYMENT";
  const replayMatchesRequest = (receipt) => {
    let amountMatches = true;
    if (requestedAmount !== undefined && requestedAmount !== null && requestedAmount !== "") {
      try {
        amountMatches = accountingDecimal(receipt.amount).equals(
          parseNprAmountString(requestedAmount, "Payment amount", { allowZero: false }),
        );
      } catch {
        amountMatches = false;
      }
    }
    return receipt.orderId === orderId &&
      receipt.receiptType === receiptType &&
      receipt.tenderMethod === method &&
      receipt.financialAccountId === financialAccountId &&
      receipt.externalPaymentReference === reference &&
      amountMatches;
  };

  const paymentPreflight = await runSerializable(client, async (tx) => {
    const replay = await tx.orderAdminPaymentReceipt.findUnique({ where: { idempotencyKey: key } });
    if (replay) {
      if (!replayMatchesRequest(replay)) {
        throw fail("This idempotency key was already used for a different payment.", "IDEMPOTENCY_KEY_CONFLICT", 409);
      }
      return { receipt: replay, alreadyProcessed: true };
    }

    const order = isCodReceipt
      ? await loadCodReceiptOrder(tx, orderId)
      : await loadEditableOrder(tx, orderId, { allowNcmBeforeDeliveryCutoff: true });
    if (!isCodReceipt && String(order.orderType || "").toUpperCase() !== "ONLINE_STORE") {
      throw fail("Bank/QR prepayment recording is currently available for storefront orders only.", "ORDER_TYPE_NOT_SUPPORTED", 409);
    }
    if (order.payment) {
      throw fail("This order is already fully paid.", "ORDER_PAYMENT_ALREADY_RECORDED", 409);
    }
    const outstanding = await getOrderOutstandingAmount(tx, order);
    if (!outstanding.greaterThan(0)) {
      throw fail("No customer balance remains to receive.", "ORDER_BALANCE_ALREADY_SETTLED", 409);
    }
    let receiptAmount = outstanding;
    if (!isCodReceipt && requestedAmount !== undefined && requestedAmount !== null && requestedAmount !== "") {
      try {
        receiptAmount = parseNprAmountString(requestedAmount, "Payment amount", { allowZero: false });
      } catch (error) {
        throw fail(error.message, error.code || "INVALID_ORDER_PAYMENT");
      }
    }
    if (receiptAmount.greaterThan(outstanding)) {
      throw fail("Payment amount cannot exceed the remaining order balance.", "ORDER_PAYMENT_EXCEEDS_BALANCE", 409);
    }
    await loadReceiptTreasuryAccount(tx, financialAccountId, method, { codReceipt: isCodReceipt });
    if (tx.cashTransaction?.findFirst) {
      const duplicateReference = await tx.cashTransaction.findFirst({
        where: { externalPaymentReference: reference, toAccountId: financialAccountId },
        select: { id: true },
      });
      if (duplicateReference) {
        throw fail("This payment reference is already recorded in the selected Treasury account.", "PAYMENT_REFERENCE_ALREADY_RECORDED", 409);
      }
    }
    return { order, amount: receiptAmount.toString(), outstanding: outstanding.toString() };
  });
  if (paymentPreflight.alreadyProcessed) return paymentPreflight;

  const ncmDelivery = paymentPreflight.order.deliveryOrder?.ncmOrderId != null
    ? paymentPreflight.order.deliveryOrder
    : null;
  let ncmCodUpdateConfirmed = false;
  if (ncmDelivery) {
    const ncmOrderId = ncmDelivery.ncmOrderId;
    try {
      await verifyNcmReceiptWindow({ ncmOrderId });
      const remainingCod = String(paymentPreflight.order.paymentMethod || "COD").toUpperCase() === "COD"
        ? accountingDecimal(paymentPreflight.outstanding).minus(paymentPreflight.amount)
        : accountingDecimal("0");
      await updateNcmCod({
        ncmOrderId,
        expectedCod: remainingCod.greaterThan(0) ? remainingCod.toFixed(2) : "0",
      });
      ncmCodUpdateConfirmed = true;
    } catch (error) {
      if (Number(error?.statusCode || 0) >= 500 || !error?.statusCode) {
        await markNcmPaymentReconciliationRequired(
          client,
          ncmDelivery,
          `COD status/update could not be verified before payment ${key}: ${error.message}`,
        );
      }
      throw error;
    }
  }

  try {
    const result = await runSerializable(client, async (tx) => {
    const replay = await tx.orderAdminPaymentReceipt.findUnique({ where: { idempotencyKey: key } });
    if (replay) {
      if (!replayMatchesRequest(replay)) {
        throw fail("This idempotency key was already used for a different payment.", "IDEMPOTENCY_KEY_CONFLICT", 409);
      }
      return { receipt: replay, alreadyProcessed: true };
    }

    const order = isCodReceipt
      ? await loadCodReceiptOrder(tx, orderId)
      : await loadEditableOrder(tx, orderId, { allowNcmBeforeDeliveryCutoff: true });
    if (!isCodReceipt && String(order.orderType || "").toUpperCase() !== "ONLINE_STORE") {
      throw fail("Bank/QR prepayment recording is currently available for storefront orders only.", "ORDER_TYPE_NOT_SUPPORTED", 409);
    }
    if (order.payment) {
      throw fail("This order is already fully paid.", "ORDER_PAYMENT_ALREADY_RECORDED", 409);
    }
    if (isCodReceipt && String(order.paymentMethod || "COD").trim().toUpperCase() !== "COD") {
      throw fail("Only unpaid COD orders can be recorded through this workflow.", "ORDER_PAYMENT_NOT_COD", 409);
    }
    const outstanding = await getOrderOutstandingAmount(tx, order);
    const amount = accountingDecimal(paymentPreflight.amount, "Payment amount");
    if (
      !outstanding.greaterThan(0) ||
      amount.greaterThan(outstanding) ||
      (ncmCodUpdateConfirmed && !outstanding.equals(paymentPreflight.outstanding))
    ) {
      throw fail("Order balance changed while recording payment. Refresh and retry.", "ORDER_PAYMENT_UPDATE_CONFLICT", 409);
    }
    const grossAmount = getOrderGrossPayableAmount(order);
    const remainingBalance = outstanding.minus(amount);
    const fullyPaid = !remainingBalance.greaterThan(0);

    const treasury = await loadReceiptTreasuryAccount(tx, financialAccountId, method, { codReceipt: isCodReceipt });

    const user = order.userId
      ? await tx.user.findUnique({ where: { id: order.userId }, select: { name: true, firstName: true, lastName: true } })
      : null;
    const customerName = [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.name || "Customer";
    const party = await ensureParty({
      partyType: "CUSTOMER",
      sourceEntityId: order.userId,
      displayName: customerName,
    }, { client: tx });
    const balanceUpdate = await tx.financialAccount.updateMany({
      where: { id: treasury.id, status: "ACTIVE", currency: treasury.currency || "NPR" },
      data: { currentBalance: { increment: amount } },
    });
    if (balanceUpdate.count !== 1) {
      throw fail("Treasury account changed before receipt posting; refresh and retry.", "TREASURY_ACCOUNT_CHANGED", 409);
    }

    const cashTransaction = await tx.cashTransaction.create({
      data: {
        idempotencyKey: `${isCodReceipt ? "ORDER_ADMIN_COD_RECEIPT" : "ORDER_BANK_RECEIPT"}:${key}`,
        externalPaymentReference: reference,
        receiptPayloadHash: createHash("sha256").update(JSON.stringify({
          orderId: order.id,
          amount: serializeAccountingDecimal(amount),
          tenderMethod: method,
          financialAccountId: treasury.id,
          externalPaymentReference: reference,
        })).digest("hex"),
        settlementAmount: amount,
        receivedByAccountId: actorId,
        tenderMethod: method,
        currency: "NPR",
        amount,
        type: "INFLOW",
        toAccountId: treasury.id,
        category: "SALES",
        partyName: customerName,
        invoiceNumber: order.orderReference,
        referenceId: order.id,
        description: `Admin-recorded ${method.replaceAll("_", " ").toLowerCase()} ${isCodReceipt ? "COD receipt" : "prepayment"} for order ${order.orderReference}.`,
        receiptUrl: "",
      },
    });
    const journalEntry = await postJournal({
      transactionDate: new Date(),
      sourceType: "ORDER_CUSTOMER_ADVANCE",
      sourceId: `${order.id}:${key}`,
      idempotencyKey: `ORDER_CUSTOMER_ADVANCE:${key}`,
      referenceNumber: `ADV-${order.orderReference}-${key.slice(-12)}`,
      description: `Customer payment received for order ${order.orderReference}`,
      createdBy: actorId,
      lines: [
        {
          accountCode: treasury.accountingAccount.accountCode,
          debit: amount,
          credit: 0,
          description: `${method.replaceAll("_", " ")} payment received for order ${order.orderReference}`,
          accountingPartyId: party.id,
        },
        {
          accountCode: "2140",
          debit: 0,
          credit: amount,
          description: `Customer payment held for order ${order.orderReference}`,
          accountingPartyId: party.id,
        },
      ],
      client: tx,
    });
    const receipt = await tx.orderAdminPaymentReceipt.create({
      data: {
        orderId: order.id,
        idempotencyKey: key,
        amount,
        receiptType,
        tenderMethod: method,
        externalPaymentReference: reference,
        financialAccountId: treasury.id,
        cashTransactionId: cashTransaction.id,
        journalEntryId: journalEntry.id,
        receivedByAccountId: actorId,
      },
    });
    await tx.order.update({
      where: { id: order.id },
      data: {
        payment: fullyPaid,
        paymentMethod: fullyPaid ? method : order.paymentMethod || "COD",
      },
    });
    if (tx.deliveryOtpChallenge?.updateMany) {
      await tx.deliveryOtpChallenge.updateMany({
        where: { orderId: order.id, status: "PENDING" },
        data: { status: "SUPERSEDED", activeOrderKey: null },
      });
    }
    if (order.deliveryOrder) {
      const deliveryUpdate = await tx.deliveryOrder.updateMany({
        where: {
          id: order.deliveryOrder.id,
          state: order.deliveryOrder.state,
          ncmOrderId: order.deliveryOrder.ncmOrderId,
        },
        data: {
          codAmount: String(order.paymentMethod || "COD").toUpperCase() === "COD"
            ? Number(remainingBalance.greaterThan(0) ? remainingBalance.toString() : "0")
            : 0,
          itemAmount: Number(grossAmount.toString()),
        },
      });
      if (deliveryUpdate.count !== 1) {
        throw fail(
          "Delivery changed while payment was being recorded. Refresh and reconcile the COD amount before retrying.",
          "ORDER_PAYMENT_UPDATE_CONFLICT",
          409,
        );
      }
    }

    await writeAudit(auditActor({ actorId, actorRole, requestContext }), {
      action: isCodReceipt ? "ORDER_ADMIN_COD_RECEIPT_RECORDED" : "ORDER_ADMIN_BANK_PAYMENT_RECORDED",
      entityType: "Order",
      entityId: order.id,
      beforeState: {
        payment: false,
        paymentMethod: order.paymentMethod,
        outstandingBalance: outstanding.toFixed(2),
      },
      afterState: {
        payment: fullyPaid,
        paymentMethod: fullyPaid ? method : order.paymentMethod || "COD",
        amount: serializeAccountingDecimal(amount),
        outstandingBalance: remainingBalance.greaterThan(0) ? remainingBalance.toFixed(2) : "0.00",
        externalPaymentReference: reference,
        financialAccountId: treasury.id,
        cashTransactionId: cashTransaction.id,
        journalEntryId: journalEntry.id,
        receiptId: receipt.id,
      },
    }, { client: tx });

    return {
      receipt,
      alreadyProcessed: false,
      ...(ncmCodUpdateConfirmed ? { ncmCodUpdated: true } : {}),
    };
    });
    if (!result.alreadyProcessed) await invalidateCustomerStatusCaches();
    return result;
  } catch (error) {
    if (ncmCodUpdateConfirmed) {
      await markNcmPaymentReconciliationRequired(
        client,
        ncmDelivery,
        `NCM COD was updated but payment ${key} was not committed: ${error.message}`,
      );
      throw fail(
        "NCM COD was updated, but the payment was not committed. The waybill is marked for reconciliation before delivery continues.",
        "ORDER_PAYMENT_NCM_RECONCILIATION_REQUIRED",
        409,
      );
    }
    throw error;
  }
};

export const recordAdminOrderBankPayment = (options = {}) =>
  recordAdminOrderPaymentReceipt(options);

export const recordAdminOrderCodReceipt = (options = {}) =>
  recordAdminOrderPaymentReceipt({ ...options, paymentMode: "COD_RECEIPT" });
