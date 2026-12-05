import assert from "node:assert/strict";
import test from "node:test";
import {
  createRouteManifest,
  deterministicRouteSequence,
} from "../services/distributorLogisticsService.js";

test("deterministic route sequencing prioritizes urgent stops and time windows", () => {
  const sequenced = deterministicRouteSequence([
    { priority: "normal", addressSnapshot: { district: "Kathmandu", city: "Kathmandu" } },
    { priority: "urgent", timeWindowStart: "2026-11-26T09:00:00Z", addressSnapshot: { district: "Kathmandu", city: "Baneshwor" } },
    { priority: "high", timeWindowStart: "2026-11-26T08:00:00Z", addressSnapshot: { district: "Lalitpur", city: "Patan" } },
  ]);
  assert.equal(sequenced[0].priority, "urgent");
  assert.equal(sequenced[1].priority, "high");
  assert.equal(sequenced[2].priority, "normal");
});

test("route fallback is deterministic by priority, window, district, and city", () => {
  const first = deterministicRouteSequence([
    { priority: "normal", address: { district: "Lalitpur", city: "Patan" } },
    { priority: "normal", address: { district: "Kathmandu", city: "Baneshwor" } },
  ]);
  assert.equal(first[0].address.district, "Kathmandu");
  assert.equal(first[1].address.district, "Lalitpur");
});

test("manifest creation snapshots null and non-object order addresses as empty objects", async () => {
  let createdManifest;
  const assignments = [
    { id: "assignment-1", orderId: "order-1", order: { address: null } },
    { id: "assignment-2", orderId: "order-2", order: { address: "null" } },
  ];
  const client = {
    $transaction: (callback) => callback({
      orderAssignment: { findMany: async () => assignments },
      deliveryRouteManifest: {
        findUnique: async () => null,
        create: async ({ data }) => {
          createdManifest = data;
          return data;
        },
      },
    }),
  };

  await createRouteManifest({
    distributorId: "distributor-1",
    actorAccountId: "account-1",
    body: { assignmentIds: assignments.map(({ id }) => id) },
    client,
  });

  assert.deepEqual(
    createdManifest.stops.create.map(({ addressSnapshot }) => addressSnapshot),
    [{}, {}],
  );
});
