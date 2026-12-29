import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import {
  accrueDistributorDeliveryEarning,
  accrueDistributorCounterSaleEarning,
  accrueDistributorNcmTransferEarning,
  accrueDistributorStockTransferEarning,
  accrueDistributorServiceCharge,
  reverseDistributorCounterSaleEarning,
  reverseDistributorCommissionEarnings,
  reverseDistributorHubSaleEarnings,
} from "../services/distributorServiceEarningService.js";
import { reconcileSubledgerToControl } from "../services/accountingSubledgerService.js";

const createHarness = () => {
  const state = { earnings: [], journals: [], documents: [], order: null };
  let allocationId = 0;
  const client = {
    distributorServiceEarning: {
      findUnique: async ({ where }) => state.earnings.find((earning) => earning.idempotencyKey === where.idempotencyKey) || null,
      findMany: async ({ where }) => state.earnings.filter((earning) => (
        (!where.distributorId || earning.distributorId === where.distributorId) &&
        (!where.orderId || earning.orderId === where.orderId) &&
        (!where.serviceType || (
          typeof where.serviceType === "object"
            ? where.serviceType.in.includes(earning.serviceType)
            : earning.serviceType === where.serviceType
        ))
      )),
      create: async ({ data }) => {
        const earning = { id: `earning-${state.earnings.length + 1}`, ...data };
        state.earnings.push(earning);
        return earning;
      },
      update: async ({ where, data }) => {
        const earning = state.earnings.find((item) => item.id === where.id);
        Object.assign(earning, data);
        return earning;
      },
    },
    order: {
      findUnique: async () => state.order,
    },
    accountingParty: {
      upsert: async ({ create }) => ({ id: "party-1", ...create }),
    },
    accountingDocument: {
      findMany: async ({ where }) => state.documents.filter((document) => (
        (!where.partyId || document.partyId === where.partyId) &&
        (!where.side || document.side === where.side) &&
        (!where.id?.in || where.id.in.includes(document.id)) &&
        (!where.sourceType?.in || where.sourceType.in.includes(document.sourceType)) &&
        (!where.status?.in || where.status.in.includes(document.status))
      )),
      updateMany: async ({ where, data }) => {
        const document = state.documents.find((item) => item.id === where.id);
        if (!document) return { count: 0 };
        Object.assign(document, data);
        return { count: 1 };
      },
      upsert: async ({ create }) => {
        const prior = state.documents.find((item) => item.idempotencyKey === create.idempotencyKey);
        if (prior) return prior;
        const document = { id: `document-${state.documents.length + 1}`, ...create };
        state.documents.push(document);
        return document;
      },
    },
    accountingAllocation: {
      findUnique: async () => null,
      create: async ({ data }) => ({ id: `allocation-${++allocationId}`, ...data }),
    },
  };

  return { client, state };
};

