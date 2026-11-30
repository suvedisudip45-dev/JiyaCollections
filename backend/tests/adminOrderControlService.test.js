import assert from "node:assert/strict";
import test from "node:test";
import {
  getAdminOrderControlDetails,
  updateAdminOrderAddress,
} from "../services/adminOrderControlService.js";

const createClient = ({ order = null } = {}) => {
  const calls = {};
  const client = {
    order: {
      findUnique: async (args) => {
        calls.order = args;
        return order;
      },
      findMany: async (args) => {
        calls.shipments = args;
        return [
          { id: "order-1", amount: 150, deliveryFee: 10, status: "Order Placed", fulfillmentStatus: "assigned", payment: false, deliveryOrder: null },
          { id: "order-2", amount: 250, deliveryFee: 10, status: "Shipped", fulfillmentStatus: "in_transit", payment: false, deliveryOrder: { state: "IN_TRANSIT", ncmOrderId: 77, ncmStatus: "Moving" } },
        ];
      },
    },
    orderAssignment: {
      findMany: async (args) => {
        calls.assignments = args;
        return [
          {
            id: "assignment-1",
            orderId: "order-1",
            status: "assigned",
            deliveryType: "NCM",
            paperBillRequested: true,
            paperBillStatus: "ISSUED",
            paperBillDocumentType: "VAT_TAX_INVOICE",
            paperBillNumber: "VAT-001",
            paperBillIssuedAt: new Date("2026-10-10T10:00:00Z"),
            paperBillVoidedAt: null,
            paperBillVoidReason: null,
            paperBillAdjustedAt: null,
            paperBillAdjustmentReason: null,
            distributor: { id: "hub-1", name: "Hub One" },
          },
          { id: "assignment-2", orderId: "order-2", status: "in_transit", deliveryType: "NCM", distributor: { id: "hub-2", name: "Hub Two" } },
        ];
      },
    },
    systemAuditLog: {
      findMany: async (args) => {
        calls.audit = args;
        return [{ id: "audit-1", action: "ORDER_ADMIN_ASSIGNED_DISTRIBUTOR", actorRole: "ADMIN" }];
      },
    },
    ncmRequestAttempt: {
      findMany: async (args) => {
        calls.attempts = args;
        return [{ id: "attempt-1", result: "UNKNOWN" }];
      },
    },
  };
  return { client, calls };
};

test("Admin order control details return bounded operational history and all checkout shipments", async () => {
  const order = {
    id: "order-1",
    userId: "customer-1",
    items: [{ productId: "product-1", quantity: 1 }],
    amount: 150,
    deliveryFee: 10,
    address: { district: "Kathmandu" },
    status: "Order Placed",
    paymentMethod: "COD",
    payment: false,
    date: 1760000000000n,
    checkoutGroupId: "checkout-1",
    updatedAt: new Date("2026-10-28T00:00:00Z"),
    orderAssignment: undefined,
    deliveryOrder: { id: "delivery-1", events: [{ id: "event-1", eventType: "NCM_CREATED" }] },
    distributorCashEvents: [],
  };
  const { client, calls } = createClient({ order });
  client.order.findUnique = async (args) => {
    calls.order = args;
    return order;
  };

  const result = await getAdminOrderControlDetails("order-1", { client });

  assert.equal(result.order.id, "order-1");
  assert.equal(result.order.date, 1760000000000);
  assert.equal(result.checkoutShipments.length, 2);
  assert.equal(result.checkoutShipments[0].currentShipment, true);
  assert.equal(result.checkoutShipments[0].distributor.name, "Hub One");
  assert.equal(result.checkoutShipments[1].distributor.name, "Hub Two");
  assert.equal(result.order.orderAssignment.paperBillDocumentType, "VAT_TAX_INVOICE");
  assert.equal(result.order.orderAssignment.paperBillNumber, "VAT-001");
  assert.equal(calls.assignments.select.paperBillStatus, true);
  assert.deepEqual(result.deliveryAttempts, [{ id: "attempt-1", result: "UNKNOWN" }]);
  assert.equal(calls.audit.take, 50);
  assert.equal(calls.attempts.take, 10);
  assert.deepEqual(calls.assignments.where.orderId.in, ["order-1", "order-2"]);
  assert.equal(Object.hasOwn(calls.attempts.select, "requestJson"), false);
});

