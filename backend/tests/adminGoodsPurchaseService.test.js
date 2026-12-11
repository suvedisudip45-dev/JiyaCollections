import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAdminGoodsPurchaseInput } from "../services/adminGoodsPurchaseService.js";

const basePurchase = (overrides = {}) => ({
  supplierName: "Supplier Ltd",
  purchaseDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
  vatBill: true,
  supplierVatNumber: "123456789",
  invoiceNumber: "INV-001",
  invoiceEvidenceUrl: "https://example.test/invoice/1",
  vatRate: "13",
  paidAmount: "300",
  paidFromAccountId: "treasury-1",
  lines: [{
    productId: "product-1",
    inventorySkuId: "sku-1",
    size: "M",
    color: "Blue",
    quantity: 10,
    grossAmount: "1130",
    vatAmount: "130",
  }],
  ...overrides,
});

test("admin goods purchase supports partial payment and validates supplier VAT math", () => {
  const purchase = normalizeAdminGoodsPurchaseInput(basePurchase());

  assert.equal(purchase.grossAmount.toFixed(2), "1130.00");
  assert.equal(purchase.paidAmount.toFixed(2), "300.00");
  assert.equal(purchase.payableAmount.toFixed(2), "830.00");
  assert.equal(purchase.vatStatus, "PENDING_REVIEW");
  assert.throws(
    () => normalizeAdminGoodsPurchaseInput(basePurchase({
      lines: [{ ...basePurchase().lines[0], vatAmount: "120" }],
    })),
    (error) => error.code === "PURCHASE_VAT_AMOUNT_MISMATCH",
  );
});

test("admin goods purchase without a VAT bill cannot claim line VAT", () => {
  assert.throws(
    () => normalizeAdminGoodsPurchaseInput(basePurchase({
      vatBill: false,
      supplierVatNumber: "",
      invoiceNumber: "",
      invoiceEvidenceUrl: "",
      vatRate: null,
    })),
    /VAT amounts cannot be entered/,
  );
});

test("admin goods purchase requires distinct SKU lines and upfront payment source", () => {
  const line = basePurchase().lines[0];
  assert.throws(
    () => normalizeAdminGoodsPurchaseInput(basePurchase({ lines: [line, { ...line, quantity: 1 }] })),
    /each product variant only once/,
  );
  assert.throws(
    () => normalizeAdminGoodsPurchaseInput(basePurchase({ paidAmount: "10", paidFromAccountId: "" })),
    /Select a Treasury account/,
  );
});
