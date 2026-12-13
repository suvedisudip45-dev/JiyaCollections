import assert from "node:assert/strict";
import test from "node:test";
import {
  buildManufacturerFactoryInventoryReconciliation,
  getManufacturerFactoryInventoryReconciliation,
} from "../services/manufacturerFactoryInventoryReconciliationService.js";

const inventory = (overrides = {}) => ({
  id: "legacy-1",
  manufacturerId: "manufacturer-1",
  productId: "product-1",
  productName: "Legacy shirt",
  quantity: 4,
  reservedQty: 1,
  variantsStock: [{ size: "M", color: "Black", quantity: 4, reservedQty: 1 }],
  manufacturer: { name: "Manufacturer One" },
  product: { name: "Product One" },
  ...overrides,
});

const balance = (overrides = {}) => ({
  locationId: "factory-location-1",
  inventorySkuId: "sku-1",
  quantityOnHand: 4,
  reservedQuantity: 3,
  location: {
    id: "factory-location-1",
    manufacturerId: "manufacturer-1",
    inventoryOwner: "PLATFORM",
    isActive: true,
  },
  inventorySku: {
    productId: "product-1",
    size: "M",
    color: "Black",
    sizeKey: "m",
    colorKey: "black",
  },
  ...overrides,
});

test("legacy and canonical factory on-hand quantities match without comparing reservation semantics", () => {
  const [item] = buildManufacturerFactoryInventoryReconciliation({
    inventories: [inventory()],
    balances: [balance()],
  });

  assert.equal(item.status, "MATCH");
  assert.equal(item.manufacturerName, "Manufacturer One");
  assert.equal(item.legacyQuantity, 4);
  assert.equal(item.factoryLedgerQuantity, 4);
  assert.equal(item.quantityVariance, 0);
  assert.equal(item.legacyReservedQuantity, 1);
  assert.equal(item.variantMismatches.length, 0);
});

test("aggregate and per-variant differences are flagged without modifying either source", () => {
  const source = inventory({
    quantity: 6,
    variantsStock: [
      { size: "M", color: "Black", quantity: 3, reservedQty: 0 },
      { size: "M", color: "Black", quantity: 2, reservedQty: 0 },
    ],
  });
  const [item] = buildManufacturerFactoryInventoryReconciliation({
    inventories: [source],
    balances: [balance()],
  });

  assert.equal(item.status, "REVIEW");
  assert.equal(item.quantityVariance, 2);
  assert.ok(item.issues.includes("LEGACY_VARIANT_TOTAL_MISMATCH"));
  assert.ok(item.issues.includes("FACTORY_LEDGER_QUANTITY_MISMATCH"));
  assert.ok(item.issues.includes("FACTORY_LEDGER_VARIANT_MISMATCH"));
  assert.equal(item.variantMismatches[0].duplicateLegacyRows, true);
  assert.equal(source.quantity, 6);
  assert.equal(source.variantsStock[0].quantity, 3);
});

test("invalid sources and non-platform factory balances never produce a confident variance", () => {
  const [item] = buildManufacturerFactoryInventoryReconciliation({
    inventories: [inventory({ reservedQty: 5, variantsStock: "not-json" })],
    balances: [
      balance({ quantityOnHand: null }),
      balance({
        location: {
          id: "factory-location-2",
          manufacturerId: "manufacturer-1",
          inventoryOwner: "MANUFACTURER",
          isActive: true,
        },
        quantityOnHand: 2,
      }),
    ],
  });

  assert.equal(item.status, "REVIEW");
  assert.equal(item.quantityVariance, null);
  assert.equal(item.factoryLedgerQuantity, null);
  assert.ok(item.issues.includes("INVALID_LEGACY_VARIANTS"));
  assert.ok(item.issues.includes("INVALID_LEGACY_RESERVED_QUANTITY"));
  assert.ok(item.issues.includes("INVALID_FACTORY_LEDGER_BALANCE"));
  assert.ok(item.issues.includes("NON_PLATFORM_FACTORY_BALANCE"));
});

test("database report pages legacy rows and scopes ledger reads to matching factory pairs", async () => {
  const inventories = [
    inventory({ id: "legacy-1" }),
    inventory({ id: "legacy-2", manufacturerId: "manufacturer-2", productId: "product-2" }),
    inventory({ id: "legacy-3", manufacturerId: "manufacturer-3", productId: "product-3" }),
  ];
  const inventoryQueries = [];
  const balanceQueries = [];
  const client = {
    $transaction: async (callback) => callback(client),
    manufacturerInventory: {
      findMany: async (query) => {
        inventoryQueries.push(query);
        const start = query.cursor
          ? inventories.findIndex((entry) => entry.id === query.cursor.id) + 1
          : 0;
        return inventories.slice(start, start + query.take);
      },
    },
    inventoryBalance: {
      findMany: async (query) => {
        balanceQueries.push(query);
        return [];
      },
    },
  };
  const firstPage = await getManufacturerFactoryInventoryReconciliation({ limit: 2, client });
  const secondPage = await getManufacturerFactoryInventoryReconciliation({
    limit: 2,
    cursor: firstPage.nextCursor,
    client,
  });

  assert.equal(firstPage.coverageStatus, "LEGACY_ROWS_PAGE");
  assert.equal(firstPage.hasNextPage, true);
  assert.deepEqual(firstPage.items.map((item) => item.legacyInventoryId), ["legacy-1", "legacy-2"]);
  assert.equal(firstPage.nextCursor, "legacy-2");
  assert.deepEqual(secondPage.items.map((item) => item.legacyInventoryId), ["legacy-3"]);
  assert.equal(secondPage.nextCursor, null);
  assert.equal(inventoryQueries[0].take, 3);
  assert.equal(balanceQueries[0].where.OR.length, 2);
  assert.equal(balanceQueries[0].where.OR[0].location.kind, "FACTORY");
  assert.equal(balanceQueries[0].where.OR[0].inventorySku.productId, "product-1");
  assert.equal(balanceQueries[0].take, 10001);
});

test("a truncated factory balance scan marks page items incomplete instead of matched", async () => {
  const client = {
    $transaction: async (callback) => callback(client),
    manufacturerInventory: {
      findMany: async () => [inventory()],
    },
    inventoryBalance: {
      findMany: async ({ take }) => Array.from({ length: take }, () => balance()),
    },
  };
  const report = await getManufacturerFactoryInventoryReconciliation({ client });

  assert.equal(report.coverageStatus, "TRUNCATED");
  assert.equal(report.balanceRowsRead, 10000);
  assert.equal(report.balanceScanTruncated, true);
  assert.equal(report.items[0].status, "REVIEW");
  assert.ok(report.items[0].issues.includes("FACTORY_BALANCE_SCAN_TRUNCATED"));
});

test("database report rejects invalid pagination", async () => {
  const client = { $transaction: async (callback) => callback(client) };
  await assert.rejects(
    getManufacturerFactoryInventoryReconciliation({ limit: 101, client }),
    { statusCode: 400 },
  );
  await assert.rejects(
    getManufacturerFactoryInventoryReconciliation({ cursor: "c".repeat(192), client }),
    { statusCode: 400 },
  );
});
