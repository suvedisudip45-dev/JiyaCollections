import assert from "node:assert/strict";
import test from "node:test";
import { getBranches, getNcmBranchName, getNcmBranchRows, getNcmCoveredAreas } from "../services/ncmClient.js";
import { buildDeliveryInput } from "../services/deliveryService.js";
import { prisma } from "../config/db.js";
import { postNcmAdminCompareStatuses, postNcmAdminRedirectOrder } from "../controllers/ncmAdminController.js";

test("NCM requests require an explicitly configured credential-free HTTPS base URL", async () => {
  const previousBaseUrl = process.env.NCM_API_BASE_URL;
  const previousToken = process.env.NCM_API_TOKEN;
  delete process.env.NCM_API_BASE_URL;
  process.env.NCM_API_TOKEN = "test-token";
  try {
    await assert.rejects(getBranches(), { code: "NCM_API_BASE_URL_MISSING" });
  } finally {
    if (previousBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = previousBaseUrl;
    if (previousToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = previousToken;
  }
});

test("normalizes documented NCM branch response shapes", () => {
  const rows = getNcmBranchRows({
    data: [
      { name: "Pokhara", district: "Kaski", covered_areas: ["Lakeside"] },
      { branch_name: "BHAKTAPUR" },
    ],
  });

  assert.equal(rows.length, 2);
  assert.equal(getNcmBranchName(rows[0]), "POKHARA");
  assert.equal(getNcmBranchName(rows[1]), "BHAKTAPUR");
  assert.deepEqual(getNcmCoveredAreas(rows[0]), ["LAKESIDE"]);
  assert.deepEqual(getNcmCoveredAreas({ areas_covered: "BAGAR, Lakeside, BAGAR" }), ["BAGAR", "LAKESIDE"]);
  assert.deepEqual(getNcmBranchRows(["TINKUNE"]), ["TINKUNE"]);
});

test("uses the selected NCM branch instead of a city mapping", () => {
  const input = buildDeliveryInput({
    order: {
      id: "order-1",
      orderReference: "A1B2C3D4E5F6071",
      amount: 1000,
      address: JSON.stringify({
        name: "Customer",
        phone: "9800000000",
        street: "Lakeside",
        city: "POKHARA",
        ncmBranch: "POKHARA",
      }),
      items: "[]",
    },
    assignment: { id: "assignment-1" },
    manufacturer: { ncmPickupBranch: "TINKUNE" },
  });

  assert.equal(input.destination, "POKHARA");
  assert.deepEqual(input.destinationCandidates, ["POKHARA"]);
});

test("uses the distributor pickup branch as origin and customer's selected branch as destination", () => {
  const input = buildDeliveryInput({
    order: {
      id: "order-distributor",
      orderReference: "A1B2C3D4E5F6072",
      amount: 1000,
      address: JSON.stringify({
        name: "Customer",
        phone: "9800000000",
        street: "Sankhu",
        city: "Kathmandu",
        ncmBranch: "SANKHU",
      }),
      items: "[]",
    },
    assignment: { id: "assignment-distributor", distributorId: "distributor-1" },
    manufacturer: { ncmPickupBranch: "POKHARA" },
  });

  assert.equal(input.origin, "POKHARA");
  assert.equal(input.destination, "SANKHU");
  assert.deepEqual(input.originCandidates, ["POKHARA"]);
  assert.deepEqual(input.destinationCandidates, ["SANKHU"]);
});

test("uses customer city as the destination when no specific NCM branch is selected", () => {
  const input = buildDeliveryInput({
    order: {
      id: "order-distributor-city",
      orderReference: "A1B2C3D4E5F6073",
      amount: 1000,
      address: JSON.stringify({
        name: "Customer",
        phone: "9800000000",
        street: "Lakeside",
        city: "Kathmandu",
      }),
      items: "[]",
    },
    assignment: { id: "assignment-distributor-city", distributorId: "distributor-1" },
    manufacturer: { ncmPickupBranch: "POKHARA" },
  });

  assert.equal(input.origin, "POKHARA");
  assert.equal(input.destination, "KATHMANDU");
  assert.deepEqual(input.originCandidates, ["POKHARA"]);
  assert.deepEqual(input.destinationCandidates, ["KATHMANDU"]);
});

test("NCM status comparison treats canonical status labels as case-insensitive", async () => {
  const originalFindMany = prisma.deliveryOrder.findMany;
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalMaxAttempts = process.env.NCM_HTTP_MAX_ATTEMPTS;

  prisma.deliveryOrder.findMany = async () => [{
    id: "delivery-1",
    orderId: "order-1",
    ncmOrderId: 6423,
    state: "DELIVERED",
    ncmStatus: "Delivered",
    lastSyncedAt: new Date("2026-11-30T15:11:29.171Z"),
  }];
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(url).pathname, "/api/v1/orders/statuses");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { orders: [6423] });
    return Response.json({ result: { "6423": "dElIvErEd" }, errors: [] });
  };
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  process.env.NCM_API_TOKEN = "test-token";
  process.env.NCM_HTTP_MAX_ATTEMPTS = "1";

  try {
    const res = createResponse();
    await postNcmAdminCompareStatuses({
      body: { deliveryIds: ["delivery-1"] },
      get: () => "test",
    }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.statusComparison, [{
      deliveryId: "delivery-1",
      ncmOrderId: 6423,
      localState: "DELIVERED",
      ncmStatus: "dElIvErEd",
      normalizedNcmState: "DELIVERED",
      matches: true,
    }]);
  } finally {
    prisma.deliveryOrder.findMany = originalFindMany;
    globalThis.fetch = originalFetch;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalMaxAttempts === undefined) delete process.env.NCM_HTTP_MAX_ATTEMPTS;
    else process.env.NCM_HTTP_MAX_ATTEMPTS = originalMaxAttempts;
  }
});

