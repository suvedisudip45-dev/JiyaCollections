import assert from "node:assert/strict";
import test from "node:test";
import { createCodTransferTicket, createExchangeOrder, createOrder, extractNcmCharge, extractNcmDeliveryCharge, extractNcmDeliveryPricing, extractNcmPaymentStatus, getNcmErrorMessage, getNcmResponseRejection, normalizeNcmPackageName, requestNcm, requestOrderReturnOnce, shippingRateTypeForNcm, validateCodTransferBankDetails } from "../services/ncmClient.js";
import {
  STATUS_MAP,
  assignmentStatusFromNcmStatus,
  buildDeliveryInput,
  buildNcmOrderPayload,
  deliveryTypeForNcm,
  generateVendorReference,
  getCarrierBookingAssignmentStatus,
  isDeliveryOrderOwner,
  normalizeDeliveryOrderAmounts,
  normalizePackageWeight,
  normalizeDeliveryStatus,
  parseBoolean,
  webhookIdentifiers,
  validateNcmWebhookPayload,
  sanitizeNcmWebhookPayload,
  statusEventKey,
  validateNcmDeliveryPackageDetails,
} from "../services/deliveryService.js";
import { createOrderIdentity } from "../utils/orderReference.js";

const restoreEnv = (name, value) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

test("NCM COD bank details validate text names and digit-only account numbers", () => {
  assert.deepEqual(validateCodTransferBankDetails({
    bankName: "  Nepal Bank Ltd. ",
    bankAccountName: "राम प्रसाद शर्मा",
    bankAccountNumber: "001234567",
  }), {
    bankName: "Nepal Bank Ltd.",
    bankAccountName: "राम प्रसाद शर्मा",
    bankAccountNumber: "001234567",
  });

  test("NCM delivery-charge extraction ignores generic amount and COD-like charge fields", () => {
    assert.equal(extractNcmDeliveryCharge({ amount: 1400, charge: 250, cod_charge: 990 }), null);
    assert.equal(extractNcmDeliveryCharge({ data: { delivery_charge: "125.50" } }), 125.5);
    assert.equal(extractNcmDeliveryCharge({ delivery_charge: "-1" }), null);
    assert.equal(extractNcmPaymentStatus({ payment_status: "Completed" }), "COMPLETED");
    assert.equal(extractNcmPaymentStatus({ data: { paymentStatus: "Pending" } }), "PENDING");
  });

  for (const bankDetails of [
    { bankName: "Bank 1", bankAccountName: "Account Holder", bankAccountNumber: "12345" },
    { bankName: "Bank Name", bankAccountName: "Holder 2", bankAccountNumber: "12345" },
    { bankName: "Bank Name", bankAccountName: "Account Holder", bankAccountNumber: "12-345" },
    { bankName: "Bank Name", bankAccountName: "Account Holder", bankAccountNumber: "1e10" },
  ]) {
    assert.throws(
      () => validateCodTransferBankDetails(bankDetails),
      (error) => error.code === "INVALID_COD_BANK_DETAILS" && error.statusCode === 400,
    );
  }
});

test("NCM COD transfer ticket follows the documented endpoint and JSON field names", async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  let request;

  process.env.NCM_API_TOKEN = "test-server-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url, options) => {
    request = { url: String(url), options };
    return new Response(JSON.stringify({ message: "COD ticket created", ticket: 124 }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const result = await createCodTransferTicket({
      bankName: "Nepal Bank Limited",
      bankAccountName: "John Doe",
      bankAccountNumber: "001234567",
    });
    assert.equal(request.url, "https://ncm.test/api/v2/vendor/ticket/cod/create");
    assert.equal(request.options.method, "POST");
    assert.equal(request.options.headers.Authorization, "Token test-server-token");
    assert.deepEqual(JSON.parse(request.options.body), {
      bankName: "Nepal Bank Limited",
      bankAccountName: "John Doe",
      bankAccountNumber: "001234567",
    });
    assert.equal(result.data.ticket, 124);
  } finally {
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  }
});