test("hub-sale returns reverse linked compensation by returned value and unit count", async () => {
  const { client, state } = createHarness();
  state.earnings.push(
    {
      id: "counter-earning",
      distributorId: "dist-1",
      assignmentId: "assignment-1",
      orderId: "hub-order-1",
      serviceType: "COUNTER_SALE",
      idempotencyKey: "counter",
      payableAmount: new Prisma.Decimal("12.00"),
      otherCharges: new Prisma.Decimal("2.00"),
      vatAmount: new Prisma.Decimal("0.00"),
      commissionAmount: new Prisma.Decimal("10.00"),
      snapshot: { saleBaseAmount: "1200.00" },
    },
    {
      id: "stock-transfer-earning",
      distributorId: "dist-1",
      assignmentId: "assignment-1",
      orderId: "hub-order-1",
      serviceType: "STOCK_TRANSFER",
      idempotencyKey: "stock-transfer",
      payableAmount: new Prisma.Decimal("4.00"),
      otherCharges: new Prisma.Decimal("4.00"),
      vatAmount: new Prisma.Decimal("0.00"),
      commissionAmount: new Prisma.Decimal("0.00"),
      snapshot: { quantity: 4 },
    },
  );
  const journals = [];
  const reverse = (id, items) => reverseDistributorHubSaleEarnings({
    returnRecord: {
      id,
      orderId: "hub-order-1",
      distributorId: "dist-1",
      items,
    },
    distributorName: "Distributor One",
    client,
    journalPoster: async (journal) => {
      journals.push(journal);
      return { id: `journal-${journals.length}` };
    },
    allocationService: async ({ amount }) => ({
      totalAllocated: new Prisma.Decimal(0),
      unallocatedAmount: new Prisma.Decimal(amount),
    }),
  });

  const firstPartialReturn = await reverse("return-1", [
    { quantity: 1, unitPrice: 600, refundAmount: 600 },
  ]);
  assert.equal(firstPartialReturn.length, 2);
  assert.deepEqual(firstPartialReturn.map((earning) => earning.payableAmount.toFixed(2)), ["-6.00", "-1.00"]);
  assert.equal(journals.length, 2);
  assert.equal(journals.some((journal) => journal.lines.some((line) =>
    line.mappingKey === "DISTRIBUTOR_STOCK_TRANSFER_EXPENSE" &&
    Number(line.credit) === 1
  )), true);

  const secondPartialReturn = await reverse("return-2", [
    { quantity: 1, unitPrice: 200, refundAmount: 200 },
  ]);
  assert.deepEqual(secondPartialReturn.map((earning) => earning.payableAmount.toFixed(2)), ["-2.00", "-1.00"]);

  const finalReturn = await reverse("return-3", [
    { quantity: 2, unitPrice: 200, refundAmount: 400 },
  ]);
  assert.deepEqual(finalReturn.map((earning) => earning.payableAmount.toFixed(2)), ["-4.00", "-2.00"]);
  assert.equal(journals.length, 6);
});

test("a zero-value returned hub item reverses its per-unit transfer fee only", async () => {
  const { client, state } = createHarness();
  state.earnings.push(
    {
      id: "counter-earning",
      distributorId: "dist-1",
      assignmentId: "assignment-1",
      orderId: "hub-order-1",
      serviceType: "COUNTER_SALE",
      payableAmount: new Prisma.Decimal("12.00"),
      otherCharges: new Prisma.Decimal("2.00"),
      commissionAmount: new Prisma.Decimal("10.00"),
      snapshot: { saleBaseAmount: "1200.00" },
    },
    {
      id: "stock-transfer-earning",
      distributorId: "dist-1",
      assignmentId: "assignment-1",
      orderId: "hub-order-1",
      serviceType: "STOCK_TRANSFER",
      payableAmount: new Prisma.Decimal("4.00"),
      otherCharges: new Prisma.Decimal("4.00"),
      commissionAmount: new Prisma.Decimal("0.00"),
      snapshot: { quantity: 4 },
    },
  );

  const reversals = await reverseDistributorHubSaleEarnings({
    returnRecord: {
      id: "free-item-return",
      orderId: "hub-order-1",
      distributorId: "dist-1",
      items: [{ quantity: 1, unitPrice: 0, refundAmount: 0 }],
    },
    distributorName: "Distributor One",
    client,
    journalPoster: async () => ({ id: "journal-1" }),
    allocationService: async () => ({ totalAllocated: new Prisma.Decimal(0) }),
  });

  assert.equal(reversals.length, 1);
  assert.equal(reversals[0].snapshot.originalServiceType, "STOCK_TRANSFER");
  assert.equal(reversals[0].payableAmount.toFixed(2), "-1.00");
});

