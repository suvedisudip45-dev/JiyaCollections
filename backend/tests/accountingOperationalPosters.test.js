import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import {
  createOrderPricingSnapshotV3,
  withOrderPricingSnapshot,
} from "../services/checkoutPricingService.js";
import {
  postDeliveredOrderAccounting,
  postDistributorHubSaleReturnAccounting,
  postConfirmedDeliveryReturnAccounting,
  postCustomerPaymentAccounting,
  postDirectIncomeAccounting,
  postDirectExpenseAccounting,
  postTreasuryMovementAccounting,
  postExpenseAccounting,
  postFixedAssetPurchaseAccounting,
  postFixedAssetDisposalAccounting,
  postLoanDisbursementAccounting,
  postLoanRepaymentAccounting,
  postShareIssuanceAccounting,
  postShareBuybackAccounting,
  postDistributorCustomerRefundAccounting,
  postDistributorReturnInventoryAccounting,
  postCustomerReturnAccounting,
  postNcmExchangeCodReceivable,
  postOrderExchangeAccounting,
  postMarketingCpaRedemptionAccounting,
  postNcmRemittanceAccounting,
  postNcmSettlementAccounting,
  postJournalEntry,
  postDepreciationAccounting,
  postManufacturerProductionAccounting,
  postManufacturerLogisticsAccounting,
  postSupplierPaymentAccounting,
  postInboundShipmentAccounting,
  postMarketingCpaPayablePaymentAccounting,
  postDistributorSettlementRequestAccounting,
  postProfitDistributionAccounting,
  STANDARD_ACCOUNT_MAPPINGS,
  STANDARD_CHART_OF_ACCOUNTS,
} from "../services/accountingPostingEngine.js";
import { isLegacyPerOrderDeliveryExpenseEntry } from "../services/accountingRecognitionPolicy.js";
import { summarizeAcceptedProductionCounts } from "../services/manufacturerProductionWorkflowService.js";
import { postCollaborationFeeInvoiceAccounting } from "../services/accountingPostingEngine.js";
import { consumeDistributorOrderInventory } from "../services/distributorOrderInventoryService.js";
import { postReturnExchangeSettlementAccounting } from "../services/returnExchangeSettlementService.js";

const createComprehensiveHarness = () => {
  const accounts = STANDARD_CHART_OF_ACCOUNTS.map((acc) => ({
    id: `acc-${acc.accountCode}`,
    accountCode: acc.accountCode,
    accountName: acc.accountName,
    accountType: acc.accountType,
    normalBalance: acc.normalBalance,
    currentBalance: new Prisma.Decimal(0),
  }));

  const mappings = new Map(
    STANDARD_ACCOUNT_MAPPINGS.map((m) => [
      m.mappingKey,
      {
        id: `map-${m.mappingKey}`,
        mappingKey: m.mappingKey,
        accountId: `acc-${m.accountCode}`,
        account: accounts.find((a) => a.accountCode === m.accountCode),
      },
    ])
  );

  const parties = new Map();
  const state = {
    fiscalYears: new Map(),
    periods: new Map(),
    sequences: new Map(),
    events: [],
    entries: [],
    documents: [],
    salesInvoices: [],
    taxDocumentOperations: [],
    vatRateVersions: [{
      id: "vat-current",
      vatRate: "13.00",
      effectiveFrom: new Date("2000-01-01T00:00:00.000Z"),
      effectiveUntil: null,
      status: "ACTIVE",
    }],
    taxRegistrationVersions: [{
      id: "registration-vat",
      taxStatus: "VAT_REGISTERED",
      vatNumber: "123456789",
      effectiveFrom: new Date("2000-01-01T00:00:00.000Z"),
      effectiveUntil: null,
      status: "ACTIVE",
    }],
    costLayers: [],
  };

  const client = {
    nepaliCalendarYear: {
      findMany: async () => [],
    },
    fiscalYear: {
      upsert: async ({ where, create }) => {
        if (!state.fiscalYears.has(where.name)) state.fiscalYears.set(where.name, { id: `fy-${where.name}`, ...create });
        return state.fiscalYears.get(where.name);
      },
    },
    accountingPeriod: {
      upsert: async ({ where, create }) => {
        const key = `${where.fiscalYearId_periodName.fiscalYearId}:${where.fiscalYearId_periodName.periodName}`;
        if (!state.periods.has(key)) {
          state.periods.set(key, { id: `period-${key}`, ...create, status: "OPEN" });
        }
        return state.periods.get(key);
      },
    },
    journalSequence: {
      upsert: async ({ where, create }) => {
        let sequence = state.sequences.get(where.fiscalYear);
        if (!sequence) {
          sequence = { fiscalYear: where.fiscalYear, nextNumber: create.nextNumber };
          state.sequences.set(where.fiscalYear, sequence);
        } else {
          sequence.nextNumber += 1;
        }
        return { ...sequence };
      },
    },
    account: {
      findUnique: async ({ where }) =>
        accounts.find((a) => (where.id && a.id === where.id) || (where.accountCode && a.accountCode === where.accountCode)) || null,
      update: async ({ where, data }) => {
        const account = accounts.find((a) => a.id === where.id);
        if (account && data.currentBalance?.increment) {
          account.currentBalance = account.currentBalance.plus(data.currentBalance.increment);
        }
        return account;
      },
    },
    accountingAccountMapping: {
      findUnique: async ({ where }) => mappings.get(where.mappingKey) || null,
    },
    accountingParty: {
      upsert: async ({ where, create, update }) => {
        const key = `${where.partyType_sourceEntityId.partyType}:${where.partyType_sourceEntityId.sourceEntityId}`;
        if (!parties.has(key)) {
          parties.set(key, { id: `party-${parties.size + 1}`, ...create });
        } else {
          Object.assign(parties.get(key), update);
        }
        return parties.get(key);
      },
    },
    accountingDocument: {
      findFirst: async ({ where }) => state.documents.find((document) =>
        document.partyId === where.partyId &&
        document.side === where.side &&
        document.sourceType === where.sourceType &&
        document.sourceId === where.sourceId
      ) || null,
      upsert: async ({ where, create, include }) => {
        let document = state.documents.find((entry) => entry.idempotencyKey === where.idempotencyKey);
        if (!document) {
          document = { id: `document-${state.documents.length + 1}`, ...create };
          state.documents.push(document);
        }
        return include?.party
          ? { ...document, party: [...parties.values()].find((party) => party.id === document.partyId) || null }
          : document;
      },
    },
    taxConfiguration: {
      findUnique: async () => ({ vatRate: 13 }),
    },
    vatRateVersion: {
      findFirst: async ({ where }) => state.vatRateVersions
        .filter((version) =>
          version.status === where.status &&
          version.effectiveFrom <= where.effectiveFrom.lte &&
          (!version.effectiveUntil || version.effectiveUntil > where.effectiveFrom.lte)
        )
        .sort((left, right) => right.effectiveFrom - left.effectiveFrom)[0] || null,
    },
    taxRegistrationVersion: {
      findFirst: async ({ where }) => state.taxRegistrationVersions
        .filter((version) =>
          version.status === where.status &&
          version.effectiveFrom <= where.effectiveFrom.lte &&
          (!version.effectiveUntil || version.effectiveUntil > where.effectiveFrom.lte)
        )
        .sort((left, right) => right.effectiveFrom - left.effectiveFrom)[0] || null,
    },
    journalEntry: {
      findUnique: async ({ where }) => state.entries.find((e) => e.idempotencyKey === where.idempotencyKey) || null,
      create: async ({ data }) => {
        if (data.idempotencyKey && state.entries.some((e) => e.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        const entry = {
          id: `journal-${state.entries.length + 1}`,
          ...data,
          lines: data.lines.create.map((l, i) => ({
            id: `line-${i + 1}`,
            ...l,
            account: accounts.find((a) => a.id === l.accountId),
          })),
        };
        state.entries.push(entry);
        return entry;
      },
    },
    accountingEvent: {
      findUnique: async ({ where }) => state.events.find((e) => e.id === where.id) || null,
      create: async ({ data }) => {
        if (state.events.some((e) => e.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
        }
        const event = { id: `event-${state.events.length + 1}`, ...data };
        state.events.push(event);
        return event;
      },
      update: async ({ where, data }) => {
        const event = state.events.find((e) => e.id === where.id);
        if (event) Object.assign(event, data);
        return event;
      },
    },
    manufacturer: {
      findUnique: async ({ where }) => ({
        id: where.id,
        name: "Alpha Textiles",
        taxIdType: "VAT",
        taxIdNumber: "123456789",
      }),
    },
    manufacturerInventoryCostLayer: {
      findMany: async ({ where }) => state.costLayers.filter((layer) => where.id.in.includes(layer.id)),
    },
    distributor: {
      findUnique: async ({ where }) => ({ id: where.id, name: "Distributor One" }),
    },
    marketingPartner: {
      findUnique: async ({ where }) => ({ id: where.id, name: "Pokhara Food Hub" }),
    },
    order: {
      findUnique: async ({ where }) => null, // Override in individual tests if needed
    },
    salesInvoice: {
      upsert: async ({ where, create, update }) => {
        let invoice = state.salesInvoices.find((entry) => entry.idempotencyKey === where.idempotencyKey);
        if (!invoice) {
          invoice = {
            id: `sales-invoice-${state.salesInvoices.length + 1}`,
            ...create,
            orderId: create.orderId || create.order?.connect?.id,
            fulfillmentAttemptId: create.fulfillmentAttemptId || create.fulfillmentAttempt?.connect?.id || null,
          };
          state.salesInvoices.push(invoice);
        } else {
          Object.assign(invoice, update);
        }
        return invoice;
      },
    },
    taxDocumentOperation: {
      upsert: async ({ where, create }) => {
        let operation = state.taxDocumentOperations.find((entry) => entry.idempotencyKey === where.idempotencyKey);
        if (!operation) {
          operation = { id: `tax-document-operation-${state.taxDocumentOperations.length + 1}`, ...create };
          state.taxDocumentOperations.push(operation);
        }
        return operation;
      },
    },
    $transaction: async (callback) => callback(client),
  };

  return { client, state, accounts, parties };
};

test("collaboration return credit posts balanced signed receivable, revenue, and VAT lines", async () => {
  const { client, state } = createComprehensiveHarness();

  await postCollaborationFeeInvoiceAccounting({
    client,
    invoice: {
      id: "collaboration-credit-001",
      partnerId: "partner-credit-001",
      netAmount: new Prisma.Decimal(-100),
      vatAmount: new Prisma.Decimal(-13),
      totalAmount: new Prisma.Decimal(-113),
      invoiceNumber: "CN-COL-TEST-202609",
      period: "2026-09",
    },
    partner: { id: "partner-credit-001", name: "Test Partner" },
  });

  assert.equal(state.entries.length, 1);
  const journal = state.entries[0];
  assert.equal(journal.lines.reduce((sum, line) => sum + line.debit.toNumber(), 0), 113);
  assert.equal(journal.lines.reduce((sum, line) => sum + line.credit.toNumber(), 0), 113);
  assert.deepEqual(
    journal.lines.map(({ account, debit, credit }) => ({
      code: account.accountCode,
      debit: debit.toNumber(),
      credit: credit.toNumber(),
    })).sort((a, b) => a.code.localeCompare(b.code)),
    [
      { code: "1130", debit: 0, credit: 113 },
      { code: "2120", debit: 13, credit: 0 },
      { code: "4300", debit: 100, credit: 0 },
    ],
  );
});

test("delivered online store order posts balanced sales, VAT, COGS and manufacturer payable", async () => {
  const { client, state } = createComprehensiveHarness();

  const mockOrder = {
    id: "ord-store-001",
    userId: "user-cust-001",
    customerName: "Sita Sharma",
    amount: 11300, // Rs 11,300 gross (Rs 10,000 net + Rs 1,300 13% VAT)
    deliveryCharge: 0,
    paymentMethod: "ONLINE_BANK",
    orderType: "ONLINE_STORE",
    manufacturerId: "mfg-001",
    items: [
      {
        productId: "prod-001",
        quantity: 2,
        agreedUnitCogsVatInclusiveAtAcceptance: "3000.00",
      },
    ],
  };

  const journal = await postDeliveredOrderAccounting(mockOrder, { client });

  assert.ok(journal);
  assert.equal(journal.status, "POSTED");
  assert.equal(journal.sourceType, "DELIVERY_SALE");
  assert.equal(journal.idempotencyKey, "DELIVERY_SALE:ord-store-001");

  // Sum of DR and CR
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
  assert.equal(journal.totalDebit.toFixed(2), "17300.00"); // 11,300 (Bank) + 6,000 (COGS)

  // Verify specific lines
  const receivableLine = journal.lines.find((l) => l.account.accountCode === "1130");
  const revLine = journal.lines.find((l) => l.account.accountCode === "4100");
  const vatLine = journal.lines.find((l) => l.account.accountCode === "2120");
  const cogsLine = journal.lines.find((l) => l.account.accountCode === "5100");
  const mfgApLine = journal.lines.find((l) => l.account.accountCode === "2160");

  assert.equal(receivableLine.debit.toFixed(2), "11300.00");
  assert.equal(state.documents[0].idempotencyKey, "DIRECT_ORDER_RECEIVABLE:ord-store-001");
  assert.equal(revLine.credit.toFixed(2), "10000.00");
  assert.equal(vatLine.credit.toFixed(2), "1300.00");
  assert.equal(cogsLine.debit.toFixed(2), "6000.00");
  assert.equal(mfgApLine.credit.toFixed(2), "6000.00");
  assert.equal(state.salesInvoices[0].documentType, "VAT_TAX_INVOICE");
  assert.equal(state.salesInvoices[0].status, "ELECTRONIC_PENDING");
  assert.equal(state.salesInvoices[0].billMedium, "ELECTRONIC");
  assert.equal(state.salesInvoices[0].providerStatus, "NOT_CONFIGURED");
  assert.equal(state.salesInvoices[0].vatAmount.toFixed(2), "1300.00");
  assert.equal(state.taxDocumentOperations[0].operationType, "ISSUE");
  assert.equal(state.taxDocumentOperations[0].status, "NOT_CONFIGURED");
});

test("delivered-sale monetary boundaries use NPR half-even rounding", async () => {
  const { client, state } = createComprehensiveHarness();
  state.taxRegistrationVersions = [];

  const evenTie = await postDeliveredOrderAccounting({
    id: "ord-half-even-1005",
    amount: "1.005",
    paymentMethod: "COD",
    items: [],
  }, { client });
  const oddTie = await postDeliveredOrderAccounting({
    id: "ord-half-even-1015",
    amount: "1.015",
    paymentMethod: "COD",
    items: [],
  }, { client });

  assert.equal(evenTie.lines.find((line) => line.account.accountCode === "4100").credit.toFixed(2), "1.00");
  assert.equal(oddTie.lines.find((line) => line.account.accountCode === "4100").credit.toFixed(2), "1.02");
  assert.equal(evenTie.totalDebit.toFixed(2), evenTie.totalCredit.toFixed(2));
  assert.equal(oddTie.totalDebit.toFixed(2), oddTie.totalCredit.toFixed(2));
});

test("delivered-sale accounting reads the accepted Decimal checkout snapshot, not the Float mirror", async () => {
  const { client, state } = createComprehensiveHarness();
  state.taxRegistrationVersions = [];
  const pricingSnapshot = createOrderPricingSnapshotV3({
    lines: [{
      productId: "snapshot-product",
      catalogUnitPrice: "120.00",
      unitPrice: "120.00",
      quantity: "1",
      lineTotal: "120.00",
      discountSource: "BASE",
      priceSteps: [{
        source: "BASE",
        unitPriceBefore: "120.00",
        unitPriceAfter: "120.00",
      }],
    }],
    subtotal: "120.00",
    deliveryFee: "3.45",
    preCommercialRoundingTotal: "123.45",
    finalPayableTotal: "123.45",
    source: "CHECKOUT",
  });
  const journal = await postDeliveredOrderAccounting({
    id: "ord-accepted-pricing-snapshot",
    userId: "user-accepted-pricing-snapshot",
    amount: 999,
    deliveryFee: 99,
    locationPricingSnapshot: withOrderPricingSnapshot(null, pricingSnapshot),
    paymentMethod: "QR_PAYMENT",
    payment: false,
    orderType: "ADMIN_DIRECT",
    items: [],
  }, { client });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "1130").debit.toFixed(2), "123.45");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "4100").credit.toFixed(2), "120.00");
});

test("delivered-sale COGS retains fractional quantity precision and rounds after aggregation", async () => {
  const { client } = createComprehensiveHarness();
  const fractionalQuantityJournal = await postDeliveredOrderAccounting({
    id: "ord-fractional-cogs-001",
    amount: "100.00",
    paymentMethod: "COD",
    items: [{
      quantity: "1.5",
      agreedUnitCogsVatInclusiveAtAcceptance: "0.335",
    }],
  }, { client });
  const aggregatedJournal = await postDeliveredOrderAccounting({
    id: "ord-aggregate-cogs-001",
    amount: "100.00",
    paymentMethod: "COD",
    items: [1, 2, 3].map((index) => ({
      productId: `prod-${index}`,
      quantity: "1",
      agreedUnitCogsVatInclusiveAtAcceptance: "0.005",
    })),
  }, { client });

  assert.equal(fractionalQuantityJournal.lines.find((line) => line.account.accountCode === "5100").debit.toFixed(2), "0.50");
  assert.equal(aggregatedJournal.lines.find((line) => line.account.accountCode === "5100").debit.toFixed(2), "0.02");
  assert.equal(fractionalQuantityJournal.totalDebit.toFixed(2), fractionalQuantityJournal.totalCredit.toFixed(2));
  assert.equal(aggregatedJournal.totalDebit.toFixed(2), aggregatedJournal.totalCredit.toFixed(2));
});