test("NCM client sends server-side token and JSON payload", async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  let request;

  process.env.NCM_API_TOKEN = "test-server-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url, options) => {
    request = { url: String(url), options };
    return new Response(JSON.stringify({ Message: "Order Successfully Created", orderid: 77 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const result = await createOrder({ name: "Test Customer", phone: "9800000000" });
    assert.equal(result.data.orderid, 77);
    assert.equal(request.options.headers.Authorization, "Token test-server-token");
    assert.equal(request.options.method, "POST");
    assert.deepEqual(JSON.parse(request.options.body), { name: "Test Customer", phone: "9800000000" });
  } finally {
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  }
});

test("NCM client classifies non-2xx responses without leaking response secrets", async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  process.env.NCM_API_TOKEN = "test-server-token";
  global.fetch = async () => new Response(JSON.stringify({ detail: "invalid token" }), { status: 401 });

  try {
    await assert.rejects(() => requestNcm("/api/v1/order", { query: { id: 10 } }), (error) => {
      assert.equal(error.code, "NCM_HTTP_401");
      assert.equal(error.httpStatus, 401);
      return true;
    });
  } finally {
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
  }
});

test("delivery mapping and event keys are deterministic", () => {
  assert.equal(deliveryTypeForNcm("Door2Door"), "Door2Door");
  assert.equal(deliveryTypeForNcm("invalid"), "Door2Door");
  assert.equal(STATUS_MAP.Delivered, "DELIVERED");
  assert.equal(statusEventKey({ orderId: "77", status: "Delivered", timestamp: "2026-09-16T00:00:00Z", event: "delivery_completed" }), statusEventKey({ orderId: "77", status: "Delivered", timestamp: "2026-09-16T00:00:00Z", event: "delivery_completed" }));
});

test("delivery ownership uses distributor assignment for auto-allocated orders", () => {
  const distributorId = "distributor-1";
  const order = { distributorId: null, manufacturerId: null };
  const assignment = { distributorId, manufacturerId: null };

  assert.equal(isDeliveryOrderOwner({ order, assignment, distributorId }), true);
  assert.equal(isDeliveryOrderOwner({
    order: { ...order, distributorId: "distributor-2" },
    assignment,
    distributorId,
  }), false);
  assert.equal(isDeliveryOrderOwner({
    order,
    assignment: { distributorId: "distributor-2", manufacturerId: null },
    distributorId,
  }), false);
});

test("NCM vendor reference matches the customer-facing order reference", () => {
  const orderReference = "E6A2E77B53A78";
  assert.equal(generateVendorReference({ order: { orderReference } }), orderReference);
  assert.throws(() => generateVendorReference({ order: { id: "internal-order-id" } }), /Order reference is required/);
});

test("new orders receive a unique carrier-compatible customer reference", () => {
  const first = createOrderIdentity();
  const second = createOrderIdentity();

  assert.match(first.orderReference, /^[A-F0-9]{15}$/);
  assert.equal(first.orderReference.length, 15);
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.orderReference, second.orderReference);
});

test("NCM status mapping updates assignment state for manufacturer dashboards", () => {
  assert.equal(assignmentStatusFromNcmStatus("Pickup Complete"), "picked_up");
  assert.equal(assignmentStatusFromNcmStatus("Dispatched"), "in_transit");
  assert.equal(assignmentStatusFromNcmStatus("Delivered"), "delivered");
  assert.equal(assignmentStatusFromNcmStatus("Sent for Pickup"), "ready_for_pickup");
  assert.equal(assignmentStatusFromNcmStatus("Unknown Status"), null);
});

