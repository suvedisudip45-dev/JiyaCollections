import test from "node:test";
import assert from "node:assert/strict";
import { buildManufacturerProductionQrLabels } from "../services/manufacturerProductionQrLabelService.js";

test("production QR labels use accepted good counts and the matching variant SKU", () => {
  const labels = buildManufacturerProductionQrLabels({
    productId: "product-1",
    productName: "Everyday Tee",
    actualCounts: [
      { size: "M", color: "Black", quantity: 12, damagedQuantity: 2 },
      { size: "L", color: "White", quantity: 4, damagedQuantity: 4 },
    ],
    inventorySkus: [
      { id: "sku-m-black", productId: "product-1", size: "m", color: "Black", skuCode: "TEE-M-BLK" },
      { id: "sku-l-white", productId: "product-1", size: "L", color: "White", skuCode: null },
    ],
  });

  assert.deepEqual(labels, [{
    inventorySkuId: "sku-m-black",
    skuCode: "TEE-M-BLK",
    productId: "product-1",
    productName: "Everyday Tee",
    size: "M",
    color: "Black",
    quantity: 10,
  }]);
});

test("production QR labels fail explicitly when good stock has no active SKU", () => {
  assert.throws(
    () => buildManufacturerProductionQrLabels({
      productId: "product-1",
      productName: "Everyday Tee",
      actualCounts: [{ size: "M", color: "Black", quantity: 1, damagedQuantity: 0 }],
      inventorySkus: [],
    }),
    { code: "PRODUCTION_QR_SKU_MISSING" },
  );
});
