import test from "node:test";
import assert from "node:assert/strict";
import {
  getAdminNcmDeliveryDetails,
  getAdminSelfDeliveryDetails,
  getKathmanduDateRange,
  listAdminNcmDeliveries,
  listAdminSelfDeliveries,
  listAdminSelfDeliveryDistributors,
  recordAdminNcmDeliveryPricing,
} from "../services/adminDeliveryMonitoringService.js";
import { encryptPii } from "../utils/piiEncryption.js";

const asISO = (value) => value.toISOString();
const installPiiTestEnv = (t) => {
  const env = {
    PII_ENCRYPTION_ENABLED: "true",
    PII_ENCRYPTION_ACTIVE_KEY_ID: "test-v1",
    PII_ENCRYPTION_KEYS: JSON.stringify({
      "test-v1": Buffer.alloc(32, 1).toString("base64"),
    }),
    PII_BLIND_INDEX_KEY: Buffer.alloc(32, 2).toString("base64"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return env;
};

test("Kathmandu today range uses local midnight boundaries", () => {
  const range = getKathmanduDateRange({
    range: "today",
    now: new Date("2026-10-15T12:00:00.000Z"),
  });

  assert.equal(asISO(range.start), "2026-10-14T18:15:00.000Z");
  assert.equal(asISO(range.endExclusive), "2026-10-15T18:15:00.000Z");
});

test("Kathmandu week range starts on Monday", () => {
  const range = getKathmanduDateRange({
    range: "week",
    now: new Date("2026-10-15T12:00:00.000Z"),
  });

  assert.equal(asISO(range.start), "2026-10-11T18:15:00.000Z");
  assert.equal(asISO(range.endExclusive), "2026-10-18T18:15:00.000Z");
});

test("custom ranges include the full final Kathmandu date", () => {
  const range = getKathmanduDateRange({
    range: "custom",
    startDate: "2026-10-01",
    endDate: "2026-10-03",
  });

  assert.equal(asISO(range.start), "2026-09-30T18:15:00.000Z");
  assert.equal(asISO(range.endExclusive), "2026-10-03T18:15:00.000Z");
});

test("invalid and reversed custom ranges are rejected", () => {
  assert.throws(
    () => getKathmanduDateRange({ range: "custom", startDate: "2026-02-30", endDate: "2026-03-01" }),
    /valid calendar date/,
  );
  assert.throws(
    () => getKathmanduDateRange({ range: "custom", startDate: "2026-03-02", endDate: "2026-03-01" }),
    /not be later/,
  );
});

test("all-time range does not constrain database dates", () => {
  assert.equal(getKathmanduDateRange({ range: "all" }), null);
});

test("self-delivery raw SQL decrypts customer and distributor names and searches decrypted addresses", async (t) => {
  const env = installPiiTestEnv(t);
  const address = {
    firstName: encryptPii(JSON.stringify("Ada"), { context: "Order.address.firstName", env }),
    phone: encryptPii(JSON.stringify("9800000000"), { context: "Order.address.phone", env }),
    city: "Kathmandu",
    province: "Bagmati",
  };
  const client = {
    $queryRaw: async () => [{
      assignmentId: "assignment-1",
      orderId: "order-1",
      createdAt: "2026-10-15T00:00:00.000Z",
      address,
      customerName: encryptPii("Ada Lovelace", { context: "User.name", env }),
      distributorName: encryptPii("Pokhara Threads Hub", { context: "Distributor.name", env }),
    }],
  };

  const result = await listAdminSelfDeliveries({ range: "all", search: "ada" }, client);

  assert.equal(result.deliveries.length, 1);
  assert.equal(result.deliveries[0].customerName, "Ada Lovelace");
  assert.equal(result.deliveries[0].distributorName, "Pokhara Threads Hub");
  assert.equal(result.deliveries[0].deliveryLocation, "Kathmandu, Bagmati");
});

test("NCM list returns compact customer and location fields with bounded pagination", async () => {
  let findManyArgs;
  const client = {
    deliveryOrder: {
      findMany: async (args) => {
        findManyArgs = args;
        return [{
          id: "delivery-1",
          orderId: "order-1",
          ncmOrderId: 77,
          state: "DELIVERED",
          ncmStatus: "Delivered",
          originBranchName: "KATHMANDU",
          destinationBranchName: "POKHARA",
          createdAt: new Date("2026-10-15T00:00:00Z"),
          ncmCreatedAt: null,
          deliveredAt: new Date("2026-10-15T01:00:00Z"),
          returnedAt: null,
          order: {
            id: "order-1",
            userId: "user-1",
            address: {
              city: "Lalitpur",
              district: "Lalitpur",
              province: "Bagmati",
              phone: "9800000000",
            },
            status: "Delivered",
          },
        }];
      },
      count: async () => 1,
    },
    user: {
      findMany: async () => [{ id: "user-1", name: "Customer Example" }],
    },
  };

  const result = await listAdminNcmDeliveries({
    range: "all",
    status: "completed",
    page: "1",
    limit: "10",
  }, client);

  assert.equal(findManyArgs.take, 10);
  assert.equal(findManyArgs.where.state, "DELIVERED");
  assert.equal(result.deliveries[0].customerName, "Customer Example");
  assert.equal(result.deliveries[0].deliveryLocation, "Lalitpur, Bagmati");
  assert.equal(result.deliveries[0].deliveryLocation.includes("9800000000"), false);
  assert.equal(result.pagination.total, 1);
});

test("NCM records include linked return and exchange waybills with initial orders", async () => {
  const client = {
    deliveryOrder: { findMany: async () => [], count: async () => 0 },
    stockTransferShipment: { findMany: async () => [], count: async () => 0 },
    customerReturn: {
      findMany: async () => [{
        id: "return-1",
        orderId: "order-1",
        ncmReturnOrderId: 9001,
        ncmReturnPickupOrderId: 9000,
        ncmReturnDropoffOrderId: 9001,
        returnPickupStatus: "Delivered",
        returnPickupCompletedAt: new Date("2026-10-02T10:00:00Z"),
        lifecycleStatus: "COMPLETED",
        returnDate: new Date("2026-10-02T09:00:00Z"),
        createdAt: new Date("2026-10-02T09:00:00Z"),
      }],
    },
    orderExchangeRequest: {
      findMany: async () => [{
        id: "exchange-1",
        orderId: "order-1",
        ncmReturnOrderId: 9011,
        ncmReplacementOrderId: 9012,
        status: "COMPLETED",
        returnPickupStatus: "Delivered",
        returnPickupCompletedAt: new Date("2026-10-02T11:00:00Z"),
        replacementStatus: "Delivered",
        replacementDeliveredAt: new Date("2026-10-03T11:00:00Z"),
        createdAt: new Date("2026-10-02T08:00:00Z"),
      }],
    },
    order: {
      findMany: async () => [{ id: "order-1", orderReference: "ORD-0001", status: "Delivered" }],
    },
    user: { findMany: async () => [] },
  };
  const result = await listAdminNcmDeliveries({
    range: "all",
    status: "all",
    page: "1",
    limit: "20",
  }, client);
  const linked = result.deliveries.filter((row) =>
    ["NCM_RETURN", "NCM_EXCHANGE_RETURN", "NCM_EXCHANGE_REPLACEMENT"].includes(row.recordKind)
  );
  assert.equal(linked.length, 4);
  assert.ok(linked.every((row) => row.initialOrderReference === "ORD-0001"));
  assert.deepEqual(
    linked.filter((row) => row.recordKind === "NCM_RETURN").map((row) => [row.ncmOrderId, row.deliveryLocation]),
    [[9000, "Customer pickup waybill"], [9001, "Distributor drop-off waybill"]],
  );
  assert.equal(linked.find((row) => row.recordKind === "NCM_EXCHANGE_RETURN").ncmOrderId, 9011);
  assert.equal(linked.find((row) => row.recordKind === "NCM_EXCHANGE_REPLACEMENT").ncmOrderId, 9012);
});

test("NCM records include stock-transfer shipments as separate logistics records", async () => {
  const client = {
    deliveryOrder: {
      findMany: async () => [],
      count: async () => 0,
    },
    stockTransferShipment: {
      findMany: async () => [{
        id: "shipment-1",
        ncmOrderId: "99887",
        status: "DELIVERED",
        ncmStatus: "Delivered",
        ncmReconciliationRequired: false,
        ncmReconciliationReason: null,
        originBranch: "Kathmandu",
        createdAt: new Date("2026-10-02T10:00:00Z"),
        deliveredAt: new Date("2026-10-02T11:00:00Z"),
        stockTransfer: {
          id: "transfer-1",
          transferKind: "ADMIN_TO_DISTRIBUTOR",
          distributor: { id: "dist-1", name: "Hub One", district: "Kathmandu", province: "Bagmati Province" },
          manufacturer: null,
        },
      }],
      count: async () => 1,
    },
    user: { findMany: async () => [] },
  };
  const result = await listAdminNcmDeliveries({
    range: "all",
    status: "completed",
    page: "1",
    limit: "10",
  }, client);
  assert.equal(result.deliveries.length, 1);
  assert.equal(result.deliveries[0].recordKind, "STOCK_TRANSFER");
  assert.equal(result.deliveries[0].orderId, "transfer-1");
  assert.equal(result.deliveries[0].ncmOrderId, "99887");
  assert.equal(result.deliveries[0].transferKind, "ADMIN_TO_DISTRIBUTOR");
});

test("NCM reconciliation queue includes all flagged records regardless of date range", async () => {
  let findManyArgs;
  const client = {
    deliveryOrder: {
      findMany: async (args) => {
        findManyArgs = args;
        return [];
      },
      count: async () => 0,
    },
    user: { findMany: async () => [] },
  };

  await listAdminNcmDeliveries({ status: "needs_reconciliation", range: "month" }, client);

  assert.deepEqual(findManyArgs.where, { ncmReconciliationRequired: true });
});

test("self-delivery distributor lookup only includes hubs with explicit self-delivery assignments", async () => {
  let query;
  const client = {
    distributor: {
      findMany: async (args) => {
        query = args;
        return [{ id: "hub-1", name: "Hub One", district: "Kaski", province: "Gandaki" }];
      },
      count: async () => 1,
    },
  };
  const result = await listAdminSelfDeliveryDistributors({ limit: "100" }, client);

  assert.deepEqual(query.where.assignments, { some: { deliveryType: "SELF_DELIVERY" } });
  assert.equal(result.distributors[0].id, "hub-1");
  assert.equal(result.pagination.total, 1);
});

test("invalid pagination values are rejected rather than producing unbounded offsets", async () => {
  await assert.rejects(
    () => listAdminNcmDeliveries({ range: "all", page: "1e9", limit: "1000" }, {}),
    /page must be an integer/,
  );
});

test("NCM detail serializes the order's BigInt timestamp as a number", async () => {
  const orderDate = 1792022400000n;
  const client = {
    deliveryOrder: {
      findUnique: async () => ({
        id: "delivery-1",
        orderId: "order-1",
        createdAt: new Date("2026-10-15T00:00:00Z"),
        order: { id: "order-1", userId: "user-1", date: orderDate },
        events: [],
      }),
    },
    user: { findUnique: async () => null },
    customerReturn: { findMany: async () => [] },
    orderExchangeRequest: { findMany: async () => [] },
    deliveryFinancialSettlement: { findUnique: async () => null },
    distributorReview: { findUnique: async () => null },
  };

  const result = await getAdminNcmDeliveryDetails("delivery-1", client);
  assert.doesNotThrow(() => JSON.stringify(result));
  assert.equal(result.delivery.order.date, Number(orderDate));
  assert.equal(result.delivery.order.createdAt, Number(orderDate));
});

test("recording an NCM discount reduces carrier cost without changing customer delivery charge", async () => {
  const updates = [];
  let auditEvent;
  const client = {
    $transaction: async (callback) => callback(client),
    deliveryOrder: {
      findUnique: async () => ({
        id: "delivery-1",
        orderId: "order-1",
        ncmOrderId: 77,
        customerDeliveryCharge: 199,
      }),
      update: async ({ data }) => ({
        id: "delivery-1",
        orderId: "order-1",
        customerDeliveryCharge: 199,
        ...data,
      }),
    },
    deliveryFinancialSettlement: {
      findUnique: async () => ({ id: "settlement-1", settlementState: "PENDING" }),
      update: async ({ data }) => updates.push(data),
    },
    deliveryEvent: {
      create: async ({ data }) => updates.push(data),
    },
  };
  const result = await recordAdminNcmDeliveryPricing({
    deliveryId: "delivery-1",
    chargeBeforeDiscount: "199.00",
    discountAmount: "39.80",
    note: "Verified against NCM order details.",
    actorAccountId: "admin-1",
    client,
    writeAudit: async (_actor, event) => { auditEvent = event; },
  });

  assert.equal(result.pricing.ncmDeliveryCharge, 159.2);
  assert.equal(result.pricing.customerDeliveryCharge, 199);
  assert.equal(updates[0].deliveryFeeActual, 159.2);
  assert.equal(updates[0].deliveryFeeDiscount, 39.8);
  assert.equal(auditEvent.action, "NCM_DELIVERY_PRICING_RECORDED");
});

test("self-delivery detail serializes the order's BigInt timestamp as a number", async () => {
  const orderDate = 1792022400000n;
  const client = {
    orderAssignment: {
      findUnique: async () => ({
        id: "assignment-1",
        orderId: "order-1",
        distributorId: "distributor-1",
        deliveryType: "SELF_DELIVERY",
      }),
    },
    deliveryOrder: { findUnique: async () => null },
    order: {
      findUnique: async () => ({
        id: "order-1",
        userId: "user-1",
        date: orderDate,
      }),
    },
    distributor: { findUnique: async () => ({ id: "distributor-1", name: "Hub One" }) },
    customerReturn: { findMany: async () => [] },
    orderExchangeRequest: { findMany: async () => [] },
    distributorReview: { findUnique: async () => null },
    user: { findUnique: async () => null },
  };

  const result = await getAdminSelfDeliveryDetails("assignment-1", client);
  assert.doesNotThrow(() => JSON.stringify(result));
  assert.equal(result.delivery.order.date, Number(orderDate));
  assert.equal(result.delivery.order.createdAt, Number(orderDate));
});
