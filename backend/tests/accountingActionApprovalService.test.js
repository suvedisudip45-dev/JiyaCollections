import test from "node:test";
import assert from "node:assert/strict";
import {
  requestAccountingActionApproval,
  reviewAccountingActionApproval,
} from "../services/accountingActionApprovalService.js";

const createApprovalClient = () => {
  const state = {
    approval: null,
    events: [],
    accountCalls: [],
    backfillDelivery: null,
    deliveryAccountingEvent: null,
    financialAccount: {
      id: "treasury-1",
      accountType: "BANK",
      accountingAccountId: "gl-old",
      accountName: "Operating Bank",
    },
  };
  const tx = {
    accountingActionApproval: {
      findUnique: async ({ where }) => {
        if (where.requestKey) return state.approval?.requestKey === where.requestKey ? state.approval : null;
        if (where.id) return state.approval?.id === where.id ? { ...state.approval, events: [...state.events] } : null;
        return null;
      },
      create: async ({ data }) => {
        state.approval = { id: "approval-1", ...data, status: "PENDING", createdAt: new Date() };
        return state.approval;
      },
      updateMany: async ({ where, data }) => {
        if (state.approval?.id !== where.id || state.approval.status !== where.status) return { count: 0 };
        state.approval = { ...state.approval, ...data };
        return { count: 1 };
      },
    },
    accountingActionApprovalEvent: {
      create: async ({ data }) => {
        const event = { id: `event-${state.events.length + 1}`, ...data, createdAt: new Date() };
        state.events.push(event);
        return event;
      },
    },
    systemAuditOutbox: {
      create: async ({ data }) => ({ id: data.id }),
    },
    account: {
      findUnique: async (args) => {
        state.accountCalls.push(["findUnique", args]);
        if (args.where.id === "gl-bank") {
          return {
            id: "gl-bank",
            accountCode: "1120",
            accountName: "Bank",
            accountType: "ASSET",
            normalBalance: "DEBIT",
            isActive: true,
            subAccounts: [],
          };
        }
        return null;
      },
      create: async ({ data }) => {
        state.accountCalls.push(["create", data]);
        return { id: "account-1", ...data };
      },
    },
    financialAccount: {
      findUnique: async ({ where }) => state.financialAccount?.id === where.id ? { ...state.financialAccount } : null,
      updateMany: async ({ where, data }) => {
        if (state.financialAccount?.id !== where.id ||
            state.financialAccount.accountingAccountId !== where.accountingAccountId) return { count: 0 };
        state.financialAccount = { ...state.financialAccount, ...data };
        return { count: 1 };
      },
      create: async ({ data }) => {
        state.financialAccount = { id: "treasury-created", ...data };
        return state.financialAccount;
      },
    },
    deliveryOrder: {
      findUnique: async () => state.backfillDelivery,
    },
    accountingEvent: {
      findUnique: async () => state.deliveryAccountingEvent,
      findFirst: async () => null,
      upsert: async ({ create }) => {
        state.deliveryAccountingEvent = { id: "delivery-event-1", ...create };
        return state.deliveryAccountingEvent;
      },
    },
    journalEntry: {
      findUnique: async () => null,
      findFirst: async () => null,
    },
    accountingDocument: {
      findFirst: async () => null,
    },
  };
  return {
    state,
    client: { $transaction: async (callback) => callback(tx) },
  };
};

const coaPayload = {
  accountCode: "6450",
  accountName: "Approved Test Account",
  accountType: "EXPENSE",
  reason: "Required for the approved management reporting structure.",
};

test("maker cannot review their own accounting action", async () => {
  const { client } = createApprovalClient();
  const submitted = await requestAccountingActionApproval({
    actionType: "COA_CREATE",
    requestKey: "maker-checker-self-review",
    payload: coaPayload,
    actor: { accountId: "maker-1", role: "ADMIN" },
    client,
  });

  await assert.rejects(
    reviewAccountingActionApproval({
      approvalId: submitted.approvalRequest.id,
      decision: "APPROVE",
      reason: "Reviewed the account request.",
      actor: { accountId: "maker-1", role: "ADMIN" },
      client,
    }),
    (error) => error.code === "MAKER_CANNOT_REVIEW",
  );
});

