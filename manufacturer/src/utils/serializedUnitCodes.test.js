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

test("does not infer a unit association from same-variant sale order", () => {
  const sales = [
    makeSale("first-unit", "UNIT-1"),
    makeSale("scanned-unit", "UNIT-8"),
  ];
  const items = [
    { productId: "product-1", size: "M", color: "Navy", quantity: 1 },
    {
      productId: "product-1",
      size: "M",
      color: "Navy",
      quantity: 1,
      inventoryUnitIds: ["scanned-unit"],
    },
  ];

  assert.deepEqual(getSerializedUnitCodesByItems(sales, items), [[], ["UNIT-8"]]);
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

test("uses the exact unit codes linked to an assigned order item", () => {
  assert.deepEqual(
    getSerializedUnitCodesByItems([makeSale("unit-1", "UNIT-OLD")], [{
      productId: "product-1",
      size: "M",
      color: "Navy",
      quantity: 1,
      inventoryUnitIds: ["unit-1"],
      inventoryUnitCodes: ["FL4LD6KU"],
    }]),
    [["FL4LD6KU"]],
  );
});
