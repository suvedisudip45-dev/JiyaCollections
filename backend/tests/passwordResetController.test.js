import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import {
  requestPasswordReset,
  resetPasswordWithTfaToken,
} from "../controllers/authController.js";

test("password recovery configuration errors return a generic server response", async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const result = { statusCode: 200, body: null };
  process.env.NODE_ENV = "production";

  try {
    const response = {
      status(code) {
        result.statusCode = code;
        return {
          json(body) {
            result.body = body;
            return body;
          },
        };
      },
    };
    await requestPasswordReset({
      body: {
        email: "customer@example.test",
        phone: "9812345678",
        portal: "CUSTOMER",
      },
      headers: {},
      ip: "203.0.113.10",
      correlationId: "test-correlation",
    }, response);

    assert.equal(result.statusCode, 503);
    assert.deepEqual(result.body, {
      success: false,
      message: "Password recovery is temporarily unavailable.",
      code: "PASSWORD_RESET_NOT_CONFIGURED",
    });

    test("customer password reset rejects plaintext password submissions", async () => {
      const previousPrivateKey = process.env.PASSWORD_ENCRYPTION_PRIVATE_KEY;
      const { privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 3072,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      process.env.PASSWORD_ENCRYPTION_PRIVATE_KEY = privateKey;

      const result = { statusCode: 200, body: null };
      const response = {
        status(code) {
          result.statusCode = code;
          return {
            json(body) {
              result.body = body;
              return body;
            },
          };
        },
      };

      try {
        await resetPasswordWithTfaToken({
          body: {
            challengeId: "123e4567-e89b-12d3-a456-426614174000",
            tfaToken: "A".repeat(43),
            newPassword: "StrongPassword9!",
            confirmPassword: "StrongPassword9!",
            portal: "CUSTOMER",
          },
          headers: {},
          ip: "203.0.113.10",
          correlationId: "test-correlation",
        }, response);

        assert.equal(result.statusCode, 400);
        assert.equal(result.body.code, "INVALID_PASSWORD_ENVELOPE");
      } finally {
        if (previousPrivateKey === undefined) delete process.env.PASSWORD_ENCRYPTION_PRIVATE_KEY;
        else process.env.PASSWORD_ENCRYPTION_PRIVATE_KEY = previousPrivateKey;
      }
    });
    assert.equal(JSON.stringify(result.body).includes("customer@example.test"), false);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});
