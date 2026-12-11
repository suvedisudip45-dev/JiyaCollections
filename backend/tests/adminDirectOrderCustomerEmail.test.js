import assert from "node:assert/strict";
import test from "node:test";
import { prisma } from "../config/db.js";
import { adminCreateOrder } from "../controllers/orderController.js";

const stubMethod = (t, target, name, implementation) => {
  const original = target[name];
  target[name] = implementation;
  t.after(() => {
    target[name] = original;
  });
};

const invoke = async (handler, body) => {
  const result = { statusCode: 200, body: null };
  const res = {
    status(statusCode) {
      result.statusCode = statusCode;
      return this;
    },
    json(responseBody) {
      result.body = responseBody;
      return this;
    },
  };
  await handler({ body }, res);
  return result;
};

const requestBody = (email) => ({
  client: {
    phone: "9846008537",
    email,
    deliveryType: "Door2Door",
  },
});

test("admin direct-order creation rejects an email used by another portal", async (t) => {
  stubMethod(t, prisma.user, "findFirst", async () => null);
  stubMethod(t, prisma.order, "findMany", async () => []);
  stubMethod(t, prisma.authAccount, "findUnique", async () => null);
  stubMethod(t, prisma.user, "findUnique", async () => null);
  stubMethod(t, prisma.admin, "findUnique", async () => null);
  stubMethod(t, prisma.manufacturer, "findUnique", async () => ({ id: "manufacturer-1" }));
  stubMethod(t, prisma.marketingPartner, "findUnique", async () => null);

  const result = await invoke(adminCreateOrder, requestBody("manufacturer@example.test"));

  assert.equal(result.statusCode, 409);
  assert.equal(result.body.code, "CUSTOMER_EMAIL_ALREADY_IN_USE");
});

test("admin direct-order creation rejects an invalid supplied email", async (t) => {
  stubMethod(t, prisma.user, "findFirst", async () => null);
  stubMethod(t, prisma.order, "findMany", async () => []);
  for (const model of ["authAccount", "user", "admin", "manufacturer", "marketingPartner"]) {
    stubMethod(t, prisma[model], "findUnique", async () => {
      assert.fail("Email availability lookup should not run for an invalid email.");
    });
  }

  const result = await invoke(adminCreateOrder, requestBody("not-an-email"));

  assert.equal(result.statusCode, 400);
  assert.equal(result.body.code, "INVALID_CUSTOMER_EMAIL");
});

test("admin direct-order creation accepts delivery details without a landmark", async (t) => {
  stubMethod(t, prisma.user, "findFirst", async () => null);
  stubMethod(t, prisma.order, "findMany", async () => []);
  stubMethod(t, prisma.authAccount, "findUnique", async () => null);
  stubMethod(t, prisma.user, "findUnique", async () => null);
  stubMethod(t, prisma.admin, "findUnique", async () => null);
  stubMethod(t, prisma.manufacturer, "findUnique", async () => null);
  stubMethod(t, prisma.marketingPartner, "findUnique", async () => null);

  const result = await invoke(adminCreateOrder, {
    client: {
      firstName: "Test",
      lastName: "Customer",
      phone: "9846008537",
      street: "Main Street",
      ncmBranch: "Kathmandu",
      landmark: "",
    },
    items: [],
  });

  assert.equal(result.body.success, false);
  assert.equal(result.body.message, "Please select at least one product for the order");
});
