import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import {
  getAdminDistributorHubSales,
  getAdminDistributorInventory,
  getAdminDistributorProfile,
} from "../controllers/adminDistributorDetailController.js";

const stubMethod = (t, target, name, implementation) => {
  const original = target[name];
  target[name] = implementation;
  t.after(() => {
    target[name] = original;
  });
};

test("Admin distributor profile queries salary plans on the distributor relation", async (t) => {
  const salaryPlans = [{ id: "salary-plan-1", periodType: "MONTHLY", monthlyAmount: "1000.00" }];
  stubMethod(t, prisma.distributor, "findUnique", async ({ where, include }) => {
    assert.deepEqual(where, { id: "distributor-1" });
    assert.ok(include.salaryPlans);
    assert.equal(include.deposits.salaryPlans, undefined);
    return { id: "distributor-1", salaryPlans };
  });

  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await getAdminDistributorProfile({ params: { id: "distributor-1" } }, response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.distributor.salaryPlans, salaryPlans);
});

test("Admin distributor hub-sale history includes customer, unit, return, exchange, and defect details", async (t) => {
  const saleDate = BigInt(new Date("2026-12-01T10:00:00.000Z").getTime());
  stubMethod(t, prisma.distributor, "findUnique", async () => ({ id: "distributor-1" }));
  stubMethod(t, prisma, "$transaction", async (queries) => Promise.all(queries));
  stubMethod(t, prisma.order, "findMany", async ({ where }) => {
    assert.equal(where.distributorId, "distributor-1");
    assert.equal(where.orderType, "DIRECT_DISTRIBUTOR");
    assert.deepEqual(where.directOrderType.in, ["HUB_VISIT", "PHONE_ORDER"]);
    return [{
      id: "sale-1",
      orderReference: "SALE-001",
      userId: "customer-1",
      items: [{ productId: "product-1", name: "Shirt", size: "M", color: "Blue", quantity: 2, price: 30, lineTotal: 60 }],
      amount: 60,
      address: { firstName: "Asha", lastName: "Rai", phone: "9800000000", email: "asha@example.test", city: "Kathmandu" },
      status: "Delivered",
      paymentMethod: "CASH",
      payment: true,
      date: saleDate,
      directOrderType: "HUB_VISIT",
      salesInvoices: [{
        id: "invoice-1",
        documentNumber: "DOC-001",
        invoiceNumber: "VAT-001",
        documentType: "VAT_TAX_INVOICE",
        issueChannel: "PAPER",
        status: "PAPER_ISSUED",
        taxStatus: "VAT_REGISTERED",
        billMedium: "PHYSICAL",
        vatRate: "13.00",
        taxableAmount: "53.10",
        vatAmount: "6.90",
        totalAmount: "60.00",
        issueDate: new Date("2026-12-01T10:00:00.000Z"),
        providerStatus: "NOT_SUBMITTED",
        adjustments: [],
      }],
      distributorCashEvents: [{ id: "tender-1", eventType: "HUB_SALE_CUSTOMER_TENDER", amount: "60.00", status: "POSTED", occurredAt: new Date("2026-12-01T10:00:00.000Z") }],
      serializedUnitSales: [{
        id: "unit-sale-1",
        soldAt: new Date("2026-12-01T10:00:00.000Z"),
        inventoryUnit: {
          id: "unit-1",
          unitCode: "UNIT:product-1:unit-1",
          inventorySku: { skuCode: "SKU-1", size: "M", color: "Blue", product: { id: "product-1", name: "Shirt" } },
        },
      }],
    }];
  });
  stubMethod(t, prisma.order, "count", async () => 1);
  stubMethod(t, prisma.customerReturn, "findMany", async () => [{
    id: "return-1",
    orderId: "sale-1",
    customerName: "Asha Rai",
    customerPhone: "9800000000",
    vatRefunded: 6.90,
    taxCreditNoteNumber: "CN-001",
    items: [{ productId: "product-1", name: "Shirt", size: "M", color: "Blue", quantity: 2, condition: "DAMAGED" }],
    inspectedAt: new Date("2026-12-02T10:00:00.000Z"),
    inventoryAction: "WRITTEN_OFF_DAMAGED",
    events: [],
    distributorCashEvents: [],
    ncmAttempts: [],
    ncmStatusHistory: [],
  }]);
  stubMethod(t, prisma.orderExchangeRequest, "findMany", async () => [{
    id: "exchange-1",
    orderId: "sale-1",
    customerName: "Asha Rai",
    customerPhone: "9800000000",
    customer: { id: "customer-1", name: "Asha Rai", phone: "9800000000", email: "asha@example.test" },
    items: [{ productId: "product-1", name: "Shirt", size: "M", color: "Blue", quantity: 1, condition: "DEFECTIVE" }],
    replacementItems: [{ productId: "product-2", name: "New Shirt", size: "L", color: "Black", quantity: 1 }],
    inspectedAt: new Date("2026-12-03T10:00:00.000Z"),
    inspectionResult: "DAMAGED",
    events: [],
    distributorCashEvents: [],
    ncmAttempts: [],
    ncmStatusHistory: [],
  }]);
  stubMethod(t, prisma.user, "findMany", async () => [{
    id: "customer-1",
    name: "Asha Rai",
    firstName: "Asha",
    lastName: "Rai",
    phone: "9800000000",
    email: "asha@example.test",
  }]);

  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await getAdminDistributorHubSales({
    params: { id: "distributor-1" },
    query: { page: "1", limit: "10" },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.sales.length, 1);
  const sale = response.body.sales[0];
  assert.equal(sale.date, String(saleDate));
  assert.equal(sale.customer.name, "Asha Rai");
  assert.equal(sale.customer.phone, "9800000000");
  assert.equal(sale.salesInvoices[0].status, "PAPER_ISSUED");
  assert.equal(sale.salesInvoices[0].invoiceNumber, "VAT-001");
  assert.equal(sale.serializedUnitSales[0].inventoryUnit.unitCode, "UNIT:product-1:unit-1");
  assert.equal(sale.returns[0].defectivePieceCount, 2);
  assert.equal(sale.returns[0].customer.email, "asha@example.test");
  assert.equal(sale.returns[0].vatRefunded, 6.90);
  assert.equal(sale.returns[0].taxCreditNoteNumber, "CN-001");
  assert.equal(sale.exchanges[0].defectivePieceCount, 1);
  assert.equal(sale.exchanges[0].replacementItems[0].name, "New Shirt");
});

test("Admin distributor inventory includes damaged hub stock when there is no sellable stock location", async (t) => {
  stubMethod(t, prisma.distributor, "findUnique", async () => ({ id: "distributor-1" }));
  stubMethod(t, prisma.inventoryLocation, "findMany", async ({ where }) => {
    assert.equal(where.kind, "DISTRIBUTOR");
    return [];
  });
  stubMethod(t, prisma.inventoryBalance, "aggregate", async ({ where }) => {
    assert.equal(where.location.distributorId, "distributor-1");
    assert.equal(where.location.kind, "DAMAGED");
    assert.equal(where.location.inventoryOwner, "PLATFORM");
    assert.equal(where.location.isActive, true);
    return { _sum: { quantityOnHand: 4 } };
  });

  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await getAdminDistributorInventory({
    params: { id: "distributor-1" },
    query: { page: "1", limit: "10" },
  }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.inventory.length, 0);
  assert.equal(response.body.totals.unitsOnHand, 0);
  assert.equal(response.body.totals.defectivePieces, 4);
});
