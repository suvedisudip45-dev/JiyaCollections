import assert from "node:assert/strict";
import test from "node:test";
import {
  createPiiBlindIndex,
  decryptPii,
  encryptPii,
  isPiiCiphertext,
} from "../utils/piiEncryption.js";

const testEnv = (activeKeyId = "test-v1", extraKeys = {}) => ({
  PII_ENCRYPTION_ACTIVE_KEY_ID: activeKeyId,
  PII_ENCRYPTION_KEYS: JSON.stringify({
    "test-v1": Buffer.alloc(32, 1).toString("base64"),
    ...extraKeys,
  }),
  PII_BLIND_INDEX_KEY: Buffer.alloc(32, 2).toString("base64"),
});

test("PII encryption authenticates values to their model-field context", () => {
  const env = testEnv();
  const ciphertext = encryptPii("customer@example.com", { context: "AuthAccount.email", env });

  assert.equal(isPiiCiphertext(ciphertext), true);
  assert.equal(decryptPii(ciphertext, { context: "AuthAccount.email", env }), "customer@example.com");
  assert.throws(
    () => decryptPii(ciphertext, { context: "User.email", env }),
    { code: "PII_CIPHERTEXT_AUTH_FAILED" },
  );
});

test("PII encryption uses a fresh nonce and retains previous keys for rotation", () => {
  const oldEnv = testEnv();
  const first = encryptPii("9800000000", { context: "AuthAccount.phone", env: oldEnv });
  const second = encryptPii("9800000000", { context: "AuthAccount.phone", env: oldEnv });
  const newEnv = testEnv("test-v2", {
    "test-v2": Buffer.alloc(32, 3).toString("base64"),
  });

  assert.notEqual(first, second);
  assert.equal(decryptPii(first, { context: "AuthAccount.phone", env: newEnv }), "9800000000");
});

test("blind indexes are deterministic, context-bound, and normalize case/spacing", () => {
  const env = testEnv();
  const first = createPiiBlindIndex("  Customer@Example.com ", {
    context: "AuthAccount.email",
    env,
  });

  assert.equal(first.length, 22);
  assert.equal(first, createPiiBlindIndex("customer@example.com", {
    context: "AuthAccount.email",
    env,
  }));
  assert.notEqual(first, createPiiBlindIndex("customer@example.com", {
    context: "User.email",
    env,
  }));
});

test("legacy plaintext passes through for staged backfills and null stays null", () => {
  assert.equal(decryptPii("legacy@example.com", { context: "AuthAccount.email" }), "legacy@example.com");
  assert.equal(decryptPii(null, { context: "AuthAccount.email" }), null);
});

test("empty PII values round-trip and ciphertext cannot be re-encrypted as plaintext", () => {
  const env = testEnv();
  const ciphertext = encryptPii("", { context: "User.phone", env });

  assert.equal(decryptPii(ciphertext, { context: "User.phone", env }), "");
  assert.throws(
    () => encryptPii(ciphertext, { context: "User.phone", env }),
    { code: "PII_ENCRYPTION_VALUE_INVALID" },
  );
});

test("encrypted values fail closed when their key or blind-index key is missing", () => {
  const env = testEnv();
  const ciphertext = encryptPii("Example", { context: "User.name", env });
  const withoutOldKey = {
    ...testEnv("test-v2"),
    PII_ENCRYPTION_KEYS: JSON.stringify({
      "test-v2": Buffer.alloc(32, 4).toString("base64"),
    }),
  };

  assert.throws(
    () => decryptPii(ciphertext, { context: "User.name", env: withoutOldKey }),
    { code: "PII_DECRYPTION_KEY_MISSING" },
  );
  assert.throws(
    () => createPiiBlindIndex("Example", {
      context: "User.name",
      env: { ...env, PII_BLIND_INDEX_KEY: "" },
    }),
    { code: "PII_ENCRYPTION_KEY_MISSING" },
  );
});
