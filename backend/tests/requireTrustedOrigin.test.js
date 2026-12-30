import assert from "node:assert/strict";
import test from "node:test";
import { requireTrustedOrigin } from "../middleware/requireTrustedOrigin.js";

const invoke = (origin) => {
  let nextCalled = false;
  let statusCode = 200;
  let responseBody;
  const request = { headers: origin === undefined ? {} : { origin } };
  const response = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      responseBody = body;
      return this;
    },
  };
  requireTrustedOrigin(request, response, () => { nextCalled = true; });
  return { nextCalled, statusCode, responseBody };
};

test("refresh origin guard accepts only a configured browser origin", () => {
  const originalAllowedOrigins = process.env.CORS_ALLOWED_ORIGINS;
  process.env.CORS_ALLOWED_ORIGINS = "https://portal.example.test";
  try {
    assert.equal(invoke("https://portal.example.test").nextCalled, true);
    const deniedOrigin = invoke("https://attacker.example.test");
    assert.equal(deniedOrigin.nextCalled, false);
    assert.equal(deniedOrigin.statusCode, 403);
    assert.equal(deniedOrigin.responseBody.code, "UNTRUSTED_ORIGIN");
    const missingOrigin = invoke(undefined);
    assert.equal(missingOrigin.nextCalled, false);
    assert.equal(missingOrigin.statusCode, 403);
  } finally {
    if (originalAllowedOrigins === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = originalAllowedOrigins;
  }
});
