import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import {
  allocateManufacturerPaymentToDocuments,
  getManufacturerSettlementSummary,
  normalizeSettlementRequest,
  reconcileManufacturerLogisticsShipmentPayments,
} from "../services/manufacturerSettlementService.js";

test("manufacturer settlement summary uses recognized payable journals and all settlement totals", async () => {
  const client = {
    manufacturer: {
      findUnique: async () => ({ id: "mfg-1", name: "Textile Co" }),
    },
    manufacturerProductionRequest: {
      findMany: async () => [
        {
          approvedUnitCogs: new Prisma.Decimal("10"),
          approvedDeliveryCost: new Prisma.Decimal("2"),
          costTermsVersion: 2,
          lines: [{ actualQuantity: 10, damagedQuantity: 2, quantity: 10 }],
        },
        {
          approvedUnitCogs: new Prisma.Decimal("4"),
          approvedDeliveryCost: new Prisma.Decimal("50"),
          costTermsVersion: 1,
          lines: [{ actualQuantity: 5, damagedQuantity: 0, quantity: 5 }],
        },
      ],
    },
    manufacturerSettlementRequest: {
      findMany: async () => [
        { status: "PENDING", requestType: "PRODUCTION", amount: new Prisma.Decimal("20") },
        { status: "PARTIALLY_PAID", requestType: "PRODUCTION", amount: new Prisma.Decimal("40"), paidAmount: new Prisma.Decimal("15") },
        { status: "PAID", requestType: "LOGISTICS", amount: new Prisma.Decimal("2") },
      ],
      groupBy: async () => [
        { status: "PENDING", requestType: "PRODUCTION", _sum: { amount: new Prisma.Decimal("20") } },
        { status: "PARTIALLY_PAID", requestType: "PRODUCTION", _sum: { amount: new Prisma.Decimal("40"), paidAmount: new Prisma.Decimal("15") } },
        { status: "PENDING", requestType: "LOGISTICS", _sum: { amount: new Prisma.Decimal("5") } },
        { status: "PAID", requestType: "PRODUCTION", _sum: { amount: new Prisma.Decimal("10") } },
        { status: "PAID", requestType: "LOGISTICS", _sum: { amount: new Prisma.Decimal("2") } },
      ],
    },
    account: {
      findUnique: async () => ({ id: "payable-account" }),
    },
    journalLine: {
      findMany: async (query) => {
        assert.deepEqual(query.where.journalEntry, { status: "POSTED" });
        return [
          {
            debit: new Prisma.Decimal("0"),
            credit: new Prisma.Decimal("100"),
            supplierId: "mfg-1",
            supplierName: "Textile Co",
            accountingParty: null,
            journalEntry: { sourceType: "MANUFACTURER_PRODUCTION", status: "POSTED" },
          },
          {
            debit: new Prisma.Decimal("0"),
            credit: new Prisma.Decimal("5"),
            supplierId: "mfg-1",
            supplierName: "Textile Co",
            accountingParty: null,
            journalEntry: { sourceType: "MANUFACTURER_LOGISTICS", status: "POSTED" },
          },
          {
            debit: new Prisma.Decimal("12"),
            credit: new Prisma.Decimal("0"),
            supplierId: "mfg-1",
            supplierName: "Textile Co",
            accountingParty: null,
            journalEntry: { sourceType: "SUPPLIER_PAYMENT", status: "POSTED" },
          },
          {
            debit: new Prisma.Decimal("500"),
            credit: new Prisma.Decimal("0"),
            supplierId: "mfg-2",
            supplierName: "Textile Co",
            accountingParty: null,
            journalEntry: { sourceType: "SUPPLIER_PAYMENT", status: "POSTED" },
          },
        ];
      },
    },
  };

  const summary = await getManufacturerSettlementSummary("mfg-1", { client });

  assert.equal(summary.totalManufacturedGoodsValue, "100.00");
  assert.equal(summary.pendingSettlementAmount, "50.00");
  assert.equal(summary.completedPayments, "12.00");
  assert.equal(summary.productionOutstanding, "90.00");
  assert.equal(summary.logisticsOutstanding, "3.00");
  assert.equal(summary.productionPayableAvailable, "45.00");
  assert.equal(summary.attributionReconciliationRequired, false);
  assert.equal(summary.logisticsPayableAvailable, "0.00");
});