test("rejecting an accounting request does not execute its accounting change", async () => {
  const { client, state } = createApprovalClient();
  const submitted = await requestAccountingActionApproval({
    actionType: "COA_CREATE",
    requestKey: "maker-checker-reject",
    payload: coaPayload,
    actor: { accountId: "maker-2", role: "ADMIN" },
    client,
  });

  const result = await reviewAccountingActionApproval({
    approvalId: submitted.approvalRequest.id,
    decision: "REJECT",
    reason: "The account is not part of the approved chart.",
    actor: { accountId: "reviewer-2", role: "ADMIN" },
    client,
  });

  assert.equal(result.approvalRequest.status, "REJECTED");
  assert.deepEqual(state.accountCalls, []);
});

test("an independent approval executes the chart change and records both actors", async () => {
  const { client, state } = createApprovalClient();
  const submitted = await requestAccountingActionApproval({
    actionType: "COA_CREATE",
    requestKey: "maker-checker-approve",
    payload: coaPayload,
    actor: { accountId: "maker-3", role: "ADMIN" },
    client,
  });

  const result = await reviewAccountingActionApproval({
    approvalId: submitted.approvalRequest.id,
    decision: "APPROVE",
    reason: "Approved against the management authorization.",
    actor: { accountId: "reviewer-3", role: "ADMIN" },
    client,
  });

  assert.equal(result.approvalRequest.status, "APPROVED");
  assert.equal(result.approvalRequest.makerAccountId, "maker-3");
  assert.equal(result.approvalRequest.reviewerAccountId, "reviewer-3");
  assert.equal(state.accountCalls.filter(([method]) => method === "create").length, 1);
  assert.equal(state.events.length, 2);
});

test("reusing a request key with changed accounting details is rejected", async () => {
  const { client } = createApprovalClient();
  await requestAccountingActionApproval({
    actionType: "COA_CREATE",
    requestKey: "maker-checker-payload-conflict",
    payload: coaPayload,
    actor: { accountId: "maker-4", role: "ADMIN" },
    client,
  });

  await assert.rejects(
    requestAccountingActionApproval({
      actionType: "COA_CREATE",
      requestKey: "maker-checker-payload-conflict",
      payload: { ...coaPayload, accountName: "Different Account" },
      actor: { accountId: "maker-4", role: "ADMIN" },
      client,
    }),
    (error) => error.code === "IDEMPOTENCY_KEY_REUSED",
  );
});

test("settlement correction approval enforces maker-checker and exact request replay", async () => {
  const { client } = createApprovalClient();
  const payload = {
    type: "PAYABLE",
    recordId: "payable-1",
    payoutId: "payout-1",
    correctionMode: "RETURNED_FUNDS",
    reason: "Supplier returned the settlement.",
    evidenceReference: "BANK-RETURN-1",
    cashTransactionId: null,
  };
  const submitted = await requestAccountingActionApproval({
    actionType: "SETTLEMENT_CORRECTION",
    requestKey: "payable-correction-request",
    payload,
    actor: { accountId: "correction-maker", role: "ADMIN" },
    client,
  });

  const replay = await requestAccountingActionApproval({
    actionType: "SETTLEMENT_CORRECTION",
    requestKey: "payable-correction-request",
    payload,
    actor: { accountId: "correction-maker", role: "ADMIN" },
    client,
  });

  assert.equal(submitted.isReplay, false);
  assert.equal(replay.isReplay, true);
  await assert.rejects(
    requestAccountingActionApproval({
      actionType: "SETTLEMENT_CORRECTION",
      requestKey: "payable-correction-request",
      payload: { ...payload, evidenceReference: "BANK-RETURN-CHANGED" },
      actor: { accountId: "correction-maker", role: "ADMIN" },
      client,
    }),
    (error) => error.code === "IDEMPOTENCY_KEY_REUSED",
  );
  await assert.rejects(
    reviewAccountingActionApproval({
      approvalId: submitted.approvalRequest.id,
      decision: "APPROVE",
      reason: "I reviewed the supplier correction.",
      actor: { accountId: "correction-maker", role: "ADMIN" },
      client,
    }),
    (error) => error.code === "MAKER_CANNOT_REVIEW",
  );
});

