import assert from "node:assert/strict";
import test from "node:test";
import { recordDistributorOrderScan } from "../services/distributorOrderScanService.js";
import { reconcileReturnedUnitsForOrder } from "../services/serializedUnitReturnReconciliationService.js";
import { isOrderDeliveredForReturnExchange } from "../services/returnExchangeRouting.js";

const makeDeliveredOrderReconciliationHarness = ({ contextType = "CUSTOMER_RETURN" } = {}) => {
  const sku = {
    id: "sku-jacket-m-brown",
    productId: "prod-jacket",
    size: "M",
    color: "Brown",
    sizeKey: "m",
    colorKey: "brown",
    isActive: true,
    skuCode: "JACKET-M-BRN",
    product: { id: "prod-jacket", name: "Jacket", image: [], price: 3479 },
    balances: [{ quantityOnHand: 2, reservedQuantity: 0 }],
  };
  const units = [
    {
      id: "unit-picked-3fx",
      unitCode: "3FXSP8GQ",
      inventorySkuId: sku.id,
      status: "IN_STOCK",
      currentLocationId: "loc-dist-1",
      currentLocation: { id: "loc-dist-1", distributorId: "dist-1", kind: "DISTRIBUTOR", inventoryOwner: "PLATFORM", isActive: true },
      inventorySku: sku,
    },
    {
      id: "unit-sibling-sold",
      unitCode: "SIBLING99",
      inventorySkuId: sku.id,
      status: "SOLD",
      currentLocationId: null,
      currentLocation: null,
      inventorySku: sku,
    },
    {
      id: "unit-other-order",
      unitCode: "OTHERORD1",
      inventorySkuId: sku.id,
      status: "SOLD",
      currentLocationId: null,
      currentLocation: null,
      inventorySku: sku,
    },
  ];
  const sales = [
    {
      id: "sale-sibling",
      inventoryUnitId: "unit-sibling-sold",
      orderId: "order-33a4",
      distributorId: "dist-1",
      soldAt: new Date(),
      inventoryUnit: units[1],
    },
    {
      id: "sale-other",
      inventoryUnitId: "unit-other-order",
      orderId: "order-other-999",
      distributorId: "dist-1",
      soldAt: new Date(),
      inventoryUnit: units[2],
    },
  ];
  const ledgerEntries = [
    {
      id: "ledger-fulfill-1",
      referenceId: "order-33a4",
      inventorySkuId: sku.id,
      movementType: "FULFILLMENT",
      quantity: 1,
      serializedUnitIds: ["unit-sibling-sold"],
    },
  ];
  const scanEvents = [
    {
      id: "pick-scan-1",
      distributorId: "dist-1",
      inventorySkuId: sku.id,
      inventoryUnitId: "unit-picked-3fx",
      scanCode: "3FXSP8GQ",
      operation: "PICK",
      referenceType: "ORDER_PICK",
      referenceId: "assign-33a4",
      quantity: 1,
      matched: true,
      details: { contextType: "ORDER_PICK" },
      createdAt: new Date(),
      inventoryUnit: units[0],
    },
  ];

  const tx = {
    order: {
      findUnique: async ({ where }) => (
        where.id === "order-33a4"
          ? {
              id: "order-33a4",
              orderType: "WEBSITE",
              status: "Delivered",
              fulfillmentStatus: "delivered",
              userId: "cust-1",
              address: { name: "Customer One", phone: "9800000000", email: "c@example.com" },
              items: [{ productId: "prod-jacket", inventorySkuId: sku.id, name: "Jacket", size: "M", color: "Brown", quantity: 1 }],
              deliveryOrder: null,
            }
          : null
      ),
    },
    orderAssignment: {
      findFirst: async ({ where }) => (
        where.orderId === "order-33a4"
          ? { id: "assign-33a4", orderId: "order-33a4", distributorId: "dist-1", status: "delivered" }
          : null
      ),
    },
    customerReturn: {
      findFirst: async () => ({
        id: "return-33a4",
        orderId: "order-33a4",
        lifecycleStatus: contextType === "NCM_RETURN" ? "RECEIVED_AT_WAREHOUSE" : "DISTRIBUTOR_RETURN_PENDING",
        inspectedAt: null,
        items: [{ productId: "prod-jacket", inventorySkuId: sku.id, name: "Jacket", size: "M", color: "Brown", quantity: 1 }],
      }),
    },
    orderExchangeRequest: {
      findFirst: async () => ({
        id: "exchange-33a4",
        orderId: "order-33a4",
        status: contextType === "EXCHANGE_RETURN" ? "IN_PROGRESS" : "COMPLETED",
        deliveryRoute: "DISTRIBUTOR",
        items: [{ productId: "prod-jacket", inventorySkuId: sku.id, name: "Jacket", size: "M", color: "Brown", quantity: 1 }],
        replacementItems: [{ productId: "prod-jacket", inventorySkuId: sku.id, name: "Jacket", size: "L", color: "Brown", quantity: 1 }],
        inspectedAt: null,
        replacementStatus: "DELIVERED",
        replacementDeliveredAt: new Date(),
      }),
      findMany: async () => [],
    },
    inventorySku: {
      findMany: async () => [sku],
      findFirst: async ({ where }) => (where?.OR?.some((c) => c.id === sku.id || c.skuCode === sku.skuCode) ? sku : null),
    },
    inventoryUnit: {
      findUnique: async ({ where }) => units.find((u) => u.id === where.id || u.unitCode === where.unitCode) || null,
      updateMany: async ({ where, data }) => {
        const matches = units.filter((u) =>
          u.id === where.id &&
          u.status === where.status &&
          u.currentLocationId === where.currentLocationId
        );
        for (const u of matches) Object.assign(u, data);
        return { count: matches.length };
      },
    },
    inventoryUnitSale: {
      findFirst: async ({ where }) => sales.find((s) =>
        s.inventoryUnitId === where.inventoryUnitId &&
        (where.orderId === undefined || s.orderId === where.orderId)
      ) || null,
      findMany: async ({ where }) => sales.filter((s) => {
        const u = units.find((cand) => cand.id === s.inventoryUnitId);
        return s.orderId === where.orderId && u?.inventorySkuId === where.inventoryUnit.inventorySkuId;
      }),
      update: async ({ where, data }) => {
        const s = sales.find((cand) => cand.id === where.id);
        Object.assign(s, data);
        s.inventoryUnit = units.find((u) => u.id === s.inventoryUnitId);
        return s;
      },
    },
    inventoryLedgerEntry: {
      findFirst: async ({ where }) => ledgerEntries.find((e) => e.referenceId === where.referenceId && e.inventorySkuId === where.inventorySkuId) || null,
      findMany: async ({ where }) => ledgerEntries.filter((e) => e.referenceId === where.referenceId && e.inventorySkuId === where.inventorySkuId),
      update: async ({ where, data }) => {
        const e = ledgerEntries.find((cand) => cand.id === where.id);
        Object.assign(e, data);
        return e;
      },
    },
    inventoryBalance: {
      findMany: async () => sku.balances,
    },
    user: {
      findUnique: async () => ({ name: "Customer One", email: "c@example.com", phone: "9800000000" }),
    },
    warehouseScanEvent: {
      findMany: async ({ where }) => scanEvents.filter((e) =>
        (where.distributorId === undefined || e.distributorId === where.distributorId) &&
        e.referenceType === where.referenceType &&
        e.referenceId === where.referenceId &&
        where.operation.in.includes(e.operation)
      ),
      findUnique: async ({ where }) => scanEvents.find((e) => e.idempotencyKey === where.idempotencyKey) || null,
      create: async ({ data }) => {
        const event = { id: `scan-${scanEvents.length + 1}`, createdAt: new Date(), ...data };
        scanEvents.push(event);
        return event;
      },
    },
  };

  return { tx, units, sales, ledgerEntries };
};

