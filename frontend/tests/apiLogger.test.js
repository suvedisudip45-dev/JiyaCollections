import test from "node:test";
import assert from "node:assert/strict";
import { runLoggedApiRequest, trackFrontendEvent } from "../src/utils/apiLogger.js";

test("API logger records operation, status, and duration without response payloads", async () => {
  const originalInfo = console.info;
  const logs = [];
  console.info = (...args) => logs.push(args);

  try {
    const response = await runLoggedApiRequest({
      operation: "orders.list",
      method: "GET",
      request: async () => ({
        status: 200,
        data: { success: true, customerEmail: "private@example.test" },
      }),
    });

    assert.equal(response.status, 200);
    assert.equal(logs[0][0], "[orders.api]");
    assert.equal(logs[0][1].event, "api.response.completed");
    assert.equal(logs[0][1].operation, "orders.list");
    assert.equal(logs[0][1].status, 200);
    assert.equal(typeof logs[0][1].durationMs, "number");
    assert.equal(JSON.stringify(logs).includes("private@example.test"), false);
  } finally {
    console.info = originalInfo;
  }
});

test("API logger warns on application-level rejection and errors on server failures", async () => {
  const originalWarn = console.warn;
  const originalError = console.error;
  const logs = [];
  console.warn = (...args) => logs.push(["warn", ...args]);
  console.error = (...args) => logs.push(["error", ...args]);

  try {
    await runLoggedApiRequest({
      operation: "return-requests.list",
      method: "GET",
      request: async () => ({ status: 200, data: { success: false } }),
    });
    await assert.rejects(
      runLoggedApiRequest({
        operation: "orders.list",
        method: "GET",
        request: async () => {
          const error = new Error("private response detail");
          error.code = "ERR_NETWORK";
          error.response = { status: 500, data: { message: "private response detail" } };
          throw error;
        },
      }),
      /private response detail/,
    );

    assert.equal(logs[0][0], "warn");
    assert.equal(logs[0][2].event, "api.response.rejected");
    assert.equal(logs[1][0], "error");
    assert.equal(logs[1][2].event, "api.request.failed");
    assert.equal(logs[1][2].status, 500);
    assert.equal(JSON.stringify(logs).includes("private response detail"), false);
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
});

test("tracked UI events use a structured category and static action name", () => {
  const originalInfo = console.info;
  const logs = [];
  console.info = (...args) => logs.push(args);

  try {
    trackFrontendEvent("order.cancel.succeeded");
    assert.deepEqual(logs[0], [
      "[orders.track]",
      {
        event: "ui.action",
        scope: "customer.orders",
        action: "order.cancel.succeeded",
      },
    ]);
  } finally {
    console.info = originalInfo;
  }
});