test("NCM webhook variations normalize and resolve all supported identifiers", () => {
  assert.equal(normalizeDeliveryStatus("order_arrived").assignmentStatus, "arrived_at_destination");
  assert.equal(normalizeDeliveryStatus("pickup_completed").assignmentStatus, "picked_up");
  assert.equal(normalizeDeliveryStatus("delivery_completed").assignmentStatus, "delivered");
  assert.equal(normalizeDeliveryStatus("Delivered").deliveryState, "DELIVERED");
  assert.equal(normalizeDeliveryStatus("dElIvErEd").deliveryState, "DELIVERED");
  assert.equal(normalizeDeliveryStatus("", "delivery_completed").deliveryState, "DELIVERED");
  assert.deepEqual(normalizeDeliveryStatus("Arrived at Pokhara Branch"), {
    deliveryState: "ARRIVED_AT_DESTINATION",
    assignmentStatus: "arrived_at_destination",
    fulfillmentStatus: "arrived_at_destination",
    canonicalStatus: "Arrived",
    destinationBranchName: "Pokhara Branch",
  });
  assert.equal(
    normalizeDeliveryStatus("arrived at Pokhara Branch", "order_arrived").destinationBranchName,
    "Pokhara Branch"
  );
  assert.equal(normalizeDeliveryStatus("not delivered").deliveryState, "NEEDS_RECONCILIATION");
  assert.equal(normalizeDeliveryStatus("undelivered").deliveryState, "NEEDS_RECONCILIATION");
  assert.equal(normalizeDeliveryStatus("delivery incomplete").deliveryState, "NEEDS_RECONCILIATION");
  assert.equal(normalizeDeliveryStatus("Not delivered", "delivery_completed").deliveryState, "NEEDS_RECONCILIATION");
  assert.equal(normalizeDeliveryStatus("Delivered", "order_return").deliveryState, "NEEDS_RECONCILIATION");
  assert.deepEqual(
    webhookIdentifiers({ order_id: 4935, vref_id: "NCM9E9A907A74CF", orderId: "internal-order" }),
    ["4935", "internal-order", "NCM9E9A907A74CF"]
  );
});

test("NCM webhook payload validation bounds bulk IDs and ignores malformed identifiers", () => {
  const single = validateNcmWebhookPayload({
    order_id: "123456",
    status: "Delivered",
    timestamp: "2024-01-15T10:30:00Z",
    event: "delivery_completed",
  });
  assert.equal(single.valid, true);
  assert.deepEqual(single.identifiers, ["123456"]);
  assert.equal(single.invalidIdentifierCount, 0);

  const bulk = validateNcmWebhookPayload({
    order_ids: ["123456", { unexpected: true }, 123457],
    status: "Dispatched",
    event: "order_dispatched",
  });
  assert.equal(bulk.valid, true);
  assert.deepEqual(bulk.identifiers, ["123456", "123457"]);
  assert.equal(bulk.invalidIdentifierCount, 1);

  const oversized = validateNcmWebhookPayload({
    order_ids: Array.from({ length: 101 }, (_, index) => String(index + 1)),
    status: "Dispatched",
  });
  assert.equal(oversized.valid, false);
  assert.equal(oversized.statusCode, 413);
});

test("NCM webhook payload validation rejects non-string status and event fields", () => {
  assert.equal(validateNcmWebhookPayload({ order_id: "123", status: 1 }).valid, false);
  assert.equal(validateNcmWebhookPayload({ order_ids: "123", status: "Delivered" }).valid, false);
  assert.equal(validateNcmWebhookPayload({ order_id: "123" }).valid, false);
  assert.deepEqual(webhookIdentifiers({ order_id: { id: "123" }, order_ids: [123] }), ["123"]);
});

test("stored NCM webhook payloads redact authentication fields", () => {
  assert.deepEqual(sanitizeNcmWebhookPayload({
    order_id: "123",
    status: "Delivered",
    token: "do-not-store",
    metadata: { authorization: "do-not-store-either" },
  }), {
    order_id: "123",
    status: "Delivered",
    token: "[REDACTED]",
    metadata: { authorization: "[REDACTED]" },
  });
});

test("delivery payload auto-fills packaging metadata and keeps it editable", () => {
  const order = {
    id: "ord_123",
    orderReference: "ORD123456789ABC",
    amount: 1500,
    address: JSON.stringify({
      city: "Kathmandu",
      phone: "9800000000",
      name: "Ram Shrestha",
      street: "Boudha",
      deliveryInstruction: "Leave at the gate",
    }),
    items: JSON.stringify([
      {
        name: "Cotton Shirt",
        productType: "Apparel",
        category: ["Men", "Women", "Kids"],
        description: "Premium cotton shirt",
        quantity: 1,
      },
    ]),
  };

  const manufacturer = {
    id: "mfg_123",
    ncmPickupBranch: "KTM",
  };

  const input = buildDeliveryInput({
    order,
    assignment: { id: "assign_123" },
    manufacturer,
    packagingMeta: {
      productType: "Shirt",
      productDescription: "Premium cotton shirt",
      packageType: "Box",
      isFragile: false,
      deliveryInstruction: "Handle with care and leave at the gate",
    },
  });

  assert.equal(input.productType, "Shirt");
  assert.equal(input.packageDescription, "Premium cotton shirt | Standard");
  assert.equal(input.packageType, "Box");
  assert.equal(input.instruction, "Handle with care and leave at the gate");
});

