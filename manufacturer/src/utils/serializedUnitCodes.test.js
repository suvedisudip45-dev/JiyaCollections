import assert from "node:assert/strict";
import test from "node:test";
import { getSerializedUnitCodesByItems } from "./serializedUnitCodes.js";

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

test("shows only the explicitly scanned unit and excludes exchange replacements", () => {
  const sales = [
    makeSale("scanned-unit", "UNIT-SCANNED"),
    makeSale("same-sku-unit", "UNIT-OTHER"),
    makeSale("replacement-unit", "UNIT-REPLACEMENT", "exchange-1"),
  ];

  assert.deepEqual(
    getSerializedUnitCodesByItems(sales, [{
      productId: "product-1",
      size: "M",
      color: "Navy",
      quantity: 1,
      inventoryUnitIds: ["scanned-unit"],
    }]),
    [["UNIT-SCANNED"]],
  );
});

test("allocates unlinked same-variant codes once across item rows and caps them by quantity", () => {
  const sales = [
    makeSale("unit-1", "UNIT-1"),
    makeSale("unit-2", "UNIT-2"),
  ];
  const items = [
    { productId: "product-1", size: "M", color: "Navy", quantity: 1 },
    { productId: "product-1", size: "M", color: "Navy", quantity: 1 },
  ];

  assert.deepEqual(getSerializedUnitCodesByItems(sales, items), [["UNIT-1"], ["UNIT-2"]]);
});

test("does not fall back to another unit when a line has an explicit empty unit list", () => {
  assert.deepEqual(
    getSerializedUnitCodesByItems([makeSale("unit-1", "UNIT-1")], [{
      productId: "product-1",
      size: "M",
      color: "Navy",
      quantity: 1,
      inventoryUnitIds: [],
    }]),
    [[]],
  );
});
