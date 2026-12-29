import assert from "node:assert/strict";
import test from "node:test";
import {
  extractNcmPaymentStatus,
  isNcmCodRemittanceConfirmed,
  isNcmCustomerCodCollectionConfirmed,
} from "../services/ncmClient.js";

test("NCM payment statuses distinguish customer collection from merchant remittance", () => {
  assert.equal(isNcmCustomerCodCollectionConfirmed("COD TRANSFER PENDING"), true);
  assert.equal(isNcmCustomerCodCollectionConfirmed("COMPLETED"), true);
  assert.equal(isNcmCustomerCodCollectionConfirmed("PENDING"), false);
  assert.equal(isNcmCodRemittanceConfirmed("COD TRANSFER PENDING"), false);
  assert.equal(isNcmCodRemittanceConfirmed("COMPLETED"), true);
});

test("NCM payment status extraction supports carrier response field variants", () => {
  assert.equal(extractNcmPaymentStatus({ payment_status: "Completed" }), "COMPLETED");
  assert.equal(extractNcmPaymentStatus({ data: { codPaymentStatus: "COD Transfer Pending" } }), "COD TRANSFER PENDING");
  assert.equal(extractNcmPaymentStatus({ payment_status: " " }), null);
});
