import { randomUUID } from "node:crypto";
import { prisma } from "../config/db.js";
import { recordSystemAudit } from "./auditService.js";
import { createPortalNotificationForProfile } from "./portalNotificationService.js";
import { pricingSnapshotAmounts } from "./checkoutPricingService.js";

const ORDER_CONTROL_SELECT = {
  id: true,
  userId: true,
  items: true,
  amount: true,
  deliveryFee: true,
  locationPricingSnapshot: true,
  address: true,
  status: true,
  paymentMethod: true,
  payment: true,
  date: true,
  checkoutGroupId: true,
  updatedAt: true,
  loyaltyDiscount: true,
  rewardApplied: true,
  fulfillmentStatus: true,
  assignmentId: true,
  orderType: true,
  directOrderType: true,
  distributorId: true,
  manufacturerId: true,
  cancelledAt: true,
  cancellationReason: true,
  assignedGiftId: true,
  giftStatus: true,
  assignedGift: { select: { id: true, name: true, sku: true, priceValue: true } },
  serializedUnitSales: {
    orderBy: { soldAt: "asc" },
    select: {
      id: true,
      soldAt: true,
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
  deliveryOrder: {
    select: {
      id: true,
      state: true,
      deliveryType: true,
      packageVersion: true,
      packageWeight: true,
      packageDescription: true,
      originBranchName: true,
      destinationBranchName: true,
      itemAmount: true,
      customerDeliveryCharge: true,
      ncmDeliveryCharge: true,
      codAmount: true,
      ncmOrderId: true,
      vendorReference: true,
      ncmStatus: true,
      ncmPaymentStatus: true,
      ncmReconciliationRequired: true,
      ncmReconciliationReason: true,
      pickedUpAt: true,
      deliveredAt: true,
      returnedAt: true,
      updatedAt: true,
      events: {
        orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
        take: 30,
        select: {
          id: true,
          source: true,
          eventType: true,
          fromState: true,
          toState: true,
          ncmStatus: true,
          actorId: true,
          occurredAt: true,
        },
      },
    },
  },
  distributorCashEvents: {
    orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
    take: 20,
    select: {
      id: true,
      eventType: true,
      amount: true,
      status: true,
      occurredAt: true,
      accountingDocumentId: true,
      journalEntryId: true,
    },
  },
  adminPriceAdjustments: {
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 50,
    select: {
      id: true,
      kind: true,
      amount: true,
      reason: true,
      previousTotal: true,
      adjustedTotal: true,
      createdBy: true,
      createdAt: true,
    },
  },
  adminPaymentReceipts: {
    orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
    take: 50,
    select: {
      id: true,
      amount: true,
      receiptType: true,
      tenderMethod: true,
      externalPaymentReference: true,
      financialAccountId: true,
      cashTransactionId: true,
      journalEntryId: true,
      receivedByAccountId: true,
      receivedAt: true,
      appliedAt: true,
      applications: {
        orderBy: [{ appliedAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          amount: true,
          journalEntryId: true,
          accountingDocumentId: true,
          appliedAt: true,
        },
      },
    },
  },
};

const serializeOrder = (order) => ({
  ...order,
  amount: Number(pricingSnapshotAmounts(order).finalPayableTotal),
  date: Number(order.date),
  items: Array.isArray(order.items) ? order.items : [],
  address: order.address && typeof order.address === "object" ? order.address : {},
});

const parseAddress = (value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const addressFieldLimits = {
  firstName: 100,
  lastName: 100,
  phone: 40,
  street: 500,
  landmark: 250,
  city: 120,
  district: 120,
  state: 120,
  zipcode: 20,
  deliveryInstruction: 500,
  ncmBranch: 120,
};

const normalizeAddressUpdate = (currentValue, submitted) => {
  if (!submitted || typeof submitted !== "object" || Array.isArray(submitted)) {
    throw Object.assign(new Error("A delivery address is required."), { code: "INVALID_ORDER_ADDRESS", statusCode: 400 });
  }
  const current = parseAddress(currentValue);
  const normalized = {};
  for (const [field, maxLength] of Object.entries(addressFieldLimits)) {
    const value = submitted[field] == null ? "" : String(submitted[field]).trim();
    if (value.length > maxLength) {
      throw Object.assign(new Error(`${field} must be ${maxLength} characters or fewer.`), { code: "INVALID_ORDER_ADDRESS", statusCode: 400 });
    }
    normalized[field] = value;
  }
  const province = normalized.state || String(submitted.province || "").trim();
  if (!normalized.firstName || !normalized.phone || !normalized.street || !normalized.city || !normalized.district || !province) {
    throw Object.assign(new Error("Customer name, phone, street address, city, district, and province are required."), {
      code: "INVALID_ORDER_ADDRESS",
      statusCode: 400,
    });
  }
  if (province.length > addressFieldLimits.state) {
    throw Object.assign(new Error("Province must be 120 characters or fewer."), { code: "INVALID_ORDER_ADDRESS", statusCode: 400 });
  }
  return {
    ...current,
    ...normalized,
    address: normalized.street,
    street: normalized.street,
    deliveryInstructions: normalized.deliveryInstruction,
    state: province,
    province,
  };
};

const carrierHandoffStates = new Set([
  "NCM_SUBMISSION_STARTED",
  "NCM_CREATED",
  "PICKUP_CONFIRMED",
  "IN_TRANSIT",
  "ARRIVED_AT_DESTINATION",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "RETURN_REQUESTED",
]);

export const updateAdminOrderAddress = async ({
  orderId,
  address,
  reason,
  actorId,
  actorRole = "ADMIN",
  requestContext = {},
  client = prisma,
} = {}) => {
  const normalizedReason = String(reason || "").trim();
  if (!orderId || !actorId || normalizedReason.length < 10 || normalizedReason.length > 500) {
    throw Object.assign(new Error("Order, administrator, and a reason between 10 and 500 characters are required."), {
      code: "INVALID_ORDER_ADDRESS_UPDATE",
      statusCode: 400,
    });
  }

  return client.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        orderType: true,
        status: true,
        fulfillmentStatus: true,
        address: true,
        updatedAt: true,
        deliveryOrder: { select: { id: true, state: true, ncmOrderId: true } },
      },
    });
    if (!order) throw Object.assign(new Error("Order not found."), { code: "ORDER_NOT_FOUND", statusCode: 404 });
    if (!["ONLINE_STORE", "ADMIN_DIRECT"].includes(String(order.orderType || "").toUpperCase())) {
      throw Object.assign(new Error("Only customer orders can have their delivery address changed here."), {
        code: "ORDER_NOT_ADDRESS_EDITABLE",
        statusCode: 409,
      });
    }
    if (["cancelled", "delivered", "returned"].includes(String(order.status || "").toLowerCase())) {
      throw Object.assign(new Error("A cancelled, delivered, or returned order cannot be rerouted."), {
        code: "ORDER_ADDRESS_UPDATE_LOCKED",
        statusCode: 409,
      });
    }

    const delivery = order.deliveryOrder;
    if (delivery?.ncmOrderId != null) {
      throw Object.assign(new Error("This order is already with NCM. Use the NCM delivery redirect action so the carrier and local address stay synchronized."), {
        code: "NCM_REDIRECT_REQUIRED",
        statusCode: 409,
      });
    }
    const [submissionAttempt, assignment] = await Promise.all([
      delivery
        ? tx.ncmRequestAttempt.findFirst({
            where: {
              deliveryOrderId: delivery.id,
              OR: [
                { result: { in: ["STARTED", "UNKNOWN", "SUCCESS"] } },
                { result: "FAILED", OR: [{ httpStatus: null }, { httpStatus: { gte: 500 } }] },
              ],
            },
            select: { id: true },
          })
        : Promise.resolve(null),
      tx.orderAssignment.findUnique({
        where: { orderId },
        select: { id: true, status: true, deliveryType: true, dispatchedAt: true, distributorId: true },
      }),
    ]);
    if (submissionAttempt || carrierHandoffStates.has(String(delivery?.state || "").toUpperCase())) {
      throw Object.assign(new Error("NCM submission may have reached the carrier. Reconcile the delivery before changing its destination."), {
        code: "NCM_SUBMISSION_RECONCILIATION_REQUIRED",
        statusCode: 409,
      });
    }

    const nextAddress = normalizeAddressUpdate(order.address, address);
    const previousAddress = parseAddress(order.address);
    const changedFields = ["firstName", "lastName", "phone", "street", "landmark", "city", "district", "state", "zipcode", "deliveryInstruction", "ncmBranch"]
      .filter((field) => {
        const previousValue = previousAddress[field] ??
          (field === "street" ? previousAddress.address : field === "state" ? previousAddress.province : undefined) ??
          "";
        return String(previousValue) !== String(nextAddress[field] ?? "");
      });
    const changed = await tx.order.updateMany({
      where: {
        id: order.id,
        status: order.status,
        ...(order.updatedAt ? { updatedAt: order.updatedAt } : {}),
      },
      data: { address: nextAddress },
    });
    if (changed.count !== 1) {
      throw Object.assign(new Error("The order changed while its address was being updated. Refresh and retry."), {
        code: "ORDER_ADDRESS_UPDATE_CONFLICT",
        statusCode: 409,
      });
    }

    const rerouteAfterDispatch = Boolean(
      assignment?.dispatchedAt ||
      ["dispatched", "on_the_way", "out_for_delivery", "customer_not_found", "undelivered"].includes(
        String(assignment?.status || "").toLowerCase(),
      ),
    );
    if (rerouteAfterDispatch && assignment?.id) {
      const activeStops = await tx.deliveryManifestStop.findMany({
        where: {
          orderId: order.id,
          assignmentId: assignment.id,
          status: { in: ["PENDING", "IN_TRANSIT"] },
          manifest: { status: { in: ["ASSIGNED", "IN_TRANSIT"] } },
        },
        select: { id: true, status: true },
      });
      for (const stop of activeStops) {
        const stopUpdated = await tx.deliveryManifestStop.updateMany({
          where: { id: stop.id, status: stop.status },
          data: {
            recipientNameSnapshot: [nextAddress.firstName, nextAddress.lastName].filter(Boolean).join(" "),
            addressSnapshot: nextAddress,
          },
        });
        if (stopUpdated.count !== 1) {
          throw Object.assign(new Error("The active delivery route changed while the destination was updated. Refresh and retry."), {
            code: "ORDER_ADDRESS_UPDATE_CONFLICT",
            statusCode: 409,
          });
        }
      }
    }
    await recordSystemAudit({
      actorId,
      actorRole,
      portalSource: "ADMIN",
      ...requestContext,
    }, {
      action: rerouteAfterDispatch ? "ORDER_ADMIN_REROUTED_AFTER_DISPATCH" : "ORDER_ADMIN_UPDATED_DELIVERY_ADDRESS",
      entityType: "Order",
      entityId: order.id,
      beforeState: { changedFields: [] },
      afterState: { changedFields, rerouteAfterDispatch, reason: normalizedReason },
    }, { client: tx });

    if (assignment?.distributorId) {
      await createPortalNotificationForProfile(tx, {
        profileType: "distributor",
        profileId: assignment.distributorId,
        recipientRole: "DISTRIBUTOR",
        category: "ORDER_ADDRESS_UPDATED",
        title: "Customer delivery address changed",
        message: `Admin updated the delivery destination for order ${order.id}. Review the new address before dispatch or delivery.`,
        href: `/orders/${encodeURIComponent(order.id)}`,
        entityType: "Order",
        entityId: order.id,
        dedupeKey: `ORDER_ADDRESS_UPDATED:${order.id}:${randomUUID()}`,
      });
    }

    return { success: true, rerouteAfterDispatch };
  }, { isolationLevel: "Serializable" });
};