test("rejects distributor delivery when its NCM pickup branch is not configured", () => {
  assert.throws(
    () => buildDeliveryInput({
      order: {
        id: "order-distributor-no-origin",
        amount: 1000,
        address: JSON.stringify({
          name: "Customer",
          phone: "9800000000",
          street: "Sankhu",
          city: "Kathmandu",
          ncmBranch: "SANKHU",
        }),
        items: "[]",
      },
      assignment: { id: "assignment-distributor-no-origin", distributorId: "distributor-1" },
      manufacturer: { ncmPickupBranch: "" },
    }),
    { code: "NCM_PICKUP_BRANCH_REQUIRED" },
  );
});

test("reports NCM branch lookup failures separately and does not submit a redirect", async () => {
  const originalFindUnique = prisma.deliveryOrder.findUnique;
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalMaxAttempts = process.env.NCM_HTTP_MAX_ATTEMPTS;
  let fetchCount = 0;

  prisma.deliveryOrder.findUnique = async () => ({
    id: "delivery-1",
    orderId: "order-1",
    ncmOrderId: 123,
    vendorReference: "vendor-1",
    codAmount: 1550,
    order: { address: {} },
  });
  globalThis.fetch = async () => {
    fetchCount += 1;
    return new Response("upstream unavailable", { status: 502 });
  };
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  process.env.NCM_API_TOKEN = "test-token";
  process.env.NCM_HTTP_MAX_ATTEMPTS = "1";

  try {
    const res = createResponse();
    await postNcmAdminRedirectOrder({
      params: { deliveryId: "delivery-1" },
      body: { name: "Customer", phone: "9800000000", address: "Pokhara", destination: 3 },
      auth: { accountId: "admin-1", role: "ADMIN" },
      get: () => "test",
    }, res);

    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, "NCM_REDIRECT_BRANCH_LOOKUP_FAILED");
    assert.equal(fetchCount, 1);
  } finally {
    prisma.deliveryOrder.findUnique = originalFindUnique;
    globalThis.fetch = originalFetch;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalMaxAttempts === undefined) delete process.env.NCM_HTTP_MAX_ATTEMPTS;
    else process.env.NCM_HTTP_MAX_ATTEMPTS = originalMaxAttempts;
  }
});

test("returns the NCM rejection reason when a redirect is rejected", async () => {
  const originalFindUnique = prisma.deliveryOrder.findUnique;
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalMaxAttempts = process.env.NCM_HTTP_MAX_ATTEMPTS;
  let fetchCount = 0;

  prisma.deliveryOrder.findUnique = async () => ({
    id: "delivery-1",
    orderId: "order-1",
    ncmOrderId: 123,
    vendorReference: "vendor-1",
    codAmount: 1550,
    order: { address: {} },
  });
  globalThis.fetch = async (url, options) => {
    fetchCount += 1;
    assert.equal(new URL(url).pathname, "/api/v2/vendor/order/redirect");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), {
      pk: 123,
      name: "Customer",
      phone: "9800000000",
      address: "Pokhara",
      vendorOrderid: "vendor-1",
    });
    return Response.json({ success: false, message: "Destination branch is unavailable" });
  };
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  process.env.NCM_API_TOKEN = "test-token";
  process.env.NCM_HTTP_MAX_ATTEMPTS = "1";

  try {
    const res = createResponse();
    await postNcmAdminRedirectOrder({
      params: { deliveryId: "delivery-1" },
      body: { name: "Customer", phone: "9800000000", address: "Pokhara" },
      auth: { accountId: "admin-1", role: "ADMIN" },
      get: () => "test",
    }, res);

    assert.equal(res.statusCode, 422);
    assert.equal(res.body.code, "NCM_REDIRECT_REJECTED");
    assert.equal(res.body.message, "NCM rejected the redirect request: Destination branch is unavailable");
    assert.equal(fetchCount, 1);
  } finally {
    prisma.deliveryOrder.findUnique = originalFindUnique;
    globalThis.fetch = originalFetch;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalMaxAttempts === undefined) delete process.env.NCM_HTTP_MAX_ATTEMPTS;
    else process.env.NCM_HTTP_MAX_ATTEMPTS = originalMaxAttempts;
  }
});

