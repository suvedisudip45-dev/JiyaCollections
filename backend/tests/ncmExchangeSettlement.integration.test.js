import "../utils/requireIntegrationDatabaseSafety.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../config/db.js";
import { listNcmSettlementCandidates } from "../services/ncmSettlementService.js";

test("NCM exchange settlement candidates use persisted payment-status freshness in MySQL", {
  skip: process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1",
}, async () => {
  const suffix = randomUUID();
  const orderId = randomUUID();
  const orderReference = `T${suffix.replace(/-/g, "").slice(0, 14)}`;
  const partyId = randomUUID();
  const staleRequestId = randomUUID();
  const currentRequestId = randomUUID();
  const staleDocIdempotencyKey = `NCM_COD_SALE:EXCHANGE-${staleRequestId}`;
  const currentDocIdempotencyKey = `NCM_COD_SALE:EXCHANGE-${currentRequestId}`;
  const staleWaybillId = Math.floor(Math.random() * 1_000_000_000) + 1_000_000_000;
  const currentWaybillId = staleWaybillId + 1;
  const rollbackSignal = new Error("Rollback NCM exchange settlement integration fixture.");
  const replacementDeliveredAt = new Date();

  await assert.rejects(
    prisma.$transaction(async (tx) => {
      await tx.order.create({
        data: {
          id: orderId,
          orderReference,
          userId: `integration-ncm-${suffix}`,
          items: [],
          amount: 200,
          deliveryFee: 0,
          address: {},
          status: "Delivered",
          paymentMethod: "CASH",
          payment: true,
          date: BigInt(Date.now()),
        },
      });
      await tx.accountingParty.create({
        data: {
          id: partyId,
          partyType: "CARRIER",
          sourceEntityId: `integration-ncm-${suffix}`,
          displayName: `NCM integration ${suffix}`,
        },
      });

      for (const [id, waybillId, syncedAt] of [
        [staleRequestId, staleWaybillId, new Date(Date.now() - 25 * 60 * 60 * 1000)],
        [currentRequestId, currentWaybillId, new Date()],
      ]) {
        await tx.orderExchangeRequest.create({
          data: {
            id,
            requestKey: `integration-ncm-${id}`,
            requestHash: "0".repeat(64),
            orderId,
            customerName: "Integration customer",
            reasonCode: "INTEGRATION_TEST",
            items: [],
            deliveryRoute: "NCM",
            priceDifferenceSettlement: "NCM_COD_COLLECTION",
            priceDifferenceCodAmount: "200.00",
            ncmReplacementOrderId: waybillId,
            ncmPaymentStatus: "COMPLETED",
            ncmPaymentStatusSyncedAt: syncedAt,
            replacementStatus: "DELIVERED",
            replacementDeliveredAt,
          },
        });
        await tx.accountingDocument.create({
          data: {
            idempotencyKey: id === staleRequestId ? staleDocIdempotencyKey : currentDocIdempotencyKey,
            documentType: "INVOICE",
            documentNumber: `NCM-${id}`,
            partyId,
            side: "RECEIVABLE",
            sourceType: "NCM_COD_SALE",
            sourceId: `EXCHANGE-${id}`,
            originalAmount: "200.00",
            remainingAmount: "200.00",
          },
        });
      }

      const result = await listNcmSettlementCandidates({
        startDate: "2000-01-01",
        endDate: "2099-12-31",
      }, tx);
      const candidates = new Map(result.candidates.map((candidate) => [candidate.exchangeRequestId, candidate]));
      assert.equal(candidates.get(staleRequestId).eligible, false);
      assert.equal(candidates.get(staleRequestId).ncmPaymentStatus, "PAYMENT_STATUS_SYNC_STALE");
      assert.equal(candidates.get(currentRequestId).eligible, true);
      assert.equal(candidates.get(currentRequestId).candidateType, "EXCHANGE_COD");

      throw rollbackSignal;
    }),
    (error) => error === rollbackSignal,
  );

  assert.equal(await prisma.order.count({ where: { id: orderId } }), 0);
  assert.equal(await prisma.accountingParty.count({ where: { id: partyId } }), 0);
  assert.equal(await prisma.orderExchangeRequest.count({ where: { id: { in: [staleRequestId, currentRequestId] } } }), 0);
  assert.equal(await prisma.accountingDocument.count({
    where: { idempotencyKey: { in: [staleDocIdempotencyKey, currentDocIdempotencyKey] } },
  }), 0);
});
