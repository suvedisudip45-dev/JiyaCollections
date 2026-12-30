import { createHash } from "node:crypto";
import { prisma } from "../config/db.js";
import { resolveOrderLineFinancialValues } from "./orderLinePricingService.js";
import {
  createCustomerReturnRequest,
  getAdminCustomerReturnOrderDetails,
} from "./customerReturnWorkflowService.js";
import { createCustomerExchangeRequest } from "./orderExchangeService.js";

const fail = (message, code, status = 400) => Object.assign(new Error(message), { code, status });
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

const canonicalItems = (items) => items.map((item) => ({
  productId: String(item.productId || ""),
  size: String(item.size || ""),
  color: String(item.color || ""),
  quantity: Number(item.quantity),
})).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

const childRequestKey = (requestType, requestKey, orderId) => (
  `${requestType === "RETURN" ? "MHR" : "MHE"}_${createHash("sha256")
    .update(`${requestKey}\0${orderId}`)
    .digest("hex")}`
);

const getOrderAddress = (order) => (
  order?.address && typeof order.address === "object" && !Array.isArray(order.address)
    ? order.address
    : {}
);

const getCustomerNameForOrder = (order) => [
  getOrderAddress(order).firstName,
  getOrderAddress(order).lastName,
].map((part) => String(part || "").trim()).filter(Boolean).join(" ");

const getCustomerPhoneForOrder = (order) => String(getOrderAddress(order).phone || "").trim();

const hashGroupRequest = ({ checkoutGroupId, requestType, reason, reasonCode, reasonDetails, shipments, evidenceFingerprints = [] }) => (
  createHash("sha256").update(JSON.stringify({
    checkoutGroupId,
    requestType,
    reason,
    reasonCode,
    reasonDetails,
    evidenceFingerprints,
    shipments: shipments.map((shipment) => ({
      orderId: shipment.orderId,
      items: canonicalItems(shipment.items),
      ...(requestType === "EXCHANGE" ? { replacementItems: canonicalItems(shipment.replacementItems) } : {}),
    })),
  })).digest("hex")
);

const validateShipments = (shipments, requestType) => {
  if (!Array.isArray(shipments) || shipments.length < 2 || shipments.length > 50) {
    throw fail("Select items from at least two delivered hub orders.", "MULTI_HUB_SELECTION_REQUIRED");
  }
  const seenOrderIds = new Set();
  return shipments.map((shipment) => {
    const orderId = String(shipment?.orderId || "").trim();
    const items = shipment?.items;
    const replacementItems = shipment?.replacementItems;
    if (!orderId || seenOrderIds.has(orderId) || !Array.isArray(items) || !items.length || items.length > 100) {
      throw fail("Each selected hub order must have a unique ID and at least one valid item.", "INVALID_MULTI_HUB_SELECTION");
    }
    seenOrderIds.add(orderId);
    if (requestType === "EXCHANGE" && replacementItems !== undefined &&
      (!Array.isArray(replacementItems) || replacementItems.length > 100)) {
      throw fail("Replacement item selections are invalid.", "INVALID_MULTI_HUB_SELECTION");
    }
    return {
      orderId,
      items,
      ...(requestType === "EXCHANGE" ? { replacementItems: replacementItems || [] } : {}),
    };
  }).sort((left, right) => left.orderId.localeCompare(right.orderId));
};