test("delivery earning excludes new per-delivery incentives and snapshots the approved rate", async () => {
  const { client, state } = createHarness();
  const result = await accrueDistributorDeliveryEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-1",
    effectiveAt: new Date("2026-10-27T00:00:00.000Z"),
    client,
    rateCardResolver: async () => ({
      rateCardId: "rate-1",
      deliveryCharge: 200,
      bonusRate: 40,
      commissionRate: 10,
    }),
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "journal-1" };
    },
  });

  assert.equal(result.incentiveAmount.toString(), "0");
  assert.equal(result.payableAmount.toString(), "200");
  assert.equal(result.rateCardId, "rate-1");
  assert.equal(result.vatAmount.toString(), "0");
  assert.equal(result.accountingDocumentId, "document-1");
  assert.equal(result.journalEntryId, "journal-1");
  assert.equal(state.documents[0].side, "PAYABLE");
  assert.equal(state.documents[0].sourceType, "DISTRIBUTOR_SERVICE_EARNING");
  assert.equal(state.journals[0].lines[0].debit.toString(), "200");
  assert.equal(state.journals[0].lines[1].credit.toString(), "200");
});

  test("hub counter sale earning is separate, idempotent, and snapshots its merchandise base", async () => {
    const { client, state } = createHarness();
    const result = await accrueDistributorCounterSaleEarning({
      distributorId: "dist-1",
      distributorName: "Distributor One",
      assignmentId: "assignment-1",
      orderId: "order-1",
      saleBaseAmount: 1200,
      client,
      rateCardResolver: async () => ({ rateCardId: "rate-1", counterSaleCharge: 25 }),
      journalPoster: async (journal) => {
        state.journals.push(journal);
        return { id: "counter-journal-1" };
      },
    });

    assert.equal(result.serviceType, "COUNTER_SALE");
    assert.equal(result.otherCharges.toString(), "25");
    assert.equal(result.payableAmount.toString(), "25");
    assert.equal(result.snapshot.saleBaseAmount, "1200.00");
    assert.equal(state.journals[0].lines[0].mappingKey, "DISTRIBUTOR_COUNTER_SALE_EXPENSE");
  });

  test("hub sale return reverses compensation proportionally and records an unapplied payable credit", async () => {
    const { client, state } = createHarness();
    const original = {
      id: "earning-original",
      distributorId: "dist-1",
      orderId: "order-1",
      assignmentId: "assignment-1",
      serviceType: "COUNTER_SALE",
      idempotencyKey: "DISTRIBUTOR_COUNTER_SALE_EARNING:order-1",
      rateCardId: "rate-1",
      payableAmount: "40.00",
      snapshot: { saleBaseAmount: "1000.00" },
    };
    state.earnings.push(original);
    state.order = {
      id: "order-1",
      orderType: "DIRECT_DISTRIBUTOR",
      directOrderType: "HUB_VISIT",
      distributorId: "dist-1",
    };
    const journalCalls = [];
    const result = await reverseDistributorCounterSaleEarning({
      returnRecord: {
        id: "return-1",
        orderId: "order-1",
        distributorId: "dist-1",
        items: [{ quantity: 1, unitPrice: 250, refundAmount: 250 }],
      },
      distributorName: "Distributor One",
      client,
      journalPoster: async (journal) => {
        journalCalls.push(journal);
        return { id: "reversal-journal-1" };
      },
    });

    assert.equal(result.serviceType, "COUNTER_SALE_REVERSAL");
    assert.equal(result.payableAmount.toString(), "-10");
    assert.equal(result.appliedReversalAmount.toString(), "0");
    assert.equal(journalCalls[0].lines[0].mappingKey, "DISTRIBUTOR_PAYABLE");
    assert.equal(journalCalls[0].lines[1].mappingKey, "DISTRIBUTOR_COUNTER_SALE_EXPENSE");
    assert.equal(state.documents[0].documentType, "CREDIT_NOTE");
  });

  test("unapplied hub-sale return credit offsets a future service earning document", async () => {
    const { client, state } = createHarness();
    const reversal = {
      id: "reversal-1",
      distributorId: "dist-1",
      orderId: "order-1",
      serviceType: "COUNTER_SALE_REVERSAL",
      payableAmount: "-10.00",
      appliedReversalAmount: "0.00",
      accountingDocumentId: "credit-note-1",
      journalEntryId: "reversal-journal-1",
    };
    state.earnings.push(reversal);
    state.documents.push({
      id: "credit-note-1",
      partyId: "party-1",
      side: "PAYABLE",
      sourceType: "DISTRIBUTOR_SERVICE_EARNING_REVERSAL",
      originalAmount: "10.00",
      allocatedAmount: "0.00",
      remainingAmount: "10.00",
      status: "OPEN",
      documentType: "CREDIT_NOTE",
    });

    await accrueDistributorServiceCharge({
      distributorId: "dist-1",
      distributorName: "Distributor One",
      assignmentId: "assignment-2",
      orderId: "order-2",
      sourceId: "return-service-2",
      serviceType: "RETURN",
      chargeAmount: 20,
      client,
      journalPoster: async () => ({ id: "service-journal-2" }),
    });

    const serviceBill = state.documents.find((document) => document.idempotencyKey === "DISTRIBUTOR_RETURN_EARNING:return-service-2");
    assert.equal(serviceBill.remainingAmount.toString(), "10");
    assert.equal(state.documents.find((document) => document.id === "credit-note-1").remainingAmount.toString(), "0");
    assert.equal(reversal.appliedReversalAmount.toString(), "10");
  });

  test("open payable credit notes reduce the distributor payable subledger balance", async () => {
    const result = await reconcileSubledgerToControl({
      side: "PAYABLE",
      accountCode: "2190",
      partyType: "DISTRIBUTOR",
    }, {
      client: {
        account: { findUnique: async () => ({ accountName: "Distributor Payable", currentBalance: "20.00" }) },
        accountingDocument: {
          findMany: async () => [
            { documentType: "BILL", remainingAmount: "50.00" },
            { documentType: "CREDIT_NOTE", remainingAmount: "30.00" },
          ],
        },
      },
    });

    assert.equal(result.subledgerTotal, "20.00");
    assert.equal(result.variance, "0.00");
    assert.equal(result.isBalanced, true);
  });

