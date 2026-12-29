import test from "node:test";
import assert from "node:assert/strict";
import { installApiLogging, runLoggedFetch } from "./apiLogger.js";

const createClient = () => {
  const requestHandlers = [];
  const responseHandlers = [];
  return {
    isCancel: () => false,
    interceptors: {
      request: { use: (handler) => requestHandlers.push(handler) },
      response: {
        use: (onSuccess, onFailure) => responseHandlers.push({ onSuccess, onFailure }),
      },
    },
    requestHandlers,
    responseHandlers,
  };
};

test("admin Axios logger redacts path identifiers and excludes query and response data", () => {
  const originalInfo = console.info;
  const logs = [];
  console.info = (...args) => logs.push(args);
  const client = createClient();

  try {
    installApiLogging(client);
    installApiLogging(client);
    assert.equal(client.requestHandlers.length, 1);
    assert.equal(client.responseHandlers.length, 1);

    const config = client.requestHandlers[0]({
      method: "post",
      url: "https://api.example.test/api/orders/65f1a72d6a53210012345678/cancel?customer=email%40example.test",
    });
    const response = {
      status: 200,
      data: { success: true, customerEmail: "private@example.test" },
      config,
    };

    assert.equal(client.responseHandlers[0].onSuccess(response), response);
    assert.equal(logs[0][0], "[admin.api]");
    assert.equal(logs[0][1].event, "api.response.completed");
    assert.equal(logs[0][1].method, "POST");
    assert.equal(logs[0][1].route, "/api/orders/:param/cancel");
    assert.equal(logs[0][1].status, 200);
    assert.equal(JSON.stringify(logs).includes("65f1a72d6a53210012345678"), false);
    assert.equal(JSON.stringify(logs).includes("customerEmail"), false);
    assert.equal(JSON.stringify(logs).includes("customer=email"), false);
  } finally {
    console.info = originalInfo;
  }
});

test("admin Axios logger warns on client errors and errors on server failures", async () => {
  const originalWarn = console.warn;
  const originalError = console.error;
  const logs = [];
  console.warn = (...args) => logs.push(["warn", ...args]);
  console.error = (...args) => logs.push(["error", ...args]);
  const client = createClient();

  try {
    installApiLogging(client);
    const config = client.requestHandlers[0]({
      method: "get",
      url: "/api/customers",
    });
    client.responseHandlers[0].onSuccess({
      status: 200,
      data: { success: false },
      config,
    });
    const requestFailure = (status) => {
      const error = new Error("private API response");
      error.code = "ERR_BAD_RESPONSE";
      error.response = { status };
      error.config = config;
      return client.responseHandlers[0].onFailure(error);
    };

    await assert.rejects(requestFailure(403), /private API response/);
    await assert.rejects(requestFailure(500), /private API response/);

    assert.equal(logs[0][0], "warn");
    assert.equal(logs[0][2].event, "api.response.rejected");
    assert.equal(logs[0][2].status, 200);
    assert.equal(logs[1][0], "warn");
    assert.equal(logs[1][2].event, "api.request.failed");
    assert.equal(logs[1][2].status, 403);
    assert.equal(logs[2][0], "error");
    assert.equal(logs[2][2].status, 500);
    assert.equal(JSON.stringify(logs).includes("private API response"), false);
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
});

test("direct fetch APIs log status and preserve the Response for their caller", async () => {
  const originalInfo = console.info;
  const logs = [];
  console.info = (...args) => logs.push(args);
  const response = { ok: true, status: 200 };

  try {
    const result = await runLoggedFetch({
      operation: "auth.password-encryption-key",
      method: "GET",
      request: async () => response,
    });

    assert.equal(result, response);
    assert.equal(logs[0][0], "[admin.api]");
    assert.equal(logs[0][1].event, "api.response.completed");
    assert.equal(logs[0][1].route, "auth.password-encryption-key");
    assert.equal(logs[0][1].status, 200);
  } finally {
    console.info = originalInfo;
  }
});