test("maps an NCM HTTP 400 redirect rejection to a validation response", async () => {
  const originalFindUnique = prisma.deliveryOrder.findUnique;
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalMaxAttempts = process.env.NCM_HTTP_MAX_ATTEMPTS;

  prisma.deliveryOrder.findUnique = async () => ({
    id: "delivery-1",
    orderId: "order-1",
    ncmOrderId: 123,
    vendorReference: "vendor-1",
    codAmount: 1550,
    order: { address: {} },
  });
  globalThis.fetch = async () => Response.json(
    { detail: "The destination branch is invalid" },
    { status: 400 },
  );
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  process.env.NCM_API_TOKEN = "test-token";
  process.env.NCM_HTTP_MAX_ATTEMPTS = "1";

  try {
    const res = createResponse();
    await postNcmAdminRedirectOrder({
      params: { deliveryId: "delivery-1" },
      body: { name: "Customer", phone: "9800000000", address: "Pokhara" },
      auth: { accountId: "admin-1", role: "ADMIN" },
      get: () => "test",
    }, res);

    assert.equal(res.statusCode, 422);
    assert.equal(res.body.code, "NCM_REDIRECT_REJECTED");
    assert.equal(res.body.message, "NCM rejected the redirect request: The destination branch is invalid");
  } finally {
    prisma.deliveryOrder.findUnique = originalFindUnique;
    globalThis.fetch = originalFetch;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalMaxAttempts === undefined) delete process.env.NCM_HTTP_MAX_ATTEMPTS;
    else process.env.NCM_HTTP_MAX_ATTEMPTS = originalMaxAttempts;
  }
});

test("warns admins to verify NCM before retrying when redirect outcome is unknown", async () => {
  const originalFindUnique = prisma.deliveryOrder.findUnique;
  const originalFetch = globalThis.fetch;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalMaxAttempts = process.env.NCM_HTTP_MAX_ATTEMPTS;
  let fetchCount = 0;

  prisma.deliveryOrder.findUnique = async () => ({
    id: "delivery-1",
    orderId: "order-1",
    ncmOrderId: 123,
    vendorReference: "vendor-1",
    codAmount: 1550,
    order: { address: {} },
  });
  globalThis.fetch = async (url) => {
    fetchCount += 1;
    if (new URL(url).pathname.endsWith("/branches")) {
      return Response.json({ results: [{ pk: 3, name: "Pokhara" }] });
    }
    return new Response("upstream unavailable", { status: 502 });
  };
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  process.env.NCM_API_TOKEN = "test-token";
  process.env.NCM_HTTP_MAX_ATTEMPTS = "1";

  try {
    const res = createResponse();
    await postNcmAdminRedirectOrder({
      params: { deliveryId: "delivery-1" },
      body: { name: "Customer", phone: "9800000000", address: "Pokhara", destination: 3 },
      auth: { accountId: "admin-1", role: "ADMIN" },
      get: () => "test",
    }, res);

    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, "NCM_REDIRECT_OUTCOME_UNKNOWN");
    assert.match(res.body.message, /verify the order in NCM before retrying/i);
    assert.equal(fetchCount, 2);
  } finally {
    prisma.deliveryOrder.findUnique = originalFindUnique;
    globalThis.fetch = originalFetch;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalMaxAttempts === undefined) delete process.env.NCM_HTTP_MAX_ATTEMPTS;
    else process.env.NCM_HTTP_MAX_ATTEMPTS = originalMaxAttempts;
  }
});

const createResponse = () => ({
  statusCode: 200,
  body: null,
  status(statusCode) {
    this.statusCode = statusCode;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});
