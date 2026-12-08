import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import {
  applyCustomerReturnNcmStatus,
  getAdminCustomerReturnOrderDetails,
  listAdminCustomerReturns,
  retryNcmCustomerReturn,
  submitApprovedNcmCustomerReturn,
} from "../services/customerReturnWorkflowService.js";

const replaceMethods = (replacements) => {
  const originals = replacements.map(([target, key]) => [target, key, target[key]]);
  for (const [target, key, value] of replacements) target[key] = value;
  return () => {
    for (const [target, key, original] of originals.reverse()) target[key] = original;
  };
};

const createTransaction = (initialReturn) => {
  let current = { ...initialReturn };
  let attempt = null;
  let attemptNumber = 0;
  const locationByKey = new Map();
  const events = [];
  const shipments = [];
  const shipmentEvents = [];
  const transactionClient = {
    customerReturn: {
      findUnique: async () => current,
      updateMany: async ({ where, data }) => {
        if (current.lifecycleStatus !== where.lifecycleStatus) return { count: 0 };
        current = { ...current, ...data };
        return { count: 1 };
      },
      update: async ({ data }) => {
        current = { ...current, ...data };
        return current;
      },
    },
    customerReturnEvent: {
      create: async ({ data }) => {
        events.push(data);
        return data;
      },
    },
    returnExchangeNcmAttempt: {
      findFirst: async () => attempt,
      count: async () => attemptNumber,
      create: async ({ data }) => {
        attempt = { id: "ncm-attempt-1", ...data };
        attemptNumber += 1;
        return attempt;
      },
      update: async ({ data }) => {
        attempt = { ...attempt, ...data };
        return attempt;
      },
    },
    stockTransfer: {
      findUnique: async () => null,
      create: async ({ data }) => ({
        id: "return-transfer-1",
        lines: data.lines.create,
      }),
    },
    stockTransferShipment: {
      create: async ({ data }) => {
        shipments.push(data);
        return { id: "return-shipment-1", ...data };
      },
    },
    stockTransferShipmentEvent: {
      create: async ({ data }) => {
        shipmentEvents.push(data);
        return data;
      },
    },
    inventorySku: {
      upsert: async () => ({ id: "return-sku-1" }),
    },
    inventoryLocation: {
      findUnique: async ({ where }) => locationByKey.get(where.locationKey) || null,
      create: async ({ data }) => {
        const location = { id: data.locationKey, ...data };
        locationByKey.set(data.locationKey, location);
        return location;
      },
    },
  };
  return {
    transactionClient,
    get current() { return current; },
    get attempt() { return attempt; },
    events,
    shipments,
    shipmentEvents,
  };
};

const restoreEnv = (key, value) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

test("admin return order lookup resolves public references and excludes previously returned quantities", async (t) => {
  const order = {
    id: "order-uuid",
    orderReference: "22D35F12224B111",
    userId: "customer-uuid",
    status: "Delivered",
    items: [
      { productId: "product-1", name: "Tshirt", size: "M", color: "Black", quantity: 2, purchasedUnitPrice: 1270 },
      { productId: "product-1", name: "Tshirt", size: "L", color: "Black", quantity: 1, purchasedUnitPrice: 1270 },
    ],
    deliveryOrder: { state: "DELIVERED", deliveryType: "Door2Door", ncmOrderId: 456 },
  };
  let orderQuery;
  const restore = replaceMethods([
    [prisma.order, "findFirst", async (args) => {
      orderQuery = args;
      return order;
    }],
    [prisma.orderAssignment, "findUnique", async () => null],
    [prisma.customerReturn, "findMany", async () => [{
      items: [{ productId: "product-1", size: "M", color: "Black", quantity: 1 }],
    }]],
    [prisma.orderExchangeRequest, "findMany", async () => [{
      items: [{ productId: "product-1", size: "M", color: "Black", quantity: 1 }],
    }]],
    [prisma.customerReturn, "findFirst", async () => null],
  ]);
  t.after(restore);

  const result = await getAdminCustomerReturnOrderDetails("22D35F12224B111");

  assert.deepEqual(orderQuery.where, {
    OR: [{ id: "22D35F12224B111" }, { orderReference: "22D35F12224B111" }],
  });
  assert.deepEqual(result.order, { id: "order-uuid", orderReference: "22D35F12224B111", status: "Delivered" });
  assert.deepEqual(result.items.map(({ size, availableQuantity }) => ({ size, availableQuantity })), [
    { size: "L", availableQuantity: 1 },
  ]);
});

