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
import { logger } from "../utils/logger.js";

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

test("phone-order delivery stamps the assignment delivery time", async () => {
  const originalTransaction = prisma.$transaction;
  const originalLoggerError = logger.error;
  let assignmentUpdate = null;
  prisma.$transaction = async (callback) => callback({
    order: {
      findFirst: async () => ({
        id: "order-phone-delivery-date",
        userId: "GUEST_PHONE_ORDER",
        status: "Dispatched",
        fulfillmentStatus: "on_the_way",
        directOrderType: "PHONE_ORDER",
      }),
      update: async ({ data }) => ({
        id: "order-phone-delivery-date",
        userId: "GUEST_PHONE_ORDER",
        status: data.status,
        fulfillmentStatus: data.fulfillmentStatus,
        directOrderType: "PHONE_ORDER",
        items: [],
      }),
    },
    orderAssignment: {
      findFirst: async () => ({
        id: "assignment-phone-delivery-date",
        paperBillStatus: "NO_PHYSICAL_COPY",
      }),
      updateMany: async ({ data }) => {
        assignmentUpdate = data;
        throw new Error("stop after verifying delivery timestamp");
      },
    },
  });
  logger.error = () => {};

  try {
    const result = await invoke(updateDistributorDirectOrderStatus, {
      distributorId: "distributor-1",
      body: {
        orderId: "order-phone-delivery-date",
        status: "Delivered",
        billMedium: "NONE",
      },
    });

    assert.equal(result.statusCode, 500);
    assert.equal(assignmentUpdate.status, "delivered");
    assert.ok(assignmentUpdate.deliveredAt instanceof Date);
  } finally {
    prisma.$transaction = originalTransaction;
    logger.error = originalLoggerError;
  }
});

test("hub-sale failures log phase and bounded order context", async () => {
  const originalFindMany = prisma.product.findMany;
  const originalLoggerError = logger.error;
  let logEntry = null;
  const validationError = new Error(
    'Invalid `prisma.salesInvoice.upsert()` invocation:\n{\n  buyerSnapshot: {"phone":"private"}\n}\nArgument `taxPoint`: Invalid value provided. Expected DateTime, provided String.',
  );
  validationError.name = "PrismaClientValidationError";
  prisma.product.findMany = async () => {
    throw validationError;
  };
  logger.error = (message, metadata) => {
    logEntry = { message, metadata };
  };

  try {
    const result = await invoke(createDistributorDirectOrder, {
      distributorId: "distributor-1",
      auth: { accountId: "account-1" },
      body: {
        directOrderType: "HUB_VISIT",
        customerName: "Walk-in",
        customerPhone: "9800000000",
        billMedium: "NONE",
        items: [{ productId: "product-1", size: "L", color: "White", quantity: 1 }],
      },
    });

    assert.equal(result.statusCode, 500);
    assert.equal(logEntry.message, "createDistributorDirectOrder failed");
    assert.equal(logEntry.metadata.phase, "load_products");
    assert.equal(logEntry.metadata.distributorId, "distributor-1");
    assert.equal(logEntry.metadata.directOrderType, "HUB_VISIT");
    assert.match(logEntry.metadata.exceptionMessage, /Expected DateTime, provided String/);
    assert.doesNotMatch(logEntry.metadata.exceptionMessage, /private/);
  } finally {
    prisma.product.findMany = originalFindMany;
    logger.error = originalLoggerError;
  }
});

test("phone-order delivery failures log phase, order context, and exception detail", async () => {
  const originalTransaction = prisma.$transaction;
  const originalLoggerError = logger.error;
  let logEntry = null;
  prisma.$transaction = async (callback) => callback({
    order: {
      findFirst: async () => ({
        id: "order-phone-1",
        status: "Dispatched",
        directOrderType: "PHONE_ORDER",
      }),
      update: async () => {
        throw new Error("simulated phone delivery update failure");
      },
    },
    orderAssignment: {
      findFirst: async () => ({
        id: "assignment-phone-1",
        paperBillStatus: "NO_PHYSICAL_COPY",
      }),
    },
  });
  logger.error = (message, metadata) => {
    logEntry = { message, metadata };
  };

  try {
    const result = await invoke(updateDistributorDirectOrderStatus, {
      distributorId: "distributor-1",
      body: {
        orderId: "order-phone-1",
        status: "Delivered",
        billMedium: "NONE",
      },
    });

    assert.equal(result.statusCode, 500);
    assert.equal(logEntry.message, "updateDistributorDirectOrderStatus failed");
    assert.equal(logEntry.metadata.phase, "update_order");
    assert.equal(logEntry.metadata.orderId, "order-phone-1");
    assert.equal(logEntry.metadata.directOrderType, "PHONE_ORDER");
    assert.equal(logEntry.metadata.requestedStatus, "Delivered");
    assert.equal(logEntry.metadata.exceptionMessage, "simulated phone delivery update failure");
  } finally {
    prisma.$transaction = originalTransaction;
    logger.error = originalLoggerError;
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
