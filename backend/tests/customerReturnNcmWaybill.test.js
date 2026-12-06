import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import { registerNcmCustomerReturnWaybill } from "../services/customerReturnWorkflowService.js";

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
    distributorId: "distributor-123",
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
      findUnique: async () => ({ deliveryOrder: { id: "delivery-123", packageWeight: 1 } }),
    },
    orderAssignment: {
      findUnique: async () => ({ distributorId: distributor.id || "distributor-123" }),
    },
    distributor: { findUnique: async () => distributor },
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
        address: "Warehouse Road, Ward 4, Lalitpur, Bagmati Province",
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
        reason: "NCM reverse pickup created manually",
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
