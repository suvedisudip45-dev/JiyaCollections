import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import "dotenv/config";
import { serializeLoginResponse, serializeSessionProfile } from "../dtos/authDto.js";
import {
  getAccountWorkspaceRoles,
  getActiveWorkspaceRoles,
  isWorkspaceProfileActive,
  resolvePassword,
  resolveTargetPortal,
} from "../services/authService.js";
import { generateAccessToken, verifyAccessToken } from "../services/tokenService.js";
import {
  clearRefreshCookie,
  getRefreshCookie,
  setRefreshCookie,
} from "../utils/refreshCookie.js";
import {
  createAuthenticate,
  setDistributorContext,
  setManufacturerContext,
} from "../middleware/unifiedAuth.js";

const encrypt = (value) => {
  const key = Buffer.from(process.env.AES_SECRET_KEY, "hex");
  const iv = Buffer.from(process.env.AES_IV, "hex");
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([cipher.update(value, "utf8"), cipher.final()]).toString("base64");
};

test("login request decrypts password and target portal without a request IV", () => {
  const body = {
    email: "admin@example.com",
    targetPortal: encrypt("ADMIN"),
    encryptedPassword: encrypt("StrongPass123!"),
  };

  assert.equal(resolvePassword(body), "StrongPass123!");
  assert.equal(resolveTargetPortal(body.targetPortal), "ADMIN");
  assert.equal(Object.hasOwn(body, "iv"), false);
});

test("workspace access includes only active role mappings with active profiles", () => {
  const account = {
    role: "MANUFACTURER",
    manufacturerProfile: { id: "manufacturer-1" },
    distributorProfile: { id: "distributor-1", status: "ACTIVE", isActive: true },
    roleMappings: [
      { isActive: true, role: { code: "MANUFACTURER", isActive: true } },
      { isActive: true, role: { code: "DISTRIBUTOR", isActive: true } },
      { isActive: true, role: { code: "ADMIN", isActive: false } },
      { isActive: false, role: { code: "CUSTOMER", isActive: true } },
    ],
  };

  assert.deepEqual(getAccountWorkspaceRoles(account), ["MANUFACTURER", "DISTRIBUTOR"]);
  assert.deepEqual(getActiveWorkspaceRoles(account), ["MANUFACTURER", "DISTRIBUTOR"]);
  assert.equal(isWorkspaceProfileActive(account, "MANUFACTURER"), true);
  assert.equal(isWorkspaceProfileActive(account, "DISTRIBUTOR"), true);
  const offlineAccount = {
    ...account,
    distributorProfile: { ...account.distributorProfile, isActive: false },
  };
  assert.equal(isWorkspaceProfileActive(offlineAccount, "DISTRIBUTOR"), true);
  assert.deepEqual(getActiveWorkspaceRoles(offlineAccount), ["MANUFACTURER", "DISTRIBUTOR"]);
  assert.equal(isWorkspaceProfileActive({ ...account, distributorProfile: { ...account.distributorProfile, status: "PENDING_APPROVAL" } }, "DISTRIBUTOR"), false);
  assert.equal(isWorkspaceProfileActive({ ...offlineAccount, distributorProfile: { ...offlineAccount.distributorProfile, status: "SUSPENDED" } }, "DISTRIBUTOR"), false);
  assert.equal(isWorkspaceProfileActive({ ...account, manufacturerProfile: null }, "MANUFACTURER"), false);
  assert.deepEqual(getActiveWorkspaceRoles({ ...account, distributorProfile: { ...account.distributorProfile, status: "PENDING_APPROVAL" } }), ["MANUFACTURER"]);
});

test("offline distributor can authenticate and keep distributor workspace access", async () => {
  const account = {
    id: "account-1",
    role: "DISTRIBUTOR",
    status: "ACTIVE",
    mustChangePassword: false,
    customerProfile: null,
    adminProfile: null,
    manufacturerProfile: null,
    distributorProfile: {
      id: "distributor-1",
      accountId: "account-1",
      status: "ACTIVE",
      isActive: false,
    },
    marketingPartnerProfile: null,
    roleMappings: [{ isActive: true, role: { code: "DISTRIBUTOR", isActive: true } }],
  };
  const token = generateAccessToken({
    accountId: account.id,
    role: "DISTRIBUTOR",
    profileId: account.distributorProfile.id,
    portalAccess: ["DISTRIBUTOR"],
  });
  const claims = verifyAccessToken(token);
  const client = {
    authSession: {
      findUnique: async () => ({
        id: "session-1",
        accountId: account.id,
        tokenFamilyId: "family-1",
        tokenType: "ACCESS",
        expiresAt: new Date(Date.now() + 60_000),
        revokedAt: null,
      }),
    },
    authAccount: { findUnique: async () => account },
  };
  const req = {
    headers: { authorization: `Bearer ${token}` },
    body: {},
    originalUrl: "/api/distributor/availability",
  };
  let response;
  let nextCalled = false;

  await createAuthenticate(client, { MFA_ENABLED: "false" })(
    req,
    {
      status: (code) => ({
        json: (body) => {
          response = { code, body };
        },
      }),
    },
    () => {
      nextCalled = true;
    },
  );

  assert.equal(claims.token_type, "access");
  assert.equal(nextCalled, true);
  assert.equal(response, undefined);
  assert.equal(req.auth.distributorId, account.distributorProfile.id);
});

