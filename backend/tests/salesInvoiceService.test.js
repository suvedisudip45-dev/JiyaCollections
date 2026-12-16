import assert from "node:assert/strict";
import test from "node:test";
import {
  listSalesInvoices,
  recordPaperSalesInvoice,
} from "../services/salesInvoiceService.js";

test("sales invoice list includes the hub assigned to online orders", async () => {
  const client = {
    salesInvoice: {
      findMany: async () => [{
        id: "invoice-1",
        orderId: "order-1",
        order: {
          orderReference: "ORD-1",
          orderType: "ONLINE_STORE",
          directOrderType: null,
          distributorId: null,
          distributor: null,
        },
      }],
    },
    orderAssignment: {
      findMany: async () => [{
        orderId: "order-1",
        distributor: { id: "dist-1", name: "Hub One" },
      }],
    },
  };

  const records = await listSalesInvoices({ client });
  assert.equal(records[0].order.assignedDistributor.name, "Hub One");
  assert.equal(records[0].order.orderType, "ONLINE_STORE");
});

test("unregistered business cannot record a statutory paper invoice", async () => {
  let updated = false;
  const invoice = {
    id: "invoice-1",
    issueChannel: "PAPER",
    status: "PENDING_PAPER_DETAILS",
    documentType: "PAN_BILL",
    taxPoint: new Date("2026-11-14T18:15:00.000Z"),
  };
  const client = {
    $transaction: async (callback) => callback(client),
    salesInvoice: {
      findUnique: async () => invoice,
      update: async () => {
        updated = true;
        return invoice;
      },
    },
    taxRegistrationVersion: { findFirst: async () => null },
  };

  await assert.rejects(
    recordPaperSalesInvoice({
      id: invoice.id,
      invoiceNumber: "PAN-001",
      issueDate: new Date("2026-11-14T18:15:00.000Z"),
      client,
    }),
    { code: "STATUTORY_BILLING_UNAVAILABLE" },
  );
  assert.equal(updated, false);
});
