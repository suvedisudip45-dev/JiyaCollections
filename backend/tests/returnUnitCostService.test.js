import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveOrderLineUnitCost,
  resolveReturnItemUnitCost,
} from "../services/returnUnitCostService.js";

test("resolveOrderLineUnitCost resolves direct cost, allocations, and blended legacy cost", () => {
  assert.deepEqual(
    resolveOrderLineUnitCost({ agreedUnitCogsVatInclusiveAtAcceptance: "120.50" }),
    { valid: true, value: 120.5, explicitInvalid: false, missingLegacyUnitCost: false },
  );
  assert.deepEqual(
    resolveOrderLineUnitCost({
      quantity: 3,
      productionCostAllocations: [
        { quantity: 2, unitCogs: "100.00" },
        { quantity: 1, unitCogs: "130.00" },
      ],
      legacyCostQuantity: 0,
    }),
    { valid: true, value: 110, explicitInvalid: false, missingLegacyUnitCost: false },
  );
  assert.deepEqual(
    resolveOrderLineUnitCost({ costPrice: "-5" }),
    { valid: false, value: undefined, explicitInvalid: true, missingLegacyUnitCost: false },
  );
  const partial = resolveOrderLineUnitCost({
    quantity: 2,
    productionCostAllocations: [{ quantity: 1, unitCogs: "80.00" }],
    legacyCostQuantity: 1,
  });
  assert.equal(partial.valid, false);
  assert.equal(partial.explicitInvalid, false);
  assert.equal(partial.missingLegacyUnitCost, true);
});

test("resolveReturnItemUnitCost falls back across delivery attempt, serialized unit cost layer, ledger, and product catalog", async () => {
  const fromAttempt = await resolveReturnItemUnitCost({
    tx: {
      distributorDeliveryFulfillmentAttempt: {
        findMany: async () => [{
          accountingItems: [{
            productId: "prod-jacket",
            size: "M",
            color: "Brown",
            quantity: 1,
            productionCostAllocations: [{ quantity: 1, unitCogs: "1450.00" }],
            legacyCostQuantity: 0,
          }],
        }],
      },
    },
    orderId: "order-1",
    orderLine: { productId: "prod-jacket", size: "M", color: "Brown", quantity: 1, purchasedUnitPrice: 3479 },
    productId: "prod-jacket",
    size: "M",
    color: "Brown",
  });
  assert.equal(fromAttempt, 1450);

  const fromInventoryUnit = await resolveReturnItemUnitCost({
    tx: {
      inventoryUnit: {
        findMany: async ({ where }) => where.id.in.map((id) => ({
          id,
          costLayer: { unitCogs: "1600.00" },
        })),
      },
    },
    orderId: "order-1",
    orderLine: { productId: "prod-jacket", size: "M", color: "Brown", quantity: 1, productionCostAllocations: [], legacyCostQuantity: 1 },
    returnItem: { inventoryUnitIds: ["unit-3fx"] },
    productId: "prod-jacket",
    size: "M",
    color: "Brown",
  });
  assert.equal(fromInventoryUnit, 1600);

  const fromFulfillmentLedger = await resolveReturnItemUnitCost({
    tx: {
      inventorySku: { findFirst: async () => ({ id: "sku-jacket" }) },
      inventoryLedgerEntry: {
        findMany: async () => [{ quantity: 1, productionCostLayer: { unitCogs: "1325.00" } }],
      },
    },
    orderId: "order-1",
    orderLine: { productId: "prod-jacket", size: "M", color: "Brown", quantity: 1 },
    productId: "prod-jacket",
    size: "M",
    color: "Brown",
  });
  assert.equal(fromFulfillmentLedger, 1325);

  const fromProductZero = await resolveReturnItemUnitCost({
    tx: {
      product: { findUnique: async () => ({ costPrice: 0 }) },
    },
    orderId: "order-1",
    orderLine: { productId: "prod-jacket", size: "M", color: "Brown", quantity: 1, productionCostAllocations: [], legacyCostQuantity: 1 },
    approvedReturnLine: { unitCostPrice: 0 },
    productId: "prod-jacket",
    size: "M",
    color: "Brown",
  });
  assert.equal(fromProductZero, 0);

  const fromProductPositive = await resolveReturnItemUnitCost({
    tx: {
      product: { findUnique: async () => ({ costPrice: 1750 }) },
    },
    orderId: "order-1",
    orderLine: { productId: "prod-jacket", size: "M", color: "Brown", quantity: 1 },
    approvedReturnLine: { unitCostPrice: 0 },
    productId: "prod-jacket",
    size: "M",
    color: "Brown",
  });
  assert.equal(fromProductPositive, 1750);

  const blendedPartial = await resolveReturnItemUnitCost({
    tx: {
      product: { findUnique: async () => ({ costPrice: 100 }) },
    },
    orderId: "order-1",
    orderLine: {
      productId: "prod-jacket",
      size: "M",
      color: "Brown",
      quantity: 2,
      productionCostAllocations: [{ quantity: 1, unitCogs: "140.00" }],
      legacyCostQuantity: 1,
    },
    productId: "prod-jacket",
    size: "M",
    color: "Brown",
  });
  assert.equal(blendedPartial, 120);

  const rejectedNegative = await resolveReturnItemUnitCost({
    tx: {
      product: { findUnique: async () => ({ costPrice: 1750 }) },
    },
    orderId: "order-1",
    orderLine: { productId: "prod-jacket", size: "M", color: "Brown", quantity: 1, costPrice: -10 },
    productId: "prod-jacket",
    size: "M",
    color: "Brown",
  });
  assert.equal(rejectedNegative, undefined);
});