test("customer contact setup is allowed while other customer actions require a phone", async () => {
  const account = {
    id: "customer-account",
    role: "CUSTOMER",
    status: "ACTIVE",
    customerProfile: { id: "customer-profile", isDisabled: false, phone: "" },
    adminProfile: null,
    manufacturerProfile: null,
    distributorProfile: null,
    marketingPartnerProfile: null,
    roleMappings: [],
  };
  const token = generateAccessToken({
    accountId: account.id,
    role: "CUSTOMER",
    profileId: account.customerProfile.id,
  });
  const client = {
    authSession: {
      findUnique: async () => ({
        id: "customer-session",
        accountId: account.id,
        tokenFamilyId: "customer-family",
        tokenType: "ACCESS",
        expiresAt: new Date(Date.now() + 60_000),
        revokedAt: null,
      }),
    },
    authAccount: { findUnique: async () => account },
  };
  const authenticate = createAuthenticate(client, { MFA_ENABLED: "false" });
  const invoke = async (path) => {
    const req = {
      headers: { authorization: `Bearer ${token}` },
      body: {},
      originalUrl: path,
    };
    let response;
    let nextCalled = false;
    await authenticate(
      req,
      {
        status: (statusCode) => ({
          json: (body) => {
            response = { statusCode, body };
          },
        }),
      },
      () => { nextCalled = true; },
    );
    return { response, nextCalled };
  };

  const blocked = await invoke("/api/order/list");
  assert.equal(blocked.nextCalled, false);
  assert.equal(blocked.response.statusCode, 403);
  assert.equal(blocked.response.body.code, "CUSTOMER_PHONE_REQUIRED");

  for (const path of [
    "/api/user/profile",
    "/api/user/profile/contact",
    "/api/auth/me",
    "/api/auth/logout",
  ]) {
    const allowed = await invoke(path);
    assert.equal(allowed.nextCalled, true, `${path} remains available for contact setup`);
    assert.equal(allowed.response, undefined);
  }
});

test("manufacturer login can attach both approved workspace contexts", () => {
  const req = {
    auth: {
      accountId: "account-1",
      profileId: "manufacturer-1",
      roles: ["MANUFACTURER", "DISTRIBUTOR"],
      manufacturerId: "manufacturer-1",
      distributorId: "distributor-1",
      manufacturer: { id: "manufacturer-1", name: "Factory" },
      distributor: { id: "distributor-1", name: "Hub", status: "ACTIVE", isActive: true },
    },
    body: {},
  };
  const res = { status: () => { throw new Error("Unexpected response"); }, json: () => { throw new Error("Unexpected response"); } };
  let nextCalls = 0;

  setManufacturerContext(req, res, () => { nextCalls += 1; });
  setDistributorContext(req, res, () => { nextCalls += 1; });

  assert.equal(nextCalls, 2);
  assert.equal(req.manufacturerId, "manufacturer-1");
  assert.equal(req.distributorId, "distributor-1");
  assert.equal(req.body.manufacturerId, "manufacturer-1");
  assert.equal(req.body.distributorId, "distributor-1");
  assert.equal(req.manufacturer.id, "manufacturer-1");
  assert.equal(req.distributor.id, "distributor-1");
});

test("login response is an explicit allow-list", () => {
  const response = serializeLoginResponse({
    token: "access-token",
    accessToken: "access-token",
    refreshTokenExpiresAt: 1790000000000,
    account: {
      id: "account-id",
      email: "admin@example.com",
      phone: "test-phone",
      role: "ADMIN",
      status: "ACTIVE",
      mustChangePassword: true,
      passwordHash: "must-not-leak",
    },
    profile: { password: "must-not-leak" },
  });

  assert.deepEqual(Object.keys(response).sort(), ["accessToken", "account", "message", "refreshTokenExpiresAt", "success", "token"]);
  assert.deepEqual(Object.keys(response.account).sort(), [
    "availableWorkspaces",
    "email",
    "id",
    "mustChangePassword",
    "phone",
    "primaryRole",
    "role",
    "status",
  ]);
  assert.equal(response.account.mustChangePassword, true);
  assert.equal(JSON.stringify(response).includes("password"), false);
  assert.equal(JSON.stringify(response).includes("profile"), false);
  assert.equal(JSON.stringify(response).includes("iv"), false);
});

