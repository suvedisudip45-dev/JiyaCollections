import assert from "node:assert/strict";
import test from "node:test";
import {
  createMultiHubAdminExchangeRequest,
  createMultiHubAdminReturnRequest,
  createMultiHubCustomerExchangeRequest,
  createMultiHubCustomerReturnRequest,
  getAdminCheckoutGroupOrders,
  getCustomerCheckoutGroupOrders,
} from "../services/checkoutReturnExchangeService.js";

const createClient = ({
  selectedOrderIds = ["order-a", "order-b"],
  createParent,
  ownerUserId = "customer-1",
  undeliveredOrderIds = [],
} = {}) => {
  const orders = selectedOrderIds.map((id) => ({
    id,
    orderReference: `${id}-reference`,
    userId: ownerUserId,
    checkoutGroupId: "checkout-group-1",
    date: BigInt(1),
    items: [],
    status: undeliveredOrderIds.includes(id) ? "Processing" : "Delivered",
    deliveryOrder: id === "order-a"
      ? { ncmOrderId: 42, state: "DELIVERED", ncmStatus: "delivered" }
      : null,
  }));
  const state = { parent: null, parentCreates: 0, transactionOptions: null };
  const assignments = [
    {
      orderId: "order-a",
      distributorId: "hub-a",
      deliveryType: "NCM",
      status: undeliveredOrderIds.includes("order-a") ? "PACKED" : "DELIVERED",
      distributor: { id: "hub-a", name: "Hub A" },
    },
    {
      orderId: "order-b",
      distributorId: "hub-b",
      deliveryType: "SELF_DELIVERY",
      status: undeliveredOrderIds.includes("order-b") ? "PACKED" : "DELIVERED",
      deliveredAt: new Date("2026-12-01T00:00:00Z"),
      distributor: { id: "hub-b", name: "Hub B" },
    },
  ];
  const findOrder = ({ where = {} } = {}) => {
    const lookupIds = [where.id, ...(where.OR || []).map((condition) => condition.id || condition.orderReference)].filter(Boolean);
    const found = orders.find((order) => lookupIds.includes(order.id) || lookupIds.includes(order.orderReference));
    if (!found || (where.userId !== undefined && where.userId !== found.userId)) return null;
    return found;
  };
  const tx = {
    order: {
      findFirst: async (args) => findOrder(args),
      findMany: async () => orders,
    },
    orderAssignment: {
      findMany: async () => assignments,
      findUnique: async ({ where }) => assignments.find(({ orderId }) => orderId === where.orderId) || null,
    },
    product: { findMany: async () => [] },
    checkoutReturnExchangeRequest: {
      findUnique: async () => state.parent,
      create: async ({ data }) => {
        state.parentCreates += 1;
        if (createParent) return createParent({ data, state });
        state.parent = { id: "checkout-request-1", ...data };
        return state.parent;
      },
    },
    customerReturn: { findMany: async () => [] },
    orderExchangeRequest: { findMany: async () => [] },
  };
  return {
    tx,
    state,
    client: {
      ...tx,
      $transaction: async (callback, options) => {
        state.transactionOptions = options;
        return callback(tx);
      },
    },
  };
};

test("multi-hub return creates linked, per-order cases in one transaction", async () => {
  const { client, tx, state } = createClient();
  const createdCases = [];
  const result = await createMultiHubCustomerReturnRequest({
    client,
    customerId: "customer-1",
    orderId: "order-a",
    requestKey: "return-group-key",
    reason: "Items do not fit",
    shipments: [
      { orderId: "order-b", items: [{ productId: "shirt-b", quantity: 1 }] },
      { orderId: "order-a", items: [{ productId: "shirt-a", quantity: 1 }] },
    ],
    requestCreators: {
      returnCase: async (input) => {
        assert.equal(input.client, tx);
        assert.equal(input.checkoutRequestId, "checkout-request-1");
        createdCases.push(input);
        return { returnRecord: { id: `return-${input.orderId}`, orderId: input.orderId } };
      },
      exchangeCase: async () => assert.fail("An exchange case must not be created for a return."),
    },
  });

  assert.equal(state.parentCreates, 1);
  assert.equal(state.transactionOptions.isolationLevel, "Serializable");
  assert.equal(result.checkoutRequest.requestType, "RETURN");
  assert.deepEqual(createdCases.map(({ orderId }) => orderId), ["order-a", "order-b"]);
  assert.equal(result.cases.length, 2);
  assert.deepEqual(result.cases.map(({ orderId }) => orderId), ["order-a", "order-b"]);
});