test("delivered-sale rejects negative COGS inputs before posting", async () => {
  const { client, state } = createComprehensiveHarness();
  await assert.rejects(
    postDeliveredOrderAccounting({
      id: "ord-negative-cogs-001",
      amount: "100.00",
      paymentMethod: "COD",
      items: [{ quantity: "1", agreedUnitCogsVatInclusiveAtAcceptance: "-0.01" }],
    }, { client }),
    { code: "DELIVERED_SALE_COST_INVALID" },
  );
  assert.equal(state.entries.length, 0);
});

test("delivered-sale rejects under- and over-allocated production quantities", async () => {
  const { client, state } = createComprehensiveHarness();
  for (const [orderId, allocationQuantity] of [
    ["ord-short-cost-allocation-001", "1"],
    ["ord-over-cost-allocation-001", "3"],
  ]) {
    await assert.rejects(
      postDeliveredOrderAccounting({
        id: orderId,
        userId: "user-cost-allocation-001",
        amount: "100.00",
        paymentMethod: "COD",
        items: [{
          quantity: "2",
          productionCostAllocations: [{
            quantity: allocationQuantity,
            unitCogs: "10.00",
            manufacturerPayableRecognizedAtProduction: false,
            inputVatRecoverable: false,
          }],
        }],
      }, { client }),
      { code: "DELIVERED_SALE_QUANTITY_INVALID" },
    );
  }
  assert.equal(state.entries.length, 0);
});

test("delivered-sale explicitly supports legacy Float-backed source values without Number arithmetic", async () => {
  const { client, state } = createComprehensiveHarness();
  state.taxRegistrationVersions = [];
  const journal = await postDeliveredOrderAccounting({
    id: "ord-legacy-float-source-001",
    userId: "user-legacy-float-001",
    manufacturerId: "mfg-001",
    amount: 113.25,
    deliveryFee: 0.25,
    paymentMethod: "COD",
    items: [{
      quantity: 1.5,
      agreedUnitCogsVatInclusiveAtAcceptance: 0.335,
    }],
  }, { client });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "5100").debit.toFixed(2), "0.50");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "4100").credit.toFixed(2), "113.00");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
  assert.equal(state.documents[0].originalAmount.toFixed(2), "113.25");
});

test("delivered storefront sale applies a verified bank/QR advance to its customer invoice", async () => {
  const { client, state } = createComprehensiveHarness();
  const receipt = {
    id: "advance-receipt-1",
    amount: new Prisma.Decimal("113.00"),
    tenderMethod: "QR_PAYMENT",
    cashTransactionId: "cash-advance-1",
    journalEntryId: "journal-advance-1",
    receivedByAccountId: "admin-1",
  };
  const allocations = [];
  let updatedReceipt = null;
  client.orderAdminPaymentReceipt = {
    findUnique: async () => receipt,
    findMany: async () => [receipt],
    update: async ({ data }) => {
      updatedReceipt = data;
      return { ...receipt, ...data };
    },
  };
  client.accountingDocument.findMany = async ({ where }) => state.documents.filter((document) =>
    document.id === where.id.in[0] &&
    document.partyId === where.partyId &&
    document.side === where.side &&
    ["OPEN", "PARTIALLY_PAID"].includes(document.status)
  );
  client.accountingDocument.updateMany = async ({ where, data }) => {
    const document = state.documents.find((entry) => entry.id === where.id &&
      entry.allocatedAmount.equals(where.allocatedAmount) &&
      entry.remainingAmount.equals(where.remainingAmount) &&
      entry.status === where.status);
    if (!document) return { count: 0 };
    Object.assign(document, data);
    return { count: 1 };
  };
  client.accountingAllocation = {
    findUnique: async ({ where }) => allocations.find((allocation) => allocation.idempotencyKey === where.idempotencyKey) || null,
    create: async ({ data }) => {
      const allocation = { id: `allocation-${allocations.length + 1}`, ...data };
      allocations.push(allocation);
      return allocation;
    },
  };

  const saleJournal = await postDeliveredOrderAccounting({
    id: "ord-prepaid-001",
    userId: "user-prepaid-001",
    customerName: "Customer Prepaid",
    amount: 113,
    deliveryFee: 0,
    payment: true,
    paymentMethod: "QR_PAYMENT",
    orderType: "ONLINE_STORE",
    items: [{ quantity: 1, costPrice: 0 }],
  }, { client });

  const applicationJournal = state.entries.find((entry) =>
    entry.sourceType === "ORDER_CUSTOMER_ADVANCE_APPLICATION"
  );
  assert.equal(saleJournal.lines.find((line) => line.account.accountCode === "1130").debit.toFixed(2), "113.00");
  assert.ok(applicationJournal);
  assert.equal(applicationJournal.lines.find((line) => line.account.accountCode === "2140").debit.toFixed(2), "113.00");
  assert.equal(applicationJournal.lines.find((line) => line.account.accountCode === "1130").credit.toFixed(2), "113.00");
  assert.equal(allocations[0].cashTransactionId, receipt.cashTransactionId);
  assert.equal(allocations[0].journalEntryId, applicationJournal.id);
  assert.equal(updatedReceipt.appliedAt instanceof Date, true);
});

test("delivered COD sale nets verified installments from carrier receivable and links their applications", async () => {
  const { client, state } = createComprehensiveHarness();
  state.taxRegistrationVersions = [];
  const receipts = [
    { id: "receipt-cod-1", amount: "10.00", receivedAt: new Date("2026-01-01"), applications: [] },
    { id: "receipt-cod-2", amount: "20.00", receivedAt: new Date("2026-01-02"), applications: [] },
  ];
  const applications = [];
  client.orderAdminPaymentReceipt = {
    findMany: async () => receipts,
  };
  client.orderAdminPaymentApplication = {
    findUnique: async ({ where }) => applications.find((entry) => entry.idempotencyKey === where.idempotencyKey) || null,
    create: async ({ data }) => {
      const application = { id: `payment-application-${applications.length + 1}`, ...data };
      applications.push(application);
      return application;
    },
  };

  const journal = await postDeliveredOrderAccounting({
    id: "ord-cod-partial-advance",
    orderReference: "ORD-COD-PARTIAL",
    userId: "customer-cod-partial",
    amount: "100.00",
    deliveryFee: "0.00",
    payment: false,
    paymentMethod: "COD",
    orderType: "ONLINE_STORE",
    items: [],
  }, { client });

  const carrierReceivable = journal.lines.find((line) => line.account.accountCode === "1170");
  const customerAdvance = journal.lines.find((line) => line.account.accountCode === "2140");
  const codInvoice = state.documents.find((document) => document.sourceType === "NCM_COD_SALE");
  assert.equal(carrierReceivable.debit.toFixed(2), "70.00");
  assert.equal(customerAdvance.debit.toFixed(2), "30.00");
  assert.equal(codInvoice.originalAmount.toFixed(2), "70.00");
  assert.deepEqual(applications.map((application) => application.amount.toFixed(2)), ["10.00", "20.00"]);
  assert.ok(applications.every((application) => application.journalEntryId === journal.id));
});

test("full COD return restores applied installments to customer advance rather than overclearing NCM receivable", async () => {
  const { client } = createComprehensiveHarness();
  const applications = [{ id: "application-return-1", amount: "30.00", reversalJournalEntryId: null }];
  const calls = {};
  client.order.findUnique = async () => ({
    id: "ord-cod-partial-return",
    userId: "customer-cod-return",
    amount: "100.00",
    deliveryFee: "0.00",
    payment: true,
    paymentMethod: "COD",
    orderType: "ONLINE_STORE",
    items: [],
  });
  client.orderAdminPaymentApplication = {
    findMany: async ({ where }) => {
      calls.applicationLookup = where;
      return applications;
    },
    updateMany: async ({ data }) => {
      calls.reversal = data;
      return { count: applications.length };
    },
  };

  const journal = await postConfirmedDeliveryReturnAccounting({
    returnRecord: { id: "return-cod-partial-1", orderId: "ord-cod-partial-return" },
    client,
  });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "1170").credit.toFixed(2), "70.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2140").credit.toFixed(2), "30.00");
  assert.equal(calls.reversal.reversalJournalEntryId, journal.id);
  assert.equal(calls.reversal.reversalReturnId, "return-cod-partial-1");
  assert.deepEqual(calls.applicationLookup.OR, [
    { reversalReturnId: null },
    { reversalReturnId: "return-cod-partial-1" },
  ]);
});

test("delivered-sale rejects order amounts outside the database Decimal range before writes", async () => {
  const { client, state } = createComprehensiveHarness();
  await assert.rejects(
    postDeliveredOrderAccounting({
      id: "ord-overflow-amount-001",
      userId: "user-overflow-001",
      amount: "999999999999999999999.99",
      paymentMethod: "COD",
      items: [],
    }, { client }),
    { code: "DECIMAL_OUT_OF_RANGE" },
  );
  assert.equal(state.entries.length, 0);
});

test("delivered-sale does not treat an unlinked paid flag as proof of receipt", async () => {
  const { client, state } = createComprehensiveHarness();
  await assert.rejects(
    postDeliveredOrderAccounting({
      id: "ord-unverified-payment-001",
      amount: "100.00",
      paymentMethod: "ONLINE_BANK",
      payment: true,
      items: [],
    }, { client }),
    { code: "DELIVERED_SALE_TENDER_UNVERIFIED" },
  );
  assert.equal(state.entries.length, 0);
  assert.equal(state.documents.length, 0);
});

test("unregistered delivered sale posts gross revenue without VAT or statutory invoice", async () => {
  const { client, state } = createComprehensiveHarness();
  state.taxRegistrationVersions = [];
  const journal = await postDeliveredOrderAccounting({
    id: "ord-pan-only-001",
    userId: "user-cust-pan",
    amount: 1000,
    paymentMethod: "ONLINE_BANK",
    orderType: "ONLINE_STORE",
    items: [],
  }, { client });

  const revenue = journal.lines.find((line) => line.account.accountCode === "4100");
  const vat = journal.lines.find((line) => line.account.accountCode === "2120");
  assert.equal(revenue.credit.toFixed(2), "1000.00");
  assert.equal(vat, undefined);
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
  assert.equal(state.salesInvoices[0].documentType, "INTERNAL_SALES_RECORD");
  assert.equal(state.salesInvoices[0].issueChannel, "INTERNAL");
  assert.equal(state.salesInvoices[0].status, "INTERNAL_ONLY");
  assert.equal(state.salesInvoices[0].taxStatus, "UNREGISTERED");
  assert.equal(state.salesInvoices[0].vatAmount.toFixed(2), "0.00");
});

test("PAN-only delivered sale remains distinct and does not apply output VAT", async () => {
  const { client, state } = createComprehensiveHarness();
  state.taxRegistrationVersions = [{
    id: "registration-pan",
    taxStatus: "PAN_ONLY",
    effectiveFrom: new Date("2000-01-01T00:00:00.000Z"),
    effectiveUntil: null,
    status: "ACTIVE",
  }];
  const journal = await postDeliveredOrderAccounting({
    id: "ord-pan-only-001",
    userId: "user-cust-pan",
    amount: 1000,
    paymentMethod: "ONLINE_BANK",
    orderType: "ONLINE_STORE",
    items: [],
  }, { client });

  const revenue = journal.lines.find((line) => line.account.accountCode === "4100");
  const vat = journal.lines.find((line) => line.account.accountCode === "2120");
  assert.equal(revenue.credit.toFixed(2), "1000.00");
  assert.equal(vat, undefined);
  assert.equal(state.salesInvoices[0].documentType, "PAN_BILL");
  assert.equal(state.salesInvoices[0].taxStatus, "PAN_ONLY");
});

test("PAN-only sales return does not reverse output VAT", async () => {
  const { client, state } = createComprehensiveHarness();
  client.salesInvoice.findFirst = async () => ({
    id: "pan-invoice-001",
    documentType: "PAN_BILL",
    status: "PAPER_ISSUED",
    billMedium: "PHYSICAL",
    invoiceNumber: "PAN-001",
    issueDate: new Date("2026-10-01T00:00:00.000Z"),
    providerStatus: "NOT_CONFIGURED",
    vatAmount: "0.00",
    totalAmount: "1000.00",
  });
  const journal = await postCustomerReturnAccounting({
    id: "return-pan-001",
    orderId: "order-pan-001",
    totalRefundAmount: 1000,
    vatRefunded: 115.04,
    inspectedAt: new Date("2026-11-02T00:00:00.000Z"),
  }, { client });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "2120"), undefined);
  assert.equal(journal.lines.find((line) => line.account.accountCode === "4500").debit.toFixed(2), "1000.00");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("customer return reverses VAT using an actually issued original VAT invoice", async () => {
  const { client } = createComprehensiveHarness();
  client.salesInvoice.findFirst = async () => ({
    id: "vat-invoice-001",
    documentType: "VAT_TAX_INVOICE",
    status: "PAPER_ISSUED",
    billMedium: "PHYSICAL",
    invoiceNumber: "VAT-001",
    issueDate: new Date("2026-10-01T00:00:00.000Z"),
    providerStatus: "NOT_CONFIGURED",
    vatAmount: "13.00",
    totalAmount: "113.00",
  });
  const journal = await postCustomerReturnAccounting({
    id: "return-vat-001",
    orderId: "order-vat-001",
    totalRefundAmount: 113,
    vatRefunded: 0,
    inspectedAt: new Date("2026-11-02T00:00:00.000Z"),
  }, { client });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "2120").debit.toFixed(2), "13.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "4500").debit.toFixed(2), "100.00");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("customer return does not reverse VAT for a VAT invoice that was never issued", async () => {
  const { client } = createComprehensiveHarness();
  client.salesInvoice.findFirst = async () => ({
    id: "vat-invoice-pending-001",
    documentType: "VAT_TAX_INVOICE",
    status: "ELECTRONIC_PENDING",
    billMedium: "ELECTRONIC",
    invoiceNumber: null,
    issueDate: null,
    providerStatus: "PENDING",
    vatAmount: "13.00",
    totalAmount: "113.00",
  });
  const journal = await postCustomerReturnAccounting({
    id: "return-vat-pending-001",
    orderId: "order-vat-pending-001",
    totalRefundAmount: 113,
    vatRefunded: 13,
    inspectedAt: new Date("2026-11-02T00:00:00.000Z"),
  }, { client });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "2120"), undefined);
  assert.equal(journal.lines.find((line) => line.account.accountCode === "4500").debit.toFixed(2), "113.00");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("customer refund payable is posted to the customer-liability control", async () => {
  const { client } = createComprehensiveHarness();
  const journal = await postCustomerReturnAccounting({
    id: "return-payable-2140",
    orderId: "order-payable-2140",
    totalRefundAmount: 3100,
    refundMethod: "PAYABLE",
    inspectedAt: new Date("2026-11-02T00:00:00.000Z"),
  }, { recordAsPayable: true, client });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "2140").credit.toFixed(2), "3100.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2110"), undefined);
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("NCM-funded return refund credits NCM COD receivable rather than Admin cash or payable", async () => {
  const { client } = createComprehensiveHarness();
  const journal = await postCustomerReturnAccounting({
    id: "return-ncm-funded-001",
    customerName: "Customer",
    totalRefundAmount: 1700,
    vatRefunded: 0,
    refundMethod: "NCM",
    inspectedAt: new Date("2026-11-04T10:00:00.000Z"),
  }, { recordAsPayable: false, client });

  const ncmReceivable = journal.lines.find((line) => line.account.accountCode === "1170");
  assert.equal(ncmReceivable.credit.toFixed(2), "1700.00");
  assert.equal(journal.lines.some((line) => ["1110", "1120", "2110"].includes(line.account.accountCode)), false);
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("NCM-funded return refund posts pickup-COD variance to receivable or suspense", async () => {
  const scenarios = [
    {
      id: "return-ncm-shortfall-001",
      totalRefundAmount: 1700,
      ncmReturnPickupCodCharge: "-1850.00",
      ncmReturnDropoffCodCharge: "1850.00",
      expectedReceivableDebit: "150.00",
      expectedReceivableCredit: "1850.00",
      expectedSuspenseCredit: null,
    },
    {
      id: "return-ncm-overpayment-001",
      totalRefundAmount: 2000,
      ncmReturnPickupCodCharge: "-1850.00",
      ncmReturnDropoffCodCharge: "100000.00",
      expectedReceivableDebit: null,
      expectedReceivableCredit: "1850.00",
      expectedSuspenseCredit: "150.00",
    },
    {
      id: "return-ncm-matched-001",
      totalRefundAmount: 1850,
      ncmReturnPickupCodCharge: "-1850.00",
      ncmReturnDropoffCodCharge: "500.00",
      expectedReceivableDebit: null,
      expectedReceivableCredit: "1850.00",
      expectedSuspenseCredit: null,
    },
  ];

  for (const scenario of scenarios) {
    const { client } = createComprehensiveHarness();
    const journal = await postCustomerReturnAccounting({
      ...scenario,
      vatRefunded: 0,
      refundMethod: "NCM",
      inspectedAt: new Date("2026-11-04T10:00:00.000Z"),
    }, { recordAsPayable: false, client });
    const receivableLines = journal.lines.filter((line) => line.account.accountCode === "1170");
    const suspense = journal.lines.find((line) => line.account.accountCode === "2185");

    const receivableDebit = receivableLines.reduce((total, line) => total.plus(line.debit), new Prisma.Decimal(0));
    const receivableCredit = receivableLines.reduce((total, line) => total.plus(line.credit), new Prisma.Decimal(0));
    assert.equal(receivableDebit.isZero() ? null : receivableDebit.toFixed(2), scenario.expectedReceivableDebit);
    assert.equal(receivableCredit.isZero() ? null : receivableCredit.toFixed(2), scenario.expectedReceivableCredit);
    assert.equal(suspense?.credit.toFixed(2) || null, scenario.expectedSuspenseCredit);
    assert.ok(journal.lines.filter((line) => ["1170", "2185"].includes(line.account.accountCode))
      .every((line) => line.accountingPartyId));
    assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
    const retry = await postCustomerReturnAccounting({
      ...scenario,
      vatRefunded: 0,
      refundMethod: "NCM",
      inspectedAt: new Date("2026-11-04T10:00:00.000Z"),
    }, { recordAsPayable: false, client });
    assert.equal(retry.id, journal.id);
  }
});

test("delivered sales use the VAT rate effective on the source order date", async () => {
  const { client, state } = createComprehensiveHarness();
  state.vatRateVersions.push({
    id: "vat-20",
    vatRate: new Prisma.Decimal("20.00"),
    effectiveFrom: new Date("2027-01-01T00:00:00.000Z"),
    effectiveUntil: null,
    status: "ACTIVE",
  });

  const journal = await postDeliveredOrderAccounting({
    id: "ord-vat-20",
    userId: "user-vat-20",
    amount: 1200,
    paymentMethod: "ONLINE_BANK",
    date: BigInt(Date.parse("2027-01-02T00:00:00.000Z")),
    items: [],
  }, { client });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "4100").credit.toFixed(2), "1000.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2120").credit.toFixed(2), "200.00");
});

