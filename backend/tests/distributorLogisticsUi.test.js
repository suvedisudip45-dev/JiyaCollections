import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  attachPeerTransferEvidence,
  listEligiblePeerDistributors,
  rejectPeerStockTransfer,
} from "../services/distributorLogisticsService.js";
import {
  listDriverCashCollections,
  submitDriverCashHandover,
  verifyDriverCashHandover,
} from "../services/deliveryCashHandoverService.js";
import {
  validatePeerReceiptLine,
  validatePodForm,
} from "../../manufacturer/src/utils/distributorLogisticsValidation.js";

test("POD validation requires outcome evidence, partial quantities, failure reasons, and COD confirmation", () => {
  const delivered = {
    outcome: "DELIVERED",
    recipientName: "Recipient",
    parcelCount: 1,
    hasPhoto: false,
    hasSignature: false,
    isUnpaidCod: false,
  };
  assert.match(validatePodForm(delivered), /photo or recipient signature/);
  assert.equal(validatePodForm({ ...delivered, hasPhoto: true }), null);
  assert.match(validatePodForm({ ...delivered, outcome: "PARTIAL", partialQuantity: 1 }), /below the parcel count/);
  assert.match(validatePodForm({ ...delivered, outcome: "FAILED" }), /reason is required/);
  assert.match(validatePodForm({ ...delivered, isUnpaidCod: true, otpRequired: true, hasSignature: true }), /6-digit/);
  assert.equal(validatePodForm({
    ...delivered,
    isUnpaidCod: true,
    otpRequired: false,
    collectionConfirmed: true,
    hasSignature: true,
  }), null);
});

test("peer receipt quantity validation rejects empty, fractional, and over-dispatch counts", () => {
  assert.match(validatePeerReceiptLine({
    goodQuantity: 0, damagedQuantity: 0, missingQuantity: 0, remainingQuantity: 3,
  }), /at least one unit/);
  assert.match(validatePeerReceiptLine({
    goodQuantity: 1.5, damagedQuantity: 0, missingQuantity: 0, remainingQuantity: 3,
  }), /whole numbers/);
  assert.match(validatePeerReceiptLine({
    goodQuantity: 2, damagedQuantity: 1, missingQuantity: 1, remainingQuantity: 3,
  }), /exceed/);
  assert.equal(validatePeerReceiptLine({
    goodQuantity: 1, damagedQuantity: 1, missingQuantity: 1, remainingQuantity: 3,
  }), null);
});

test("eligible peer directory excludes the current distributor and requires an active platform stock location", async () => {
  let distributorQuery;
  const result = await listEligiblePeerDistributors({
    distributorId: "current",
    client: {
      distributor: {
        findMany: async (query) => {
          distributorQuery = query;
          return [
            { id: "current", name: "Current", phone: "private" },
            { id: "eligible", name: "Eligible", province: "P1", district: "D1" },
            { id: "no-location", name: "No location" },
          ];
        },
      },
      inventoryLocation: {
        findMany: async () => [{ distributorId: "eligible" }],
      },
    },
  });
  assert.equal(distributorQuery.where.id.not, "current");
  assert.equal(distributorQuery.where.status, "ACTIVE");
  assert.deepEqual(result, [{ id: "eligible", name: "Eligible", province: "P1", district: "D1" }]);
});

test("peer request rejection is source-only and records a custody event", async () => {
  const transfer = {
    id: "transfer-1",
    transferKind: "PEER_DISTRIBUTOR",
    sourceDistributorId: "source",
    distributorId: "receiver",
    status: "PENDING_SOURCE_APPROVAL",
  };
  const calls = { update: 0, event: 0 };
  const client = {
    $transaction: (callback) => callback({
      stockTransfer: {
        findUnique: async () => transfer,
        update: async ({ data }) => {
          calls.update += 1;
          return { ...transfer, ...data };
        },
      },
      peerStockTransferCustodyEvent: {
        findFirst: async () => null,
        create: async ({ data }) => {
          calls.event += 1;
          return data;
        },
      },
    }),
  };
  await assert.rejects(
    rejectPeerStockTransfer({ distributorId: "receiver", transferId: transfer.id, client }),
    (error) => error.code === "FORBIDDEN_PEER_TRANSFER",
  );
  assert.equal(calls.update, 0);
  const rejected = await rejectPeerStockTransfer({
    distributorId: "source",
    transferId: transfer.id,
    reason: "Unavailable",
    client,
  });
  assert.equal(rejected.status, "REJECTED");
  assert.equal(calls.event, 1);
});

