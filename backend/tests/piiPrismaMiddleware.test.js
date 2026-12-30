import assert from "node:assert/strict";
import test from "node:test";
import {
  assertPiiEncryptionRuntimePolicy,
  createPiiPrismaMiddleware,
  getPiiJsonFieldNames,
  transformPiiJsonForBackfill,
} from "../utils/piiPrismaMiddleware.js";
import {
  createPiiBlindIndex,
  isPiiCiphertext,
} from "../utils/piiEncryption.js";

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

test("Prisma middleware encrypts scalar identity fields and persists blind indexes", async () => {
  const env = testEnv();
  const middleware = createPiiPrismaMiddleware({ env });
  let persisted;
  const result = await middleware({
    model: "AuthAccount",
    action: "create",
    args: {
      data: {
        email: "Customer@Example.com",
        phone: "980 000 0000",
        role: "CUSTOMER",
      },
    },
  }, async (params) => {
    persisted = params.args.data;
    return { ...persisted };
  });

  assert.equal(isPiiCiphertext(persisted.email), true);
  assert.equal(isPiiCiphertext(persisted.phone), true);
  assert.equal(persisted.emailBlindIndex, createPiiBlindIndex("Customer@Example.com", {
    context: "AuthAccount.email",
    env,
  }));
  assert.equal(persisted.phoneBlindIndex, createPiiBlindIndex("980 000 0000", {
    context: "AuthAccount.phone",
    env,
    normalize: (value) => value.trim().replace(/\s+/g, ""),
  }));
  assert.equal("emailBlindIndex" in result, false);
  assert.equal(result.email, "Customer@Example.com");
  assert.equal(result.phone, "980 000 0000");
});

test("Prisma middleware encrypts and decrypts portal addresses and driver identifiers", async () => {
  const middleware = createPiiPrismaMiddleware({ env: testEnv() });
  const cases = [
    {
      model: "Manufacturer",
      data: { address: "Factory Street 1", pickupAddress: "Pickup Gate 2", returnInstructions: "Call on arrival" },
    },
    {
      model: "Distributor",
      data: { address: "Store Street 3", street: "North Road", landmark: "Near the bridge", pickupAddress: "Rear entrance", returnInstructions: "Use loading bay" },
    },
    {
      model: "MarketingPartner",
      data: { address: "Office Street 4" },
    },
    {
      model: "DeliveryDriver",
      data: { licenseNumber: "LIC-1234", vehicleRegistration: "BA-1-PA-1234" },
    },
  ];

  for (const { model, data } of cases) {
    let persisted;
    const result = await middleware({
      model,
      action: "create",
      args: { data },
    }, async (params) => {
      persisted = params.args.data;
      return { ...persisted };
    });

    for (const field of Object.keys(data)) {
      assert.equal(isPiiCiphertext(persisted[field]), true, `${model}.${field} is encrypted in storage`);
      assert.equal(result[field], data[field], `${model}.${field} is decrypted for application use`);
    }
  }
});