test("self-delivered COD posts to distributor receivable and creates an idempotent AR document", async () => {
  const { client, state, parties } = createComprehensiveHarness();
  const order = {
    id: "ord-distributor-cod-001",
    userId: "user-cust-001",
    amount: 1500,
    deliveryCharge: 100,
    paymentMethod: "COD",
    collectionDistributorId: "dist-001",
    orderType: "ONLINE_STORE",
    items: [],
  };

  const first = await postDeliveredOrderAccounting(order, { client });
  const second = await postDeliveredOrderAccounting(order, { client });
  const receivableLine = first.lines.find((line) => line.account.accountCode === "1190");

  assert.equal(first.id, second.id);
  assert.equal(state.entries.length, 1);
  assert.equal(receivableLine.debit.toFixed(2), "1500.00");
  assert.equal(parties.get("DISTRIBUTOR:dist-001").displayName, "Distributor One");
  assert.equal(state.documents.length, 1);
  assert.equal(state.documents[0].idempotencyKey, "DISTRIBUTOR_COD_SALE:ord-distributor-cod-001");
  assert.equal(state.documents[0].originalAmount.toFixed(2), "1500.00");
  assert.equal(state.documents[0].side, "RECEIVABLE");
});

test("delivery attempts create separate idempotent invoices for one customer order", async () => {
  const { client, state } = createComprehensiveHarness();
  const invoiceUpsert = client.salesInvoice.upsert;
  const invoiceCreateInputs = [];
  client.salesInvoice.upsert = async (args) => {
    invoiceCreateInputs.push(args.create);
    return invoiceUpsert(args);
  };
  const order = {
    id: "order-partial-invoice",
    orderReference: "ORD-PARTIAL-INVOICE",
    userId: "user-cust-001",
    deliveryFee: 0,
    payment: false,
    paymentMethod: "COD",
    collectionDistributorId: "dist-001",
    orderType: "ONLINE_STORE",
    items: [],
  };
  const firstAttempt = {
    id: "attempt-partial-invoice-1",
    attemptNumber: 1,
  };
  const secondAttempt = {
    id: "attempt-partial-invoice-2",
    attemptNumber: 2,
  };
  const firstOrder = { ...order, amount: 60 };
  const secondOrder = { ...order, amount: 40 };

  const first = await postDeliveredOrderAccounting({
    order: firstOrder,
    fulfillmentAttempt: firstAttempt,
  }, { client });
  const replay = await postDeliveredOrderAccounting({
    order: firstOrder,
    fulfillmentAttempt: firstAttempt,
  }, { client });
  const second = await postDeliveredOrderAccounting({
    order: secondOrder,
    fulfillmentAttempt: secondAttempt,
  }, { client });

  assert.equal(first.id, replay.id);
  assert.notEqual(first.id, second.id);
  assert.equal(state.salesInvoices.length, 2);
  assert.deepEqual(
    state.salesInvoices.map((invoice) => invoice.idempotencyKey).sort(),
    [
      "SALES_INVOICE_ATTEMPT:attempt-partial-invoice-1",
      "SALES_INVOICE_ATTEMPT:attempt-partial-invoice-2",
    ],
  );
  assert.deepEqual(
    state.salesInvoices.map((invoice) => invoice.fulfillmentAttemptId).sort(),
    ["attempt-partial-invoice-1", "attempt-partial-invoice-2"],
  );
  assert.deepEqual(invoiceCreateInputs.map((data) => data.order), [
    { connect: { id: order.id } },
    { connect: { id: order.id } },
    { connect: { id: order.id } },
  ]);
  assert.deepEqual(invoiceCreateInputs.map((data) => data.fulfillmentAttempt?.connect?.id), [
    firstAttempt.id,
    firstAttempt.id,
    secondAttempt.id,
  ]);
});

test("distributor return inspection posts restock and defective loss at inspection once", async () => {
  const { client, state } = createComprehensiveHarness();
  const returnRecord = {
    id: "return-inventory-001",
    inspectedAt: new Date("2026-11-02T10:00:00.000Z"),
    items: [
      { condition: "RESTOCKABLE", unitCostPrice: "50.00", quantity: 2 },
      { condition: "DAMAGED", unitCostPrice: "80.00", quantity: 1 },
    ],
  };

  const first = await postDistributorReturnInventoryAccounting({ returnRecord, client });
  const replay = await postDistributorReturnInventoryAccounting({ returnRecord, client });

  assert.equal(first.id, replay.id);
  assert.equal(state.entries.length, 1);
  assert.equal(first.transactionDate.toISOString(), returnRecord.inspectedAt.toISOString());
  assert.equal(first.totalDebit.toFixed(2), "180.00");
  assert.equal(first.totalCredit.toFixed(2), "180.00");
  assert.deepEqual(
    first.lines.map(({ account, debit, credit }) => ({
      accountCode: account.accountCode,
      debit: debit.toFixed(2),
      credit: credit.toFixed(2),
    })),
    [
      { accountCode: "1140", debit: "100.00", credit: "0.00" },
      { accountCode: "5500", debit: "80.00", credit: "0.00" },
      { accountCode: "5100", debit: "0.00", credit: "180.00" },
    ],
  );
});

test("verified distributor-paid customer refund creates balanced GL and distributor AP", async () => {
  const { client, state } = createComprehensiveHarness();
  const journal = await postDistributorCustomerRefundAccounting({
    client,
    returnRecord: {
      id: "return-dist-001",
      distributorId: "dist-001",
      refundPayer: "DISTRIBUTOR",
      approvedRefundAmount: "900.00",
      vatRefunded: 103.54,
      completedAt: new Date("2026-10-01T10:00:00.000Z"),
      items: [
        { condition: "RESTOCKABLE", unitCostPrice: 50, quantity: 2 },
        { condition: "DAMAGED", unitCostPrice: 80, quantity: 1 },
      ],
    },
  });
  assert.equal(state.entries.length, 1);
  assert.equal(journal.lines.some(({ account }) => ["1140", "5100", "5500"].includes(account.accountCode)), false);
  assert.equal(journal.totalDebit.toFixed(2), "900.00");
  assert.equal(journal.totalCredit.toFixed(2), "900.00");

  test("customer return accounting posts on inspection date and includes cost even for a zero refund", async () => {
    const { client, state } = createComprehensiveHarness();
    const inspectionDate = new Date("2026-11-04T10:00:00.000Z");
    const journal = await postCustomerReturnAccounting({
      id: "return-zero-001",
      orderId: "order-old",
      customerName: "Customer",
      returnDate: new Date("2026-10-02T10:00:00.000Z"),
      inspectedAt: inspectionDate,
      totalRefundAmount: 0,
      vatRefunded: 0,
      restockedInventoryCost: 25,
    }, { recordAsPayable: true, client });

    assert.equal(journal.transactionDate.toISOString(), inspectionDate.toISOString());
    assert.equal(journal.totalDebit.toFixed(2), "25.00");
    assert.equal(journal.totalCredit.toFixed(2), "25.00");
    assert.equal(state.entries.length, 1);
  });

  test("NCM exchange upgrade posts NCM COD receivable and value-based VAT without a collection distributor", async () => {
    const { client, state } = createComprehensiveHarness();
    const exchangeRequest = {
      id: "exchange-upgrade-001",
      orderId: "order-exchange-001",
      deliveryRoute: "NCM",
      settlementDistributorId: null,
      ncmReplacementOrderId: 12345,
      items: [{ productId: "shirt", name: "Shirt", quantity: 1, unitPrice: 1500, unitCostPrice: 50 }],
      replacementItems: [{ productId: "jacket", name: "Jacket", quantity: 1, unitPrice: 2500, unitCostPrice: 80 }],
      originalTotalValue: new Prisma.Decimal("1500.00"),
      replacementTotalValue: new Prisma.Decimal("2500.00"),
    };
    client.order.findUnique = async () => ({ id: exchangeRequest.orderId, userId: "customer-1", date: BigInt(new Date("2026-09-01").getTime()) });
    client.user = { findUnique: async () => ({ name: "Customer One" }) };
    client.orderExchangeEvent = { findMany: async () => [] };
    client.distributorCashEvent = { updateMany: async () => ({ count: 0 }) };
    client.orderExchangeRequest = { update: async () => exchangeRequest };

    const journal = await postOrderExchangeAccounting({ exchangeRequest, client });
    const ncmReceivable = journal.lines.find((line) => line.account.accountCode === "1170");
    const revenue = journal.lines.find((line) => line.account.accountCode === "4100");
    const vat = journal.lines.find((line) => line.account.accountCode === "2120");

    assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
    assert.equal(ncmReceivable.debit.toFixed(2), "1000.00");
    assert.equal(revenue.credit.toFixed(2), "884.96");
    assert.equal(vat.credit.toFixed(2), "115.04");
    assert.equal(state.documents[0].side, "RECEIVABLE");
    assert.equal(state.documents[0].partyId, "party-1");
    assert.equal(state.documents[0].sourceType, "NCM_COD_SALE");
    assert.equal(state.documents[0].sourceId, "EXCHANGE-exchange-upgrade-001");
  });

  test("NCM replacement delivery recognizes COD receivable and clears it at exchange accounting", async () => {
    const { client, state } = createComprehensiveHarness();
    const exchangeRequest = {
      id: "exchange-cod-delivered-001",
      orderId: "order-exchange-cod-001",
      deliveryRoute: "NCM",
      priceDifference: new Prisma.Decimal("200.00"),
      priceDifferenceSettlement: "NCM_COD_COLLECTION",
      priceDifferenceCodAmount: new Prisma.Decimal("225.00"),
      customerExchangeCharge: new Prisma.Decimal("25.00"),
      replacementStatus: "DELIVERED",
      replacementDeliveredAt: new Date("2026-10-02T10:00:00.000Z"),
      ncmReplacementOrderId: 98765,
      items: [{ productId: "shirt", name: "Shirt", quantity: 1, unitPrice: 1500, unitCostPrice: 50 }],
      replacementItems: [{ productId: "jacket", name: "Jacket", quantity: 1, unitPrice: 1700, unitCostPrice: 80 }],
      originalTotalValue: new Prisma.Decimal("1500.00"),
      replacementTotalValue: new Prisma.Decimal("1700.00"),
    };
    client.order.findUnique = async () => ({
      id: exchangeRequest.orderId,
      userId: "customer-1",
      date: BigInt(new Date("2026-09-01").getTime()),
    });
    client.user = { findUnique: async () => ({ name: "Customer One" }) };
    client.orderExchangeEvent = { findMany: async () => [] };
    client.distributorCashEvent = { updateMany: async () => ({ count: 0 }) };
    client.orderExchangeRequest = { update: async () => exchangeRequest };

    const codJournal = await postNcmExchangeCodReceivable({
      exchangeRequest,
      transactionDate: exchangeRequest.replacementDeliveredAt,
      client,
    });
    const replay = await postNcmExchangeCodReceivable({
      exchangeRequest,
      transactionDate: exchangeRequest.replacementDeliveredAt,
      client,
    });
    const exchangeJournal = await postOrderExchangeAccounting({ exchangeRequest, client });

    assert.equal(codJournal.id, replay.id);
    assert.equal(state.entries.length, 2);
    assert.equal(codJournal.lines.find((line) => line.account.accountCode === "1170").debit.toFixed(2), "225.00");
    assert.equal(codJournal.lines.find((line) => line.account.accountCode === "2186").credit.toFixed(2), "225.00");
    assert.equal(exchangeJournal.lines.find((line) => line.account.accountCode === "2186").debit.toFixed(2), "225.00");
    assert.equal(exchangeJournal.lines.some((line) => line.account.accountCode === "1170" && line.debit.greaterThan(0)), false);
    assert.equal(exchangeJournal.lines.find((line) => line.account.accountCode === "4200").credit.toFixed(2), "22.12");
    assert.equal(exchangeJournal.lines.find((line) => line.account.accountCode === "2120").credit.toFixed(2), "25.89");
    assert.equal(state.documents.length, 1);
    assert.equal(state.documents[0].originalAmount.toFixed(2), "225.00");
    assert.equal(state.documents[0].sourceId, "EXCHANGE-exchange-cod-delivered-001");
  });

  test("NCM exchange accounting waives the uncollected upgrade difference", async () => {
    const { client, state } = createComprehensiveHarness();
    const invoiceMutations = [];
    client.salesInvoice.findUnique = async () => ({ id: "original-invoice-1", status: "PAPER_ISSUED" });
    client.salesInvoice.update = async (args) => invoiceMutations.push({ model: "invoice", ...args });
    client.salesInvoiceAdjustment = {
      upsert: async (args) => invoiceMutations.push({ model: "adjustment", ...args }),
    };
    client.orderAssignment = {
      findUnique: async () => ({ id: "assignment-1", paperBillNumber: "VAT-0010" }),
      update: async (args) => invoiceMutations.push({ model: "assignment", ...args }),
    };
    const exchangeRequest = {
      id: "exchange-cod-partial-001",
      orderId: "order-exchange-cod-partial-001",
      deliveryRoute: "NCM",
      priceDifference: new Prisma.Decimal("200.00"),
      priceDifferenceSettlement: "NCM_COD_COLLECTION",
      priceDifferenceCodAmount: new Prisma.Decimal("50.00"),
      replacementStatus: "DELIVERED",
      replacementDeliveredAt: new Date("2026-10-02T10:00:00.000Z"),
      ncmReplacementOrderId: 98766,
      items: [{ productId: "shirt", name: "Shirt", quantity: 1, unitPrice: 1500, unitCostPrice: 50 }],
      replacementItems: [{ productId: "jacket", name: "Jacket", quantity: 1, unitPrice: 1700, unitCostPrice: 80 }],
      originalTotalValue: new Prisma.Decimal("1500.00"),
      replacementTotalValue: new Prisma.Decimal("1700.00"),
    };
    client.order.findUnique = async () => ({
      id: exchangeRequest.orderId,
      userId: "customer-1",
      date: BigInt(new Date("2026-09-01").getTime()),
    });
    client.user = { findUnique: async () => ({ name: "Customer One" }) };
    client.orderExchangeEvent = { findMany: async () => [] };
    client.distributorCashEvent = { updateMany: async () => ({ count: 0 }) };
    client.orderExchangeRequest = { update: async () => exchangeRequest };

    const codJournal = await postNcmExchangeCodReceivable({
      exchangeRequest,
      transactionDate: exchangeRequest.replacementDeliveredAt,
      client,
    });
    const exchangeJournal = await postOrderExchangeAccounting({ exchangeRequest, client });

    assert.equal(codJournal.lines.find((line) => line.account.accountCode === "1170").debit.toFixed(2), "50.00");
    assert.equal(exchangeJournal.lines.find((line) => line.account.accountCode === "2186").debit.toFixed(2), "50.00");
    assert.equal(state.documents[0].originalAmount.toFixed(2), "50.00");
    assert.equal(exchangeJournal.totalDebit.toFixed(2), exchangeJournal.totalCredit.toFixed(2));
    assert.deepEqual(invoiceMutations, []);
  });

  test("zero NCM exchange COD waives the full upgrade without creating a settlement receivable", async () => {
    const { client, state } = createComprehensiveHarness();
    const exchangeRequest = {
      id: "exchange-cod-zero-001",
      orderId: "order-exchange-cod-zero-001",
      deliveryRoute: "NCM",
      priceDifference: new Prisma.Decimal("200.00"),
      priceDifferenceSettlement: "NCM_COD_COLLECTION",
      priceDifferenceCodAmount: new Prisma.Decimal("0.00"),
      replacementStatus: "DELIVERED",
      replacementDeliveredAt: new Date("2026-10-02T10:00:00.000Z"),
      ncmReplacementOrderId: 98767,
      items: [{ productId: "shirt", name: "Shirt", quantity: 1, unitPrice: 1500, unitCostPrice: 50 }],
      replacementItems: [{ productId: "jacket", name: "Jacket", quantity: 1, unitPrice: 1700, unitCostPrice: 80 }],
      originalTotalValue: new Prisma.Decimal("1500.00"),
      replacementTotalValue: new Prisma.Decimal("1700.00"),
    };
    client.order.findUnique = async () => ({
      id: exchangeRequest.orderId,
      userId: "customer-1",
      date: BigInt(new Date("2026-09-01").getTime()),
    });
    client.user = { findUnique: async () => ({ name: "Customer One" }) };
    client.orderExchangeEvent = { findMany: async () => [] };
    client.distributorCashEvent = { updateMany: async () => ({ count: 0 }) };
    client.orderExchangeRequest = { update: async () => exchangeRequest };

    assert.equal(await postNcmExchangeCodReceivable({ exchangeRequest, client }), null);
    const exchangeJournal = await postOrderExchangeAccounting({ exchangeRequest, client });

    assert.equal(exchangeJournal.totalDebit.toFixed(2), exchangeJournal.totalCredit.toFixed(2));
    assert.equal(exchangeJournal.lines.some((line) => line.account.accountCode === "4100"), false);
    assert.equal(exchangeJournal.lines.some((line) => line.account.accountCode === "1170"), false);
    assert.equal(state.documents.length, 0);
    assert.equal(state.entries.length, 1);
  });

  test("zero NCM COD allocates waived settlement across a downgrade and exchange charge", async () => {
    const { client, state } = createComprehensiveHarness();
    const exchangeRequest = {
      id: "exchange-cod-downgrade-zero-001",
      orderId: "order-exchange-cod-downgrade-zero-001",
      deliveryRoute: "NCM",
      priceDifference: new Prisma.Decimal("-50.00"),
      customerExchangeCharge: new Prisma.Decimal("100.00"),
      priceDifferenceSettlement: "NCM_COD_COLLECTION",
      priceDifferenceCodAmount: new Prisma.Decimal("0.00"),
      replacementStatus: "DELIVERED",
      replacementDeliveredAt: new Date("2026-10-02T10:00:00.000Z"),
      ncmReplacementOrderId: 98768,
      items: [{ productId: "jacket", name: "Jacket", quantity: 1, unitPrice: 1500, unitCostPrice: 80 }],
      replacementItems: [{ productId: "shirt", name: "Shirt", quantity: 1, unitPrice: 1450, unitCostPrice: 50 }],
      originalTotalValue: new Prisma.Decimal("1500.00"),
      replacementTotalValue: new Prisma.Decimal("1450.00"),
    };
    client.order.findUnique = async () => ({
      id: exchangeRequest.orderId,
      userId: "customer-1",
      date: BigInt(new Date("2026-09-01").getTime()),
    });
    client.user = { findUnique: async () => ({ name: "Customer One" }) };
    client.orderExchangeEvent = { findMany: async () => [] };
    client.distributorCashEvent = { updateMany: async () => ({ count: 0 }) };
    client.orderExchangeRequest = { update: async () => exchangeRequest };

    const exchangeJournal = await postOrderExchangeAccounting({ exchangeRequest, client });

    assert.equal(exchangeJournal.totalDebit.toFixed(2), exchangeJournal.totalCredit.toFixed(2));
    assert.equal(exchangeJournal.lines.some((line) => line.account.accountCode === "1170"), false);
    assert.equal(state.documents.length, 0);
    assert.equal(state.entries.length, 1);
  });

  test("NCM exchange downgrade creates a distributor refund payable", async () => {
    const { client, state } = createComprehensiveHarness();
    let exchangeUpdate;
    const exchangeRequest = {
      id: "exchange-downgrade-001",
      orderId: "order-exchange-002",
      deliveryRoute: "NCM",
      settlementDistributorId: "dist-001",
      items: [{ productId: "jacket", name: "Jacket", quantity: 1, unitPrice: 2500, unitCostPrice: 80 }],
      replacementItems: [{ productId: "hoodie", name: "Hoodie", quantity: 1, unitPrice: 2000, unitCostPrice: 60 }],
      originalTotalValue: new Prisma.Decimal("2500.00"),
      replacementTotalValue: new Prisma.Decimal("2000.00"),
    };
    client.order.findUnique = async () => ({ id: exchangeRequest.orderId, userId: "customer-1", date: BigInt(new Date("2026-09-01").getTime()) });
    client.user = { findUnique: async () => ({ name: "Customer One" }) };
    client.orderExchangeEvent = { findMany: async () => [] };
    client.distributorCashEvent = { updateMany: async () => ({ count: 0 }) };
    client.orderExchangeRequest = {
      update: async ({ data }) => {
        exchangeUpdate = data;
        return { ...exchangeRequest, ...data };
      },
    };

    const journal = await postOrderExchangeAccounting({ exchangeRequest, client });
    const distributorPayable = journal.lines.find((line) => line.account.accountCode === "2190");

    assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
    assert.equal(distributorPayable.credit.toFixed(2), "500.00");
    assert.equal(state.documents[0].side, "PAYABLE");
    assert.equal(state.documents[0].sourceType, "DISTRIBUTOR_CUSTOMER_REFUND");
    assert.equal(exchangeUpdate.taxCreditNoteNumber, undefined);
  });

  test("exchange accounting preserves mixed inspection conditions for the same variant", async () => {
    const { client } = createComprehensiveHarness();
    const inspectedItems = [
      { productId: "jacket", name: "Jacket", size: "M", color: "Black", quantity: 1, unitPrice: 2500, unitCostPrice: 80, condition: "GOOD" },
      { productId: "jacket", name: "Jacket", size: "M", color: "Black", quantity: 1, unitPrice: 2500, unitCostPrice: 80, condition: "DAMAGED" },
    ];
    const exchangeRequest = {
      id: "exchange-mixed-inspection-001",
      orderId: "order-exchange-mixed-001",
      deliveryRoute: "NCM",
      settlementDistributorId: "dist-001",
      items: inspectedItems,
      replacementItems: [{ productId: "hoodie", name: "Hoodie", quantity: 2, unitPrice: 2000, unitCostPrice: 60 }],
      originalTotalValue: new Prisma.Decimal("5000.00"),
      replacementTotalValue: new Prisma.Decimal("4000.00"),
    };
    client.order.findUnique = async () => ({
      id: exchangeRequest.orderId,
      userId: "customer-1",
      date: BigInt(new Date("2026-09-01").getTime()),
    });
    client.user = { findUnique: async () => ({ name: "Customer One" }) };
    client.orderExchangeEvent = {
      findMany: async () => [{ metadata: { inspectedItems } }],
    };
    client.distributorCashEvent = { updateMany: async () => ({ count: 0 }) };
    client.orderExchangeRequest = { update: async () => exchangeRequest };

    const journal = await postOrderExchangeAccounting({ exchangeRequest, client });
    const scrapLoss = journal.lines.find((line) => line.account.accountCode === "5500");
    const inventoryRestock = journal.lines.find((line) => line.account.accountCode === "1140");

    assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
    assert.equal(scrapLoss.debit.toFixed(2), "80.00");
    assert.equal(inventoryRestock.debit.toFixed(2), "80.00");
  });
  assert.equal(journal.totalDebit.toFixed(2), "900.00");
  assert.equal(journal.totalCredit.toFixed(2), "900.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2190").credit.toFixed(2), "900.00");
  assert.equal(journal.lines.some((line) => ["1140", "5100", "5500"].includes(line.account.accountCode)), false);
  assert.equal(state.documents.length, 1);
  assert.equal(state.documents[0].side, "PAYABLE");
  assert.equal(state.documents[0].originalAmount.toFixed(2), "900.00");
});

