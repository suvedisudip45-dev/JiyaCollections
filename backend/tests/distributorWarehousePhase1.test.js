import assert from "node:assert/strict";
import test from "node:test";
import {
  barcodeScanIdempotencyKey,
  cycleCountSubmissionMatches,
  normalizeCycleCountInput,
  normalizePrePackInput,
  normalizeWarehouseScanInput,
  resolveDistributorBarcode,
} from "../services/distributorWarehouseService.js";

test("pre-pack input requires unique SKU lines and positive quantities", () => {
  assert.deepEqual(normalizePrePackInput({
    name: "Curve A",
    description: "Standard 1-2-2-1 pack",
    lines: [
      { inventorySkuId: "sku-s", quantity: 1 },
      { inventorySkuId: "sku-m", quantity: 2 },
    ],
  }), {
    name: "Curve A",
    description: "Standard 1-2-2-1 pack",
    lines: [
      { inventorySkuId: "sku-s", quantity: 1 },
      { inventorySkuId: "sku-m", quantity: 2 },
    ],
  });

  assert.throws(() => normalizePrePackInput({
    name: "Duplicate",
    lines: [
      { inventorySkuId: "sku-s", quantity: 1 },
      { inventorySkuId: "sku-s", quantity: 2 },
    ],
  }), /unique/);
});

test("warehouse scan input is normalized and operation is allowlisted", () => {
  assert.deepEqual(normalizeWarehouseScanInput({
    scanCode: "  SKU-M-001  ",
    operation: "pick",
    quantity: "1",
  }), {
    scanCode: "SKU-M-001",
    operation: "PICK",
    quantity: 1,
    referenceType: null,
    referenceId: null,
    expectedInventorySkuId: null,
  });
  assert.throws(() => normalizeWarehouseScanInput({
    scanCode: "SKU-M-001",
    operation: "DELETE",
  }), /operation/i);
});

test("cycle count calculates non-negative physical counts and unique SKU lines", () => {
  const count = normalizeCycleCountInput({
    countCode: "CC-1",
    lines: [{ inventorySkuId: "sku-m", countedQuantity: 7, note: "Shelf 2" }],
  });
  assert.equal(count.lines[0].countedQuantity, 7);
  assert.throws(() => normalizeCycleCountInput({
    lines: [{ inventorySkuId: "sku-m", countedQuantity: -1 }],
  }), /non-negative/);
  assert.throws(() => normalizeCycleCountInput({
    lines: [
      { inventorySkuId: "sku-m", countedQuantity: 7 },
      { inventorySkuId: "sku-m", countedQuantity: 8 },
    ],
  }), /unique/);
});

test("cycle count retries replay only the same distributor submission", () => {
  const input = normalizeCycleCountInput({
    countCode: "CC-RETRY",
    notes: "Morning count",
    lines: [
      { inventorySkuId: "sku-a", countedQuantity: 3, note: "A" },
      { inventorySkuId: "sku-b", countedQuantity: 0 },
    ],
  });
  const existing = {
    distributorId: "dist-1",
    countCode: input.countCode,
    notes: input.notes,
    lines: [
      { inventorySkuId: "sku-a", countedQuantity: 3, note: "A" },
      { inventorySkuId: "sku-b", countedQuantity: 0, note: null },
    ],
  };
  assert.equal(cycleCountSubmissionMatches(existing, "dist-1", input), true);
  assert.equal(cycleCountSubmissionMatches(existing, "dist-2", input), false);
  assert.equal(cycleCountSubmissionMatches(existing, "dist-1", {
    ...input,
    lines: input.lines.map((line) => line.inventorySkuId === "sku-a"
      ? { ...line, countedQuantity: 4 }
      : line),
  }), false);
});

test("barcode scan idempotency identity is stable for the same operation", () => {
  const first = barcodeScanIdempotencyKey({
    distributorId: "dist-1",
    operation: "PICK",
    scanCode: "SKU-M-001",
    referenceId: "order-1",
    actorId: "account-1",
  });
  const replay = barcodeScanIdempotencyKey({
    distributorId: "dist-1",
    operation: "PICK",
    scanCode: "SKU-M-001",
    referenceId: "order-1",
    actorId: "account-1",
  });
  assert.equal(first, replay);
  assert.equal(first.length, 64);
});

test("distributor barcode resolves a short unit code in either letter case", async () => {
  const unitCode = "ABCD2345";
  const lookups = [];
  const unit = {
    id: "unit-1",
    unitCode,
    status: "IN_STOCK",
    inventorySku: {
      id: "sku-1",
      skuCode: "SHIRT-M-WHITE",
      productId: "product-1",
      size: "M",
      color: "White",
      product: { id: "product-1", name: "Hoodie", image: [], price: 100 },
    },
    currentLocation: {
      distributorId: "distributor-1",
      kind: "DISTRIBUTOR",
      inventoryOwner: "PLATFORM",
      isActive: true,
    },
  };
  const result = await resolveDistributorBarcode({
    distributorId: "distributor-1",
    code: unitCode.toLowerCase(),
    tx: {
      inventoryUnit: {
        findUnique: async ({ where }) => {
          lookups.push(where.unitCode);
          return where.unitCode === unitCode ? unit : null;
        },
      },
      inventoryBalance: {
        findMany: async () => [{ quantityOnHand: 3, reservedQuantity: 1 }],
      },
    },
  });

  assert.deepEqual(lookups, [unitCode.toLowerCase(), unitCode]);
  assert.equal(result.inventoryUnitId, "unit-1");
  assert.equal(result.availableQuantity, 2);
  assert.equal(result.unavailableReason, null);
});

test("distributor barcode identifies a damaged serialized unit", async () => {
  const result = await resolveDistributorBarcode({
    distributorId: "distributor-1",
    code: "FL4LD6KU",
    tx: {
      inventoryUnit: {
        findUnique: async () => ({
          id: "unit-damaged",
          unitCode: "FL4LD6KU",
          status: "DAMAGED",
          inventorySku: {
            id: "sku-1",
            skuCode: "JACKET-XL-NAVY",
            productId: "product-1",
            size: "XL",
            color: "Navy",
            product: { id: "product-1", name: "Puffer Jacket", image: [], price: 100 },
          },
          currentLocation: {
            distributorId: "distributor-1",
            kind: "DAMAGED",
            inventoryOwner: "PLATFORM",
            isActive: true,
          },
        }),
      },
      inventoryBalance: {
        findMany: async () => assert.fail("damaged units must not contribute saleable balance"),
      },
    },
  });

  assert.equal(result.inventoryUnitId, "unit-damaged");
  assert.equal(result.availableQuantity, 0);
  assert.equal(result.unavailableReason, "DAMAGED");
});

test("an unresolved serialized unit code cannot fall back to a SKU", async () => {
  for (const code of ["FL4LD6KU", "ABCDEF29"]) {
    await assert.rejects(
      resolveDistributorBarcode({
        distributorId: "distributor-1",
        code,
        tx: {
          inventoryUnit: {
            findUnique: async () => null,
          },
          inventorySku: {
            findFirst: async () => assert.fail("serialized unit code must not be looked up as a SKU"),
          },
        },
      }),
      { code: "UNIT_CODE_NOT_FOUND", statusCode: 404 },
    );
  }
});
