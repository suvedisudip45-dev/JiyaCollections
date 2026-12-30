import assert from "node:assert/strict";
import test from "node:test";
import {
  assertPiiEncryptionRuntimePolicy,
  createPiiPrismaMiddleware,
  getPiiJsonFieldNames,
  transformPiiJsonForBackfill,
} from "../utils/piiPrismaMiddleware.js";
import { isPiiCiphertext } from "../utils/piiEncryption.js";

const testEnv = () => ({
  NODE_ENV: "test",
  PII_ENCRYPTION_ENABLED: "true",
  PII_ENCRYPTION_ACTIVE_KEY_ID: "test-v1",
  PII_ENCRYPTION_KEYS: JSON.stringify({
    "test-v1": Buffer.alloc(32, 1).toString("base64"),
  }),
  PII_BLIND_INDEX_KEY: Buffer.alloc(32, 2).toString("base64"),
});

test("Prisma middleware encrypts JSON writes and decrypts returned values", async () => {
  const env = testEnv();
  const middleware = createPiiPrismaMiddleware({ env });
  const address = { firstName: "Ada", phone: "9800000000", city: "Kathmandu" };
  let persisted;

  const result = await middleware({
    model: "Order",
    action: "create",
    args: { data: { id: "order-1", address, rewardApplied: { source: "MARKETING_CARD" } } },
  }, async (params) => {
    persisted = params.args.data;
    return { ...persisted };
  });

  assert.equal(isPiiCiphertext(persisted.address.firstName), true);
  assert.equal(isPiiCiphertext(persisted.address.phone), true);
  assert.equal(persisted.address.city, "Kathmandu");
  assert.deepEqual(persisted.rewardApplied, { source: "MARKETING_CARD" });
  assert.deepEqual(result.address, address);
  assert.deepEqual(result.rewardApplied, { source: "MARKETING_CARD" });
});

test("backfill and runtime share encrypted JSON policy while preserving query-critical fields", () => {
  const env = testEnv();
  const encrypted = transformPiiJsonForBackfill("Order", {
    address: { firstName: "Ada", phone: "9800000000", province: "Bagmati" },
    items: [{ name: "Dress" }],
    rewardApplied: { source: "MARKETING_CARD" },
  }, env);

  assert.equal(isPiiCiphertext(encrypted.address.firstName), true);
  assert.equal(isPiiCiphertext(encrypted.address.phone), true);
  assert.equal(encrypted.address.province, "Bagmati");
  assert.deepEqual(encrypted.items, [{ name: "Dress" }]);
  assert.deepEqual(encrypted.rewardApplied, { source: "MARKETING_CARD" });
  assert.equal(getPiiJsonFieldNames("User").includes("addresses"), false);
});

test("Prisma JSON set operations encrypt the assigned value, not the Prisma operator", async () => {
  const env = testEnv();
  const middleware = createPiiPrismaMiddleware({ env });
  let persisted;
  await middleware({
    model: "Order",
    action: "update",
    args: {
      where: { id: "order-1" },
      data: { address: { set: { firstName: "Ada", city: "Kathmandu" } } },
    },
  }, async (params) => {
    persisted = params.args.data.address;
    return { id: "order-1", address: persisted.set };
  });

  assert.equal(isPiiCiphertext(persisted.set.firstName), true);
  assert.equal(persisted.set.city, "Kathmandu");
});

test("encrypted JSON filters fail explicitly instead of returning misleading results", async () => {
  const middleware = createPiiPrismaMiddleware({ env: testEnv() });
  let called = false;
  await assert.rejects(
    middleware({
      model: "Order",
      action: "findMany",
      args: { where: { address: { path: ["phone"], string_contains: "980" } } },
    }, async () => {
      called = true;
      return [];
    }),
    { code: "PII_JSON_FILTER_UNSUPPORTED" },
  );
  assert.equal(called, false);
});

test("Prisma middleware transparently reads legacy JSON and supports bulk writes", async () => {
  const env = testEnv();
  const middleware = createPiiPrismaMiddleware({ env });
  let persisted;
  const result = await middleware({
    model: "User",
    action: "createMany",
    args: { data: [{ id: "user-1", addresses: [{ phone: "9800000000" }] }] },
  }, async (params) => {
    persisted = params.args.data;
    return { count: persisted.length };
  });

  assert.deepEqual(persisted[0].addresses, [{ phone: "9800000000" }]);
  assert.deepEqual(result, { count: 1 });

  const legacy = await middleware({
    model: "User",
    action: "findUnique",
    args: { where: { id: "user-legacy" } },
  }, async () => ({ id: "user-legacy", addresses: [{ phone: "9800000000" }] }));
  assert.deepEqual(legacy.addresses, [{ phone: "9800000000" }]);
});

test("production refuses partial encryption opt-in while preserving legacy startup", () => {
  assert.throws(
    () => assertPiiEncryptionRuntimePolicy({ NODE_ENV: "production", PII_ENCRYPTION_ENABLED: "true" }),
    { code: "PII_ENCRYPTION_ROLLOUT_INCOMPLETE" },
  );
  assert.doesNotThrow(() => assertPiiEncryptionRuntimePolicy({ NODE_ENV: "production" }));
  assert.doesNotThrow(() => assertPiiEncryptionRuntimePolicy({
    NODE_ENV: "production",
    APP_ENV: "staging",
    PII_ENCRYPTION_ENABLED: "true",
    PII_ENCRYPTION_ACTIVE_KEY_ID: "test-v1",
    PII_ENCRYPTION_KEYS: JSON.stringify({ "test-v1": Buffer.alloc(32, 1).toString("base64") }),
    PII_BLIND_INDEX_KEY: Buffer.alloc(32, 2).toString("base64"),
  }));
});
