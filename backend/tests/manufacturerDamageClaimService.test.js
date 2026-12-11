import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { prisma } from "../config/db.js";
import {
  createManufacturerDamageClaim,
  listManufacturerDamageClaims,
  executeManufacturerDamageCredit,
  listManufacturerDamageClaimCandidates,
  prepareManufacturerDamageReturn,
  prepareManufacturerDamageReplacement,
  dispatchManufacturerDamageReturn,
  receiveManufacturerDamageReturn,
  recordManufacturerDamageReceiptDiscrepancyReview,
  approveManufacturerDamageReceiptWriteOff,
  respondManufacturerDamageClaim,
  reviewManufacturerDamageClaim,
} from "../services/manufacturerDamageClaimService.js";

const stubMethod = (t, target, name, implementation) => {
  const original = target[name];
  target[name] = implementation;
  t.after(() => {
    target[name] = original;
  });
};

test("distributor creates a costed manufacturer damage claim from open source discrepancies", async (t) => {
  const createdLines = [];
  const updatedWhere = [];
  const tx = {
    manufacturerDamageClaim: {
      findUnique: async () => null,
      create: async ({ data }) => {
        createdLines.push(...data.lines.create);
        return {
          id: "claim-1",
          ...data,
          lines: data.lines.create,
        };
      },
    },
    customerReturn: {
      findFirst: async () => ({ id: "return-1", distributorId: "dist-1" }),
    },
    stockTransfer: {
      findUnique: async () => ({ id: "transfer-1" }),
    },
    inventoryDiscrepancy: {
      findMany: async () => [
        {
          id: "discrepancy-1",
          inventorySkuId: "sku-1",
          quantity: 2,
          discrepancyType: "OTHER_DAMAGE",
          evidence: ["https://example.com/damage.jpg"],
          details: "Torn seam",
        },
      ],
      updateMany: async ({ where }) => {
        updatedWhere.push(where);
        return { count: 1 };
      },
    },
    inventorySku: {
      findUnique: async () => ({ id: "sku-1", productId: "product-1" }),
    },
    manufacturerInventoryCostLayer: {
      findFirst: async () => ({ unitCogs: new Prisma.Decimal("125.50") }),
    },
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  const result = await createManufacturerDamageClaim({
    distributorId: "dist-1",
    actorId: "account-1",
    input: {
      requestKey: "damage-claim-1",
      manufacturerId: "manufacturer-1",
      sourceType: "CUSTOMER_RETURN",
      sourceId: "return-1",
      discrepancyIds: ["discrepancy-1"],
      reason: "Manufacturer defect confirmed by distributor inspection.",
      evidence: ["https://example.com/damage.jpg"],
    },
  });

  assert.equal(result.replayed, false);
  assert.equal(result.claim.status, "SUBMITTED");
  assert.equal(result.claim.totalClaimAmount.toFixed(2), "251.00");
  assert.equal(createdLines[0].quantity, 2);
  assert.equal(createdLines[0].unitCost.toFixed(2), "125.50");
  assert.equal(createdLines[0].claimAmount.toFixed(2), "251.00");
  assert.equal(updatedWhere[0].status, "OPEN");
});

test("damage claim rejects an uncosted damaged SKU", async (t) => {
  const tx = {
    manufacturerDamageClaim: { findUnique: async () => null },
    customerReturn: { findFirst: async () => ({ id: "return-1", distributorId: "dist-1" }) },
    stockTransfer: { findUnique: async () => ({ id: "transfer-1" }) },
    inventoryDiscrepancy: {
      findMany: async () => [{
        id: "discrepancy-1",
        inventorySkuId: "sku-1",
        quantity: 1,
        discrepancyType: "OTHER_DAMAGE",
      }],
    },
    inventorySku: { findUnique: async () => ({ id: "sku-1", productId: "product-1" }) },
    manufacturerInventoryCostLayer: { findFirst: async () => null },
  };
  stubMethod(t, prisma, "$transaction", (callback) => callback(tx));

  await assert.rejects(createManufacturerDamageClaim({
    distributorId: "dist-1",
    actorId: "account-1",
    input: {
      requestKey: "damage-claim-uncosted",
      manufacturerId: "manufacturer-1",
      sourceType: "CUSTOMER_RETURN",
      sourceId: "return-1",
      discrepancyIds: ["discrepancy-1"],
      reason: "Damaged unit requires manufacturer review.",
    },
  }), { code: "DAMAGE_CLAIM_COST_MISSING" });
});

test("damage claim listing is scoped by distributor or manufacturer", async () => {
  let capturedWhere;
  const client = {
    manufacturerDamageClaim: {
      findMany: async ({ where }) => {
        capturedWhere = where;
        return [];
      },
    },
  };

  await listManufacturerDamageClaims({ distributorId: "dist-1", client });
  assert.deepEqual(capturedWhere, { distributorId: "dist-1" });
  await listManufacturerDamageClaims({ manufacturerId: "manufacturer-1", client });
  assert.deepEqual(capturedWhere, { manufacturerId: "manufacturer-1" });
});

test("damage claim candidates are restricted to unclaimed damaged stock and expose missing cost", async () => {
  let discrepancyWhere;
  const client = {
    customerReturn: {
      findFirst: async () => ({
        id: "return-1",
        distributorId: "dist-1",
        manufacturerId: "manufacturer-1",
      }),
    },
    stockTransfer: { findUnique: async () => ({ id: "transfer-1" }) },
    inventoryDiscrepancy: {
      findMany: async ({ where }) => {
        discrepancyWhere = where;
        return [{
          id: "discrepancy-1",
          inventorySkuId: "sku-1",
          quantity: 2,
          inventorySku: { id: "sku-1", productId: "product-1", product: { name: "Shirt" } },
        }];
      },
    },
    manufacturerInventoryCostLayer: { findFirst: async () => null },
  };
  const result = await listManufacturerDamageClaimCandidates({
    distributorId: "dist-1",
    manufacturerId: "manufacturer-1",
    sourceType: "CUSTOMER_RETURN",
    sourceId: "return-1",
    client,
  });

  assert.equal(discrepancyWhere.stockTransferId, "transfer-1");
  assert.equal(discrepancyWhere.status, "OPEN");
  assert.deepEqual(discrepancyWhere.damageClaimLine, { is: null });
  assert.equal(discrepancyWhere.inventoryLocation.is.kind, "DAMAGED");
  assert.equal(result.candidates[0].unitCost, null);
  assert.equal(result.candidates[0].claimAmount, null);
});

test("manufacturer proposes a credit and Admin approves it without posting accounting", async () => {
  let stored = {
    id: "claim-1",
    manufacturerId: "manufacturer-1",
    status: "SUBMITTED",
    resolutionType: null,
    manufacturerDecision: null,
    evidence: ["https://example.com/distributor-photo.jpg"],
  };
  const client = {
    $transaction: async (callback) => callback({
      manufacturerDamageClaim: {
        findFirst: async () => stored,
        findUnique: async () => stored,
        update: async ({ data }) => {
          stored = { ...stored, ...data };
          return { ...stored, lines: [] };
        },
      },
    }),
  };

  const responded = await respondManufacturerDamageClaim({
    claimId: "claim-1",
    manufacturerId: "manufacturer-1",
    resolutionType: "CREDIT",
    decision: "Issue a credit note for the damaged units.",
    evidence: ["https://example.com/manufacturer-credit.pdf"],
    client,
  });
  assert.equal(responded.status, "MANUFACTURER_RESPONDED");
  assert.equal(responded.resolutionType, "CREDIT");
  assert.deepEqual(responded.evidence, ["https://example.com/distributor-photo.jpg"]);
  assert.deepEqual(responded.manufacturerEvidence, ["https://example.com/manufacturer-credit.pdf"]);

  const reviewed = await reviewManufacturerDamageClaim({
    claimId: "claim-1",
    decision: "APPROVE",
    reason: "Credit evidence is complete.",
    client,
  });
  assert.equal(reviewed.status, "CREDIT_APPROVED");
  assert.equal(reviewed.manufacturerDecision, "Issue a credit note for the damaged units.");
  assert.equal(reviewed.adminDecision, "APPROVE: Credit evidence is complete.");
});

test("approved damage credit posts a source-linked manufacturer credit once", async () => {
    let stored = {
      id: "claim-credit",
      manufacturerId: "manufacturer-1",
      manufacturer: { id: "manufacturer-1", name: "Factory" },
      status: "CREDIT_APPROVED",
      totalClaimAmount: new Prisma.Decimal("251.00"),
      accountingDocumentId: null,
      accountingJournalEntryId: null,
    };
    const journalCalls = [];
    const documentCalls = [];
    const client = {
      $transaction: async (callback) => callback({
        manufacturerDamageClaim: {
          findUnique: async () => stored,
          update: async ({ data }) => {
            stored = { ...stored, ...data };
            return { ...stored, lines: [] };
          },
        },
      }),
    };

  const result = await executeManufacturerDamageCredit({
      claimId: stored.id,
      actorId: "admin-1",
      client,
      partyResolver: async () => ({ id: "manufacturer-party" }),
      journalPoster: async (input) => {
        journalCalls.push(input);
        return { id: "damage-journal" };
      },
      documentService: async (input) => {
        documentCalls.push(input);
        return { id: "damage-credit-document" };
      },
  });
  assert.equal(result.status, "CREDIT_POSTED");
  assert.equal(result.accountingJournalEntryId, "damage-journal");
  assert.equal(result.accountingDocumentId, "damage-credit-document");
  assert.equal(journalCalls[0].sourceType, "MANUFACTURER_DAMAGE_CLAIM");
  assert.equal(journalCalls[0].lines[0].mappingKey, "MANUFACTURER_PAYABLE");
  assert.equal(journalCalls[0].lines[1].accountCode, "5400");
  assert.equal(documentCalls[0].sourceType, "MANUFACTURER_DAMAGE_CLAIM");
  assert.equal(documentCalls[0].side, "RECEIVABLE");
});

test("approved physical damage return prepares and dispatches a consolidated shipment", async () => {
      let claim = {
        id: "claim-return",
        distributorId: "dist-1",
        manufacturerId: "manufacturer-1",
        status: "PHYSICAL_RETURN_REQUIRED",
        lines: [{ id: "line-1", inventorySkuId: "sku-1", quantity: 2, approvedQuantity: 2 }],
        stockTransfer: null,
      };
      const stockTransfer = {
        id: "transfer-1",
        sourceLocationId: "damaged-location",
        status: "APPROVED",
        lines: [{
          id: "line-1",
          inventorySkuId: "sku-1",
          approvedQuantity: 2,
          dispatchedQuantity: 0,
          reservedShipmentQuantity: 0,
        }],
        shipments: [],
      };
      const movements = [];
      const tx = {
        manufacturerDamageClaim: {
          findUnique: async () => claim,
          update: async ({ data }) => {
            claim = { ...claim, ...data };
            return claim;
          },
        },
        stockTransfer: {
          create: async ({ data }) => {
            stockTransfer.lines = data.lines.create.map((line) => ({
              ...line,
              stockTransferId: data.id,
              dispatchedQuantity: 0,
              reservedShipmentQuantity: 0,
            }));
            return stockTransfer;
          },
          update: async ({ data }) => {
            Object.assign(stockTransfer, data);
            return stockTransfer;
          },
        },
        stockTransferLine: {
          updateMany: async () => ({ count: 1 }),
        },
        stockTransferShipment: {
          create: async ({ data }) => {
            const shipment = {
              id: "shipment-1",
              stockTransferId: data.stockTransferId,
              status: data.status,
              lines: data.lines.create.map((line) => ({ ...line, id: "shipment-line-1" })),
            };
            stockTransfer.shipments = [shipment];
            return shipment;
          },
          update: async ({ data }) => Object.assign(stockTransfer.shipments[0], data),
        },
      };
      const client = { $transaction: async (callback) => callback(tx) };
      const locationResolver = async (_tx, input) => ({
        id: input.kind === "DAMAGED" ? "damaged-location" : input.kind === "FACTORY" ? "factory-location" : "transit-location",
      });

      const prepared = await prepareManufacturerDamageReturn({
        claimId: claim.id,
        actorId: "admin-1",
        client,
        locationResolver,
      });
      assert.equal(prepared.replayed, false);
      assert.equal(claim.stockTransferId, "transfer-1");
      assert.equal(prepared.shipment.status, "PREPARING");

      claim = { ...claim, stockTransfer: { ...stockTransfer, shipments: [prepared.shipment] } };
      const dispatched = await dispatchManufacturerDamageReturn({
        claimId: claim.id,
        actorId: "admin-1",
        client,
        locationResolver,
        movementRecorder: async (_tx, input) => movements.push(input),
      });
      assert.equal(dispatched.status, "SHIPPED");
      assert.equal(movements.length, 1);
      assert.equal(movements[0].movementType, "TRANSFER_DISPATCH");
      assert.equal(movements[0].referenceType, "STOCK_TRANSFER");
      assert.equal(movements[0].referenceId, "transfer-1");
      assert.equal(movements[0].idempotencyKey, "stock-transfer:shipment-1:dispatch:sku-1");
      assert.equal(movements[0].quantity, 2);
});

test("manufacturer receipt closes a dispatched damage claim into damaged quarantine once", async () => {
      let claim = {
        id: "claim-received",
        manufacturerId: "manufacturer-1",
        status: "SHIPPED",
        lines: [{ id: "claim-line-1", discrepancyId: "discrepancy-1", inventorySkuId: "sku-1", quantity: 2 }],
        stockTransfer: {
          id: "transfer-1",
          destinationLocationId: "manufacturer-damaged",
          lines: [{ id: "transfer-line-1", inventorySkuId: "sku-1", approvedQuantity: 2 }],
          shipments: [{
            id: "shipment-1",
            status: "DISPATCHED",
            lines: [{ id: "shipment-line-1", stockTransferLineId: "transfer-line-1", quantity: 2 }],
          }],
        },
      };
      const movements = [];
      const discrepancyUpdates = [];
      let destination = {
        id: "manufacturer-damaged",
        kind: "DAMAGED",
        manufacturerId: "manufacturer-1",
        inventoryOwner: "PLATFORM",
        isActive: true,
      };
      const client = {
        $transaction: async (callback) => callback({
          manufacturerDamageClaim: {
            findFirst: async () => claim,
            update: async ({ data }) => {
              claim = { ...claim, ...data };
              return claim;
            },
          },
          inventoryLocation: {
            findUnique: async () => destination,
          },
          inventoryDiscrepancy: {
            updateMany: async ({ where, data }) => {
              discrepancyUpdates.push({ where, data });
              return { count: 1 };
            },
          },
          stockTransferShipment: { update: async () => ({ status: "DELIVERED" }) },
          stockTransfer: { update: async () => ({ status: "RECEIVED" }) },
        }),
      };
      const input = {
        requestKey: "damage-return-receipt-1",
        receivedLines: [{ inventorySkuId: "sku-1", quantity: 2 }],
        notes: "Counted at factory quarantine.",
        evidence: ["https://example.com/receipt.jpg"],
      };
      const dependencies = {
        claimId: claim.id,
        manufacturerId: "manufacturer-1",
        actorId: "manufacturer-account",
        input,
        client,
        locationResolver: async () => ({ id: "in-transit" }),
        movementRecorder: async (_tx, movement) => movements.push(movement),
      };

      await assert.rejects(receiveManufacturerDamageReturn({
        ...dependencies,
        input: { ...input, receivedLines: [{ inventorySkuId: "sku-1", quantity: 3 }] },
      }), { code: "DAMAGE_CLAIM_RECEIPT_QUANTITY_MISMATCH" });
      await assert.rejects(receiveManufacturerDamageReturn({
        ...dependencies,
        input: { ...input, receivedLines: [] },
      }), { code: "INVALID_DAMAGE_CLAIM_RECEIPT" });
      destination = { ...destination, manufacturerId: "manufacturer-2" };
      await assert.rejects(receiveManufacturerDamageReturn(dependencies), { code: "DAMAGE_CLAIM_DESTINATION_INVALID" });
      destination = { ...destination, manufacturerId: "manufacturer-1" };
      const result = await receiveManufacturerDamageReturn(dependencies);
      const replay = await receiveManufacturerDamageReturn(dependencies);
      await assert.rejects(receiveManufacturerDamageReturn({
        ...dependencies,
        input: { ...input, notes: "Different receipt details." },
      }), { code: "DAMAGE_CLAIM_RECEIPT_CONFLICT" });

      assert.equal(result.status, "CLOSED");
      assert.equal(result.manufacturerReceiptQuantity, 2);
      assert.deepEqual(result.manufacturerReceiptLines, [{
        inventorySkuId: "sku-1",
        stockTransferLineId: "transfer-line-1",
        receivedQuantity: 2,
        missingQuantity: 0,
      }]);
      assert.equal(replay.status, "CLOSED");
      assert.equal(movements.length, 1);
      assert.equal(movements[0].sourceLocationId, "in-transit");
      assert.equal(movements[0].destinationLocationId, "manufacturer-damaged");
      assert.equal(movements[0].movementType, "TRANSFER_RECEIPT");
      assert.equal(movements[0].actorRole, "MANUFACTURER");
      assert.equal(discrepancyUpdates[0].data.status, "RESOLVED");
});

test("short manufacturer receipt records transit discrepancy and leaves claim open", async () => {
      let claim = {
        id: "claim-short",
        manufacturerId: "manufacturer-1",
        status: "SHIPPED",
        lines: [{ id: "claim-line-1", discrepancyId: "source-discrepancy-1", inventorySkuId: "sku-1", quantity: 2 }],
        stockTransfer: {
          id: "transfer-short",
          destinationLocationId: "manufacturer-damaged",
          lines: [{ id: "transfer-line-1", inventorySkuId: "sku-1", approvedQuantity: 2 }],
          shipments: [{
            id: "shipment-short",
            status: "DISPATCHED",
            lines: [{ id: "shipment-line-1", stockTransferLineId: "transfer-line-1", quantity: 2 }],
          }],
        },
      };
      const movements = [];
      const discrepancies = [];
      const shipmentUpdates = [];
      const transferUpdates = [];
      let sourceDiscrepancyUpdates = 0;
      const client = {
        $transaction: async (callback) => callback({
          manufacturerDamageClaim: {
            findFirst: async () => claim,
            update: async ({ data }) => {
              claim = { ...claim, ...data };
              return claim;
            },
          },
          inventoryLocation: {
            findUnique: async () => ({
              id: "manufacturer-damaged",
              kind: "DAMAGED",
              manufacturerId: "manufacturer-1",
              inventoryOwner: "PLATFORM",
              isActive: true,
            }),
          },
          inventoryDiscrepancy: {
            create: async ({ data }) => {
              discrepancies.push(data);
              return { id: "short-discrepancy-1", ...data };
            },
            updateMany: async () => {
              sourceDiscrepancyUpdates += 1;
              return { count: 1 };
            },
          },
          stockTransferShipment: {
            update: async ({ data }) => {
              shipmentUpdates.push(data);
              return data;
            },
          },
          stockTransfer: {
            update: async ({ data }) => {
              transferUpdates.push(data);
              return data;
            },
          },
        }),
      };
      const input = {
        requestKey: "damage-return-short-1",
        receivedLines: [{ inventorySkuId: "sku-1", quantity: 1 }],
        notes: "One unit was not present at receipt.",
        evidence: ["https://example.com/short-receipt.jpg"],
      };
      const dependencies = {
        claimId: claim.id,
        manufacturerId: "manufacturer-1",
        actorId: "manufacturer-account",
        input,
        client,
        locationResolver: async (_tx, location) => ({
          id: location.kind === "IN_TRANSIT" ? "in-transit" : "manufacturer-damaged",
        }),
        movementRecorder: async (_tx, movement) => movements.push(movement),
      };

      const result = await receiveManufacturerDamageReturn(dependencies);
      const replay = await receiveManufacturerDamageReturn(dependencies);

      assert.equal(result.status, "RECEIPT_EXCEPTION");
      assert.equal(result.closedAt, null);
      assert.equal(result.manufacturerReceiptQuantity, 1);
      assert.deepEqual(result.manufacturerReceiptLines, [{
        inventorySkuId: "sku-1",
        stockTransferLineId: "transfer-line-1",
        receivedQuantity: 1,
        missingQuantity: 1,
      }]);
      assert.equal(replay.status, "RECEIPT_EXCEPTION");
      assert.equal(movements.length, 1);
      assert.equal(movements[0].movementType, "TRANSFER_RECEIPT");
      assert.equal(movements[0].destinationLocationId, "manufacturer-damaged");
      assert.equal(discrepancies.length, 1);
      assert.equal(discrepancies[0].discrepancyType, "SHORT_RECEIPT");
      assert.equal(discrepancies[0].inventoryLocationId, "in-transit");
      assert.equal(discrepancies[0].quantity, 1);
      assert.equal(discrepancies[0].status, "OPEN");
      assert.equal(shipmentUpdates[0].status, "DISCREPANCY");
      assert.equal(transferUpdates[0].status, "DISCREPANCY");
      assert.equal(sourceDiscrepancyUpdates, 0);
});

test("Admin records an idempotent short-receipt investigation without closing or adjusting stock", async () => {
      const claim = { id: "claim-short-review", status: "RECEIPT_EXCEPTION", stockTransferId: "transfer-short-review" };
      const discrepancy = {
        id: "short-discrepancy-1",
        stockTransferId: claim.stockTransferId,
        custodyStage: "MANUFACTURER_DAMAGE_RETURN",
        discrepancyType: "SHORT_RECEIPT",
        status: "OPEN",
      };
      let review = null;
      let updateCount = 0;
      const client = {
        $transaction: async (callback) => callback({
          manufacturerDamageClaim: { findFirst: async () => claim },
          inventoryDiscrepancyReview: {
            findUnique: async () => review ? { ...review, discrepancy } : null,
            create: async ({ data }) => {
              review = { id: "review-1", ...data };
              return review;
            },
          },
          inventoryDiscrepancy: {
            findFirst: async () => discrepancy,
            updateMany: async ({ data }) => {
              updateCount += 1;
              assert.equal(data.status, "UNDER_REVIEW");
              return { count: 1 };
            },
          },
        }),
      };
      const dependencies = {
        claimId: claim.id,
        discrepancyId: discrepancy.id,
        actorId: "admin-account",
        input: {
          requestKey: "review-short-receipt-1",
          notes: "Carrier handoff evidence is being requested.",
          evidence: ["https://example.com/carrier-proof.jpg"],
        },
        client,
      };

      const result = await recordManufacturerDamageReceiptDiscrepancyReview(dependencies);
      const replay = await recordManufacturerDamageReceiptDiscrepancyReview(dependencies);

      assert.equal(result.replayed, false);
      assert.equal(result.discrepancy.status, "UNDER_REVIEW");
      assert.equal(replay.replayed, true);
      assert.equal(updateCount, 1);
      assert.equal(review.reviewedBy, "admin-account");
      assert.equal(review.notes, dependencies.input.notes);
      await assert.rejects(recordManufacturerDamageReceiptDiscrepancyReview({
        ...dependencies,
        input: { ...dependencies.input, notes: "Changed investigation notes." },
      }), { code: "DAMAGE_CLAIM_REVIEW_CONFLICT" });
});

test("Admin write-off requires investigation, moves missing units to lost, and closes once", async () => {
      let claim = {
        id: "claim-writeoff",
        manufacturerId: "manufacturer-1",
        status: "RECEIPT_EXCEPTION",
        lines: [{ id: "claim-line-1", discrepancyId: "source-discrepancy-1", inventorySkuId: "sku-1", quantity: 2 }],
        manufacturerReceiptLines: [{
          inventorySkuId: "sku-1",
          stockTransferLineId: "transfer-line-1",
          receivedQuantity: 1,
          missingQuantity: 1,
        }],
        stockTransfer: {
          id: "transfer-writeoff",
          status: "DISCREPANCY",
          lines: [{ id: "transfer-line-1", inventorySkuId: "sku-1", approvedQuantity: 2 }],
          shipments: [{ id: "shipment-writeoff", status: "DISCREPANCY", lines: [] }],
        },
      };
      const discrepancy = {
        id: "short-discrepancy-writeoff",
        stockTransferId: "transfer-writeoff",
        shipmentId: "shipment-writeoff",
        inventorySkuId: "sku-1",
        quantity: 1,
        status: "UNDER_REVIEW",
      };
      let investigations = [];
      const writeOffReviews = [];
      const movements = [];
      const discrepancyUpdates = [];
      const client = {
        $transaction: async (callback) => callback({
          manufacturerDamageClaim: {
            findFirst: async () => claim,
            update: async ({ data }) => {
              claim = { ...claim, ...data };
              return claim;
            },
          },
          inventoryDiscrepancy: {
            findMany: async () => [discrepancy],
            updateMany: async ({ where, data }) => {
              discrepancyUpdates.push({ where, data });
              return { count: 1 };
            },
          },
          inventoryDiscrepancyReview: {
            findMany: async () => investigations,
            create: async ({ data }) => {
              writeOffReviews.push(data);
              return { id: `writeoff-review-${writeOffReviews.length}`, ...data };
            },
          },
        }),
      };
      const input = {
        requestKey: "MANUFACTURER_DAMAGE_RECEIPT_WRITE_OFF:claim-writeoff",
        notes: "Carrier confirmed final loss after investigation.",
        evidence: ["https://example.com/carrier-loss-confirmation.jpg"],
      };
      const dependencies = {
        claimId: claim.id,
        actorId: "admin-account",
        input,
        client,
        locationResolver: async (_tx, location) => ({
          id: location.kind === "IN_TRANSIT" ? "in-transit" : "manufacturer-lost",
        }),
        movementRecorder: async (_tx, movement) => movements.push(movement),
      };

      await assert.rejects(approveManufacturerDamageReceiptWriteOff(dependencies), {
        code: "DAMAGE_CLAIM_INVESTIGATION_REQUIRED",
      });
      assert.equal(movements.length, 0);
      investigations = [{ discrepancyId: discrepancy.id }];

      const result = await approveManufacturerDamageReceiptWriteOff(dependencies);
      const replay = await approveManufacturerDamageReceiptWriteOff(dependencies);

      assert.equal(result.status, "CLOSED");
      assert.equal(result.receiptReconciliationDecision, "WRITE_OFF");
      assert.equal(result.receiptReconciliationNotes, input.notes);
      assert.equal(replay.status, "CLOSED");
      assert.equal(movements.length, 1);
      assert.equal(movements[0].movementType, "LOSS");
      assert.equal(movements[0].sourceLocationId, "in-transit");
      assert.equal(movements[0].destinationLocationId, "manufacturer-lost");
      assert.equal(movements[0].actorRole, "ADMIN");
      assert.equal(writeOffReviews.length, 1);
      assert.equal(discrepancyUpdates.length, 2);
      assert.equal(discrepancyUpdates[0].data.status, "RESOLVED");
      assert.equal(discrepancyUpdates[1].data.status, "RESOLVED");
      await assert.rejects(approveManufacturerDamageReceiptWriteOff({
        ...dependencies,
        input: { ...input, notes: "Different write-off reason." },
      }), { code: "DAMAGE_CLAIM_RECONCILIATION_CONFLICT" });
});

test("approved manufacturer replacement prepares only when factory stock is sufficient", async () => {
  let claim = {
    id: "claim-replacement",
    distributorId: "dist-1",
    manufacturerId: "manufacturer-1",
    status: "REPLACEMENT_APPROVED",
    lines: [{ id: "replacement-line", inventorySkuId: "sku-1", quantity: 3 }],
    replacementStockTransfer: null,
  };
  let createdTransfer = null;
  const tx = {
    manufacturerDamageClaim: {
      findUnique: async () => claim,
      update: async ({ data }) => {
        claim = { ...claim, ...data };
        if (data.replacementStockTransferId) {
          claim.replacementStockTransfer = createdTransfer;
        }
        return claim;
      },
    },
    inventoryBalance: {
      findMany: async () => [{ inventorySkuId: "sku-1", quantityOnHand: 5, reservedQuantity: 3 }],
    },
    stockTransfer: {
      create: async ({ data }) => {
        createdTransfer = {
          id: data.id,
          transferKind: data.transferKind,
          status: data.status,
          lines: data.lines.create.map((line) => ({ ...line, dispatchedQuantity: 0, reservedShipmentQuantity: 0 })),
          shipments: [],
        };
        return createdTransfer;
      },
    },
  };
  const client = { $transaction: async (callback) => callback(tx) };
  const locationResolver = async (_tx, location) => ({
    id: location.kind === "FACTORY" ? "factory-location" : "distributor-location",
  });

  await assert.rejects(prepareManufacturerDamageReplacement({
    claimId: claim.id,
    actorId: "admin-1",
    client,
    locationResolver,
  }), { code: "INSUFFICIENT_REPLACEMENT_STOCK" });

  tx.inventoryBalance.findMany = async () => [{ inventorySkuId: "sku-1", quantityOnHand: 8, reservedQuantity: 2 }];
  const prepared = await prepareManufacturerDamageReplacement({
    claimId: claim.id,
    actorId: "admin-1",
    client,
    locationResolver,
  });
  assert.equal(prepared.replayed, false);
  assert.equal(prepared.transfer.transferKind, "MANUFACTURER_REPLACEMENT");
  assert.equal(prepared.transfer.lines[0].approvedQuantity, 3);
  assert.equal(claim.replacementStockTransferId, createdTransfer.id);

  const replay = await prepareManufacturerDamageReplacement({
    claimId: claim.id,
    actorId: "admin-1",
    client,
    locationResolver,
  });
  assert.equal(replay.replayed, true);
});
