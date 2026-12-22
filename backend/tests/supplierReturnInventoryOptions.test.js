import assert from "node:assert/strict";
import test from "node:test";
import { getSupplierReturnInventoryOptions } from "../controllers/returnsController.js";
import { prisma } from "../config/db.js";

test("supplier-return inventory options expose only available Admin Hub ledger balances", async (t) => {
  const originalFindMany = prisma.inventoryBalance.findMany;
  t.after(() => {
    prisma.inventoryBalance.findMany = originalFindMany;
  });
  let query;
  prisma.inventoryBalance.findMany = async (args) => {
    query = args;
    return [
      {
        quantityOnHand: 5,
        reservedQuantity: 2,
        inventorySku: {
          id: "sku-hub",
          productId: "product-1",
          size: "M",
          color: "Black",
          isActive: true,
          product: { name: "Shirt" },
        },
        location: { id: "hub", name: "Admin Hub", kind: "ADMIN_HUB", isActive: true, inventoryOwner: "PLATFORM" },
      },
      {
        quantityOnHand: 2,
        reservedQuantity: 2,
        inventorySku: {
          id: "sku-reserved",
          productId: "product-1",
          size: "L",
          color: "Black",
          isActive: true,
          product: { name: "Shirt" },
        },
        location: { id: "hub", name: "Admin Hub", kind: "ADMIN_HUB", isActive: true, inventoryOwner: "PLATFORM" },
      },
      {
        quantityOnHand: 3,
        reservedQuantity: 0,
        inventorySku: {
          id: "sku-factory",
          productId: "product-2",
          size: "S",
          color: "Blue",
          isActive: true,
          product: { name: "Jacket" },
        },
        location: { id: "factory", name: "Factory", kind: "FACTORY", isActive: true, inventoryOwner: "PLATFORM" },
      },
    ];
  };
  let response;
  await getSupplierReturnInventoryOptions({}, {
    json(payload) {
      response = payload;
      return this;
    },
    status() {
      return this;
    },
  });

  assert.equal(response.success, true);
  assert.deepEqual(response.ledgerManagedProductIds, ["product-1", "product-2"]);
  assert.equal(response.options.length, 1);
  assert.equal(response.options[0].inventorySkuId, "sku-hub");
  assert.equal(response.options[0].availableQuantity, 3);
  assert.deepEqual(query.where.quantityOnHand, { gt: 0 });
});