test("delivery accounting resolves historical production recognition and posts legacy overhead separately", async () => {
  const { client, state } = createComprehensiveHarness();
  state.costLayers.push({
    id: "layer-legacy-recognized",
    manufacturerId: "mfg-001",
    unitVatAmount: new Prisma.Decimal("0.00"),
    vatInvoiceVerified: false,
    manufacturerPayableRecognizedAtProduction: true,
  });
  const order = {
    id: "ord-production-005",
    userId: "user-cust-005",
    amount: 226,
    paymentMethod: "ONLINE_BANK",
    orderType: "ONLINE_STORE",
    manufacturerId: "mfg-001",
    items: [{
      productId: "prod-001",
      quantity: 2,
      productionCostAllocations: [{
        quantity: 2,
        costLayerId: "layer-legacy-recognized",
        unitCogs: "100.00",
        unitDeliveryCost: "10.00",
      }],
      legacyCostQuantity: 0,
    }],
  };

  const journal = await postDeliveredOrderAccounting(order, { client });
  const cogsLine = journal.lines.find((line) => line.account.accountCode === "5100");
  const inventoryLine = journal.lines.find((line) => line.account.accountCode === "1140");

  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
  assert.equal(cogsLine.debit.toFixed(2), "200.00");
  assert.equal(inventoryLine.credit.toFixed(2), "200.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2160").credit.toFixed(2), "20.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "6430").debit.toFixed(2), "20.00");
});

test("delivery recognizes new production-layer COGS, verified input VAT, and payable exactly once", async () => {
  const { client, state } = createComprehensiveHarness();
  const order = {
    id: "ord-production-new-verified-005",
    userId: "user-production-new-005",
    amount: 452,
    paymentMethod: "ONLINE_BANK",
    items: [{
      quantity: 2,
      legacyCostQuantity: 0,
      productionCostAllocations: [{
        costLayerId: "layer-new-verified",
        quantity: 2,
        manufacturerId: "mfg-001",
        manufacturerPayableRecognizedAtProduction: false,
        unitCogs: "100.00",
        unitVatAmount: "13.00",
        vatInvoiceVerified: true,
        inputVatRecoverable: true,
      }],
    }],
  };

  const first = await postDeliveredOrderAccounting(order, { client });
  const second = await postDeliveredOrderAccounting(order, { client });

  assert.equal(first.id, second.id);
  assert.equal(state.entries.length, 1);
  assert.equal(state.documents.length, 2);
  assert.equal(state.documents.find((document) => document.side === "RECEIVABLE").originalAmount.toFixed(2), "452.00");
  assert.equal(state.documents.find((document) => document.side === "PAYABLE").originalAmount.toFixed(2), "226.00");
  assert.equal(first.lines.find((line) => line.account.accountCode === "5100").debit.toFixed(2), "200.00");
  assert.equal(first.lines.find((line) => line.account.accountCode === "1150").debit.toFixed(2), "26.00");
  assert.equal(first.lines.find((line) => line.account.accountCode === "2160").credit.toFixed(2), "226.00");
  assert.equal(first.lines.some((line) => line.account.accountCode === "1140"), false);
  assert.equal(first.totalDebit.toFixed(2), first.totalCredit.toFixed(2));
});

test("delivery capitalizes verified supplier VAT acquired while PAN-only", async () => {
  const { client } = createComprehensiveHarness();
  client.taxRegistrationVersion.findFirst = async () => null;
  const journal = await postDeliveredOrderAccounting({
    id: "ord-production-pan-only-006",
    userId: "user-production-pan-006",
    amount: 226,
    paymentMethod: "ONLINE_BANK",
    items: [{
      quantity: 2,
      legacyCostQuantity: 0,
      productionCostAllocations: [{
        costLayerId: "layer-pan-only",
        quantity: 2,
        manufacturerId: "mfg-001",
        manufacturerPayableRecognizedAtProduction: false,
        unitCogs: "100.00",
        unitVatAmount: "13.00",
        vatInvoiceVerified: true,
        inputVatRecoverable: false,
      }],
    }],
  }, { client });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "5100").debit.toFixed(2), "226.00");
  assert.equal(journal.lines.some((line) => line.account.accountCode === "1150"), false);
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2160").credit.toFixed(2), "226.00");
});

test("new manufacturer production layers flow through distributor delivery into P&L COGS", async () => {
  const { client } = createComprehensiveHarness();
  const fulfillmentMovements = [];
  const balance = { id: "balance-1", locationId: "dist-location-1", quantityOnHand: 2, reservedQuantity: 2 };
  client.inventorySku = {
    findUnique: async () => ({ id: "sku-1", productId: "prod-new-mfg", isActive: true }),
  };
  client.inventoryBalance = {
    findMany: async ({ where }) => (where.location?.distributorId
      ? [{ ...balance }]
      : []),
    upsert: async () => balance,
    findUnique: async () => balance,
    updateMany: async ({ data }) => {
      if (data.quantityOnHand?.decrement) balance.quantityOnHand -= data.quantityOnHand.decrement;
      if (data.reservedQuantity?.decrement) balance.reservedQuantity -= data.reservedQuantity.decrement;
      return { count: 1 };
    },
  };
  client.inventoryLedgerEntry = {
    findUnique: async () => null,
    findMany: async ({ where }) => {
      if (where.referenceType === "ORDER") return [];
      return [
        {
          destinationLocationId: "dist-location-1",
          sourceLocationId: null,
          quantity: 1,
          productionCostLayerId: "layer-a",
          productionCostLayer: {
            id: "layer-a",
            manufacturerId: "mfg-001",
            unitCogs: "100.00",
            unitVatAmount: "0.00",
            vatInvoiceVerified: false,
            manufacturerPayableRecognizedAtProduction: false,
            unitDeliveryCost: "10.00",
            createdAt: new Date("2026-01-01T00:00:00Z"),
          },
        },
        {
          destinationLocationId: "dist-location-1",
          sourceLocationId: null,
          quantity: 1,
          productionCostLayerId: "layer-b",
          productionCostLayer: {
            id: "layer-b",
            manufacturerId: "mfg-001",
            unitCogs: "125.00",
            unitVatAmount: "0.00",
            vatInvoiceVerified: false,
            manufacturerPayableRecognizedAtProduction: false,
            unitDeliveryCost: "15.00",
            createdAt: new Date("2026-02-01T00:00:00Z"),
          },
        },
      ];
    },
    create: async ({ data }) => {
      const entry = { id: `fulfillment-${fulfillmentMovements.length + 1}`, createdAt: new Date(), ...data };
      fulfillmentMovements.push(entry);
      return entry;
    },
    update: async ({ where, data }) => {
      const entry = fulfillmentMovements.find((movement) => movement.id === where.id);
      Object.assign(entry, data);
      return entry;
    },
  };
  client.inventoryLocation = {
    findMany: async ({ where }) => where.id.in.map((id) => ({ id, kind: "DISTRIBUTOR" })),
  };
  client.inventoryUnit = { findMany: async () => [] };
  client.inventoryUnitMovement = { createMany: async () => ({ count: 0 }) };
  client.inventoryUnitSale = { createMany: async () => ({ count: 0 }) };
  client.product = {
    findUnique: async () => ({ id: "prod-new-mfg", variants: [] }),
    update: async ({ data }) => data,
  };
  const inventoryConsumption = await consumeDistributorOrderInventory({
    tx: client,
    orderId: "ord-distributor-new-mfg-006",
    distributorId: "dist-1",
    assignmentId: "assignment-1",
    actorId: "account-1",
    items: [{ productId: "prod-new-mfg", size: "M", color: "Black", quantity: 2 }],
  });
  assert.deepEqual(fulfillmentMovements.map((movement) => movement.productionCostLayerId), ["layer-a", "layer-b"]);

  const journal = await postDeliveredOrderAccounting({
    id: "ord-distributor-new-mfg-006",
    userId: "user-cust-006",
    amount: 452,
    paymentMethod: "ONLINE_BANK",
    orderType: "ONLINE_STORE",
    items: inventoryConsumption.accountingItems,
  }, { client });

  const cogsLine = journal.lines.find((line) => line.account.accountCode === "5100");
  const inventoryLine = journal.lines.find((line) => line.account.accountCode === "1140");
  const payableLine = journal.lines.find((line) => line.account.accountCode === "2160");
  const overheadLine = journal.lines.find((line) => line.account.accountCode === "6430");
  assert.equal(cogsLine.debit.toFixed(2), "225.00");
  assert.equal(inventoryLine, undefined);
  assert.equal(overheadLine.debit.toFixed(2), "25.00");
  assert.equal(payableLine.credit.toFixed(2), "250.00");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("financial statement excludes legacy per-order batch overhead but keeps carrier charges", () => {
  assert.equal(isLegacyPerOrderDeliveryExpenseEntry({
    accountCode: "6430",
    sourceType: "DELIVERY_SALE",
  }), true);
  assert.equal(isLegacyPerOrderDeliveryExpenseEntry({
    accountCode: "6430",
    sourceType: "DELIVERY_RETURN",
  }), true);
  assert.equal(isLegacyPerOrderDeliveryExpenseEntry({
    accountCode: "6430",
    sourceType: "MANUFACTURER_LOGISTICS",
  }), false);
  assert.equal(isLegacyPerOrderDeliveryExpenseEntry({
    accountCode: "6430",
    sourceType: "NCM_SETTLEMENT",
  }), false);
  assert.equal(isLegacyPerOrderDeliveryExpenseEntry({
    accountCode: "5100",
    sourceType: "DELIVERY_SALE",
  }), false);
});

test("unpaid direct manufacturer COD sale recognizes customer receivable with a linked invoice, not NCM COD", async () => {
  const { client, state } = createComprehensiveHarness();

  const mockOrder = {
    id: "ord-direct-002",
    userId: "user-cust-002",
    customerName: "Ram Bahadur",
    amount: 11300,
    deliveryCharge: 0,
    paymentMethod: "COD",
    payment: false,
    orderType: "DIRECT_MANUFACTURER",
    directOrderType: "PHONE_ORDER",
    manufacturerId: "mfg-001",
    items: [
      {
        productId: "prod-001",
        quantity: 2,
        agreedUnitCogsVatInclusiveAtAcceptance: "3000.00", // Gross COGS = 6000
      },
    ],
  };

  const journal = await postDeliveredOrderAccounting(mockOrder, { client });

  assert.ok(journal);
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));

  const receivableLine = journal.lines.find((l) => l.account.accountCode === "1130");
  const mfgApLines = journal.lines.filter((l) => l.account.accountCode === "2160");

  assert.equal(receivableLine.debit.toFixed(2), "11300.00");
  assert.equal(journal.lines.some((line) => line.account.accountCode === "1170"), false);
  const receivableDocument = state.documents.find((document) =>
    document.sourceType === "DIRECT_ORDER_RECEIVABLE" && document.sourceId === mockOrder.id,
  );
  assert.ok(receivableDocument);
  assert.equal(receivableDocument.originalAmount.toFixed(2), "11300.00");
  assert.equal(receivableDocument.remainingAmount.toFixed(2), "11300.00");
  const totalMfgApCredit = mfgApLines.reduce((acc, l) => acc.plus(l.credit), new Prisma.Decimal(0));
  assert.equal(totalMfgApCredit.toFixed(2), "6000.00");
  assert.equal(journal.lines.some((line) => line.account.accountCode === "6410"), false);
});