test("delivery earning replay does not accrue a duplicate document or journal", async () => {
  const { client, state } = createHarness();
  const input = {
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-1",
    client,
    rateCardResolver: async () => ({ deliveryCharge: 100 }),
    journalPoster: async () => {
      state.journals.push("posted");
      return { id: "journal-1" };
    },
  };
  const first = await accrueDistributorDeliveryEarning(input);
  const replay = await accrueDistributorDeliveryEarning(input);

  assert.equal(first.id, replay.id);
  assert.equal(state.earnings.length, 1);
  assert.equal(state.documents.length, 1);
  assert.equal(state.journals.length, 1);
});

test("delivery earning adds net-sales commission to delivery pay", async () => {
  const { client, state } = createHarness();
  const result = await accrueDistributorDeliveryEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-1",
    saleBaseAmount: 1000,
    costAmount: 300,
    client,
    rateCardResolver: async () => ({
      rateCardId: "rate-1",
      deliveryCharge: 150,
      commissionRate: 5,
      commissionBasis: "NET_SALES",
    }),
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "journal-net-sales" };
    },
  });

  assert.equal(result.commissionAmount.toString(), "50");
  assert.equal(result.payableAmount.toString(), "200");
  assert.equal(result.commissionBasis, "NET_SALES");
  assert.equal(result.commissionEligibleAmount.toString(), "1000");
});

test("delivery commission uses accepted checkout totals and excludes output VAT", async () => {
  const { client, state } = createHarness();
  state.order = {
    amount: 500,
    deliveryFee: 0,
    loyaltyDiscount: 0,
    items: [{ quantity: 1 }],
    date: new Date("2026-10-27T00:00:00.000Z"),
    locationPricingSnapshot: JSON.stringify({
      pricingSnapshot: {
        version: 2,
        currency: "NPR",
        totals: { finalPayableTotal: "1130.00", deliveryFee: "0.00" },
        lines: [],
      },
    }),
  };
  client.taxRegistrationVersion = {
    findFirst: async () => ({ taxStatus: "VAT_REGISTERED", vatNumber: "123456789" }),
  };
  client.sellerTaxProfile = {
    findUnique: async () => ({ panNumber: "123456789" }),
  };
  client.vatRateVersion = {
    findFirst: async () => ({ vatRate: "13.00" }),
  };

  const result = await accrueDistributorDeliveryEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-pricing-snapshot",
    orderId: "order-priced",
    costAmount: 400,
    client,
    rateCardResolver: async () => ({
      rateCardId: "rate-1",
      deliveryCharge: 0,
      commissionRate: 10,
      commissionBasis: "NET_SALES",
    }),
    journalPoster: async () => ({ id: "journal-pricing-snapshot" }),
  });

  assert.equal(result.commissionEligibleAmount.toString(), "1000");
  assert.equal(result.commissionAmount.toString(), "100");
  assert.equal(result.snapshot.netSalesAmount, "1000.00");
  assert.equal(result.snapshot.salesVatRate, "13.00");
  assert.equal(result.snapshot.pricingSource, "CHECKOUT_PRICING_SNAPSHOT");
});