test("NCM package description includes dimensions and quality packaging notes", () => {
  const input = buildDeliveryInput({
    order: {
      id: "ord_dimensions",
      orderReference: "ORDDIMS12345678",
      amount: 1500,
      address: JSON.stringify({ city: "Kathmandu", phone: "9800000000", name: "Ram Shrestha", street: "Boudha" }),
      items: JSON.stringify([{ name: "Cotton Shirt" }]),
    },
    assignment: { id: "assign_dimensions" },
    manufacturer: { id: "hub_1", ncmPickupBranch: "KTM" },
    packagingMeta: {
      packageDimensions: "30 x 20 x 5 cm",
      packagingNotes: "Ironed and wrapped in waterproof polybag",
    },
  });

  assert.match(input.packageDescription, /Dimensions: 30 x 20 x 5 cm/);
  assert.match(input.packageDescription, /Ironed and wrapped in waterproof polybag/);
  assert.equal(normalizePackageWeight("0.8 kg"), 0.8);
  assert.equal(normalizePackageWeight("invalid"), null);
});

test("NCM package name is limited to the carrier's 50-character maximum", () => {
  assert.equal(normalizeNcmPackageName("Carton"), "Carton");
  assert.equal(normalizeNcmPackageName("  "), "Box");
  assert.equal(normalizeNcmPackageName("Package type ".repeat(6)).length, 50);
});

test("NCM delivery package fields are rejected when they exceed the 50-character limit", () => {
  assert.equal(validateNcmDeliveryPackageDetails({
    productDescription: "A".repeat(50),
    packageType: "B".repeat(50),
  }), "B".repeat(50));
  assert.throws(() => validateNcmDeliveryPackageDetails({
    productDescription: "A".repeat(51),
    packageType: "Box",
  }), (error) => error.code === "NCM_PACKAGE_DESCRIPTION_TOO_LONG");
  assert.throws(() => validateNcmDeliveryPackageDetails({
    productDescription: "Clothing item",
    packageType: "Package ".repeat(7),
  }), (error) => error.code === "NCM_PACKAGE_NAME_TOO_LONG");
});

test("packaging fragile values preserve explicit false", () => {
  assert.equal(parseBoolean("false"), false);
  assert.equal(parseBoolean("true"), true);
  assert.equal(parseBoolean(false), false);
});

test("NCM shipping-rate types use documented values", () => {
  assert.equal(shippingRateTypeForNcm("Door2Door"), "Pickup/Collect");
  assert.equal(shippingRateTypeForNcm("Branch2Door"), "Send Branch2Door");
  assert.equal(shippingRateTypeForNcm("Door2Branch"), "D2B");
  assert.equal(shippingRateTypeForNcm("Branch2Branch"), "B2B");
});

test("carrier booking failures do not advance assignment to ready_for_pickup", () => {
  assert.equal(getCarrierBookingAssignmentStatus({ success: true, currentStatus: "package_details_complete" }), "ready_for_pickup");
  assert.equal(getCarrierBookingAssignmentStatus({ success: false, currentStatus: "package_details_complete" }), "package_details_complete");
  assert.equal(getCarrierBookingAssignmentStatus({ success: false, currentStatus: "ready_for_pickup" }), "ready_for_pickup");
});

