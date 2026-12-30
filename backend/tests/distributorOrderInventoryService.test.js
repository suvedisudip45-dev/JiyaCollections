import assert from "node:assert/strict";
import test from "node:test";
import { consumeDistributorOrderInventory } from "../services/distributorOrderInventoryService.js";

test("distributor fulfillment preserves cost layers and bounds delivery-attempt inventory keys", async () => {
  const locationId = "00000000-0000-4000-8000-000000000001";
  const inventorySkuId = "00000000-0000-4000-8000-000000000002";
  const costLayerId = "00000000-0000-4000-8000-000000000003";
  const balance = {
    id: "balance-1",
    locationId,
    inventorySkuId,
    quantityOnHand: 5,
    reservedQuantity: 1,
  };
  const costLayer = {
    id: costLayerId,
    manufacturerId: "manufacturer-1",
    unitCogs: "125.50",
    unitVatAmount: "0",
    vatInvoiceVerified: false,
    manufacturerPayableRecognizedAtProduction: true,
    unitDeliveryCost: "12.00",
    createdAt: new Date("2026-10-01T00:00:00.000Z"),
  };
  const movements = [{
    inventorySkuId,
    sourceLocationId: null,
    destinationLocationId: locationId,
    quantity: 5,
    productionCostLayerId: costLayer.id,
    productionCostLayer: costLayer,
  }];
  const createdMovements = [];
  const units = new Map([["unit-1", {
    id: "unit-1",
    unitCode: "FL4LD6KU",
    inventorySkuId,
    currentLocationId: locationId,
    status: "IN_STOCK",
  }]]);
  const unitSales = [];
  const unitMovements = [];
  const product = { id: "product-1", variants: [] };
  const balances = new Map([[`${balance.locationId}:${balance.inventorySkuId}`, balance]]);
  const tx = {
    inventorySku: {
      findUnique: async () => ({ id: inventorySkuId, productId: "product-1", isActive: true }),
    },
    inventoryBalance: {
      findMany: async ({ where }) => {
        if (where.location?.distributorId) return [{ ...balance }];
        return [{
          ...balance,
          inventorySku: { size: "M", color: "Blue", sizeKey: "m", colorKey: "blue" },
        }];
      },
      upsert: async ({ where, create }) => {
        const key = `${where.locationId_inventorySkuId.locationId}:${where.locationId_inventorySkuId.inventorySkuId}`;
        if (!balances.has(key)) balances.set(key, { ...create });
        return balances.get(key);
      },
      findUnique: async ({ where }) => balances.get(
        `${where.locationId_inventorySkuId.locationId}:${where.locationId_inventorySkuId.inventorySkuId}`,
      ) || null,
      updateMany: async ({ where, data }) => {
        const target = where.id ? balance : balances.get(`${where.locationId}:${where.inventorySkuId}`);
        if (!target) return { count: 0 };
        if (typeof where.quantityOnHand === "number" && target.quantityOnHand !== where.quantityOnHand) return { count: 0 };
        if (typeof where.reservedQuantity === "number" && target.reservedQuantity !== where.reservedQuantity) return { count: 0 };
        if (data.quantityOnHand?.decrement) target.quantityOnHand -= data.quantityOnHand.decrement;
        if (data.quantityOnHand?.increment) target.quantityOnHand += data.quantityOnHand.increment;
        if (data.reservedQuantity) target.reservedQuantity -= data.reservedQuantity.decrement;
        return { count: 1 };
      },
    },
    inventoryLedgerEntry: {
      findMany: async ({ where }) => where.referenceType
        ? []
        : movements,
      findUnique: async () => null,
      create: async ({ data }) => {
        const entry = { id: `entry-${createdMovements.length + 1}`, createdAt: new Date(), ...data };
        createdMovements.push(entry);
        return entry;
      },
      update: async ({ where, data }) => {
        const entry = createdMovements.find((movement) => movement.id === where.id);
        Object.assign(entry, data);
        return entry;
      },
    },
    inventoryLocation: {
      findMany: async ({ where }) => where.id.in.map((id) => ({
        id,
        kind: "DISTRIBUTOR",
      })),
    },
    inventoryUnit: {
      findMany: async ({ where, take }) => {
        let selected = [...units.values()].filter((unit) => (
          (!where.id?.in || where.id.in.includes(unit.id)) &&
          (!where.id?.notIn || !where.id.notIn.includes(unit.id)) &&
          (!where.inventorySkuId || unit.inventorySkuId === where.inventorySkuId) &&
          (!where.currentLocationId?.in || where.currentLocationId.in.includes(unit.currentLocationId)) &&
          (typeof where.currentLocationId !== "string" || unit.currentLocationId === where.currentLocationId) &&
          (!where.status?.in || where.status.in.includes(unit.status)) &&
          (!where.status || (typeof where.status === "string"
            ? unit.status === where.status
            : !where.status.in || where.status.in.includes(unit.status)))
        ));
        if (typeof take === "number") selected = selected.slice(0, take);
        return selected.map((unit) => ({
          id: unit.id,
          unitCode: unit.unitCode,
          currentLocationId: unit.currentLocationId,
        }));
      },
      updateMany: async ({ where, data }) => {
        for (const id of where.id.in) Object.assign(units.get(id), data);
        return { count: where.id.in.length };
      },
    },
    inventoryUnitMovement: {
      createMany: async ({ data }) => {
        unitMovements.push(...data);
        return { count: data.length };
      },
    },
    inventoryUnitSale: {
      createMany: async ({ data }) => {
        unitSales.push(...data);
        return { count: data.length };
      },
    },
    order: { findUnique: async () => ({ distributorId: "distributor-1" }) },
    orderAssignment: {
      findFirst: async () => null,
    },
    product: {
      findUnique: async () => product,
      update: async ({ data }) => Object.assign(product, data),
    },
  };

  await assert.rejects(
    consumeDistributorOrderInventory({
      tx,
      orderId: "direct-order-1",
      distributorId: "distributor-1",
      assignmentId: "assignment-1",
      actorId: "account-1",
      directSale: true,
      items: [{
        productId: "product-1",
        inventorySkuId,
        size: "M",
        color: "Blue",
        quantity: 2,
        inventoryUnitIds: ["unit-1"],
        inventoryUnitCodes: ["UPS9NKTD"],
      }],
    }),
    /scanned unit code no longer matches its serialized stock unit/i,
  );
  assert.equal(balance.quantityOnHand, 5);
  assert.equal(units.get("unit-1").status, "IN_STOCK");

  const result = await consumeDistributorOrderInventory({
    tx,
    orderId: "direct-order-1",
    distributorId: "distributor-1",
    assignmentId: "assignment-1",
    actorId: "account-1",
    directSale: true,
    items: [{
      productId: "product-1",
      inventorySkuId,
      size: "M",
      color: "Blue",
      quantity: 2,
      inventoryUnitIds: ["unit-1"],
      inventoryUnitCodes: ["FL4LD6KU"],
    }],
  });

  assert.equal(balance.quantityOnHand, 3);
  assert.equal(balance.reservedQuantity, 1);
  assert.equal(createdMovements.length, 1);
  assert.equal(createdMovements[0].referenceType, "DIRECT_DISTRIBUTOR_ORDER");
  assert.equal(createdMovements[0].productionCostLayerId, costLayerId);
  assert.deepEqual(createdMovements[0].serializedUnitIds, ["unit-1"]);
  assert.equal(units.get("unit-1").status, "SOLD");
  assert.equal(unitSales.length, 1);
  assert.equal(unitSales[0].orderId, "direct-order-1");
  assert.equal(units.get(unitSales[0].inventoryUnitId).unitCode, "FL4LD6KU");
  assert.deepEqual(result.accountingItems[0].inventoryUnitCodes, ["FL4LD6KU"]);
  assert.equal(unitMovements.length, 1);
  assert.deepEqual(result.accountingItems[0].productionCostAllocations, [{
    quantity: 2,
    costLayerId,
    manufacturerId: "manufacturer-1",
    manufacturerPayableRecognizedAtProduction: true,
    unitCogs: "125.50",
    unitVatAmount: "0",
    vatInvoiceVerified: false,
    inputVatRecoverable: false,
    unitDeliveryCost: "12.00",
  }]);
  assert.equal(result.accountingItems[0].legacyCostQuantity, 0);

  const assignmentId = "00000000-0000-4000-8000-000000000004";
  const fulfillmentAttemptId = "00000000-0000-4000-8000-000000000005";
  await consumeDistributorOrderInventory({
    tx,
    orderId: "delivered-order-1",
    distributorId: "distributor-1",
    assignmentId,
    fulfillmentAttemptId,
    actorId: "account-1",
    items: [{
      productId: "product-1",
      size: "M",
      color: "Blue",
      quantity: 1,
    }],
  });

  const fulfillmentKeyPrefix = `ORDER_FULFILLMENT:${assignmentId}:ATTEMPT:${fulfillmentAttemptId}:${inventorySkuId}:`;
  assert.equal(balance.reservedQuantity, 0);
  assert.equal(createdMovements.length, 2);
  assert.ok(createdMovements[1].idempotencyKey.startsWith(fulfillmentKeyPrefix));
  assert.ok(createdMovements[1].idempotencyKey.length <= 191);
});
