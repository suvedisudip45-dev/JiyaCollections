import assert from "node:assert/strict";
import { test } from "node:test";
import { getAdminOrderCustomerForCreation } from "../services/adminOrderCustomerService.js";

test("legacy existing customer stays loyalty- and gift-eligible without a code", async () => {
  const legacyCustomer = {
    id: "legacy-customer",
    firstName: "Legacy",
    lastName: "Customer",
    name: "Legacy Customer",
    email: "",
    phone: "9846008537",
    socialCustomerCode: null,
    socialCustomerPhone: null,
    gender: "PREFER_NOT_TO_SAY",
    addresses: "[]",
    isInactiveProfile: false,
  };

  let customerUpdateCalls = 0;
  const client = {
    user: {
      findFirst: async () => legacyCustomer,
      findUnique: async () => null,
      update: async () => {
        customerUpdateCalls += 1;
        throw new Error("Customer lookup must not provision a code");
      },
    },
    order: { findMany: async () => [] },
  };

  const result = await getAdminOrderCustomerForCreation("9846008537", "", client);

  assert.equal(result.state, "PHONE_MATCHED");
  assert.equal(result.verified, true);
  assert.equal(result.customer.id, "legacy-customer");
  assert.equal(result.socialCustomerCode, null);
  assert.equal(result.userId, "legacy-customer");
  assert.equal(result.loyaltyEligible, true);
  assert.equal(result.giftEligible, true);
  assert.equal(customerUpdateCalls, 0);
});

test("admin customer lookup returns only the original email for an inactive social profile", async () => {
  const inactiveProfile = {
    id: "inactive-customer",
    firstName: "Social",
    lastName: "Customer",
    name: "Social Customer",
    email: "social.9846008537.code1234@inactive.local",
    phone: "9846008537",
    socialCustomerCode: "CODE1234",
    socialCustomerPhone: "9846008537",
    gender: "PREFER_NOT_TO_SAY",
    addresses: "[]",
    inactiveProfileData: JSON.stringify({ email: "order@example.test" }),
    isInactiveProfile: true,
  };
  const client = {
    user: {
      findFirst: async () => inactiveProfile,
      findUnique: async () => null,
    },
    order: { findMany: async () => [] },
  };

  const result = await getAdminOrderCustomerForCreation("9846008537", "", client);

  assert.equal(result.customer.email, "order@example.test");
  assert.equal(result.customer.address.email, "order@example.test");
});

test("admin customer lookup does not expose a generated inactive placeholder as email", async () => {
  const inactiveProfile = {
    id: "inactive-customer",
    firstName: "Social",
    lastName: "Customer",
    email: "social.9846008537.code1234@inactive.local",
    phone: "9846008537",
    socialCustomerCode: "CODE1234",
    socialCustomerPhone: "9846008537",
    addresses: "[]",
    inactiveProfileData: JSON.stringify({ email: "" }),
    isInactiveProfile: true,
  };
  const client = {
    user: {
      findFirst: async () => inactiveProfile,
      findUnique: async () => null,
    },
    order: { findMany: async () => [] },
  };

  const result = await getAdminOrderCustomerForCreation("9846008537", "", client);

  assert.equal(result.customer.email, "");
  assert.equal(result.customer.address.email, "");
});

test("admin customer lookup restores the original order email for an unlinked legacy social profile", async () => {
  const legacySocialProfile = {
    id: "legacy-social-customer",
    firstName: "Social",
    lastName: "Customer",
    email: "customer-selected@example.test",
    phone: "9846008537",
    socialCustomerCode: "CODE1234",
    socialCustomerPhone: "9846008537",
    addresses: "[]",
    inactiveProfileData: JSON.stringify({ email: "customer-selected@example.test" }),
    isInactiveProfile: false,
    accountId: null,
  };
  const client = {
    user: {
      findFirst: async () => legacySocialProfile,
      findUnique: async () => null,
    },
    order: {
      findMany: async () => [],
      findFirst: async ({ where }) => {
        assert.deepEqual(where, { userId: "legacy-social-customer", orderType: "ADMIN_DIRECT" });
        return { address: JSON.stringify({ email: "original-order@example.test" }) };
      },
    },
  };

  const result = await getAdminOrderCustomerForCreation("9846008537", "", client);

  assert.equal(result.customer.email, "original-order@example.test");
  assert.equal(result.customer.address.email, "original-order@example.test");
});
