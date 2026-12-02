import assert from "node:assert/strict";
import test from "node:test";
import { createSocialCustomerAuthAccount } from "../services/socialCustomerActivationService.js";

test("social profile activation creates an active customer auth account and role mapping", async () => {
  const calls = {};
  const client = {
    authAccount: {
      create: async ({ data }) => {
        calls.accountData = data;
        return { id: "customer-account-1", ...data };
      },
    },
    role: {
      findUnique: async ({ where }) => {
        assert.equal(where.code, "CUSTOMER");
        return { id: "customer-role-1", isActive: true };
      },
    },
    authAccountRoleMapping: {
      upsert: async ({ where, update, create }) => {
        calls.roleMapping = { where, update, create };
        return { id: "customer-role-mapping-1" };
      },
    },
  };

  const account = await createSocialCustomerAuthAccount({
    client,
    email: "customer@example.test",
    phone: "9846008537",
    passwordHash: "hashed-password",
  });

  assert.equal(account.id, "customer-account-1");
  assert.deepEqual(calls.accountData, {
    email: "customer@example.test",
    phone: "9846008537",
    passwordHash: "hashed-password",
    role: "CUSTOMER",
    status: "ACTIVE",
    isEmailVerified: false,
    isPhoneVerified: false,
  });
  assert.equal(calls.roleMapping.create.accountId, "customer-account-1");
  assert.equal(calls.roleMapping.create.roleId, "customer-role-1");
});
