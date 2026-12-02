import assert from "node:assert/strict";
import test from "node:test";
import { isDeliveredNcmCodOrder } from "../src/utils/orderPaymentDisplay.js";

test("delivered NCM COD orders are presented as customer-paid via NCM", () => {
  assert.equal(isDeliveredNcmCodOrder({
    paymentMethod: "cod",
    deliveryOrder: { ncmOrderId: 123, state: "Delivered" },
  }), true);
});

test("uncompleted and non-NCM COD orders are not presented as paid", () => {
  assert.equal(isDeliveredNcmCodOrder({
    paymentMethod: "COD",
    deliveryOrder: { ncmOrderId: 123, state: "IN_TRANSIT" },
  }), false);
  assert.equal(isDeliveredNcmCodOrder({
    paymentMethod: "COD",
    deliveryOrder: { state: "DELIVERED" },
  }), false);
  assert.equal(isDeliveredNcmCodOrder({
    paymentMethod: "CARD",
    deliveryOrder: { ncmOrderId: 123, state: "DELIVERED" },
  }), false);
});