test("Prisma middleware rewrites unique email and variant phone lookups to blind indexes", async () => {
  const env = testEnv();
  const middleware = createPiiPrismaMiddleware({ env });
  const queries = [];
  await middleware({
    model: "AuthAccount",
    action: "findUnique",
    args: { where: { email: "Customer@Example.com" } },
  }, async (params) => {
    queries.push(params);
    return null;
  });
  await middleware({
    model: "AuthAccount",
    action: "findFirst",
    args: { where: { phone: { in: ["9800000000", "+9779800000000"] } } },
  }, async (params) => {
    queries.push(params);
    return null;
  });

  test("Prisma middleware encrypts notification and challenge delivery destinations", async () => {
    const env = testEnv();
    const middleware = createPiiPrismaMiddleware({ env });
    let notificationPersisted;
    const notification = await middleware({
      model: "Notification",
      action: "create",
      args: { data: { recipientName: "Ada Lovelace", recipientAddress: "ada@example.com" } },
    }, async (params) => {
      notificationPersisted = params.args.data;
      return { ...notificationPersisted };
    });

    test("Prisma middleware encrypts contact snapshots and preserves indexed partner lookups", async () => {
      const env = testEnv();
      const middleware = createPiiPrismaMiddleware({ env });
      let reviewPersisted;
      const review = await middleware({
        model: "Review",
        action: "create",
        args: { data: { userName: "Ada Lovelace", userEmail: "ada@example.com" } },
      }, async (params) => {
        reviewPersisted = params.args.data;
        return { ...reviewPersisted };
      });
      assert.equal(isPiiCiphertext(reviewPersisted.userName), true);
      assert.equal(isPiiCiphertext(reviewPersisted.userEmail), true);
      assert.equal(review.userName, "Ada Lovelace");
      assert.equal(review.userEmail, "ada@example.com");

      let rewrittenWhere;
      await middleware({
        model: "PartnerEquity",
        action: "findUnique",
        args: { where: { email: "Investor@Example.com" } },
      }, async (params) => {
        rewrittenWhere = params.args.where;
        return null;
      });
      assert.deepEqual(rewrittenWhere, {
        emailBlindIndex: createPiiBlindIndex("Investor@Example.com", {
          context: "PartnerEquity.email",
          env,
          normalize: (value) => value.trim().toLowerCase(),
        }),
      });
    });

    assert.equal(isPiiCiphertext(notificationPersisted.recipientName), true);
    assert.equal(isPiiCiphertext(notificationPersisted.recipientAddress), true);
    assert.equal(notification.recipientName, "Ada Lovelace");
    assert.equal(notification.recipientAddress, "ada@example.com");

    let challengePersisted;
    const challenge = await middleware({
      model: "OtpChallenge",
      action: "create",
      args: { data: { destination: "9800000000", purpose: "LOGIN" } },
    }, async (params) => {
      challengePersisted = params.args.data;
      return { ...challengePersisted };
    });
    assert.equal(isPiiCiphertext(challengePersisted.destination), true);
    assert.equal(challengePersisted.destinationBlindIndex, createPiiBlindIndex("9800000000", {
      context: "OtpChallenge.destination",
      env,
    }));
    assert.equal(challenge.destination, "9800000000");

    let rewrittenWhere;
    await middleware({
      model: "OtpChallenge",
      action: "findFirst",
      args: { where: { destination: "9800000000", purpose: "LOGIN" } },
    }, async (params) => {
      rewrittenWhere = params.args.where;
      return null;
    });
    assert.deepEqual(rewrittenWhere, {
      destinationBlindIndex: createPiiBlindIndex("9800000000", {
        context: "OtpChallenge.destination",
        env,
      }),
      purpose: "LOGIN",
    });
  });

  assert.deepEqual(queries[0].args.where, {
    emailBlindIndex: createPiiBlindIndex("Customer@Example.com", {
      context: "AuthAccount.email",
      env,
    }),
  });
  assert.deepEqual(queries[1].args.where, {
    phoneBlindIndex: {
      in: ["9800000000", "+9779800000000"].map((phone) => createPiiBlindIndex(phone, {
        context: "AuthAccount.phone",
        env,
        normalize: (value) => value.trim().replace(/\s+/g, ""),
      })),
    },
  });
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
  assert.equal(getPiiJsonFieldNames("User").includes("addresses"), true);
  assert.equal(getPiiJsonFieldNames("ProfitDistribution").includes("partnerBreakdown"), true);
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

  assert.equal(isPiiCiphertext(persisted[0].addresses[0].phone), true);
  assert.deepEqual(result, { count: 1 });

  const legacy = await middleware({
    model: "User",
    action: "findUnique",
    args: { where: { id: "user-legacy" } },
  }, async () => ({ id: "user-legacy", addresses: [{ phone: "9800000000" }] }));
  assert.deepEqual(legacy.addresses, [{ phone: "9800000000" }]);
});

test("production requires encryption and accepts it only with a valid key configuration", () => {
  assert.throws(
    () => assertPiiEncryptionRuntimePolicy({ NODE_ENV: "production" }),
    { code: "PII_ENCRYPTION_REQUIRED" },
  );
  assert.throws(
    () => assertPiiEncryptionRuntimePolicy({
      NODE_ENV: "production",
      PII_ENCRYPTION_ENABLED: "true",
    }),
    { code: "PII_ENCRYPTION_KEY_INVALID" },
  );
  assert.doesNotThrow(() => assertPiiEncryptionRuntimePolicy({
    NODE_ENV: "production",
    ...testEnv(),
  }));
  assert.doesNotThrow(() => assertPiiEncryptionRuntimePolicy({
    NODE_ENV: "production",
    APP_ENV: "staging",
    PII_ENCRYPTION_ENABLED: "true",
    PII_ENCRYPTION_ACTIVE_KEY_ID: "test-v1",
    PII_ENCRYPTION_KEYS: JSON.stringify({ "test-v1": Buffer.alloc(32, 1).toString("base64") }),
    PII_BLIND_INDEX_KEY: Buffer.alloc(32, 2).toString("base64"),
  }));
});
