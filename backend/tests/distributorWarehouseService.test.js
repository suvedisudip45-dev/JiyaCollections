import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeCycleCountReview,
  resolveDistributorBarcode,
} from "../services/distributorWarehouseService.js";

test("cycle-count review requires a decision, reason, and idempotency key", () => {
  const review = normalizeCycleCountReview({
    decision: "approve",
    notes: "Count verified against shelf stock.",
    evidence: ["https://example.test/cycle-count.jpg"],
    idempotencyKey: "cycle-review-1",
  });
  assert.equal(review.decision, "APPROVE");
  assert.equal(review.evidence.length, 1);
  assert.match(review.requestHash, /^[a-f0-9]{64}$/);
  assert.throws(
    () => normalizeCycleCountReview({ decision: "APPROVE", notes: "ok", idempotencyKey: "cycle-review-2" }),
    /at least five characters/,
  );
  assert.throws(
    () => normalizeCycleCountReview({
      decision: "REJECT",
      notes: "Count is not reliable.",
      evidence: ["http://example.test/count.jpg"],
      idempotencyKey: "cycle-review-3",
    }),
    /HTTPS/,
  );
});

test("short printed SKU suffix resolves to its unique active inventory SKU", async () => {
  const inventorySku = {
    id: "sku-id-cb919806",
    skuCode: null,
    productId: "product-1",
    size: "L",
    color: "Brown",
    product: { id: "product-1", name: "Jacket", image: null, price: 100, discount: 10 },
    balances: [{ quantityOnHand: 3, reservedQuantity: 1 }],
  };
  const tx = {
    inventoryUnit: { findUnique: async () => null },
    inventorySku: {
      findFirst: async () => null,
      findMany: async ({ where, take }) => {
        assert.deepEqual(where, { isActive: true, id: { endsWith: "cb919806" } });
        assert.equal(take, 2);
        return [inventorySku];
      },
    },
  };

  const result = await resolveDistributorBarcode({ tx, distributorId: "dist-1", code: "cb919806" });
  assert.equal(result.inventorySkuId, inventorySku.id);
  assert.equal(result.availableQuantity, 2);
  assert.equal(result.productName, "Jacket");
  assert.equal(result.productDiscountPercentage, 10);
  assert.equal(result.productDiscountedPrice, 90);
  assert.equal(result.size, "L");
  assert.equal(result.color, "Brown");
});

test("SKU scan aggregates available quantity across active platform-owned hub locations", async () => {
  const inventorySku = {
    id: "sku-id-hoodie",
    skuCode: "HOODIE-L-WHITE",
    productId: "product-hoodie",
    size: "L",
    color: "White",
    product: { id: "product-hoodie", name: "Hoodie", image: null, price: 3500 },
    balances: [
      { quantityOnHand: 1, reservedQuantity: 1 },
      { quantityOnHand: 5, reservedQuantity: 1 },
    ],
  };
  const tx = {
    inventoryUnit: { findUnique: async () => null },
    inventorySku: {
      findFirst: async ({ include }) => {
        assert.deepEqual(include.balances.where.location, {
          kind: "DISTRIBUTOR",
          inventoryOwner: "PLATFORM",
          distributorId: "dist-1",
          isActive: true,
        });
        return inventorySku;
      },
      findMany: async () => [],
    },
  };

  const result = await resolveDistributorBarcode({
    tx,
    distributorId: "dist-1",
    code: inventorySku.skuCode,
  });
  assert.equal(result.availableQuantity, 4);
});

test("short printed SKU suffix is rejected when it matches multiple active SKUs", async () => {
  const tx = {
    inventoryUnit: { findUnique: async () => null },
    inventorySku: {
      findFirst: async () => null,
      findMany: async () => [{ id: "sku-1" }, { id: "sku-2" }],
    },
  };

  await assert.rejects(
    resolveDistributorBarcode({ tx, distributorId: "dist-1", code: "cb919806" }),
    { code: "BARCODE_AMBIGUOUS", statusCode: 409 },
  );
});