test("unpaid direct distributor hub sales recognize distributor receivable and cost-layer COGS", async () => {
  const { client, state } = createComprehensiveHarness();
  const deliveredAt = new Date("2026-12-21T08:30:00.000Z");
  client.orderAssignment = {
    findUnique: async () => ({ deliveredAt }),
  };
  const invoiceUpsert = client.salesInvoice.upsert;
  let invoiceCreate = null;
  client.salesInvoice.upsert = async (args) => {
    invoiceCreate = args.create;
    return invoiceUpsert(args);
  };
  const journal = await postDeliveredOrderAccounting({
    id: "ord-distributor-direct-001",
    userId: "user-direct-001",
    distributorId: "dist-direct-001",
    amount: 2260,
    payment: false,
    paymentMethod: "CASH",
    orderType: "DIRECT_DISTRIBUTOR",
    directOrderType: "HUB_VISIT",
    items: [{
      productId: "prod-direct-001",
      quantity: 2,
      legacyCostQuantity: 0,
      productionCostAllocations: [{
        quantity: 2,
        costLayerId: "layer-direct-001",
        manufacturerId: "mfg-001",
        manufacturerPayableRecognizedAtProduction: true,
        unitCogs: "500.00",
        unitVatAmount: "0.00",
        vatInvoiceVerified: false,
        unitDeliveryCost: "12.00",
      }],
    }],
  }, { client });

  const receivableLine = journal.lines.find((line) => line.account.accountCode === "1190");
  const cogsLine = journal.lines.find((line) => line.account.accountCode === "5100");
  const inventoryLine = journal.lines.find((line) => line.account.accountCode === "1140");
  const revenueLine = journal.lines.find((line) => line.account.accountCode === "4100");
  const vatLine = journal.lines.find((line) => line.account.accountCode === "2120");
  assert.equal(receivableLine.debit.toFixed(2), "2260.00");
  assert.equal(receivableLine.customerId, null);
  assert.equal(state.documents.some((document) =>
    document.sourceType === "DISTRIBUTOR_HUB_SALE" &&
    document.sourceId === "ord-distributor-direct-001" &&
    document.side === "RECEIVABLE" &&
    document.partyId === receivableLine.accountingPartyId
  ), true);
  assert.equal(state.documents.some((document) =>
    document.sourceType === "DIRECT_ORDER_RECEIVABLE" &&
    document.sourceId === "ord-distributor-direct-001"
  ), false);
  assert.equal(journal.lines.some((line) => line.account.accountCode === "1120"), false);
  assert.equal(cogsLine.debit.toFixed(2), "1000.00");
  assert.equal(inventoryLine.credit.toFixed(2), "1000.00");
  assert.equal(revenueLine.credit.toFixed(2), "2000.00");
  assert.equal(vatLine.credit.toFixed(2), "260.00");
  assert.equal(state.salesInvoices[0].vatRate.toFixed(2), "13.00");
  assert.deepEqual(invoiceCreate.order, { connect: { id: "ord-distributor-direct-001" } });
  assert.equal(invoiceCreate.orderId, undefined);
  assert.equal(invoiceCreate.taxPoint.toISOString(), deliveredAt.toISOString());
  assert.equal(state.salesInvoices[0].taxableAmount.toFixed(2), "2000.00");
  assert.equal(state.salesInvoices[0].vatAmount.toFixed(2), "260.00");
  assert.equal(state.salesInvoices[0].totalAmount.toFixed(2), "2260.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "6430").debit.toFixed(2), "24.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2160").credit.toFixed(2), "24.00");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("delivered-sale invoice failures carry safe Prisma operation diagnostics", async () => {
  const { client } = createComprehensiveHarness();
  const validationError = new Error("Argument `order` is missing.");
  validationError.name = "PrismaClientValidationError";
  client.salesInvoice.upsert = async () => {
    throw validationError;
  };

  await assert.rejects(
    postDeliveredOrderAccounting({
      id: "ord-distributor-direct-diagnostic",
      userId: "user-direct-diagnostic",
      distributorId: "dist-direct-diagnostic",
      amount: 2260,
      payment: false,
      paymentMethod: "CASH",
      orderType: "DIRECT_DISTRIBUTOR",
      directOrderType: "HUB_VISIT",
      items: [{
        productId: "prod-direct-diagnostic",
        quantity: 1,
        legacyCostQuantity: 0,
        productionCostAllocations: [{
          quantity: 1,
          costLayerId: "layer-direct-diagnostic",
          manufacturerId: "mfg-001",
          manufacturerPayableRecognizedAtProduction: true,
          unitCogs: "500.00",
          unitVatAmount: "0.00",
          vatInvoiceVerified: false,
          unitDeliveryCost: "0.00",
        }],
      }],
    }, { client }),
    (error) => {
      assert.equal(error, validationError);
      assert.equal(error.accountingDiagnostic.operation, "salesInvoice.upsert");
      assert.equal(error.accountingDiagnostic.model, "SalesInvoice");
      assert.equal(error.accountingDiagnostic.relationConnects.order, true);
      assert.equal(error.accountingDiagnostic.relationConnects.fulfillmentAttempt, false);
      assert.deepEqual(error.accountingDiagnostic.unknownCreateFields, []);
      assert.ok(error.accountingDiagnostic.generatedModelFields.includes("taxTreatment"));
      assert.ok(error.accountingDiagnostic.createFields.includes("order"));
      assert.ok(error.accountingDiagnostic.createFields.includes("buyerSnapshot"));
      return true;
    },
  );
});

test("accepted hub-sale return credits distributor receivable and reverses sales VAT", async () => {
  const { client, state } = createComprehensiveHarness();
  client.salesInvoice.findFirst = async () => ({
    id: "hub-vat-invoice-001",
    documentType: "VAT_TAX_INVOICE",
    status: "PAPER_ISSUED",
    billMedium: "PHYSICAL",
    invoiceNumber: "HUB-VAT-001",
    issueDate: new Date("2026-01-01T00:00:00.000Z"),
    providerStatus: "NOT_CONFIGURED",
    vatAmount: "130.00",
    totalAmount: "1130.00",
  });
  client.order.findUnique = async () => ({
    id: "ord-hub-return-001",
    orderType: "DIRECT_DISTRIBUTOR",
    directOrderType: "HUB_VISIT",
    distributorId: "dist-hub-return-001",
  });

  const result = await postDistributorHubSaleReturnAccounting({
    returnRecord: {
      id: "return-hub-001",
      orderId: "ord-hub-return-001",
      distributorId: "dist-hub-return-001",
      approvedRefundAmount: "1130.00",
      vatRefunded: "130.00",
      inspectedAt: new Date("2026-01-02T00:00:00.000Z"),
    },
    client,
  });

  assert.equal(result.journalEntry.totalDebit.toFixed(2), "1130.00");
  assert.equal(result.journalEntry.totalCredit.toFixed(2), "1130.00");
  assert.equal(result.journalEntry.lines.find((line) => line.account.accountCode === "4500").debit.toFixed(2), "1000.00");
  assert.equal(result.journalEntry.lines.find((line) => line.account.accountCode === "2120").debit.toFixed(2), "130.00");
  assert.equal(result.journalEntry.lines.find((line) => line.account.accountCode === "1190").credit.toFixed(2), "1130.00");
  assert.equal(state.documents.some((document) =>
    document.documentType === "CREDIT_NOTE" &&
    document.sourceType === "DISTRIBUTOR_HUB_SALE_RETURN" &&
    document.side === "RECEIVABLE" &&
    document.originalAmount.toFixed(2) === "1130.00"
  ), true);
});

test("Admin Hub cost layers stay unassigned to a legacy manufacturer on distributor sale", async () => {
  const { client, state } = createComprehensiveHarness();
  state.costLayers.push({
    id: "admin-hub-layer-001",
    manufacturerId: null,
    unitVatAmount: "0.00",
    vatInvoiceVerified: false,
    inputVatRecoverable: false,
    manufacturerPayableRecognizedAtProduction: true,
  });
  client.manufacturer.findUnique = async () => {
    throw new Error("Admin Hub goods must not require a manufacturer lookup.");
  };

  const journal = await postDeliveredOrderAccounting({
    id: "ord-admin-hub-goods-001",
    userId: "user-admin-hub-001",
    manufacturerId: "legacy-mfg-001",
    distributorId: "dist-1",
    amount: 1130,
    payment: false,
    paymentMethod: "CASH",
    orderType: "DIRECT_DISTRIBUTOR",
    directOrderType: "HUB_VISIT",
    items: [{
      productId: "prod-admin-hub-001",
      quantity: 1,
      legacyCostQuantity: 0,
      productionCostAllocations: [{
        quantity: 1,
        costLayerId: "admin-hub-layer-001",
        unitCogs: "125.00",
        unitDeliveryCost: "0.00",
      }],
    }],
  }, { client });

  const cogsLine = journal.lines.find((line) => line.account.accountCode === "5100");
  const inventoryLine = journal.lines.find((line) => line.account.accountCode === "1140");
  assert.equal(cogsLine.debit.toFixed(2), "125.00");
  assert.equal(cogsLine.accountingPartyId, null);
  assert.equal(inventoryLine.credit.toFixed(2), "125.00");
  assert.equal(journal.lines.some((line) => line.account.accountCode === "2160"), false);
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("unpaid direct distributor phone sales post to distributor receivables for net settlement", async () => {
  const { client, state } = createComprehensiveHarness();
  const journal = await postDeliveredOrderAccounting({
    id: "ord-distributor-phone-002",
    userId: "user-direct-002",
    distributorId: "dist-direct-002",
    amount: 1130,
    payment: false,
    paymentMethod: "CASH",
    orderType: "DIRECT_DISTRIBUTOR",
    directOrderType: "PHONE_ORDER",
    items: [{
      productId: "legacy-product-002",
      quantity: 2,
      productionCostAllocations: [],
      legacyCostQuantity: 2,
      costPrice: "300.00",
    }],
  }, { client });

  const receivableLine = journal.lines.find((line) => line.account.accountCode === "1190");
  assert.equal(receivableLine.debit.toFixed(2), "1130.00");
  assert.equal(receivableLine.customerId, null);
  assert.ok(receivableLine.accountingPartyId);
  assert.equal(journal.lines.some((line) => line.account.accountCode === "1110"), false);
  assert.equal(journal.lines.some((line) => line.account.accountCode === "1120"), false);
  assert.equal(journal.lines.find((line) => line.account.accountCode === "5100").debit.toFixed(2), "600.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1140").credit.toFixed(2), "600.00");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
  assert.equal(state.documents.some((document) =>
    document.sourceType === "DISTRIBUTOR_HUB_SALE" &&
    document.sourceId === "ord-distributor-phone-002" &&
    document.partyId === receivableLine.accountingPartyId
  ), true);
  assert.equal(state.documents.some((document) =>
    document.sourceType === "DIRECT_ORDER_RECEIVABLE" &&
    document.sourceId === "ord-distributor-phone-002"
  ), false);
});

test("direct distributor sales fail closed when consumed legacy inventory has no auditable COGS", async () => {
  const { client } = createComprehensiveHarness();
  await assert.rejects(
    postDeliveredOrderAccounting({
      id: "ord-distributor-unpriced-001",
      userId: "user-direct-unpriced-001",
      amount: 1130,
      payment: false,
      paymentMethod: "CASH",
      orderType: "DIRECT_DISTRIBUTOR",
      directOrderType: "HUB_VISIT",
      items: [{
        productId: "legacy-product-unpriced",
        quantity: 1,
        productionCostAllocations: [],
        legacyCostQuantity: 1,
      }],
    }, { client }),
    { code: "DELIVERED_SALE_COST_INVALID" },
  );
});

test("unpaid non-COD Admin direct sales post to customer receivables instead of bank", async () => {
  const { client } = createComprehensiveHarness();
  const journal = await postDeliveredOrderAccounting({
    id: "ord-admin-direct-unpaid-001",
    userId: "user-admin-direct-001",
    amount: 1130,
    payment: false,
    paymentMethod: "QR_PAYMENT",
    orderType: "ADMIN_DIRECT",
    items: [{
      productId: "admin-direct-product-001",
      quantity: 1,
      agreedUnitCogsVatInclusiveAtAcceptance: "0",
    }],
  }, { client });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "1130").debit.toFixed(2), "1130.00");
  assert.equal(journal.lines.some((line) => line.account.accountCode === "1120"), false);
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("manual Other Income posts to income instead of Accounts Receivable", async () => {
  const { client, state } = createComprehensiveHarness();
  const entry = await postDirectIncomeAccounting({
    incomeId: "income-other-001",
    category: "OTHER",
    title: "Approved other receipt",
    amount: "250.75",
    depositAccountCode: "1180",
    payerName: "Verified source",
    client,
  });

  assert.equal(entry.sourceType, "DIRECT_INCOME");
  assert.equal(entry.idempotencyKey, "DIRECT_INCOME:income-other-001");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "1180").debit.toFixed(2), "250.75");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "8100").credit.toFixed(2), "250.75");
  assert.equal(entry.lines.some((line) => line.account.accountCode === "1130"), false);
  assert.equal(entry.totalDebit.toFixed(2), entry.totalCredit.toFixed(2));
  assert.equal(state.entries.length, 1);
});

test("manual income poster rejects sales categories requiring tax-aware accounting", async () => {
  const { client, state } = createComprehensiveHarness();
  await assert.rejects(
    postDirectIncomeAccounting({
      incomeId: "income-sales-001",
      category: "DIRECT_SALES",
      amount: 100,
      depositAccountCode: "1120",
      client,
    }),
    /Other Income only/,
  );
  assert.equal(state.entries.length, 0);
});

test("Other Expenses post to miscellaneous expense and the selected mapped Treasury account", async () => {
  const { client } = createComprehensiveHarness();
  const entry = await postDirectExpenseAccounting({
    expenseId: "expense-other-001",
    category: "MISCELLANEOUS",
    title: "Approved other expense",
    amount: "75.25",
    paidFromAccountCode: "1180",
    transactionDate: new Date("2026-10-15T00:00:00.000Z"),
    client,
    throwOnError: true,
  });

  assert.equal(entry.lines.find((line) => line.account.accountCode === "6700").debit.toFixed(2), "75.25");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "1180").credit.toFixed(2), "75.25");
  assert.equal(entry.totalDebit.toFixed(2), entry.totalCredit.toFixed(2));
});

test("direct expense poster splits the journal between mapped Treasury and Accounts Payable", async () => {
  const { client } = createComprehensiveHarness();
  const entry = await postDirectExpenseAccounting({
    expenseId: "expense-partial-001",
    category: "UTILITIES",
    title: "Partial electricity bill",
    amount: "125.55",
    paidAmount: "50.20",
    payableAmount: "75.35",
    paidFromAccountCode: "1110",
    idempotencyKey: "EXPENSE_RECORD:partial-001",
    referenceNumber: "partial-expense-payload",
    client,
    throwOnError: true,
  });

  assert.equal(entry.lines.find((line) => line.account.accountCode === "6300").debit.toFixed(2), "125.55");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "1110").credit.toFixed(2), "50.20");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "2110").credit.toFixed(2), "75.35");
  assert.equal(entry.totalDebit.toFixed(2), entry.totalCredit.toFixed(2));
});

test("operating expense poster rejects an unbalanced payment allocation", async () => {
  const { client, state } = createComprehensiveHarness();
  await assert.rejects(postExpenseAccounting({
    expenseId: "expense-invalid-split",
    category: "UTILITIES",
    amount: "125.00",
    paidAmount: "50.00",
    payableAmount: "74.00",
    client,
    throwOnError: true,
  }), /must be non-negative and equal the total expense/);
  assert.equal(state.entries.length, 0);
});

