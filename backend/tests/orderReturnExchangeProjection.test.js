import test from "node:test";
import assert from "node:assert/strict";

import { enrichOrderItemsWithCurrentProductWindows } from "../controllers/orderController.js";

test("legacy order items use the current product window without replacing order snapshots", () => {
  const items = [
    { productId: "legacy-product", quantity: 1 },
    { productId: "snapshotted-product", returnExchangeWindowDays: 12, quantity: 1 },
    { productId: "disabled-product", returnExchangeWindowDays: 0, quantity: 1 },
    { productId: "missing-product", quantity: 1 },
  ];

  const result = enrichOrderItemsWithCurrentProductWindows(items, new Map([
    ["legacy-product", 30],
    ["snapshotted-product", 7],
    ["disabled-product", 14],
  ]));

  assert.equal(result[0].returnExchangeWindowDays, 30);
  assert.equal(result[1].returnExchangeWindowDays, 12);
  assert.equal(result[2].returnExchangeWindowDays, 0);
  assert.equal(result[3].returnExchangeWindowDays, undefined);
  assert.equal(items[0].returnExchangeWindowDays, undefined);
});
