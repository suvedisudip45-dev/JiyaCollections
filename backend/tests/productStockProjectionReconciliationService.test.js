import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProductStockProjectionReconciliation,
  getProductStockProjectionReconciliation,
} from "../services/productStockProjectionReconciliationService.js";

test("catalog total and configured variant quantities match active distributor availability", () => {
  const [item] = buildProductStockProjectionReconciliation({
    products: [{
      id: "product-1",
      name: "Shirt",
      stockQuantity: 4,
      variants: [{ size: "M", color: "Black", quantity: 4 }],
    }],
    balances: [{
      quantityOnHand: 5,
      reservedQuantity: 1,
      inventorySku: {
        productId: "product-1",
        size: "M",
        color: "Black",
        sizeKey: "m",
        colorKey: "black",
      },
    }],
  });

  assert.equal(item.status, "MATCH");
  assert.equal(item.distributorAvailableQuantity, 4);
  assert.equal(item.quantityVariance, 0);
  assert.equal(item.variantCoverageStatus, "CHECKED");
  assert.equal(item.variantMismatchCount, 0);
});

test("catalog and variant projection mismatches are reported without changing source values", () => {
  const product = {
    id: "product-2",
    name: "Coat",
    stockQuantity: 9,
    variants: [
      { size: "M", color: "Black", quantity: 3 },
      { size: "M", color: "Black", quantity: 3 },
    ],
  };
  const [item] = buildProductStockProjectionReconciliation({
    products: [product],
    balances: [{
      quantityOnHand: 5,
      reservedQuantity: 1,
      inventorySku: {
        productId: "product-2",
        size: "M",
        color: "Black",
        sizeKey: "m",
        colorKey: "black",
      },
    }],
  });

  assert.equal(item.status, "REVIEW");
  assert.equal(item.quantityVariance, 5);
  assert.deepEqual(item.issues, ["PRODUCT_VARIANT_PROJECTION_VARIANCE", "PRODUCT_STOCK_PROJECTION_VARIANCE"]);
  assert.deepEqual(item.variantMismatches, [{
    size: "M",
    color: "Black",
    productVariantQuantity: 6,
    distributorAvailableQuantity: 4,
    variance: 2,
    duplicateVariantRows: true,
  }]);
  assert.equal(product.stockQuantity, 9);
  assert.equal(product.variants[0].quantity, 3);
});

test("invalid source quantities are flagged and products without variants are not falsely compared", () => {
  const items = buildProductStockProjectionReconciliation({
    products: [
      { id: "invalid", name: "Invalid", stockQuantity: -1, variants: { bad: true } },
      { id: "unconfigured", name: "No variants", stockQuantity: 0, variants: [] },
    ],
    balances: [{
      quantityOnHand: 2,
      reservedQuantity: 3,
      inventorySku: { productId: "invalid", size: "S", color: "Blue", sizeKey: "s", colorKey: "blue" },
    }, {
      quantityOnHand: null,
      reservedQuantity: 0,
      inventorySku: { productId: "invalid", size: "M", color: "Blue", sizeKey: "m", colorKey: "blue" },
    }],
  });

  assert.equal(items[0].status, "REVIEW");
  assert.ok(items[0].issues.includes("INVALID_PRODUCT_STOCK_QUANTITY"));
  assert.ok(items[0].issues.includes("INVALID_PRODUCT_VARIANTS"));
  assert.ok(items[0].issues.includes("INVALID_DISTRIBUTOR_BALANCE"));
  assert.equal(items[0].distributorAvailableQuantity, 0);
  assert.equal(items[1].status, "MATCH");
  assert.equal(items[1].variantCoverageStatus, "NOT_CONFIGURED");
});

test("database report pages products and reads only active platform distributor balances", async () => {
  const products = [
    { id: "product-1", name: "One", stockQuantity: 0, variants: [] },
    { id: "product-2", name: "Two", stockQuantity: 0, variants: [] },
    { id: "product-3", name: "Three", stockQuantity: 0, variants: [] },
  ];
  const balanceQueries = [];
  const productQueries = [];
  const client = {
    $transaction: async (callback) => callback(client),
    product: {
      findMany: async (query) => {
        const { cursor, take } = query;
        productQueries.push(query);
        const start = cursor ? products.findIndex((product) => product.id === cursor.id) + 1 : 0;
        return products.slice(start, start + take);
      },
    },
    inventoryBalance: {
      findMany: async (query) => {
        balanceQueries.push(query);
        return [];
      },
    },
  };

  const firstPage = await getProductStockProjectionReconciliation({ limit: 2, client });
  const secondPage = await getProductStockProjectionReconciliation({
    limit: 2,
    cursor: firstPage.nextCursor,
    client,
  });

  assert.equal(firstPage.readOnly, true);
  assert.deepEqual(firstPage.items.map((item) => item.productId), ["product-1", "product-2"]);
  assert.equal(firstPage.hasNextPage, true);
  assert.equal(firstPage.nextCursor, "product-2");
  assert.deepEqual(secondPage.items.map((item) => item.productId), ["product-3"]);
  assert.equal(secondPage.nextCursor, null);
  assert.equal(productQueries[0].take, 3);
  assert.equal("count" in client.product, false);
  assert.ok(balanceQueries[0].where.location.distributor.isActive);
  assert.equal(balanceQueries[0].where.location.inventoryOwner, "PLATFORM");
  assert.equal(balanceQueries[0].where.location.kind, "DISTRIBUTOR");
  assert.equal(balanceQueries[0].take, 10001);
});

test("truncated balance scans never report an incomplete page as matched", async () => {
  const client = {
    $transaction: async (callback) => callback(client),
    product: {
      findMany: async () => [{ id: "product-1", name: "One", stockQuantity: 0, variants: [] }],
    },
    inventoryBalance: {
      findMany: async ({ take }) => Array.from({ length: take }, () => ({
        inventorySkuId: "sku-1",
        locationId: "location-1",
        quantityOnHand: 0,
        reservedQuantity: 0,
        inventorySku: { productId: "product-1", size: "M", color: "Black", sizeKey: "m", colorKey: "black" },
      })),
    },
  };
  const report = await getProductStockProjectionReconciliation({ client });

  assert.equal(report.coverageStatus, "TRUNCATED");
  assert.equal(report.balanceRowsRead, 10000);
  assert.equal(report.balanceScanTruncated, true);
  assert.equal(report.items[0].status, "REVIEW");
  assert.ok(report.items[0].issues.includes("DISTRIBUTOR_BALANCE_SCAN_TRUNCATED"));
});

test("database report rejects invalid pagination and conflicting selectors", async () => {
  const client = { $transaction: async (callback) => callback(client) };
  await assert.rejects(
    getProductStockProjectionReconciliation({ limit: 101, client }),
    { statusCode: 400 },
  );
  await assert.rejects(
    getProductStockProjectionReconciliation({ cursor: "product-1", productId: "product-1", client }),
    { statusCode: 400 },
  );
});