test("private transfer evidence requires a participant and validates the shipment line before recording", async () => {
  const transfer = {
    id: "transfer-2",
    transferKind: "PEER_DISTRIBUTOR",
    sourceDistributorId: "source",
    distributorId: "receiver",
    shipments: [{ lines: [{ id: "shipment-line-1" }] }],
  };
  let eventWrites = 0;
  const client = {
    $transaction: (callback) => callback({
      stockTransfer: { findUnique: async () => transfer },
      peerStockTransferCustodyEvent: {
        findUnique: async () => null,
        create: async ({ data }) => {
          eventWrites += 1;
          return { id: "event-1", ...data };
        },
      },
    }),
  };
  await assert.rejects(attachPeerTransferEvidence({
    distributorId: "other",
    transferId: transfer.id,
    body: { idempotencyKey: "key" },
    publicId: "private/public-id",
    client,
  }), (error) => error.code === "FORBIDDEN_PEER_TRANSFER");
  await assert.rejects(attachPeerTransferEvidence({
    distributorId: "receiver",
    transferId: transfer.id,
    body: { idempotencyKey: "key", shipmentLineId: "wrong-line" },
    publicId: "private/public-id",
    client,
  }), (error) => error.code === "PEER_EVIDENCE_LINE_INVALID");
  assert.equal(eventWrites, 0);
});

test("driver cash collections are scoped and exclude confirmed handover allocations from outstanding cash", async () => {
  let eventQuery;
  let allocationQuery;
  const records = await listDriverCashCollections({
    distributorId: "distributor-1",
    driverId: "driver-1",
    client: {
      distributorCashEvent: {
        findMany: async (query) => {
          eventQuery = query;
          return [{
            id: "collection-1",
            orderId: "order-1",
            amount: "50.00",
            expectedAmount: "50.00",
            status: "VERIFIED",
            deliveryDriverId: "driver-1",
            occurredAt: new Date("2026-12-20T10:00:00Z"),
            order: { orderReference: "JC-1001" },
            deliveryManifestStop: { id: "stop-1", stopSequence: 1, manifestId: "manifest-1" },
          }];
        },
      },
      deliveryCashHandoverAllocation: {
        findMany: async (query) => {
          allocationQuery = query;
          return [{ collectionEventId: "collection-1", confirmedAmount: "20.00" }];
        },
      },
    },
  });

  assert.equal(eventQuery.where.distributorId, "distributor-1");
  assert.equal(eventQuery.where.deliveryDriverId, "driver-1");
  assert.equal(allocationQuery.where.handover.status, "VERIFIED");
  assert.equal(records[0].orderReference, "JC-1001");
  assert.equal(records[0].handedOverAmount, "20.00");
  assert.equal(records[0].outstandingAmount, "30.00");
});

test("driver handover submission is idempotent and retains collection allocations", async () => {
  let savedHandover = null;
  let handoverWrites = 0;
  let auditWrites = 0;
  const tx = {
    deliveryCashHandover: {
      findUnique: async () => savedHandover,
      create: async ({ data }) => {
        handoverWrites += 1;
        savedHandover = {
          id: "handover-1",
          ...data,
          status: "PENDING_VERIFICATION",
          confirmedAmount: null,
          discrepancyAmount: null,
          createdAt: new Date("2026-12-20T11:00:00Z"),
          updatedAt: new Date("2026-12-20T11:00:00Z"),
          allocations: data.allocations.create.map((allocation, index) => ({
            id: `allocation-${index + 1}`,
            ...allocation,
            confirmedAmount: null,
            createdAt: new Date("2026-12-20T11:00:00Z"),
          })),
        };
        return savedHandover;
      },
    },
    distributorCashEvent: {
      findMany: async () => [{
        id: "collection-1",
        amount: "50.00",
        expectedAmount: "50.00",
        occurredAt: new Date("2026-12-20T10:00:00Z"),
      }],
    },
    deliveryCashHandoverAllocation: { findMany: async () => [] },
    systemAuditOutbox: {
      create: async () => {
        auditWrites += 1;
        return { id: `audit-${auditWrites}` };
      },
    },
  };
  const client = { $transaction: (operation) => operation(tx) };
  const input = {
    distributorId: "distributor-1",
    driverId: "driver-1",
    actorAccountId: "driver-account-1",
    collectionEventIds: ["collection-1"],
    submittedAmount: "50.00",
    idempotencyKey: "handover-request-1",
    evidenceReference: "Voucher 1001",
    client,
  };

  const first = await submitDriverCashHandover(input);
  const replay = await submitDriverCashHandover(input);

  assert.equal(first.expectedAmount, "50");
  assert.equal(first.allocations.length, 1);
  assert.equal(replay._replayed, true);
  assert.equal(handoverWrites, 1);
  assert.equal(auditWrites, 1);
});

