import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import { processDistributorExchange } from "../services/distributorExchangeService.js";
import { listDistributorExchangeRequests } from "../services/orderExchangeService.js";

const stubMethod = (t, target, name, implementation) => {
  const original = target[name];
  target[name] = implementation;
  t.after(() => {
    target[name] = original;
  });
};

const createCustodyInventoryMocks = () => {
  const locations = new Map();
  const balances = new Map();
  const ledgerEntries = new Map();
  const scanEvents = [];
  const stockSyncLocationKinds = [];
  let nextLocationId = 0;
  const balanceKey = (locationId, inventorySkuId) => `${locationId}:${inventorySkuId}`;
  const tx = {
    inventoryLocation: {
      findUnique: async ({ where }) => locations.get(where.locationKey) || null,
      create: async ({ data }) => {
        const location = { id: `location-${++nextLocationId}`, isActive: true, ...data };
        locations.set(data.locationKey, location);
        return location;
      },
      findMany: async ({ where }) => [...locations.values()]
        .filter((location) => where.id.in.includes(location.id) && location.isActive && location.inventoryOwner === "PLATFORM")
        .map(({ id }) => ({ id })),
    },
    inventorySku: {
      upsert: async () => ({ id: "sku-1", productId: "product-1", size: "S", color: "Red", sizeKey: "s", colorKey: "red", isActive: true }),
      findUnique: async () => ({ id: "sku-1", productId: "product-1", size: "S", color: "Red", sizeKey: "s", colorKey: "red", isActive: true }),
      findMany: async () => [
        { id: "sku-1", productId: "product-1", size: "S", color: "Red", sizeKey: "s", colorKey: "red", isActive: true, product: { name: "Shirt" } },
        { id: "sku-m-black", productId: "product-1", size: "M", color: "Black", sizeKey: "m", colorKey: "black", isActive: true, product: { name: "Shirt" } },
      ],
    },
    warehouseScanEvent: {
      findMany: async ({ where }) => scanEvents.filter((event) => (
        event.distributorId === where.distributorId &&
        event.referenceType === where.referenceType &&
        event.referenceId === where.referenceId &&
        where.operation.in.includes(event.operation)
      )),
    },
    inventoryBalance: {
      upsert: async ({ where }) => {
        const { locationId, inventorySkuId } = where.locationId_inventorySkuId;
        const key = balanceKey(locationId, inventorySkuId);
        if (!balances.has(key)) balances.set(key, { id: key, locationId, inventorySkuId, quantityOnHand: 0, reservedQuantity: 0 });
        return balances.get(key);
      },
      findUnique: async ({ where }) => {
        const { locationId, inventorySkuId } = where.locationId_inventorySkuId;
        return balances.get(balanceKey(locationId, inventorySkuId)) || null;
      },
      updateMany: async ({ where, data }) => {
        const key = where.id || balanceKey(where.locationId, where.inventorySkuId);
        const balance = balances.get(key);
        if (!balance) return { count: 0 };
        for (const [field, change] of Object.entries(data)) {
          if (change.increment !== undefined) balance[field] += change.increment;
          else if (change.decrement !== undefined) balance[field] -= change.decrement;
          else balance[field] = change;
        }
        return { count: 1 };
      },
      findMany: async ({ where }) => {
        stockSyncLocationKinds.push(where.location.kind);
        return [];
      },
    },
    inventoryLedgerEntry: {
      findUnique: async ({ where }) => ledgerEntries.get(where.idempotencyKey) || null,
      create: async ({ data }) => {
        const entry = { id: `entry-${ledgerEntries.size + 1}`, ...data };
        ledgerEntries.set(data.idempotencyKey, entry);
        return entry;
      },
    },
    inventoryUnit: { findMany: async () => [] },
    inventoryUnitMovement: { createMany: async () => ({ count: 0 }) },
    inventoryUnitSale: { createMany: async () => ({ count: 0 }) },
    inventoryDiscrepancy: { upsert: async () => ({}) },
    product: {
      findUnique: async () => ({ id: "product-1", stockQuantity: 2, variants: [] }),
      update: async ({ data }) => ({ id: "product-1", ...data }),
    },
    stockTransfer: {
      findFirst: async () => null,
      create: async ({ data }) => ({
        id: data.id,
        ...data,
        lines: data.lines.create.map((line, index) => ({ id: `transfer-line-${index}`, ...line })),
      }),
    },
  };

  test("distributor exchange listing includes completed historical NCM records owned by the original delivery", async (t) => {
    let capturedWhere;
    const originalAssignmentFindMany = prisma.orderAssignment.findMany;
    const originalDeliveryFindMany = prisma.deliveryOrder.findMany;
    const originalExchangeFindMany = prisma.orderExchangeRequest.findMany;
    prisma.orderAssignment.findMany = async () => [{ orderId: "order-legacy-exchange" }];
    prisma.deliveryOrder.findMany = async () => [{ orderId: "order-legacy-exchange-2" }];
    prisma.orderExchangeRequest.findMany = async ({ where }) => {
      capturedWhere = where;
      return [{
        id: "exchange-legacy",
        orderId: "order-legacy-exchange",
        deliveryRoute: "NCM",
        status: "COMPLETED",
        ncmReturnOrderId: 8101,
        ncmReplacementOrderId: 8102,
      }];
    };
    t.after(() => {
      prisma.orderAssignment.findMany = originalAssignmentFindMany;
      prisma.deliveryOrder.findMany = originalDeliveryFindMany;
      prisma.orderExchangeRequest.findMany = originalExchangeFindMany;
    });

    const records = await listDistributorExchangeRequests({ distributorId: "dist-1" });

    assert.equal(records.length, 1);
    assert.deepEqual(capturedWhere.OR[1].OR, [
      { distributorId: "dist-1" },
      { settlementDistributorId: "dist-1" },
      { orderId: { in: ["order-legacy-exchange", "order-legacy-exchange-2"] } },
    ]);
    assert.deepEqual(capturedWhere.OR[1].ncmReturnOrderId, { not: null });
    assert.deepEqual(capturedWhere.OR[1].ncmReplacementOrderId, { not: null });
  });
  const seedWarehouseScans = (contextType, contextId, scans) => {
    const operation = contextType === "EXCHANGE_RETURN" ? "RECEIVE" : "PACK";
    scans.forEach((scan, index) => {
      scanEvents.push({
        id: `${contextId}-scan-${index + 1}`,
        distributorId: "dist-1",
        inventorySkuId: scan.inventorySkuId,
        operation,
        quantity: 1,
        matched: true,
        referenceType: contextType,
        referenceId: contextId,
        details: scan.condition ? { condition: scan.condition } : {},
      });
    });
  };
  return { tx, balances, ledgerEntries, stockSyncLocationKinds, seedWarehouseScans };
};

