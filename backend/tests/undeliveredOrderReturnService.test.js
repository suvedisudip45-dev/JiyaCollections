import assert from "node:assert/strict";
import test from "node:test";
import { confirmUndeliveredOrderPhysicalReturn } from "../services/undeliveredOrderReturnService.js";

test("undelivered physical return requires a valid result and evidence", async () => {
  await assert.rejects(
    () => confirmUndeliveredOrderPhysicalReturn({
      deliveryId: "delivery-1",
      result: "UNKNOWN",
      evidenceUrl: "https://example.test/evidence.jpg",
      actorId: "admin-1",
    }),
    (error) => error.code === "INVALID_UNDELIVERED_RETURN_RESULT",
  );
  await assert.rejects(
    () => confirmUndeliveredOrderPhysicalReturn({
      deliveryId: "delivery-1",
      result: "RESTOCKABLE",
      evidenceUrl: "http://example.test/evidence.jpg",
      actorId: "admin-1",
    }),
    (error) => error.code === "UNDELIVERED_RETURN_EVIDENCE_REQUIRED",
  );
});