test("partial delivered quantity proportionally limits net-sales commission", async () => {
  const { client, state } = createHarness();
  state.order = {
    amount: 1000,
    deliveryFee: 0,
    loyaltyDiscount: 0,
    items: [{ quantity: 2 }],
  };
  const result = await accrueDistributorDeliveryEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-1",
    saleBaseAmount: 1000,
    costAmount: 600,
    deliveredQuantity: 1,
    client,
    rateCardResolver: async () => ({
      rateCardId: "rate-1",
      deliveryCharge: 100,
      commissionRate: 10,
      commissionBasis: "NET_SALES",
    }),
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "journal-partial" };
    },
  });
  assert.equal(result.commissionEligibleAmount.toString(), "500");
  assert.equal(result.commissionAmount.toString(), "50");
  assert.equal(result.payableAmount.toString(), "150");
});

test("delivery-attempt commission uses the attempt sales base and consumed cost layers with a unique earning key", async () => {
  const { client, state } = createHarness();
  state.order = {
    amount: 500,
    deliveryFee: 0,
    loyaltyDiscount: 0,
    items: [{ quantity: 2 }],
    date: new Date("2026-10-27T00:00:00.000Z"),
    locationPricingSnapshot: JSON.stringify({
      pricingSnapshot: {
        version: 2,
        currency: "NPR",
        totals: { finalPayableTotal: "1130.00", deliveryFee: "0.00" },
        lines: [],
      },
    }),
  };
  client.taxRegistrationVersion = {
    findFirst: async () => ({ taxStatus: "VAT_REGISTERED", vatNumber: "123456789" }),
  };
  client.sellerTaxProfile = { findUnique: async () => ({ panNumber: "123456789" }) };
  client.vatRateVersion = { findFirst: async () => ({ vatRate: "13.00" }) };

  const result = await accrueDistributorDeliveryEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-attempt",
    orderId: "order-priced",
    fulfillmentAttemptId: "attempt-2",
    saleBaseAmount: 113,
    inventoryItems: [{
      quantity: 1,
      productionCostAllocations: [{
        quantity: 1,
        unitCogs: "50.00",
        unitVatAmount: "0.00",
        vatInvoiceVerified: false,
        inputVatRecoverable: false,
        manufacturerPayableRecognizedAtProduction: true,
      }],
    }],
    deliveryChargeOverride: 0,
    client,
    rateCardResolver: async () => ({
      rateCardId: "rate-attempt",
      deliveryCharge: 100,
      commissionRate: 10,
      commissionBasis: "GROSS_PROFIT",
    }),
    journalPoster: async () => ({ id: "journal-attempt" }),
  });

  assert.equal(result.idempotencyKey, "DISTRIBUTOR_DELIVERY_EARNING:assignment-attempt:ATTEMPT:attempt-2");
  assert.equal(result.commissionEligibleAmount.toFixed(2), "50.00");
  assert.equal(result.commissionAmount.toFixed(2), "5.00");
  assert.equal(result.deliveryCharge.toFixed(2), "0.00");
  assert.equal(result.snapshot.cogsSource, "FULFILLMENT_INVENTORY_COST");
});

