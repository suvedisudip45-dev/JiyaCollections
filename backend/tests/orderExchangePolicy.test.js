import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import { isBeforeNcmHandoff } from "../services/orderCancellationService.js";
import { calculateCustomerReturnRefundPolicy, createCustomerReturnRequest, decideCustomerReturnRequest, nextCustomerReturnNcmState, resolveCustomerReturnNcmState, returnItemsFromOrder } from "../services/customerReturnWorkflowService.js";
import { getExchangeCustomerSettlementAmount } from "../services/exchangeCustomerSettlement.js";
import { applyExchangeNcmStatus, buildExchangeConversionReturnItems, buildExchangeNcmReturnComment, calculateExchangeCancellationSettlement, calculateExchangeItemValues, createAdminExchangeRequest, createCustomerExchangeRequest, decideCustomerExchangeRequest, dispatchExchangeOriginalItemToCustomer, isExchangeReturnReceiptConfirmed, listAdminExchangeRequests, listCustomerExchangeReplacementOptions, mapExchangeNcmStatus, normalizeNcmExchangeCodAmount, reconcileCustomerExchange, recordExchangeReplacementRecovery, registerNcmExchangeWaybills, requestHashFor, resolveCustomerExchangeException, snapshotReplacementItems, snapshotRequestedItems, submitApprovedExchange, submitDistributorApprovedExchange, toAdminExchangeRequestDto } from "../services/orderExchangeService.js";
import { assertCustomerReturnExchangeWindowOpen, snapshotReturnExchangeWindow } from "../services/productReturnExchangeWindow.js";
import { redactCustomerReturnExchangeEvidence } from "../utils/customerReturnExchangeEvidence.js";
import {
  getOriginalDeliveryDistributorId,
  isOrderDeliveredForReturnExchange,
  resolveReturnExchangeRoute,
} from "../services/returnExchangeRouting.js";
import { ACTIVE_EXCHANGE_CLAIM_STATES, ACTIVE_RETURN_CLAIM_STATES, getDeliveredExchangeReplacementItems, lockAndGetOrderReturnExchangeClaims } from "../services/returnExchangeClaims.js";
import { canAutomaticallyCreateNcmExchange, compareNcmReplacementItems } from "../services/ncmExchangeReplacementVerification.js";
import {
  createReturnExchangeSettlementPayable,
  resolveReturnExchangeSettlementRate,
} from "../services/returnExchangeSettlementService.js";

const stubMethod = (t, target, name, implementation) => {
  const original = target[name];
  target[name] = implementation;
  t.after(() => {
    target[name] = original;
  });
};

const originalNcmStatusHistoryCreateMany = prisma.ncmStatusHistory.createMany;
beforeEach(() => {
  prisma.ncmStatusHistory.createMany = async () => ({ count: 1 });
});
afterEach(() => {
  prisma.ncmStatusHistory.createMany = originalNcmStatusHistoryCreateMany;
});

test("return and exchange routing follows the completed delivery channel", () => {
  assert.deepEqual(resolveReturnExchangeRoute({
    assignment: { distributorId: "dist-1", deliveryType: "SELF_DELIVERY" },
    deliveryOrder: null,
  }), { route: "DISTRIBUTOR", distributorId: "dist-1" });

  assert.deepEqual(resolveReturnExchangeRoute({
    assignment: { distributorId: "dist-1", deliveryType: "NCM" },
    deliveryOrder: { ncmOrderId: 123, deliveryType: "Door2Door" },
  }), { route: "NCM", distributorId: null });

  assert.deepEqual(resolveReturnExchangeRoute({
    assignment: { distributorId: "dist-1", deliveryType: null },
    deliveryOrder: null,
    order: {
      orderType: "DIRECT_DISTRIBUTOR",
      directOrderType: "HUB_VISIT",
      distributorId: "dist-1",
    },
  }), { route: "DISTRIBUTOR", distributorId: "dist-1" });

  assert.equal(resolveReturnExchangeRoute({
    assignment: { distributorId: "dist-1", deliveryType: null },
    deliveryOrder: null,
    order: {
      orderType: "DIRECT_DISTRIBUTOR",
      directOrderType: "PHONE_ORDER",
      distributorId: "dist-1",
    },
  }), null);

  assert.equal(resolveReturnExchangeRoute({
    assignment: { distributorId: "dist-2", deliveryType: null },
    deliveryOrder: null,
    order: {
      orderType: "DIRECT_DISTRIBUTOR",
      directOrderType: "HUB_VISIT",
      distributorId: "dist-1",
    },
  }), null);

  assert.equal(resolveReturnExchangeRoute({
    assignment: { distributorId: null, deliveryType: "SELF_DELIVERY" },
    deliveryOrder: null,
  }), null);
});

test("customer return and exchange requests require server-created image evidence", async () => {
  const request = {
    orderId: "order-1",
    customerId: "customer-1",
    requestKey: "request-key",
    items: [{ productId: "product-1", size: "M", color: "Blue", quantity: 1 }],
  };
  await assert.rejects(
    createCustomerReturnRequest({ ...request, reason: "Damaged item", actorRole: "CUSTOMER" }),
    { code: "EVIDENCE_IMAGE_REQUIRED" },
  );
  await assert.rejects(
    createCustomerExchangeRequest({
      ...request,
      reasonCode: "DEFECTIVE",
      replacementItems: [{ productId: "product-1", size: "M", color: "Blue", quantity: 1 }],
      actorRole: "CUSTOMER",
    }),
    { code: "EVIDENCE_IMAGE_REQUIRED" },
  );
});

test("fulfillment evidence projections omit private image references and hashes", () => {
  const record = {
    id: "return-1",
    events: [{
      eventType: "CUSTOMER_EVIDENCE_SUBMITTED",
      metadata: {
        reason: "Additional proof",
        evidence: [{ publicId: "private/asset", format: "jpg", sha256: "a".repeat(64) }],
        evidenceFingerprints: ["a".repeat(64)],
      },
    }],
  };
  const projected = redactCustomerReturnExchangeEvidence(record);
  assert.deepEqual(projected.events[0].metadata, { reason: "Additional proof" });
  assert.equal(JSON.stringify(projected).includes("private/asset"), false);
  assert.equal(JSON.stringify(projected).includes("a".repeat(64)), false);
});

test("Admin evidence requests hold exchange claims until customer follow-up", async (t) => {
  let current = { id: "exchange-1", orderId: "order-1", customerId: null, status: "REQUESTED" };
  const events = [];
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => current,
      updateMany: async ({ data }) => {
        current = { ...current, ...data };
        return { count: 1 };
      },
    },
    orderExchangeEvent: {
      create: async ({ data }) => {
        events.push(data);
        return data;
      },
    },
  };
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));

  const result = await decideCustomerExchangeRequest({
    requestId: current.id,
    adminId: "admin-1",
    decision: "REQUEST_EVIDENCE",
    reason: "Please include a photo of the damaged seam.",
  });
  assert.equal(result.request.status, "AWAITING_CUSTOMER_EVIDENCE");
  assert.equal(events[0].eventType, "ADMIN_REQUESTED_EVIDENCE");
  assert.ok(ACTIVE_EXCHANGE_CLAIM_STATES.includes("AWAITING_CUSTOMER_EVIDENCE"));
  assert.ok(ACTIVE_RETURN_CLAIM_STATES.includes("AWAITING_CUSTOMER_EVIDENCE"));
  await assert.rejects(
    decideCustomerExchangeRequest({
      requestId: current.id,
      adminId: "admin-1",
      decision: "REQUEST_EVIDENCE",
      reason: "Please add one more image.",
    }),
    { code: "EXCHANGE_ALREADY_REVIEWED" },
  );
});

test("return and exchange eligibility accepts a distributor-confirmed delivered assignment", () => {
  assert.equal(isOrderDeliveredForReturnExchange({
    order: { status: "In Transit" },
    assignment: { status: "delivered", deliveredAt: new Date() },
  }), true);
  assert.equal(isOrderDeliveredForReturnExchange({
    order: { status: "In Transit" },
    assignment: { status: "on_the_way", deliveredAt: null },
  }), false);
});

test("customer exchange options include only available variants at the original delivery distributor", async () => {
  let stockQuery;
  const client = {
    order: {
      findFirst: async ({ where }) => {
        assert.deepEqual(where, { id: "order-1", userId: "customer-1" });
        return {
          id: "order-1",
          userId: "customer-1",
          status: "Delivered",
          items: [{ productId: "product-1" }],
          deliveryOrder: null,
        };
      },
    },
    orderAssignment: {
      findUnique: async () => ({
        distributorId: "distributor-1",
        deliveryType: "SELF_DELIVERY",
        status: "DELIVERED",
      }),
    },
    inventoryBalance: {
      findMany: async (query) => {
        stockQuery = query;
        return [
          {
            quantityOnHand: 4,
            reservedQuantity: 1,
            inventorySku: {
              id: "sku-1",
              productId: "product-1",
              size: "M",
              color: "Blue",
              skuCode: "SKU-M-BLUE",
              product: { id: "product-1", name: "Shirt", price: 100, image: [] },
            },
          },
          {
            quantityOnHand: 2,
            reservedQuantity: 2,
            inventorySku: {
              id: "sku-2",
              productId: "product-1",
              size: "L",
              color: "Blue",
              skuCode: "SKU-L-BLUE",
              product: { id: "product-1", name: "Shirt", price: 100, image: [] },
            },
          },
        ];
      },
    },
    distributor: {
      findUnique: async () => ({ id: "distributor-1", name: "Original Distributor" }),
    },
  };

  const result = await listCustomerExchangeReplacementOptions({
    customerId: "customer-1",
    orderId: "order-1",
    client,
  });

  assert.equal(stockQuery.where.location.distributorId, "distributor-1");
  assert.deepEqual(stockQuery.where.inventorySku.product.is.id.in, ["product-1"]);
  assert.equal(result.distributor.name, "Original Distributor");
  assert.equal(result.products.length, 1);
  assert.equal(result.products[0].stockQuantity, 3);
  assert.deepEqual(result.products[0].variants.map(({ size, quantity }) => ({ size, quantity })), [
    { size: "M", quantity: 3 },
  ]);
});

test("Admin can create an exchange for a guest Hub Visit sale using its recorded contact", async (t) => {
  const order = {
    id: "hub-order-guest",
    userId: "GUEST_WALK_IN",
    address: { firstName: "Walk-in", lastName: "Customer", phone: "9800000000" },
    items: [{
      productId: "product-1",
      name: "Shirt",
      size: "M",
      color: "Blue",
      quantity: 1,
      purchasedUnitPrice: 100,
      unitCostPrice: 50,
      returnExchangeWindowDays: 0,
    }],
    status: "Delivered",
    date: BigInt(Date.now() - 100 * 24 * 60 * 60 * 1000),
    orderType: "DIRECT_DISTRIBUTOR",
    directOrderType: "HUB_VISIT",
    distributorId: "dist-1",
    manufacturerId: null,
    deliveryOrder: null,
    marketingCardOrder: null,
  };
  const product = { id: "product-1", name: "Shirt", price: 100, costPrice: 50 };
  const createdRequests = [];
  const tx = {
    $queryRaw: async () => [{ id: order.id }],
    order: { findFirst: async () => order },
    orderAssignment: { findUnique: async () => ({ distributorId: "dist-1" }) },
    customerReturn: { findMany: async () => [] },
    orderExchangeRequest: {
      findMany: async () => [],
      create: async ({ data }) => {
        const request = { id: "exchange-guest", ...data };
        createdRequests.push(request);
        return request;
      },
    },
    product: { findMany: async () => [product] },
    orderExchangeEvent: { create: async ({ data }) => data },
  };
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));
  stubMethod(t, prisma.orderExchangeRequest, "findUnique", async () => null);
  stubMethod(t, prisma.order, "findUnique", async () => ({
    userId: "GUEST_WALK_IN",
    address: order.address,
  }));
  stubMethod(t, prisma.user, "findUnique", async () => null);

  const result = await createAdminExchangeRequest({
    adminId: "admin-1",
    orderId: order.id,
    requestKey: "guest-hub-exchange",
    reasonCode: "SIZE_OR_FIT",
    items: [{ productId: "product-1", size: "M", color: "Blue", quantity: 1 }],
  });

  assert.equal(result.request.customerId, null);
  assert.equal(result.request.customerName, "Walk-in Customer");
  assert.equal(result.request.customerPhone, "9800000000");
  assert.equal(result.request.deliveryRoute, "DISTRIBUTOR");
  assert.equal(result.request.distributorId, "dist-1");
  assert.ok(createdRequests[0].items[0].adminReturnExchangeWindowOverrideAt);
  assert.equal(createdRequests.length, 1);
});

test("product return and exchange windows are inclusive at the deadline and closed after it", () => {
  const deadline = new Date("2026-01-31T12:00:00.000Z");
  const item = {
    name: "Shirt",
    returnExchangeWindowDays: 30,
    returnExchangeExpiresAt: deadline.toISOString(),
  };

  assert.doesNotThrow(() => assertCustomerReturnExchangeWindowOpen([item], deadline));
  assert.throws(
    () => assertCustomerReturnExchangeWindowOpen([item], new Date(deadline.getTime() + 1)),
    { code: "RETURN_EXCHANGE_WINDOW_EXPIRED", status: 409 },
  );
  assert.throws(
    () => assertCustomerReturnExchangeWindowOpen([{
      ...item,
      returnExchangeWindowDays: 0,
    }], deadline),
    { code: "RETURN_EXCHANGE_WINDOW_EXPIRED" },
  );
});

