import "../utils/requireIntegrationDatabaseSafety.js";
import { prisma } from "../config/db.js";
import { authenticateAccount, logAuthEvent } from "../services/authService.js";
import { createOtpChallenge, verifyOtpChallenge } from "../services/otpService.js";
import { generateAccessToken } from "../services/tokenService.js";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";

async function runTests() {
  console.log("🚀 Starting Unified Authentication Tests...\n");

  try {
    // Test 1: Admin Login with Seeded Credentials
    console.log("1️⃣ Testing Seeded Admin Authentication...");
    const adminEmail = String(process.env.ADMIN_EMAIL || "").trim();
    const adminPhone = String(process.env.ADMIN_SEED_PHONE || "").trim();
    const adminPassword = String(process.env.ADMIN_SEED_PASSWORD || "");
    if (!adminEmail || !adminPhone || !adminPassword) {
      throw new Error("ADMIN_EMAIL, ADMIN_SEED_PHONE, and ADMIN_SEED_PASSWORD are required for this integration test.");
    }
    const adminResult = await authenticateAccount({
      identifier: adminEmail,
      password: adminPassword,
      targetPortal: "ADMIN",
    });
    console.log(`✅ Admin password accepted; MFA required. Role: ${adminResult.account.role}`);
    if (!adminResult.requiresTwoFactor || adminResult.token) {
      throw new Error("Security failure: password-only admin authentication issued a privileged token.");
    }
    if (adminResult.account.phone !== adminPhone) {
      throw new Error("Seeded Admin phone did not match the configured test account.");
    }

    // Test 2: Marketing Partner Login with an isolated fixture
    console.log("\n2️⃣ Testing Marketing Partner Authentication...");
    const partnerEmail = `auth-integration-${randomUUID()}@example.test`;
    const partnerPassword = "PartnerIntegration@1234";
    const partnerPasswordHash = await bcrypt.hash(partnerPassword, 10);
    const partnerRole = await prisma.role.findUnique({ where: { code: "MARKETING_PARTNER" } });
    if (!partnerRole) throw new Error("The MARKETING_PARTNER RBAC role must be seeded before this integration test.");
    const partnerAccount = await prisma.$transaction(async (tx) => {
      const account = await tx.authAccount.create({
        data: {
          email: partnerEmail,
          passwordHash: partnerPasswordHash,
          role: "MARKETING_PARTNER",
          status: "ACTIVE",
          isEmailVerified: true,
          marketingPartnerProfile: {
            create: {
              code: `AUTH_TEST_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
              name: "Authentication Integration Test Partner",
              email: partnerEmail,
              passwordHash: partnerPasswordHash,
              status: "ACTIVE",
            },
          },
        },
      });
      await tx.authAccountRoleMapping.create({
        data: { accountId: account.id, roleId: partnerRole.id },
      });
      return account;
    });
    const partnerResult = await authenticateAccount({
      identifier: partnerAccount.email,
      password: partnerPassword,
      targetPortal: "MARKETING_PARTNER",
    });
    console.log(`✅ Marketing Partner password accepted; MFA required. Role: ${partnerResult.account.role}`);
    if (!partnerResult.requiresTwoFactor || partnerResult.token) {
      throw new Error("Security failure: password-only Marketing Partner authentication issued a privileged token.");
    }

    // Test 3: Customer Registration & Login Flow
    console.log("\n3️⃣ Testing Customer Registration and Login Flow...");
    const testEmail = `testcust_${Date.now()}@example.com`;
    const testPhone = `98${Math.floor(10000000 + Math.random() * 90000000)}`;
    const salt = await bcrypt.genSalt(10);
    const hash = await bcrypt.hash("CustPass@1234", salt);

    const { account: custAccount, user: custProfile } = await prisma.$transaction(async (tx) => {
      const acc = await tx.authAccount.create({
        data: {
          email: testEmail,
          phone: testPhone,
          passwordHash: hash,
          role: "CUSTOMER",
          status: "ACTIVE",
        },
      });
      const usr = await tx.user.create({
        data: {
          accountId: acc.id,
          name: "Test Customer",
          email: testEmail,
          phone: testPhone,
          cartData: {},
          addresses: [],
        },
      });
      return { account: acc, user: usr };
    });

    const custLogin = await authenticateAccount({
      identifier: testEmail,
      password: "CustPass@1234",
      targetPortal: "CUSTOMER",
    });
    console.log(`✅ Customer authenticated. ID: ${custLogin.profile.id}, Email: ${custLogin.account.email}`);

    // Test 4: Customer by Phone Login
    console.log("\n4️⃣ Testing Customer Login via Mobile Number...");
    const phoneLogin = await authenticateAccount({
      identifier: testPhone,
      password: "CustPass@1234",
      targetPortal: "CUSTOMER",
    });
    console.log(`✅ Customer phone login passed for ${testPhone}`);

    // Test 5: Cross-Portal Access Control (Customer attempting Admin Portal)
    console.log("\n5️⃣ Testing Cross-Portal Authorization Barrier (Customer -> Admin Portal)...");
    let crossPortalBlocked = false;
    try {
      await authenticateAccount({
        identifier: testEmail,
        password: "CustPass@1234",
        targetPortal: "ADMIN",
      });
    } catch (err) {
      crossPortalBlocked = true;
      console.log(`✅ Cross-portal access correctly rejected: "${err.message}"`);
    }
    if (!crossPortalBlocked) {
      throw new Error("Security failure: Customer was able to authenticate into ADMIN portal!");
    }

    // Test 6: OTP Lifecycle Test
    console.log("\n6️⃣ Testing OTP Challenge Lifecycle...");
    const otpDest = adminPhone;
    const challenge = await createOtpChallenge({
      destination: otpDest,
      purpose: "LOGIN",
      channel: "SMS",
    });
    console.log(`✅ OTP Challenge created: ${challenge.challengeId}`);

    // Retrieve active challenge from DB to test verification
    const activeChallenge = await prisma.otpChallenge.findUnique({
      where: { id: challenge.challengeId },
    });
    // Test wrong OTP code
    let wrongCodeBlocked = false;
    try {
      await verifyOtpChallenge({
        destination: otpDest,
        purpose: "LOGIN",
        code: "000000",
      });
    } catch (err) {
      wrongCodeBlocked = true;
      console.log(`✅ Invalid OTP code correctly blocked: "${err.message}"`);
    }

    // Test 8: Verify authAdmin middleware with admin token (Testing endpoint /api/manufacturer/admin/branches/sync)
    console.log("\n8️⃣ Testing authAdmin & adminAuth middleware execution...");
    const { authAdmin } = await import("../middleware/auth.js");
    const { default: adminAuth } = await import("../middleware/adminAuth.js");
    const adminMfaToken = generateAccessToken({
      accountId: adminResult.account.id,
      profileId: adminResult.profile.id,
      role: "ADMIN",
      mfaVerified: true,
      authMethods: ["pwd", "otp"],
    });
    const passwordOnlyAdminToken = generateAccessToken({
      accountId: adminResult.account.id,
      profileId: adminResult.profile.id,
      role: "ADMIN",
    });

    let authAdminPassed = false;
    const reqMock1 = {
      headers: { token: adminMfaToken },
      body: {},
    };
    const resMock1 = {
      status: (code) => ({ json: (d) => console.log("resMock1 error:", code, d) }),
      json: (d) => console.log("resMock1 json:", d),
    };
    await authAdmin(reqMock1, resMock1, () => {
      authAdminPassed = true;
    });

    if (!authAdminPassed || reqMock1.role && reqMock1.role !== "ADMIN") {
      throw new Error("authAdmin failed to authorize admin token");
    }
    console.log("✅ authAdmin passed for admin token (Fixes /api/manufacturer/admin/branches/sync)");

    let adminAuthPassed = false;
    const reqMock2 = {
      headers: { token: adminMfaToken },
      body: {},
    };
    await adminAuth(reqMock2, resMock1, () => {
      adminAuthPassed = true;
    });
    if (!adminAuthPassed) {
      throw new Error("adminAuth failed to authorize admin token");
    }
    console.log("✅ adminAuth passed for admin token");

    let passwordOnlyRejected = false;
    const passwordOnlyResponse = {
      status: (code) => ({ json: (body) => {
        passwordOnlyRejected = code === 401 && body.code === "ADMIN_MFA_REQUIRED";
      } }),
    };
    await authAdmin({ headers: { token: passwordOnlyAdminToken }, body: {} }, passwordOnlyResponse, () => {
      passwordOnlyRejected = false;
    });
    if (!passwordOnlyRejected) {
      throw new Error("Security failure: legacy admin guard accepted a password-only token.");
    }
    console.log("✅ password-only admin token was rejected");

    console.log("\n🎉 ALL UNIFIED AUTHENTICATION TESTS PASSED PERFECTLY!\n");
  } catch (error) {
    console.error("❌ Test Failed:", error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

if (process.env.RUN_DATABASE_INTEGRATION_TESTS === "1") {
  runTests();
} else {
  console.log("Skipping database-backed auth integration test; set RUN_DATABASE_INTEGRATION_TESTS=1 against an isolated test database to run it.");
}