test("historical NCM sale recovery queues only after an independent approval", async () => {
  const { client, state } = createApprovalClient();
  state.backfillDelivery = {
    id: "delivery-1",
    orderId: "order-legacy",
    ncmOrderId: 401,
    state: "DELIVERED",
    deliveredAt: new Date("2026-10-16T10:00:00.000Z"),
    ncmReconciliationRequired: false,
    customerDeliveryCharge: 22.6,
    order: {
      id: "order-legacy",
      orderReference: "ORD-LEGACY",
      amount: 226,
      deliveryFee: 22.6,
      items: [{ productId: "product-1", quantity: 1, unitPrice: 203.4, unitCost: 100 }],
      payment: false,
      paymentMethod: "COD",
      status: "Delivered",
      fulfillmentStatus: "delivered",
      cancelledAt: null,
    },
  };
  const submitted = await requestAccountingActionApproval({
    actionType: "NCM_DELIVERY_SALE_BACKFILL",
    requestKey: "ncm-delivery-recovery",
    payload: {
      orderIds: ["order-legacy"],
      reason: "Delivery confirmation and NCM COD settlement were reconciled to source evidence.",
    },
    actor: { accountId: "recovery-maker", role: "ADMIN" },
    client,
  });

  assert.equal(state.deliveryAccountingEvent, null);
  const result = await reviewAccountingActionApproval({
    approvalId: submitted.approvalRequest.id,
    decision: "APPROVE",
    reason: "Verified delivery and settlement evidence.",
    actor: { accountId: "recovery-reviewer", role: "ADMIN" },
    client,
  });

  assert.equal(result.approvalRequest.status, "APPROVED");
  assert.equal(result.approvalRequest.resultSnapshot.queuedCount, 1);
  assert.equal(state.deliveryAccountingEvent.idempotencyKey, "DELIVERY_SALE:order-legacy");
  assert.equal(state.deliveryAccountingEvent.status, "PENDING");
});

test("Treasury GL mapping is unchanged until an independent Admin approves it", async () => {
  const { client, state } = createApprovalClient();
  const submitted = await requestAccountingActionApproval({
    actionType: "TREASURY_GL_MAPPING",
    requestKey: "treasury-mapping-approval",
    payload: {
      financialAccountId: "treasury-1",
      accountingAccountId: "gl-bank",
      reason: "Align the operating bank account with the approved bank control account.",
    },
    actor: { accountId: "treasury-maker", role: "ADMIN" },
    client,
  });

  assert.equal(state.financialAccount.accountingAccountId, "gl-old");
  await reviewAccountingActionApproval({
    approvalId: submitted.approvalRequest.id,
    decision: "APPROVE",
    reason: "Verified against the bank account documentation.",
    actor: { accountId: "treasury-reviewer", role: "ADMIN" },
    client,
  });
  assert.equal(state.financialAccount.accountingAccountId, "gl-bank");
});

test("Treasury account creation and its GL mapping wait for independent approval", async () => {
  const { client, state } = createApprovalClient();
  const submitted = await requestAccountingActionApproval({
    actionType: "TREASURY_ACCOUNT_CREATE",
    requestKey: "treasury-account-creation-approval",
    payload: {
      accountName: "New Operating Bank",
      accountType: "BANK",
      bankName: "Example Bank",
      accountNumber: "123456",
      accountingAccountId: "gl-bank",
      reason: "Establish a dedicated operating account for approved business receipts.",
    },
    actor: { accountId: "treasury-create-maker", role: "ADMIN" },
    client,
  });

  assert.equal(state.financialAccount.id, "treasury-1");
  await reviewAccountingActionApproval({
    approvalId: submitted.approvalRequest.id,
    decision: "APPROVE",
    reason: "Verified account setup and mapped GL classification.",
    actor: { accountId: "treasury-create-reviewer", role: "ADMIN" },
    client,
  });
  assert.equal(state.financialAccount.id, "treasury-created");
  assert.equal(state.financialAccount.accountingAccountId, "gl-bank");
  assert.equal(state.financialAccount.currentBalance, 0);
});

test("NCM remittance confirmation is queued with its selected settlements and deposit details", async () => {
  const { client } = createApprovalClient();
  const submitted = await requestAccountingActionApproval({
    actionType: "NCM_SETTLEMENT_CONFIRM",
    requestKey: "ncm-remittance-review",
    payload: {
      settlementIds: ["settlement-1", "settlement-2"],
      financialAccountId: "treasury-1",
      actualNetDeposit: "1250.00",
      reference: "BANK-REF-2026-01",
      evidenceUrl: "https://example.com/ncm-bank-evidence.jpg",
      notes: "Carrier remittance for the selected COD orders.",
      reason: "Reconcile the carrier deposit against the selected NCM COD orders.",
    },
    actor: { accountId: "ncm-maker", role: "ADMIN" },
    client,
  });

  assert.equal(submitted.approvalRequest.actionType, "NCM_SETTLEMENT_CONFIRM");
  assert.equal(submitted.approvalRequest.status, "PENDING");
  assert.equal(submitted.approvalRequest.payload.evidenceUrl, "https://example.com/ncm-bank-evidence.jpg");
});