test("COD order payment is confirmed only after the full customer collection is handed over", async (t) => {
  for (const confirmedAmount of ["50.00", "40.00"]) {
    await t.test(`confirmed handover amount ${confirmedAmount}`, async () => {
      let handover = {
        id: `handover-${confirmedAmount}`,
        distributorId: "distributor-1",
        driverId: "driver-1",
        correctionOfId: null,
        status: "PENDING_VERIFICATION",
        expectedAmount: "50.00",
        submittedAmount: "50.00",
        confirmedAmount: null,
        discrepancyAmount: null,
        allocations: [{
          id: `allocation-${confirmedAmount}`,
          collectionEventId: `collection-${confirmedAmount}`,
          expectedAmount: "50.00",
          confirmedAmount: null,
          createdAt: new Date("2026-12-20T11:00:00Z"),
        }],
      };
      let collectionStatus = "PENDING_VERIFICATION";
      let orderPaid = false;
      const tx = {
        deliveryCashHandover: {
          findFirst: async () => handover,
          updateMany: async ({ data }) => {
            handover = { ...handover, ...data };
            return { count: 1 };
          },
          findUnique: async () => handover,
        },
        deliveryCashHandoverAllocation: {
          update: async ({ where, data }) => {
            handover.allocations = handover.allocations.map((allocation) => (
              allocation.id === where.id ? { ...allocation, ...data } : allocation
            ));
          },
          aggregate: async () => ({
            _sum: {
              confirmedAmount: handover.allocations[0].confirmedAmount,
            },
          }),
        },
        distributorCashEvent: {
          findFirst: async () => ({
            id: `collection-${confirmedAmount}`,
            orderId: `order-${confirmedAmount}`,
            amount: "50.00",
            status: collectionStatus,
          }),
          updateMany: async ({ data }) => {
            collectionStatus = data.status;
            return { count: 1 };
          },
          aggregate: async () => ({
            _sum: { amount: collectionStatus === "VERIFIED" ? "50.00" : "0.00" },
          }),
        },
        order: {
          findFirst: async () => ({
            id: `order-${confirmedAmount}`,
            status: "Delivered",
            payment: orderPaid,
            paymentMethod: "COD",
            amount: "50.00",
            deliveryFee: "0.00",
            locationPricingSnapshot: null,
          }),
          findUnique: async () => ({
            id: `order-${confirmedAmount}`,
            checkoutGroupId: null,
            status: "Delivered",
            payment: orderPaid,
            amount: "50.00",
            paymentMethod: "COD",
            locationPricingSnapshot: null,
          }),
          updateMany: async ({ data }) => {
            orderPaid = data.payment;
            return { count: 1 };
          },
        },
        purchaseRewardOutcome: { findMany: async () => [] },
        systemAuditOutbox: { create: async () => ({ id: "audit-1" }) },
      };
      const client = { $transaction: (operation) => operation(tx) };

      await verifyDriverCashHandover({
        distributorId: "distributor-1",
        handoverId: handover.id,
        actorAccountId: "distributor-account-1",
        confirmedAmount,
        client,
      });

      assert.equal(collectionStatus, confirmedAmount === "50.00" ? "VERIFIED" : "PENDING_VERIFICATION");
      assert.equal(orderPaid, confirmedAmount === "50.00");
    });
  }
});