const createReturn = (overrides = {}) => ({
  id: "return-123",
  orderId: "order-123",
  deliveryRoute: "NCM",
  distributorId: "distributor-123",
  originalNcmOrderId: 456,
  ncmReturnOrderId: null,
  lifecycleStatus: "APPROVED_BY_ADMIN",
  reason: "Customer requested a return",
  items: [{ productId: "product-123", name: "Jacket", quantity: 1 }],
  ncmSubmissionAttemptedAt: null,
  ...overrides,
});

test("approved NCM customer return uses the original NCM order and creates no replacement waybill", async () => {
  const state = createTransaction(createReturn());
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const fetchCalls = [];
  global.fetch = async (url, options) => {
    fetchCalls.push({ url: String(url), options });
    return new Response(JSON.stringify({
      message: "Order marked for return successfully",
      order: 456,
      vendor_return: true,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  const restore = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(state.transactionClient)],
  ]);

  try {
    const result = await submitApprovedNcmCustomerReturn({
      returnId: "return-123",
      adminId: "admin-123",
      reason: "Approved by admin",
    });

    assert.equal(result.lifecycleStatus, "NCM_RETURN_INITIATED");
    assert.equal(result.ncmReturnOrderId, 456);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, "https://ncm.test/api/v2/vendor/order/return");
    assert.equal(fetchCalls[0].options.method, "POST");
    assert.equal(fetchCalls[0].options.headers.Authorization, "Token test-ncm-token");
    assert.deepEqual(JSON.parse(fetchCalls[0].options.body), {
      pk: 456,
      comment: "Customer requested a return",
    });
    assert.equal(state.attempt.requestUrl, "/api/v2/vendor/order/return");
    assert.equal(state.attempt.result, "SUCCESS");
    assert.equal(state.shipments[0].ncmOrderId, null);
    assert.equal(state.shipments[0].externalReference, "456");
    assert.equal(state.shipments[0].ncmStatus, "Vendor Return Requested");
    assert.equal(state.shipmentEvents[0].eventType, "VENDOR_RETURN_REQUESTED");
    assert.equal(state.shipmentEvents[0].payload.vendorReturn, true);
    assert.equal(state.events.some((event) => event.eventType === "NCM_RETURN_REQUESTED"), true);
  } finally {
    restore();
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  }
});

