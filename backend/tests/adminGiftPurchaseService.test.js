import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeAdminGiftPurchaseInput,
  validateAdminGiftPurchaseVatApproval,
} from "../services/adminGiftPurchaseService.js";

test("gift purchase lots allow expiry to be omitted and capitalize landed costs", () => {
  const purchase = normalizeAdminGiftPurchaseInput({
    supplierName: "Gift Supplier",
    purchaseDate: "2025-01-02",
    vatBill: false,
    landedCostAmount: 300,
    paidAmount: 2000,
    paidFromAccountId: "treasury-1",
    lines: [
      { giftId: "gift-1", quantity: 10, grossAmount: 1000, expiryDate: "" },
      { giftId: "gift-2", quantity: 20, grossAmount: 2000, expiryDate: null },
    ],
  });

  assert.equal(purchase.lines[0].expiryDate, null);
  assert.equal(purchase.lines[1].expiryDate, null);
  assert.equal(purchase.lines[0].landedCostAmount.toFixed(2), "100.00");
  assert.equal(purchase.lines[1].landedCostAmount.toFixed(2), "200.00");
  assert.equal(purchase.lines[0].unitCost.toFixed(2), "110.00");
  assert.equal(purchase.lines[1].unitCost.toFixed(2), "110.00");
  assert.equal(purchase.totalAmount.toFixed(2), "3300.00");
  assert.equal(purchase.payableAmount.toFixed(2), "1300.00");
});

test("VAT-bill gift purchases validate invoice tax and preserve optional expiry", () => {
  const purchase = normalizeAdminGiftPurchaseInput({
    supplierName: "Gift Supplier",
    supplierVatNumber: "123456789",
    invoiceNumber: "INV-001",
    invoiceEvidenceUrl: "https://example.test/invoice/INV-001",
    purchaseDate: "2025-01-02",
    vatBill: true,
    vatRate: 13,
    landedCostAmount: 0,
    lines: [{ giftId: "gift-1", quantity: 2, grossAmount: 226, vatAmount: 26 }],
  });

  assert.equal(purchase.vatStatus, "PENDING_REVIEW");
  assert.equal(purchase.lines[0].expiryDate, null);
  assert.equal(purchase.lines[0].unitCost.toFixed(2), "113.00");
  assert.equal(purchase.vatAmount.toFixed(2), "26.00");
});

test("gift purchase rejects expiry before purchase and inconsistent invoice VAT", () => {
  const base = {
    supplierName: "Gift Supplier",
    purchaseDate: "2025-01-02",
    vatBill: false,
    lines: [{ giftId: "gift-1", quantity: 1, grossAmount: 10 }],
  };
  assert.throws(
    () => normalizeAdminGiftPurchaseInput({ ...base, lines: [{ ...base.lines[0], expiryDate: "2025-01-01" }] }),
    /cannot be before its purchase date/
  );
  assert.throws(
    () => normalizeAdminGiftPurchaseInput({
      ...base,
      vatBill: true,
      supplierVatNumber: "123456789",
      invoiceNumber: "INV-001",
      invoiceEvidenceUrl: "https://example.test/invoice/INV-001",
      vatRate: 13,
      lines: [{ giftId: "gift-1", quantity: 1, grossAmount: 10, vatAmount: 1 }],
    }),
    /does not reconcile/
  );
});

test("gift VAT approval validates supplier documents and reconciles invoice VAT", () => {
  const approved = validateAdminGiftPurchaseVatApproval({
    supplierVatNumber: "123456789",
    invoiceNumber: "INV-001",
    invoiceEvidenceUrl: "https://example.test/invoice/INV-001",
    vatRate: "13",
    grossAmount: "226",
    vatAmount: "26",
  });

  assert.equal(approved.grossAmount.toFixed(2), "226.00");
  assert.equal(approved.vatAmount.toFixed(2), "26.00");
  assert.equal(approved.vatRate.toFixed(2), "13.00");
  assert.throws(
    () => validateAdminGiftPurchaseVatApproval({
      supplierVatNumber: "123456789",
      invoiceNumber: "INV-001",
      invoiceEvidenceUrl: "https://example.test/invoice/INV-001",
      vatRate: "13",
      grossAmount: "226",
      vatAmount: "25",
    }),
    (error) => error.code === "PURCHASE_VAT_AMOUNT_MISMATCH" && error.statusCode === 409
  );
});