test("NCM remittance approval requires the actual deposit and bank reference before queueing", async () => {
  const { client, state } = createApprovalClient();
  const payload = {
    settlementIds: ["settlement-1"],
    financialAccountId: "treasury-1",
    expectedNetDeposit: "1250.00",
    reference: "BANK-REF-2026-01",
    evidenceUrl: "https://example.com/ncm-bank-evidence.jpg",
    notes: "Carrier remittance for the selected COD orders.",
    reason: "Reconcile the carrier deposit against the selected NCM COD orders.",
  };

  await assert.rejects(
    requestAccountingActionApproval({
      actionType: "NCM_SETTLEMENT_CONFIRM",
      requestKey: "ncm-remittance-expected-only",
      payload,
      actor: { accountId: "ncm-maker", role: "ADMIN" },
      client,
    }),
    (error) => error.code === "INVALID_NET_DEPOSIT",
  );
  await assert.rejects(
    requestAccountingActionApproval({
      actionType: "NCM_SETTLEMENT_CONFIRM",
      requestKey: "ncm-remittance-no-bank-reference",
      payload: { ...payload, actualNetDeposit: "1250.00", reference: "" },
      actor: { accountId: "ncm-maker", role: "ADMIN" },
      client,
    }),
    (error) => error.code === "NCM_BANK_REFERENCE_REQUIRED",
  );
  await assert.rejects(
    requestAccountingActionApproval({
      actionType: "NCM_SETTLEMENT_CONFIRM",
      requestKey: "ncm-remittance-excess-precision",
      payload: { ...payload, actualNetDeposit: "1250.001" },
      actor: { accountId: "ncm-maker", role: "ADMIN" },
      client,
    }),
    (error) => error.code === "INVALID_NET_DEPOSIT",
  );
  assert.equal(state.approval, null);
});

test("NCM remittance approval requires valid HTTPS bank evidence before queueing", async () => {
  const { client, state } = createApprovalClient();
  const payload = {
    settlementIds: ["settlement-1"],
    financialAccountId: "treasury-1",
    actualNetDeposit: "1250.00",
    reference: "BANK-REF-2026-01",
    notes: "Carrier remittance for the selected COD orders.",
    reason: "Reconcile the carrier deposit against the selected NCM COD orders.",
  };
  for (const [index, evidenceUrl] of [undefined, "http://example.com/ncm-bank-evidence.jpg"].entries()) {
    await assert.rejects(
      requestAccountingActionApproval({
        actionType: "NCM_SETTLEMENT_CONFIRM",
        requestKey: `ncm-remittance-invalid-evidence-${index}`,
        payload: { ...payload, evidenceUrl },
        actor: { accountId: "ncm-maker", role: "ADMIN" },
        client,
      }),
      (error) => error.code === (evidenceUrl ? "NCM_BANK_EVIDENCE_INVALID" : "ACCOUNTING_APPROVAL_ERROR"),
    );
  }
  assert.equal(state.approval, null);
});

test("distributor refund netting is queued instead of executing during the request", async () => {
  const { client } = createApprovalClient();
  const submitted = await requestAccountingActionApproval({
    actionType: "DISTRIBUTOR_REFUND_NETTING",
    requestKey: "distributor-refund-netting-review",
    payload: {
      distributorId: "distributor-1",
      amount: "50.00",
      reason: "Apply the separately approved agreement to the open COD balance.",
    },
    actor: { accountId: "netting-maker", role: "ADMIN" },
    client,
  });

  assert.equal(submitted.approvalRequest.actionType, "DISTRIBUTOR_REFUND_NETTING");
  assert.equal(submitted.approvalRequest.status, "PENDING");
});