test("manufacturer settlement summary reports supplier credits separately from gross open bills", async () => {
  const client = {
    manufacturer: { findUnique: async () => ({ id: "mfg-1", name: "Textile Co" }) },
    manufacturerSettlementRequest: {
      findMany: async () => [],
      groupBy: async () => [],
    },
    account: { findUnique: async () => ({ id: "payable-account" }) },
    accountingDocument: {
      findMany: async ({ where }) => {
        assert.deepEqual(where.status, { not: "CANCELLED" });
        return [
          {
            side: "PAYABLE",
            sourceType: "MANUFACTURER_PRODUCTION",
            sourceId: "production-1",
            originalAmount: new Prisma.Decimal("50"),
            allocatedAmount: new Prisma.Decimal("0"),
            remainingAmount: new Prisma.Decimal("50"),
            status: "OPEN",
          },
          {
            side: "PAYABLE",
            sourceType: "MANUFACTURER_DELIVERY_COGS",
            sourceId: "order-1",
            originalAmount: new Prisma.Decimal("100"),
            allocatedAmount: new Prisma.Decimal("40"),
            remainingAmount: new Prisma.Decimal("60"),
            status: "PARTIALLY_PAID",
          },
          {
            side: "RECEIVABLE",
            sourceType: "MANUFACTURER_DELIVERY_RETURN",
            sourceId: "return-1",
            originalAmount: new Prisma.Decimal("10"),
            allocatedAmount: new Prisma.Decimal("0"),
            remainingAmount: new Prisma.Decimal("10"),
            status: "OPEN",
          },
        ];
      },
    },
    journalLine: {
      findMany: async () => [
        {
          debit: new Prisma.Decimal("0"),
          credit: new Prisma.Decimal("50"),
          supplierId: "mfg-1",
          supplierName: "Textile Co",
          accountingParty: null,
          journalEntry: { sourceType: "MANUFACTURER_PRODUCTION", sourceId: "production-1" },
        },
        {
          debit: new Prisma.Decimal("0"),
          credit: new Prisma.Decimal("100"),
          supplierId: "mfg-1",
          supplierName: "Textile Co",
          accountingParty: null,
          journalEntry: { sourceType: "DELIVERY_SALE", sourceId: "order-1" },
        },
        {
          debit: new Prisma.Decimal("40"),
          credit: new Prisma.Decimal("0"),
          supplierId: "mfg-1",
          supplierName: "Textile Co",
          accountingParty: null,
          journalEntry: { sourceType: "SUPPLIER_PAYMENT", sourceId: "payment-1" },
        },
      ],
    },
  };

  const summary = await getManufacturerSettlementSummary("mfg-1", { client });

  assert.equal(summary.totalManufacturedGoodsValue, "150.00");
  assert.equal(summary.productionOutstanding, "110.00");
  assert.equal(summary.supplierCreditOutstanding, "10.00");
  assert.equal(summary.supplierCreditsRequireExplicitApplication, true);
  assert.equal(summary.productionPayableAvailable, "110.00");
});

test("manufacturer settlement summary preserves fractional totals and a positive one-paisa balance", async () => {
  const client = {
    manufacturer: { findUnique: async () => ({ id: "mfg-1", name: "Textile Co" }) },
    manufacturerSettlementRequest: {
      findMany: async () => [],
      groupBy: async () => [],
    },
    account: { findUnique: async () => null },
    accountingDocument: {
      findMany: async () => [
        {
          side: "PAYABLE",
          sourceType: "MANUFACTURER_PRODUCTION",
          sourceId: "production-1",
          originalAmount: new Prisma.Decimal("0.10"),
          allocatedAmount: new Prisma.Decimal("0.09"),
          remainingAmount: new Prisma.Decimal("0.01"),
        },
        {
          side: "PAYABLE",
          sourceType: "MANUFACTURER_DELIVERY_COGS",
          sourceId: "order-1",
          originalAmount: new Prisma.Decimal("0.20"),
          allocatedAmount: new Prisma.Decimal("0.20"),
          remainingAmount: new Prisma.Decimal("0.00"),
        },
      ],
    },
  };

  const summary = await getManufacturerSettlementSummary("mfg-1", { client });

  assert.equal(summary.totalManufacturedGoodsValue, "0.30");
  assert.equal(summary.productionOutstanding, "0.01");
  assert.equal(summary.productionPayableAvailable, "0.01");
  assert.equal(typeof summary.productionPayableAvailable, "string");
});