test("counter-sale commission clamps over-discounted item totals to zero", async () => {
  const { client, state } = createHarness();
  state.order = {
    amount: 100,
    deliveryFee: 0,
    loyaltyDiscount: 0,
    items: [
      { quantity: 1, price: 100, discountAmount: 0 },
      { quantity: 1, price: 100, discountAmount: 150 },
    ],
  };
  const result = await accrueDistributorCounterSaleEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-over-discount",
    orderId: "order-over-discount",
    client,
    rateCardResolver: async () => ({
      rateCardId: "rate-over-discount",
      counterSaleCharge: 5,
      commissionRate: 10,
    }),
    journalPoster: async () => ({ id: "journal-over-discount" }),
  });

  assert.equal(result.snapshot.netSalesAmount, "100.00");
  assert.equal(result.otherCharges.toString(), "5");
});

test("counter-sale commission preserves canonical COGS provenance in its snapshot", async () => {
  const { client, state } = createHarness();
  state.order = {
    amount: 500,
    deliveryFee: 0,
    loyaltyDiscount: 0,
    items: [{ quantity: 2 }],
    date: new Date("2026-10-27T00:00:00.000Z"),
  };
  client.taxRegistrationVersion = {
    findFirst: async () => ({ taxStatus: "VAT_REGISTERED", vatNumber: "123456789" }),
  };
  client.sellerTaxProfile = { findUnique: async () => ({ panNumber: "123456789" }) };
  client.vatRateVersion = { findFirst: async () => ({ vatRate: "13.00" }) };

  const result = await accrueDistributorCounterSaleEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-counter-cost",
    orderId: "order-counter-cost",
    saleBaseAmount: 113,
    inventoryItems: [{
      quantity: 1,
      productionCostAllocations: [{
        quantity: 1,
        unitCogs: "50.00",
        unitVatAmount: "0.00",
        vatInvoiceVerified: false,
        inputVatRecoverable: false,
        manufacturerPayableRecognizedAtProduction: true,
      }],
    }],
    client,
    rateCardResolver: async () => ({
      rateCardId: "rate-counter-cost",
      counterSaleCharge: 0,
      commissionRate: 10,
      commissionBasis: "GROSS_PROFIT",
    }),
    journalPoster: async () => ({ id: "journal-counter-cost" }),
  });

  assert.equal(result.commissionAmount.toFixed(2), "5.00");
  assert.equal(result.snapshot.cogsSource, "FULFILLMENT_INVENTORY_COST");
  assert.equal(result.snapshot.costAmount, "50.00");
  assert.equal(result.snapshot.netSalesAmount, "100.00");
});

test("legacy net-profit rate cards accrue gross-profit commission without going negative", async () => {
  const { client, state } = createHarness();
  const result = await accrueDistributorDeliveryEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-1",
    saleBaseAmount: 300,
    costAmount: 500,
    client,
    rateCardResolver: async () => ({
      rateCardId: "rate-1",
      deliveryCharge: 100,
      commissionRate: 20,
      commissionBasis: "NET_PROFIT",
    }),
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "journal-net-profit" };
    },
  });

  assert.equal(result.commissionAmount.toString(), "0");
  assert.equal(result.payableAmount.toString(), "100");
  assert.equal(result.commissionBasis, "GROSS_PROFIT");
  assert.equal(result.commissionEligibleAmount.toString(), "0");
});

test("gross-profit commission uses consumed cost-layer allocations instead of an order average", async () => {
  const { client, state } = createHarness();
  const result = await accrueDistributorDeliveryEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-layer-costs",
    orderId: "order-layer-costs",
    saleBaseAmount: 1000,
    costAmount: 999,
    inventoryItems: [{
      quantity: 2,
      productionCostAllocations: [
        { quantity: 1, unitCogs: "100.00" },
        {
          quantity: 1,
          unitCogs: "200.00",
          unitVatAmount: "13.00",
          vatInvoiceVerified: true,
          inputVatRecoverable: false,
        },
      ],
      legacyCostQuantity: 0,
    }],
    client,
    rateCardResolver: async () => ({
      rateCardId: "rate-1",
      deliveryCharge: 0,
      commissionRate: 10,
      commissionBasis: "GROSS_PROFIT",
    }),
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "journal-layer-costs" };
    },
  });

  assert.equal(result.snapshot.costAmount, "313.00");
  assert.equal(result.snapshot.cogsSource, "FULFILLMENT_INVENTORY_COST");
  assert.equal(result.commissionEligibleAmount.toString(), "687");
  assert.equal(result.commissionAmount.toString(), "68.7");
});

