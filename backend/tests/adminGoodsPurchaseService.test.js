import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeAdminGoodsPurchaseInput,
} from "../services/adminGoodsPurchaseService.js";
import { isDuplicateAdminPurchaseInvoice } from "../services/adminPurchaseInvoiceService.js";
import { normalizeAdminGoodsInboundFreightInput } from "../services/adminGoodsInboundFreightService.js";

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
  assert.equal(purchase.totalAmount.toFixed(2), "1130.00");
  assert.equal(purchase.vatStatus, "PENDING_REVIEW");
  assert.throws(
    () => normalizeAdminGoodsPurchaseInput(basePurchase({
      lines: [{ ...basePurchase().lines[0], vatAmount: "120" }],
    })),
    (error) => error.code === "PURCHASE_VAT_AMOUNT_MISMATCH",
  );
});

test("admin goods landed costs are allocated on net goods value and included in inventory and payable totals", () => {
  const purchase = normalizeAdminGoodsPurchaseInput(basePurchase({
    landedCostAmount: "150",
    lines: [
      { ...basePurchase().lines[0], inventorySkuId: "sku-1", productId: "product-1", quantity: 10 },
      {
        productId: "product-2",
        inventorySkuId: "sku-2",
        size: "L",
        color: "Black",
        quantity: 5,
        grossAmount: "565",
        vatAmount: "65",
      },
    ],
  }));

  assert.equal(purchase.totalAmount.toFixed(2), "1845.00");
  assert.equal(purchase.payableAmount.toFixed(2), "1545.00");
  assert.equal(purchase.lines[0].landedCostAmount.toFixed(2), "100.00");
  assert.equal(purchase.lines[1].landedCostAmount.toFixed(2), "50.00");
  assert.equal(purchase.lines[0].unitCogs.toFixed(2), "123.00");
  assert.equal(purchase.lines[1].unitCogs.toFixed(2), "123.00");
});

test("Admin purchase invoice matching includes non-VAT invoices and normalizes invoice references", () => {
  const existing = {
    supplierName: "Supplier Ltd",
    supplierVatNumber: null,
    invoiceNumber: "inv 001",
  };
  assert.equal(isDuplicateAdminPurchaseInvoice(existing, {
    supplierName: " supplier   ltd ",
    supplierVatNumber: null,
    invoiceNumber: "INV 001",
  }), true);
  assert.equal(isDuplicateAdminPurchaseInvoice(existing, {
    supplierName: "Another Supplier",
    supplierVatNumber: null,
    invoiceNumber: "INV 001",
  }), false);
  const panInvoice = {
    supplierName: "Supplier Ltd",
    supplierPanNumber: "987654321",
    invoiceType: "PAN",
    invoiceNumber: "PAN-001",
  };
  assert.equal(isDuplicateAdminPurchaseInvoice(panInvoice, { ...panInvoice }), true);
  assert.equal(isDuplicateAdminPurchaseInvoice(panInvoice, {
    ...panInvoice,
    supplierPanNumber: "123456789",
  }), false);
  assert.equal(isDuplicateAdminPurchaseInvoice(panInvoice, {
    ...panInvoice,
    invoiceType: "VAT",
    supplierVatNumber: "987654321",
  }), false);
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
    /VAT amounts can only be entered/,
  );
});

test("admin goods PAN purchase records supplier PAN and never claims input VAT", () => {
  const purchase = normalizeAdminGoodsPurchaseInput(basePurchase({
    invoiceType: "PAN",
    vatBill: false,
    supplierVatNumber: "",
    supplierPanNumber: "987654321",
    invoiceNumber: "PAN-INV-001",
    invoiceEvidenceUrl: "",
    vatRate: null,
    lines: [{ ...basePurchase().lines[0], grossAmount: "1000", vatAmount: "0" }],
  }));

  assert.equal(purchase.invoiceType, "PAN");
  assert.equal(purchase.supplierVatNumber, null);
  assert.equal(purchase.supplierPanNumber, "987654321");
  assert.equal(purchase.vatAmount.toFixed(2), "0.00");
  assert.equal(purchase.vatStatus, "NOT_CLAIMED");
  assert.equal(purchase.totalAmount.toFixed(2), "1000.00");

  assert.throws(
    () => normalizeAdminGoodsPurchaseInput(basePurchase({
      invoiceType: "PAN",
      vatBill: false,
      supplierVatNumber: "",
      supplierPanNumber: "",
      vatRate: null,
      lines: [{ ...basePurchase().lines[0], vatAmount: "0" }],
    })),
    /9-digit PAN number/,
  );
  assert.throws(
    () => normalizeAdminGoodsPurchaseInput(basePurchase({
      invoiceType: "PAN",
      vatBill: false,
      supplierVatNumber: "",
      supplierPanNumber: "987654321",
      vatRate: null,
    })),
    /VAT amounts can only be entered for a VAT bill/,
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

test("separate carrier freight VAT is reconciled and payment cannot exceed the bill", () => {
  const freight = normalizeAdminGoodsInboundFreightInput({
    carrierName: "Carrier Ltd",
    invoiceNumber: "FR-001",
    invoiceEvidenceUrl: "https://example.test/freight/1",
    billDate: new Date(Date.now() - 1000).toISOString(),
    vatBill: true,
    supplierVatNumber: "987654321",
    freightAmount: "1000",
    vatAmount: "130",
    vatRate: "13",
    paidAmount: "300",
    paidFromAccountId: "treasury-1",
  });
  assert.equal(freight.grossAmount.toFixed(2), "1130.00");
  assert.equal(freight.payableAmount.toFixed(2), "830.00");
  assert.throws(
    () => normalizeAdminGoodsInboundFreightInput({
      ...freight,
      freightAmount: "1000",
      vatAmount: "100",
      vatRate: "13",
    }),
    (error) => error.code === "FREIGHT_VAT_AMOUNT_MISMATCH",
  );
});
