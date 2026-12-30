import assert from "node:assert/strict";
import test from "node:test";
import {
  matchesAdminOrderSearch,
  matchesAdminSelfDeliverySearch,
} from "../utils/orderAdminSearch.js";

test("admin order search retains address, order reference, and ID matching", () => {
  const order = {
    id: "order-uuid",
    orderReference: "JC-12345",
    address: {
      firstName: "Ada",
      lastName: "Lovelace",
      phone: "9800000000",
      city: "Kathmandu",
    },
  };

  for (const search of ["ada", "LOVELACE", "9800000000", "kathmandu", "jc-123", "uuid"]) {
    assert.equal(matchesAdminOrderSearch(order, search), true, search);
  }
  assert.equal(matchesAdminOrderSearch(order, "missing"), false);
});

test("admin order search treats address values as strings only", () => {
  assert.equal(
    matchesAdminOrderSearch({ id: "order-1", address: { phone: 9800000000 } }, "9800000000"),
    false,
  );
});

test("self-delivery search checks decrypted shipping address without SQL JSON matching", () => {
  const record = {
    orderId: "order-1",
    customerName: "Ada Lovelace",
    distributorName: "Hub One",
    address: { phone: "9800000000", city: "Kathmandu" },
  };

  assert.equal(matchesAdminSelfDeliverySearch(record, "9800000000"), true);
  assert.equal(matchesAdminSelfDeliverySearch(record, "hub one"), true);
  assert.equal(matchesAdminSelfDeliverySearch(record, "missing"), false);
});