test("return and exchange requests snapshot the product window from delivery time", async () => {
  const deliveredAt = new Date("2026-01-01T10:00:00.000Z");
  const items = await snapshotReturnExchangeWindow({
    client: {
      product: {
        findMany: async () => [{ id: "product-1", returnExchangeWindowDays: 30 }],
      },
    },
    order: { date: BigInt(deliveredAt.getTime()), assignment: { deliveredAt } },
    items: [{ productId: "product-1", name: "Shirt", quantity: 1 }],
  });

  assert.equal(items[0].returnExchangeWindowDays, 30);
  assert.equal(items[0].returnExchangeDeliveredAt, "2026-01-01T10:00:00.000Z");
  assert.equal(items[0].returnExchangeExpiresAt, "2026-01-31T10:00:00.000Z");
  assert.throws(
    () => assertCustomerReturnExchangeWindowOpen(items, new Date("2026-01-01T09:59:59.999Z")),
    { code: "RETURN_EXCHANGE_NOT_DELIVERED" },
  );
});

test("customer return creation rejects an expired product window", async (t) => {
  const deliveredAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  const order = {
    id: "expired-return-order",
    orderReference: "RETEXPIRED001",
    userId: "customer-1",
    items: [{
      productId: "product-1",
      name: "Shirt",
      size: "M",
      color: "Blue",
      quantity: 1,
      purchasedUnitPrice: 100,
      returnExchangeWindowDays: 7,
    }],
    address: { phone: "9800000000" },
    status: "Delivered",
    date: BigInt(deliveredAt.getTime()),
    deliveryOrder: null,
    orderType: "ONLINE_STORE",
    manufacturerId: null,
    distributorId: "distributor-1",
  };
  const tx = {
    $queryRaw: async () => [{ id: order.id }],
    customerReturn: {
      findUnique: async () => null,
      findMany: async () => [],
    },
    orderExchangeRequest: { findMany: async () => [] },
    product: { findMany: async () => [] },
  };
  stubMethod(t, prisma.order, "findFirst", async () => order);
  stubMethod(t, prisma.orderAssignment, "findUnique", async () => ({
    distributorId: "distributor-1",
    deliveryType: "SELF_DELIVERY",
    deliveredAt,
  }));
  stubMethod(t, prisma.user, "findUnique", async () => ({ name: "Customer", phone: "9800000000" }));
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));

  await assert.rejects(
    createCustomerReturnRequest({
      customerId: "customer-1",
      orderId: order.id,
      requestKey: "expired-return-request",
      reason: "Changed my mind",
      items: [{ productId: "product-1", size: "M", color: "Blue", quantity: 1 }],
      evidence: [{ publicId: "customer-evidence/proof", format: "jpg", sha256: "a".repeat(64) }],
      actorRole: "CUSTOMER",
    }),
    { code: "RETURN_EXCHANGE_WINDOW_EXPIRED", status: 409 },
  );
});

test("return and exchange use the distributor recorded on the original delivery", () => {
  assert.equal(getOriginalDeliveryDistributorId({
    deliveryOrder: { distributorId: "original-distributor" },
    storedDistributorId: "stored-distributor",
    assignment: { distributorId: "current-distributor" },
  }), "original-distributor");
  assert.equal(getOriginalDeliveryDistributorId({
    storedDistributorId: "stored-distributor",
    assignment: { distributorId: "current-distributor" },
  }), "stored-distributor");
  assert.equal(getOriginalDeliveryDistributorId({
    assignment: { distributorId: "current-distributor" },
  }), "current-distributor");
});

test("return and exchange settlement rates are selected by delivery route and operation", () => {
  const config = {
    ncmReturnSettlementRate: 21,
    ncmExchangeSettlementRate: 34,
    distributorReturnSettlementRate: 17,
    distributorExchangeSettlementRate: 29,
  };

  assert.equal(resolveReturnExchangeSettlementRate(config, "NCM", "RETURN"), 21);
  assert.equal(resolveReturnExchangeSettlementRate(config, "NCM", "EXCHANGE"), 34);
  assert.equal(resolveReturnExchangeSettlementRate(config, "DISTRIBUTOR", "RETURN"), 17);
  assert.equal(resolveReturnExchangeSettlementRate(config, "DISTRIBUTOR", "EXCHANGE"), 29);
  assert.equal(resolveReturnExchangeSettlementRate(null, "NCM", "RETURN"), 0);
  assert.equal(resolveReturnExchangeSettlementRate(config, "UNKNOWN", "RETURN"), 0);
});

test("customer return fee is percentage of returned product value and excludes original delivery charge", () => {
  const policy = calculateCustomerReturnRefundPolicy({
    productValue: "1500.00",
    chargeRatePercent: 10,
    originalDeliveryFee: "120.00",
  });
  assert.equal(policy.snapshot.customerReturnCharge, "150.00");
  assert.equal(policy.snapshot.approvedRefundAmount, "1350.00");
  assert.equal(policy.snapshot.originalDeliveryFeeRefunded, "0.00");
  assert.equal(policy.approvedRefundAmount.toFixed(2), "1350.00");
});

test("exchange-to-return settlement nets only verified exchange cash and preserves the correct party balances", () => {
  assert.deepEqual(calculateExchangeCancellationSettlement({
    approvedReturnRefund: "100.00",
    verifiedExchangeSettlement: "50.00",
  }), {
    approvedReturnRefund: "100.00",
    verifiedExchangeSettlement: "50.00",
    customerPayableAmount: "150.00",
    customerReceivableAmount: "0.00",
    distributorPayableAmount: "0.00",
    distributorReceivableAmount: "50.00",
  });

  assert.deepEqual(calculateExchangeCancellationSettlement({
    approvedReturnRefund: "100.00",
    verifiedExchangeSettlement: "-150.00",
  }), {
    approvedReturnRefund: "100.00",
    verifiedExchangeSettlement: "-150.00",
    customerPayableAmount: "0.00",
    customerReceivableAmount: "50.00",
    distributorPayableAmount: "150.00",
    distributorReceivableAmount: "0.00",
  });

  assert.throws(
    () => calculateExchangeCancellationSettlement({
      approvedReturnRefund: "-1",
      verifiedExchangeSettlement: "10",
    }),
    { code: "EXCHANGE_CANCELLATION_AMOUNT_INVALID" },
  );
});

test("Admin can close an exchange with no physical handoff without inventory or GL posting", async (t) => {
  const request = {
    id: "exchange-unfulfilled",
    status: "APPROVED_FOR_DISTRIBUTOR",
    deliveryRoute: "DISTRIBUTOR",
    cardId: null,
    replacementStockReservedAt: null,
    replacementStockReleasedAt: null,
    replacementStockConsumedAt: null,
    manufacturerReceivedAt: null,
    inspectedAt: null,
    replacementDeliveredAt: null,
    replacementStatus: null,
    returnPickupStatus: null,
    ncmReturnOrderId: null,
    ncmReplacementOrderId: null,
    exchangeJournalEntryId: null,
  };
  let persistedRequest = { ...request };
  const events = [];
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => ({ ...persistedRequest, order: { deliveryOrder: null } }),
      updateMany: async ({ where, data }) => {
        assert.equal(where.id, request.id);
        persistedRequest = { ...persistedRequest, ...data };
        return { count: 1 };
      },
    },
    distributorCashEvent: { findMany: async () => [] },
    orderExchangeEvent: {
      create: async ({ data }) => {
        events.push(data);
        return data;
      },
    },
    systemAuditOutbox: { create: async ({ data }) => ({ id: data.id }) },
  };
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));

  const result = await resolveCustomerExchangeException({
    requestId: request.id,
    adminId: "admin-1",
    actorContext: { actorId: "admin-1", actorRole: "ADMIN" },
    action: "CLOSE_UNFULFILLED",
    reason: "Customer did not hand over item",
  });

  assert.equal(result.request.status, "CLOSED_UNFULFILLED");
  assert.equal(events[0].eventType, "CLOSED_UNFULFILLED");
  assert.equal(events[0].metadata.accountingEffect, "NONE");
  assert.equal(persistedRequest.replacementStockReleasedAt, null);
});