test("NCM booking keeps the system COD final and excludes the admin-paid delivery fee", () => {
  const payload = buildNcmOrderPayload({
    input: {
      name: "Customer",
      phone: "9800000000",
      address: {},
      codAmount: 1469,
      customerAddress: "Janakpur",
      vendorReference: "NCM123",
      deliveryType: "Door2Door",
      packageDescription: "Jeans | Jeans | Box | Fragile",
      packageType: "Box",
      isFragile: true,
    },
    delivery: { packageWeight: 0.87 },
    origin: "SANKHU",
    destination: "JANAKPUR",
  });

  assert.equal(payload.cod_charge, "1469");
  assert.equal(payload.fbranch, "SANKHU");
  assert.equal(payload.branch, "JANAKPUR");
  assert.equal(payload.package, "Jeans | Jeans | Box | Fragile");
  assert.equal(payload.package_type, "Box");
  assert.equal(payload.handling, "Fragile");

  const nonFragilePayload = buildNcmOrderPayload({
    input: {
      name: "Customer",
      phone: "9800000000",
      address: {},
      codAmount: 1469,
      customerAddress: "Janakpur",
      vendorReference: "NCM124",
      deliveryType: "Door2Door",
      packageDescription: "Jeans | Jeans | Box | Standard",
      packageType: "Box",
      isFragile: false,
    },
    delivery: { packageWeight: 0.87 },
    origin: "SANKHU",
    destination: "JANAKPUR",
  });
  assert.equal(nonFragilePayload.package_type, "Box");
  assert.equal(nonFragilePayload.handling, "Non-Fragile");
});

test("delivery database amounts normalize serialized price strings to Prisma Float values", () => {
  assert.deepEqual(normalizeDeliveryOrderAmounts({
    itemAmount: "1640",
    codAmount: "1640",
  }), {
    itemAmount: 1640,
    codAmount: 1640,
  });
  assert.deepEqual(normalizeDeliveryOrderAmounts({
    itemAmount: "1640.25",
    codAmount: "1640.25",
  }), {
    itemAmount: 1640.25,
    codAmount: 1640.25,
  });

  for (const invalidAmount of ["", "NaN", "Infinity", "-1", "1,640"]) {
    assert.throws(
      () => normalizeDeliveryOrderAmounts({ itemAmount: invalidAmount, codAmount: "0" }),
      (error) => error.code === "DELIVERY_AMOUNT_INVALID",
    );
  }
});

test("shipping-rate client normalizes legacy delivery type values", async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  let requestedUrl = "";
  process.env.NCM_API_TOKEN = "test-server-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify({ charge: "100" }), { status: 200 });
  };

  try {
    const { getShippingRate } = await import("../services/ncmClient.js");
    await getShippingRate({ creation: "KATHMANDU", destination: "POKHARA", type: "Door2Door" });
    assert.equal(new URL(requestedUrl).searchParams.get("type"), "Pickup/Collect");
  } finally {
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  }
});

