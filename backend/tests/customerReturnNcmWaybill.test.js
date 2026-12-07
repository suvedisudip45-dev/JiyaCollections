import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import {
  listAdminCustomerReturns,
  registerNcmCustomerReturnWaybill,
} from "../services/customerReturnWorkflowService.js";

const replaceMethods = (replacements) => {
  const originals = replacements.map(([target, key]) => [target, key, target[key]]);
  for (const [target, key, value] of replacements) target[key] = value;
  return () => {
    for (const [target, key, original] of originals.reverse()) target[key] = original;
  };
};

test("manual return-waybill registration rejects a label with nonzero COD before linking stock transfer", async () => {
  const returnRecord = {
    id: "return-123",
    orderId: "order-123",
    deliveryRoute: "NCM",
    distributorId: "reassigned-distributor",
    originalNcmOrderId: 456,
    ncmReturnOrderId: null,
    lifecycleStatus: "APPROVED_BY_ADMIN",
    items: [{ productId: "product-123", name: "Jacket", quantity: 1 }],
    ncmSubmissionAttemptedAt: null,
    approvedAt: new Date("2026-12-01T00:00:00.000Z"),
  };
  const distributor = {
    name: "Assigned Distributor",
    phone: "9800000000",
    pickupContactName: "Warehouse Contact",
    pickupContactPhone: "9811111111",
    pickupAddress: "Warehouse Road",
    street: "Ward 4",
    address: "Lalitpur",
    city: "Lalitpur",
    district: "Lalitpur",
    province: "Bagmati Province",
  };
  const txCalls = [];
  const transactionClient = {
    customerReturn: {
      findUnique: async () => returnRecord,
      findFirst: async () => null,
      updateMany: async ({ data }) => {
        txCalls.push({ model: "customerReturn", data });
        return { count: 1 };
      },
    },
    order: {
      findUnique: async () => ({ deliveryOrder: { id: "delivery-123", packageWeight: 1, distributorId: "original-distributor" } }),
    },
    orderAssignment: {
      findUnique: async () => ({ distributorId: "reassigned-distributor" }),
    },
    orderExchangeRequest: {
      findFirst: async () => null,
    },
    deliveryOrder: {
      findFirst: async () => null,
    },
    distributor: {
      findUnique: async ({ where }) => {
        assert.equal(where.id, "original-distributor");
        return distributor;
      },
    },
    returnExchangeNcmAttempt: {
      count: async () => 0,
      create: async ({ data }) => ({ id: "attempt-123", ...data }),
      update: async ({ data }) => {
        txCalls.push({ model: "attempt", data });
        return data;
      },
    },
    stockTransferShipment: { findUnique: async () => null },
    customerReturnEvent: {
      create: async ({ data }) => {
        txCalls.push({ model: "event", data });
        return data;
      },
    },
  };
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const fetchCalls = [];
  global.fetch = async (url, options) => {
    fetchCalls.push({ url: String(url), method: options.method });
    return new Response(JSON.stringify({
      orderid: 789,
      cod_charge: "25.00",
      receiver: {
        name: "Warehouse Contact",
        phone: "9811111111",
        address: "Lalitpur, Ward 4, Bagmati Province",
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  const restore = replaceMethods([
    [prisma, "$transaction", async (callback) => callback(transactionClient)],
  ]);

  try {
    await assert.rejects(
      registerNcmCustomerReturnWaybill({
        returnId: returnRecord.id,
        adminId: "admin-123",
        ncmReturnOrderId: 789,
      }),
      { code: "NCM_RETURN_COD_NOT_ZERO" },
    );
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].method, "GET");
    assert.match(fetchCalls[0].url, /\/api\/v2\/vendor\/order\/label\/789$/);
    assert.equal(txCalls.some(({ model }) => model === "stockTransfer"), false);
    assert.equal(txCalls.find(({ model, data }) => model === "customerReturn" && data.lifecycleStatus === "APPROVED_BY_ADMIN")?.data.lifecycleStatus, "APPROVED_BY_ADMIN");
    assert.equal(txCalls.find(({ model, data }) => model === "attempt" && data.result === "FAILED")?.data.result, "FAILED");
  } finally {
    restore();
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
  }
});

test("manual return-waybill registration rejects a non-numeric waybill ID", async () => {
  await assert.rejects(
    registerNcmCustomerReturnWaybill({
      returnId: "return-123",
      adminId: "admin-123",
      ncmReturnOrderId: "not-a-waybill",
    }),
    { code: "NCM_RETURN_ORDER_ID_REQUIRED" },
  );
});

test("Admin return list shows the original delivery distributor as the NCM recipient", async () => {
  const record = {
    id: "return-123",
    orderId: "order-123",
    distributorId: "reassigned-distributor",
    events: [],
    ncmAttempts: [],
    distributorCashEvents: [],
  };
  const restore = replaceMethods([
    [prisma, "$transaction", async (operations) => Promise.all(operations)],
    [prisma.customerReturn, "findMany", async () => [record]],
    [prisma.customerReturn, "count", async () => 1],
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
    const result = await listAdminCustomerReturns({});
    assert.equal(result.returns[0].assignedDistributor.distributorId, "reassigned-distributor");
    assert.equal(result.returns[0].returnDistributor.id, "original-distributor");
    assert.equal(result.returns[0].returnDistributor.address, "Original Warehouse");
  } finally {
    restore();
  }
});