test("NCM variance resolution requires a reason before it can enter the approval queue", async () => {
  const { client, state } = createApprovalClient();
  await assert.rejects(
    requestAccountingActionApproval({
      actionType: "NCM_VARIANCE_RESOLUTION",
      requestKey: "ncm-variance-missing-reason",
      payload: {
        batchId: "batch-1",
        action: "COLLECT_SHORTFALL",
        amount: "75.00",
        financialAccountId: "treasury-1",
        reference: "BANK-REF-2026-02",
        notes: "",
      },
      actor: { accountId: "ncm-maker-2", role: "ADMIN" },
      client,
    }),
    (error) => error.code === "ACCOUNTING_APPROVAL_ERROR",
  );
  assert.equal(state.approval, null);
});

test("NCM penalty write-off enters the independent approval queue", async () => {
  const { client } = createApprovalClient();
  const submitted = await requestAccountingActionApproval({
    actionType: "NCM_VARIANCE_RESOLUTION",
    requestKey: "ncm-penalty-writeoff",
    payload: {
      batchId: "batch-penalty",
      action: "WRITE_OFF_SHORTFALL",
      amount: "39.00",
      reference: "NCM-PENALTY-39",
      notes: "Documented penalty confirmed against the carrier statement.",
    },
    actor: { accountId: "ncm-maker-3", role: "ADMIN" },
    client,
  });

  assert.equal(submitted.approvalRequest.actionType, "NCM_VARIANCE_RESOLUTION");
  assert.equal(submitted.approvalRequest.status, "PENDING");
});

test("supplier-credit, loan-repayment, and share-buyback actions enter the approval queue", async () => {
  const requests = [
    {
      actionType: "MANUFACTURER_CREDIT_APPLICATION",
      payload: {
        manufacturerId: "manufacturer-1",
        creditDocumentId: "credit-1",
        billDocumentId: "bill-1",
        amount: "20.00",
        reason: "Apply the verified return credit to this bill.",
      },
    },
    {
      actionType: "COLLABORATION_CREDIT_APPLICATION",
      payload: {
        creditDocumentId: "partner-credit-1",
        invoiceDocumentId: "partner-invoice-1",
        amount: "15.00",
        reason: "Apply the source-linked credit to this later invoice.",
      },
    },
    {
      actionType: "LOAN_REPAYMENT",
      payload: {
        liabilityId: "loan-1",
        repaymentAmount: "110.00",
        principalPortion: "100.00",
        interestPortion: "10.00",
        fromAccountId: "treasury-1",
        reason: "Repay the approved principal and interest amounts.",
      },
    },
    {
      actionType: "SHARE_BUYBACK",
      payload: {
        sellerPartnerId: "shareholder-1",
        sharesToTransfer: "10",
        sharePrice: "100",
        fromTreasuryAccountId: "treasury-1",
        reason: "Retire the approved share repurchase.",
      },
    },
  ];

  for (const [index, request] of requests.entries()) {
    const { client } = createApprovalClient();
    const submitted = await requestAccountingActionApproval({
      ...request,
      requestKey: `additional-financial-action-${index}`,
      actor: { accountId: `maker-${index}`, role: "ADMIN" },
      client,
    });
    assert.equal(submitted.approvalRequest.actionType, request.actionType);
    assert.equal(submitted.approvalRequest.status, "PENDING");
  }
});

test("supplier returns require a reason and enter the approval queue", async () => {
  const { client, state } = createApprovalClient();
  const payload = {
    requestKey: "supplier-return-request",
    supplierName: "Example Textiles",
    supplierReference: "RET-2026-001",
    settlementType: "CREDIT_NOTE_OFFSET_PAYABLE",
    reason: "Return defective fabric from the inspected shipment.",
    items: [{ productId: "product-1", name: "Cotton fabric", quantity: 2, unitCostPrice: "125.00" }],
  };

  await assert.rejects(
    requestAccountingActionApproval({
      actionType: "SUPPLIER_RETURN_CREATE",
      requestKey: "supplier-return-missing-reason",
      payload: { ...payload, reason: "" },
      actor: { accountId: "supplier-return-maker", role: "ADMIN" },
      client,
    }),
    (error) => error.code === "ACCOUNTING_APPROVAL_ERROR",
  );
  assert.equal(state.approval, null);

  const submitted = await requestAccountingActionApproval({
    actionType: "SUPPLIER_RETURN_CREATE",
    requestKey: payload.requestKey,
    payload,
    actor: { accountId: "supplier-return-maker", role: "ADMIN" },
    client,
  });

  assert.equal(submitted.approvalRequest.actionType, "SUPPLIER_RETURN_CREATE");
  assert.equal(submitted.approvalRequest.status, "PENDING");
  assert.equal(state.events[0].eventType, "SUBMITTED");
});