test("multi-hub exchange retains each hub's replacement selection in its child case", async () => {
  const { client, tx } = createClient();
  const createdCases = [];
  const result = await createMultiHubCustomerExchangeRequest({
    client,
    customerId: "customer-1",
    orderId: "order-a",
    requestKey: "exchange-group-key",
    reasonCode: "SIZE_OR_FIT",
    shipments: [
      {
        orderId: "order-b",
        items: [{ productId: "shirt-b", size: "M", quantity: 1 }],
        replacementItems: [{ productId: "shirt-b", size: "L", quantity: 1 }],
      },
      {
        orderId: "order-a",
        items: [{ productId: "jacket-a", size: "M", quantity: 1 }],
        replacementItems: [{ productId: "jacket-a", size: "L", quantity: 1 }],
      },
    ],
    requestCreators: {
      returnCase: async () => assert.fail("A return case must not be created for an exchange."),
      exchangeCase: async (input) => {
        assert.equal(input.client, tx);
        assert.equal(input.checkoutRequestId, "checkout-request-1");
        createdCases.push(input);
        return { request: { id: `exchange-${input.orderId}`, orderId: input.orderId } };
      },
    },
  });

  assert.equal(result.checkoutRequest.requestType, "EXCHANGE");
  assert.deepEqual(createdCases.map(({ orderId }) => orderId), ["order-a", "order-b"]);
  assert.equal(createdCases[0].replacementItems[0].productId, "jacket-a");
  assert.equal(createdCases[1].replacementItems[0].productId, "shirt-b");
  assert.equal(result.cases.length, 2);
});

test("checkout-group lookup is customer scoped and returns the sibling hub orders", async () => {
  const { client } = createClient();
  const result = await getCustomerCheckoutGroupOrders({
    client,
    customerId: "customer-1",
    orderId: "order-a",
  });

  assert.equal(result.checkoutGroupId, "checkout-group-1");
  assert.deepEqual(result.orders.map(({ id }) => id), ["order-a", "order-b"]);
  assert.equal(result.orders[0].distributorAssignment.distributor.name, "Hub A");
  assert.equal(result.orders[0].deliveryOrder.ncmOrderId, 42);
  assert.equal(result.orders[1].distributorDelivery.deliveryType, "SELF_DELIVERY");
});

test("checkout-group lookup does not disclose an order to a different customer", async () => {
  const client = {
    order: {
      findFirst: async ({ where }) => {
        assert.equal(where.userId, "not-the-owner");
        return null;
      },
    },
  };
  await assert.rejects(
    getCustomerCheckoutGroupOrders({
      client,
      customerId: "not-the-owner",
      orderId: "order-a",
    }),
    (error) => error.code === "ORDER_NOT_FOUND" && error.status === 404,
  );
});

test("Admin checkout-group lookup exposes eligible items with per-hub route details", async () => {
  const { client } = createClient();
  const result = await getAdminCheckoutGroupOrders({ client, orderId: "order-a" });

  assert.equal(result.checkoutGroupId, "checkout-group-1");
  assert.deepEqual(result.orders.map(({ order }) => order.id), ["order-a", "order-b"]);
  assert.equal(result.orders[0].order.deliveryRoute, "NCM");
  assert.equal(result.orders[0].order.distributorAssignment.distributor.name, "Hub A");
  assert.equal(result.orders[1].order.deliveryRoute, "DISTRIBUTOR");
  assert.equal(result.orders[1].order.distributorDelivery.deliveryType, "SELF_DELIVERY");
});

test("Admin checkout-group lookup leaves undelivered child orders unavailable", async () => {
  const { client } = createClient({ undeliveredOrderIds: ["order-b"] });
  const result = await getAdminCheckoutGroupOrders({ client, orderId: "order-a" });
  const undelivered = result.orders.find(({ order }) => order.id === "order-b");

  assert.equal(undelivered.order.eligibilityCode, "ORDER_NOT_DELIVERED");
  assert.match(undelivered.order.eligibilityMessage, /delivered/i);
  assert.deepEqual(undelivered.items, []);
});

test("Admin multi-hub return records the admin actor and supports guest checkout groups", async () => {
  const { client, tx, state } = createClient({ ownerUserId: null });
  const createdCases = [];
  const result = await createMultiHubAdminReturnRequest({
    client,
    adminId: "admin-1",
    orderId: "order-a",
    requestKey: "admin-return-group-key",
    reason: "Admin approved an exception",
    shipments: [
      { orderId: "order-a", items: [{ productId: "shirt-a", quantity: 1 }] },
      { orderId: "order-b", items: [{ productId: "shirt-b", quantity: 1 }] },
    ],
    requestCreators: {
      returnCase: async (input) => {
        assert.equal(input.client, tx);
        assert.equal(input.customerId, null);
        assert.equal(input.adminId, "admin-1");
        assert.equal(input.actorRole, "ADMIN");
        assert.equal(input.checkoutRequestId, "checkout-request-1");
        createdCases.push(input);
        return { returnRecord: { id: `admin-return-${input.orderId}`, orderId: input.orderId } };
      },
    },
  });

  assert.equal(result.checkoutRequest.userId, null);
  assert.equal(result.cases.length, 2);
  assert.equal(state.parentCreates, 1);
  assert.equal(createdCases.length, 2);
});

