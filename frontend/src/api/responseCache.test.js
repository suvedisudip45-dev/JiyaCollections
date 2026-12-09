import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";
import { clearResponseCache, installResponseCache } from "./responseCache.js";

const response = (config, data = { success: true }) => ({
  data,
  status: 200,
  statusText: "OK",
  headers: { "content-type": "application/json" },
  config,
});

const serviceUnavailable = (config) => new axios.AxiosError(
  "Service unavailable",
  axios.AxiosError.ERR_BAD_RESPONSE,
  config,
  null,
  {
    data: { success: false },
    status: 503,
    statusText: "Service Unavailable",
    headers: {},
    config,
  },
);

test("coalesces concurrent identical catalog GET requests", async () => {
  clearResponseCache();
  const client = axios.create();
  let networkCalls = 0;
  client.defaults.adapter = async (config) => {
    networkCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return response(config, { products: [{ id: "p-1" }] });
  };
  installResponseCache(client, () => "");

  const [first, second] = await Promise.all([
    client.get("/api/product/list", { params: { limit: 12 } }),
    client.get("/api/product/list", { params: { limit: 12 } }),
  ]);

  assert.equal(networkCalls, 1);
  assert.deepEqual(first.data, second.data);
  assert.notEqual(first.data, second.data);
});

test("isolates GET requests that use independent cancellation signals", async () => {
  clearResponseCache();
  const client = axios.create();
  let networkCalls = 0;
  let markCancelableStarted;
  const cancelableStarted = new Promise((resolve) => {
    markCancelableStarted = resolve;
  });
  client.defaults.adapter = async (config) => {
    networkCalls += 1;
    if (config.signal) {
      markCancelableStarted();
      await new Promise((resolve, reject) => {
        const cancel = () => reject(new axios.CanceledError("Request canceled.", config));
        config.signal.addEventListener("abort", cancel, { once: true });
        if (config.signal.aborted) cancel();
        setTimeout(() => {
          config.signal.removeEventListener("abort", cancel);
          resolve();
        }, 20);
      });
    } else {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return response(config, { value: "completed" });
  };
  installResponseCache(client, () => "");

  const controller = new AbortController();
  const canceledRequest = client.get("/api/cancellable", { signal: controller.signal });
  const independentRequest = client.get("/api/cancellable");
  await cancelableStarted;
  controller.abort();

  await assert.rejects(canceledRequest, axios.isCancel);
  const result = await independentRequest;

  assert.equal(result.data.value, "completed");
  assert.equal(networkCalls, 2);
});

test("retries transient GET failures with a bounded retry count", async () => {
  clearResponseCache();
  const client = axios.create();
  let networkCalls = 0;
  client.defaults.adapter = async (config) => {
    networkCalls += 1;
    if (networkCalls < 3) throw serviceUnavailable(config);
    return response(config, { value: "recovered" });
  };
  installResponseCache(client, () => "");

  const result = await client.get("/api/status");

  assert.equal(result.data.value, "recovered");
  assert.equal(networkCalls, 3);
});

test("coalesces concurrent GET retries after a shared transient failure", async () => {
  clearResponseCache();
  const client = axios.create();
  let networkCalls = 0;
  client.defaults.adapter = async (config) => {
    networkCalls += 1;
    if (networkCalls === 1) throw serviceUnavailable(config);
    return response(config, { value: "recovered" });
  };
  installResponseCache(client, () => "");

  const results = await Promise.all([
    client.get("/api/shared-retry"),
    client.get("/api/shared-retry"),
  ]);

  assert.equal(networkCalls, 2);
  assert.deepEqual(results.map(({ data }) => data.value), ["recovered", "recovered"]);
});

test("does not automatically retry state-changing requests", async () => {
  clearResponseCache();
  const client = axios.create();
  let networkCalls = 0;
  client.defaults.adapter = async (config) => {
    networkCalls += 1;
    throw serviceUnavailable(config);
  };
  installResponseCache(client, () => "");

  await assert.rejects(client.post("/api/finance/settle-payable", { amount: 10 }));
  assert.equal(networkCalls, 1);
});