test("customer return and exchange return accept ORDER_PICK unit QR when sibling unit was marked sold and reconcile atomically", async () => {
  for (const contextType of ["CUSTOMER_RETURN", "EXCHANGE_RETURN"]) {
    const { tx, units, sales, ledgerEntries } = makeDeliveredOrderReconciliationHarness({ contextType });
    const contextId = contextType === "CUSTOMER_RETURN" ? "return-33a4" : "exchange-33a4";

    // Unit sold to another order is still rejected.
    await assert.rejects(
      recordDistributorOrderScan({
        tx,
        distributorId: "dist-1",
        actorId: "actor-1",
        contextType,
        contextId,
        scanCode: "OTHERORD1",
        condition: "GOOD",
        idempotencyKey: `wrong-${contextType}`,
      }),
      { code: "RETURN_UNIT_ORDER_MISMATCH" },
    );

    // Unit scanned in ORDER_PICK for this delivered order is accepted.
    const progress = await recordDistributorOrderScan({
      tx,
      distributorId: "dist-1",
      actorId: "actor-1",
      contextType,
      contextId,
      scanCode: "3FXSP8GQ",
      condition: "GOOD",
      idempotencyKey: `ok-${contextType}`,
    });
    assert.equal(progress.complete, true);
    assert.equal(progress.scans[0].inventoryUnitId, "unit-picked-3fx");

    // Reconcile swaps the sibling unit back to IN_STOCK and marks 3FXSP8GQ as SOLD.
    await reconcileReturnedUnitsForOrder({
      tx,
      orderId: "order-33a4",
      distributorId: "dist-1",
      items: [{ productId: "prod-jacket", size: "M", color: "Brown", quantity: 1, inventoryUnitIds: ["unit-picked-3fx"] }],
    });

    const returnedUnit = units.find((u) => u.id === "unit-picked-3fx");
    const siblingUnit = units.find((u) => u.id === "unit-sibling-sold");
    assert.equal(returnedUnit.status, "SOLD");
    assert.equal(returnedUnit.currentLocationId, null);
    assert.equal(siblingUnit.status, "IN_STOCK");
    assert.equal(siblingUnit.currentLocationId, "loc-dist-1");
    assert.equal(sales.find((s) => s.id === "sale-sibling").inventoryUnitId, "unit-picked-3fx");
    assert.deepEqual(ledgerEntries[0].serializedUnitIds, ["unit-picked-3fx"]);
  }
});

test("isOrderDeliveredForReturnExchange recognizes delivered fulfillmentStatus", () => {
  assert.equal(isOrderDeliveredForReturnExchange({
    order: { status: "Shipped", fulfillmentStatus: "delivered" },
    assignment: { status: "ready_for_pickup" },
  }), true);
});