test("Admin retry request notifies the distributor without creating NCM orders", async (t) => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const request = {
    id: "exchange-ncm-exception-retry",
    orderId: "order-1",
    status: "NCM_REJECTED",
    deliveryRoute: "NCM",
    priceDifference: new Prisma.Decimal("0"),
    customerExchangeCharge: new Prisma.Decimal("0"),
    ncmSubmissionAttemptedAt: new Date("2026-12-09T12:15:14.678Z"),
    exchangeJournalEntryId: null,
    order: {
      deliveryOrder: {
        ncmOrderId: 6540,
        vendorReference: "vendor-order-6540",
        distributorId: "dist-1",
      },
    },
  };
  const events = [];
  const attempts = [];
  let persistedRequest = { ...request };
  const transactions = [
    {
      orderExchangeRequest: {
        findUnique: async () => ({ ...persistedRequest, events }),
      },
      distributor: { findUnique: async () => ({ accountId: "distributor-account" }) },
      portalNotification: { createMany: async () => ({ count: 1 }) },
      distributorCashEvent: { findMany: async () => [] },
      orderExchangeEvent: {
        create: async ({ data }) => {
          events.push(data);
          return data;
        },
      },
      systemAuditOutbox: { create: async ({ data }) => ({ id: data.id }) },
    },
    {
      orderExchangeRequest: {
        findUnique: async () => ({ ...persistedRequest }),
        updateMany: async ({ data }) => {
          persistedRequest = { ...persistedRequest, ...data };
          return { count: 1 };
        },
      },
      orderAssignment: { findUnique: async () => ({ distributorId: "dist-1" }) },
      distributorCashEvent: { findFirst: async () => null },
      distributor: {
        findUnique: async () => ({
          name: "Original Distributor",
          phone: "9800000000",
          address: "Main Road",
        }),
      },
      returnExchangeNcmAttempt: {
        findFirst: async () => null,
        count: async () => attempts.length,
        create: async ({ data }) => {
          const attempt = { id: "ncm-attempt-1", ...data };
          attempts.push(attempt);
          return attempt;
        },
      },
      orderExchangeEvent: {
        create: async ({ data }) => {
          events.push(data);
          return data;
        },
      },
    },
    {
      orderExchangeRequest: {
        findUnique: async () => ({ ...persistedRequest }),
        update: async ({ data }) => {
          persistedRequest = { ...persistedRequest, ...data };
          return { ...persistedRequest };
        },
      },
      returnExchangeNcmAttempt: {
        update: async ({ data }) => {
          Object.assign(attempts[0], data);
          return attempts[0];
        },
      },
      orderExchangeEvent: {
        create: async ({ data }) => {
          events.push(data);
          return data;
        },
      },
    },
  ];
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  const requests = [];
  global.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return new Response(JSON.stringify({ detail: "NCM rejected this exchange" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  };
  stubMethod(t, prisma, "$transaction", async (callback) => {
    const tx = transactions.shift();
    assert.ok(tx, "unexpected transaction");
    return callback(tx);
  });
  t.after(() => {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
  });

  const result = await resolveCustomerExchangeException({
    requestId: request.id,
    adminId: "admin-1",
    actorContext: { actorId: "admin-1", actorRole: "ADMIN" },
    action: "RETRY",
    reason: "Retry rejected NCM exchange",
  });

  assert.equal(requests.length, 0);
  assert.equal(attempts.length, 0);
  assert.equal(result.request.status, "NCM_REJECTED");
  assert.equal(result.ncmSubmission, "AWAITING_DISTRIBUTOR_SUBMISSION");
  assert.equal(events[0].eventType, "ADMIN_EXCHANGE_RETRY_REQUESTED");
  assert.equal(events[0].metadata.ncmRetryRequested, true);
});

test("exchange conversion allocates exact cents across inspected quantities", () => {
  const returnItems = buildExchangeConversionReturnItems({
    items: [{
      productId: "product-1",
      size: "M",
      color: "Black",
      quantity: 3,
      unitPrice: "0.10",
    }],
    inspectedItems: [
      { productId: "product-1", size: "M", color: "Black", quantity: 1, condition: "GOOD" },
      { productId: "product-1", size: "M", color: "Black", quantity: 2, condition: "DAMAGED" },
    ],
    deliveryRoute: "DISTRIBUTOR",
    inspectionResult: "RESTOCKABLE",
  });

  assert.deepEqual(returnItems.map(({ quantity, condition, refundAmount }) => ({
    quantity,
    condition,
    refundAmount,
  })), [
    { quantity: 1, condition: "RESTOCKABLE", refundAmount: 0.1 },
    { quantity: 2, condition: "DAMAGED", refundAmount: 0.2 },
  ]);
});

test("Admin replacement recovery requires the exact approved SKU quantities", async (t) => {
  const request = {
    id: "exchange-recovery-mismatch",
    status: "IN_PROGRESS",
    deliveryRoute: "DISTRIBUTOR",
    distributorId: "dist-1",
    replacementStockConsumedAt: new Date(),
    replacementStockRecoveredAt: null,
    replacementDeliveredAt: null,
    replacementStatus: "DISPATCHED",
    replacementItems: [{ productId: "product-1", size: "M", color: "Black", quantity: 1 }],
    items: [],
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback({
    orderExchangeRequest: { findUnique: async () => request },
  }));

  await assert.rejects(
    recordExchangeReplacementRecovery({
      requestId: request.id,
      adminId: "admin-1",
      items: [{ productId: "product-1", size: "M", color: "Black", quantity: 2, condition: "GOOD" }],
      reason: "Received returned replacement",
      evidenceReference: "REC-123",
    }),
    (error) => error.code === "EXCHANGE_CUSTODY_QUANTITY_MISMATCH" && error.status === 409,
  );
});

test("Admin cannot send the original exchange item back before recovering a dispatched replacement", async (t) => {
  const request = {
    id: "exchange-return-recovery-required",
    status: "INSPECTED",
    deliveryRoute: "DISTRIBUTOR",
    returnItemHoldAt: new Date(),
    replacementStockConsumedAt: new Date(),
    replacementStockRecoveredAt: null,
    replacementDeliveredAt: null,
    replacementStatus: "DISPATCHED",
    exchangeJournalEntryId: null,
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback({
    orderExchangeRequest: { findUnique: async () => request },
  }));

  await assert.rejects(
    dispatchExchangeOriginalItemToCustomer({
      requestId: request.id,
      adminId: "admin-1",
      deliveryMode: "SELF_DELIVERY",
      trackingReference: "LOCAL-123",
      reason: "Returning old item to customer",
    }),
    (error) => error.code === "EXCHANGE_REPLACEMENT_RECOVERY_REQUIRED" && error.status === 409,
  );
});

test("completed logistics creates one payable to the selected provider", async () => {
  const payableCreates = [];
  const documentCreates = [];
  const documentsByKey = new Map();
  const tx = {
    accountPayable: {
      findFirst: async ({ where }) => payableCreates.find((item) =>
        item.referenceType === where.referenceType && item.referenceId === where.referenceId
      ) || null,
      create: async ({ data }) => {
        payableCreates.push(data);
        return data;
      },
    },
    distributor: {
      findUnique: async () => ({ id: "dist-1", name: "Pokhara Hub" }),
    },
    accountingParty: {
      upsert: async () => ({ id: "party-dist-1" }),
    },
    accountingDocument: {
      upsert: async ({ where, create }) => {
        const existing = documentsByKey.get(where.idempotencyKey);
        if (existing) return existing;
        const document = {
          id: `document-dist-logistics-${documentCreates.length + 1}`,
          idempotencyKey: where.idempotencyKey,
          ...create,
          originalAmount: create.originalAmount,
        };
        documentCreates.push(document);
        documentsByKey.set(where.idempotencyKey, document);
        return document;
      },
    },
  };

  const ncmPayable = await createReturnExchangeSettlementPayable(tx, {
    id: "return-12345678",
    deliveryRoute: "NCM",
    logisticsSettlementAmount: 42,
    ncmDeliveryCharge: 55,
    ncmChargeSource: "NCM_ORDER_DETAIL",
  }, "RETURN");
  const distributorReturnBill = await createReturnExchangeSettlementPayable(tx, {
    id: "return-dist-1234",
    deliveryRoute: "DISTRIBUTOR",
    distributorId: "dist-1",
    logisticsSettlementAmount: 17,
  }, "RETURN");
  await createReturnExchangeSettlementPayable(tx, {
    id: "return-dist-1234",
    deliveryRoute: "DISTRIBUTOR",
    distributorId: "dist-1",
    logisticsSettlementAmount: 17,
  }, "RETURN");
  const distributorPayable = await createReturnExchangeSettlementPayable(tx, {
    id: "exchange-87654321",
    deliveryRoute: "DISTRIBUTOR",
    distributorId: "dist-1",
    logisticsSettlementAmount: 29,
  }, "EXCHANGE");
  await createReturnExchangeSettlementPayable(tx, {
    id: "exchange-87654321",
    deliveryRoute: "DISTRIBUTOR",
    distributorId: "dist-1",
    logisticsSettlementAmount: 29,
  }, "EXCHANGE");

  assert.equal(ncmPayable.payeeName, "Nepal Can Move");
  assert.equal(distributorPayable.payeeName, "Pokhara Hub");
  assert.equal(ncmPayable.totalAmount, 55);
  assert.match(ncmPayable.notes, /Provider-reported/);
  assert.equal(Number(distributorReturnBill.totalAmount), 17);
  assert.equal(Number(distributorPayable.totalAmount), 29);
  assert.equal(documentCreates[0].sourceType, "DISTRIBUTOR_RETURN_LOGISTICS");
  assert.equal(documentCreates[1].sourceType, "DISTRIBUTOR_EXCHANGE_LOGISTICS");
  assert.match(documentCreates[0].notes, /configured rate estimate/);
  assert.equal(documentCreates.length, 2);
  assert.equal(payableCreates.length, 1);
  assert.equal(payableCreates[0].totalAmount, 55);
  assert.equal(payableCreates[0].referenceType, "RETURN_LOGISTICS_SETTLEMENT");

  const ncmReturnPayable = await createReturnExchangeSettlementPayable({
    ...tx,
    accountPayable: {
      ...tx.accountPayable,
      findFirst: async () => null,
    },
  }, {
    id: "return-customer-paid",
    deliveryRoute: "NCM",
    ncmDeliveryCharge: 20,
    ncmChargeSource: "NCM_ORDER_DETAIL",
    ncmChargePayer: "CUSTOMER",
    logisticsSettlementAmount: 18,
  }, "RETURN");
  assert.equal(Number(ncmReturnPayable.totalAmount), 20);
  assert.equal(payableCreates.length, 2);

  const pendingNcmPayable = await createReturnExchangeSettlementPayable({
    ...tx,
    accountPayable: {
      ...tx.accountPayable,
      findFirst: async () => null,
    },
  }, {
    id: "return-awaiting-ncm-detail",
    deliveryRoute: "NCM",
    ncmDeliveryCharge: 100,
    ncmChargeSource: "NCM_RATE_QUOTE",
    logisticsSettlementAmount: 100,
  }, "RETURN");
  assert.equal(pendingNcmPayable, null);
});

test("customer cancellation is allowed only before any NCM handoff attempt", () => {
  assert.equal(isBeforeNcmHandoff({
    order: { status: "Order Placed", fulfillmentStatus: "ready_for_pickup" },
    delivery: { state: "SUBMISSION_PENDING", ncmOrderId: null },
    submissionAttempt: null,
  }), true);

  assert.equal(isBeforeNcmHandoff({
    order: { status: "Order Placed", fulfillmentStatus: "ncm_submission_started" },
    delivery: { state: "NCM_SUBMISSION_STARTED", ncmOrderId: null },
    submissionAttempt: null,
  }), false);

  assert.equal(isBeforeNcmHandoff({
    order: { status: "Shipped", fulfillmentStatus: "in_transit" },
    delivery: { state: "NCM_CREATED", ncmOrderId: 123 },
    submissionAttempt: { result: "SUCCESS" },
  }), false);

  assert.equal(isBeforeNcmHandoff({
    order: { status: "Order Placed", fulfillmentStatus: "ready_for_pickup" },
    delivery: { state: "SUBMISSION_FAILED", ncmOrderId: null },
    submissionAttempt: { result: "UNKNOWN" },
  }), false);

  assert.equal(isBeforeNcmHandoff({
    order: { status: "Order Placed", fulfillmentStatus: "ready_for_pickup" },
    delivery: { state: "SUBMISSION_FAILED", ncmOrderId: null },
    submissionAttempt: { result: "FAILED", httpStatus: 400 },
  }), true);
});

test("exchange NCM statuses normalize pickup and both delivery legs", () => {
  assert.equal(mapExchangeNcmStatus("Pickup Complete"), "PICKUP_COMPLETE");
  assert.equal(mapExchangeNcmStatus("pickup_completed"), "PICKUP_COMPLETE");
  assert.equal(mapExchangeNcmStatus("Drop off Order Created"), "PICKUP_PENDING");
  assert.equal(mapExchangeNcmStatus("Delivered"), "DELIVERED");
  assert.equal(mapExchangeNcmStatus("RETURNED"), "DELIVERED_TO_VENDOR");
  assert.equal(mapExchangeNcmStatus("Sent to Vendor"), "DELIVERED_TO_VENDOR");
  assert.equal(mapExchangeNcmStatus("Sent for Delivery"), "IN_TRANSIT");
  assert.equal(isExchangeReturnReceiptConfirmed({
    mappedStatus: "DELIVERED",
    currentStatus: "AWAITING_PICKUP",
  }), false);
  assert.equal(isExchangeReturnReceiptConfirmed({
    mappedStatus: "DELIVERED",
    currentStatus: "PICKUP_COMPLETE",
  }), true);
  assert.equal(isExchangeReturnReceiptConfirmed({
    mappedStatus: "DELIVERED_TO_VENDOR",
    currentStatus: "AWAITING_PICKUP",
  }), true);
});

test("RETURNED on the exchange return waybill unlocks manufacturer inspection", async (t) => {
  const submittedAt = new Date("2026-10-16T08:00:00.000Z");
  let request = {
    id: "exchange-returned-waybill",
    status: "IN_PROGRESS",
    deliveryRoute: "NCM",
    ncmReturnOrderId: 12400,
    ncmReplacementOrderId: 12401,
    ncmSubmissionAttemptedAt: submittedAt,
    returnPickupStatus: "PICKUP_PENDING",
    returnPickupCompletedAt: null,
    manufacturerReceivedAt: null,
    replacementStatus: "IN_TRANSIT",
    replacementDeliveredAt: null,
    replacementStockReservedAt: null,
    replacementStockConsumedAt: null,
    inspectionResult: null,
    cardId: null,
    customerId: null,
  };
  const events = [];
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => ({ ...request }),
      update: async ({ data }) => {
        request = { ...request, ...data };
        return { ...request };
      },
    },
    orderExchangeEvent: {
      create: async ({ data }) => {
        events.push(data);
        return data;
      },
    },
  };
  stubMethod(t, prisma.orderExchangeRequest, "findFirst", async () => ({ ...request }));
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));

  const applied = await applyExchangeNcmStatus({
    ncmOrderId: 12400,
    status: "RETURNED",
    timestamp: "2026-10-16T10:00:00.000Z",
  });

  assert.equal(applied, true);
  assert.equal(request.returnPickupStatus, "DELIVERED_TO_VENDOR");
  assert.equal(request.manufacturerReceivedAt.toISOString(), "2026-10-16T10:00:00.000Z");
  assert.equal(request.status, "RETURN_RECEIVED");
  assert.equal(events[0].eventType, "NCM_RETURN_DELIVERED_TO_VENDOR");
});

test("exchange return pickup retains the original marketing card", async (t) => {
  const submittedAt = new Date("2026-10-16T08:00:00.000Z");
  let request = {
    id: "exchange-retain-card",
    status: "IN_PROGRESS",
    deliveryRoute: "NCM",
    ncmReturnOrderId: 12410,
    ncmReplacementOrderId: 12411,
    ncmSubmissionAttemptedAt: submittedAt,
    returnPickupStatus: "PICKUP_PENDING",
    returnPickupCompletedAt: null,
    manufacturerReceivedAt: null,
    replacementStatus: "IN_TRANSIT",
    replacementDeliveredAt: null,
    replacementStockReservedAt: null,
    replacementStockConsumedAt: null,
    inspectionResult: null,
    cardId: "card-1",
    customerId: null,
  };
  let card = { id: "card-1", physicalStatus: "ATTACHED", exchangeLockRequestId: request.id };
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => ({ ...request }),
      update: async ({ data }) => {
        request = { ...request, ...data };
        return { ...request };
      },
    },
    orderExchangeEvent: { create: async ({ data }) => data },
    marketingCard: {
      findUnique: async () => ({ ...card }),
      update: async ({ data }) => {
        card = { ...card, ...data };
        return card;
      },
      updateMany: async () => ({ count: 1 }),
    },
  };
  stubMethod(t, prisma.orderExchangeRequest, "findFirst", async () => ({ ...request }));
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));

  const applied = await applyExchangeNcmStatus({
    ncmOrderId: request.ncmReturnOrderId,
    status: "Pickup Complete",
    timestamp: "2026-10-16T10:00:00.000Z",
  });

  assert.equal(applied, true);
  assert.equal(request.status, "RETURN_PICKUP_COMPLETE");
  assert.equal(card.physicalStatus, "ATTACHED");
  assert.equal(card.exchangeLockRequestId, request.id);
});

test("return-only NCM vendor receipt labels cannot complete the exchange replacement leg", async (t) => {
  const attemptedAt = new Date("2026-10-16T08:00:00.000Z");
  const request = {
    id: "exchange-vendor-label-leg",
    status: "IN_PROGRESS",
    deliveryRoute: "NCM",
    priceDifferenceSettlement: "NCM_COD_COLLECTION",
    priceDifferenceCodAmount: new Prisma.Decimal("200.00"),
    ncmReturnOrderId: 12359,
    ncmReplacementOrderId: 12360,
    ncmReplacementVerificationStatus: "VERIFIED",
    ncmSubmissionAttemptedAt: attemptedAt,
    returnPickupStatus: "PICKUP_COMPLETE",
    returnPickupCompletedAt: new Date("2026-10-16T09:00:00.000Z"),
    manufacturerReceivedAt: null,
    replacementStatus: "IN_TRANSIT",
    replacementDeliveredAt: null,
    replacementStockReservedAt: null,
    replacementStockConsumedAt: null,
    inspectionResult: null,
  };
  let persistedRequest = { ...request };
  const eventRows = [];
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => ({ ...persistedRequest }),
      update: async ({ data }) => {
        persistedRequest = { ...persistedRequest, ...data };
        return { ...persistedRequest };
      },
    },
    orderExchangeEvent: {
      create: async ({ data }) => {
        eventRows.push(data);
        return data;
      },
    },
  };
  stubMethod(t, prisma.orderExchangeRequest, "findFirst", async () => ({ ...persistedRequest }));
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));

  const applied = await applyExchangeNcmStatus({
    ncmOrderId: request.ncmReplacementOrderId,
    status: "Sent to Vendor",
    timestamp: "2026-10-16T10:00:00.000Z",
  });

  assert.equal(applied, true);
  assert.equal(persistedRequest.replacementStatus, "IN_TRANSIT");
  assert.equal(persistedRequest.replacementDeliveredAt, null);
  assert.equal(persistedRequest.replacementStockConsumedAt, null);
  assert.equal(persistedRequest.status, "RETURN_PICKUP_COMPLETE");
  assert.equal(eventRows[0].eventType, "NCM_REPLACEMENT_DELIVERED_TO_VENDOR");

  const deliveredApplied = await applyExchangeNcmStatus({
    ncmOrderId: request.ncmReplacementOrderId,
    status: "Delivered",
    timestamp: "2026-10-16T11:00:00.000Z",
  });

  assert.equal(deliveredApplied, true);
  assert.equal(persistedRequest.replacementStatus, "DELIVERED");
  assert.equal(persistedRequest.replacementDeliveredAt, null);
  assert.equal(persistedRequest.status, "RETURN_PICKUP_COMPLETE");
});