test("gross-profit commission fails closed when delivered-unit COGS is unavailable", async () => {
  const { client } = createHarness();
  await assert.rejects(() => accrueDistributorDeliveryEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-no-cost",
    orderId: "order-no-cost",
    saleBaseAmount: 1000,
    client,
    rateCardResolver: async () => ({
      deliveryCharge: 0,
      commissionRate: 10,
      commissionBasis: "GROSS_PROFIT",
    }),
    journalPoster: async () => ({ id: "journal-no-cost" }),
  }), { code: "DISTRIBUTOR_COGS_SOURCE_UNAVAILABLE" });
});

test("accepted return reverses commission from the original delivery earning snapshot", async () => {
  const { client, state } = createHarness();
  const original = {
    id: "delivery-earning-1",
    distributorId: "dist-1",
    assignmentId: "assignment-1",
    orderId: "order-1",
    serviceType: "DELIVERY",
    idempotencyKey: "DISTRIBUTOR_DELIVERY_EARNING:assignment-1",
    rateCardId: "rate-1",
    commissionAmount: "50.00",
    commissionBasis: "NET_SALES",
    commissionEligibleAmount: "1000.00",
    costAmount: "300.00",
    commissionRateSnapshot: "5.00",
  };
  state.earnings.push(original);
  state.order = {
    id: "order-1",
    amount: 1000,
    deliveryFee: 100,
    loyaltyDiscount: 0,
  };
  client.order.findUnique = async () => state.order;
  client.distributorServiceEarning.findMany = async ({ where }) => {
    if (where.orderId === "order-1") {
      return state.earnings.filter((earning) => earning.orderId === "order-1");
    }
    return [];
  };

  const reversals = await reverseDistributorCommissionEarnings({
    returnRecord: {
      id: "return-1",
      orderId: "order-1",
      distributorId: "dist-1",
      items: [{ unitPrice: 450, quantity: 1, refundAmount: 450 }],
    },
    distributorName: "Distributor One",
    client,
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "commission-reversal-journal-1" };
    },
  });

  assert.equal(reversals.length, 1);
  assert.equal(reversals[0].serviceType, "COMMISSION_REVERSAL");
  assert.equal(reversals[0].payableAmount.toString(), "-25");
  assert.equal(reversals[0].snapshot.commissionBasis, "NET_SALES");
  assert.equal(reversals[0].snapshot.originalEarningId, "delivery-earning-1");
  assert.equal(state.journals[0].lines[0].mappingKey, "DISTRIBUTOR_PAYABLE");
  assert.equal(state.journals[0].lines[1].mappingKey, "DELIVERY_EXPENSE");
});

test("delivery earning rejects a commission rate above 100 percent", async () => {
  const { client } = createHarness();
  await assert.rejects(() => accrueDistributorDeliveryEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-1",
    client,
    rateCardResolver: async () => ({ deliveryCharge: 100, commissionRate: 150 }),
  }), /commission rate cannot exceed 100/);
});

test("return service charge is snapshotted and creates a payable earning document with VAT", async () => {
  const { client, state } = createHarness();
  const result = await accrueDistributorServiceCharge({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-1",
    sourceId: "return-1",
    serviceType: "RETURN",
    chargeAmount: 50,
    vatRate: 13,
    effectiveAt: new Date("2026-10-30T00:00:00.000Z"),
    client,
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "return-journal-1" };
    },
  });

  assert.equal(result.serviceType, "RETURN");
  assert.equal(result.otherCharges.toString(), "50");
  assert.equal(result.vatAmount.toString(), "6.5");
  assert.equal(result.payableAmount.toString(), "56.5");
  assert.equal(result.accountingDocumentId, "document-1");
  assert.equal(result.journalEntryId, "return-journal-1");
  assert.equal(state.documents[0].sourceType, "DISTRIBUTOR_SERVICE_EARNING");
  assert.equal(state.documents[0].originalAmount.toString(), "56.5");
  assert.equal(state.journals[0].lines[1].credit.toString(), "56.5");
});