test("manufacturer settlement summary serializes large valid aggregate amounts exactly", async () => {
  const client = {
    manufacturer: { findUnique: async () => ({ id: "mfg-1", name: "Textile Co" }) },
    manufacturerSettlementRequest: {
      findMany: async () => [],
      groupBy: async () => [],
    },
    account: { findUnique: async () => null },
    accountingDocument: {
      findMany: async () => [{
        side: "PAYABLE",
        sourceType: "MANUFACTURER_PRODUCTION",
        sourceId: "production-large",
        originalAmount: new Prisma.Decimal("999999999999999999.99"),
        allocatedAmount: new Prisma.Decimal("0.00"),
        remainingAmount: new Prisma.Decimal("999999999999999999.99"),
      }],
    },
  };

  const summary = await getManufacturerSettlementSummary("mfg-1", { client });

  assert.equal(summary.totalManufacturedGoodsValue, "999999999999999999.99");
  assert.equal(summary.productionPayableAvailable, "999999999999999999.99");
});

test("manufacturer settlement summary does not attribute another manufacturer by matching name", async () => {
  const client = {
    manufacturer: { findUnique: async () => ({ id: "mfg-1", name: "Textile Co" }) },
    manufacturerSettlementRequest: {
      findMany: async () => [],
      groupBy: async () => [],
    },
    account: { findUnique: async () => ({ id: "payable-account" }) },
    journalLine: {
      findMany: async () => [
        {
          debit: new Prisma.Decimal("0"),
          credit: new Prisma.Decimal("500"),
          supplierId: "mfg-2",
          supplierName: "Textile Co",
          accountingParty: null,
          journalEntry: { sourceType: "MANUFACTURER_PRODUCTION", sourceId: "production-2" },
        },
        {
          debit: new Prisma.Decimal("0"),
          credit: new Prisma.Decimal("75"),
          supplierId: null,
          supplierName: "Textile Co",
          accountingParty: null,
          journalEntry: { sourceType: "MANUFACTURER_PRODUCTION", sourceId: "production-legacy" },
        },
      ],
    },
  };

  const summary = await getManufacturerSettlementSummary("mfg-1", { client });

  assert.equal(summary.totalManufacturedGoodsValue, "0.00");
  assert.equal(summary.productionOutstanding, "0.00");
  assert.equal(summary.unattributedLegacyLineCount, 1);
  assert.equal(summary.attributionReconciliationRequired, true);
});

test("manufacturer settlement summary reduces legacy delivery payables for returns without a bill", async () => {
  const client = {
    manufacturer: { findUnique: async () => ({ id: "mfg-1", name: "Textile Co" }) },
    manufacturerSettlementRequest: {
      findMany: async () => [],
      groupBy: async () => [],
    },
    account: { findUnique: async () => ({ id: "payable-account" }) },
    journalLine: {
      findMany: async () => [
        {
          debit: new Prisma.Decimal("0"),
          credit: new Prisma.Decimal("100"),
          supplierId: "mfg-1",
          supplierName: "Textile Co",
          accountingParty: null,
          journalEntry: { sourceType: "DELIVERY_SALE", sourceId: "order-legacy" },
        },
        {
          debit: new Prisma.Decimal("25"),
          credit: new Prisma.Decimal("0"),
          supplierId: "mfg-1",
          supplierName: "Textile Co",
          accountingParty: null,
          journalEntry: { sourceType: "DELIVERY_RETURN", sourceId: "return-legacy" },
        },
      ],
    },
  };

  const summary = await getManufacturerSettlementSummary("mfg-1", { client });

  assert.equal(summary.totalManufacturedGoodsValue, "75.00");
  assert.equal(summary.productionOutstanding, "75.00");
});