test("NCM replacement delivery is held until the replacement plan is verified", async (t) => {
  const request = {
    id: "exchange-unverified-replacement",
    status: "IN_PROGRESS",
    deliveryRoute: "NCM",
    ncmReplacementOrderId: 12421,
    ncmReplacementVerificationStatus: null,
    replacementStatus: "IN_TRANSIT",
    replacementDeliveredAt: null,
    replacementStockReservedAt: new Date("2026-10-16T08:00:00.000Z"),
    replacementStockConsumedAt: null,
  };
  const events = [];
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => ({ ...request }),
      update: async () => {
        assert.fail("Unverified delivery must not update exchange state.");
      },
    },
    orderExchangeEvent: {
      create: async ({ data }) => {
        events.push(data);
        return data;
      },
    },
  };
  stubMethod(t, prisma.orderExchangeRequest, "findFirst", async () => request);
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));

  const applied = await applyExchangeNcmStatus({
    ncmOrderId: request.ncmReplacementOrderId,
    status: "Delivered",
    timestamp: "2026-10-16T11:00:00.000Z",
  });

  assert.equal(applied, true);
  assert.equal(request.replacementStatus, "IN_TRANSIT");
  assert.equal(request.replacementDeliveredAt, null);
  assert.equal(request.replacementStockConsumedAt, null);
  assert.equal(events[0].eventType, "NCM_REPLACEMENT_DELIVERY_HELD_UNVERIFIED");
});

test("new NCM exchange stock is consumed when the replacement enters carrier custody", async (t) => {
  const request = {
    id: "exchange-ledger-ncm",
    orderId: "order-ledger-ncm",
    status: "IN_PROGRESS",
    deliveryRoute: "NCM",
    ncmReplacementOrderId: 12422,
    ncmReplacementVerificationStatus: "VERIFIED",
    replacementStatus: "PICKUP_PENDING",
    replacementDeliveredAt: null,
    replacementStockReservedAt: new Date("2026-10-16T08:00:00.000Z"),
    replacementStockConsumedAt: null,
    replacementInventorySource: "DISTRIBUTOR_LEDGER",
    replacementItems: [{ productId: "product-1", size: "M", color: "Black", quantity: 1 }],
    items: [{ productId: "product-1", size: "S", color: "Red", quantity: 1 }],
  };
  const movements = [];
  let updateData;
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => ({ ...request }),
      update: async ({ data }) => {
        updateData = data;
        return { ...request, ...data };
      },
    },
    orderExchangeEvent: {
      findFirst: async () => ({
        metadata: {
          replacementReservations: [{
            inventorySkuId: "replacement-sku-1",
            locationId: "distributor-location-1",
            quantity: 1,
          }],
        },
      }),
      create: async ({ data }) => data,
    },
    inventorySku: {
      findUnique: async () => ({
        productId: "product-1",
        sizeKey: "m",
        colorKey: "black",
        isActive: true,
      }),
    },
    inventoryBalance: {
      upsert: async () => ({ id: "balance-1", locationId: "distributor-location-1", inventorySkuId: "replacement-sku-1", quantityOnHand: 2, reservedQuantity: 1 }),
      findUnique: async () => ({ id: "balance-1", quantityOnHand: 2, reservedQuantity: 1 }),
      updateMany: async () => ({ count: 1 }),
      findMany: async () => [],
    },
    inventoryLocation: {
      findMany: async ({ where }) => where.id.in.map((id) => ({ id, kind: "DISTRIBUTOR" })),
    },
    inventoryLedgerEntry: {
      findUnique: async () => null,
      create: async ({ data }) => {
        movements.push(data);
        return data;
      },
    },
    inventoryUnit: { findMany: async () => [] },
    inventoryUnitMovement: { createMany: async () => ({ count: 0 }) },
    inventoryUnitSale: { createMany: async () => ({ count: 0 }) },
    product: {
      findUnique: async () => ({ id: "product-1", variants: [], stockQuantity: 2 }),
      update: async ({ data }) => ({ id: "product-1", ...data }),
    },
  };
  stubMethod(t, prisma.orderExchangeRequest, "findFirst", async () => request);
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));

  const applied = await applyExchangeNcmStatus({
    ncmOrderId: request.ncmReplacementOrderId,
    status: "In Transit",
    timestamp: "2026-10-16T10:00:00.000Z",
    postExchangeCod: async () => null,
  });

  assert.equal(applied, true);
  assert.equal(updateData.replacementStatus, "IN_TRANSIT");
  assert.equal(updateData.replacementStockConsumedAt.toISOString(), "2026-10-16T10:00:00.000Z");
  assert.equal(movements.length, 1);
  assert.equal(movements[0].movementType, "FULFILLMENT");
  assert.equal(movements[0].referenceType, "EXCHANGE");
});

test("Admin NCM exchange reconciliation replays both complete histories oldest-first", async (t) => {
  const attemptedAt = new Date("2026-10-16T08:00:00.000Z");
  let request = {
    id: "exchange-ncm-reconcile",
    status: "NCM_CREATED",
    ncmReturnOrderId: 12357,
    ncmReplacementOrderId: 12358,
    ncmSubmissionAttemptedAt: attemptedAt,
    ncmReplacementVerificationStatus: "VERIFIED",
    returnPickupStatus: "AWAITING_PICKUP",
    returnPickupCompletedAt: null,
    manufacturerReceivedAt: null,
    replacementStatus: "PICKUP_PENDING",
    replacementDeliveredAt: null,
    replacementStockReservedAt: null,
    replacementStockConsumedAt: null,
    inspectionResult: null,
    completedAt: null,
  };
  const exchangeEvents = [];
  const eventKeys = new Set();
  const updateSnapshots = [];
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const returnHistory = [
    { status: "Sent to Vendor", added_time: "2026-10-16T10:50:00.000Z" },
    { status: "Delivered", added_time: "2026-10-16T09:02:00.000Z" },
    { status: "Pickup Complete", added_time: "2026-10-16T09:03:00.000Z" },
    { status: "Delivered", added_time: "2026-10-15T12:00:00.000Z" },
  ];
  for (let index = 0; index < 101; index += 1) {
    returnHistory.push({
      status: "Sent for Delivery",
      added_time: new Date(Date.parse("2026-10-16T09:04:00.000Z") + index * 60000).toISOString(),
    });
  }
  returnHistory.push({ status: "Unknown status without timestamp" });
  const replacementHistory = [
    { status: "Delivered", added_time: "2026-10-16T11:00:00.000Z" },
    { status: "Sent for Delivery", added_time: "2026-10-16T10:00:00.000Z" },
  ];
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url) => {
    const orderId = new URL(String(url)).searchParams.get("id");
    const data = orderId === "12357" ? returnHistory : replacementHistory;
    return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const tx = {
    orderExchangeRequest: {
      findUnique: async () => ({ ...request }),
      update: async ({ data }) => {
        request = { ...request, ...data };
        updateSnapshots.push({ ...request });
        return { ...request };
      },
    },
    orderExchangeEvent: {
      create: async ({ data }) => {
        if (eventKeys.has(data.idempotencyKey)) {
          throw Object.assign(new Error("Duplicate exchange event"), { code: "P2002" });
        }
        eventKeys.add(data.idempotencyKey);
        exchangeEvents.push(data);
        return { id: `exchange-event-${exchangeEvents.length}`, ...data };
      },
    },
  };
  stubMethod(t, prisma.orderExchangeRequest, "findUnique", async () => ({ ...request, events: exchangeEvents }));
  stubMethod(t, prisma.orderExchangeRequest, "findFirst", async () => ({ ...request }));
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));

  try {
    const result = await reconcileCustomerExchange(request.id);
    assert.equal(request.returnPickupStatus, "DELIVERED_TO_VENDOR");
    assert.equal(request.manufacturerReceivedAt.toISOString(), "2026-10-16T10:50:00.000Z");
    assert.equal(request.returnPickupCompletedAt.toISOString(), "2026-10-16T09:03:00.000Z");
    assert.equal(request.replacementStatus, "DELIVERED");
    assert.equal(request.replacementDeliveredAt, null);
    assert.equal(result.processedStatusCount, 106);
    assert.equal(result.skippedStatusCount, 2);
    assert.equal(result.partial, true);
    assert.deepEqual(result.latestNcmStatuses, {
      return: "Sent to Vendor",
      replacement: "Delivered",
    });
    assert.equal(exchangeEvents.length, 106);
    assert.equal(exchangeEvents[0].eventType, "NCM_RETURN_DELIVERED");
    assert.equal(updateSnapshots[0].returnPickupStatus, "AWAITING_PICKUP");
    assert.equal(updateSnapshots[0].manufacturerReceivedAt, null);
    assert.equal(exchangeEvents.find((item) => item.eventType === "NCM_RETURN_PICKUP_COMPLETE").metadata.status, "Pickup Complete");
    assert.equal(exchangeEvents.at(-2).eventType, "NCM_REPLACEMENT_IN_TRANSIT");
    assert.equal(exchangeEvents.at(-1).eventType, "NCM_REPLACEMENT_DELIVERED");

    const replay = await reconcileCustomerExchange(request.id);
    assert.equal(replay.processedStatusCount, 106);
    assert.equal(exchangeEvents.length, 106);
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
  }
});

test("exchange request fingerprint is stable regardless of item order", () => {
  const first = requestHashFor({
    orderId: "order-1",
    reasonCode: "DEFECTIVE",
    reasonDetails: "Loose stitching",
    items: [
      { productId: "p2", size: "L", color: "Black", quantity: 1 },
      { productId: "p1", size: "M", color: "White", quantity: 2 },
    ],
  });
  const reordered = requestHashFor({
    orderId: "order-1",
    reasonCode: "DEFECTIVE",
    reasonDetails: "Loose stitching",
    items: [
      { productId: "p1", size: "M", color: "White", quantity: 2 },
      { productId: "p2", size: "L", color: "Black", quantity: 1 },
    ],
  });
  assert.equal(first, reordered);
  assert.notEqual(first, requestHashFor({
    orderId: "order-1",
    reasonCode: "DEFECTIVE",
    reasonDetails: "Loose stitching",
    items: [
      { productId: "p2", size: "L", color: "Black", quantity: 1 },
      { productId: "p1", size: "M", color: "White", quantity: 2 },
    ],
    replacementItems: [{ productId: "p1", size: "XL", color: "White", quantity: 2 }],
  }));
  assert.notEqual(first, requestHashFor({
    orderId: "order-1",
    reasonCode: "DEFECTIVE",
    reasonDetails: "Different cause",
    items: [{ productId: "p1", size: "M", color: "White", quantity: 2 }],
  }));
});

test("Admin NCM exchange COD is non-negative, cent-precision, and capped at the upgrade difference", () => {
  assert.equal(normalizeNcmExchangeCodAmount("0", "63.00").toFixed(2), "0.00");
  assert.equal(normalizeNcmExchangeCodAmount("12.34", "63.00").toFixed(2), "12.34");
  assert.throws(() => normalizeNcmExchangeCodAmount("-1", "63.00"), { code: "NCM_EXCHANGE_COD_AMOUNT_INVALID" });
  assert.throws(() => normalizeNcmExchangeCodAmount("63.01", "63.00"), { code: "NCM_EXCHANGE_COD_AMOUNT_INVALID" });
  assert.throws(() => normalizeNcmExchangeCodAmount("1.001", "63.00"), { code: "NCM_EXCHANGE_COD_AMOUNT_INVALID" });
});

test("admin exchange DTO serializes BigInt order timestamps as strings", () => {
  const dto = toAdminExchangeRequestDto({
    id: "exchange-1",
    order: { id: "order-1", date: 1790863117000n },
  }, 2);

  assert.equal(dto.order.date, "1790863117000");
  assert.equal(dto.lifetimeReturnedUnits, 2);
  assert.doesNotThrow(() => JSON.stringify(dto));
});

