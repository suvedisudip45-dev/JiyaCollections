import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import { registerNcmExchangeWaybills } from "../services/orderExchangeService.js";

const replaceMethods = (replacements) => {
  const originals = replacements.map(([target, key]) => [target, key, target[key]]);
  for (const [target, key, value] of replacements) target[key] = value;
  return () => {
    for (const [target, key, original] of originals.reverse()) target[key] = original;
  };
};

test("manual exchange waybills are label-verified before registration", async () => {
  const request = {
    id: "exchange-123",
    orderId: "order-123",
    status: "NCM_REJECTED",
    deliveryRoute: "NCM",
    distributorId: "original-distributor",
    settlementDistributorId: "original-distributor",
    priceDifference: 20,
    priceDifferenceCodAmount: 20,
    ncmReturnOrderId: null,
    ncmReplacementOrderId: null,
    items: [{ productId: "product-1", size: "S", color: "Red", quantity: 1 }],
    replacementItems: [{ productId: "product-1", size: "M", color: "Blue", quantity: 1 }],
    ncmSubmissionAttemptedAt: new Date("2026-12-01T00:00:00.000Z"),
    updatedAt: new Date("2026-12-01T00:00:00.000Z"),
    order: {
      deliveryOrder: { ncmOrderId: 1000, vendorReference: "vendor-1000", distributorId: "original-distributor" },
      address: {
        name: "Customer One",
        phone: "9800000000",
        ncmCoveredArea: "Kathmandu",
        street: "Customer Road",
      },
    },
  };
  const distributor = {
    name: "Original Distributor",
    phone: "9811111111",
    pickupContactName: "Warehouse Contact",
    pickupContactPhone: "9811111111",
    address: "Distributor Road, Ward 4",
    street: "Ward 4",
    city: "Lalitpur",
    district: "Lalitpur",
    province: "Bagmati Province",
    pickupAddress: "Old pickup address",
  };
  const returnLabel = {
    orderid: 1001,
    cod_charge: "0",
    receiver: {
      name: "Original Distributor",
      phone: "9811111111",
      address: "Distributor Road, Ward 4, Lalitpur, Bagmati Province",
    },
  };
  const replacementLabel = {
    orderid: 1002,
    cod_charge: "20",
    receiver: {
      name: "Customer One",
      phone: "9800000000",
      address: "Kathmandu, Customer Road",
    },
  };
  const calls = [];
  const attemptEvents = [];
  const transactionClient = {
    orderExchangeRequest: {
      findUnique: async () => ({ ...request }),
      findFirst: async ({ where }) => where.id === request.id ? { ...request } : null,
      updateMany: async ({ where, data }) => {
        if (request.status !== where.status) return { count: 0 };
        Object.assign(request, data);
        return { count: 1 };
      },
      update: async ({ data }) => {
        Object.assign(request, data);
        return { ...request };
      },
    },
    customerReturn: { findFirst: async () => null },
    inventorySku: {
      findMany: async () => [{
        id: "replacement-sku",
        productId: "product-1",
        size: "M",
        color: "Blue",
        sizeKey: "m",
        colorKey: "blue",
        isActive: true,
        product: { name: "Shirt" },
      }],
    },
    warehouseScanEvent: {
      findMany: async ({ where }) => where.referenceType === "EXCHANGE_REPLACEMENT" &&
        where.referenceId === request.id &&
        where.distributorId === "original-distributor" &&
        where.operation.in.includes("PACK")
        ? [{
          id: "replacement-scan-1",
          inventorySkuId: "replacement-sku",
          operation: "PACK",
          quantity: 1,
          matched: true,
          details: {},
        }]
        : [],
    },
    stockTransferShipment: { findFirst: async () => null },
    deliveryOrder: { findFirst: async () => null },
    returnExchangeNcmAttempt: {
      count: async () => 0,
      findFirst: async () => null,
      create: async ({ data }) => ({ id: "attempt-123", ...data }),
      update: async ({ data }) => {
        attemptEvents.push(data);
        return data;
      },
    },
    orderExchangeEvent: {
      create: async ({ data }) => {
        attemptEvents.push(data);
        return data;
      },
    },
  };
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url, options) => {
    const parsedUrl = new URL(String(url));
    calls.push({ path: parsedUrl.pathname, method: options.method });
    const label = parsedUrl.pathname.endsWith("/1001")
      ? returnLabel
      : parsedUrl.pathname.endsWith("/1002")
        ? replacementLabel
        : { delivery_charge: 7 };
    return new Response(JSON.stringify(label), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const restore = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(transactionClient)],
    [prisma.orderAssignment, "findUnique", async () => ({ distributorId: "later-assignment" })],
    [prisma.distributor, "findUnique", async ({ where }) => {
      assert.equal(where.id, "original-distributor");
      return distributor;
    }],
    [prisma.distributorCashEvent, "findFirst", async () => null],
  ]);

  try {
    const result = await registerNcmExchangeWaybills({
      requestId: request.id,
      adminId: "admin-123",
      ncmReturnOrderId: 1001,
      ncmReplacementOrderId: 1002,
      returnPickupMode: "CUSTOMER_DOOR_PICKUP",
      replacementItemsVerified: true,
      reason: "Created in NCM after confirmed rejection",
    });
    assert.equal(result.status, "NCM_CREATED");
    assert.equal(result.ncmReturnOrderId, 1001);
    assert.equal(result.ncmReplacementOrderId, 1002);
    assert.equal(result.ncmTotalCharge, 14);
    assert.deepEqual(calls.map(({ path }) => path), [
      "/api/v2/vendor/order/label/1001",
      "/api/v2/vendor/order/label/1002",
      "/api/v1/order",
      "/api/v1/order",
    ]);
    assert.ok(calls.every(({ method }) => method === "GET"));
    assert.ok(attemptEvents.some((entry) => entry.eventType === "NCM_EXCHANGE_WAYBILLS_REGISTERED"));
  } finally {
    restore();
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
  }
});