test("operating expense posting uses stable source identity and rejects changed retries", async () => {
  const { client, state } = createComprehensiveHarness();
  const original = {
    expenseId: "expense-stable-key",
    category: "UTILITIES",
    title: "Office electricity",
    amount: "125.00",
    isPayable: true,
    payeeName: "Utility provider",
    transactionDate: new Date("2026-10-15T00:00:00.000Z"),
    client,
    throwOnError: true,
  };

  const first = await postExpenseAccounting(original);
  const replay = await postExpenseAccounting(original);
  assert.equal(first.idempotencyKey, "EXPENSE:expense-stable-key");
  assert.equal(replay.id, first.id);

  await assert.rejects(
    postExpenseAccounting({ ...original, amount: "126.00" }),
    { code: "IDEMPOTENCY_KEY_REUSED", statusCode: 409 },
  );
  assert.equal(state.entries.length, 1);
});

test("direct Treasury receipt posts to the mapped GL account and Other Income once", async () => {
  const { client, state } = createComprehensiveHarness();
  const params = {
    movementType: "INFLOW",
    category: "MISC_INFLOW",
    amount: "125.00",
    sourceId: "TREASURY-receipt-001",
    idempotencyKey: "TREASURY_MOVEMENT:receipt-001",
    referenceNumber: "receipt-payload",
    toAccountCode: "1180",
    description: "Non-sales receipt",
    client,
  };
  const entry = await postTreasuryMovementAccounting(params);
  const replay = await postTreasuryMovementAccounting(params);

  assert.equal(entry.id, replay.id);
  assert.equal(entry.lines.find((line) => line.account.accountCode === "1180").debit.toFixed(2), "125.00");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "8100").credit.toFixed(2), "125.00");
  assert.equal(state.entries.length, 1);
});

test("direct Treasury expense and drawings use their intended account mappings", async () => {
  const { client } = createComprehensiveHarness();
  const expense = await postTreasuryMovementAccounting({
    movementType: "OUTFLOW",
    category: "EXPENSE",
    amount: 80,
    sourceId: "TREASURY-expense-001",
    idempotencyKey: "TREASURY_MOVEMENT:expense-001",
    referenceNumber: "expense-payload",
    fromAccountCode: "1110",
    client,
  });
  const drawings = await postTreasuryMovementAccounting({
    movementType: "OUTFLOW",
    category: "DRAWINGS",
    amount: 45,
    sourceId: "TREASURY-drawings-001",
    idempotencyKey: "TREASURY_MOVEMENT:drawings-001",
    referenceNumber: "drawings-payload",
    fromAccountCode: "1120",
    client,
  });

  assert.equal(expense.lines.find((line) => line.account.accountCode === "6700").debit.toFixed(2), "80.00");
  assert.equal(expense.lines.find((line) => line.account.accountCode === "1110").credit.toFixed(2), "80.00");
  assert.equal(drawings.lines.find((line) => line.account.accountCode === "3500").debit.toFixed(2), "45.00");
  assert.equal(drawings.lines.find((line) => line.account.accountCode === "1120").credit.toFixed(2), "45.00");
});

test("internal Treasury transfer posts mapped debit and credit and rejects unsupported direct categories", async () => {
  const { client } = createComprehensiveHarness();
  const entry = await postTreasuryMovementAccounting({
    movementType: "TRANSFER",
    category: "INTERNAL_TRANSFER",
    amount: 200,
    sourceId: "TREASURY-transfer-001",
    idempotencyKey: "TREASURY_MOVEMENT:transfer-001",
    referenceNumber: "transfer-payload",
    fromAccountCode: "1110",
    toAccountCode: "1120",
    client,
  });
  assert.equal(entry.lines.find((line) => line.account.accountCode === "1120").debit.toFixed(2), "200.00");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "1110").credit.toFixed(2), "200.00");
  assert.equal(entry.totalDebit.toFixed(2), entry.totalCredit.toFixed(2));

  await assert.rejects(postTreasuryMovementAccounting({
    movementType: "INFLOW",
    category: "SALES",
    amount: 100,
    sourceId: "TREASURY-invalid-inflow",
    idempotencyKey: "TREASURY_MOVEMENT:invalid-inflow",
    referenceNumber: "invalid-payload",
    toAccountCode: "1120",
    client,
  }), /not supported/);
});

test("loan journals use the mapped Treasury GL account and stable repayment identity", async () => {
  const { client } = createComprehensiveHarness();
  const disbursement = await postLoanDisbursementAccounting({
    id: "loan-bank-cash-test",
    investorName: "Example Bank",
    principalAmount: 500,
    interestRate: 12,
    startDate: new Date("2026-10-01T00:00:00.000Z"),
  }, {
    client,
    cashAccountCode: "1110",
    throwOnError: true,
  });
  assert.equal(disbursement.lines.find((line) => line.account.accountCode === "1110").debit.toFixed(2), "500.00");
  assert.equal(disbursement.lines.find((line) => line.account.accountCode === "2510").credit.toFixed(2), "500.00");

  const repayment = await postLoanRepaymentAccounting({
    liability: { id: "loan-bank-cash-test", investorName: "Example Bank" },
    amount: 110,
    principalPortion: 100,
    interestPortion: 10,
  }, {
    client,
    cashAccountCode: "1180",
    idempotencyKey: "LOAN_REPAYMENT:retry-stable-001",
    transactionDate: new Date("2026-10-15T00:00:00.000Z"),
    throwOnError: true,
  });
  assert.equal(repayment.idempotencyKey, "LOAN_REPAYMENT:retry-stable-001");
  assert.equal(repayment.lines.find((line) => line.account.accountCode === "2510").debit.toFixed(2), "100.00");
  assert.equal(repayment.lines.find((line) => line.account.accountCode === "7100").debit.toFixed(2), "10.00");
  assert.equal(repayment.lines.find((line) => line.account.accountCode === "1180").credit.toFixed(2), "110.00");
  assert.equal(repayment.totalDebit.toFixed(2), repayment.totalCredit.toFixed(2));
});

test("strict loan repayment posting rejects a principal and interest split that does not balance", async () => {
  const { client, state } = createComprehensiveHarness();
  await assert.rejects(postLoanRepaymentAccounting({
    liability: { id: "loan-invalid-split", investorName: "Example Bank" },
    amount: 110,
    principalPortion: 100,
    interestPortion: 9.99,
  }, {
    client,
    throwOnError: true,
  }), /must be non-negative and equal the total payment/);
  assert.equal(state.entries.length, 0);
});

test("fixed-asset purchase posts paid portion to mapped Treasury and balance to payable", async () => {
  const { client } = createComprehensiveHarness();
  const entry = await postFixedAssetPurchaseAccounting({
    id: "asset-purchase-mapped-001",
    assetName: "Office laptop",
    assetTag: "AST-TEST-001",
    category: "COMPUTERS_IT",
    vendorName: "Equipment Supplier",
    purchaseCost: 1000,
    paidAmount: 300,
    payableAmount: 700,
    purchaseDate: new Date("2026-10-10T00:00:00.000Z"),
  }, {
    client,
    cashAccountCode: "1110",
  });

  assert.equal(entry.lines.find((line) => line.account.accountCode === "1510").debit.toFixed(2), "1000.00");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "1110").credit.toFixed(2), "300.00");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "2110").credit.toFixed(2), "700.00");
  assert.equal(entry.totalDebit.toFixed(2), entry.totalCredit.toFixed(2));
});

test("inbound shipment posts exact landed cost and uses the caller transaction", async () => {
  const { client, state } = createComprehensiveHarness();
  const journal = await postInboundShipmentAccounting({
    id: "shipment-exact",
    batchNumber: "BATCH-EXACT",
    totalFreightCost: "10.00",
    customsOrTaxes: "1.30",
    totalItemsCost: "88.70",
    paidAmount: "50.00",
    payableAmount: "50.00",
  }, { client });

  assert.equal(state.entries.length, 1);
  assert.equal(journal.totalDebit.toFixed(2), "100.00");
  assert.equal(journal.totalCredit.toFixed(2), "100.00");
  assert.deepEqual(
    journal.lines.map(({ account, debit, credit }) => ({
      accountCode: account.accountCode,
      debit: debit.toFixed(2),
      credit: credit.toFixed(2),
    })),
    [
      { accountCode: "1140", debit: "98.70", credit: "0.00" },
      { accountCode: "1150", debit: "1.30", credit: "0.00" },
      { accountCode: "1120", debit: "0.00", credit: "50.00" },
      { accountCode: "2110", debit: "0.00", credit: "50.00" },
    ],
  );
});

test("profit distribution posts exact Decimal amounts through the caller transaction", async () => {
  const { client, state } = createComprehensiveHarness();
  const journal = await postProfitDistributionAccounting({
    distributionId: "distribution-exact",
    partnerId: "partner-1",
    partnerName: "Partner",
    amount: "100.01",
    fiscalYear: "2082",
    isImmediatePayout: true,
    client,
  });

  assert.equal(state.entries.length, 1);
  assert.equal(journal.totalDebit.toFixed(2), "100.01");
  assert.equal(journal.totalCredit.toFixed(2), "100.01");
  assert.equal(journal.lines.find(({ account }) => account.accountCode === "3500").debit.toFixed(2), "100.01");
  assert.equal(journal.lines.find(({ account }) => account.accountCode === "1120").credit.toFixed(2), "100.01");
});

test("fixed-asset write-off clears cost and accumulated depreciation and recognizes book loss", async () => {
  const { client } = createComprehensiveHarness();
  const entry = await postFixedAssetDisposalAccounting({
    id: "asset-disposal-001",
    assetName: "Office laptop",
    assetTag: "AST-DISPOSAL-001",
    category: "COMPUTERS_IT",
    purchaseCost: 1000,
    accumulatedDepreciation: 200,
    currentBookValue: 800,
  }, {
    status: "WRITTEN_OFF",
    recoveredAmount: 0,
    disposalDate: new Date("2026-10-15T00:00:00.000Z"),
    idempotencyKey: "ASSET_DISPOSAL:test-writeoff-001",
    payloadHash: "writeoff-payload",
  }, { client });

  assert.equal(entry.lines.find((line) => line.account.accountCode === "1590").debit.toFixed(2), "200.00");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "6800").debit.toFixed(2), "800.00");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "1510").credit.toFixed(2), "1000.00");
  assert.equal(entry.totalDebit.toFixed(2), entry.totalCredit.toFixed(2));
});

test("fixed-asset disposal recognizes proceeds and gain using mapped Treasury GL", async () => {
  const { client } = createComprehensiveHarness();
  const entry = await postFixedAssetDisposalAccounting({
    id: "asset-disposal-002",
    assetName: "Office laptop",
    assetTag: "AST-DISPOSAL-002",
    category: "COMPUTERS_IT",
    purchaseCost: 1000,
    accumulatedDepreciation: 200,
    currentBookValue: 800,
  }, {
    status: "SOLD",
    recoveredAmount: 900,
    disposalDate: new Date("2026-10-15T00:00:00.000Z"),
    idempotencyKey: "ASSET_DISPOSAL:test-sale-002",
    payloadHash: "sale-payload",
  }, { client, cashAccountCode: "1180" });

  assert.equal(entry.lines.find((line) => line.account.accountCode === "1180").debit.toFixed(2), "900.00");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "8100").credit.toFixed(2), "100.00");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "1590").debit.toFixed(2), "200.00");
  assert.equal(entry.totalDebit.toFixed(2), entry.totalCredit.toFixed(2));
});

test("fixed-asset disposal rejects book values that do not reconcile", async () => {
  const { client, state } = createComprehensiveHarness();
  await assert.rejects(postFixedAssetDisposalAccounting({
    id: "asset-disposal-mismatch",
    assetName: "Office laptop",
    assetTag: "AST-DISPOSAL-MISMATCH",
    category: "COMPUTERS_IT",
    purchaseCost: 1000,
    accumulatedDepreciation: 100,
    currentBookValue: 800,
  }, {
    status: "WRITTEN_OFF",
    recoveredAmount: 0,
    idempotencyKey: "ASSET_DISPOSAL:test-mismatch",
    payloadHash: "mismatch-payload",
  }, { client }), { code: "FIXED_ASSET_BOOK_RECONCILIATION_REQUIRED" });
  assert.equal(state.entries.length, 0);
});

test("depreciation poster uses the caller transaction and stable period identity", async () => {
  const { client } = createComprehensiveHarness();
  const entry = await postDepreciationAccounting({
    totalDepreciation: 10,
    count: 1,
    date: new Date("2026-04-15T00:00:00.000Z"),
    periodName: "2026-04",
    sourceId: "DEP-2026-04",
    idempotencyKey: "ASSET_DEPRECIATION:2026-04",
    client,
    throwOnError: true,
  });

  assert.equal(entry.sourceId, "DEP-2026-04");
  assert.equal(entry.idempotencyKey, "ASSET_DEPRECIATION:2026-04");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "6600").debit.toFixed(2), "10.00");
  assert.equal(entry.lines.find((line) => line.account.accountCode === "1590").credit.toFixed(2), "10.00");
});

test("depreciation poster surfaces GL failures to its transaction caller", async () => {
  const failingClient = {
    $transaction: async () => {
      throw new Error("GL unavailable");
    },
  };
  await assert.rejects(postDepreciationAccounting({
    totalDepreciation: 10,
    periodName: "2026-04",
    idempotencyKey: "ASSET_DEPRECIATION:2026-04",
    client: failingClient,
    throwOnError: true,
  }), /GL unavailable/);
});

test("duplicate delivery sale posting is idempotent and does not create duplicate journals", async () => {
  const { client, state } = createComprehensiveHarness();

  const mockOrder = {
    id: "ord-idem-003",
    userId: "user-cust-003",
    amount: 5650,
    deliveryCharge: 0,
    paymentMethod: "COD",
    orderType: "ONLINE_STORE",
    manufacturerId: "mfg-001",
    items: [
      {
        productId: "prod-001",
        quantity: 1,
        agreedUnitCogsVatInclusiveAtAcceptance: "2500.00",
      },
    ],
  };

  const first = await postDeliveredOrderAccounting(mockOrder, { client });
  const second = await postDeliveredOrderAccounting(mockOrder, { client });

  assert.equal(first.id, second.id);
  assert.equal(state.entries.length, 1);
});

test("delivered sale posting consumes a claimed outbox event and includes the order delivery fee", async () => {
  const { client, state } = createComprehensiveHarness();
  const sourcePayload = {
    snapshotVersion: 1,
    order: { id: "ord-outbox-005", amount: "226.00" },
  };
  const accountingEvent = {
    id: "event-outbox-005",
    idempotencyKey: "DELIVERY_SALE:ord-outbox-005",
    sourceType: "DELIVERY_SALE",
    sourceId: "ord-outbox-005",
    status: "PROCESSING",
    payload: sourcePayload,
    payloadHash: "immutable-source-hash",
  };
  state.events.push(accountingEvent);

  const journal = await postDeliveredOrderAccounting({
    order: {
      id: "ord-outbox-005",
      amount: 226,
      deliveryFee: 22.6,
      paymentMethod: "COD",
      orderType: "ONLINE_STORE",
      items: [],
    },
    deliveryOrder: { deliveredAt: new Date("2026-10-16T10:00:00.000Z") },
  }, { client, accountingEventId: accountingEvent.id });

  assert.equal(journal.accountingEventId, accountingEvent.id);
  assert.equal(journal.lines.find((line) => line.account.accountCode === "4200").credit.toFixed(2), "20.00");
  assert.equal(accountingEvent.status, "POSTED");
  assert.equal(accountingEvent.nextAttemptAt, null);
  assert.deepEqual(accountingEvent.payload, sourcePayload);
});

test("delivered order posting reuses a transaction-scoped client", async () => {
  const { client } = createComprehensiveHarness();
  delete client.$transaction;

  const journal = await postDeliveredOrderAccounting({
    id: "ord-transaction-client-004",
    amount: 5650,
    paymentMethod: "COD",
    orderType: "ONLINE_STORE",
    manufacturerId: "mfg-001",
    items: [{ quantity: 1, agreedUnitCogsVatInclusiveAtAcceptance: "2500.00" }],
  }, { client });

  assert.ok(journal);
  assert.equal(journal.status, "POSTED");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "5100").debit.toFixed(2), "2500.00");
});

test("manufacturer payment reduces the manufacturer payable control account", async () => {
  const { client } = createComprehensiveHarness();
  delete client.$transaction;

  const payment = {
    payableId: "mfg-payable-001",
    payeeName: "Alpha Textiles",
    amount: 1200,
    cashAccountId: "acc-1120",
    supplierId: "mfg-001",
    fromAccountType: "CASH",
    payableAccountCode: "2160",
    idempotencyKey: "SUPPLIER_PAYMENT:mfg-payment-001",
    client,
  };
  const journal = await postSupplierPaymentAccounting(payment);
  const retry = await postSupplierPaymentAccounting(payment);

  assert.ok(journal);
  assert.equal(retry.id, journal.id);
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2160").debit.toFixed(2), "1200.00");
  const payableLine = journal.lines.find((line) => line.account.accountCode === "2160");
  const treasuryLine = journal.lines.find((line) => line.account.id === "acc-1120");
  assert.equal(payableLine.supplierId, "mfg-001");
  assert.equal(treasuryLine.credit.toFixed(2), "1200.00");
});

