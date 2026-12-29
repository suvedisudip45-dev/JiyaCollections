import assert from "node:assert/strict";
import test from "node:test";
import { getSerializedUnitCodesForItem } from "./serializedUnitCodes.js";

const makeSale = (id, unitCode, exchangeRequestId = null) => ({
  exchangeRequestId,
  inventoryUnit: {
    id,
    unitCode,
    inventorySku: {
      id: "sku-1",
      productId: "product-1",
      size: "M",
      color: "Navy",
    },
  },
});

test("admin item codes are bound to the exact unit IDs", () => {
  const sales = [
    makeSale("first-unit", "UNIT-FIRST"),
    makeSale("scanned-unit", "UNIT-SCANNED"),
    makeSale("same-sku-unit", "UNIT-OTHER"),
    makeSale("replacement-unit", "UNIT-REPLACEMENT", "exchange-1"),
  ];

  assert.deepEqual(
    getSerializedUnitCodesForItem(sales, {
      productId: "product-1",
      size: "M",
      color: "Navy",
      quantity: 1,
      inventoryUnitIds: ["scanned-unit"],
    }),
    ["UNIT-SCANNED"],
  );
});

test("admin items without explicit unit IDs do not inherit the first same-variant code", () => {
  assert.deepEqual(
    getSerializedUnitCodesForItem([makeSale("first-unit", "UNIT-FIRST")], {
      productId: "product-1",
      size: "M",
      color: "Navy",
      quantity: 1,
    }),
    [],
  );
});
