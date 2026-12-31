import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import {
  postNcmExchangeCodReceivable,
  postOrderExchangeAccounting,
} from "./accountingPostingEngine.js";
import { extractNcmDeliveryCharge, extractNcmPaymentStatus, getOrder } from "./ncmClient.js";
import {
  createReturnExchangeSettlementPayable,
  postReturnExchangeSettlementAccounting,
} from "./returnExchangeSettlementService.js";
import { accrueDistributorServiceCharge } from "./distributorServiceEarningService.js";
import { releaseMarketingCardExchangeLock } from "./marketingCardRewardSuspensionService.js";
import { getExchangeCustomerSettlementAmount } from "./exchangeCustomerSettlement.js";
import {
  consumeExchangeReplacementInventory,
  receiveExchangeItemsIntoHold,
  restockExchangeItemsFromHold,
} from "./exchangeInventoryService.js";
import {
  assertDistributorOrderScansComplete,
  includeScannedUnitIds,
} from "./distributorOrderScanService.js";
import { reconcileReturnedUnitsForOrder } from "./serializedUnitReturnReconciliationService.js";
import { verifyDistributorExchangeDeliveryOtp } from "./distributorDeliveryOtpService.js";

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

const normalized = (value) => String(value || "Standard").trim().replace(/\s+/g, " ").toLowerCase();
const getNcmExchangeCodAmount = (request) => {
  const settlementAmount = getExchangeCustomerSettlementAmount(request);
  const fallbackAmount = settlementAmount.greaterThan(0) ? settlementAmount : new Prisma.Decimal(0);
  const amount = new Prisma.Decimal(String(request.priceDifferenceCodAmount ?? fallbackAmount));
  if (!amount.isFinite() || amount.isNegative()) {
    throw fail("The approved NCM exchange COD amount is invalid. Contact Admin.", "NCM_EXCHANGE_COD_AMOUNT_INVALID", 409);
  }
  return amount.toDecimalPlaces(2);
};
const itemKey = (item) => JSON.stringify([
  String(item.productId || ""),
  normalized(item.size),
  normalized(item.color),
]);
const fail = (message, code, status = 400) => Object.assign(new Error(message), { code, status });

const addEvent = (tx, {
  requestId,
  type,
  fromStatus,
  toStatus,
  actorId,
  reason,
  metadata,
  idempotencyKey = `EXCHANGE:${requestId}:${type}`,
}) =>
  tx.orderExchangeEvent.create({
    data: {
      exchangeRequestId: requestId,
      eventType: type,
      fromStatus,
      toStatus,
      actorId,
      actorRole: "DISTRIBUTOR",
      reason,
      metadata,
      idempotencyKey,
    },
  });

const validateInspectionItems = (requestedItems, inspectedItems) => {
  if (!Array.isArray(inspectedItems) || inspectedItems.length === 0) {
    throw fail("Inspect and classify each returned item before proceeding.", "EXCHANGE_INSPECTION_REQUIRED");
  }
  const expected = new Map();
  for (const item of requestedItems) {
    const key = itemKey(item);
    expected.set(key, (expected.get(key) || 0) + Number(item.quantity || 0));
  }
  const actual = new Map();
  const normalizedItems = new Map();
  for (const item of inspectedItems) {
    const key = itemKey(item);
    const quantity = Number(item.quantity);
    const condition = String(item.condition || "").trim().toUpperCase();
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || !["GOOD", "DAMAGED"].includes(condition)) {
      throw fail("Each inspected item must have a valid quantity and Good or Damaged condition.", "INVALID_EXCHANGE_INSPECTION");
    }
    const total = (actual.get(key) || 0) + quantity;
    if (!Number.isSafeInteger(total)) {
      throw fail("Inspected quantities exceed the supported inventory limit.", "INVALID_EXCHANGE_INSPECTION");
    }
    actual.set(key, total);
    const conditionKey = JSON.stringify([key, condition]);
    const existing = normalizedItems.get(conditionKey);
    normalizedItems.set(conditionKey, {
      ...item,
      condition,
      quantity: (existing?.quantity || 0) + quantity,
    });
  }
  if (expected.size !== actual.size || [...expected].some(([key, quantity]) => actual.get(key) !== quantity)) {
    throw fail("Inspection quantities must match the exact approved returned items.", "EXCHANGE_INSPECTION_QUANTITY_MISMATCH", 409);
  }
  return [...normalizedItems.values()];
};