test("explicit NCM rejection is recorded as retryable; ambiguous result is not", async (t) => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  t.after(() => {
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  });

  const rejected = createTransaction(createReturn());
  const restoreRejected = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(rejected.transactionClient)],
  ]);
  global.fetch = async () => new Response(JSON.stringify({ message: "Order not found" }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  });
  try {
    const result = await submitApprovedNcmCustomerReturn({
      returnId: "return-123",
      adminId: "admin-123",
      reason: "Approved",
    });
    assert.equal(result.lifecycleStatus, "NCM_REJECTED");
    assert.equal(rejected.attempt.result, "FAILED");
  } finally {
    restoreRejected();
  }

  const unknown = createTransaction(createReturn());
  let unknownFetchCount = 0;
  const restoreUnknown = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(unknown.transactionClient)],
  ]);
  global.fetch = async () => {
    unknownFetchCount += 1;
    return new Response(JSON.stringify({ message: "Provider unavailable" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const result = await submitApprovedNcmCustomerReturn({
      returnId: "return-123",
      adminId: "admin-123",
      reason: "Approved",
    });
    assert.equal(result.lifecycleStatus, "NCM_SUBMISSION_UNKNOWN");
    assert.equal(unknown.attempt.result, "UNKNOWN");
    await assert.rejects(
      retryNcmCustomerReturn({ returnId: "return-123", adminId: "admin-123", reason: "Retry check" }),
      { code: "RETURN_NOT_SUBMITTABLE" },
    );
    assert.equal(unknownFetchCount, 1);
  } finally {
    restoreUnknown();
  }
});

test("return pickup statuses on the original NCM order enter the stock-transfer path", async () => {
  const attemptedAt = new Date("2026-12-01T10:00:00.000Z");
  const occurredAt = new Date("2026-12-01T11:00:00.000Z");
  const returnRecord = createReturn({
    lifecycleStatus: "NCM_RETURN_INITIATED",
    ncmReturnOrderId: 456,
    ncmSubmissionAttemptedAt: attemptedAt,
    returnPickupStatus: "AWAITING_PICKUP",
  });
  let stockTransferLookupCount = 0;
  let returnUpdate = null;
  const tx = {
    stockTransfer: {
      findUnique: async () => {
        stockTransferLookupCount += 1;
        return null;
      },
    },
    customerReturn: {
      update: async ({ data }) => {
        returnUpdate = data;
        return { ...returnRecord, ...data };
      },
    },
    customerReturnEvent: {
      create: async ({ data }) => data,
    },
  };
  const restore = replaceMethods([
    [prisma.customerReturn, "findFirst", async () => returnRecord],
    [prisma, "$transaction", async (callback) => callback(tx)],
  ]);

  try {
    const applied = await applyCustomerReturnNcmStatus({
      ncmOrderId: 456,
      status: "Pickup Complete",
      timestamp: occurredAt,
    });

    assert.equal(applied, true);
    assert.equal(stockTransferLookupCount, 1);
    assert.equal(returnUpdate.lifecycleStatus, "RETURN_IN_TRANSIT");
    assert.equal(returnUpdate.returnPickupStatus, "PICKUP_COMPLETE");
  } finally {
    restore();
  }
});

test("Admin return list retains the original delivery distributor", async () => {
  const record = {
    id: "return-123",
    orderId: "order-123",
    distributorId: "reassigned-distributor",
    events: [],
    ncmAttempts: [],
    distributorCashEvents: [],
  };
  let returnQueryWhere;
  let returnCountWhere;
  const restore = replaceMethods([
    [prisma, "$transaction", async (operations) => Promise.all(operations)],
    [prisma.customerReturn, "findMany", async ({ where }) => {
      returnQueryWhere = where;
      return [record];
    }],
    [prisma.customerReturn, "count", async ({ where }) => {
      returnCountWhere = where;
      return 1;
    }],
    [prisma.order, "findMany", async () => [{
      id: record.orderId,
      amount: 100,
      date: 1,
      deliveryOrder: { distributorId: "original-distributor" },
    }]],
    [prisma.orderAssignment, "findMany", async () => [{
      orderId: record.orderId,
      distributorId: "reassigned-distributor",
    }]],
    [prisma.journalEntry, "findMany", async () => []],
    [prisma.accountingPeriod, "findMany", async () => []],
    [prisma.fiscalYear, "findMany", async () => []],
    [prisma.distributor, "findMany", async ({ where }) => {
      assert.deepEqual(where.id.in, ["original-distributor"]);
      return [{ id: "original-distributor", name: "Original Distributor", address: "Original Warehouse" }];
    }],
  ]);

  try {
    const result = await listAdminCustomerReturns({ orderId: record.orderId });
    assert.equal(returnQueryWhere.orderId, record.orderId);
    assert.equal(returnCountWhere.orderId, record.orderId);
    assert.equal(result.returns[0].assignedDistributor.distributorId, "reassigned-distributor");
    assert.equal(result.returns[0].returnDistributor.id, "original-distributor");
    assert.equal(result.returns[0].returnDistributor.address, "Original Warehouse");
  } finally {
    restore();
  }
});