test("admin exchange requests resolve accounting period and fiscal year by their foreign keys", async (t) => {
  const request = {
    id: "exchange-1",
    customerId: "customer-1",
    exchangeJournalEntryId: "journal-1",
    order: { id: "order-1", date: 1790863117000n },
  };
  let exchangeQueryWhere;
  let exchangeCountWhere;
  stubMethod(t, prisma, "$transaction", async (queries) => Promise.all(queries));
  stubMethod(t, prisma.orderExchangeRequest, "findMany", async (args) => {
    if (args.select?.customerId) {
      return [{ customerId: "customer-1", items: [] }];
    }
    exchangeQueryWhere = args.where;
    return [request];
  });
  stubMethod(t, prisma.orderExchangeRequest, "count", async ({ where }) => {
    exchangeCountWhere = where;
    return 1;
  });
  stubMethod(t, prisma.orderAssignment, "findMany", async () => []);
  stubMethod(t, prisma.customerReturn, "findMany", async () => []);
  stubMethod(t, prisma.journalEntry, "findMany", async ({ select }) => {
    assert.equal(select.accountingPeriodId, true);
    assert.equal(select.fiscalYearId, true);
    assert.equal(select.accountingPeriod, undefined);
    assert.equal(select.fiscalYear, undefined);
    return [{
      id: "journal-1",
      journalNumber: "JE-2026-00001",
      transactionDate: new Date("2026-10-30T00:00:00.000Z"),
      accountingPeriodId: "period-1",
      fiscalYearId: "fiscal-year-1",
    }];
  });
  stubMethod(t, prisma.accountingPeriod, "findMany", async () => [
    { id: "period-1", periodName: "2026-10" },
  ]);
  stubMethod(t, prisma.fiscalYear, "findMany", async () => [
    { id: "fiscal-year-1", name: "2083/2084" },
  ]);

  const result = await listAdminExchangeRequests({ orderId: "order-1" });
  assert.equal(exchangeQueryWhere.orderId, "order-1");
  assert.equal(exchangeCountWhere.orderId, "order-1");
  assert.equal(result.total, 1);
  assert.equal(result.requests[0].journalEntry.journalNumber, "JE-2026-00001");
  assert.deepEqual(result.requests[0].journalEntry.accountingPeriod, {
    id: "period-1",
    periodName: "2026-10",
  });
  assert.deepEqual(result.requests[0].journalEntry.fiscalYear, {
    id: "fiscal-year-1",
    name: "2083/2084",
  });
});

test("NCM exchange approval keeps the original bill without requiring a replacement bill", async (t) => {
  const current = {
    id: "exchange-ncm-1",
    orderId: "order-1",
    customerId: null,
    manufacturerId: null,
    deliveryRoute: null,
    settlementDistributorId: "dist-1",
    status: "REQUESTED",
    priceDifference: new Prisma.Decimal("-100.00"),
    replacementStockReservedAt: null,
    replacementStockReleasedAt: null,
    replacementItems: [],
    cardId: null,
    order: {
      status: "Delivered",
      deliveryOrder: { ncmOrderId: 123, vendorReference: "vendor-order-1" },
    },
  };
  const updatedRequest = { ...current };
  let decisionEvent;
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => updatedRequest,
      updateMany: async ({ data }) => {
        Object.assign(updatedRequest, data);
        return { count: 1 };
      },
    },
    orderAssignment: {
      findUnique: async () => ({
        distributorId: "dist-1",
        deliveryType: "NCM",
        paperBillRequested: true,
        paperBillNumber: "VAT-0010",
        paperBillDocumentType: "VAT_TAX_INVOICE",
      }),
    },
    distributor: {
      findUnique: async () => ({
        name: "Distributor",
        phone: "9800000000",
        address: "Main Road",
      }),
    },
    shippingConfig: { findFirst: async () => null },
    orderExchangeEvent: {
      create: async ({ data }) => {
        decisionEvent = data;
        return data;
      },
    },
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  const result = await decideCustomerExchangeRequest({
    requestId: current.id,
    adminId: "admin-1",
    decision: "APPROVE",
    reason: "Approved after review",
    customerExchangeCharge: "0.00",
  });

  assert.equal(result.request.status, "APPROVED");
  assert.equal(result.ncmSubmission, "AWAITING_DISTRIBUTOR_SETTLEMENT");
  assert.equal(updatedRequest.customerExchangeCharge.toFixed(2), "0.00");
  assert.equal(updatedRequest.settlementDistributorId, "dist-1");
  assert.equal(updatedRequest.replacementPaperBillNumber, undefined);
  assert.equal(decisionEvent.metadata.replacementPaperBillNumber, undefined);
});