test("NCM exchange client uses the documented vendor exchange endpoint and original order ID", async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  let request;

  process.env.NCM_API_TOKEN = "test-server-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url, options) => {
    request = { url: String(url), options };
    return new Response(JSON.stringify({ message: "Exchange orders created", cust_order: 4567, ven_order: 4568 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const result = await createExchangeOrder({ pk: 747 });
    assert.equal(result.data.cust_order, 4567);
    assert.equal(result.data.ven_order, 4568);
    assert.equal(request.url, "https://ncm.test/api/v2/vendor/order/exchange-create");
    assert.equal(request.options.headers.Authorization, "Token test-server-token");
    assert.deepEqual(JSON.parse(request.options.body), { pk: 747 });
  } finally {
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  }
});

test("NCM return client uses the documented vendor return endpoint and payload without retrying", async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  let request;
  process.env.NCM_API_TOKEN = "test-server-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url, options) => {
    request = { url: String(url), options };
    return new Response(JSON.stringify({ order: 747, vendor_return: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const result = await requestOrderReturnOnce({ pk: 747, comment: "Return requested" });
    assert.equal(result.data.vendor_return, true);
    assert.equal(request.url, "https://ncm.test/api/v2/vendor/order/return");
    assert.equal(request.options.method, "POST");
    assert.equal(request.options.headers.Authorization, "Token test-server-token");
    assert.deepEqual(JSON.parse(request.options.body), { pk: 747, comment: "Return requested" });
  } finally {
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
  }
});

test("NCM errors preserve partner response detail and carrier charges normalize", () => {
  assert.equal(
    getNcmErrorMessage({ message: "NCM request failed with HTTP 400", response: { detail: "Invalid vendor order" } }),
    "NCM request failed with HTTP 400: Invalid vendor order",
  );
  const validationError = getNcmErrorMessage({
    message: "NCM request failed with HTTP 400",
    response: {
      Message: {},
      Error: {
        vref_id: "Vendor Reference ID Too Long",
        instruction: "Instruction Too Long. 100 characters maximum.",
      },
    },
  });
  assert.match(validationError, /Vendor Reference ID Too Long/);
  assert.match(validationError, /Instruction Too Long/);
  assert.equal(extractNcmCharge({ data: { delivery_charge: "145.50" } }), 145.5);
  assert.equal(extractNcmCharge({ data: { delivery_charge: "unknown" } }), null);
  assert.deepEqual(extractNcmDeliveryPricing({
    data: { delivery_charge: "199.00", delivery_discount: "39.80" },
  }), {
    chargeBeforeDiscount: 199,
    discountAmount: 39.8,
    actualCharge: 159.2,
  });
  assert.deepEqual(extractNcmDeliveryPricing({
    data: { delivery_charge: "159.20", original_delivery_charge: "199.00", discount_amount: "39.80" },
  }), {
    chargeBeforeDiscount: 199,
    discountAmount: 39.8,
    actualCharge: 159.2,
  });
  assert.deepEqual(extractNcmDeliveryPricing({
    data: { delivery_charge: "199.00", discount: "39.80" },
  }, { allowGenericDiscount: true }), {
    chargeBeforeDiscount: 199,
    discountAmount: 39.8,
    actualCharge: 159.2,
  });
  assert.equal(extractNcmDeliveryPricing({ data: { delivery_charge: "unknown" } }), null);
  assert.equal(getNcmResponseRejection({ success: false, detail: "Order is not eligible for return" }), "Order is not eligible for return");
  assert.equal(getNcmResponseRejection({ order: 4041, vendor_return: false, message: "Return was not marked" }), "Return was not marked");
  assert.equal(getNcmResponseRejection({ Message: "Exchange orders created" }), null);
});

test("NCM client retries bounded 5xx responses and returns attempt history", async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const originalRetryDelay = process.env.NCM_HTTP_RETRY_DELAY_MS;
  let calls = 0;
  process.env.NCM_API_TOKEN = "test-server-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  process.env.NCM_HTTP_RETRY_DELAY_MS = "0";
  global.fetch = async () => {
    calls += 1;
    return calls === 1
      ? new Response(JSON.stringify({ detail: "temporary outage" }), { status: 503 })
      : new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  try {
    const result = await requestNcm("/retry-test");
    assert.equal(calls, 2);
    assert.equal(result.data.ok, true);
    assert.deepEqual(result.attemptHistory.map((attempt) => attempt.result), ["SERVER_ERROR", "SUCCESS"]);
  } finally {
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
    restoreEnv("NCM_HTTP_RETRY_DELAY_MS", originalRetryDelay);
  }
});

test("NCM client does not retry a mutating POST after an ambiguous 5xx response", async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const originalRetryDelay = process.env.NCM_HTTP_RETRY_DELAY_MS;
  let calls = 0;
  process.env.NCM_API_TOKEN = "test-server-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  process.env.NCM_HTTP_RETRY_DELAY_MS = "0";
  global.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ detail: "temporary outage" }), { status: 503 });
  };

  try {
    await assert.rejects(() => createOrder({ name: "Test Customer" }), (error) => {
      assert.match(error.message, /HTTP 503/);
      assert.equal(error.outcomeUnknown, true);
      return true;
    });
    assert.equal(calls, 1);
  } finally {
    global.fetch = originalFetch;
    restoreEnv("NCM_API_TOKEN", originalToken);
    restoreEnv("NCM_API_BASE_URL", originalBaseUrl);
    restoreEnv("NCM_HTTP_RETRY_DELAY_MS", originalRetryDelay);
  }
});