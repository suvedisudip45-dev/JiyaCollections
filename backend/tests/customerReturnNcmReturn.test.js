import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { prisma } from "../config/db.js";
import {
  applyCustomerReturnNcmStatus,
  enforceNcmReturnAdminReview,
  getAdminCustomerReturnOrderDetails,
  inspectDistributorNcmCustomerReturn,
  listAdminCustomerReturns,
  listManufacturerCustomerReturns,
  nextCustomerReturnNcmState,
  retryNcmCustomerReturn,
  resolveUnknownCustomerReturn,
  registerCustomerReturnNcmWaybills,
  submitApprovedNcmCustomerReturn,
  switchNcmCustomerReturnRefundToAdmin,
  updateCustomerReturnRecordedNcmCod,
} from "../services/customerReturnWorkflowService.js";

const replaceMethods = (replacements) => {
  const originals = replacements.map(([target, key]) => [target, key, target[key]]);
  for (const [target, key, value] of replacements) target[key] = value;
  return () => {
    for (const [target, key, original] of originals.reverse()) target[key] = original;
  };
};

const originalNcmStatusHistoryCreateMany = prisma.ncmStatusHistory.createMany;
beforeEach(() => {
  prisma.ncmStatusHistory.createMany = async () => ({ count: 1 });
});
afterEach(() => {
  prisma.ncmStatusHistory.createMany = originalNcmStatusHistoryCreateMany;
});

test("distributor return listing includes historical NCM records owned by the original delivery", async (t) => {
  let capturedWhere;
  const originalAssignmentFindMany = prisma.orderAssignment.findMany;
  const originalDeliveryFindMany = prisma.deliveryOrder.findMany;
  const originalReturnFindMany = prisma.customerReturn.findMany;
  prisma.orderAssignment.findMany = async () => [{ orderId: "order-legacy-return" }];
  prisma.deliveryOrder.findMany = async () => [{ orderId: "order-legacy-return-2" }];
  prisma.customerReturn.findMany = async ({ where }) => {
    capturedWhere = where;
    return [{ id: "return-legacy", deliveryRoute: "NCM", ncmReturnOrderId: 8101 }];
  };
  t.after(() => {
    prisma.orderAssignment.findMany = originalAssignmentFindMany;
    prisma.deliveryOrder.findMany = originalDeliveryFindMany;
    prisma.customerReturn.findMany = originalReturnFindMany;
  });

  const records = await listManufacturerCustomerReturns({ distributorId: "dist-1" });

  assert.equal(records.length, 1);
  assert.deepEqual(capturedWhere.OR[1].OR, [
    { distributorId: "dist-1" },
    { orderId: { in: ["order-legacy-return", "order-legacy-return-2"] } },
  ]);
  assert.deepEqual(capturedWhere.OR[1].ncmReturnOrderId, { not: null });
});

test("distributor hub return listing serializes sale time for deadline display", async (t) => {
  const restore = replaceMethods([
    [prisma.orderAssignment, "findMany", async () => [{ orderId: "hub-order-1" }]],
    [prisma.deliveryOrder, "findMany", async () => []],
    [prisma.customerReturn, "findMany", async () => [{
      id: "hub-return-1",
      orderId: "hub-order-1",
    }]],
    [prisma.order, "findMany", async () => [{
      id: "hub-order-1",
      orderType: "DIRECT_DISTRIBUTOR",
      directOrderType: "HUB_VISIT",
      date: BigInt(1767261600000),
      hubSaleReturnWindowDaysSnapshot: 7,
    }]],
  ]);
  t.after(restore);

  const [record] = await listManufacturerCustomerReturns({ distributorId: "dist-1" });

  assert.equal(record.order.date, "1767261600000");
  assert.equal(record.order.hubSaleReturnWindowDaysSnapshot, 7);
});

