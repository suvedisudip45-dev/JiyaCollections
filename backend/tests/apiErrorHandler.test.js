import assert from "node:assert/strict";
import test from "node:test";
import { createApiErrorHandler } from "../middleware/apiErrorHandler.js";

const createResponse = () => ({
  statusCode: 200,
  body: null,
  headers: {},
  vary(value) {
    const existing = this.headers.Vary;
    this.headers.Vary = existing ? `${existing}, ${value}` : value;
    return this;
  },
  set(headers) {
    Object.assign(this.headers, headers);
    return this;
  },
  status(statusCode) {
    this.statusCode = statusCode;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test("CORS rejection is logged and returned as a correlated 403, not a 500", () => {
  const warnings = [];
  const response = createResponse();
  const error = Object.assign(new Error("Origin is not allowed by CORS."), {
    code: "CORS_ORIGIN_DENIED",
    statusCode: 403,
  });

  createApiErrorHandler({
    warn: (...args) => warnings.push(args),
    error: assert.fail,
  })(error, {
    correlationId: "req-123",
    method: "OPTIONS",
    path: "/api/product/list",
    get: () => "https://blocked.example.com",
  }, response, assert.fail);

  assert.equal(response.statusCode, 403);
  assert.equal(response.body.code, "CORS_ORIGIN_DENIED");
  assert.equal(response.body.correlationId, "req-123");
  assert.equal(response.headers.Vary, "Origin");
  assert.equal(response.headers["Cache-Control"], "no-store, private, max-age=0");
  assert.equal(response.headers["CDN-Cache-Control"], "no-store");
  assert.equal(response.headers["Surrogate-Control"], "no-store");
  assert.equal(warnings.length, 1);
});

test("unexpected errors return a safe correlated 500 and log diagnostic identifiers", () => {
  const errors = [];
  const response = createResponse();

  createApiErrorHandler({
    warn: assert.fail,
    error: (...args) => errors.push(args),
  })(Object.assign(new Error("private diagnostic"), { code: "DB_FAILURE" }), {
    correlationId: "req-456",
    method: "GET",
    path: "/api/product/list",
  }, response, assert.fail);

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.body, {
    success: false,
    message: "An unexpected server error occurred.",
    code: "INTERNAL_SERVER_ERROR",
    correlationId: "req-456",
  });
  assert.equal(JSON.stringify(response.body).includes("private diagnostic"), false);
  assert.equal(errors[0][1].errorCode, "DB_FAILURE");
});