test("Admin multi-hub exchange retains actor and order-specific replacement details", async () => {
  const { client } = createClient();
  const createdCases = [];
  const result = await createMultiHubAdminExchangeRequest({
    client,
    adminId: "admin-2",
    orderId: "order-a",
    requestKey: "admin-exchange-group-key",
    reasonCode: "SIZE_OR_FIT",
    shipments: [
      {
        orderId: "order-a",
        items: [{ productId: "shirt-a", size: "M", quantity: 1 }],
        replacementItems: [{ productId: "shirt-a", size: "L", quantity: 1 }],
      },
      {
        orderId: "order-b",
        items: [{ productId: "shirt-b", size: "M", quantity: 1 }],
        replacementItems: [{ productId: "replacement-b", size: "L", quantity: 1 }],
      },
    ],
    requestCreators: {
      exchangeCase: async (input) => {
        assert.equal(input.actorRole, "ADMIN");
        assert.equal(input.actorId, "admin-2");
        assert.equal(input.checkoutRequestId, "checkout-request-1");
        createdCases.push(input);
        return { request: { id: `admin-exchange-${input.orderId}`, orderId: input.orderId } };
      },
    },
  });

  assert.equal(result.checkoutRequest.requestType, "EXCHANGE");
  assert.equal(createdCases[0].replacementItems[0].productId, "shirt-a");
  assert.equal(createdCases[1].replacementItems[0].productId, "replacement-b");
});

test("multi-hub request rejects child orders outside the customer's checkout group", async () => {
  const { client, state } = createClient();
  await assert.rejects(
    createMultiHubCustomerReturnRequest({
      client,
      customerId: "customer-1",
      orderId: "order-a",
      requestKey: "invalid-group-key",
      reason: "Items do not fit",
      shipments: [
        { orderId: "order-a", items: [{ productId: "shirt-a", quantity: 1 }] },
        { orderId: "order-other", items: [{ productId: "shirt-other", quantity: 1 }] },
      ],
      requestCreators: { returnCase: async () => assert.fail("Invalid child orders must not create cases.") },
    }),
    (error) => error.code === "CHECKOUT_GROUP_ORDER_MISMATCH" && error.status === 409,
  );
  assert.equal(state.parentCreates, 0);
});

test("multi-hub return retries return the existing linked cases without creating duplicates", async () => {
  const { client } = createClient();
  let childCaseCreates = 0;
  const request = {
    client,
    customerId: "customer-1",
    orderId: "order-a",
    requestKey: "retry-group-key",
    reason: "Items do not fit",
    shipments: [
      { orderId: "order-a", items: [{ productId: "shirt-a", quantity: 1 }] },
      { orderId: "order-b", items: [{ productId: "shirt-b", quantity: 1 }] },
    ],
    requestCreators: {
      returnCase: async () => {
        childCaseCreates += 1;
        return { returnRecord: { id: `return-${childCaseCreates}` } };
      },
    },
  };

  const initial = await createMultiHubCustomerReturnRequest(request);
  const retry = await createMultiHubCustomerReturnRequest({
    ...request,
    requestCreators: {
      returnCase: async () => assert.fail("An idempotent retry must not recreate child cases."),
    },
  });

  assert.equal(initial.duplicate, false);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.checkoutRequest.id, initial.checkoutRequest.id);
  assert.equal(childCaseCreates, 2);
});

test("multi-hub return recovers a concurrent parent idempotency-key insert", async () => {
  const { client } = createClient({
    createParent: ({ data, state }) => {
      state.parent = { id: "concurrent-checkout-request", ...data };
      const error = new Error("Unique request key conflict.");
      error.code = "P2002";
      throw error;
    },
  });
  const result = await createMultiHubCustomerReturnRequest({
    client,
    customerId: "customer-1",
    orderId: "order-a",
    requestKey: "concurrent-group-key",
    reason: "Items do not fit",
    shipments: [
      { orderId: "order-a", items: [{ productId: "shirt-a", quantity: 1 }] },
      { orderId: "order-b", items: [{ productId: "shirt-b", quantity: 1 }] },
    ],
    requestCreators: {
      returnCase: async () => assert.fail("Concurrent duplicate submission must not create child cases."),
    },
  });

  assert.equal(result.duplicate, true);
  assert.equal(result.checkoutRequest.id, "concurrent-checkout-request");
});