test("distributor cannot process an exchange owned by another hub", async (t) => {
  stubMethod(t, prisma, "$transaction", (callback) => callback({
    orderExchangeRequest: { findFirst: async () => null },
  }));

  await assert.rejects(
    processDistributorExchange({
      requestId: "exchange-1",
      distributorId: "dist-2",
      actorId: "account-1",
      action: "DISPATCH",
    }),
    (error) => error.code === "EXCHANGE_NOT_FOUND" && error.status === 404,
  );
});

test("replacement dispatch requires an admin-approved stock reservation", async (t) => {
  stubMethod(t, prisma, "$transaction", (callback) => callback({
    orderExchangeRequest: {
      findFirst: async () => ({
        id: "exchange-1",
        distributorId: "dist-1",
        deliveryRoute: "DISTRIBUTOR",
        status: "APPROVED_FOR_DISTRIBUTOR",
        inspectedAt: null,
        replacementStatus: null,
        replacementStockConsumedAt: null,
      }),
    },
  }));

  await assert.rejects(
    processDistributorExchange({
      requestId: "exchange-1",
      distributorId: "dist-1",
      actorId: "account-1",
      action: "DISPATCH",
    }),
    (error) => error.code === "EXCHANGE_RESERVATION_MISSING" && error.status === 409,
  );
});

