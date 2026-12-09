import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  getActiveRequestCount,
  selectPrismaPoolMetrics,
  startRuntimeTelemetry,
  trackActiveRequest,
} from "../utils/runtimeTelemetry.js";

test("active request tracking releases once on finish or connection close", () => {
  const response = new EventEmitter();
  const before = getActiveRequestCount();
  let continued = false;

  trackActiveRequest({}, response, () => { continued = true; });
  assert.equal(continued, true);
  assert.equal(getActiveRequestCount(), before + 1);

  response.emit("finish");
  response.emit("close");
  assert.equal(getActiveRequestCount(), before);
});

test("Prisma telemetry only selects pool gauges", () => {
  assert.deepEqual(selectPrismaPoolMetrics({
    gauges: [
      { key: "prisma_pool_connections_open", value: 4, labels: { datasource: "db" } },
      { key: "prisma_pool_connections_busy", value: 2, labels: { datasource: "db" } },
      { key: "unrelated_metric", value: 99 },
    ],
  }), {
    prisma_pool_connections_open: 4,
    prisma_pool_connections_busy: 2,
  });
});

test("runtime snapshots include bounded process and database-pool telemetry", async () => {
  let resolveSnapshot;
  const snapshotLogged = new Promise((resolve) => { resolveSnapshot = resolve; });
  const snapshots = [];
  const stop = startRuntimeTelemetry({
    database: {
      $metrics: {
        json: async () => ({
          gauges: [{ key: "prisma_pool_connections_open", value: 3 }],
        }),
      },
    },
    log: {
      info: (message, values) => {
        if (message === "Process runtime resource snapshot.") {
          snapshots.push(values);
          resolveSnapshot();
        }
      },
      warn: assert.fail,
    },
    intervalMs: 60_000,
  });

  try {
    await snapshotLogged;
  } finally {
    stop();
  }

  assert.equal(snapshots.length, 1);
  assert.equal(typeof snapshots[0].processStartId, "string");
  assert.equal(typeof snapshots[0].rssBytes, "number");
  assert.equal(typeof snapshots[0].cpuPercent, "number");
  assert.equal(typeof snapshots[0].activeRequests, "number");
  assert.equal(snapshots[0].databasePool.prisma_pool_connections_open, 3);
});