const createTransaction = (initialReturn, initialAttempt = null) => {
  let current = { ...initialReturn };
  let attempt = initialAttempt;
  let attemptNumber = initialAttempt?.attemptNumber || 0;
  const locationByKey = new Map();
  const events = [];
  const shipments = [];
  const shipmentEvents = [];
  const stockTransferCreates = [];
  const transactionClient = {
    order: {
      findUnique: async () => ({
        address: {
          name: "Barsha Gurung",
          phone: "9814178011",
          street: "Customer Street",
          city: "KATHMANDU",
          ncmBranch: "KATHMANDU",
        },
      }),
    },
    distributor: {
      findUnique: async () => ({
        name: "Return Distributor",
        phone: "9800000000",
        address: "Distributor Address",
        pickupAddress: "Distributor Warehouse",
        pickupContactName: "Warehouse Contact",
        pickupContactPhone: "9800000001",
        ncmPickupBranch: "POKHARA",
      }),
    },
    customerReturn: {
      findUnique: async () => current,
      findFirst: async () => null,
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
      create: async ({ data }) => {
        stockTransferCreates.push(data);
        return {
          id: "return-transfer-1",
          lines: data.lines.create,
        };
      },
    },
    stockTransferShipment: {
      create: async ({ data }) => {
        shipments.push(data);
        return { id: "return-shipment-1", ...data };
      },
      findFirst: async () => null,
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
    orderExchangeRequest: {
      findFirst: async () => null,
    },
    deliveryOrder: {
      findFirst: async () => null,
    },
  };
  return {
    transactionClient,
    get current() { return current; },
    get attempt() { return attempt; },
    events,
    shipments,
    shipmentEvents,
    stockTransferCreates,
  };
};

test("manual NCM return registration verifies both zero-COD waybills without creating orders", async (t) => {
  const state = createTransaction({
    id: "return-manual",
    orderId: "order-manual",
    distributorId: "distributor-123",
    deliveryRoute: "NCM",
    lifecycleStatus: "APPROVED_BY_ADMIN",
    originalNcmOrderId: 1000,
    ncmReturnOrderId: null,
    ncmReturnPickupOrderId: null,
    ncmReturnDropoffOrderId: null,
    customerName: "Customer One",
    customerPhone: "9800000000",
    reason: "Product was incorrect",
    items: [{ productId: "product-1", name: "Shirt", quantity: 1 }],
  });
  const calls = [];
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url, options) => {
    const parsedUrl = new URL(String(url));
    calls.push({ path: parsedUrl.pathname, method: options.method });
    const labelMatch = parsedUrl.pathname.match(/\/label\/(\d+)$/);
    const payload = labelMatch
      ? { orderid: Number(labelMatch[1]), cod_charge: "0" }
      : [];
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const restore = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(state.transactionClient)],
    [prisma.customerReturn, "findUnique", async () => state.current],
  ]);
  t.after(() => {
    restore();
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
  });

  const result = await registerCustomerReturnNcmWaybills({
    returnId: "return-manual",
    adminId: "admin-123",
    pickupOrderId: 1001,
    dropoffOrderId: 1002,
    pickupCodCharge: "0",
    dropoffCodCharge: "0",
    reason: "Refund pair verified in the NCM portal",
  });

  assert.equal(result.ncmReturnPickupOrderId, 1001);
  assert.equal(result.ncmReturnDropoffOrderId, 1002);
  assert.equal(result.ncmReturnOrderId, 1002);
  assert.equal(state.shipments[0].ncmOrderId, "1002");
  assert.ok(calls.every(({ method }) => method === "GET"));
  assert.deepEqual(calls.map(({ path }) => path).sort(), [
    "/api/v1/order/status",
    "/api/v1/order/status",
    "/api/v2/vendor/order/label/1001",
    "/api/v2/vendor/order/label/1002",
  ]);
});

test("manual Admin NCM return registration rejects a nonzero live COD on either label", async (t) => {
  const state = createTransaction({
    id: "return-nonzero-cod",
    orderId: "order-nonzero-cod",
    distributorId: "distributor-123",
    deliveryRoute: "NCM",
    lifecycleStatus: "APPROVED_BY_ADMIN",
    originalNcmOrderId: 2000,
    ncmReturnOrderId: null,
    customerName: "Customer One",
    customerPhone: "9800000000",
    reason: "Product was incorrect",
    items: [{ productId: "product-1", name: "Shirt", quantity: 1 }],
  });
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  let nonzeroOrderId = 2001;
  global.fetch = async (url) => {
    const parsedUrl = new URL(String(url));
    const labelMatch = parsedUrl.pathname.match(/\/label\/(\d+)$/);
    const payload = labelMatch
      ? { orderid: Number(labelMatch[1]), cod_charge: labelMatch[1] === String(nonzeroOrderId) ? "25" : "0" }
      : [];
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const restore = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(state.transactionClient)],
    [prisma.customerReturn, "findUnique", async () => state.current],
  ]);
  t.after(() => {
    restore();
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
  });

  for (const orderId of [2001, 2002]) {
    nonzeroOrderId = orderId;
    await assert.rejects(registerCustomerReturnNcmWaybills({
      returnId: "return-nonzero-cod",
      adminId: "admin-123",
      pickupOrderId: 2001,
      dropoffOrderId: 2002,
      pickupCodCharge: "0",
      dropoffCodCharge: "0",
      reason: "Refund pair verified in the NCM portal",
    }), { code: "NCM_ADMIN_REFUND_COD_MUST_BE_ZERO" });
  }
  assert.equal(state.stockTransferCreates.length, 0);
});

