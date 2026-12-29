import assert from "node:assert/strict";
import test from "node:test";
import { isDeliveredNcmCodOrder } from "./orderPaymentDisplay.js";

const deliveredOrder = (overrides = {}) => ({
  paymentMethod: "COD",
  deliveryOrder: {
    ncmOrderId: 123,
    state: "DELIVERED",
    ncmPaymentStatus: "COMPLETED",
    ncmPaymentStatusSyncedAt: new Date().toISOString(),
    ...overrides,
  },
});

test("admin only displays delivered NCM COD as paid with carrier payment evidence", () => {
  assert.equal(isDeliveredNcmCodOrder(deliveredOrder()), true);
  assert.equal(isDeliveredNcmCodOrder(deliveredOrder({ ncmPaymentStatus: "COD TRANSFER PENDING" })), true);
  assert.equal(isDeliveredNcmCodOrder(deliveredOrder({ ncmPaymentStatus: null })), false);
  assert.equal(isDeliveredNcmCodOrder(deliveredOrder({ ncmPaymentStatusSyncedAt: null })), false);
  assert.equal(isDeliveredNcmCodOrder(deliveredOrder({ ncmPaymentStatusSyncedAt: "invalid" })), false);
  assert.equal(isDeliveredNcmCodOrder(deliveredOrder({ ncmPaymentStatusSyncedAt: "2999-01-01T00:00:00.000Z" })), false);
  assert.equal(isDeliveredNcmCodOrder(deliveredOrder({ state: "IN_TRANSIT" })), false);
  assert.equal(isDeliveredNcmCodOrder({ ...deliveredOrder(), paymentMethod: "BANK_TRANSFER" }), false);
});