test("Admin order control details return null for a missing order without extra queries", async () => {
  const { client, calls } = createClient();

  const result = await getAdminOrderControlDetails("missing-order", { client });

  assert.equal(result, null);
  assert.equal(calls.audit, undefined);
  assert.equal(calls.attempts, undefined);
});

const createAddressUpdateClient = ({ delivery = null, assignment = null } = {}) => {
  const calls = { audit: [], notifications: [], updates: [], routeStops: [] };
  const order = {
    id: "order-1",
    orderType: "ADMIN_DIRECT",
    status: "Dispatched",
    fulfillmentStatus: "out_for_delivery",
    address: {
      firstName: "Ada",
      lastName: "Lovelace",
      phone: "9800000000",
      street: "Old street",
      source: "Instagram",
      socialUsername: "customer",
      city: "Pokhara",
      district: "Kaski",
      state: "Gandaki Province",
    },
    updatedAt: new Date("2026-10-28T00:00:00Z"),
    deliveryOrder: delivery,
  };
  const tx = {
    order: {
      findUnique: async () => order,
      updateMany: async (args) => {
        calls.updates.push(args);
        return { count: 1 };
      },
    },
    orderAssignment: { findUnique: async () => assignment },
    ncmRequestAttempt: { findFirst: async () => null },
    deliveryManifestStop: {
      findMany: async () => [{ id: "stop-1", status: "IN_TRANSIT" }],
      updateMany: async (args) => {
        calls.routeStops.push(args);
        return { count: 1 };
      },
    },
    systemAuditOutbox: {
      create: async ({ data }) => {
        calls.audit.push(data.event);
        return { id: "audit-1" };
      },
    },
    distributor: { findUnique: async () => ({ accountId: "distributor-account-1" }) },
    portalNotification: {
      createMany: async ({ data }) => {
        calls.notifications.push(...data);
        return { count: data.length };
      },
    },
  };
  const client = {
    $transaction: async (callback, options) => {
      assert.equal(options.isolationLevel, "Serializable");
      return callback(tx);
    },
  };
  return { client, calls };
};

test("Admin can reroute a dispatched self-delivery order and preserve social-order metadata", async () => {
  const { client, calls } = createAddressUpdateClient({
    assignment: {
      id: "assignment-1",
      status: "on_the_way",
      deliveryType: "SELF_DELIVERY",
      dispatchedAt: new Date("2026-10-28T01:00:00Z"),
      distributorId: "hub-1",
    },
  });

  const result = await updateAdminOrderAddress({
    orderId: "order-1",
    actorId: "admin-1",
    reason: "Customer shared a corrected delivery location.",
    address: {
      firstName: "Ada",
      lastName: "Lovelace",
      phone: "9800000001",
      street: "New street",
      landmark: "Blue gate",
      city: "Pokhara",
      district: "Kaski",
      state: "Gandaki Province",
    },
    client,
  });

  assert.equal(result.rerouteAfterDispatch, true);
  assert.equal(calls.updates[0].data.address.street, "New street");
  assert.equal(calls.updates[0].data.address.address, "New street");
  assert.equal(calls.updates[0].data.address.source, "Instagram");
  assert.equal(calls.updates[0].data.address.socialUsername, "customer");
  assert.equal(calls.audit[0].action, "ORDER_ADMIN_REROUTED_AFTER_DISPATCH");
  assert.equal(calls.notifications.length, 1);
  assert.equal(calls.routeStops[0].data.addressSnapshot.street, "New street");
  assert.equal(calls.routeStops[0].data.recipientNameSnapshot, "Ada Lovelace");
});

test("Admin address updates require the existing NCM redirect flow after carrier handoff", async () => {
  const { client, calls } = createAddressUpdateClient({
    delivery: { id: "delivery-1", state: "IN_TRANSIT", ncmOrderId: 77 },
  });

  await assert.rejects(
    updateAdminOrderAddress({
      orderId: "order-1",
      actorId: "admin-1",
      reason: "Customer shared a corrected delivery location.",
      address: {
        firstName: "Ada",
        phone: "9800000001",
        street: "New street",
        city: "Pokhara",
        district: "Kaski",
        state: "Gandaki Province",
      },
      client,
    }),
    { code: "NCM_REDIRECT_REQUIRED", statusCode: 409 },
  );
  assert.equal(calls.updates.length, 0);
});