test("supplier payment allocation keeps decimal-string settlement amounts exactly balanced", async () => {
  const { client } = createComprehensiveHarness();
  delete client.$transaction;
  const journal = await postSupplierPaymentAccounting({
    payableId: "expense-payable-001",
    payeeName: "Registered Supplier",
    amount: "49.99",
    settlementAmount: "50.01",
    discountAmount: "0.02",
    payableAccountCode: "2110",
    cashAccountId: "acc-1120",
    accountingPartyId: "party-vendor-001",
    idempotencyKey: "SUPPLIER_PAYMENT:expense-payable-001",
    client,
  });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "2110").debit.toFixed(2), "50.01");
  assert.equal(journal.lines.find((line) => line.account.id === "acc-1120").credit.toFixed(2), "49.99");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "8100").credit.toFixed(2), "0.02");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("Marketing CPA payout debits the partner control and credits mapped Treasury idempotently", async () => {
  const { client, state } = createComprehensiveHarness();
  delete client.$transaction;
  const payout = {
    payoutId: "payout-cpa-001",
    document: { id: "cpa-bill-001", documentNumber: "BILL-CPA-001", partyId: "party-marketing-1" },
    amount: "25.75",
    cashAccountId: "acc-1120",
    client,
  };

  const journal = await postMarketingCpaPayablePaymentAccounting(payout);
  const retry = await postMarketingCpaPayablePaymentAccounting(payout);

  assert.equal(retry.id, journal.id);
  assert.equal(journal.sourceType, "MARKETING_CPA_PAYMENT");
  assert.equal(journal.sourceId, "payout-cpa-001");
  const payableLine = journal.lines.find((line) => line.account.accountCode === "2170");
  const treasuryLine = journal.lines.find((line) => line.account.id === "acc-1120");
  assert.equal(payableLine.debit.toFixed(2), "25.75");
  assert.equal(payableLine.accountingPartyId, "party-marketing-1");
  assert.equal(treasuryLine.credit.toFixed(2), "25.75");
  assert.equal(state.entries.length, 1);
});

test("accepted production posts inventory, verified VAT, and manufacturer payable once", async () => {
  const { client, state } = createComprehensiveHarness();
  delete client.$transaction;
  const productionRequest = { id: "production-accepted-001", manufacturerId: "mfg-001" };
  const params = {
    productionRequest,
    manufacturer: { id: "mfg-001" },
    goodQuantity: 10,
    inventoryValue: "1000.00",
    recoverableInputVat: "130.00",
    supplierTaxIdType: "VAT",
    supplierTaxIdNumber: "123456789",
    transactionDate: new Date("2026-10-29T12:00:00.000Z"),
    client,
  };

  const journal = await postManufacturerProductionAccounting(params);
  const retry = await postManufacturerProductionAccounting(params);

  assert.equal(retry.id, journal.id);
  assert.equal(state.entries.length, 1);
  assert.equal(state.documents.length, 1);
  assert.equal(journal.sourceType, "MANUFACTURER_PRODUCTION");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1140").debit.toFixed(2), "1000.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1150").debit.toFixed(2), "130.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2160").credit.toFixed(2), "1130.00");
  assert.equal(state.documents[0].sourceType, "MANUFACTURER_PRODUCTION");
  assert.equal(state.documents[0].originalAmount.toFixed(2), "1130.00");
  assert.equal(state.documents[0].partyTaxIdType, "VAT");
  assert.equal(state.documents[0].partyTaxIdNumber, "123456789");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("manufacturer production payable is calculated only from accepted good units", async () => {
  const { client, state } = createComprehensiveHarness();
  delete client.$transaction;
  const { goodQuantity } = summarizeAcceptedProductionCounts([
    { quantity: 10, damagedQuantity: 2 },
  ]);
  const inventoryValue = new Prisma.Decimal("100").mul(goodQuantity);
  const recoverableInputVat = new Prisma.Decimal("13").mul(goodQuantity);
  const journal = await postManufacturerProductionAccounting({
    productionRequest: { id: "production-good-only-001", manufacturerId: "mfg-001" },
    manufacturer: { id: "mfg-001" },
    goodQuantity,
    inventoryValue,
    recoverableInputVat,
    supplierTaxIdType: "VAT",
    supplierTaxIdNumber: "123456789",
    transactionDate: new Date("2026-10-29T12:00:00.000Z"),
    client,
  });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "2160").credit.toFixed(2), "904.00");
  assert.equal(state.documents[0].originalAmount.toFixed(2), "904.00");
});

test("PAN-only production capitalizes verified supplier VAT and rejects input VAT recovery", async () => {
  const { client, state } = createComprehensiveHarness();
  client.taxRegistrationVersion.findFirst = async () => null;

  const journal = await postManufacturerProductionAccounting({
    productionRequest: { id: "production-pan-only-001", manufacturerId: "mfg-001" },
    manufacturer: { id: "mfg-001" },
    goodQuantity: 10,
    inventoryValue: "1130.00",
    recoverableInputVat: 0,
    transactionDate: new Date("2026-10-29T12:00:00.000Z"),
    client,
  });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "1140").debit.toFixed(2), "1130.00");
  assert.equal(journal.lines.some((line) => line.account.accountCode === "1150"), false);
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2160").credit.toFixed(2), "1130.00");
  assert.equal(state.entries.length, 1);
  await assert.rejects(postManufacturerProductionAccounting({
    productionRequest: { id: "production-pan-only-002", manufacturerId: "mfg-001" },
    manufacturer: { id: "mfg-001" },
    goodQuantity: 1,
    inventoryValue: "100.00",
    recoverableInputVat: "13.00",
    supplierTaxIdType: "VAT",
    supplierTaxIdNumber: "123456789",
    transactionDate: new Date("2026-10-29T12:00:00.000Z"),
    client,
  }), /not VAT-registered/);
});

test("production input VAT is rejected when the manufacturer has only a PAN identity", async () => {
  const { client } = createComprehensiveHarness();
  client.manufacturer.findUnique = async ({ where }) => ({
    id: where.id,
    name: "Alpha Textiles",
    taxIdType: "PAN",
    taxIdNumber: "123456789",
  });

  await assert.rejects(postManufacturerProductionAccounting({
    productionRequest: { id: "production-pan-supplier-001", manufacturerId: "mfg-001" },
    manufacturer: { id: "mfg-001" },
    goodQuantity: 1,
    inventoryValue: "100.00",
    recoverableInputVat: "13.00",
    supplierTaxIdType: "PAN",
    supplierTaxIdNumber: "123456789",
    transactionDate: new Date("2026-10-29T12:00:00.000Z"),
    client,
  }), /VAT supplier identity snapshot/);
});

test("production input VAT eligibility follows the supplier invoice date, not the later posting date", async () => {
  const { client, state } = createComprehensiveHarness();
  state.taxRegistrationVersions = [{
    id: "registration-starts-november",
    taxStatus: "VAT_REGISTERED",
    vatNumber: "123456789",
    effectiveFrom: new Date("2026-11-01T00:00:00.000Z"),
    effectiveUntil: null,
    status: "ACTIVE",
  }];

  await assert.rejects(postManufacturerProductionAccounting({
    productionRequest: { id: "production-invoice-before-vat", manufacturerId: "mfg-001" },
    manufacturer: { id: "mfg-001" },
    goodQuantity: 1,
    inventoryValue: "100.00",
    recoverableInputVat: "13.00",
    supplierTaxIdType: "VAT",
    supplierTaxIdNumber: "123456789",
    inputVatTaxPoint: new Date("2026-10-31T12:00:00.000Z"),
    transactionDate: new Date("2026-11-02T12:00:00.000Z"),
    client,
  }), /not VAT-registered/);
});

test("production with no accepted good units does not post an accounting entry", async () => {
  const { client, state } = createComprehensiveHarness();
  const journal = await postManufacturerProductionAccounting({
    productionRequest: { id: "production-no-good-units", manufacturerId: "mfg-001" },
    manufacturer: { id: "mfg-001" },
    goodQuantity: 0,
    inventoryValue: 0,
    client,
  });

  assert.equal(journal, null);
  assert.equal(state.entries.length, 0);
  assert.equal(state.documents.length, 0);
});

test("distributor refund reimbursement clears the distributor payable control account", async () => {
  const { client } = createComprehensiveHarness();
  delete client.$transaction;
  const journal = await postSupplierPaymentAccounting({
    payableId: "refund-document-001",
    payeeName: "Distributor One",
    amount: 875.5,
    settlementAmount: 875.5,
    payableAccountCode: "2190",
    cashAccountId: "acc-1120",
    accountingPartyId: "party-dist-001",
    idempotencyKey: "DISTRIBUTOR_REFUND_PAYOUT:refund-001",
    client,
  });
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2190").debit.toFixed(2), "875.50");
  assert.equal(journal.lines.find((line) => line.account.id === "acc-1120").credit.toFixed(2), "875.50");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("manufacturer local freight is expensed and accrued to payable when dispatched", async () => {
  const { client, state } = createComprehensiveHarness();
  delete client.$transaction;
  const journal = await postJournalEntry({
    sourceType: "MANUFACTURER_LOGISTICS",
    sourceId: "transfer-001",
    idempotencyKey: "MANUFACTURER_LOGISTICS:TRANSFER:transfer-001",
    lines: [
      { mappingKey: "DELIVERY_EXPENSE", debit: 100, credit: 0, supplierId: "mfg-001", supplierName: "Alpha Textiles" },
      { accountCode: "2160", debit: 0, credit: 100, supplierId: "mfg-001", supplierName: "Alpha Textiles" },
    ],
    client,
  });
  assert.equal(journal.sourceType, "MANUFACTURER_LOGISTICS");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "6430").debit.toFixed(2), "100.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2160").credit.toFixed(2), "100.00");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
  const payment = await postSupplierPaymentAccounting({
    payableId: "mfg-logistics-001",
    payeeName: "Alpha Textiles",
    amount: 100,
    settlementAmount: 100,
    payableAccountCode: "2160",
    fromAccountType: "CASH",
    idempotencyKey: "SUPPLIER_PAYMENT:mfg-logistics-001",
    client,
  });
  assert.equal(payment.lines.find((line) => line.account.accountCode === "2160").debit.toFixed(2), "100.00");
  assert.equal(payment.lines.find((line) => line.account.accountCode === "1110").credit.toFixed(2), "100.00");
  assert.equal(state.entries.flatMap((entry) => entry.lines)
    .filter((line) => line.account.accountCode === "6430")
    .reduce((total, line) => total + Number(line.debit), 0), 100);
});

test("manufacturer local freight dispatch creates one shipment-linked payable bill", async () => {
  const { client, state } = createComprehensiveHarness();
  delete client.$transaction;
  const params = {
    shipment: { id: "shipment-freight-001" },
    transfer: {
      id: "transfer-freight-001",
      manufacturerId: "mfg-001",
      manufacturer: { id: "mfg-001", name: "Alpha Textiles" },
    },
    freightCharge: "125.50",
    transactionDate: new Date("2026-10-29T12:00:00.000Z"),
    client,
  };

  const journal = await postManufacturerLogisticsAccounting(params);
  const retry = await postManufacturerLogisticsAccounting(params);

  assert.equal(retry.id, journal.id);
  assert.equal(state.entries.length, 1);
  assert.equal(state.documents.length, 1);
  assert.equal(journal.sourceType, "MANUFACTURER_LOGISTICS");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "6430").debit.toFixed(2), "125.50");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2160").credit.toFixed(2), "125.50");
  assert.equal(state.documents[0].sourceType, "MANUFACTURER_LOGISTICS");
  assert.equal(state.documents[0].sourceId, "shipment-freight-001");
  assert.equal(state.documents[0].originalAmount.toFixed(2), "125.50");
});

test("distributor settlement request accrues delivery expense and accounts payable once", async () => {
  const { client, state } = createComprehensiveHarness();
  delete client.$transaction;
  const request = {
    id: "dist-settlement-001",
    amount: 250,
    requestedAt: new Date("2026-10-17T12:00:00.000Z"),
  };
  const journal = await postDistributorSettlementRequestAccounting({
    settlement: request,
    distributorName: "Kathmandu Hub",
    client,
  });
  const retry = await postDistributorSettlementRequestAccounting({
    settlement: request,
    distributorName: "Kathmandu Hub",
    client,
  });

  assert.equal(retry.id, journal.id);
  assert.equal(journal.lines.find((line) => line.account.accountCode === "6430").debit.toFixed(2), "250.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2110").credit.toFixed(2), "250.00");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
  assert.equal(state.entries.filter((entry) => entry.sourceId === request.id).length, 1);
});

test("customer receipt uses its mapped clearing account and stable idempotency key", async () => {
  const { client, state } = createComprehensiveHarness();
  const payment = {
    id: "receipt-001",
    orderId: "ar-001",
    amount: 900,
    depositAccountCode: "1180",
    idempotencyKey: "RECEIPT:ar-001:part-1",
    client,
  };

  const first = await postCustomerPaymentAccounting(payment);
  const retry = await postCustomerPaymentAccounting(payment);

  assert.equal(retry.id, first.id);
  assert.equal(state.entries.length, 1);
  assert.equal(first.lines.find((line) => line.account.accountCode === "1180").debit.toFixed(2), "900.00");
  assert.equal(first.lines.find((line) => line.account.accountCode === "1130").credit.toFixed(2), "900.00");
});

test("customer payment posting preserves Decimal cents and rejects an unbalanced collection", async () => {
  const { client } = createComprehensiveHarness();
  const payment = await postCustomerPaymentAccounting({
    orderId: "receipt-decimal-001",
    customerName: "Decimal Customer",
    amount: "180.00",
    settlementAmount: "200.00",
    discountAmount: "20.00",
    fineAmount: "0.00",
    depositAccountCode: "1120",
    idempotencyKey: "RECEIPT:decimal-001",
    client,
  });

  assert.equal(payment.lines.find((line) => line.account.accountCode === "1120").debit.toFixed(2), "180.00");
  assert.equal(payment.lines.find((line) => line.account.accountCode === "6700").debit.toFixed(2), "20.00");
  assert.equal(payment.lines.find((line) => line.account.accountCode === "1130").credit.toFixed(2), "200.00");
  assert.equal(payment.totalDebit.toFixed(2), payment.totalCredit.toFixed(2));

  await assert.rejects(postCustomerPaymentAccounting({
    orderId: "receipt-decimal-unbalanced",
    amount: "180.00",
    settlementAmount: "199.99",
    discountAmount: "20.00",
    idempotencyKey: "RECEIPT:decimal-unbalanced",
    client,
  }), /must balance exactly/);
});

test("NCM cash remittance posts through the caller transaction client", async () => {
  const { client } = createComprehensiveHarness();
  delete client.$transaction;

  const journal = await postNcmRemittanceAccounting({
    settlementId: "ncm-settlement-001",
    codCollected: 1331,
    isCash: true,
    destinationAccountName: "Cash In Hand",
  }, { client });

  assert.ok(journal);
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1110").debit.toFixed(2), "1331.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1170").credit.toFixed(2), "1331.00");
});

test("NCM remittance underpayment remains in COD receivable suspense", async () => {
  const { client } = createComprehensiveHarness();
  delete client.$transaction;
  const journal = await postNcmRemittanceAccounting({
    settlementId: "ncm-short-remittance",
    codCollected: 1000,
    deliveryFeeActual: 100,
    actualNetDeposit: 850,
    cashAccountCode: "1120",
  }, { client });

  assert.equal(journal.totalDebit.toFixed(2), "1000.00");
  assert.equal(journal.totalCredit.toFixed(2), "1000.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1120").debit.toFixed(2), "850.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1170" && line.debit.greaterThan(0)).debit.toFixed(2), "50.00");
});

test("NCM remittance overpayment remains in payable suspense", async () => {
  const { client } = createComprehensiveHarness();
  delete client.$transaction;
  const journal = await postNcmRemittanceAccounting({
    settlementId: "ncm-over-remittance",
    codCollected: 1000,
    deliveryFeeActual: 100,
    actualNetDeposit: 950,
    cashAccountCode: "1120",
  }, { client });

  assert.equal(journal.totalDebit.toFixed(2), "1050.00");
  assert.equal(journal.totalCredit.toFixed(2), "1050.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2185").credit.toFixed(2), "50.00");
});

test("primary share issuance uses the mapped Treasury GL account and caller transaction", async () => {
  const { client, state } = createComprehensiveHarness();
  delete client.$transaction;

  const journal = await postShareIssuanceAccounting({
    investorPartner: { partnerName: "Investor One" },
    valuationRecord: { id: "valuation-equity-001" },
    invAmt: 250000,
    cashAccountCode: "1180",
    idempotencyKey: "CAPITAL_INJECTION:test-equity-001",
    referenceNumber: "payload-hash",
    transactionDate: new Date("2026-11-09T00:00:00.000Z"),
  }, { client, throwOnError: true, throwOnIdempotencyConflict: true });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "1180").debit.toFixed(2), "250000.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "3100").credit.toFixed(2), "250000.00");
  assert.equal(journal.idempotencyKey, "CAPITAL_INJECTION:test-equity-001");
  assert.equal(journal.referenceNumber, "payload-hash");
  assert.equal(journal.transactionDate.toISOString(), "2026-11-09T00:00:00.000Z");
  assert.equal(state.entries.length, 1);
});

