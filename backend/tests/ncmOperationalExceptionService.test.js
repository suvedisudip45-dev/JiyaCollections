import test from "node:test";
import assert from "node:assert/strict";
import { buildNcmOperationalExceptions } from "../services/ncmOperationalExceptionService.js";

test("NCM operational exceptions identify unknown payment status and missing ticket", () => {
  const result = buildNcmOperationalExceptions({
    deliveries: [
      { id: "delivery-1", ncmOrderId: 101, ncmPaymentStatus: null },
    ],
    settlements: [
      { deliveryOrderId: "delivery-1", settlementState: "PENDING", ncmTicketId: null },
    ],
  });

  assert.equal(result.count, 2);
  assert.deepEqual(result.exceptions.map(({ code }) => code).sort(), [
    "NCM_PAYMENT_STATUS_UNKNOWN",
    "NCM_SETTLEMENT_TICKET_MISSING",
  ]);
});