test("NCM-funded registration stores the NCM COD pair independently from the customer refund", async (t) => {
  const state = createTransaction({
    id: "return-ncm-funded",
    orderId: "order-ncm-funded",
    distributorId: "distributor-123",
    deliveryRoute: "NCM",
    lifecycleStatus: "APPROVED_BY_ADMIN",
    refundPayer: "NCM",
    approvedRefundAmount: "1700.00",
    originalNcmOrderId: 3000,
    ncmReturnOrderId: null,
    customerName: "Customer One",
    customerPhone: "9800000000",
    reason: "Product was incorrect",
    items: [{ productId: "product-1", name: "Shirt", quantity: 1 }],
  });
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url) => {
    const parsedUrl = new URL(String(url));
    const labelMatch = parsedUrl.pathname.match(/\/label\/(\d+)$/);
    const payload = labelMatch
      ? {
          orderid: Number(labelMatch[1]),
          cod_charge: labelMatch[1] === "3001" ? "-1850" : "1850",
        }
      : [];
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const restore = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(state.transactionClient)],
    [prisma.customerReturn, "findUnique", async () => state.current],
  ]);
  t.after(() => {
    restore();
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  });

  const result = await registerCustomerReturnNcmWaybills({
    returnId: "return-ncm-funded",
    adminId: "admin-123",
    pickupOrderId: 3001,
    dropoffOrderId: 3002,
    reason: "NCM refund pair verified",
  });

  assert.equal(result.ncmReturnPickupCodCharge.toString(), "-1850.00");
  assert.equal(result.ncmReturnDropoffCodCharge.toString(), "1850.00");
  assert.equal(String(result.approvedRefundAmount), "1700.00");
  assert.equal(state.shipments[0].ncmOrderId, "3002");
});

test("Admin-funded returns cannot record nonzero NCM COD values", async (t) => {
  let updateCalled = false;
  const tx = {
    customerReturn: {
      findUnique: async () => ({
        id: "return-admin-cod",
        deliveryRoute: "NCM",
        refundPayer: "ADMIN",
      }),
      update: async () => {
        updateCalled = true;
      },
    },
  };
  const restore = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(tx)],
  ]);
  t.after(restore);

  await assert.rejects(updateCustomerReturnRecordedNcmCod({
    returnId: "return-admin-cod",
    pickupCodCharge: "0",
    dropoffCodCharge: "1",
    adminId: "admin-1",
    reason: "Admin pays the customer",
  }), { code: "NCM_ADMIN_REFUND_COD_MUST_BE_ZERO" });
  assert.equal(updateCalled, false);
});

const restoreEnv = (key, value) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

test("NCM return auto-approval waits for Admin handoff selection", () => {
  const policyDecision = {
    shouldAutoApprove: true,
    reason: "Approved under an eligible return policy.",
  };

  const ncmDecision = enforceNcmReturnAdminReview(policyDecision, "NCM");
  assert.equal(ncmDecision.shouldAutoApprove, false);
  assert.equal(ncmDecision.policyReason, policyDecision.reason);
  assert.equal(enforceNcmReturnAdminReview(policyDecision, "DISTRIBUTOR"), policyDecision);
});

test("pickup-leg return statuses do not mark the distributor drop-off as received", () => {
  assert.deepEqual(nextCustomerReturnNcmState({
    currentStatus: "NCM_RETURN_INITIATED",
    currentPickupStatus: "PICKUP_PENDING",
    status: "Returned",
    leg: "PICKUP",
  }), {
    lifecycleStatus: "RETURN_IN_TRANSIT",
    returnPickupStatus: "PICKUP_COMPLETE",
  });
});