test("share buyback posts to the mapped Treasury GL account through the caller transaction", async () => {
  const { client, state } = createComprehensiveHarness();
  delete client.$transaction;

  const journal = await postShareBuybackAccounting({
    seller: { id: "seller-001", partnerName: "Seller One" },
    totalTransactionValue: 125000,
    cashAccountCode: "1180",
    sourceId: "BUYBACK-request-001",
    idempotencyKey: "SHARE_BUYBACK:request-001",
    referenceNumber: "buyback-payload",
    transactionDate: new Date("2026-11-09T00:00:00.000Z"),
    throwOnError: true,
  }, { client, throwOnError: true, throwOnIdempotencyConflict: true });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "3100").debit.toFixed(2), "125000.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1180").credit.toFixed(2), "125000.00");
  assert.equal(journal.idempotencyKey, "SHARE_BUYBACK:request-001");
  assert.equal(journal.referenceNumber, "buyback-payload");
  assert.equal(journal.transactionDate.toISOString(), "2026-11-09T00:00:00.000Z");
  assert.equal(state.entries.length, 1);
});

test("NCM remittance rejects carrier fees greater than collected COD", async () => {
  const { client, state } = createComprehensiveHarness();
  delete client.$transaction;

  await assert.rejects(() => postNcmRemittanceAccounting({
    settlementId: "ncm-settlement-invalid-fee",
    codCollected: 100,
    deliveryFeeActual: 101,
  }, { client }), /Carrier fee cannot exceed NCM COD collected/);
  assert.equal(state.entries.length, 0);
});

test("hub-sale return does not reverse VAT without an issued invoice", async () => {
  const { client } = createComprehensiveHarness();
  client.salesInvoice.findFirst = async () => null;
  client.order.findUnique = async () => ({
    id: "ord-hub-return-unbilled",
    orderType: "DIRECT_DISTRIBUTOR",
    directOrderType: "HUB_VISIT",
    distributorId: "dist-hub-return-unbilled",
  });

  const result = await postDistributorHubSaleReturnAccounting({
    returnRecord: {
      id: "return-hub-unbilled",
      orderId: "ord-hub-return-unbilled",
      distributorId: "dist-hub-return-unbilled",
      approvedRefundAmount: "1130.00",
      vatRefunded: "130.00",
      inspectedAt: new Date("2026-01-02T00:00:00.000Z"),
    },
    client,
  });

  assert.equal(result.journalEntry.lines.find((line) => line.account.accountCode === "4500").debit.toFixed(2), "1130.00");
  assert.equal(result.journalEntry.lines.some((line) => line.account.accountCode === "2120"), false);
  assert.equal(result.journalEntry.lines.find((line) => line.account.accountCode === "1190").credit.toFixed(2), "1130.00");
});

test("confirmed delivery return reverses sales revenue, output VAT, and manufacturer AP", async () => {
  const { client, state } = createComprehensiveHarness();
  client.salesInvoice.findFirst = async () => ({
    id: "delivery-vat-invoice-001",
    documentType: "VAT_TAX_INVOICE",
    status: "PAPER_ISSUED",
    billMedium: "PHYSICAL",
    invoiceNumber: "DELIVERY-VAT-001",
    issueDate: new Date("2026-01-01T00:00:00.000Z"),
    providerStatus: "NOT_CONFIGURED",
    vatAmount: "1300.00",
    totalAmount: "11300.00",
  });
  state.documents.push({
    id: "bill-return-legacy",
    partyId: "party-1",
    side: "PAYABLE",
    sourceType: "MANUFACTURER_DELIVERY_COGS",
    sourceId: "ord-ret-004",
  });

  const mockOrder = {
    id: "ord-ret-004",
    userId: "user-cust-004",
    amount: 11300,
    deliveryCharge: 0,
    paymentMethod: "COD",
    orderType: "ONLINE_STORE",
    manufacturerId: "mfg-001",
    items: [
      {
        productId: "prod-001",
        quantity: 2,
        agreedUnitCogsVatInclusiveAtAcceptance: "3000.00",
      },
    ],
  };

  client.order.findUnique = async () => mockOrder;

  const returnRecord = {
    id: "ret-001",
    orderId: "ord-ret-004",
    manufacturerId: "mfg-001",
    state: "RECEIVED",
  };

  const journal = await postConfirmedDeliveryReturnAccounting({ returnRecord, client });

  assert.ok(journal);
  assert.equal(journal.status, "POSTED");
  assert.equal(journal.sourceType, "DELIVERY_RETURN");
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));

  const salesReturnLine = journal.lines.find((l) => l.account.accountCode === "4500");
  const vatAdjLine = journal.lines.find((l) => l.account.accountCode === "2120");
  const codClearLine = journal.lines.find((l) => l.account.accountCode === "1170");
  const mfgApReversal = journal.lines.find((l) => l.account.accountCode === "2160");
  const cogsReversal = journal.lines.find((l) => l.account.accountCode === "5100");

  assert.equal(salesReturnLine.debit.toFixed(2), "10000.00");
  assert.equal(vatAdjLine.debit.toFixed(2), "1300.00");
  assert.equal(codClearLine.credit.toFixed(2), "11300.00");
  assert.equal(mfgApReversal.debit.toFixed(2), "6000.00");
  assert.equal(cogsReversal.credit.toFixed(2), "6000.00");
  const supplierCredit = state.documents.find((document) => document.documentType === "CREDIT_NOTE");
  assert.ok(supplierCredit);
  assert.equal(supplierCredit.side, "RECEIVABLE");
  assert.equal(supplierCredit.sourceType, "MANUFACTURER_DELIVERY_RETURN");
  assert.equal(supplierCredit.originalAmount.toFixed(2), "6000.00");
});

test("direct hub returns restore legacy inventory cost and clear the original cash account", async () => {
  const { client } = createComprehensiveHarness();
  client.order.findUnique = async () => ({
    id: "ord-direct-return-007",
    amount: 678,
    payment: true,
    paymentMethod: "CASH",
    orderType: "DIRECT_DISTRIBUTOR",
    directOrderType: "HUB_VISIT",
    items: [{
      productId: "legacy-product-007",
      quantity: 2,
      productionCostAllocations: [],
      legacyCostQuantity: 2,
      costPrice: "300.00",
    }],
  });

  const journal = await postConfirmedDeliveryReturnAccounting({
    returnRecord: { id: "direct-return-007", orderId: "ord-direct-return-007" },
    client,
  });

  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1110").credit.toFixed(2), "678.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1140").debit.toFixed(2), "600.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "5100").credit.toFixed(2), "600.00");
  assert.equal(journal.lines.some((line) => line.account.accountCode === "2160"), false);
});

test("unpaid direct manufacturer COD returns clear customer receivables instead of NCM receivables", async () => {
  const { client } = createComprehensiveHarness();
  client.order.findUnique = async () => ({
    id: "ord-direct-mfg-return-008",
    amount: 678,
    payment: false,
    paymentMethod: "COD",
    orderType: "DIRECT_MANUFACTURER",
    directOrderType: "HUB_VISIT",
    manufacturerId: "mfg-001",
    items: [{
      productId: "legacy-product-008",
      quantity: 1,
      productionCostAllocations: [],
      legacyCostQuantity: 1,
      costPrice: "300.00",
    }],
  });

  const journal = await postConfirmedDeliveryReturnAccounting({
    returnRecord: { id: "direct-mfg-return-008", orderId: "ord-direct-mfg-return-008" },
    client,
  });

  assert.equal(journal.lines.find((line) => line.account.accountCode === "1130").credit.toFixed(2), "678.00");
  assert.equal(journal.lines.some((line) => line.account.accountCode === "1170"), false);
  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
});

test("production-layer return restores inventory without reversing batch freight overhead per order", async () => {
  const { client, state } = createComprehensiveHarness();
  client.order.findUnique = async () => ({
    id: "ord-production-return-006",
    userId: "user-cust-006",
    amount: 226,
    paymentMethod: "COD",
    orderType: "ONLINE_STORE",
    manufacturerId: "mfg-001",
    items: [{
      productId: "prod-001",
      quantity: 2,
      productionCostAllocations: [{
        quantity: 2,
        costLayerId: "layer-return-legacy",
        manufacturerPayableRecognizedAtProduction: true,
        unitCogs: "100.00",
        unitVatAmount: "13.00",
        vatInvoiceVerified: true,
        inputVatRecoverable: true,
        unitDeliveryCost: "10.00",
      }],
      legacyCostQuantity: 0,
    }],
  });

  const journal = await postConfirmedDeliveryReturnAccounting({
    returnRecord: { id: "ret-production-006", orderId: "ord-production-return-006", manufacturerId: "mfg-001" },
    client,
  });
  const inventoryRestock = journal.lines.find((line) => line.account.accountCode === "1140");
  const cogsReversal = journal.lines.find((line) => line.account.accountCode === "5100");

  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
  assert.equal(journal.lines.some((line) => line.account.accountCode === "2160"), false);
  assert.equal(journal.lines.some((line) => line.account.accountCode === "1150"), false);
  assert.equal(journal.lines.some((line) => line.account.accountCode === "6430"), false);
  assert.equal(state.documents.some((document) => document.documentType === "CREDIT_NOTE"), false);
  assert.equal(inventoryRestock.debit.toFixed(2), "200.00");
  assert.equal(cogsReversal.credit.toFixed(2), "200.00");
});

test("return reverses delivery-recognized production payable, COGS, and input VAT", async () => {
  const { client, state } = createComprehensiveHarness();
  state.documents.push({
    id: "bill-return-production",
    partyId: "party-1",
    side: "PAYABLE",
    sourceType: "MANUFACTURER_DELIVERY_COGS",
    sourceId: "ord-production-return-new-007",
  });
  client.order.findUnique = async () => ({
    id: "ord-production-return-new-007",
    amount: 452,
    paymentMethod: "ONLINE_BANK",
    manufacturerId: "mfg-001",
    items: [{
      quantity: 2,
      legacyCostQuantity: 0,
      productionCostAllocations: [{
        costLayerId: "layer-return-new",
        quantity: 2,
        manufacturerId: "mfg-001",
        manufacturerPayableRecognizedAtProduction: false,
        unitCogs: "100.00",
        unitVatAmount: "13.00",
        vatInvoiceVerified: true,
        inputVatRecoverable: true,
      }],
    }],
  });

  const journal = await postConfirmedDeliveryReturnAccounting({
    returnRecord: { id: "ret-production-new-007", orderId: "ord-production-return-new-007" },
    client,
  });

  assert.equal(journal.totalDebit.toFixed(2), journal.totalCredit.toFixed(2));
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2160").debit.toFixed(2), "226.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "5100").credit.toFixed(2), "200.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "1150").credit.toFixed(2), "26.00");
  assert.equal(journal.lines.some((line) => line.account.accountCode === "1140"), false);
  const supplierCredit = state.documents.find((document) => document.documentType === "CREDIT_NOTE");
  assert.equal(supplierCredit.originalAmount.toFixed(2), "226.00");
});

test("marketing CPA redemption posts marketing expense and partner payable", async () => {
  const { client, state } = createComprehensiveHarness();

  const mockRedemption = {
    id: "red-001",
    cardId: "card-001",
    partnerId: "partner-001",
    redeemedAt: new Date(),
  };

  const mockCampaign = {
    id: "camp-001",
    marketingPartnerId: "partner-001",
    cpaRate: 150, // Rs 150 per redemption
  };

  const mockPartner = {
    id: "partner-001",
    name: "Pokhara Food Hub",
  };

  const journal = await postMarketingCpaRedemptionAccounting({
    redemption: mockRedemption,
    campaign: mockCampaign,
    partner: mockPartner,
    client,
  });

  assert.ok(journal);
  assert.equal(journal.sourceType, "MARKETING_CPA");
  assert.equal(journal.totalDebit.toFixed(2), "150.00");
  assert.equal(journal.totalCredit.toFixed(2), "150.00");

  const cpaExpLine = journal.lines.find((l) => l.account.accountCode === "6420");
  const partnerApLine = journal.lines.find((l) => l.account.accountCode === "2170");

  assert.equal(cpaExpLine.debit.toFixed(2), "150.00");
  assert.equal(partnerApLine.credit.toFixed(2), "150.00");
  assert.equal(state.documents.length, 1);
  assert.equal(state.documents[0].documentType, "BILL");
  assert.equal(state.documents[0].side, "PAYABLE");
  assert.equal(state.documents[0].sourceType, "MARKETING_CPA");
  assert.equal(state.documents[0].sourceId, mockRedemption.id);
  assert.equal(state.documents[0].originalAmount.toFixed(2), "150.00");
  assert.equal(state.documents[0].partyId, partnerApLine.accountingPartyId);

  const replayedJournal = await postMarketingCpaRedemptionAccounting({
    redemption: mockRedemption,
    campaign: mockCampaign,
    partner: mockPartner,
    client,
  });
  assert.equal(replayedJournal.id, journal.id);
  assert.equal(state.documents.length, 1);
});

test("marketing CPA posting uses the redemption snapshot instead of a later campaign rate", async () => {
  const { client, state } = createComprehensiveHarness();
  const journal = await postMarketingCpaRedemptionAccounting({
    redemption: {
      id: "red-snapshot",
      cardId: "card-001",
      redeemedAt: new Date(),
      cpaRateSnapshot: "125.75",
    },
    campaign: { marketingPartnerId: "partner-001", cpaRate: 999 },
    partner: { id: "partner-001", name: "Pokhara Food Hub" },
    client,
  });

  assert.equal(journal.totalDebit.toFixed(2), "125.75");
  assert.equal(journal.totalCredit.toFixed(2), "125.75");
  assert.equal(state.documents[0].originalAmount.toFixed(2), "125.75");
});

test("marketing CPA posting requires a partner before creating accounting records", async () => {
  const { client, state } = createComprehensiveHarness();

  await assert.rejects(
    postMarketingCpaRedemptionAccounting({
      redemption: { id: "red-no-partner", redeemedAt: new Date() },
      campaign: { cpaRate: 150 },
      client,
    }),
    /requires a marketing partner/,
  );

  assert.equal(state.entries.length, 0);
  assert.equal(state.documents.length, 0);
});

test("delivered sale rejects malformed source items instead of posting without item costs", async () => {
  const { client, state } = createComprehensiveHarness();

  await assert.rejects(
    postDeliveredOrderAccounting({
      id: "ord-invalid-items",
      amount: 113,
      paymentMethod: "ONLINE_BANK",
      items: "{not-valid-json",
    }, { client }),
    /Delivered-sale accounting contains invalid order-item JSON/,
  );
  assert.equal(state.entries.length, 0);
});

test("delivered sale propagates manufacturer lookup failures", async () => {
  const { client, state } = createComprehensiveHarness();
  client.manufacturer.findUnique = async () => {
    throw new Error("Manufacturer lookup unavailable.");
  };

  await assert.rejects(
    postDeliveredOrderAccounting({
      id: "ord-manufacturer-lookup-failure",
      manufacturerId: "mfg-001",
      amount: 113,
      paymentMethod: "ONLINE_BANK",
      items: [{
        manufacturerId: "mfg-001",
        quantity: 1,
        agreedUnitCogsVatInclusiveAtAcceptance: 50,
      }],
    }, { client }),
    /Manufacturer lookup unavailable/,
  );
  assert.equal(state.entries.length, 0);
});

test("marketing CPA poster propagates partner lookup failures", async () => {
  const { client, state } = createComprehensiveHarness();
  client.marketingPartner.findUnique = async () => {
    throw new Error("Marketing partner lookup unavailable.");
  };

  await assert.rejects(
    postMarketingCpaRedemptionAccounting({
      redemption: { id: "red-partner-lookup-failure", cardId: "card-001", redeemedAt: new Date() },
      campaign: { marketingPartnerId: "partner-001", cpaRate: 150 },
      client,
    }),
    /Marketing partner lookup unavailable/,
  );
  assert.equal(state.entries.length, 0);
});

test("NCM carrier settlement clears COD receivable and books carrier expense", async () => {
  const { client } = createComprehensiveHarness();

  const mockSettlement = {
    id: "settle-001",
    ncmTicketId: 10045,
    codCollected: 10000,
    deliveryFeeActual: 350,
    settledAt: new Date(),
  };

  const journal = await postNcmSettlementAccounting({ settlement: mockSettlement, client });

  assert.ok(journal);
  assert.equal(journal.sourceType, "NCM_SETTLEMENT");
  assert.equal(journal.totalDebit.toFixed(2), "10000.00");
  assert.equal(journal.totalCredit.toFixed(2), "10000.00");

  const bankLine = journal.lines.find((l) => l.account.accountCode === "1120");
  const feeLine = journal.lines.find((l) => l.account.accountCode === "6430");
  const codLine = journal.lines.find((l) => l.account.accountCode === "1170");

  assert.equal(bankLine.debit.toFixed(2), "9650.00"); // 10,000 - 350
  assert.equal(feeLine.debit.toFixed(2), "350.00");
  assert.equal(codLine.credit.toFixed(2), "10000.00");
});

test("return logistics payable and expense journal can post in its source transaction", async () => {
  const { client } = createComprehensiveHarness();
  client.customerReturn = {
    findUnique: async () => ({ deliveryRoute: "NCM", distributorId: null }),
  };
  const journal = await postReturnExchangeSettlementAccounting({
    operation: "RETURN",
    requestId: "return-logistics-001",
    payable: {
      title: "Return logistics settlement",
      payeeName: "NCM",
      totalAmount: new Prisma.Decimal("42.00"),
      createdAt: new Date("2026-10-01T00:00:00.000Z"),
    },
    client,
  });

  assert.equal(journal.status, "POSTED");
  assert.equal(journal.totalDebit.toFixed(2), "42.00");
  assert.equal(journal.totalCredit.toFixed(2), "42.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "6430").debit.toFixed(2), "42.00");
  assert.equal(journal.lines.find((line) => line.account.accountCode === "2180").credit.toFixed(2), "42.00");
});
