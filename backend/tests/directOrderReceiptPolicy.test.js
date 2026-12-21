import assert from "node:assert/strict";
import test from "node:test";
import {
  createDirectOrder,
  updateDirectOrderStatus,
} from "../controllers/manufacturerDirectOrderController.js";
import {
  createDistributorDirectOrder,
  updateDistributorDirectOrderStatus,
} from "../controllers/distributorDirectOrderController.js";
import { adminCreateOrder } from "../controllers/orderController.js";
import { prisma } from "../config/db.js";

const invoke = async (handler, req) => {
  const result = { statusCode: 200, body: null };
  const res = {
    status(statusCode) {
      result.statusCode = statusCode;
      return this;
    },
    json(body) {
      result.body = body;
      return this;
    },
  };
  await handler(req, res);
  return result;
};

const assertReceiptRequired = (result) => {
  assert.equal(result.statusCode, 409);
  assert.equal(result.body.code, "DIRECT_ORDER_RECEIPT_REQUIRED");
};

test("manufacturer direct-order creation rejects a paid declaration before database access", async () => {
  assertReceiptRequired(await invoke(createDirectOrder, {
    body: { isPaid: true },
  }));
});

test("manufacturer direct-order status rejects payment mutation before database access", async () => {
  assertReceiptRequired(await invoke(updateDirectOrderStatus, {
    body: { orderId: "order-1", status: "Delivered", payment: true },
  }));
});

test("distributor direct-order creation rejects a paid declaration before database access", async () => {
  assertReceiptRequired(await invoke(createDistributorDirectOrder, {
    body: { isPaid: true },
  }));
});

test("distributor walk-in sale requires an explicit customer bill choice before database access", async () => {
  const result = await invoke(createDistributorDirectOrder, {
    body: { directOrderType: "HUB_VISIT" },
  });

  assert.equal(result.statusCode, 400);
  assert.equal(result.body.code, "BILL_MEDIUM_REQUIRED");
});

test("distributor direct orders reject the removed wholesale billing mode before database access", async () => {
  const result = await invoke(createDistributorDirectOrder, {
    body: { billingMode: "WHOLESALE" },
  });

  assert.equal(result.statusCode, 400);
  assert.equal(result.body.code, "INVALID_BILLING_MODE");
});

test("distributor direct-order status rejects payment mutation before database access", async () => {
  assertReceiptRequired(await invoke(updateDistributorDirectOrderStatus, {
    body: { orderId: "order-1", status: "Delivered", payment: true },
  }));
});

test("distributor direct-order delivery requires bill choice before changing order status", async () => {
  const originalTransaction = prisma.$transaction;
  let orderUpdated = false;
  prisma.$transaction = async (callback) => callback({
    order: {
      findFirst: async () => ({
        id: "order-1",
        status: "Dispatched",
        directOrderType: "PHONE_ORDER",
      }),
      update: async () => {
        orderUpdated = true;
      },
    },
    orderAssignment: {
      findFirst: async () => ({
        id: "assignment-1",
        billMedium: "NOT_SELECTED",
        paperBillStatus: "NOT_SELECTED",
      }),
    },
  });

  try {
    const result = await invoke(updateDistributorDirectOrderStatus, {
      distributorId: "distributor-1",
      body: { orderId: "order-1", status: "Delivered" },
    });

    assert.equal(result.statusCode, 400);
    assert.equal(result.body.code, "BILL_MEDIUM_REQUIRED");
    assert.equal(orderUpdated, false);
  } finally {
    prisma.$transaction = originalTransaction;
  }
});

test("Admin direct-order creation rejects a paid declaration before database access", async () => {
  assertReceiptRequired(await invoke(adminCreateOrder, {
    body: { payment: true },
  }));
});

test("Admin social-media orders reject non-COD payment methods before database access", async () => {
  const result = await invoke(adminCreateOrder, {
    body: { paymentMethod: "Khalti" },
  });

  assert.equal(result.statusCode, 400);
  assert.equal(result.body.code, "UNSUPPORTED_PAYMENT_METHOD");
});