test("legacy NCM return submission cannot create a replacement waybill", async () => {
  await assert.rejects(submitApprovedNcmCustomerReturn({
    returnId: "return-legacy",
    adminId: "admin-123",
    reason: "Approved",
  }), {
    code: "NCM_RETURN_PORTAL_REGISTRATION_REQUIRED",
  });
});

test("admin return order lookup resolves public references and excludes previously returned quantities", async (t) => {
  const order = {
    id: "order-uuid",
    orderReference: "22D35F12224B111",
    userId: "customer-uuid",
    status: "Delivered",
    items: [
      { productId: "product-1", name: "Tshirt", size: "M", color: "Black", quantity: 2, purchasedUnitPrice: 1270, returnExchangeWindowDays: 7 },
      { productId: "product-1", name: "Tshirt", size: "L", color: "Black", quantity: 1, purchasedUnitPrice: 1270, returnExchangeWindowDays: 7 },
    ],
    deliveryOrder: {
      state: "DELIVERED",
      deliveryType: "Door2Door",
      ncmOrderId: 456,
      deliveredAt: new Date("2025-01-15T12:00:00.000Z"),
    },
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
  assert.equal(result.items[0].remainingNetLineTotal, 1270);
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

test.skip("legacy NCM return creation is replaced by portal-generated waybills", async () => {
  const state = createTransaction(createReturn());
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const fetchCalls = [];
  global.fetch = async (url, options) => {
    fetchCalls.push({ url: String(url), options });
    if (String(url).includes("/api/v1/shipping-rate")) {
      return new Response(JSON.stringify({ delivery_charge: 100 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({
      orderid: 789,
      delivery_charge: 95,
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
      handoffMethod: "DOORSTEP_PICKUP",
    });

    assert.equal(result.lifecycleStatus, "NCM_RETURN_INITIATED");
    assert.equal(result.ncmReturnOrderId, 789);
    assert.equal(result.ncmDeliveryCharge, 95);
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0].url, "https://ncm.test/api/v1/shipping-rate?creation=KATHMANDU&destination=POKHARA&type=Pickup%2FCollect");
    assert.equal(fetchCalls[1].url, "https://ncm.test/api/v1/order/create");
    assert.equal(fetchCalls[1].options.method, "POST");
    assert.equal(fetchCalls[1].options.headers.Authorization, "Token test-ncm-token");
    assert.deepEqual(JSON.parse(fetchCalls[1].options.body), {
      name: "Warehouse Contact",
      phone: "9800000001",
      phone2: "",
      cod_charge: "0",
      address: "Distributor Warehouse",
      fbranch: "KATHMANDU",
      branch: "POKHARA",
      package: "Customer return RMA return-1: 1 x Jacket",
      package_type: "Box",
      handling: "Non-Fragile",
      vref_id: createNcmVendorReference("R", "return-123"),
      instruction: "Pickup Barsha Gurung 9814178011 at Customer Street, KATHMANDU (No COD)",
      delivery_type: "Door2Door",
      weight: "1",
    });
    assert.ok(JSON.parse(fetchCalls[1].options.body).vref_id.length <= 13);
    assert.ok(JSON.parse(fetchCalls[1].options.body).instruction.length <= 100);
    assert.equal(state.attempt.requestUrl, "/api/v1/order/create");
    assert.equal(state.attempt.result, "SUCCESS");
    assert.equal(state.shipments[0].ncmOrderId, "789");
    assert.equal(state.shipments[0].externalReference, "789");
    assert.equal(state.shipments[0].ncmStatus, "Pickup Order Created");
    assert.equal(state.shipmentEvents[0].eventType, "RETURN_ORDER_CREATED");
    assert.equal(state.shipmentEvents[0].payload.vendorReturn, false);
    assert.equal(state.events.some((event) => event.eventType === "NCM_RETURN_ORDER_CREATED"), true);
    assert.equal(state.stockTransferCreates.length, 1);
    assert.equal("stockTransferId" in state.stockTransferCreates[0].lines.create[0], false);
  } finally {
    restore();
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  }
});

test.skip("legacy generated return-waybill payload is no longer used", () => {
  const payload = buildCustomerReturnNcmOrderPayload({
    returnRecord: createReturn(),
    orderAddress: {
      name: "Customer",
      phone: "9800000000",
      city: "KATHMANDU",
      ncmBranch: "KATHMANDU",
    },
    distributor: {
      name: "Distributor",
      phone: "9800000001",
      address: "Distributor Hub",
      ncmPickupBranch: "POKHARA",
    },
    handoffMethod: "BRANCH_DROPOFF",
  });

  assert.equal(payload.delivery_type, "Branch2Door");
  assert.equal(payload.fbranch, "KATHMANDU");
  assert.equal(payload.branch, "POKHARA");
  assert.match(payload.instruction, /Drop at NCM branch KATHMANDU/);
  assert.ok(payload.instruction.length <= 100);
  assert.ok(payload.vref_id.length <= 13);
});

test("Admin reconciliation links the confirmed new NCM waybill, not the original delivery ID", async (t) => {
  const attempt = {
    id: "ncm-attempt-unknown",
    operation: "CREATE_RETURN_ORDER",
    attemptNumber: 1,
    requestJson: { delivery_type: "Branch2Door" },
  };
  const state = createTransaction(createReturn({ lifecycleStatus: "NCM_SUBMISSION_UNKNOWN" }), attempt);
  const restore = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(state.transactionClient)],
  ]);
  t.after(restore);

  const result = await resolveUnknownCustomerReturn({
    returnId: "return-123",
    adminId: "admin-123",
    outcome: "FOUND",
    reason: "Confirmed in NCM portal",
    ncmOrderId: "789",
  });

  assert.equal(result.lifecycleStatus, "NCM_RETURN_INITIATED");
  assert.equal(result.ncmReturnOrderId, 789);
  assert.equal(state.shipments[0].externalReference, "789");
  assert.equal(state.attempt.result, "RESOLVED_ACCEPTED");
  assert.equal("stockTransferId" in state.stockTransferCreates[0].lines.create[0], false);
});

test.skip("legacy NCM order creation and ambiguous booking recovery are no longer used", async (t) => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const state = createTransaction(createReturn());
  const createStockTransfer = state.transactionClient.stockTransfer.create;
  let orderCreateCalls = 0;
  state.transactionClient.stockTransfer.create = async () => {
    throw new Error("Local stock transfer persistence failed.");
  };
  global.fetch = async (url) => {
    if (String(url).includes("/api/v1/shipping-rate")) {
      return new Response(JSON.stringify({ delivery_charge: 100 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    orderCreateCalls += 1;
    return new Response(JSON.stringify({ orderid: 789, delivery_charge: 95 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  const restore = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(state.transactionClient)],
  ]);
  t.after(() => {
    restore();
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  });

  const failedLink = await submitApprovedNcmCustomerReturn({
    returnId: "return-123",
    adminId: "admin-123",
    reason: "Approved",
  });
  assert.equal(failedLink.lifecycleStatus, "NCM_SUBMISSION_UNKNOWN");
  assert.equal(state.attempt.responseJson.ncmOrderId, 789);
  assert.match(failedLink.ncmSubmissionError, /waybill 789/);

  state.transactionClient.stockTransfer.create = createStockTransfer;
  const linked = await resolveUnknownCustomerReturn({
    returnId: "return-123",
    adminId: "admin-123",
    outcome: "FOUND",
    reason: "Confirmed previously created waybill",
    ncmOrderId: 789,
  });
  assert.equal(linked.lifecycleStatus, "NCM_RETURN_INITIATED");
  assert.equal(linked.ncmReturnOrderId, 789);
  assert.equal(state.stockTransferCreates.length, 1);
  assert.equal(orderCreateCalls, 1);
});

test.skip("legacy NCM order creation retry behavior is no longer used", async (t) => {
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
  global.fetch = async (url) => String(url).includes("/api/v1/shipping-rate")
    ? new Response(JSON.stringify({ delivery_charge: 100 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    : new Response(JSON.stringify({ message: "Order not found" }), {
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
  global.fetch = async (url) => {
    if (String(url).includes("/api/v1/shipping-rate")) {
      return new Response(JSON.stringify({ delivery_charge: 100 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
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

test("return pickup statuses on the booked return NCM order enter the stock-transfer path", async () => {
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
    [prisma.ncmStatusHistory, "createMany", async () => ({ count: 1 })],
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

test("distributor NCM return inspection splits good and damaged units into the correct hub ledger movements", async (t) => {
  const returnRecord = createReturn({
    lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
    ncmReturnOrderId: 456,
    distributorReceivedAt: null,
    inspectedAt: null,
    items: [{ productId: "product-123", size: "S", color: "Red", quantity: 2 }],
  });
  const transfer = {
    id: "transfer-1",
    distributorId: "distributor-123",
    sourceLocationId: "transit",
    destinationLocationId: "hub",
    distributor: { name: "Return Distributor" },
    lines: [{
      id: "transfer-line-1",
      inventorySkuId: "sku-1",
      inventorySku: { productId: "product-123" },
    }],
    shipments: [{
      id: "shipment-1",
      status: "DISPATCHED",
      externalReference: "456",
      lines: [{ id: "shipment-line-1", stockTransferLineId: "transfer-line-1", quantity: 2 }],
      receipts: [],
    }],
  };
  const locations = [
    { id: "transit", locationKey: "IN_TRANSIT:shipment-1", kind: "IN_TRANSIT", inventoryOwner: "PLATFORM", distributorId: null, manufacturerId: null },
    { id: "hub", locationKey: "DISTRIBUTOR:distributor-123", kind: "DISTRIBUTOR", inventoryOwner: "PLATFORM", distributorId: "distributor-123", manufacturerId: null },
    { id: "damaged", locationKey: "DAMAGED:DISTRIBUTOR:distributor-123", kind: "DAMAGED", inventoryOwner: "PLATFORM", distributorId: "distributor-123", manufacturerId: null },
  ];
  const balances = new Map([
    ["transit:sku-1", { locationId: "transit", inventorySkuId: "sku-1", quantityOnHand: 2, reservedQuantity: 0 }],
    ["hub:sku-1", { locationId: "hub", inventorySkuId: "sku-1", quantityOnHand: 0, reservedQuantity: 0 }],
    ["damaged:sku-1", { locationId: "damaged", inventorySkuId: "sku-1", quantityOnHand: 0, reservedQuantity: 0 }],
  ]);
  const ledgerEntries = [];
  const discrepancies = [];
  let savedReturn;
  const tx = {
    customerReturn: {
      findFirst: async () => returnRecord,
      update: async ({ data }) => {
        savedReturn = { ...returnRecord, ...data };
        return savedReturn;
      },
    },
    customerReturnEvent: { create: async ({ data }) => data },
    stockTransfer: {
      findUnique: async () => transfer,
      update: async ({ data }) => data,
    },
    stockTransferShipment: { update: async ({ data }) => data },
    stockTransferReceipt: {
      create: async ({ data }) => ({
        id: "receipt-1",
        ...data,
        lines: data.lines.create.map((line, index) => ({ id: `receipt-line-${index}`, ...line })),
      }),
    },
    inventorySku: {
      upsert: async () => ({ id: "sku-1" }),
      findUnique: async () => ({ id: "sku-1", isActive: true }),
      findMany: async () => [{
        id: "sku-1",
        productId: "product-123",
        size: "S",
        color: "Red",
        sizeKey: "s",
        colorKey: "red",
        isActive: true,
        product: { name: "Shirt" },
      }],
    },
    warehouseScanEvent: {
      findMany: async ({ where }) => [
        {
          id: "return-scan-1",
          distributorId: "distributor-123",
          inventorySkuId: "sku-1",
          operation: "RECEIVE",
          quantity: 1,
          matched: true,
          referenceType: "NCM_RETURN",
          referenceId: returnRecord.id,
          details: { condition: "GOOD" },
        },
        {
          id: "return-scan-2",
          distributorId: "distributor-123",
          inventorySkuId: "sku-1",
          operation: "RECEIVE",
          quantity: 1,
          matched: true,
          referenceType: "NCM_RETURN",
          referenceId: returnRecord.id,
          details: { condition: "DAMAGED" },
        },
      ].filter((event) => (
        event.distributorId === where.distributorId &&
        event.referenceType === where.referenceType &&
        event.referenceId === where.referenceId &&
        where.operation.in.includes(event.operation)
      )),
    },
    inventoryLocation: {
      findUnique: async ({ where }) => locations.find((location) =>
        where.id ? location.id === where.id : location.locationKey === where.locationKey
      ) || null,
      findMany: async ({ where }) => locations.filter((location) => where.id.in.includes(location.id)),
    },
    inventoryBalance: {
      upsert: async ({ where }) => {
        const key = `${where.locationId_inventorySkuId.locationId}:${where.locationId_inventorySkuId.inventorySkuId}`;
        if (!balances.has(key)) balances.set(key, {
          locationId: where.locationId_inventorySkuId.locationId,
          inventorySkuId: where.locationId_inventorySkuId.inventorySkuId,
          quantityOnHand: 0,
          reservedQuantity: 0,
        });
        return balances.get(key);
      },
      findUnique: async ({ where }) => balances.get(
        `${where.locationId_inventorySkuId.locationId}:${where.locationId_inventorySkuId.inventorySkuId}`
      ),
      updateMany: async ({ where, data }) => {
        const balance = balances.get(`${where.locationId}:${where.inventorySkuId}`);
        if (balance.quantityOnHand !== where.quantityOnHand) return { count: 0 };
        if (data.quantityOnHand.decrement) balance.quantityOnHand -= data.quantityOnHand.decrement;
        if (data.quantityOnHand.increment) balance.quantityOnHand += data.quantityOnHand.increment;
        return { count: 1 };
      },
      findMany: async () => [],
    },
    inventoryLedgerEntry: {
      findUnique: async () => null,
      create: async ({ data }) => {
        ledgerEntries.push(data);
        return data;
      },
    },
    inventoryUnit: { findMany: async () => [] },
    inventoryUnitMovement: { createMany: async () => ({ count: 0 }) },
    inventoryDiscrepancy: {
      create: async ({ data }) => {
        discrepancies.push(data);
        return data;
      },
    },
    product: {
      findUnique: async () => ({ id: "product-123", variants: [] }),
      update: async ({ data }) => data,
    },
  };
  const restore = replaceMethods([
    [prisma.customerReturn, "findFirst", async () => returnRecord],
    [prisma, "$transaction", async (callback) => callback(tx)],
  ]);
  t.after(restore);

  const result = await inspectDistributorNcmCustomerReturn({
    returnId: returnRecord.id,
    distributorId: returnRecord.distributorId,
    actorId: "distributor-account",
    items: [
      { productId: "product-123", size: "S", color: "Red", quantity: 1, condition: "GOOD" },
      { productId: "product-123", size: "S", color: "Red", quantity: 1, condition: "DAMAGED" },
    ],
    notes: "One unit has a torn seam.",
  });

  assert.equal(result.inspectionResult, "DAMAGED");
  assert.deepEqual(result.items.map(({ quantity, condition }) => ({ quantity, condition })), [
    { quantity: 1, condition: "GOOD" },
    { quantity: 1, condition: "DAMAGED" },
  ]);
  assert.deepEqual(ledgerEntries.map(({ movementType, quantity, actorRole }) => ({ movementType, quantity, actorRole })), [
    { movementType: "TRANSFER_RECEIPT", quantity: 1, actorRole: "DISTRIBUTOR" },
    { movementType: "DAMAGE", quantity: 1, actorRole: "DISTRIBUTOR" },
  ]);
  assert.equal(balances.get("hub:sku-1").quantityOnHand, 1);
  assert.equal(balances.get("damaged:sku-1").quantityOnHand, 1);
  assert.equal(discrepancies[0].custodyStage, "CUSTOMER_RETURN_INSPECTION");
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
    [prisma.accountPayable, "findMany", async ({ where }) => {
      assert.deepEqual(where.referenceId.in, [record.id]);
      return [{
        id: "refund-payable-123",
        referenceId: record.id,
        status: "SETTLED",
        totalAmount: "2600.00",
        paidAmount: "2599.00",
        remainingBalance: "0.00",
        settlementHistory: [{
          date: "2025-01-01T00:00:00.000Z",
          amount: "2599.00",
          settlementAmount: "2600.00",
          adjustmentType: "DISCOUNT",
          adjustmentAmount: "1.00",
        }],
      }];
    }],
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
    assert.deepEqual(result.returns[0].refundPayables, [{
      id: "refund-payable-123",
      status: "SETTLED",
      totalAmount: "2600.00",
      paidAmount: "2599.00",
      remainingBalance: "0.00",
      settlementHistory: [{
        date: "2025-01-01T00:00:00.000Z",
        amount: "2599.00",
        settlementAmount: "2600.00",
        adjustmentType: "DISCOUNT",
        adjustmentAmount: "1.00",
      }],
    }]);
  } finally {
    restore();
  }
});

test("switching an unpaid NCM return to Admin verifies zero pickup COD and creates the approved customer payable", async (t) => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const current = {
    id: "return-switch-1",
    customerName: "Return Customer",
    deliveryRoute: "NCM",
    refundPayer: "NCM",
    refundStatus: "PENDING",
    lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
    distributorReceivedAt: new Date(),
    approvedAt: new Date(),
    approvedRefundAmount: 3100,
    totalRefundAmount: 3500,
    ncmReturnPickupOrderId: 781,
    ncmReturnDropoffOrderId: 782,
    refundPolicySnapshot: {},
  };
  let state = { ...current };
  let payableCreated;
  const tx = {
    customerReturn: {
      findUnique: async () => state,
      updateMany: async ({ data }) => {
        state = { ...state, ...data };
        return { count: 1 };
      },
    },
    accountPayable: {
      findFirst: async () => null,
      create: async ({ data }) => {
        payableCreated = { id: "payable-return-1", ...data };
        return payableCreated;
      },
    },
    customerReturnEvent: { create: async ({ data }) => data },
    systemAuditOutbox: { create: async ({ data }) => ({ id: data.id }) },
  };
  global.fetch = async (url) => {
    const orderId = Number(String(url).split("/").pop());
    return new Response(JSON.stringify({
      orderid: orderId,
      cod_charge: 0,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  const restore = replaceMethods([
    [prisma.customerReturn, "findUnique", async () => current],
    [prisma, "$transaction", async (callback) => callback(tx)],
  ]);
  t.after(() => {
    restore();
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  });

  const result = await switchNcmCustomerReturnRefundToAdmin({
    returnId: current.id,
    adminId: "admin-1",
    reason: "NCM confirms no customer refund was paid",
  });

  assert.equal(result.refundPayer, "ADMIN");
  assert.equal(String(result.ncmReturnPickupCodCharge), "0");
  assert.equal(String(result.ncmReturnDropoffCodCharge), "0");
  assert.equal(String(payableCreated.totalAmount), "3100");
  assert.equal(String(payableCreated.remainingBalance), "3100");
  assert.equal(payableCreated.referenceType, "CUSTOMER_REFUND");
  assert.equal(payableCreated.referenceId, current.id);
});

test("switching an NCM return rejects a nonzero live pickup COD label", async (t) => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const current = {
    id: "return-switch-cod",
    deliveryRoute: "NCM",
    refundPayer: "NCM",
    refundStatus: "PENDING",
    lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
    distributorReceivedAt: new Date(),
    approvedRefundAmount: 3100,
    ncmReturnPickupOrderId: 791,
    ncmReturnDropoffOrderId: 792,
  };
  let transactionCalled = false;
  let nonzeroOrderId = 791;
  global.fetch = async (url) => {
    const orderId = Number(String(url).split("/").pop());
    return new Response(JSON.stringify({
      orderid: orderId,
      cod_charge: orderId === nonzeroOrderId ? 3500 : 0,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  const restore = replaceMethods([
    [prisma.customerReturn, "findUnique", async () => current],
    [prisma, "$transaction", async () => {
      transactionCalled = true;
      throw new Error("Transaction must not run when NCM pickup COD is nonzero");
    }],
  ]);
  t.after(() => {
    restore();
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  });

  for (const orderId of [791, 792]) {
    nonzeroOrderId = orderId;
    transactionCalled = false;
    await assert.rejects(
      switchNcmCustomerReturnRefundToAdmin({
        returnId: current.id,
        adminId: "admin-1",
        reason: "NCM confirms no refund paid",
      }),
      { code: "NCM_ADMIN_REFUND_COD_MUST_BE_ZERO" },
    );
    assert.equal(transactionCalled, false);
  }
});

test("switching an NCM return rejects returns already inspected or accounted", async (t) => {
  const originalFindUnique = prisma.customerReturn.findUnique;
  const current = {
    id: "return-switch-locked",
    deliveryRoute: "NCM",
    refundPayer: "NCM",
    refundStatus: "PENDING",
    lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
    distributorReceivedAt: new Date(),
    inspectedAt: new Date(),
    ncmReturnPickupOrderId: 801,
    ncmReturnDropoffOrderId: 802,
  };
  prisma.customerReturn.findUnique = async () => current;
  t.after(() => {
    prisma.customerReturn.findUnique = originalFindUnique;
  });

  await assert.rejects(
    switchNcmCustomerReturnRefundToAdmin({
      returnId: current.id,
      adminId: "admin-1",
      reason: "NCM confirms no refund paid",
    }),
    { code: "RETURN_REFUND_PAYER_SWITCH_LOCKED" },
  );
});
