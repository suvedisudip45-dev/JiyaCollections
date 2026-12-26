import assert from "node:assert/strict";
import test from "node:test";
import {
  listAdminDistributorDamageLossCases,
  reviewDistributorDamageLossCase,
} from "../services/distributorDamageLossClaimService.js";

const makeClient = (discrepancy) => {
  const state = {
    claims: [],
    reviews: [],
    discrepancyUpdates: [],
    audits: [],
    journals: [],
    documents: [],
  };
  const client = {
    $transaction: async (callback) => callback(client),
    distributorDamageLossClaim: {
      findUnique: async ({ where }) => state.claims.find((claim) => claim.requestKey === where.requestKey) || null,
      create: async ({ data }) => {
        const claim = { ...data };
        state.claims.push(claim);
        return claim;
      },
      update: async ({ where, data }) => {
        const claim = state.claims.find((item) => item.id === where.id);
        Object.assign(claim, data);
        return claim;
      },
    },
    inventoryDiscrepancy: {
      findFirst: async () => discrepancy,
      update: async ({ where, data }) => {
        state.discrepancyUpdates.push({ where, data });
        return { ...discrepancy, ...data };
      },
    },
    inventoryDiscrepancyReview: {
      create: async ({ data }) => {
        state.reviews.push(data);
        return data;
      },
    },
    distributor: {
      findUniqueOrThrow: async () => ({ id: "dist-1", name: "Store One" }),
    },
  };
  return { client, state };
};

const runReview = (decision, { amount = "0", requestKey = "request-1" } = {}) => {
  const discrepancy = {
    id: "disc-1",
    distributorId: "dist-1",
    status: "UNDER_REVIEW",
    financialResponsibleParty: "PLATFORM",
    damageClaimLine: null,
  };
  const { client, state } = makeClient(discrepancy);
  const journalPoster = async (journal) => {
    state.journals.push(journal);
    const entry = { id: `journal-${state.journals.length}`, status: "POSTED" };
    if (journal.afterPost) await journal.afterPost(client, entry);
    return entry;
  };
  const documentService = async (document) => {
    const created = { id: `document-${state.documents.length + 1}`, ...document };
    state.documents.push(created);
    return created;
  };
  const auditWriter = async (_actor, event) => {
    state.audits.push(event);
  };
  const resultPromise = reviewDistributorDamageLossCase({
    distributorId: "dist-1",
    discrepancyId: "disc-1",
    requestKey,
    decision,
    amount,
    reason: "Admin adjudication based on the submitted evidence.",
    evidence: ["evidence-ref-1"],
  }, { accountId: "admin-1" }, {
    client,
    partyResolver: async () => ({ id: "party-1" }),
    journalPoster,
    documentService,
    auditWriter,
  });
  return { resultPromise, state };
};

test("damage/loss case list selects only valid StockTransfer fields", async () => {
  let discrepancyQuery;
  const expectedDiscrepancy = { id: "disc-1", stockTransfer: { id: "transfer-1" } };
  const expectedClaim = { id: "claim-1" };
  const result = await listAdminDistributorDamageLossCases("dist-1", {
    client: {
      distributor: { findUnique: async () => ({ id: "dist-1" }) },
      inventoryDiscrepancy: {
        findMany: async (query) => {
          discrepancyQuery = query;
          return [expectedDiscrepancy];
        },
      },
      distributorDamageLossClaim: { findMany: async () => [expectedClaim] },
    },
  });

  assert.deepEqual(discrepancyQuery.include.stockTransfer.select, { id: true });
  assert.deepEqual(result, {
    discrepancies: [expectedDiscrepancy],
    claims: [expectedClaim],
  });
});

test("company-approved compensation creates a payable and company loss journal", async () => {
  const { resultPromise, state } = runReview("COMPANY_COMPENSATION", { amount: "125.50" });
  const result = await resultPromise;

  assert.equal(result.claim.status, "POSTED");
  assert.equal(state.documents[0].documentType, "BILL");
  assert.equal(state.documents[0].side, "PAYABLE");
  assert.equal(state.journals[0].lines[0].mappingKey, "INVENTORY_DAMAGE_LOSS");
  assert.equal(state.journals[0].lines[0].debit.toString(), "125.5");
  assert.equal(state.journals[0].lines[1].mappingKey, "DISTRIBUTOR_PAYABLE");
  assert.equal(state.journals[0].lines[1].accountingPartyId, "party-1");
  assert.equal(state.discrepancyUpdates[0].data.financialResponsibleParty, "PLATFORM");
  assert.equal(state.discrepancyUpdates[0].data.platformLossAmount.toString(), "125.5");
  assert.equal(state.reviews.length, 1);
});