test("manufacturer payout allocations apply to open production and delivery bills", async () => {
  const updates = [];
  const allocations = [];
  const document = {
    id: "bill-1",
    allocatedAmount: new Prisma.Decimal("0"),
    remainingAmount: new Prisma.Decimal("75"),
    status: "OPEN",
  };
  const client = {
    manufacturer: { findUnique: async () => ({ id: "mfg-1", name: "Textile Co" }) },
    accountingParty: {
      upsert: async () => ({ id: "party-1" }),
    },
    accountingDocument: {
      findMany: async ({ where }) => {
        assert.deepEqual(where.sourceType.in, ["MANUFACTURER_PRODUCTION", "MANUFACTURER_DELIVERY_COGS"]);
        return [document];
      },
      updateMany: async ({ where, data }) => {
        updates.push({ where, data });
        return { count: 1 };
      },
    },
    accountingAllocation: {
      findUnique: async () => null,
      create: async ({ data }) => {
        const allocation = { id: `allocation-${allocations.length + 1}`, ...data };
        allocations.push(allocation);
        return allocation;
      },
    },
  };

  const result = await allocateManufacturerPaymentToDocuments({
    manufacturerId: "mfg-1",
    amount: "100",
    journalEntryId: "journal-1",
    idempotencyKey: "payout-1",
    client,
  });

  assert.equal(result.totalAllocated.toFixed(2), "75.00");
  assert.equal(result.unallocatedAmount.toFixed(2), "25.00");
  assert.equal(allocations[0].documentId, "bill-1");
  assert.equal(allocations[0].amount.toFixed(2), "75.00");
  assert.equal(updates[0].data.remainingAmount.toFixed(2), "0.00");
});

test("manufacturer logistics payout allocation is limited to freight documents", async () => {
  const document = {
    id: "freight-bill-1",
    allocatedAmount: new Prisma.Decimal("0"),
    remainingAmount: new Prisma.Decimal("75"),
    status: "OPEN",
  };
  const allocationRows = [];
  const client = {
    manufacturer: { findUnique: async () => ({ id: "mfg-1", name: "Textile Co" }) },
    accountingParty: { upsert: async () => ({ id: "party-1" }) },
    accountingDocument: {
      findMany: async ({ where }) => {
        assert.deepEqual(where.sourceType.in, ["MANUFACTURER_LOGISTICS"]);
        return [document];
      },
      updateMany: async () => ({ count: 1 }),
    },
    accountingAllocation: {
      findUnique: async () => null,
      create: async ({ data }) => {
        allocationRows.push(data);
        return data;
      },
    },
  };

  const result = await allocateManufacturerPaymentToDocuments({
    manufacturerId: "mfg-1",
    amount: "100",
    journalEntryId: "journal-logistics-1",
    idempotencyKey: "logistics-payout-1",
    sourceTypes: ["MANUFACTURER_LOGISTICS"],
    client,
  });

  assert.equal(result.totalAllocated.toFixed(2), "75.00");
  assert.equal(result.unallocatedAmount.toFixed(2), "25.00");
  assert.equal(allocationRows[0].documentId, "freight-bill-1");
});

test("paid logistics settlements reconcile shipment freight oldest-first and expose partial balances", async () => {
  const updates = [];
  const client = {
    manufacturerSettlementRequest: {
      aggregate: async ({ where }) => ({
        _sum: where.status === "PAID"
          ? { amount: new Prisma.Decimal("100.00") }
          : { paidAmount: new Prisma.Decimal("50.00") },
      }),
    },
    stockTransferShipment: {
      findMany: async (args) => {
        assert.deepEqual(args.orderBy, [{ dispatchedAt: "asc" }, { id: "asc" }]);
        return [
          { id: "shipment-1", freightCharge: new Prisma.Decimal("120.00"), freightPaidAmount: new Prisma.Decimal("0.00") },
          { id: "shipment-2", freightCharge: new Prisma.Decimal("100.00"), freightPaidAmount: new Prisma.Decimal("0.00") },
        ];
      },
      update: async ({ where, data }) => {
        updates.push({ id: where.id, data });
      },
    },
  };

  const result = await reconcileManufacturerLogisticsShipmentPayments({ manufacturerId: "mfg-1", client });

  assert.deepEqual(updates.map(({ id, data }) => ({
    id,
    paid: data.freightPaidAmount.toFixed(2),
    status: data.freightSettlementStatus,
  })), [
    { id: "shipment-1", paid: "120.00", status: "SETTLED" },
    { id: "shipment-2", paid: "30.00", status: "PARTIALLY_SETTLED" },
  ]);
  assert.equal(result.allocatedPaidAmount.toFixed(2), "150.00");
  assert.equal(result.unreconciledPaidAmount.toFixed(2), "0.00");
});