export const processDistributorExchange = async ({
  requestId,
  distributorId,
  actorId,
  action,
  inspectedItems,
  notes,
  deliveryOtpCode,
  accrueServiceCharge = accrueDistributorServiceCharge,
  postExchangeAccounting = postOrderExchangeAccounting,
  postExchangeCod = postNcmExchangeCodReceivable,
  createLogisticsPayable = createReturnExchangeSettlementPayable,
  postLogisticsAccounting = postReturnExchangeSettlementAccounting,
  fetchOrder = getOrder,
  extractCharge = extractNcmDeliveryCharge,
  verifyDeliveryOtp = verifyDistributorExchangeDeliveryOtp,
}) => {
  const normalizedAction = String(action || "").trim().toUpperCase();
  if (!requestId || !distributorId || !actorId || !["RECEIVE_AND_INSPECT", "DISPATCH", "DELIVER", "SYNC_PAYMENT_STATUS"].includes(normalizedAction)) {
    throw fail("A valid request, distributor, actor, and exchange action are required.", "INVALID_DISTRIBUTOR_EXCHANGE_ACTION");
  }

  if (normalizedAction === "SYNC_PAYMENT_STATUS") {
    const request = await prisma.orderExchangeRequest.findFirst({
      where: {
        id: requestId,
        distributorId,
        deliveryRoute: "NCM",
        status: "COMPLETED",
        replacementStatus: "DELIVERED",
        ncmReplacementOrderId: { not: null },
      },
    });
    if (!request) {
      throw fail("Only a completed NCM exchange with a delivered replacement waybill can refresh payment status.", "NCM_EXCHANGE_PAYMENT_STATUS_NOT_REFRESHABLE", 409);
    }
    if (!getNcmExchangeCodAmount(request).greaterThan(0)) {
      throw fail("No NCM COD payment is required for this exchange.", "NCM_EXCHANGE_PAYMENT_NOT_REQUIRED", 409);
    }
    const replacementDetail = await fetchOrder(request.ncmReplacementOrderId);
    const paymentStatus = replacementDetail ? extractNcmPaymentStatus(replacementDetail.data) : null;
    if (!paymentStatus) {
      throw fail("NCM did not report a payment status for the replacement waybill.", "NCM_EXCHANGE_PAYMENT_STATUS_UNAVAILABLE", 502);
    }
    return prisma.$transaction(async (tx) => {
      const currentRequest = await tx.orderExchangeRequest.findFirst({
        where: {
          id: requestId,
          distributorId,
          deliveryRoute: "NCM",
          status: "COMPLETED",
          replacementStatus: "DELIVERED",
          ncmReplacementOrderId: request.ncmReplacementOrderId,
        },
      });
      if (!currentRequest) {
        throw fail("The exchange changed while NCM payment status was being refreshed. Reload and retry.", "NCM_EXCHANGE_PAYMENT_STATUS_CONFLICT", 409);
      }
      const syncedAt = new Date();
      const updated = await tx.orderExchangeRequest.update({
        where: { id: currentRequest.id },
        data: {
          ncmPaymentStatus: paymentStatus,
          ncmPaymentStatusSyncedAt: syncedAt,
        },
      });
      await addEvent(tx, {
        requestId: currentRequest.id,
        type: "NCM_PAYMENT_STATUS_SYNCED",
        fromStatus: currentRequest.status,
        toStatus: updated.status,
        actorId,
        reason: "Distributor refreshed the replacement-waybill payment status from NCM.",
        metadata: {
          ncmReplacementOrderId: currentRequest.ncmReplacementOrderId,
          ncmPaymentStatus: paymentStatus,
          syncedAt: syncedAt.toISOString(),
        },
        idempotencyKey: `EXCHANGE:${currentRequest.id}:NCM_PAYMENT_STATUS_SYNCED:${randomUUID()}`,
      });
      return updated;
    }, { isolationLevel: "Serializable" });
  }

  const record = await prisma.$transaction(async (tx) => {
    const request = await tx.orderExchangeRequest.findFirst({
      where: { id: requestId, distributorId, deliveryRoute: { in: ["DISTRIBUTOR", "NCM"] } },
    });
    if (!request) throw fail("Approved exchange request not found for this distributor.", "EXCHANGE_NOT_FOUND", 404);

    if (normalizedAction === "RECEIVE_AND_INSPECT") {
      if (request.inspectedAt) return request;
      const isNcmReturn = request.deliveryRoute === "NCM";
      if (isNcmReturn && (request.status !== "RETURN_RECEIVED" || !request.manufacturerReceivedAt)) {
        throw fail("Wait for Admin's NCM reconciliation to confirm the returned parcel reached your hub.", "EXCHANGE_RETURN_NOT_RECEIVED", 409);
      }
      if (!isNcmReturn && (
        request.status !== "IN_PROGRESS" ||
        request.replacementStatus !== "DELIVERED" ||
        !request.replacementDeliveredAt
      )) {
        throw fail("Deliver the scanned replacement to the customer before receiving the original exchange item.", "EXCHANGE_REPLACEMENT_NOT_DELIVERED", 409);
      }
      const items = validateInspectionItems(parseArray(request.items), inspectedItems);
      const scanProgress = await assertDistributorOrderScansComplete({
        tx,
        distributorId,
        contextType: "EXCHANGE_RETURN",
        contextId: request.id,
        inspectedItems: items,
      });
      const inspectedItemsWithUnits = includeScannedUnitIds(scanProgress, items);
      await reconcileReturnedUnitsForOrder({
        tx,
        orderId: request.orderId,
        distributorId,
        items: inspectedItemsWithUnits,
      });
      const reason = String(notes || "").trim();
      const damagedItems = inspectedItemsWithUnits.filter((item) => String(item.condition).toUpperCase() === "DAMAGED");
      if (damagedItems.length && reason.length < 3) {
        throw fail("Add inspection notes when any returned item is marked damaged.", "EXCHANGE_DAMAGE_NOTES_REQUIRED");
      }
      const custody = await receiveExchangeItemsIntoHold({
        tx,
        requestId: request.id,
        distributorId,
        items: inspectedItemsWithUnits,
        actorId,
        actorRole: "DISTRIBUTOR",
        purpose: isNcmReturn ? "NCM_RETURN_INSPECTION" : "OLD_ITEM",
        reason: `Distributor received and inspected the old exchange item: ${reason || "No damage noted."}`,
      });
      const now = new Date();
      if (isNcmReturn) {
        const requestWithInspection = {
          ...request,
          inspectionNotes: reason || null,
        };
        await restockExchangeItemsFromHold({
          tx,
          request: requestWithInspection,
          items: inspectedItemsWithUnits,
          actorId,
          actorRole: "DISTRIBUTOR",
          purpose: "NCM_RETURN_INSPECTION",
        });
        const updated = await tx.orderExchangeRequest.update({
          where: { id: request.id },
          data: {
            status: "INSPECTED",
            items: inspectedItemsWithUnits,
            inspectedAt: now,
            inspectionResult: damagedItems.length ? "DAMAGED" : "RESTOCKABLE",
            inspectionNotes: reason || null,
          },
        });
        await addEvent(tx, {
          requestId: request.id,
          type: "DISTRIBUTOR_NCM_RETURN_INSPECTED",
          fromStatus: request.status,
          toStatus: updated.status,
          actorId,
          reason: reason || "Returned items received and inspected by distributor.",
          metadata: {
            inspectedItems: items,
            custodyTransferId: custody.transfer.id,
            inspectionResult: updated.inspectionResult,
          },
        });
        return updated;
      }
      const updated = await tx.orderExchangeRequest.update({
        where: { id: request.id },
        data: {
          status: "COMPLETED",
          items: inspectedItemsWithUnits,
          returnPickupStatus: "PICKUP_COMPLETE",
          returnPickupCompletedAt: now,
          inspectedAt: now,
          inspectionResult: damagedItems.length ? "DAMAGED" : "RESTOCKABLE",
          inspectionNotes: String(notes || "").trim() || null,
          returnItemHoldAt: now,
          completedAt: now,
        },
      });
      const requestWithInspection = {
        ...request,
        ...updated,
        inspectionNotes: String(notes || "").trim() || null,
      };
      await restockExchangeItemsFromHold({
        tx,
        request: requestWithInspection,
        items: inspectedItemsWithUnits,
        actorId,
        actorRole: "DISTRIBUTOR",
        purpose: "EXCHANGE_COMPLETED",
      });
      await addEvent(tx, {
        requestId: request.id,
        type: "DISTRIBUTOR_RETURN_INSPECTED",
        fromStatus: request.status,
        toStatus: updated.status,
        actorId,
        reason: reason || "Returned items received and inspected by distributor.",
        metadata: {
          inspectedItems: items,
          custodyTransferId: custody.transfer.id,
          holdLocationId: custody.transfer.destinationLocationId,
        },
      });
      await releaseMarketingCardExchangeLock({
        client: tx,
        cardId: request.cardId,
        exchangeRequestId: request.id,
        reason: "EXCHANGE_COMPLETED",
      });
      await postExchangeAccounting({ exchangeRequest: updated, client: tx });
      if (updated.deliveryRoute === "DISTRIBUTOR" && Number(updated.logisticsSettlementAmount || 0) > 0) {
        const assignment = await tx.orderAssignment.findFirst({
          where: { orderId: updated.orderId, distributorId },
          select: { id: true },
        });
        if (!assignment) {
          throw fail("The distributor order assignment is missing for this completed exchange.", "EXCHANGE_ASSIGNMENT_MISSING", 409);
        }
        const distributor = await tx.distributor.findUnique({
          where: { id: distributorId },
          select: { id: true, name: true },
        });
        if (!distributor) throw fail("Distributor profile not found while recording the exchange service charge.", "DISTRIBUTOR_NOT_FOUND", 404);
        await accrueServiceCharge({
          distributorId,
          distributorName: distributor.name,
          assignmentId: assignment.id,
          orderId: updated.orderId,
          sourceId: updated.id,
          serviceType: "EXCHANGE",
          chargeAmount: updated.logisticsSettlementAmount,
          effectiveAt: now,
          client: tx,
        });
      }
      await addEvent(tx, {
        requestId: request.id,
        type: "DISTRIBUTOR_EXCHANGE_COMPLETED",
        fromStatus: request.status,
        toStatus: updated.status,
        actorId,
        reason: "The original item was received and inspected after the replacement was delivered.",
        metadata: {
          inspectedItems: inspectedItemsWithUnits,
          inspectionResult: updated.inspectionResult,
          replacementDeliveredAt: request.replacementDeliveredAt,
        },
      });
      return updated;
    }

    if (normalizedAction === "DISPATCH") {
      if (request.deliveryRoute === "NCM") {
        throw fail("NCM replacement transport is handled by the carrier; the distributor confirms delivery after carrier handoff.", "NCM_EXCHANGE_ADMIN_CONTROLLED", 403);
      }
      if (request.replacementStatus === "DISPATCHED" || request.replacementStockConsumedAt) return request;
      if (
        (!request.inspectedAt && request.status !== "APPROVED_FOR_DISTRIBUTOR") ||
        (request.inspectedAt && request.status !== "IN_PROGRESS")
      ) {
        throw fail("Only an admin-approved exchange can dispatch its reserved replacement.", "EXCHANGE_NOT_APPROVED", 409);
      }
      if (!request.replacementStockReservedAt) {
        throw fail("Replacement stock was not reserved during admin approval.", "EXCHANGE_RESERVATION_MISSING", 409);
      }
      const replacementScanProgress = await assertDistributorOrderScansComplete({
        tx,
        distributorId,
        contextType: "EXCHANGE_REPLACEMENT",
        contextId: request.id,
      });
      const scannedUnitIdsBySku = new Map();
      for (const scan of replacementScanProgress.scans) {
        if (!scan.inventoryUnitId) continue;
        const unitIds = scannedUnitIdsBySku.get(scan.inventorySkuId) || [];
        unitIds.push(scan.inventoryUnitId);
        scannedUnitIdsBySku.set(scan.inventorySkuId, unitIds);
      }
      const assignment = await tx.orderAssignment.findFirst({
        where: { orderId: request.orderId, distributorId },
        select: { id: true },
      });
      if (!assignment) {
        throw fail("The original distributor assignment is missing for this exchange.", "EXCHANGE_ASSIGNMENT_MISSING", 409);
      }
      const approval = await tx.orderExchangeEvent.findFirst({
        where: { exchangeRequestId: request.id, eventType: "APPROVE" },
        orderBy: { occurredAt: "desc" },
        select: { metadata: true },
      });
      const reservations = approval?.metadata?.replacementReservations;
      await consumeExchangeReplacementInventory({
        tx,
        request,
        reservations,
        scannedUnitIdsBySku,
        actorId,
        actorRole: "DISTRIBUTOR",
      });
      const now = new Date();
      const updated = await tx.orderExchangeRequest.update({
        where: { id: request.id },
        data: {
          replacementStatus: "DISPATCHED",
          replacementStockConsumedAt: now,
        },
      });
      await addEvent(tx, {
        requestId: request.id,
        type: "DISTRIBUTOR_REPLACEMENT_DISPATCHED",
        fromStatus: request.status,
        toStatus: updated.status,
        actorId,
        reason: "Reserved replacement stock dispatched from distributor hub.",
        metadata: {
          replacementItems: parseArray(request.replacementItems),
        },
      });
      return updated;
    }

    if (request.status === "COMPLETED") return request;
    if (request.deliveryRoute === "NCM") {
      if (!request.ncmReplacementOrderId || request.replacementStatus !== "DELIVERED" || request.replacementDeliveredAt) {
        throw fail("Wait for NCM to report replacement delivery before confirming receipt with the customer.", "EXCHANGE_REPLACEMENT_NOT_DELIVERED", 409);
      }
      if (!request.inspectedAt || request.status !== "INSPECTED") {
        throw fail("Receive and inspect the returned item before confirming NCM replacement delivery.", "EXCHANGE_RETURN_NOT_INSPECTED", 409);
      }
      const now = new Date();
      let settlementRecord = {
        ...request,
        ncmReturnCharge: null,
        ncmReplacementCharge: null,
        ncmTotalCharge: null,
      };
      const [returnDetailResult, replacementDetailResult] = await Promise.allSettled([
        fetchOrder(request.ncmReturnOrderId),
        fetchOrder(request.ncmReplacementOrderId),
      ]);
      const returnDetail = returnDetailResult.status === "fulfilled" ? returnDetailResult.value : null;
      const replacementDetail = replacementDetailResult.status === "fulfilled" ? replacementDetailResult.value : null;
      const returnCharge = returnDetail ? extractCharge(returnDetail.data) : null;
      const replacementCharge = replacementDetail ? extractCharge(replacementDetail.data) : null;
      const codAmount = getNcmExchangeCodAmount(request);
      let replacementPaymentStatus = "NOT_REQUIRED";
      if (codAmount.greaterThan(0)) {
        replacementPaymentStatus = replacementDetail ? extractNcmPaymentStatus(replacementDetail.data) : null;
      }
      const paymentStatusSyncedAt = new Date();
      if (codAmount.greaterThan(0) && replacementPaymentStatus !== "COMPLETED") {
        throw fail(
          "NCM has not confirmed COD payment for the replacement waybill. Reconcile the NCM payment status before completing the exchange.",
          "NCM_EXCHANGE_COD_PAYMENT_NOT_CONFIRMED",
          409,
        );
      }
      const totalCharge = returnCharge !== null && replacementCharge !== null
        ? Number((returnCharge + replacementCharge).toFixed(2))
        : null;
      if (returnCharge !== null && replacementCharge !== null && totalCharge !== null) {
        settlementRecord = await tx.orderExchangeRequest.update({
          where: { id: request.id },
          data: {
            ncmReturnCharge: returnCharge,
            ncmReplacementCharge: replacementCharge,
            ncmTotalCharge: totalCharge,
            ncmChargeSource: "NCM_ORDER_DETAIL",
            ncmPaymentStatus: replacementPaymentStatus,
            ncmPaymentStatusSyncedAt: paymentStatusSyncedAt,
          },
        });
      } else {
        settlementRecord = await tx.orderExchangeRequest.update({
          where: { id: request.id },
          data: {
            ncmReturnCharge: null,
            ncmReplacementCharge: null,
            ncmTotalCharge: null,
            ncmChargeSource: "NCM_ORDER_DETAIL_UNAVAILABLE",
            ncmPaymentStatus: replacementPaymentStatus,
            ncmPaymentStatusSyncedAt: paymentStatusSyncedAt,
          },
        });
        settlementRecord = {
          ...settlementRecord,
          ncmChargeSource: "NCM_ORDER_DETAIL_UNAVAILABLE",
          ncmPaymentStatus: replacementPaymentStatus,
          ncmPaymentStatusSyncedAt: paymentStatusSyncedAt,
        };
      }
      const updated = await tx.orderExchangeRequest.update({
        where: { id: request.id },
        data: {
          status: "COMPLETED",
          replacementDeliveredAt: now,
          completedAt: now,
          ncmPaymentStatus: replacementPaymentStatus,
          ncmPaymentStatusSyncedAt: paymentStatusSyncedAt,
        },
      });
      if (codAmount.greaterThan(0)) {
        await postExchangeCod({
          exchangeRequest: updated,
          transactionDate: now,
          client: tx,
        });
      }
      await postExchangeAccounting({ exchangeRequest: updated, client: tx });
      const logisticsPayable = await createLogisticsPayable(tx, settlementRecord, "EXCHANGE");
      if (logisticsPayable) {
        await postLogisticsAccounting({
          operation: "EXCHANGE",
          requestId: updated.id,
          payable: logisticsPayable,
          client: tx,
        });
      }
      await releaseMarketingCardExchangeLock({
        client: tx,
        cardId: request.cardId,
        exchangeRequestId: request.id,
        reason: "EXCHANGE_COMPLETED",
      });
      await addEvent(tx, {
        requestId: request.id,
        type: "DISTRIBUTOR_REPLACEMENT_DELIVERED",
        fromStatus: request.status,
        toStatus: updated.status,
        actorId,
        reason: "Assigned distributor confirmed the NCM replacement was delivered to the customer.",
        metadata: {
          ncmReplacementOrderId: request.ncmReplacementOrderId,
          carrierStatus: request.replacementStatus,
        },
      });
      return updated;
    }
    if (request.replacementDeliveredAt) return request;
    if (request.replacementStatus !== "DISPATCHED" || !request.replacementStockConsumedAt) {
      throw fail("Dispatch the replacement before marking it delivered.", "EXCHANGE_REPLACEMENT_NOT_DISPATCHED", 409);
    }
    const settlementAmount = getExchangeCustomerSettlementAmount(request);
    if (!settlementAmount.isZero()) {
      const eventType = settlementAmount.isPositive()
        ? "EXCHANGE_UPGRADE_COLLECTION"
        : "EXCHANGE_DOWNGRADE_REFUND";
      const paymentEvidence = await tx.distributorCashEvent.findFirst({
        where: {
          orderExchangeRequestId: request.id,
          distributorId,
          eventType,
          status: { in: ["VERIFIED", "POSTED"] },
        },
        select: { amount: true },
      });
      if (!paymentEvidence || !new Prisma.Decimal(String(paymentEvidence.amount)).equals(settlementAmount.abs())) {
        throw fail(
          "Admin must verify exact-amount exchange collection or refund evidence, including the customer exchange charge, before you can mark the replacement delivered.",
          "EXCHANGE_PAYMENT_NOT_VERIFIED",
          409,
        );
      }
    }
    const handoffVerification = await verifyDeliveryOtp({
      tx,
      exchangeRequest: request,
      distributorId,
      code: deliveryOtpCode,
    });
    if (handoffVerification.error) throw handoffVerification.error;
    const now = new Date();
    const isDistributorExchange = request.deliveryRoute === "DISTRIBUTOR";
    const updated = await tx.orderExchangeRequest.update({
      where: { id: request.id },
      data: {
        status: isDistributorExchange ? "IN_PROGRESS" : "COMPLETED",
        replacementStatus: "DELIVERED",
        replacementDeliveredAt: now,
        ...(!isDistributorExchange ? { completedAt: now } : {}),
      },
    });
    if (isDistributorExchange) {
      await addEvent(tx, {
        requestId: request.id,
        type: "DISTRIBUTOR_REPLACEMENT_DELIVERED",
        fromStatus: request.status,
        toStatus: updated.status,
        actorId,
        reason: "Replacement delivered to the customer by the distributor; original-item return is pending.",
        metadata: {
          replacementItems: parseArray(request.replacementItems),
          customerHandoffOtpVerified: true,
        },
      });
      return updated;
    }
    if (request.returnItemHoldAt) {
      const inspection = await tx.orderExchangeEvent.findFirst({
        where: { exchangeRequestId: request.id, eventType: "DISTRIBUTOR_RETURN_INSPECTED" },
        orderBy: { occurredAt: "desc" },
        select: { metadata: true },
      });
      await restockExchangeItemsFromHold({
        tx,
        request,
        items: inspection?.metadata?.inspectedItems || [],
        actorId,
        actorRole: "DISTRIBUTOR",
        purpose: "EXCHANGE_COMPLETED",
      });
    }
    await releaseMarketingCardExchangeLock({
      client: tx,
      cardId: request.cardId,
      exchangeRequestId: request.id,
      reason: "EXCHANGE_COMPLETED",
    });
    await postExchangeAccounting({ exchangeRequest: updated, client: tx });
    if (updated.deliveryRoute === "DISTRIBUTOR" && Number(updated.logisticsSettlementAmount || 0) > 0) {
      const assignment = await tx.orderAssignment.findFirst({
        where: { orderId: updated.orderId, distributorId },
        select: { id: true },
      });
      if (!assignment) {
        throw fail("The distributor order assignment is missing for this completed exchange.", "EXCHANGE_ASSIGNMENT_MISSING", 409);
      }
      const distributor = await tx.distributor.findUnique({
        where: { id: distributorId },
        select: { id: true, name: true },
      });
      if (!distributor) throw fail("Distributor profile not found while recording the exchange service charge.", "DISTRIBUTOR_NOT_FOUND", 404);
      await accrueServiceCharge({
        distributorId,
        distributorName: distributor.name,
        assignmentId: assignment.id,
        orderId: updated.orderId,
        sourceId: updated.id,
        serviceType: "EXCHANGE",
        chargeAmount: updated.logisticsSettlementAmount,
        effectiveAt: now,
        client: tx,
      });
    }
    await addEvent(tx, {
      requestId: request.id,
      type: "DISTRIBUTOR_REPLACEMENT_DELIVERED",
      fromStatus: request.status,
      toStatus: updated.status,
      actorId,
      reason: "Replacement delivered to the customer by the distributor.",
      metadata: {
        replacementItems: parseArray(request.replacementItems),
        customerHandoffOtpVerified: true,
      },
    });
    return updated;
  }, { isolationLevel: "Serializable" });
  return record;
};
