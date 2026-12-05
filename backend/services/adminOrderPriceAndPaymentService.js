import { createHash } from "node:crypto";
import { prisma } from "../config/db.js";
import { ensureAccountingParty } from "./accountingPartyService.js";
import { postJournalEntry } from "./accountingPostingEngine.js";
import { accountingDecimal, parseNprAmountString, serializeAccountingDecimal } from "./accountingDecimal.js";
import { pricingSnapshotAmounts, withAdminOrderPriceAdjustment } from "./checkoutPricingService.js";
import { recordSystemAudit } from "./auditService.js";
import { validateTreasuryAccountTypeMapping } from "./treasuryAccountingService.js";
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

const loadEditableOrder = async (tx, orderId) => {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: {
      deliveryOrder: {
        select: { id: true, state: true, ncmOrderId: true, itemAmount: true, codAmount: true },
      },
      adminPaymentReceipt: true,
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
    select: { id: true, status: true, dispatchedAt: true },
  });
  if (
    delivery?.ncmOrderId != null ||
    CARRIER_HANDOFF_STATES.has(String(delivery?.state || "").toUpperCase()) ||
    assignment?.dispatchedAt ||
    ASSIGNMENT_HANDOFF_STATES.has(String(assignment?.status || "").toLowerCase())
  ) {
    throw fail("This order has reached carrier or driver handoff. Reconcile delivery before changing its price or payment.", "ORDER_HANDOFF_LOCKED", 409);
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
    if (order.payment || order.adminPaymentReceipt) {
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
      adminPaymentReceipt: true,
    },
  });
  if (!order) throw fail("Order not found.", "ORDER_NOT_FOUND", 404);
  if (!["ONLINE_STORE", "ADMIN_DIRECT"].includes(String(order.orderType || "").toUpperCase())) {
    throw fail("COD receipts are available only for customer orders.", "ORDER_TYPE_NOT_SUPPORTED", 409);
  }
  if (["cancelled", "delivered", "returned"].includes(String(order.status || "").toLowerCase())) {
    throw fail("A cancelled, delivered, or returned order cannot receive a COD payment.", "ORDER_NOT_EDITABLE", 409);
  }
  if (order.payment || order.adminPaymentReceipt) {
    throw fail("This order already has a recorded payment.", "ORDER_PAYMENT_ALREADY_RECORDED", 409);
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

  let codReceiptPreflight = null;
  if (isCodReceipt) {
    codReceiptPreflight = await runSerializable(client, async (tx) => {
      const replay = await tx.orderAdminPaymentReceipt.findUnique({ where: { idempotencyKey: key } });
      if (replay) {
        if (
          replay.orderId !== orderId ||
          replay.tenderMethod !== method ||
          replay.financialAccountId !== financialAccountId ||
          replay.externalPaymentReference !== reference
        ) {
          throw fail("This idempotency key was already used for a different payment.", "IDEMPOTENCY_KEY_CONFLICT", 409);
        }
        return { receipt: replay, alreadyProcessed: true };
      }

      const order = await loadCodReceiptOrder(tx, orderId);
      const amount = accountingDecimal(pricingSnapshotAmounts(order).finalPayableTotal, "Order total");
      if (!amount.greaterThan(0)) throw fail("A positive order total is required to record payment.", "INVALID_ORDER_TOTAL", 409);
      await loadReceiptTreasuryAccount(tx, financialAccountId, method, { codReceipt: true });
      return { order };
    });
    if (codReceiptPreflight.alreadyProcessed) return codReceiptPreflight;
    if (codReceiptPreflight.order.deliveryOrder?.ncmOrderId != null) {
      await verifyNcmReceiptWindow({
        ncmOrderId: codReceiptPreflight.order.deliveryOrder.ncmOrderId,
      });
      await updateNcmCod({
        ncmOrderId: codReceiptPreflight.order.deliveryOrder.ncmOrderId,
        expectedCod: 0,
      });
    }
  }

  return runSerializable(client, async (tx) => {
    const replay = await tx.orderAdminPaymentReceipt.findUnique({ where: { idempotencyKey: key } });
    if (replay) {
      if (
        replay.orderId !== orderId ||
        replay.tenderMethod !== method ||
        replay.financialAccountId !== financialAccountId ||
        replay.externalPaymentReference !== reference
      ) {
        throw fail("This idempotency key was already used for a different payment.", "IDEMPOTENCY_KEY_CONFLICT", 409);
      }
      return { receipt: replay, alreadyProcessed: true };
    }

    const order = isCodReceipt
      ? await loadCodReceiptOrder(tx, orderId)
      : await loadEditableOrder(tx, orderId);
    if (!isCodReceipt && String(order.orderType || "").toUpperCase() !== "ONLINE_STORE") {
      throw fail("Bank/QR prepayment recording is currently available for storefront orders only.", "ORDER_TYPE_NOT_SUPPORTED", 409);
    }
    if (order.payment || order.adminPaymentReceipt) {
      throw fail("This order already has a recorded payment.", "ORDER_PAYMENT_ALREADY_RECORDED", 409);
    }
    if (isCodReceipt && String(order.paymentMethod || "COD").trim().toUpperCase() !== "COD") {
      throw fail("Only unpaid COD orders can be recorded through this workflow.", "ORDER_PAYMENT_NOT_COD", 409);
    }
    const amount = accountingDecimal(pricingSnapshotAmounts(order).finalPayableTotal, "Order total");
    if (!amount.greaterThan(0)) throw fail("A positive order total is required to record payment.", "INVALID_ORDER_TOTAL", 409);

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
        idempotencyKey: `${isCodReceipt ? "ORDER_ADMIN_COD_RECEIPT" : "ORDER_BANK_RECEIPT"}:${order.id}`,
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
      sourceId: order.id,
      idempotencyKey: `ORDER_CUSTOMER_ADVANCE:${order.id}`,
      referenceNumber: `ADV-${order.orderReference}`,
      description: `Customer advance received for order ${order.orderReference}`,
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
          description: `Customer advance held for order ${order.orderReference}`,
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
      data: { payment: true, paymentMethod: method },
    });
    if (order.deliveryOrder) {
      const deliveryUpdate = await tx.deliveryOrder.updateMany({
        where: {
          id: order.deliveryOrder.id,
          state: order.deliveryOrder.state,
          ncmOrderId: isCodReceipt ? order.deliveryOrder.ncmOrderId : null,
        },
        data: { codAmount: 0, itemAmount: Number(amount.toString()) },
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
      beforeState: { payment: false, paymentMethod: order.paymentMethod },
      afterState: {
        payment: true,
        paymentMethod: method,
        amount: serializeAccountingDecimal(amount),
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
      ...(isCodReceipt ? { ncmCodUpdated: codReceiptPreflight.order.deliveryOrder?.ncmOrderId != null } : {}),
    };
  });
};

export const recordAdminOrderBankPayment = (options = {}) =>
  recordAdminOrderPaymentReceipt(options);

export const recordAdminOrderCodReceipt = (options = {}) =>
  recordAdminOrderPaymentReceipt({ ...options, paymentMode: "COD_RECEIPT" });