test("paid manufacturer logistics settlement clears recognized freight payable", async () => {
  const client = {
    manufacturer: {
      findUnique: async () => ({ id: "mfg-1", name: "Textile Co" }),
    },
    manufacturerProductionRequest: { findMany: async () => [] },
    manufacturerSettlementRequest: {
      findMany: async () => [{ status: "PAID", requestType: "LOGISTICS", amount: new Prisma.Decimal("1200.00") }],
      groupBy: async () => [{
        status: "PAID",
        requestType: "LOGISTICS",
        _sum: { amount: new Prisma.Decimal("1200.00") },
      }],
    },
    account: { findUnique: async () => ({ id: "payable-account" }) },
    journalLine: {
      findMany: async () => [
        {
          debit: new Prisma.Decimal("0"),
          credit: new Prisma.Decimal("1200"),
          supplierId: "mfg-1",
          supplierName: "Textile Co",
          accountingParty: null,
          journalEntry: { sourceType: "MANUFACTURER_LOGISTICS" },
        },
        {
          debit: new Prisma.Decimal("1200"),
          credit: new Prisma.Decimal("0"),
          supplierId: "mfg-1",
          supplierName: "Textile Co",
          accountingParty: null,
          journalEntry: { sourceType: "SUPPLIER_PAYMENT" },
        },
      ],
    },
  };

  const summary = await getManufacturerSettlementSummary("mfg-1", { client });
  assert.equal(summary.logisticsReimbursements, "1200.00");
  assert.equal(summary.logisticsOutstanding, "0.00");
  assert.equal(summary.outstandingPayable, "0.00");
});

test("manufacturer settlement requests accept only positive typed amounts", () => {
  const normalized = normalizeSettlementRequest({
    requestType: "logistics",
    amount: "125.456",
    notes: " Local delivery ",
  });
  assert.equal(normalized.requestType, "LOGISTICS");
  assert.equal(normalized.amount.toFixed(2), "125.46");
  assert.equal(normalized.notes, "Local delivery");
  assert.throws(() => normalizeSettlementRequest({ requestType: "OTHER", amount: "1" }), /PRODUCTION or LOGISTICS/);
  assert.throws(() => normalizeSettlementRequest({ requestType: "PRODUCTION", amount: "0" }), /positive valid amount/);
  assert.throws(() => normalizeSettlementRequest({ requestType: "PRODUCTION", amount: 1 }), /positive valid amount/);
  assert.throws(() => normalizeSettlementRequest({ requestType: "PRODUCTION", amount: "1e2" }), /positive valid amount/);
  assert.throws(() => normalizeSettlementRequest({ requestType: "PRODUCTION", amount: "0.004" }), /positive valid amount/);
  assert.throws(() => normalizeSettlementRequest({ requestType: "PRODUCTION", amount: "-0.01" }), /positive valid amount/);
});

test("manufacturer settlement request normalization applies NPR HALF_EVEN and the Decimal field boundary", () => {
  const evenDown = normalizeSettlementRequest({ requestType: "PRODUCTION", amount: "1.005" });
  const evenUp = normalizeSettlementRequest({ requestType: "PRODUCTION", amount: "1.015" });
  const maximum = normalizeSettlementRequest({
    requestType: "PRODUCTION",
    amount: "999999999999999999.99",
  });

  assert.equal(evenDown.amount.toFixed(2), "1.00");
  assert.equal(evenUp.amount.toFixed(2), "1.02");
  assert.equal(maximum.amount.toFixed(2), "999999999999999999.99");
  assert.throws(
    () => normalizeSettlementRequest({ requestType: "PRODUCTION", amount: "1000000000000000000.00" }),
    /positive valid amount/,
  );
});