test("logistics UI routes retain authenticated permission and distributor context middleware", async () => {
  const routeSource = await readFile(new URL("../routes/distributorRoute.js", import.meta.url), "utf8");
  const controllerSource = await readFile(new URL("../controllers/distributorLogisticsController.js", import.meta.url), "utf8");
  assert.match(routeSource, /get\("\/peer-transfers\/eligible-distributors", authenticate, authorize\("transfer:distributor_read"\), setDistributorContext/);
  assert.match(routeSource, /post\("\/peer-transfers\/:transferId\/reject", authenticate, authorize\("transfer:distributor_request"\), setDistributorContext/);
  assert.match(routeSource, /post\("\/peer-transfers\/:transferId\/evidence", authenticate, authorize\("transfer:distributor_receive"\), setDistributorContext/);
  assert.match(routeSource, /get\("\/peer-transfers\/:transferId\/evidence\/:eventId", authenticate, authorize\("transfer:distributor_read"\), setDistributorContext/);
  assert.match(routeSource, /post\("\/logistics\/manifests\/:manifestId\/optimize", authenticate, authorize\("distributor:logistics_manage"\), setDistributorContext, previewLogisticsManifestOptimization\)/);
  assert.match(routeSource, /patch\("\/logistics\/manifests\/:manifestId\/optimize", authenticate, authorize\("distributor:logistics_manage"\), setDistributorContext, applyLogisticsManifestOptimization\)/);
  assert.match(controllerSource, /sourceDistributorId: req\.distributorId/);
  assert.match(controllerSource, /OR:\s*\[\s*\{ distributorId: req\.distributorId \},\s*\{ sourceDistributorId: req\.distributorId \}/);
});

test("route proposal UI labels deterministic ordering and preserves the current order until apply", async () => {
  const pageSource = await readFile(new URL("../../manufacturer/src/pages/DistributorLogistics.jsx", import.meta.url), "utf8");
  assert.match(pageSource, /proposal\.provenance !== "DETERMINISTIC_FALLBACK"/);
  assert.match(pageSource, /Review deterministic suggested order/);
  assert.match(pageSource, /not road-distance optimized/);
  assert.match(pageSource, /current manifest order remains unchanged unless you apply this proposal/);
  assert.doesNotMatch(pageSource, /Provider-generated|Estimated distance|Estimated travel/);
});

test("driver completion and private evidence routes retain driver and assigned-stop authorization", async () => {
  const routeSource = await readFile(new URL("../routes/driverRoute.js", import.meta.url), "utf8");
  const distributorRouteSource = await readFile(new URL("../routes/distributorRoute.js", import.meta.url), "utf8");
  const controllerSource = await readFile(new URL("../controllers/distributorLogisticsController.js", import.meta.url), "utf8");
  const driverPageSource = await readFile(new URL("../../manufacturer/src/pages/DriverDeliveries.jsx", import.meta.url), "utf8");
  const financePageSource = await readFile(new URL("../../manufacturer/src/pages/DistributorFinanceDashboard.jsx", import.meta.url), "utf8");
  assert.match(routeSource, /driverRouter\.get\("\/manifests", \.\.\.driverContext, authorize\("driver:delivery_read"\), getDriverManifests\)/);
  assert.match(routeSource, /"\/cash-collections"[\s\S]*?authorize\("driver:delivery_read"\)[\s\S]*?getDriverCashCollectionsController/);
  assert.match(routeSource, /"\/cash-handovers"[\s\S]*?authorize\("driver:delivery_complete"\)[\s\S]*?submitDriverCashHandoverController/);
  assert.match(distributorRouteSource, /"\/finance\/cash-reconciliation"[\s\S]*?authorize\("distributor:profile_read"\)[\s\S]*?setDistributorContext[\s\S]*?getDistributorCashReconciliationController/);
  assert.match(distributorRouteSource, /"\/finance\/cash-handovers\/:handoverId\/verify"[\s\S]*?authorize\("distributor:profile_read"\)[\s\S]*?setDistributorContext[\s\S]*?verifyDistributorCashHandoverController/);
  assert.match(routeSource, /"\/manifests\/:manifestId\/stops\/:stopId\/delivery-otp"[\s\S]*?authorize\("driver:delivery_complete"\)[\s\S]*?requireAssignedDriverStop\(undefined, \["IN_TRANSIT"\]\)/);
  assert.match(routeSource, /"\/manifests\/:manifestId\/stops\/:stopId\/complete"[\s\S]*?authorize\("driver:delivery_complete"\)[\s\S]*?requireAssignedDriverStop\(\)[\s\S]*?secureEvidenceUpload\("photo"\)[\s\S]*?completeLogisticsStop/);
  assert.match(routeSource, /"\/manifests\/:manifestId\/stops\/:stopId\/evidence\/:kind"[\s\S]*?authorize\("driver:delivery_read"\)[\s\S]*?requireAssignedDriverStop\(\)[\s\S]*?getLogisticsEvidence/);
  assert.match(controllerSource, /manifest:\s*\{\s*distributorId: req\.distributorId\s*\}/);
  assert.match(controllerSource, /uploadPrivateEvidenceImage/);
  assert.match(controllerSource, /uploadPrivateEvidenceDataUrl/);
  assert.match(controllerSource, /getPrivateEvidenceDownloadUrl\(publicId, kind\)/);
  assert.match(driverPageSource, /responseType: "blob"/);
  assert.match(driverPageSource, /buildPodSubmissionFingerprint/);
  assert.match(driverPageSource, /Submit for distributor confirmation/);
  assert.match(financePageSource, /Confirm cash received/);
  assert.match(financePageSource, /does not remit COD to the company/);
});