export const getAdminOrderControlDetails = async (orderId, { client = prisma } = {}) => {
  const order = await client.order.findUnique({
    where: { id: orderId },
    select: ORDER_CONTROL_SELECT,
  });
  if (!order) return null;

  const [audit, checkoutShipments, ncmAttempts] = await Promise.all([
    client.systemAuditLog.findMany({
      where: { entityType: "Order", entityId: orderId, status: "SUCCESS" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 50,
      select: {
        id: true,
        actorId: true,
        actorRole: true,
        action: true,
        beforeState: true,
        afterState: true,
        createdAt: true,
        correlationId: true,
      },
    }),
    order.checkoutGroupId
      ? client.order.findMany({
          where: { checkoutGroupId: order.checkoutGroupId },
          orderBy: [{ date: "asc" }, { id: "asc" }],
          take: 50,
          select: {
            id: true,
            amount: true,
            deliveryFee: true,
            status: true,
            fulfillmentStatus: true,
            payment: true,
            deliveryOrder: { select: { state: true, ncmOrderId: true, ncmStatus: true } },
          },
        })
      : Promise.resolve([]),
    order.deliveryOrder
      ? client.ncmRequestAttempt.findMany({
          where: { deliveryOrderId: order.deliveryOrder.id },
          orderBy: [{ startedAt: "desc" }, { id: "desc" }],
          take: 10,
          select: {
            id: true,
            operation: true,
            attemptNumber: true,
            httpStatus: true,
            result: true,
            errorCode: true,
            startedAt: true,
            finishedAt: true,
          },
        })
      : Promise.resolve([]),
  ]);
  const shipmentOrderIds = checkoutShipments.length ? checkoutShipments.map(({ id }) => id) : [orderId];
  const assignments = await client.orderAssignment.findMany({
    where: { orderId: { in: shipmentOrderIds } },
    select: {
      id: true,
      orderId: true,
      distributorId: true,
      manufacturerId: true,
      deliveryType: true,
      status: true,
      notes: true,
      assignedAt: true,
      acceptedAt: true,
      dispatchedAt: true,
      onTheWayAt: true,
      manufacturingAt: true,
      qualityCheckAt: true,
      packedAt: true,
      readyAt: true,
      pickedUpAt: true,
      deliveredAt: true,
      returnedAt: true,
      rejectionReason: true,
      paperBillRequested: true,
      billMedium: true,
      paperBillStatus: true,
      paperBillDocumentType: true,
      paperBillNumber: true,
      paperBillIssuedAt: true,
      paperBillVoidedAt: true,
      paperBillVoidReason: true,
      paperBillAdjustedAt: true,
      paperBillAdjustmentReason: true,
      distributor: { select: { id: true, name: true, province: true, district: true, phone: true } },
      manufacturer: { select: { id: true, name: true, city: true, phone: true } },
    },
  });
  const assignmentByOrderId = new Map(assignments.map((entry) => [entry.orderId, entry]));
  const assignment = assignmentByOrderId.get(orderId) || null;

  return {
    order: { ...serializeOrder(order), orderAssignment: assignment },
    checkoutShipments: checkoutShipments.map((shipment) => {
      const shipmentAssignment = assignmentByOrderId.get(shipment.id) || null;
      return {
        ...shipment,
        currentShipment: shipment.id === order.id,
        orderAssignment: shipmentAssignment
          ? {
              id: shipmentAssignment.id,
              status: shipmentAssignment.status,
              deliveryType: shipmentAssignment.deliveryType,
              distributor: shipmentAssignment.distributor,
            }
          : null,
        distributor: shipmentAssignment?.distributor || null,
      };
    }),
    deliveryAttempts: ncmAttempts,
    audit,
  };
};
