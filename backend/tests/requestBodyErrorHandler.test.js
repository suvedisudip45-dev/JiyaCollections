import test from "node:test";
import assert from "node:assert/strict";

import { requestBodyErrorHandler } from "../middleware/requestBodyErrorHandler.js";

const createResponse = (headersSent = false) => ({
  headersSent,
  statusCode: 200,
  payload: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.payload = payload;
    return this;
  },
});

test("returns a standard API error for oversized JSON bodies", () => {
  const res = createResponse();

  requestBodyErrorHandler({ type: "entity.too.large" }, {}, res, assert.fail);

  assert.equal(res.statusCode, 413);
  assert.deepEqual(res.payload, {
    success: false,
    message: "Request body exceeds the allowed size.",
    code: "REQUEST_BODY_TOO_LARGE",
  });
});

test("returns a standard API error for malformed JSON bodies", () => {
  const res = createResponse();

  requestBodyErrorHandler({ type: "entity.parse.failed" }, {}, res, assert.fail);

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.payload, {
    success: false,
    message: "Request body is not valid JSON.",
    code: "INVALID_JSON_BODY",
  });
});

test("forwards unrelated errors and errors after headers are sent", () => {
  const error = new Error("unexpected");
  const forwarded = [];
  const next = (value) => forwarded.push(value);

  requestBodyErrorHandler(error, {}, createResponse(), next);
  requestBodyErrorHandler(error, {}, createResponse(true), next);

  assert.deepEqual(forwarded, [error, error]);
});