test("distributor liability creates a separate receivable without earnings or deposit offsets", async () => {
  const { resultPromise, state } = runReview("DISTRIBUTOR_LIABILITY", { amount: "40.00" });
  const result = await resultPromise;

  assert.equal(result.claim.status, "POSTED");
  assert.equal(state.documents[0].documentType, "INVOICE");
  assert.equal(state.documents[0].side, "RECEIVABLE");
  assert.equal(state.journals[0].lines[0].mappingKey, "DISTRIBUTOR_DAMAGE_RECEIVABLE");
  assert.equal(state.journals[0].lines[0].accountingPartyId, "party-1");
  assert.equal(state.journals[0].lines[1].mappingKey, "INVENTORY_DAMAGE_LOSS");
  assert.equal(state.discrepancyUpdates[0].data.financialResponsibleParty, "DISTRIBUTOR");
  assert.equal(state.discrepancyUpdates[0].data.platformLossAmount.toString(), "0");
  assert.equal(Object.keys(state).some((key) => /offset|deposit|earning/i.test(key)), false);
});

test("a repeated request key returns the existing decision and conflicting content is rejected", async () => {
  const first = runReview("NO_FINANCIAL_SETTLEMENT");
  const result = await first.resultPromise;
  const replay = await reviewDistributorDamageLossCase({
    distributorId: "dist-1",
    discrepancyId: "disc-1",
    requestKey: "request-1",
    decision: "NO_FINANCIAL_SETTLEMENT",
    amount: "0",
    reason: "Admin adjudication based on the submitted evidence.",
    evidence: ["evidence-ref-1"],
  }, { accountId: "admin-1" }, {
    client: {
      $transaction: async (callback) => callback({
        distributorDamageLossClaim: {
          findUnique: async () => result.claim,
        },
      }),
    },
  });

  test("no-financial-settlement leaves responsibility undetermined without a party role", async () => {
    const { resultPromise, state } = runReview("NO_FINANCIAL_SETTLEMENT", { amount: "0" });
    const result = await resultPromise;

    assert.equal(result.claim.status, "NO_FINANCIAL_SETTLEMENT");
    assert.equal(state.discrepancyUpdates[0].data.financialResponsibleParty, "UNDETERMINED");
    assert.equal(state.discrepancyUpdates[0].data.responsiblePartyRole, null);
    assert.equal(state.journals.length, 0);
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.claim.id, result.claim.id);

  await assert.rejects(() => reviewDistributorDamageLossCase({
    distributorId: "dist-1",
    discrepancyId: "disc-1",
    requestKey: "request-1",
    decision: "REJECTED",
    amount: "0",
    reason: "Different decision.",
  }, { accountId: "admin-1" }, {
    client: {
      $transaction: async (callback) => callback({
        distributorDamageLossClaim: { findUnique: async () => result.claim },
      }),
    },
  }), { code: "IDEMPOTENCY_CONFLICT" });
});

test("financial decisions require a positive amount", async () => {
  const { resultPromise } = runReview("COMPANY_COMPENSATION");
  await assert.rejects(resultPromise, { code: "INVALID_DAMAGE_LOSS_AMOUNT" });
});

test("financial decisions fail closed when no discrepancy or submitted evidence exists", async () => {
  const { client, state } = makeClient({
    id: "disc-1",
    distributorId: "dist-1",
    status: "OPEN",
    financialResponsibleParty: "PLATFORM",
    evidence: null,
    damageClaimLine: null,
  });
  await assert.rejects(() => reviewDistributorDamageLossCase({
    distributorId: "dist-1",
    discrepancyId: "disc-1",
    requestKey: "request-no-evidence",
    decision: "COMPANY_COMPENSATION",
    amount: "12.00",
    reason: "Evidence is missing.",
    evidence: [],
  }, { accountId: "admin-1" }, { client }), {
    code: "DAMAGE_LOSS_EVIDENCE_REQUIRED",
  });
  assert.equal(state.claims.length, 0);
  assert.equal(state.journals.length, 0);
});