test("NCM transfer earning uses the distributor rate, separate expense mapping, and idempotent payable", async () => {
  const { client, state } = createHarness();
  const input = {
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-1",
    sourceId: "delivery-1",
    serviceType: "NCM_TRANSFER",
    chargeAmount: 80,
    client,
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "ncm-journal-1" };
    },
  };
  const first = await accrueDistributorServiceCharge(input);
  const replay = await accrueDistributorServiceCharge(input);

  assert.equal(first.id, replay.id);
  assert.equal(first.serviceType, "NCM_TRANSFER");
  assert.equal(first.otherCharges.toString(), "80");
  assert.equal(first.vatAmount.toString(), "0");
  assert.equal(first.payableAmount.toString(), "80");
  assert.equal(state.earnings.length, 1);
  assert.equal(state.documents[0].originalAmount.toString(), "80");
  assert.equal(state.journals[0].lines[0].mappingKey, "DISTRIBUTOR_NCM_TRANSFER_EXPENSE");
  assert.equal(state.journals[0].lines[1].mappingKey, "DISTRIBUTOR_PAYABLE");
  assert.equal(state.journals.length, 1);
});

test("NCM transfer earning snapshots the configured distributor fee and skips a zero fee", async () => {
  const { client } = createHarness();
  const captured = [];
  const input = {
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-1",
    deliveryOrderId: "delivery-1",
    effectiveAt: new Date("2026-10-31T00:00:00.000Z"),
    client,
    rateCardResolver: async ({ distributorId, effectiveAt }) => {
      assert.equal(distributorId, "dist-1");
      assert.equal(effectiveAt.toISOString(), "2026-10-31T00:00:00.000Z");
      return { rateCardId: "rate-1", ncmTransferCharge: 75 };
    },
    accrueServiceCharge: async (earning) => {
      captured.push(earning);
      return earning;
    },
  };

  const earning = await accrueDistributorNcmTransferEarning(input);
  assert.equal(earning.serviceType, "NCM_TRANSFER");
  assert.equal(earning.sourceId, "delivery-1");
  assert.equal(earning.rateCardId, "rate-1");
  assert.equal(earning.chargeAmount.toString(), "75");
  assert.equal(captured.length, 1);

  const zeroFee = await accrueDistributorNcmTransferEarning({
    ...input,
    rateCardResolver: async () => ({ ncmTransferCharge: 0 }),
  });
  assert.equal(zeroFee, null);
  assert.equal(captured.length, 1);
});

test("stock-transfer compensation is paid per successfully delivered product unit", async () => {
  const { client, state } = createHarness();
  const earning = await accrueDistributorStockTransferEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-1",
    fulfillmentChannel: "NCM",
    items: JSON.stringify([{ quantity: 2 }, { qty: 3 }]),
    client,
    rateCardResolver: async () => ({ rateCardId: "rate-1", stockTransferCharge: 12.5 }),
    journalPoster: async (journal) => {
      state.journals.push(journal);
      return { id: "stock-transfer-journal-1" };
    },
  });

  assert.equal(earning.serviceType, "STOCK_TRANSFER");
  assert.equal(earning.otherCharges.toString(), "62.5");
  assert.equal(earning.payableAmount.toString(), "62.5");
  assert.equal(earning.snapshot.quantity, 5);
  assert.equal(earning.snapshot.unitCharge, "12.50");
  assert.equal(earning.snapshot.fulfillmentChannel, "NCM");
  assert.equal(state.journals[0].lines[0].mappingKey, "DISTRIBUTOR_STOCK_TRANSFER_EXPENSE");

  await assert.rejects(() => accrueDistributorStockTransferEarning({
    distributorId: "dist-1",
    distributorName: "Distributor One",
    assignmentId: "assignment-1",
    orderId: "order-2",
    items: [{ quantity: 0 }],
    client,
    rateCardResolver: async () => ({ stockTransferCharge: 12.5 }),
  }), /positive whole-number quantity/);
});