const loadCheckoutGroup = async ({ client, orderId, customerId }) => {
  const anchor = await client.order.findFirst({
    where: {
      id: String(orderId || "").trim(),
      ...(customerId ? { userId: customerId } : {}),
    },
    select: { id: true, checkoutGroupId: true, userId: true },
  });
  if (!anchor) throw fail("Order not found.", "ORDER_NOT_FOUND", 404);
  if (!anchor.checkoutGroupId) {
    throw fail("This order is not part of a multi-hub checkout.", "CHECKOUT_GROUP_REQUIRED", 409);
  }
  const orders = await client.order.findMany({
    where: { userId: anchor.userId, checkoutGroupId: anchor.checkoutGroupId },
    include: {
      deliveryOrder: {
        select: {
          id: true,
          ncmOrderId: true,
          state: true,
          ncmStatus: true,
          deliveredAt: true,
          distributorId: true,
        },
      },
    },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  if (orders.length < 2 || !orders.some((order) => order.id === anchor.id)) {
    throw fail("The multi-hub checkout group is incomplete.", "CHECKOUT_GROUP_INVALID", 409);
  }
  const assignments = await client.orderAssignment.findMany({
    where: { orderId: { in: orders.map((order) => order.id) } },
    select: {
      orderId: true,
      distributorId: true,
      deliveryType: true,
      status: true,
      deliveredAt: true,
      distributor: { select: { id: true, name: true } },
    },
  });
  const assignmentByOrderId = new Map(assignments.map((assignment) => [assignment.orderId, assignment]));
  const missingWindowProductIds = [...new Set(orders.flatMap((order) =>
    parseArray(order.items)
      .filter((item) => item.returnExchangeWindowDays === undefined || item.returnExchangeWindowDays === null)
      .map((item) => String(item.productId || item._id || item.id || ""))
      .filter(Boolean),
  ))];
  const products = missingWindowProductIds.length
    ? await client.product.findMany({
      where: { id: { in: missingWindowProductIds } },
      select: { id: true, returnExchangeWindowDays: true },
    })
    : [];
  const returnWindowByProductId = new Map(products.map((product) => [
    product.id,
    product.returnExchangeWindowDays,
  ]));
  return {
    checkoutGroupId: anchor.checkoutGroupId,
    userId: anchor.userId,
    orders: orders.map((order) => {
      const assignment = assignmentByOrderId.get(order.id) || null;
      const items = parseArray(order.items).map((item) => ({
        ...item,
        ...(item.returnExchangeWindowDays === undefined || item.returnExchangeWindowDays === null
          ? { returnExchangeWindowDays: returnWindowByProductId.get(String(item.productId || item._id || item.id || "")) }
          : {}),
      }));
      return {
        ...order,
        date: Number(order.date),
        items: resolveOrderLineFinancialValues({ ...order, items }),
        assignedDistributorId: order.distributorId || assignment?.distributorId || null,
        distributorAssignment: assignment ? {
          distributorId: assignment.distributorId,
          status: assignment.status,
          distributor: assignment.distributor,
        } : null,
        distributorDelivery: assignment?.deliveryType?.toUpperCase() === "SELF_DELIVERY"
          ? {
            deliveryType: "SELF_DELIVERY",
            status: assignment.status,
            deliveredAt: assignment.deliveredAt,
            distributor: assignment.distributor,
          }
          : null,
      };
    }),
  };
};

const loadExistingRequestResult = async ({ client, requestKey, customerId, checkoutGroupId, requestType, requestHash }) => {
  const existing = await client.checkoutReturnExchangeRequest.findUnique({ where: { requestKey } });
  if (!existing) return null;
  if (
    existing.userId !== customerId ||
    existing.checkoutGroupId !== checkoutGroupId ||
    existing.requestType !== requestType ||
    existing.requestHash !== requestHash
  ) {
    throw fail("This checkout request key was already used for different details.", "IDEMPOTENCY_KEY_CONFLICT", 409);
  }
  const cases = requestType === "RETURN"
    ? await client.customerReturn.findMany({ where: { checkoutRequestId: existing.id }, orderBy: { createdAt: "asc" } })
    : await client.orderExchangeRequest.findMany({ where: { checkoutRequestId: existing.id }, orderBy: { createdAt: "asc" } });
  return { checkoutRequest: existing, cases, duplicate: true };
};

export const getCustomerCheckoutGroupOrders = async ({ orderId, customerId, client = prisma }) => {
  if (!orderId || !customerId) throw fail("An order and authenticated customer are required.", "INVALID_CHECKOUT_GROUP");
  return loadCheckoutGroup({ client, orderId, customerId });
};

export const getAdminCheckoutGroupOrders = async ({ orderId, client = prisma }) => {
  const identifier = String(orderId || "").trim();
  if (!identifier) throw fail("An order is required.", "INVALID_CHECKOUT_GROUP");
  const anchor = await client.order.findFirst({
    where: { OR: [{ id: identifier }, { orderReference: identifier }] },
    select: { id: true, userId: true, checkoutGroupId: true },
  });
  if (!anchor) throw fail("Order not found.", "ORDER_NOT_FOUND", 404);

  const groupOrders = anchor.checkoutGroupId
    ? await client.order.findMany({
      where: { checkoutGroupId: anchor.checkoutGroupId, userId: anchor.userId },
      include: {
        deliveryOrder: {
          select: { ncmOrderId: true, state: true, deliveredAt: true, distributorId: true },
        },
      },
      orderBy: [{ date: "asc" }, { id: "asc" }],
    })
    : await client.order.findMany({
      where: { id: anchor.id },
      include: {
        deliveryOrder: {
          select: { ncmOrderId: true, state: true, deliveredAt: true, distributorId: true },
        },
      },
    });
  if (!groupOrders.length || !groupOrders.some((order) => order.id === anchor.id) ||
    (anchor.checkoutGroupId && groupOrders.length < 2)) {
    throw fail("The checkout group is incomplete.", "CHECKOUT_GROUP_INVALID", 409);
  }

  const assignments = await client.orderAssignment.findMany({
    where: { orderId: { in: groupOrders.map((order) => order.id) } },
    select: {
      orderId: true,
      distributorId: true,
      deliveryType: true,
      status: true,
      deliveredAt: true,
      distributor: { select: { id: true, name: true } },
    },
  });
  const assignmentByOrderId = new Map(assignments.map((assignment) => [assignment.orderId, assignment]));
  const details = await Promise.all(groupOrders.map(async (groupOrder) => {
    try {
      return await getAdminCustomerReturnOrderDetails(groupOrder.id, { client });
    } catch (error) {
      if (!["ORDER_NOT_DELIVERED", "RETURN_ROUTE_UNAVAILABLE", "NCM_ORDER_ID_MISSING"].includes(error.code)) {
        throw error;
      }
      return {
        order: {
          id: groupOrder.id,
          orderReference: groupOrder.orderReference,
          status: groupOrder.status,
          checkoutGroupId: groupOrder.checkoutGroupId || null,
          deliveryOrder: groupOrder.deliveryOrder,
          eligibilityCode: error.code,
          eligibilityMessage: error.message,
        },
        items: [],
      };
    }
  }));

  return {
    checkoutGroupId: anchor.checkoutGroupId || null,
    orders: details.map((detail) => {
      const assignment = assignmentByOrderId.get(detail.order.id) || null;
      const groupOrder = groupOrders.find((order) => order.id === detail.order.id);
      return {
        ...detail,
        order: {
          ...detail.order,
          checkoutGroupId: anchor.checkoutGroupId || null,
          deliveryOrder: groupOrder?.deliveryOrder || detail.order.deliveryOrder || null,
          deliveryRoute: groupOrder?.deliveryOrder?.ncmOrderId ||
            assignment?.deliveryType?.toUpperCase() === "NCM"
            ? "NCM"
            : assignment?.deliveryType
              ? "DISTRIBUTOR"
              : detail.order.deliveryRoute || null,
          distributorId: groupOrder?.deliveryOrder?.distributorId || assignment?.distributorId || null,
          assignedDistributorId: groupOrder?.deliveryOrder?.distributorId || assignment?.distributorId || null,
          assignedDistributor: assignment?.distributor || null,
          distributorAssignment: assignment ? {
            distributorId: assignment.distributorId,
            deliveryType: assignment.deliveryType,
            status: assignment.status,
            deliveredAt: assignment.deliveredAt,
            distributor: assignment.distributor,
          } : null,
          distributorDelivery: assignment?.deliveryType?.toUpperCase() === "SELF_DELIVERY"
            ? {
              deliveryType: "SELF_DELIVERY",
              status: assignment.status,
              deliveredAt: assignment.deliveredAt,
              distributor: assignment.distributor,
            }
            : null,
        },
      };
    }),
  };
};

const createMultiHubRequest = async ({
  requestType,
  customerId,
  adminId,
  actorRole = "CUSTOMER",
  orderId,
  requestKey,
  reason,
  reasonCode,
  reasonDetails,
  evidence = [],
  shipments: rawShipments,
  client = prisma,
  requestCreators = {
    returnCase: createCustomerReturnRequest,
    exchangeCase: createCustomerExchangeRequest,
  },
}) => {
  const isAdminRequest = actorRole === "ADMIN";
  const key = String(requestKey || "").trim();
  const normalizedReason = String(reason || "").trim();
  const normalizedReasonCode = String(reasonCode || "").trim().toUpperCase();
  const normalizedReasonDetails = String(reasonDetails || "").trim();
  if ((!customerId && !isAdminRequest) || (isAdminRequest && !adminId) || !orderId || !key || key.length > 128) {
    throw fail("A checkout order, request key, and authenticated requester are required.", "INVALID_MULTI_HUB_REQUEST");
  }
  if (requestType === "RETURN" && (!normalizedReason || normalizedReason.length > 2000)) {
    throw fail("A valid return reason is required.", "INVALID_MULTI_HUB_REQUEST");
  }
  if (requestType === "EXCHANGE" && (!normalizedReasonCode || normalizedReasonCode.length > 64 || normalizedReasonDetails.length > 1000)) {
    throw fail("A valid exchange reason is required.", "INVALID_MULTI_HUB_REQUEST");
  }
  const shipments = validateShipments(rawShipments, requestType);

  try {
    return await client.$transaction(async (tx) => {
      const group = await loadCheckoutGroup({
        client: tx,
        orderId,
        customerId: isAdminRequest ? null : customerId,
      });
      const selectedOrderIds = new Set(shipments.map(({ orderId: selectedOrderId }) => selectedOrderId));
      if (selectedOrderIds.size !== shipments.length ||
        shipments.some(({ orderId: selectedOrderId }) => !group.orders.some((order) => order.id === selectedOrderId))) {
        throw fail("Every selected item must belong to this checkout group.", "CHECKOUT_GROUP_ORDER_MISMATCH", 409);
      }
      const requestHash = hashGroupRequest({
        checkoutGroupId: group.checkoutGroupId,
        requestType,
        reason: normalizedReason,
        reasonCode: normalizedReasonCode,
        reasonDetails: normalizedReasonDetails,
        shipments,
        evidenceFingerprints: evidence.map((image) => image.sha256).sort(),
      });

      const duplicate = await loadExistingRequestResult({
        client: tx,
        requestKey: key,
        customerId: group.userId,
        checkoutGroupId: group.checkoutGroupId,
        requestType,
        requestHash,
      });
      if (duplicate) return duplicate;

      const checkoutRequest = await tx.checkoutReturnExchangeRequest.create({
        data: {
          checkoutGroupId: group.checkoutGroupId,
          userId: group.userId,
          requestKey: key,
          requestHash,
          requestType,
        },
      });
      const cases = [];
      for (const shipment of shipments) {
        const childKey = childRequestKey(requestType, key, shipment.orderId);
        const result = requestType === "RETURN"
          ? await requestCreators.returnCase({
            orderId: shipment.orderId,
            customerId: group.userId,
            adminId,
            actorRole,
            requestKey: childKey,
            reason: normalizedReason,
            items: shipment.items,
            evidence,
            client: tx,
            checkoutRequestId: checkoutRequest.id,
          })
          : await requestCreators.exchangeCase({
            customerId: group.userId,
            actorRole,
            actorId: adminId,
            orderId: shipment.orderId,
            requestKey: childKey,
            reasonCode: normalizedReasonCode,
            reasonDetails: normalizedReasonDetails,
            items: shipment.items,
            replacementItems: shipment.replacementItems,
            evidence,
            customerName: getCustomerNameForOrder(group.orders.find((order) => order.id === shipment.orderId)),
            customerPhone: getCustomerPhoneForOrder(group.orders.find((order) => order.id === shipment.orderId)),
            client: tx,
            checkoutRequestId: checkoutRequest.id,
          });
        cases.push(requestType === "RETURN" ? result.returnRecord : result.request);
      }
      return { checkoutRequest, cases, duplicate: false };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error.code === "P2034") {
      throw fail("The checkout's return or exchange items changed concurrently. Refresh and try again.", "MULTI_HUB_REQUEST_CONFLICT", 409);
    }
    if (error.code === "P2002") {
      const group = await loadCheckoutGroup({
        client,
        orderId,
        customerId: isAdminRequest ? null : customerId,
      });
      const duplicate = await loadExistingRequestResult({
        client,
        requestKey: key,
        customerId: group.userId,
        checkoutGroupId: group.checkoutGroupId,
        requestType,
        requestHash: hashGroupRequest({
          checkoutGroupId: group.checkoutGroupId,
          requestType,
          reason: normalizedReason,
          reasonCode: normalizedReasonCode,
          reasonDetails: normalizedReasonDetails,
          shipments,
          evidenceFingerprints: evidence.map((image) => image.sha256).sort(),
        }),
      });
      if (duplicate) return duplicate;
    }
    throw error;
  }
};

export const createMultiHubCustomerReturnRequest = (params) => createMultiHubRequest({
  ...params,
  requestType: "RETURN",
});

export const createMultiHubCustomerExchangeRequest = (params) => createMultiHubRequest({
  ...params,
  requestType: "EXCHANGE",
});

export const createMultiHubAdminReturnRequest = (params) => createMultiHubRequest({
  ...params,
  actorRole: "ADMIN",
  requestType: "RETURN",
});

export const createMultiHubAdminExchangeRequest = (params) => createMultiHubRequest({
  ...params,
  actorRole: "ADMIN",
  requestType: "EXCHANGE",
});