test("distributor delivers the replacement before receiving and restocking the original exchange item", async (t) => {
  let updatedRequest;
  const inventory = createCustodyInventoryMocks();
  const inventoryTx = inventory.tx;
  const { stockSyncLocationKinds, seedWarehouseScans } = inventory;
  seedWarehouseScans("EXCHANGE_RETURN", "exchange-1", [
    { inventorySkuId: "sku-1", condition: "GOOD" },
    { inventorySkuId: "sku-1", condition: "DAMAGED" },
  ]);
  const ledgerEntries = [];
  let transferData;
  inventoryTx.stockTransfer.create = async ({ data }) => {
    transferData = data;
    return {
      id: data.id,
      ...data,
      lines: data.lines.create.map((line, index) => ({ id: `transfer-line-${index}`, ...line })),
    };
  };
  const baseInventoryEntryCreate = inventoryTx.inventoryLedgerEntry.create;
  inventoryTx.inventoryLedgerEntry.create = async ({ data }) => {
    ledgerEntries.push(data);
    return baseInventoryEntryCreate({ data });
  };
  let request = {
    id: "exchange-1",
    orderId: "order-1",
    distributorId: "dist-1",
    deliveryRoute: "DISTRIBUTOR",
    status: "APPROVED_FOR_DISTRIBUTOR",
    items: [{ productId: "product-1", size: "S", color: "Red", quantity: 2 }],
    inspectedAt: null,
    replacementStatus: "READY_FOR_DISPATCH",
    replacementDeliveredAt: null,
    cardId: null,
  };
  const tx = {
    taxRegistrationVersion: {
      findFirst: async () => ({ taxStatus: "VAT_REGISTERED", vatNumber: "123456789" }),
    },
    vatRateVersion: {
      findFirst: async () => ({ vatRate: "13.00" }),
    },
    orderExchangeRequest: {
      findFirst: async () => request,
      update: async ({ data }) => {
        updatedRequest = data;
        request = { ...request, ...data };
        return request;
      },
    },
    orderExchangeEvent: { create: async () => ({}) },
    ...inventoryTx,
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  await assert.rejects(processDistributorExchange({
    requestId: "exchange-1",
    distributorId: "dist-1",
    actorId: "account-1",
    action: "RECEIVE_AND_INSPECT",
    inspectedItems: [
      { productId: "product-1", size: "S", color: "Red", quantity: 1, condition: "GOOD" },
      { productId: "product-1", size: "S", color: "Red", quantity: 1, condition: "DAMAGED" },
    ],
    notes: "One returned unit has a damaged seam.",
  }), { code: "EXCHANGE_REPLACEMENT_NOT_DELIVERED" });
  assert.equal(transferData, undefined);

  request = {
    ...request,
    status: "IN_PROGRESS",
    replacementStatus: "DELIVERED",
    replacementDeliveredAt: new Date(),
  };
  const result = await processDistributorExchange({
    requestId: "exchange-1",
    distributorId: "dist-1",
    actorId: "account-1",
    action: "RECEIVE_AND_INSPECT",
    inspectedItems: [
      { productId: "product-1", size: "S", color: "Red", quantity: 1, condition: "GOOD" },
      { productId: "product-1", size: "S", color: "Red", quantity: 1, condition: "DAMAGED" },
    ],
    notes: "One returned unit has a damaged seam.",
    postExchangeAccounting: async () => null,
  });

  assert.equal(result.status, "COMPLETED");
  assert.equal(updatedRequest.returnPickupStatus, "PICKUP_COMPLETE");
  assert.ok(updatedRequest.inspectedAt instanceof Date);
  assert.equal(updatedRequest.inspectionResult, "DAMAGED");
  assert.equal(ledgerEntries.filter((entry) => entry.movementType === "DAMAGE").length, 1);
  assert.equal(ledgerEntries.some((entry) =>
    entry.referenceType === "EXCHANGE_CUSTODY_DISPOSITION" && entry.movementType === "TRANSFER_RECEIPT"
  ), true);
  assert.equal(ledgerEntries[0].quantity, 1);
  assert.equal(transferData.transferKind, "EXCHANGE_RETURN_INBOUND");
  assert.equal(transferData.destinationLocationId, "location-2");
  assert.ok(updatedRequest.returnItemHoldAt instanceof Date);
  assert.ok(updatedRequest.completedAt instanceof Date);
  assert.deepEqual(stockSyncLocationKinds, ["DISTRIBUTOR", "DISTRIBUTOR"]);
});

test("distributor inspects and restocks NCM exchange returns after Admin reconciliation", async (t) => {
  let updatedRequest;
  const inventory = createCustodyInventoryMocks();
  inventory.seedWarehouseScans("EXCHANGE_RETURN", "ncm-exchange-1", [
    { inventorySkuId: "sku-1", condition: "GOOD" },
    { inventorySkuId: "sku-1", condition: "DAMAGED" },
  ]);
  const ledgerEntries = [];
  const baseInventoryEntryCreate = inventory.tx.inventoryLedgerEntry.create;
  inventory.tx.inventoryLedgerEntry.create = async ({ data }) => {
    ledgerEntries.push(data);
    return baseInventoryEntryCreate({ data });
  };
  const request = {
    id: "ncm-exchange-1",
    distributorId: "dist-1",
    settlementDistributorId: "dist-1",
    deliveryRoute: "NCM",
    status: "RETURN_RECEIVED",
    manufacturerReceivedAt: new Date(),
    items: [{ productId: "product-1", size: "S", color: "Red", quantity: 2 }],
    inspectedAt: null,
  };
  const tx = {
    orderExchangeRequest: {
      findFirst: async () => request,
      update: async ({ data }) => {
        updatedRequest = data;
        return { ...request, ...data };
      },
    },
    orderExchangeEvent: { create: async ({ data }) => data },
    ...inventory.tx,
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  const result = await processDistributorExchange({
    requestId: request.id,
    distributorId: "dist-1",
    actorId: "account-1",
    action: "RECEIVE_AND_INSPECT",
    inspectedItems: [
      { productId: "product-1", size: "S", color: "Red", quantity: 1, condition: "GOOD" },
      { productId: "product-1", size: "S", color: "Red", quantity: 1, condition: "DAMAGED" },
    ],
    notes: "One unit has a torn seam.",
  });

  assert.equal(result.status, "INSPECTED");
  assert.equal(updatedRequest.inspectionResult, "DAMAGED");
  assert.ok(ledgerEntries.some((entry) =>
    entry.referenceType === "EXCHANGE_CUSTODY_DISPOSITION" && entry.movementType === "TRANSFER_RECEIPT"
  ));
  assert.ok(ledgerEntries.some((entry) => entry.movementType === "DAMAGE"));
  assert.equal(ledgerEntries.some((entry) => entry.referenceType === "EXCHANGE_CUSTODY_DISPOSITION" && entry.movementType === "TRANSFER_RECEIPT"), true);
  assert.equal(updatedRequest.returnItemHoldAt, undefined);
});

test("dispatch consumes reserved stock without issuing another bill", async (t) => {
  const ledgerEntries = [];
  const scanEvents = [{
    id: "replacement-scan-1",
    distributorId: "dist-1",
    inventorySkuId: "sku-m-black",
    operation: "PACK",
    quantity: 1,
    matched: true,
    referenceType: "EXCHANGE_REPLACEMENT",
    referenceId: "exchange-1",
    details: {},
  }];
  let updatedRequest;
  const tx = {
    taxRegistrationVersion: {
      findFirst: async () => ({ taxStatus: "VAT_REGISTERED", vatNumber: "123456789" }),
    },
    vatRateVersion: {
      findFirst: async () => ({ vatRate: "13.00" }),
    },
    orderExchangeRequest: {
      findFirst: async () => ({
          id: "exchange-1",
          orderId: "order-1",
          distributorId: "dist-1",
          deliveryRoute: "DISTRIBUTOR",
          status: "IN_PROGRESS",
          inspectedAt: new Date(),
          replacementItems: [{ productId: "product-1", size: "M", color: "Black", quantity: 1 }],
          items: [{ productId: "product-1", size: "S", color: "Red", quantity: 1 }],
          priceDifference: 25,
          replacementStockReservedAt: new Date(),
          replacementStockConsumedAt: null,
          replacementStatus: "READY_FOR_DISPATCH",
        }),
      update: async ({ data }) => {
        updatedRequest = data;
        return { id: "exchange-1", ...data };
      },
    },
    orderExchangeEvent: {
      findFirst: async () => ({
        metadata: {
          replacementReservations: [{ inventorySkuId: "sku-1", locationId: "location-1", quantity: 1 }],
        },
      }),
      create: async () => ({}),
    },
    orderAssignment: {
      findFirst: async () => ({ id: "assignment-1" }),
    },
    inventorySku: {
      findUnique: async () => ({
        id: "sku-1",
        productId: "product-1",
        sizeKey: "m",
        colorKey: "black",
        isActive: true,
      }),
      findMany: async () => [{
        id: "sku-m-black",
        productId: "product-1",
        size: "M",
        color: "Black",
        sizeKey: "m",
        colorKey: "black",
        isActive: true,
        product: { name: "Shirt" },
      }],
    },
    warehouseScanEvent: {
      findMany: async ({ where }) => scanEvents.filter((event) => (
        event.distributorId === where.distributorId &&
        event.referenceType === where.referenceType &&
        event.referenceId === where.referenceId &&
        where.operation.in.includes(event.operation)
      )),
    },
    inventoryBalance: {
      upsert: async () => ({ id: "balance-1", locationId: "location-1", quantityOnHand: 2, reservedQuantity: 0 }),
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
        ledgerEntries.push(data);
        return data;
      },
      update: async ({ data }) => data,
    },
    inventoryUnit: { findMany: async () => [] },
    inventoryUnitMovement: { createMany: async () => ({ count: 0 }) },
    inventoryUnitSale: { createMany: async () => ({ count: 0 }) },
    product: {
      findUnique: async () => ({ id: "product-1", stockQuantity: 2, variants: [] }),
      update: async ({ data }) => data,
    },
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  const result = await processDistributorExchange({
    requestId: "exchange-1",
    distributorId: "dist-1",
    actorId: "account-1",
    action: "DISPATCH",
  });

  test("assigned distributor confirms NCM replacement delivery and posts COD/accounting", async (t) => {
    let updatedRequest;
    const codPostings = [];
    const accountingPostings = [];
    const request = {
      id: "ncm-exchange-delivery",
      orderId: "order-ncm-delivery",
      distributorId: "dist-1",
      settlementDistributorId: "dist-1",
      deliveryRoute: "NCM",
      status: "INSPECTED",
      inspectedAt: new Date("2026-12-10T10:00:00.000Z"),
      priceDifference: 100,
      customerExchangeCharge: 0,
      priceDifferenceCodAmount: 100,
      ncmReturnOrderId: 8122,
      ncmReplacementOrderId: 8123,
      replacementStatus: "DELIVERED",
      replacementDeliveredAt: null,
      cardId: null,
    };
    const tx = {
      orderExchangeRequest: {
        findFirst: async () => request,
        update: async ({ data }) => {
          updatedRequest = data;
          return { ...request, ...data };
        },
      },
      orderExchangeEvent: {
        create: async ({ data }) => data,
      },
    };
    stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

    const result = await processDistributorExchange({
      requestId: request.id,
      distributorId: "dist-1",
      actorId: "account-1",
      action: "DELIVER",
      postExchangeCod: async (input) => {
        codPostings.push(input);
        return { id: "cod-journal" };
      },
      postExchangeAccounting: async (input) => {
        accountingPostings.push(input);
        return { id: "exchange-journal" };
      },
      createLogisticsPayable: async () => null,
      postLogisticsAccounting: async () => null,
      fetchOrder: async (ncmOrderId) => ({
        data: {
          orderid: ncmOrderId,
          delivery_charge: ncmOrderId === 8123 ? "25.00" : "30.00",
          payment_status: ncmOrderId === 8123 ? "Completed" : undefined,
        },
      }),
    });

    assert.equal(result.status, "COMPLETED");
    assert.equal(result.replacementStatus, "DELIVERED");
    assert.ok(updatedRequest.replacementDeliveredAt instanceof Date);
    assert.equal(updatedRequest.ncmPaymentStatus, "COMPLETED");
    assert.ok(updatedRequest.ncmPaymentStatusSyncedAt instanceof Date);
    assert.equal(codPostings.length, 1);
    assert.equal(accountingPostings.length, 1);
    assert.equal(codPostings[0].exchangeRequest.replacementDeliveredAt instanceof Date, true);
  });

  test("assigned distributor cannot confirm NCM exchange delivery before COD payment is completed", async (t) => {
    const request = {
      id: "ncm-exchange-unpaid",
      orderId: "order-ncm-unpaid",
      distributorId: "dist-1",
      deliveryRoute: "NCM",
      status: "INSPECTED",
      inspectedAt: new Date(),
      priceDifference: 100,
      customerExchangeCharge: 0,
      priceDifferenceCodAmount: 100,
      ncmReturnOrderId: 8122,
      ncmReplacementOrderId: 8123,
      replacementStatus: "DELIVERED",
      replacementDeliveredAt: null,
    };
    const tx = {
      orderExchangeRequest: {
        findFirst: async () => request,
        update: async () => request,
      },
      orderExchangeEvent: { create: async ({ data }) => data },
    };
    stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

    await assert.rejects(processDistributorExchange({
      requestId: request.id,
      distributorId: "dist-1",
      actorId: "account-1",
      action: "DELIVER",
      fetchOrder: async (ncmOrderId) => ({
        data: {
          orderid: ncmOrderId,
          delivery_charge: "25.00",
          payment_status: ncmOrderId === 8123 ? "Pending" : "Completed",
        },
      }),
    }), { code: "NCM_EXCHANGE_COD_PAYMENT_NOT_CONFIRMED" });
  });

  test("assigned distributor can refresh payment status after an NCM exchange completes", async (t) => {
    let updatedRequest;
    let event;
    const request = {
      id: "ncm-exchange-payment-refresh",
      orderId: "order-ncm-refresh",
      distributorId: "dist-1",
      deliveryRoute: "NCM",
      status: "COMPLETED",
      replacementStatus: "DELIVERED",
      ncmReplacementOrderId: 8123,
      ncmPaymentStatus: "COMPLETED",
      priceDifference: 100,
      customerExchangeCharge: 0,
      priceDifferenceCodAmount: 100,
    };
    const tx = {
      orderExchangeRequest: {
        findFirst: async () => request,
        update: async ({ data }) => {
          updatedRequest = { ...request, ...data };
          return updatedRequest;
        },
      },
      orderExchangeEvent: {
        create: async ({ data }) => {
          event = data;
          return data;
        },
      },
    };
    stubMethod(t, prisma.orderExchangeRequest, "findFirst", async () => request);
    stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

    const result = await processDistributorExchange({
      requestId: request.id,
      distributorId: "dist-1",
      actorId: "account-1",
      action: "SYNC_PAYMENT_STATUS",
      fetchOrder: async () => ({ data: { payment_status: "Pending" } }),
    });

    assert.equal(result.ncmPaymentStatus, "PENDING");
    assert.ok(result.ncmPaymentStatusSyncedAt instanceof Date);
    assert.equal(event.eventType, "NCM_PAYMENT_STATUS_SYNCED");
    assert.equal(event.metadata.ncmReplacementOrderId, 8123);
    assert.match(event.idempotencyKey, new RegExp(`^EXCHANGE:${request.id}:NCM_PAYMENT_STATUS_SYNCED:`));
  });

  test("NCM exchange with zero approved COD completes without waiting for payment", async (t) => {
    const request = {
      id: "ncm-exchange-zero-cod",
      orderId: "order-ncm-zero-cod",
      distributorId: "dist-1",
      deliveryRoute: "NCM",
      status: "INSPECTED",
      inspectedAt: new Date("2026-12-10T10:00:00.000Z"),
      ncmReturnOrderId: 8122,
      ncmReplacementOrderId: 8123,
      replacementStatus: "DELIVERED",
      replacementDeliveredAt: null,
      priceDifference: -50,
      customerExchangeCharge: 100,
      priceDifferenceCodAmount: 0,
    };
    let codPostingCount = 0;
    let accountingPostingCount = 0;
    const tx = {
      orderExchangeRequest: {
        findFirst: async () => request,
        update: async ({ data }) => ({ ...request, ...data }),
      },
      orderExchangeEvent: { create: async ({ data }) => data },
    };
    stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

    const result = await processDistributorExchange({
      requestId: request.id,
      distributorId: "dist-1",
      actorId: "account-1",
      action: "DELIVER",
      postExchangeCod: async () => {
        codPostingCount += 1;
      },
      postExchangeAccounting: async () => {
        accountingPostingCount += 1;
      },
      createLogisticsPayable: async () => null,
      fetchOrder: async (ncmOrderId) => ({
        data: {
          orderid: ncmOrderId,
          delivery_charge: "25.00",
          payment_status: "Pending",
        },
      }),
    });

    assert.equal(result.status, "COMPLETED");
    assert.equal(result.ncmPaymentStatus, "NOT_REQUIRED");
    assert.equal(codPostingCount, 0);
    assert.equal(accountingPostingCount, 1);

    stubMethod(t, prisma.orderExchangeRequest, "findFirst", async () => ({
      ...request,
      status: "COMPLETED",
      replacementStatus: "DELIVERED",
    }));
    await assert.rejects(processDistributorExchange({
      requestId: request.id,
      distributorId: "dist-1",
      actorId: "account-1",
      action: "SYNC_PAYMENT_STATUS",
      fetchOrder: async () => assert.fail("A zero-COD exchange must not query NCM for payment."),
    }), { code: "NCM_EXCHANGE_PAYMENT_NOT_REQUIRED" });
  });

  assert.equal(result.replacementStatus, "DISPATCHED");
  assert.equal(updatedRequest.replacementPaperBillNumber, undefined);
  assert.equal(updatedRequest.replacementPaperBillAllocationId, undefined);
  assert.ok(updatedRequest.replacementStockConsumedAt instanceof Date);
  assert.equal(ledgerEntries.length, 1);
  assert.equal(ledgerEntries[0].movementType, "FULFILLMENT");
  assert.equal(ledgerEntries[0].referenceType, "EXCHANGE");
});

test("replacement delivery remains in progress until the original exchange item is received", async (t) => {
  const exchange = {
    id: "exchange-1",
    orderId: "order-1",
    distributorId: "dist-1",
    deliveryRoute: "DISTRIBUTOR",
    logisticsSettlementAmount: 50,
    priceDifference: 25,
    customerExchangeCharge: 5,
    status: "IN_PROGRESS",
    replacementStatus: "DISPATCHED",
    replacementStockConsumedAt: new Date(),
  };
  const serviceCharges = [];
  let accountingPosted = false;
  const tx = {
    orderExchangeRequest: {
      findFirst: async () => exchange,
      update: async ({ data }) => ({ ...exchange, ...data }),
    },
    orderAssignment: {
      findFirst: async () => ({ id: "assignment-1" }),
    },
    distributorCashEvent: {
      findFirst: async ({ where }) => where.eventType === "EXCHANGE_UPGRADE_COLLECTION"
        ? { amount: 30, status: "VERIFIED" }
        : null,
    },
    distributor: {
      findUnique: async () => ({ id: "dist-1", name: "Distributor One" }),
    },
    orderExchangeEvent: { create: async () => ({}) },
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  const result = await processDistributorExchange({
    requestId: "exchange-1",
    distributorId: "dist-1",
    actorId: "account-1",
    action: "DELIVER",
    postExchangeAccounting: async () => {
      accountingPosted = true;
      return { id: "exchange-journal-1" };
    },
    accrueServiceCharge: async (charge) => serviceCharges.push(charge),
    verifyDeliveryOtp: async () => ({ verified: true }),
  });

  assert.equal(result.status, "IN_PROGRESS");
  assert.equal(result.replacementStatus, "DELIVERED");
  assert.ok(result.replacementDeliveredAt instanceof Date);
  assert.equal(serviceCharges.length, 0);
  assert.equal(accountingPosted, false);
});

test("self-delivery exchange cannot complete without a customer handoff code", async (t) => {
  let exchangeUpdated = false;
  const request = {
    id: "exchange-no-otp",
    orderId: "order-1",
    distributorId: "dist-1",
    deliveryRoute: "DISTRIBUTOR",
    status: "IN_PROGRESS",
    replacementStatus: "DISPATCHED",
    replacementStockConsumedAt: new Date(),
    replacementDeliveredAt: null,
    completedAt: null,
  };
  const tx = {
    orderExchangeRequest: {
      findFirst: async () => request,
      update: async () => {
        exchangeUpdated = true;
        return request;
      },
    },
    deliveryOtpChallenge: { findUnique: async () => null },
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  await assert.rejects(processDistributorExchange({
    requestId: request.id,
    distributorId: "dist-1",
    actorId: "account-1",
    action: "DELIVER",
  }), { code: "EXCHANGE_OTP_REQUIRED" });
  assert.equal(exchangeUpdated, false);
});

test("self-delivery exchange cannot be marked delivered before Admin verifies exact price-difference evidence", async (t) => {
  let accountingPosted = false;
  let paymentEvidence = null;
  const tx = {
    orderExchangeRequest: {
      findFirst: async () => ({
        id: "exchange-1",
        orderId: "order-1",
        distributorId: "dist-1",
        deliveryRoute: "DISTRIBUTOR",
        status: "IN_PROGRESS",
        replacementStatus: "DISPATCHED",
        replacementStockConsumedAt: new Date(),
        priceDifference: -50,
      }),
    },
    distributorCashEvent: { findFirst: async () => paymentEvidence },
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  await assert.rejects(
    processDistributorExchange({
      requestId: "exchange-1",
      distributorId: "dist-1",
      actorId: "account-1",
      action: "DELIVER",
      postExchangeAccounting: async () => {
        accountingPosted = true;
      },
    }),
    (error) => error.code === "EXCHANGE_PAYMENT_NOT_VERIFIED" && error.status === 409,
  );
  paymentEvidence = { amount: 49, status: "VERIFIED" };
  await assert.rejects(
    processDistributorExchange({
      requestId: "exchange-1",
      distributorId: "dist-1",
      actorId: "account-1",
      action: "DELIVER",
      postExchangeAccounting: async () => {
        accountingPosted = true;
      },
    }),
    (error) => error.code === "EXCHANGE_PAYMENT_NOT_VERIFIED" && error.status === 409,
  );
  assert.equal(accountingPosted, false);
});
