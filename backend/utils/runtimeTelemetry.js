import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { logger } from "./logger.js";

const PROCESS_START_ID = randomUUID();
const POOL_METRIC_KEYS = new Set([
  "prisma_pool_connections_open",
  "prisma_pool_connections_busy",
  "prisma_pool_connections_idle",
]);

let activeRequests = 0;
let telemetryTimer = null;
let eventLoopHistogram = null;

export const trackActiveRequest = (_req, res, next) => {
  activeRequests += 1;
  let completed = false;
  const release = () => {
    if (completed) return;
    completed = true;
    activeRequests = Math.max(0, activeRequests - 1);
  };
  res.once("finish", release);
  res.once("close", release);
  next();
};

export const getActiveRequestCount = () => activeRequests;

export const selectPrismaPoolMetrics = (metrics) => {
  const selected = {};
  for (const metric of metrics?.gauges || []) {
    if (POOL_METRIC_KEYS.has(metric.key)) selected[metric.key] = metric.value;
  }
  return selected;
};

export const startRuntimeTelemetry = ({
  database,
  log = logger,
  intervalMs = 60_000,
} = {}) => {
  if (telemetryTimer) return () => {};
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000) {
    throw new TypeError("Runtime telemetry interval must be at least one second.");
  }

  eventLoopHistogram = monitorEventLoopDelay({ resolution: 20 });
  eventLoopHistogram.enable();

  let lastSampleAt = Date.now();
  let lastCpuUsage = process.cpuUsage();
  let reporting = false;

  const report = async () => {
    if (reporting) return;
    reporting = true;
    const sampledAt = Date.now();
    const elapsedMs = Math.max(1, sampledAt - lastSampleAt);
    const cpuUsage = process.cpuUsage(lastCpuUsage);
    const memory = process.memoryUsage();
    const eventLoopDelayMs = {
      p95: Number((eventLoopHistogram.percentile(95) / 1e6).toFixed(2)),
      p99: Number((eventLoopHistogram.percentile(99) / 1e6).toFixed(2)),
      max: Number((eventLoopHistogram.max / 1e6).toFixed(2)),
    };

    lastSampleAt = sampledAt;
    lastCpuUsage = process.cpuUsage();
    eventLoopHistogram.reset();

    let databasePool = null;
    if (database) {
      try {
        databasePool = selectPrismaPoolMetrics(await database.$metrics.json());
      } catch (error) {
        log.warn("Prisma pool metrics snapshot failed.", {
          processStartId: PROCESS_START_ID,
          errorName: error?.name || "Error",
          errorCode: error?.code || null,
        });
      }
    }

    log.info("Process runtime resource snapshot.", {
      processStartId: PROCESS_START_ID,
      pid: process.pid,
      nodeVersion: process.version,
      uptimeSeconds: Number(process.uptime().toFixed(1)),
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
      cpuPercent: Number((((cpuUsage.user + cpuUsage.system) / 1000 / elapsedMs) * 100).toFixed(2)),
      activeRequests,
      eventLoopDelayMs,
      databasePool,
    });

    reporting = false;
  };

  log.info("Process runtime initialized.", {
    processStartId: PROCESS_START_ID,
    pid: process.pid,
    nodeVersion: process.version,
  });
  void report();
  telemetryTimer = setInterval(() => { void report(); }, intervalMs);
  telemetryTimer.unref?.();

  return () => {
    if (telemetryTimer) clearInterval(telemetryTimer);
    telemetryTimer = null;
    eventLoopHistogram?.disable();
    eventLoopHistogram = null;
  };
};