test("Admin approval leaves standard NCM return and replacement booking for the assigned distributor", async (t) => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const request = {
    id: "exchange-ncm-standard-first-approval",
    orderId: "order-ncm-standard",
    customerId: "customer-1",
    manufacturerId: null,
    distributorId: null,
    settlementDistributorId: null,
    deliveryRoute: null,
    status: "REQUESTED",
    priceDifference: new Prisma.Decimal("100.00"),
    customerExchangeCharge: new Prisma.Decimal("0.00"),
    replacementStockReservedAt: new Date("2026-12-01T00:00:00.000Z"),
    replacementStockReleasedAt: null,
    items: [{ productId: "shirt-1", name: "Shirt", size: "S", color: "Blue", quantity: 1 }],
    replacementItems: [{ productId: "shirt-1", name: "Shirt", size: "M", color: "Blue", quantity: 1 }],
    cardId: null,
    order: {
      status: "Delivered",
      items: [{ productId: "shirt-1", name: "Shirt", size: "S", color: "Blue", quantity: 1 }],
      address: {
        name: "Customer One",
        phone: "9800000001",
        ncmBranch: "KATHMANDU",
        ncmCoveredArea: "Kathmandu",
        street: "Thamel Street",
      },
      deliveryOrder: {
        ncmOrderId: 6540,
        vendorReference: "JIYA-ORDER-6540",
        distributorId: "original-distributor",
      },
    },
  };
  const distributor = {
    name: "Original Distributor",
    phone: "9800000000",
    address: "Main Road",
    city: "Lalitpur",
    district: "Lalitpur",
    province: "Bagmati Province",
    ncmPickupBranch: "LALITPUR",
  };
  const attempts = [];
  const events = [];
  const ncmRequests = [];
  const labels = {
    8101: {
      orderid: 8101,
      cod_charge: "0",
      receiver: { name: distributor.name, phone: distributor.phone, address: "Main Road, Lalitpur, Bagmati Province" },
    },
    8102: {
      orderid: 8102,
      cod_charge: "100.00",
    },
  };
  let createdOrderCount = 0;
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url, options) => {
    const parsedUrl = new URL(String(url));
    const body = options.body ? JSON.parse(options.body) : null;
    ncmRequests.push({ url: parsedUrl, options, body });
    if (parsedUrl.pathname === "/api/v1/shipping-rate") {
      return new Response(JSON.stringify({ delivery_charge: 50 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (parsedUrl.pathname === "/api/v1/order/create") {
      createdOrderCount += 1;
      return new Response(JSON.stringify({ orderid: 8100 + createdOrderCount }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (parsedUrl.pathname === "/api/v2/vendor/order/redirect") {
      const { pk, cod_charge, name, phone, address } = body;
      labels[pk] = {
        ...labels[pk],
        cod_charge: String(cod_charge),
        receiver: { name, phone, address },
      };
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (parsedUrl.pathname.startsWith("/api/v2/vendor/order/label/")) {
      const orderId = Number(parsedUrl.pathname.split("/").pop());
      return new Response(JSON.stringify(labels[orderId]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  stubMethod(t, prisma, "$transaction", async (callback) => {
    const tx = {
      orderExchangeRequest: {
        findUnique: async () => ({ ...request }),
        updateMany: async ({ data }) => {
          Object.assign(request, data);
          return { count: 1 };
        },
        update: async ({ data }) => {
          Object.assign(request, data);
          return { ...request };
        },
      },
      orderAssignment: {
        findUnique: async () => ({ distributorId: "original-distributor", deliveryType: "NCM" }),
      },
      distributor: { findUnique: async () => distributor },
      user: { findUnique: async () => ({ accountId: "customer-account-1" }) },
      portalNotification: { createMany: async () => ({ count: 1 }) },
      distributorCashEvent: { findFirst: async () => null },
      shippingConfig: { findFirst: async () => null },
      returnExchangeNcmAttempt: {
        findFirst: async () => null,
        count: async () => attempts.length,
        create: async ({ data }) => {
          const attempt = { id: `attempt-${attempts.length + 1}`, ...data };
          attempts.push(attempt);
          return attempt;
        },
        update: async ({ data }) => {
          Object.assign(attempts[0], data);
          return attempts[0];
        },
      },
      orderExchangeEvent: {
        create: async ({ data }) => {
          events.push(data);
          return data;
        },
      },
    };
    return callback(tx);
  });
  t.after(() => {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
  });

  const result = await decideCustomerExchangeRequest({
    requestId: request.id,
    adminId: "admin-1",
    decision: "APPROVE",
    reason: "Approved changed variant exchange",
    customerExchangeCharge: "0.00",
  });

  assert.equal(result.request.status, "APPROVED");
  assert.equal(result.ncmSubmission, "AWAITING_DISTRIBUTOR_NCM_SUBMISSION");
  assert.equal(ncmRequests.some(({ url }) => url.pathname === "/api/v1/order/create"), false);
  assert.equal(request.ncmReturnOrderId, undefined);
  assert.equal(request.ncmReplacementOrderId, undefined);
  assert.equal(attempts.length, 0);
  assert.ok(events.some(({ eventType }) => eventType === "APPROVE"));
});

test("assigned distributor submits standard NCM exchange legs with its package details", async (t) => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const request = {
    id: "exchange-ncm-distributor-booking",
    orderId: "order-ncm-distributor-booking",
    status: "APPROVED",
    deliveryRoute: "NCM",
    distributorId: "dist-1",
    settlementDistributorId: "dist-1",
    priceDifference: new Prisma.Decimal("50.00"),
    priceDifferenceCodAmount: new Prisma.Decimal("50.00"),
    customerExchangeCharge: new Prisma.Decimal("0.00"),
    ncmReturnOrderId: null,
    ncmReplacementOrderId: null,
    ncmSubmissionAttemptedAt: null,
    items: [{ productId: "shirt-1", name: "Shirt", size: "S", color: "Blue", quantity: 1 }],
    replacementItems: [{ productId: "shirt-1", name: "Shirt", size: "M", color: "Blue", quantity: 1 }],
    order: {
      status: "Delivered",
      address: {
        name: "Customer One",
        phone: "9800000001",
        ncmBranch: "KATHMANDU",
        street: "Thamel Street",
      },
      deliveryOrder: {
        ncmOrderId: 6540,
        vendorReference: "JIYA-ORDER-6540",
        distributorId: "dist-1",
      },
    },
  };
  const distributor = {
    name: "Original Distributor",
    phone: "9800000000",
    address: "Main Road",
    city: "Lalitpur",
    district: "Lalitpur",
    province: "Bagmati Province",
    ncmPickupBranch: "LALITPUR",
  };
  const attempts = [];
  const events = [];
  const ncmRequests = [];
  let createdOrderCount = 0;
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url, options) => {
    const parsedUrl = new URL(String(url));
    const body = options.body ? JSON.parse(options.body) : null;
    ncmRequests.push({ url: parsedUrl, body });
    if (parsedUrl.pathname === "/api/v1/shipping-rate") {
      return new Response(JSON.stringify({ delivery_charge: 50 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (parsedUrl.pathname === "/api/v1/order/create") {
      createdOrderCount += 1;
      if (createdOrderCount === 2) {
        return new Response(JSON.stringify({ message: "Invalid replacement package" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ orderid: 8101 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected NCM endpoint: ${parsedUrl.pathname}`);
  };
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => ({ ...request, order: request.order }),
      findFirst: async () => ({ ...request, order: request.order }),
      updateMany: async ({ where, data }) => {
        if (where.status && request.status !== where.status) return { count: 0 };
        if (where.ncmReturnOrderId === null && request.ncmReturnOrderId) return { count: 0 };
        Object.assign(request, data);
        return { count: 1 };
      },
      update: async ({ data }) => {
        Object.assign(request, data);
        return { ...request };
      },
    },
    orderAssignment: { findUnique: async () => ({ distributorId: "dist-1", deliveryType: "NCM" }) },
    inventorySku: {
      findMany: async () => [{
        id: "replacement-sku",
        productId: "shirt-1",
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
        where.distributorId === "dist-1" &&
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
    distributor: { findUnique: async () => distributor },
    distributorCashEvent: { findFirst: async () => null },
    returnExchangeNcmAttempt: {
      findFirst: async () => null,
      count: async () => attempts.length,
      create: async ({ data }) => {
        const attempt = { id: `attempt-${attempts.length + 1}`, ...data };
        attempts.push(attempt);
        return attempt;
      },
      update: async ({ where, data }) => {
        const attempt = attempts.find(({ id }) => id === where.id);
        Object.assign(attempt, data);
        return attempt;
      },
    },
    orderExchangeEvent: {
      create: async ({ data }) => {
        events.push(data);
        return data;
      },
    },
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));
  t.after(() => {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
  });

  const result = await submitDistributorApprovedExchange({
    requestId: request.id,
    distributorId: "dist-1",
    actorId: "distributor-account-1",
    packageDetails: {
      packageWeight: "2.4",
      productDescription: "Blue shirt, size M",
      deliveryInstruction: "Call customer first",
    },
  });

  const createRequests = ncmRequests.filter(({ url }) => url.pathname === "/api/v1/order/create");
  assert.equal(result.status, "NCM_REJECTED");
  assert.equal(request.ncmReturnOrderId, 8101);
  assert.equal(createRequests.length, 2);
  assert.equal(createRequests[0].body.weight, "1");
  assert.equal(createRequests[1].body.weight, "2.4");
  assert.match(createRequests[1].body.package, /Blue shirt, size M/);
  assert.equal(createRequests[1].body.instruction, "Call customer first");
  assert.equal(attempts[0].requestJson.distributorPackageDetails.packageWeight, 2.4);
  assert.equal(attempts[0].requestJson.replacementOrder.weight, "2.4");
  assert.ok(events.some(({ eventType }) => eventType === "NCM_REJECTED"));
});

test("distributor NCM exchange booking rejects an unassigned distributor and invalid package details", async (t) => {
  const request = {
    id: "exchange-ncm-wrong-distributor",
    status: "APPROVED",
    deliveryRoute: "NCM",
    distributorId: "dist-assigned",
    settlementDistributorId: "dist-assigned",
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback({
    orderExchangeRequest: { findUnique: async () => request },
  }));

  await assert.rejects(submitDistributorApprovedExchange({
    requestId: request.id,
    distributorId: "dist-other",
    actorId: "account-other",
    packageDetails: {
      packageWeight: "1",
      productDescription: "Replacement clothing",
      deliveryInstruction: "",
    },
  }), { code: "EXCHANGE_NOT_FOUND" });
  await assert.rejects(submitDistributorApprovedExchange({
    requestId: request.id,
    distributorId: "dist-assigned",
    actorId: "account-assigned",
    packageDetails: {
      packageWeight: "0",
      productDescription: "Replacement clothing",
      deliveryInstruction: "",
    },
  }), { code: "NCM_EXCHANGE_PACKAGE_WEIGHT_INVALID" });
  await assert.rejects(submitApprovedExchange(request.id, { adminNormalizationOnly: true }), {
    code: "NCM_EXCHANGE_DISTRIBUTOR_CONTROLLED",
  });
});

test("exchange normalization retry recovers saved waybill IDs and uses the successful replacement payload", async (t) => {
  const originalFetch = global.fetch;
  const originalToken = process.env.NCM_API_TOKEN;
  const originalBaseUrl = process.env.NCM_API_BASE_URL;
  const request = {
    id: "exchange-ncm-normalization-recovery",
    orderId: "order-ncm-recovery",
    status: "NCM_CREATED",
    deliveryRoute: "NCM",
    distributorId: "original-distributor",
    settlementDistributorId: "original-distributor",
    priceDifference: new Prisma.Decimal("50.00"),
    priceDifferenceCodAmount: new Prisma.Decimal("50.00"),
    customerExchangeCharge: new Prisma.Decimal("0.00"),
    ncmReturnOrderId: null,
    ncmReplacementOrderId: null,
    ncmSubmissionError: "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_INCOMPLETE: label omits recipient",
    order: {
      deliveryOrder: {
        ncmOrderId: 6540,
        vendorReference: "JIYA-ORDER-6540",
        distributorId: "original-distributor",
      },
      address: {
        name: "Customer One",
        phone: "9800000001",
        ncmCoveredArea: "Kathmandu",
        street: "Thamel Street",
      },
    },
  };
  const creationAttempt = {
    requestJson: {
      strategy: "STANDARD_RETURN_AND_REPLACEMENT_ORDERS",
      replacementOrder: {
        name: "Customer One",
        phone: "9800000001",
        address: "Kathmandu, Thamel Street",
        cod_charge: "50.00",
      },
    },
    responseJson: {
      ncmOrderCreation: {
        returnOrder: { orderid: 8101 },
        replacementOrder: { orderid: 8102 },
      },
    },
  };
  const priorNormalizationAttempt = {
    responseJson: {
      normalizationError: { code: "NCM_EXCHANGE_REPLACEMENT_RECIPIENT_INCOMPLETE" },
      priorWaybillStates: [{ waybillRole: "RETURN", redirectOutcome: "VERIFIED" }],
    },
  };
  const distributor = {
    name: "Original Distributor",
    phone: "9800000000",
    address: "Main Road",
    city: "Lalitpur",
    district: "Lalitpur",
    province: "Bagmati Province",
    ncmPickupBranch: "LALITPUR",
  };
  const attempts = [];
  const ncmRequests = [];
  const events = [];
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => ({ ...request }),
      updateMany: async ({ data }) => {
        Object.assign(request, data);
        return { count: 1 };
      },
      update: async ({ data }) => {
        Object.assign(request, data);
        return { ...request };
      },
    },
    orderAssignment: { findUnique: async () => ({ distributorId: "original-distributor" }) },
    distributor: { findUnique: async () => distributor },
    distributorCashEvent: { findFirst: async () => null },
    returnExchangeNcmAttempt: {
      findFirst: async ({ where }) => (
        where.operation === "CREATE_EXCHANGE" ? creationAttempt : priorNormalizationAttempt
      ),
      count: async () => 0,
      create: async ({ data }) => {
        const attempt = { id: "normalization-attempt-1", ...data };
        attempts.push(attempt);
        return attempt;
      },
      update: async ({ data }) => {
        Object.assign(attempts[0], data);
        return attempts[0];
      },
    },
    orderExchangeEvent: {
      create: async ({ data }) => {
        events.push(data);
        return data;
      },
    },
  };
  process.env.NCM_API_TOKEN = "test-ncm-token";
  process.env.NCM_API_BASE_URL = "https://ncm.test";
  global.fetch = async (url, options) => {
    const parsedUrl = new URL(String(url));
    ncmRequests.push({ url: parsedUrl, options });
    if (parsedUrl.pathname === "/api/v2/vendor/order/label/8101") {
      return new Response(JSON.stringify({
        orderid: 8101,
        cod_charge: "0",
        receiver: {
          name: distributor.name,
          phone: distributor.phone,
          address: "Main Road, Lalitpur, Bagmati Province",
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (parsedUrl.pathname === "/api/v2/vendor/order/label/8102") {
      return new Response(JSON.stringify({ orderid: 8102, cod_charge: "50.00" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (parsedUrl.pathname === "/api/v1/order") {
      const orderId = Number(parsedUrl.searchParams.get("id"));
      return new Response(JSON.stringify({ orderid: orderId, delivery_charge: 100 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  stubMethod(t, prisma, "$transaction", async (callback) => callback(tx));
  t.after(() => {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.NCM_API_TOKEN;
    else process.env.NCM_API_TOKEN = originalToken;
    if (originalBaseUrl === undefined) delete process.env.NCM_API_BASE_URL;
    else process.env.NCM_API_BASE_URL = originalBaseUrl;
  });

  const result = await submitApprovedExchange(request.id);

  assert.equal(result.ncmReturnOrderId, 8101);
  assert.equal(result.ncmReplacementOrderId, 8102);
  assert.equal(result.ncmSubmissionError, null);
  assert.equal(attempts[0].result, "SUCCESS");
  assert.equal(attempts[0].requestJson.replacementWaybill.pk, 8102);
  assert.equal(ncmRequests.filter(({ url }) => url.pathname === "/api/v1/order/create").length, 0);
  assert.equal(ncmRequests.filter(({ url }) => url.pathname === "/api/v2/vendor/order/redirect").length, 0);
  assert.ok(events.some(({ eventType }) => eventType === "NCM_EXCHANGE_WAYBILLS_NORMALIZED"));
});

test("NCM exchange downgrade approval defers carrier submission until the distributor refund is verified", async (t) => {
  const current = {
    id: "exchange-ncm-1",
    orderId: "order-ncm-1",
    customerId: "customer-1",
    manufacturerId: null,
    distributorId: null,
    settlementDistributorId: null,
    deliveryRoute: null,
    status: "REQUESTED",
    priceDifference: new Prisma.Decimal("-125.00"),
    customerExchangeCharge: new Prisma.Decimal("25.00"),
    replacementStockReservedAt: null,
    replacementStockReleasedAt: null,
    items: [{ productId: "product-1", size: "M", color: "Black", quantity: 1 }],
    replacementItems: [{ productId: "product-1", size: "M", color: "Black", quantity: 1 }],
    cardId: null,
    order: {
      status: "Delivered",
      items: [{ productId: "product-1", size: "M", color: "Black", quantity: 1 }],
      deliveryOrder: { ncmOrderId: 1234, vendorReference: "JIYA-ORDER-1", distributorId: "original-distributor" },
    },
  };
  let updateData;
  let distributorLookupId;
  const inventoryReservations = [];
  let findRequestCount = 0;
  stubMethod(t, prisma, "$transaction", (callback) => callback({
    orderExchangeRequest: {
      findUnique: async () => {
        findRequestCount += 1;
        return findRequestCount === 1 ? current : { ...current, ...updateData };
      },
      updateMany: async ({ data }) => {
        updateData = data;
        return { count: 1 };
      },
    },
    user: { findUnique: async () => ({ accountId: null }) },
    orderAssignment: {
      findUnique: async () => ({ distributorId: "dist-1", deliveryType: "NCM" }),
    },
    distributor: {
      findUnique: async ({ where }) => {
        distributorLookupId = where.id;
        return {
        name: "Distributor",
        phone: "9800000000",
        address: "Office",
        pickupAddress: "Warehouse Road",
        pickupContactName: "Warehouse Contact",
        pickupContactPhone: "9811111111",
        city: "Lalitpur",
        district: "Lalitpur",
        province: "Bagmati Province",
        };
      },
    },
    shippingConfig: { findFirst: async () => ({ ncmExchangeSettlementRate: 45 }) },
    inventorySku: {
      findUnique: async () => ({ id: "replacement-sku-1", isActive: true }),
    },
    inventoryBalance: {
      findMany: async () => [{
        id: "balance-1",
        locationId: "distributor-location-1",
        quantityOnHand: 5,
        reservedQuantity: 0,
      }],
      updateMany: async (args) => {
        inventoryReservations.push(args);
        return { count: 1 };
      },
    },
    orderExchangeEvent: {
      create: async ({ data }) => ({ id: "event-1", ...data }),
    },
  }));

  const result = await decideCustomerExchangeRequest({
    requestId: current.id,
    adminId: "admin-1",
    decision: "APPROVE",
    reason: "Approved after review",
    customerExchangeCharge: "25.00",
  });

  assert.equal(result.request.status, "APPROVED");
  assert.equal(result.ncmSubmission, "AWAITING_DISTRIBUTOR_SETTLEMENT");
  assert.equal(updateData.ncmChargePayer, "MERCHANT");
  assert.equal(distributorLookupId, "original-distributor");
  assert.equal(updateData.distributorId, "original-distributor");
  assert.equal(updateData.settlementDistributorId, "original-distributor");
  assert.equal(updateData.customerExchangeCharge.toFixed(2), "25.00");
  assert.equal(updateData.priceDifferenceSettlement, "DISTRIBUTOR_PAYABLE");
  assert.equal(updateData.replacementInventorySource, "DISTRIBUTOR_LEDGER");
  assert.equal(inventoryReservations.length, 1);
});

test("manual NCM waybill registration is blocked until an exact downgrade refund is verified", async (t) => {
  const request = {
    id: "exchange-ncm-manual-downgrade",
    orderId: "order-ncm-manual",
    status: "NCM_MANUAL_REQUIRED",
    deliveryRoute: "NCM",
    settlementDistributorId: "dist-1",
    priceDifference: new Prisma.Decimal("-125.00"),
    customerExchangeCharge: new Prisma.Decimal("25.00"),
    order: { deliveryOrder: { ncmOrderId: 1234 } },
  };
  let requiredRefundAmount;
  stubMethod(t, prisma, "$transaction", (callback) => callback({
    orderExchangeRequest: { findUnique: async () => request },
    distributorCashEvent: {
      findFirst: async ({ where }) => {
        requiredRefundAmount = where.amount;
        return null;
      },
    },
  }));

  await assert.rejects(
    registerNcmExchangeWaybills({
      requestId: request.id,
      adminId: "admin-1",
      ncmReturnOrderId: 1235,
      ncmReplacementOrderId: 1236,
      returnPickupMode: "CUSTOMER_DOOR_PICKUP",
      reason: "Carrier labels and customer refund verified",
    }),
    { code: "EXCHANGE_PAYMENT_NOT_VERIFIED" },
  );
  assert.equal(requiredRefundAmount.toFixed(2), "100.00");
});

test("NCM exchange submission records the replacement COD before calling NCM", async (t) => {
  const expectedError = new Error("Stop before external NCM submission");
  const request = {
    id: "exchange-ncm-submit",
    orderId: "order-1",
    status: "APPROVED",
    deliveryRoute: "NCM",
    priceDifference: new Prisma.Decimal("0"),
    priceDifferenceCodAmount: new Prisma.Decimal("0"),
    order: { deliveryOrder: { ncmOrderId: 123, vendorReference: "vendor-order-1" } },
  };
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => request,
      updateMany: async () => ({ count: 1 }),
    },
    returnExchangeNcmAttempt: {
      findFirst: async () => null,
    },
    orderAssignment: { findUnique: async () => ({ distributorId: "dist-1" }) },
    distributorCashEvent: { findFirst: async () => null },
    distributor: {
      findUnique: async () => ({
        name: "Distributor",
        phone: "9800000000",
        address: "Main Road",
      }),
    },
    returnExchangeNcmAttempt: {
      findFirst: async () => null,
      count: async () => 0,
      create: async () => { throw expectedError; },
    },
    orderExchangeEvent: { create: async ({ data }) => data },
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  await assert.rejects(submitApprovedExchange(request.id), (error) => error === expectedError);
});

test("approved NCM exchange with a prior create attempt requires reconciliation before retry", async (t) => {
  const request = {
    id: "exchange-ncm-prior-attempt",
    status: "APPROVED",
    deliveryRoute: "NCM",
    ncmReturnOrderId: null,
    ncmReplacementOrderId: null,
    ncmSubmissionAttemptedAt: null,
    order: { deliveryOrder: { ncmOrderId: 123 } },
  };
  let updateAttempted = false;
  const tx = {
    orderExchangeRequest: {
      findUnique: async () => request,
      updateMany: async () => {
        updateAttempted = true;
        return { count: 1 };
      },
    },
    returnExchangeNcmAttempt: {
      findFirst: async ({ where }) => {
        assert.deepEqual(where, { exchangeRequestId: request.id, operation: "CREATE_EXCHANGE" });
        return { id: "attempt-existing" };
      },
    },
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  await assert.rejects(
    submitApprovedExchange(request.id),
    { code: "EXCHANGE_NCM_OUTCOME_REQUIRES_RECONCILIATION" },
  );
  assert.equal(updateAttempted, false);
});

test("return requests cannot exceed purchased and previously returned quantities", () => {
  const orderItems = [{ productId: "p1", name: "Top", size: "M", color: "Black", quantity: 2, purchasedUnitPrice: 100 }];
  const item = { productId: "p1", size: "M", color: "Black", quantity: 1 };
  const snapshot = returnItemsFromOrder(orderItems, [item]);

  assert.equal(snapshot[0].refundAmount, 100);
  assert.equal(snapshot[0].condition, "PENDING_INSPECTION");
  assert.throws(() => returnItemsFromOrder(orderItems, [{ ...item, quantity: 3 }]), { code: "RETURN_QUANTITY_EXCEEDED" });
  assert.throws(() => returnItemsFromOrder(orderItems, [item], [{ items: [{ ...item, quantity: 2 }] }]), { code: "RETURN_QUANTITY_EXCEEDED" });
});

test("return and exchange snapshots use the original order's net allocated line value", () => {
  const orderItems = [{
    productId: "p-discounted",
    name: "Discounted Top",
    size: "M",
    color: "Black",
    quantity: 2,
    purchasedUnitPrice: 100,
    returnableNetLineTotal: "180.00",
  }];
  const requestedItem = { productId: "p-discounted", size: "M", color: "Black", quantity: 1 };
  const firstReturn = returnItemsFromOrder(orderItems, [requestedItem]);
  const exchange = snapshotRequestedItems(orderItems, [requestedItem], []);
  const secondReturn = returnItemsFromOrder(orderItems, [requestedItem], [{ items: firstReturn }]);

  assert.equal(firstReturn[0].refundAmount, 90);
  assert.equal(firstReturn[0].returnableNetAmount, "90");
  assert.equal(exchange[0].returnableNetAmount, "90");
  assert.equal(secondReturn[0].refundAmount, 90);
});

test("exchange price difference compares saved item unit prices, not the return refund allocation", () => {
  const requestedItems = [{
    unitPrice: 2000,
    quantity: 1,
    returnableNetAmount: "50.00",
  }];
  const cheaper = calculateExchangeItemValues({
    requestedItems,
    replacementItems: [{ unitPrice: 1500, quantity: 1 }],
  });
  assert.equal(cheaper.originalTotalValue.toFixed(2), "2000.00");
  assert.equal(cheaper.replacementTotalValue.toFixed(2), "1500.00");
  assert.equal(cheaper.priceDifference.toFixed(2), "-500.00");
  assert.equal(getExchangeCustomerSettlementAmount({
    priceDifference: cheaper.priceDifference,
    customerExchangeCharge: "0.00",
  }).toFixed(2), "-500.00");
  assert.equal(getExchangeCustomerSettlementAmount({
    priceDifference: cheaper.priceDifference,
    customerExchangeCharge: "50.00",
  }).toFixed(2), "-450.00");

  const equal = calculateExchangeItemValues({
    requestedItems,
    replacementItems: [{ unitPrice: 2000, quantity: 1 }],
  });
  assert.equal(equal.priceDifference.toFixed(2), "0.00");

  const moreExpensive = calculateExchangeItemValues({
    requestedItems,
    replacementItems: [{ unitPrice: 2500, quantity: 1 }],
  });
  assert.equal(moreExpensive.priceDifference.toFixed(2), "500.00");
});

test("return and exchange requests share item claims while allowing remaining quantities", () => {
  const orderItems = [{ productId: "p1", name: "Top", size: "M", color: "Black", quantity: 2, price: 100 }];
  const item = { productId: "p1", size: "M", color: "Black", quantity: 1 };
  const exchangeClaim = [{ items: [{ ...item, quantity: 1 }] }];
  const returnClaim = [{ items: [{ ...item, quantity: 1 }] }];

  assert.equal(returnItemsFromOrder(orderItems, [item], exchangeClaim)[0].quantity, 1);
  assert.throws(
    () => returnItemsFromOrder(orderItems, [{ ...item, quantity: 2 }], exchangeClaim),
    { code: "RETURN_QUANTITY_EXCEEDED" },
  );
  assert.equal(snapshotRequestedItems(orderItems, [item], returnClaim)[0].quantity, 1);
  assert.throws(
    () => snapshotRequestedItems(orderItems, [{ ...item, quantity: 2 }], returnClaim),
    { code: "EXCHANGE_QUANTITY_EXCEEDED" },
  );
});

test("delivered exchange replacements become requestable without unlocking the returned original item", () => {
  const originalItem = { productId: "p1", name: "Top", size: "M", color: "Black", quantity: 1, price: 100 };
  const exchangeClaim = {
    id: "exchange-1",
    items: [{ ...originalItem }],
    replacementItems: [{
      productId: "p1",
      name: "Top",
      size: "L",
      color: "Black",
      quantity: 1,
      unitPrice: 120,
      returnExchangeWindowDays: 14,
    }],
    replacementDeliveredAt: new Date("2026-12-01T10:00:00.000Z"),
  };
  const replacementItem = getDeliveredExchangeReplacementItems([exchangeClaim])[0];
  const availableItems = [originalItem, replacementItem];

  assert.throws(
    () => snapshotRequestedItems(availableItems, [{ ...originalItem }], [exchangeClaim]),
    { code: "EXCHANGE_QUANTITY_EXCEEDED" },
  );
  assert.equal(snapshotRequestedItems(
    availableItems,
    [{ productId: "p1", size: "L", color: "Black", quantity: 1, sourceExchangeRequestId: "exchange-1" }],
    [exchangeClaim],
  )[0].returnExchangeDeliveredAt, "2026-12-01T10:00:00.000Z");
  assert.equal(returnItemsFromOrder(
    availableItems,
    [{ productId: "p1", size: "L", color: "Black", quantity: 1, sourceExchangeRequestId: "exchange-1" }],
    [exchangeClaim],
  )[0].refundAmount, 120);
});

test("return and exchange claim reads serialize on the order row", async () => {
  const calls = [];
  const tx = {
    $queryRaw: async (strings, orderId) => {
      calls.push({ sql: strings.join("?"), orderId });
      return [{ id: orderId }];
    },
    customerReturn: {
      findMany: async ({ where }) => {
        calls.push({ type: "returns", where });
        return [{ items: [{ productId: "p1", quantity: 1 }] }];
      },
    },
    orderExchangeRequest: {
      findMany: async ({ where }) => {
        calls.push({ type: "exchanges", where });
        return [{ items: [{ productId: "p2", quantity: 1 }] }];
      },
    },
  };

  const claims = await lockAndGetOrderReturnExchangeClaims(tx, "order-1");

  assert.match(calls[0].sql, /FOR UPDATE/i);
  assert.equal(calls[0].orderId, "order-1");
  assert.equal(calls.length, 3);
  assert.ok(calls[1].where.OR[0].lifecycleStatus.in.includes("DISTRIBUTOR_REFUND_REVIEW"));
  assert.ok(calls[1].where.OR[0].lifecycleStatus.in.includes("DISTRIBUTOR_REFUND_ADJUSTMENT_REVIEW"));
  assert.deepEqual(claims.map(({ items }) => items[0].productId), ["p1", "p2"]);
});

test("NCM auto-exchange is limited to complete unchanged orders", () => {
  const orderItems = [{ productId: "p1", name: "Top", size: "M", color: "Black", quantity: 2 }];

  assert.equal(canAutomaticallyCreateNcmExchange({
    orderItems,
    requestedItems: orderItems,
    replacementItems: orderItems,
  }), true);
  assert.equal(canAutomaticallyCreateNcmExchange({
    orderItems,
    requestedItems: [{ ...orderItems[0], quantity: 1 }],
    replacementItems: [{ ...orderItems[0], quantity: 1 }],
  }), false);
  assert.equal(canAutomaticallyCreateNcmExchange({
    orderItems,
    requestedItems: orderItems,
    replacementItems: [{ ...orderItems[0], size: "L" }],
  }), false);
});

test("NCM replacement waybills require matching item, variant, and quantity details", () => {
  const expected = [{ productId: "p1", name: "Top", size: "M", color: "Black", quantity: 2 }];

  assert.equal(compareNcmReplacementItems(expected, {
    data: { items: [{ product_name: "Top", size: "M", color: "Black", quantity: 2 }] },
  }).result, "MATCH");
  assert.equal(compareNcmReplacementItems(expected, {
    data: { items: [{ product_id: "p1", size: "M", color: "Black", quantity: 2 }] },
  }).result, "MATCH");
  assert.equal(compareNcmReplacementItems(expected, {
    data: { items: [{ product_name: "Top", size: "L", color: "Black", quantity: 2 }] },
  }).result, "MISMATCH");
  assert.equal(compareNcmReplacementItems(expected, { data: { status: "created" } }).result, "UNVERIFIABLE");
});

test("return webhooks keep customer pickup and distributor drop-off legs separate", () => {
  assert.deepEqual(nextCustomerReturnNcmState({ currentStatus: "PENDING_ADMIN_REVIEW", status: "Delivered" }), {
    lifecycleStatus: "PENDING_ADMIN_REVIEW",
    returnPickupStatus: undefined,
  });
  assert.deepEqual(nextCustomerReturnNcmState({ currentStatus: "NCM_RETURN_INITIATED", status: "Drop off Order Created" }), {
    lifecycleStatus: "NCM_RETURN_INITIATED",
    returnPickupStatus: undefined,
  });
  assert.deepEqual(nextCustomerReturnNcmState({
    currentStatus: "NCM_RETURN_INITIATED",
    status: "Pickup Order Created",
    leg: "PICKUP",
  }), {
    lifecycleStatus: "NCM_RETURN_INITIATED",
    returnPickupStatus: "PICKUP_PENDING",
  });
  assert.deepEqual(nextCustomerReturnNcmState({ currentStatus: "NCM_RETURN_INITIATED", status: "Pickup Complete" }), {
    lifecycleStatus: "RETURN_IN_TRANSIT",
    returnPickupStatus: "PICKUP_COMPLETE",
  });
  assert.deepEqual(nextCustomerReturnNcmState({ currentStatus: "NCM_RETURN_INITIATED", status: "Delivered" }), {
    lifecycleStatus: "NCM_RETURN_INITIATED",
    returnPickupStatus: undefined,
  });
  assert.deepEqual(nextCustomerReturnNcmState({
    currentStatus: "RETURN_IN_TRANSIT",
    currentPickupStatus: "PICKUP_COMPLETE",
    status: "Delivered",
  }), {
    lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
    returnPickupStatus: "DELIVERED_TO_DISTRIBUTOR",
  });
  assert.deepEqual(nextCustomerReturnNcmState({
    currentStatus: "RETURN_IN_TRANSIT",
    currentPickupStatus: "PICKUP_COMPLETE",
    status: "Delivered",
    leg: "PICKUP",
  }), {
    lifecycleStatus: "RETURN_IN_TRANSIT",
    returnPickupStatus: "PICKUP_COMPLETE",
  });
  assert.deepEqual(nextCustomerReturnNcmState({ currentStatus: "NCM_RETURN_INITIATED", status: "Sent to Vendor" }), {
    lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
    returnPickupStatus: "DELIVERED_TO_DISTRIBUTOR",
  });
  assert.deepEqual(nextCustomerReturnNcmState({ currentStatus: "NCM_RETURN_INITIATED", status: "RETURNED" }), {
    lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
    returnPickupStatus: "DELIVERED_TO_DISTRIBUTOR",
  });
  assert.deepEqual(nextCustomerReturnNcmState({ currentStatus: "RETURN_IN_TRANSIT", status: "sent_for_delivery" }), {
    lifecycleStatus: "RETURN_IN_TRANSIT",
    returnPickupStatus: "SENT_FOR_DELIVERY",
  });
  assert.deepEqual(nextCustomerReturnNcmState({ currentStatus: "RETURN_IN_TRANSIT", status: "order_dispatched" }), {
    lifecycleStatus: "RETURN_IN_TRANSIT",
    returnPickupStatus: "DISPATCHED",
  });
  assert.deepEqual(nextCustomerReturnNcmState({ currentStatus: "RETURN_IN_TRANSIT", status: "order_arrived" }), {
    lifecycleStatus: "RETURN_IN_TRANSIT",
    returnPickupStatus: "ARRIVED_AT_DESTINATION",
  });
  assert.deepEqual(nextCustomerReturnNcmState({ currentStatus: "RETURN_IN_TRANSIT", status: "Delivered" }), {
    lifecycleStatus: "RECEIVED_AT_WAREHOUSE",
    returnPickupStatus: "DELIVERED_TO_DISTRIBUTOR",
  });
  assert.deepEqual(resolveCustomerReturnNcmState({
    currentStatus: "RETURN_IN_TRANSIT",
    currentPickupStatus: "ARRIVED_AT_DESTINATION",
    status: "Pickup Complete",
  }), {
    lifecycleStatus: "RETURN_IN_TRANSIT",
    returnPickupStatus: "ARRIVED_AT_DESTINATION",
  });
});

test("exchange replacement quantities match requested return quantities", () => {
  const orderItems = [{ productId: "p1", name: "Top", size: "S", color: "White", quantity: 2, price: 100 }];
  const requestedItems = [{ productId: "p1", name: "Top", size: "S", color: "White", quantity: 1, unitPrice: 100 }];
  const replacement = snapshotReplacementItems({
    orderItems,
    requestedItems,
    replacementItems: [{ productId: "p1", size: "M", color: "Black", quantity: 1 }],
  });

  assert.equal(replacement[0].size, "M");
  assert.equal(replacement[0].color, "Black");
  assert.equal(replacement[0].unitCostPrice, null);
  assert.throws(() => snapshotReplacementItems({
    orderItems,
    requestedItems,
    replacementItems: [{ productId: "p1", size: "M", color: "Black", quantity: 2 }],
  }), { code: "EXCHANGE_REPLACEMENT_QUANTITY_MISMATCH" });
});

test("different-product exchange snapshots the active catalog cost at request time", () => {
  const replacement = snapshotReplacementItems({
    orderItems: [],
    requestedItems: [{ productId: "old-product", quantity: 1, unitPrice: 100 }],
    replacementItems: [{ productId: "new-product", size: "M", color: "Black", quantity: 1 }],
    catalogProducts: new Map([["new-product", {
      id: "new-product",
      name: "Jacket",
      price: 250,
      costPrice: 120,
    }]]),
  });

  assert.equal(replacement[0].unitPrice, 250);
  assert.equal(replacement[0].unitCostPrice, 120);
  assert.throws(() => snapshotReplacementItems({
    orderItems: [],
    requestedItems: [{ productId: "old-product", quantity: 1, unitPrice: 100 }],
    replacementItems: [{ productId: "new-product", size: "M", color: "Black", quantity: 1 }],
    catalogProducts: new Map([["new-product", {
      id: "new-product",
      name: "Jacket",
      price: 250,
      costPrice: null,
    }]]),
  }), { code: "EXCHANGE_COST_SNAPSHOT_MISSING" });
});

test("exchange return comment carries the cause and replacement plan to NCM", () => {
  const comment = buildExchangeNcmReturnComment({
    reasonCode: "DEFECTIVE",
    reasonDetails: "Loose stitching",
    items: [{ name: "Top", size: "S", color: "White", quantity: 1 }],
    replacementItems: [{ name: "Top", size: "M", color: "Black", quantity: 1 }],
  });

  assert.match(comment, /Loose stitching/);
  assert.match(comment, /Returning: Top S White x1/);
  assert.match(comment, /Replacement requested: Top M Black x1/);
  assert.ok(comment.length <= 1000);
});

test("admin approval routes a manufacturer-less self-delivery exchange to its distributor without NCM", async (t) => {
  const current = {
    id: "exchange-1",
    orderId: "order-1",
    customerId: "customer-1",
    manufacturerId: null,
    distributorId: "dist-1",
    deliveryRoute: "DISTRIBUTOR",
    status: "REQUESTED",
    priceDifference: new Prisma.Decimal("-15.00"),
    replacementStockReservedAt: null,
    replacementStockReleasedAt: null,
    replacementItems: [{ productId: "product-1", size: "M", color: "Black", quantity: 1 }],
    cardId: null,
    order: { status: "Delivered", deliveryOrder: null },
  };
  let updateData;
  let findRequestCount = 0;

  stubMethod(t, prisma, "$transaction", (callback) => callback({
    distributor: {
      findUnique: async () => ({ accountId: "distributor-account-1" }),
    },
    portalNotification: { createMany: async () => ({ count: 1 }) },
    shippingConfig: {
      findFirst: async () => ({ distributorExchangeSettlementRate: 29 }),
    },
    orderExchangeRequest: {
      findUnique: async () => {
        findRequestCount += 1;
        return findRequestCount === 1 ? current : { ...current, ...updateData };
      },
      updateMany: async ({ data }) => {
        updateData = data;
        return { count: 1 };
      },
    },
    user: { findUnique: async () => ({ accountId: null }) },
    orderAssignment: {
      findUnique: async () => ({ distributorId: "dist-1", deliveryType: "SELF_DELIVERY" }),
    },
    inventorySku: {
      findUnique: async () => ({ id: "sku-1", isActive: true }),
    },
    inventoryBalance: {
      findMany: async () => [{ id: "balance-1", locationId: "location-1", quantityOnHand: 5, reservedQuantity: 1 }],
      updateMany: async () => ({ count: 1 }),
    },
    orderExchangeEvent: { create: async () => ({ id: "event-1" }) },
  }));

  const result = await decideCustomerExchangeRequest({
    requestId: current.id,
    adminId: "admin-1",
    decision: "APPROVE",
    reason: "Approved after review",
    customerExchangeCharge: "20.00",
  });

  assert.equal(result.request.status, "APPROVED_FOR_DISTRIBUTOR");
  assert.equal(result.ncmSubmission, null);
  assert.equal(updateData.deliveryRoute, "DISTRIBUTOR");
  assert.equal(updateData.distributorId, "dist-1");
  assert.equal(updateData.customerExchangeCharge.toFixed(2), "20.00");
  assert.equal(updateData.priceDifferenceSettlement, "DISTRIBUTOR_COD");
  assert.ok(updateData.replacementStockReservedAt instanceof Date);
  assert.equal(Object.hasOwn(updateData, "ncmChargePayer"), false);
  assert.equal(updateData.logisticsSettlementAmount, 29);
});

test("admin approval locks the return payer and creates an Admin payable only for Admin-funded refunds", async (t) => {
  const current = {
    id: "return-1",
    orderId: "order-1",
    lifecycleStatus: "PENDING_ADMIN_REVIEW",
    deliveryRoute: "DISTRIBUTOR",
    distributorId: "dist-1",
    totalRefundAmount: 1000,
  };
  let updateData;
  let payableCreateCount = 0;
  let legacyPayable = {
    id: "legacy-customer-refund",
    status: "UNPAID",
    paidAmount: "0.00",
    creditAppliedAmount: "0.00",
    notes: null,
  };
  let payableCancellationCount = 0;
  stubMethod(t, prisma.customerReturn, "findUnique", async () => ({ ...current, ...updateData }));

  stubMethod(t, prisma, "$transaction", (callback) => callback({
    distributor: {
      findUnique: async () => ({ accountId: "distributor-account-1" }),
    },
    portalNotification: { createMany: async () => ({ count: 1 }) },
    shippingConfig: {
      findFirst: async () => ({ distributorReturnSettlementRate: 17 }),
    },
    accountPayable: {
      findFirst: async () => legacyPayable,
      updateMany: async () => {
        payableCancellationCount += 1;
        return { count: 1 };
      },
      create: async ({ data }) => {
        payableCreateCount += 1;
        return { id: "customer-refund-payable-1", ...data };
      },
      update: async ({ data }) => data,
    },
    customerReturn: {
      findUnique: async () => current,
      updateMany: async ({ data }) => {
        updateData = data;
        return { count: 1 };
      },
    },
    order: {
      findUnique: async () => ({ deliveryFee: 100, date: BigInt(Date.now()) }),
    },
    vatRateVersion: {
      findFirst: async () => null,
    },
    taxConfiguration: {
      findUnique: async () => ({ vatRate: 13 }),
    },
    orderAssignment: {
      findUnique: async () => ({ distributorId: "dist-1", deliveryType: "SELF_DELIVERY" }),
    },
    deliveryOrder: {
      findUnique: async () => null,
    },
    customerReturnEvent: { create: async () => ({ id: "return-event-1" }) },
    systemAuditOutbox: { create: async () => ({ id: "audit-1" }) },
  }));

  const result = await decideCustomerReturnRequest({
    returnId: current.id,
    adminId: "admin-1",
    decision: "APPROVE",
    reason: "Approved after review",
    chargePayer: "CUSTOMER",
    refundPayer: "DISTRIBUTOR",
  });

  assert.equal(result.lifecycleStatus, "DISTRIBUTOR_RETURN_PENDING");
  assert.equal(updateData.deliveryRoute, "DISTRIBUTOR");
  assert.equal(updateData.distributorId, "dist-1");
  assert.equal(updateData.refundPayer, "DISTRIBUTOR");
  assert.equal(Object.hasOwn(updateData, "ncmChargePayer"), false);
  assert.equal(updateData.logisticsSettlementAmount, 17);
  assert.equal(updateData.approvedRefundAmount.toFixed(2), "1000.00");
  assert.equal(updateData.refundPolicySnapshot.originalDeliveryFeeRefunded, "0.00");
  assert.equal(payableCreateCount, 0);
  assert.equal(payableCancellationCount, 1);

  updateData = null;
  legacyPayable = null;
  await decideCustomerReturnRequest({
    returnId: current.id,
    adminId: "admin-1",
    decision: "APPROVE",
    reason: "Admin will pay this return",
    chargePayer: "CUSTOMER",
    refundPayer: "ADMIN",
  });
  assert.equal(updateData.refundPayer, "ADMIN");
  assert.equal(payableCreateCount, 1);
});

test("admin approval routes a Hub Visit return to the selling distributor", async (t) => {
  const current = {
    id: "hub-return-1",
    orderId: "hub-order-1",
    lifecycleStatus: "PENDING_ADMIN_REVIEW",
    deliveryRoute: "DISTRIBUTOR",
    distributorId: "dist-1",
    totalRefundAmount: 1000,
    items: [{ adminReturnExchangeWindowOverrideAt: new Date().toISOString() }],
  };
  const orderPricing = {
    id: current.orderId,
    deliveryFee: 0,
    date: BigInt(new Date("2020-01-01T10:00:00.000Z").getTime()),
    orderType: "DIRECT_DISTRIBUTOR",
    directOrderType: "HUB_VISIT",
    distributorId: "dist-1",
    hubSaleReturnWindowDaysSnapshot: 7,
  };
  let updateData;
  stubMethod(t, prisma.customerReturn, "findUnique", async () => ({ ...current, ...updateData }));

  stubMethod(t, prisma, "$transaction", (callback) => callback({
    distributor: {
      findUnique: async () => ({ accountId: "distributor-account-1" }),
    },
    portalNotification: { createMany: async () => ({ count: 1 }) },
    shippingConfig: {
      findFirst: async () => ({ distributorReturnSettlementRate: 17 }),
    },
    accountPayable: {
      findFirst: async () => null,
      create: async () => assert.fail("A Hub Visit return must not create an Admin refund payable."),
    },
    customerReturn: {
      findUnique: async () => current,
      updateMany: async ({ data }) => {
        updateData = data;
        return { count: 1 };
      },
    },
    order: { findUnique: async () => orderPricing },
    vatRateVersion: { findFirst: async () => null },
    taxConfiguration: { findUnique: async () => ({ vatRate: 13 }) },
    orderAssignment: {
      findUnique: async () => ({ distributorId: "dist-1", deliveryType: null }),
    },
    deliveryOrder: { findUnique: async () => null },
    customerReturnEvent: { create: async () => ({ id: "hub-return-event-1" }) },
    systemAuditOutbox: { create: async () => ({ id: "hub-return-audit-1" }) },
  }));

  const result = await decideCustomerReturnRequest({
    returnId: current.id,
    adminId: "admin-1",
    decision: "APPROVE",
    reason: "Approved after hub inspection",
  });

  assert.equal(result.lifecycleStatus, "DISTRIBUTOR_RETURN_PENDING");
  assert.equal(updateData.deliveryRoute, "DISTRIBUTOR");
  assert.equal(updateData.distributorId, "dist-1");
  assert.equal(updateData.refundPayer, "DISTRIBUTOR");
  assert.equal(updateData.logisticsSettlementAmount, 17);
});

test("admin approval persists the selected NCM refund payer", async (t) => {
  const current = {
    id: "return-ncm-1",
    orderId: "order-ncm-1",
    userId: null,
    lifecycleStatus: "PENDING_ADMIN_REVIEW",
    deliveryRoute: "NCM",
    distributorId: "dist-ncm-1",
    totalRefundAmount: 1850,
  };
  let updateData;

  stubMethod(t, prisma.customerReturn, "findUnique", async () => ({ ...current, ...updateData }));
  stubMethod(t, prisma, "$transaction", (callback) => callback({
    customerReturn: {
      findUnique: async () => current,
      updateMany: async ({ data }) => {
        updateData = data;
        return { count: 1 };
      },
    },
    orderAssignment: {
      findUnique: async () => ({ distributorId: "dist-ncm-1", deliveryType: "NCM" }),
    },
    deliveryOrder: {
      findUnique: async () => ({
        ncmOrderId: 4567,
        distributorId: "dist-ncm-1",
        deliveryType: "NCM",
      }),
    },
    distributor: { findUnique: async () => ({ id: "dist-ncm-1" }) },
    shippingConfig: { findFirst: async () => ({ customerReturnChargeRate: 0 }) },
    order: {
      findUnique: async () => ({
        id: "order-ncm-1",
        deliveryFee: 0,
        date: BigInt(Date.now()),
        orderType: "ONLINE_STORE",
        directOrderType: null,
        distributorId: "dist-ncm-1",
        hubSaleReturnWindowDaysSnapshot: null,
      }),
    },
    vatRateVersion: { findFirst: async () => null },
    taxConfiguration: { findUnique: async () => ({ vatRate: 13 }) },
    customerReturnEvent: { create: async () => ({ id: "return-event-ncm-1" }) },
    systemAuditOutbox: { create: async () => ({ id: "audit-ncm-1" }) },
  }));

  await decideCustomerReturnRequest({
    returnId: current.id,
    adminId: "admin-1",
    decision: "APPROVE",
    reason: "NCM refund selected",
    refundPayer: "NCM",
  });

  assert.equal(updateData.refundPayer, "NCM");
  assert.equal(updateData.lifecycleStatus, "APPROVED_BY_ADMIN");
});