test("paid expenses and Other Income enter the independent approval queue with normalized amounts", async () => {
  const directIncomeClient = createApprovalClient();
  const income = await requestAccountingActionApproval({
    actionType: "DIRECT_INCOME_RECEIPT",
    requestKey: "other-income-approval-1",
    payload: {
      title: "Other receipt",
      amount: "12.34",
      toAccountId: "treasury-1",
      payerName: "Verified source",
      date: "2026-01-02T03:04:05.000Z",
    },
    actor: { accountId: "income-maker", role: "ADMIN" },
    client: directIncomeClient.client,
  });
  assert.equal(income.approvalRequest.status, "PENDING");
  assert.equal(income.approvalRequest.payload.amount, "12.34");
  assert.equal(income.approvalRequest.payloadHash.length, 64);

  const expenseClient = createApprovalClient();
  const expense = await requestAccountingActionApproval({
    actionType: "PAID_OPERATING_EXPENSE",
    requestKey: "paid-expense-approval-1",
    payload: {
      title: "Office supplies",
      category: "MISCELLANEOUS",
      amount: "45.75",
      isVatBill: false,
      vatAmount: "0.00",
      date: "2026-01-02T03:04:05.000Z",
      paymentAccountId: "treasury-1",
      paymentMethod: "BANK_TRANSFER",
      vendorName: "Office supplier",
      requestPayloadHash: "a".repeat(64),
    },
    actor: { accountId: "expense-maker", role: "ADMIN" },
    client: expenseClient.client,
  });
  assert.equal(expense.approvalRequest.status, "PENDING");
  assert.equal(expense.approvalRequest.payload.amount, "45.75");
  assert.equal(expense.approvalRequest.payload.requestPayloadHash, "a".repeat(64));
});

test("open party obligation adjustments enter maker-checker approval with normalized balances", async () => {
  const { client, state } = createApprovalClient();
  const submitted = await requestAccountingActionApproval({
    actionType: "PARTY_OPEN_OBLIGATION_ADJUSTMENT",
    requestKey: "party-obligation-adjustment-1",
    payload: {
      documentId: "document-1",
      adjustmentAmount: "25.00",
      expectedOriginalAmount: "100.00",
      expectedAllocatedAmount: "25.00",
      expectedRemainingAmount: "75.00",
      offsetAllocations: [
        { accountId: "expense-account-1", amount: "15.00" },
        { accountId: "inventory-account-1", amount: "10.00" },
      ],
      reason: "Corrected against the approved supplier invoice.",
      evidenceReference: "INV-2026-125",
    },
    actor: { accountId: "obligation-maker", role: "ADMIN" },
    client,
  });

  assert.equal(submitted.approvalRequest.actionType, "PARTY_OPEN_OBLIGATION_ADJUSTMENT");
  assert.equal(submitted.approvalRequest.status, "PENDING");
  assert.equal(submitted.approvalRequest.payload.adjustmentAmount, "25.00");
  assert.equal(submitted.approvalRequest.payload.expectedAllocatedAmount, "25.00");
  assert.equal(submitted.approvalRequest.payload.offsetAllocations.length, 2);
  assert.equal(state.events[0].eventType, "SUBMITTED");
});

test("open party obligation adjustments reject offset splits that do not equal the signed change", async () => {
  const { client, state } = createApprovalClient();
  await assert.rejects(
    requestAccountingActionApproval({
      actionType: "PARTY_OPEN_OBLIGATION_ADJUSTMENT",
      requestKey: "party-obligation-adjustment-invalid-split",
      payload: {
        documentId: "document-1",
        adjustmentAmount: "-25.00",
        expectedOriginalAmount: "100.00",
        expectedAllocatedAmount: "25.00",
        expectedRemainingAmount: "75.00",
        offsetAllocations: [
          { accountId: "expense-account-1", amount: "10.00" },
          { accountId: "inventory-account-1", amount: "10.00" },
        ],
        reason: "Corrected against the approved supplier invoice.",
        evidenceReference: "INV-2026-125",
      },
      actor: { accountId: "obligation-maker", role: "ADMIN" },
      client,
    }),
    /must add up exactly/i,
  );
  assert.equal(state.approval, null);
});
