import test from "node:test";
import assert from "node:assert/strict";

const corsEnvKeys = [
  "CORS_ALLOWED_ORIGINS",
  "ACCEPTED_URL",
  "FRONTEND_URL",
  "ADMIN_URL",
  "MANUFACTURER_URL",
  "MARKETING_URL",
];
const originalEnv = Object.fromEntries(corsEnvKeys.map((key) => [key, process.env[key]]));

const restoreCorsEnv = () => {
  for (const key of corsEnvKeys) {
    if (originalEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalEnv[key];
    }
  }
};

const loadCorsConfig = async () => {
  const {
    ALLOWED_CORS_HEADERS,
    createCorsOptions,
    getAllowedOrigins,
    isOriginAllowed,
  } = await import("../config/cors.js");
  return { ALLOWED_CORS_HEADERS, createCorsOptions, getAllowedOrigins, isOriginAllowed };
};

test("CORS permits idempotency keys used by state-changing API requests", async () => {
  const { ALLOWED_CORS_HEADERS } = await loadCorsConfig();

  assert.ok(ALLOWED_CORS_HEADERS.some((header) => header.toLowerCase() === "idempotency-key"));
});

test("CORS does not allow legacy request-signature headers", async () => {
  const { ALLOWED_CORS_HEADERS } = await loadCorsConfig();
  const allowedHeaders = ALLOWED_CORS_HEADERS.map((header) => header.toLowerCase());

  assert.ok(!allowedHeaders.includes("request-signature"));
  assert.ok(!allowedHeaders.includes("x-request-signature"));
});

test("CORS accepts the unified origin list and portal origin fallbacks", async () => {
  process.env.CORS_ALLOWED_ORIGINS = "https://shop.example.com, https://admin.example.com, http://localhost:5173";
  process.env.ACCEPTED_URL = "https://accepted.example.com";
  process.env.FRONTEND_URL = "https://frontend.example.com";
  process.env.ADMIN_URL = "https://legacy-admin.example.com";
  process.env.MANUFACTURER_URL = "https://manufacturer.example.com";
  process.env.MARKETING_URL = "https://marketing.example.com";

  try {
    const { getAllowedOrigins, isOriginAllowed } = await loadCorsConfig();
    const allowed = getAllowedOrigins();

    assert.ok(allowed.includes("https://shop.example.com"));
    assert.ok(isOriginAllowed("http://localhost:5173"));
    assert.ok(isOriginAllowed("https://shop.example.com"));
    assert.ok(isOriginAllowed("https://accepted.example.com"));
    assert.ok(isOriginAllowed("https://frontend.example.com"));
    assert.ok(isOriginAllowed("https://legacy-admin.example.com"));
    assert.ok(isOriginAllowed("https://manufacturer.example.com"));
    assert.ok(isOriginAllowed("https://marketing.example.com"));
    assert.ok(!isOriginAllowed("https://blocked.example.com"));
  } finally {
    restoreCorsEnv();
  }
});

test("CORS canonicalizes trailing slashes and default ports", async () => {
  process.env.CORS_ALLOWED_ORIGINS = "https://admin.example.com/";
  process.env.ADMIN_URL = "https://admin.example.com:443";

  try {
    const { getAllowedOrigins, isOriginAllowed } = await loadCorsConfig();

    assert.deepEqual(getAllowedOrigins(), ["https://admin.example.com"]);
    assert.equal(isOriginAllowed("https://admin.example.com"), true);
  } finally {
    restoreCorsEnv();
  }
});

test("CORS options allow configured origins and mark other origins as forbidden", async () => {
  process.env.CORS_ALLOWED_ORIGINS = "https://shop.example.com";

  try {
    const { createCorsOptions } = await loadCorsConfig();
    const originCallback = createCorsOptions().origin;
    let allowed;
    let rejected;

    originCallback("https://shop.example.com", (error, value) => {
      allowed = { error, value };
    });
    originCallback("https://blocked.example.com", (error) => {
      rejected = error;
    });

    assert.deepEqual(allowed, { error: null, value: true });
    assert.equal(rejected.code, "CORS_ORIGIN_DENIED");
    assert.equal(rejected.statusCode, 403);
  } finally {
    restoreCorsEnv();
  }
});