test("session profile serialization excludes password hashes and unrelated portals", () => {
  const adminResponse = serializeSessionProfile({
    id: "account-1",
    email: "admin@example.com",
    phone: "9800000000",
    role: "ADMIN",
    status: "ACTIVE",
    profileImageUrl: "https://images.example/admin.webp",
    passwordHash: "account-hash",
    adminProfile: { id: "admin-1", email: "admin@example.com", phone: "9800000000", password: "legacy-hash" },
    customerProfile: { id: "customer-1", password: "unrelated-hash" },
    manufacturerProfile: { id: "manufacturer-1", password: "unrelated-hash" },
    marketingPartnerProfile: { id: "partner-1", passwordHash: "unrelated-hash" },
  });
  const serialized = JSON.stringify(adminResponse);
  assert.equal(serialized.includes("hash"), false);
  assert.equal(adminResponse.account.profileImageUrl, "https://images.example/admin.webp");
  assert.equal(Object.hasOwn(adminResponse, "user"), false);
  assert.equal(Object.hasOwn(adminResponse, "manufacturer"), false);
  assert.equal(Object.hasOwn(adminResponse, "partner"), false);

  const customerResponse = serializeSessionProfile({
    id: "account-2",
    email: "customer@example.com",
    role: "CUSTOMER",
    status: "ACTIVE",
    customerProfile: { id: "customer-2", name: "Customer", password: "legacy-hash" },
    adminProfile: { id: "admin-2", password: "unrelated-hash" },
  });
  assert.equal(customerResponse.user.name, "Customer");
  assert.equal(Object.hasOwn(customerResponse, "manufacturer"), false);
  assert.equal(JSON.stringify(customerResponse).includes("hash"), false);
});

test("refresh cookies are isolated by portal", () => {
  const issuedCookies = new Map();
  const clearedCookies = [];
  const response = {
    cookie: (name, value) => issuedCookies.set(name, value),
    clearCookie: (name) => clearedCookies.push(name),
  };

  setRefreshCookie(response, "CUSTOMER", "customer-refresh", Date.now() + 60_000);
  setRefreshCookie(response, "ADMIN", "admin-refresh", Date.now() + 60_000);

  const request = {
    headers: {
      cookie: "refresh_token_customer=customer-refresh; refresh_token_admin=admin-refresh",
    },
  };

  assert.equal(getRefreshCookie(request, "CUSTOMER"), "customer-refresh");
  assert.equal(getRefreshCookie(request, "ADMIN"), "admin-refresh");
  assert.equal(getRefreshCookie(request, "MANUFACTURER"), "");

  clearRefreshCookie(response, "ADMIN");
  assert.deepEqual(clearedCookies, ["refresh_token", "refresh_token", "refresh_token_admin", "refresh_token"]);
  assert.equal(issuedCookies.get("refresh_token_customer"), "customer-refresh");
});

test("refresh cookies are available to credentialed HTTPS requests behind a proxy", () => {
  let issuedCookie;
  const response = {
    req: { headers: { "x-forwarded-proto": "https" } },
    cookie: (name, value, options) => {
      issuedCookie = { name, value, options };
    },
    clearCookie: () => {},
  };
  const expiresAt = Date.now() + 60_000;

  setRefreshCookie(response, "ADMIN", "admin-refresh", expiresAt);

  assert.equal(issuedCookie.name, "refresh_token_admin");
  assert.equal(issuedCookie.value, "admin-refresh");
  assert.equal(issuedCookie.options.httpOnly, true);
  assert.equal(issuedCookie.options.secure, true);
  assert.equal(issuedCookie.options.sameSite, "none");
  assert.equal(issuedCookie.options.path, "/api/auth");
  assert.ok(issuedCookie.options.maxAge > 0 && issuedCookie.options.maxAge <= 60_000);
});

test("legacy unscoped refresh cookies remain usable until migrated to a portal cookie", () => {
  const request = {
    headers: {
      cookie: "refresh_token=legacy-refresh",
    },
  };
  const response = {
    cookie: () => {},
    clearCookie: () => {},
  };

  assert.equal(getRefreshCookie(request, "CUSTOMER"), "legacy-refresh");
  setRefreshCookie(response, "CUSTOMER", "rotated-refresh", Date.now() + 60_000);
  assert.equal(getRefreshCookie({ headers: { cookie: "refresh_token_customer=rotated-refresh" } }, "CUSTOMER"), "rotated-refresh");
});
