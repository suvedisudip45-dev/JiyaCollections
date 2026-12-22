import test from "node:test";
import assert from "node:assert/strict";
import {
  createAdminPortalNotifications,
  createCustomerOrderNotification,
  createPortalNotification,
  createPortalNotificationForProfile,
  createStorefrontProductAnnouncement,
  decodePortalNotificationCursor,
  encodePortalNotificationCursor,
  getPortalNotificationUnreadCount,
  listPortalNotifications,
  markAllPortalNotificationsRead,
  markPortalNotificationRead,
} from "../services/portalNotificationService.js";

test("portal notifications are stored for the requested account and workspace role", async () => {
  let createArgs;
  const client = {
    portalNotification: {
      createMany: async (args) => {
        createArgs = args;
        return { count: 1 };
      },
    },
  };

  const created = await createPortalNotification(client, {
    recipientAccountId: "account-1",
    recipientRole: "distributor",
    category: "ORDER_ASSIGNMENT",
    title: "New order",
    message: "An order was assigned.",
    href: "//external.example",
    dedupeKey: "ORDER:1",
  });

  assert.equal(created, 1);
  assert.equal(createArgs.skipDuplicates, true);
  assert.equal(createArgs.data[0].recipientAccountId, "account-1");
  assert.equal(createArgs.data[0].recipientRole, "DISTRIBUTOR");
  assert.equal(createArgs.data[0].href, null);
});

test("profile and Admin notifications target only resolved active recipients", async () => {
  const saved = [];
  const client = {
    distributor: {
      findUnique: async () => ({ accountId: "distributor-account" }),
    },
    authAccount: {
      findMany: async (args) => {
        assert.equal(args.where.status, "ACTIVE");
        assert.deepEqual(args.where.id, { not: "admin-2" });
        return [{ id: "admin-1" }];
      },
    },
    portalNotification: {
      createMany: async ({ data }) => {
        saved.push(...data);
        return { count: data.length };
      },
    },
  };
  const notification = {
    category: "STOCK_TRANSFER",
    title: "Review required",
    message: "A request needs review.",
    href: "/stock-transfers",
    dedupeKey: "TRANSFER:1",
  };

  await createPortalNotificationForProfile(client, {
    ...notification,
    profileType: "distributor",
    profileId: "profile-1",
    recipientRole: "DISTRIBUTOR",
  });
  await createAdminPortalNotifications(client, notification, { excludeAccountId: "admin-2" });

  assert.deepEqual(saved.map(({ recipientAccountId, recipientRole }) => [recipientAccountId, recipientRole]), [
    ["distributor-account", "DISTRIBUTOR"],
    ["admin-1", "ADMIN"],
  ]);
});

test("profile notifications support customer, driver, and marketing accounts with role matching", async () => {
  const saved = [];
  const client = {
    user: { findUnique: async () => ({ accountId: "customer-account" }) },
    deliveryDriver: { findUnique: async () => ({ accountId: "driver-account" }) },
    marketingPartner: { findUnique: async () => ({ accountId: "partner-account" }) },
    portalNotification: {
      createMany: async ({ data }) => {
        saved.push(...data);
        return { count: data.length };
      },
    },
  };
  const event = {
    category: "ORDER_UPDATE",
    title: "Order update",
    message: "There is an update to your order.",
    dedupeKey: "ORDER_UPDATE:1",
  };

  await createPortalNotificationForProfile(client, {
    ...event,
    profileType: "user",
    profileId: "customer-1",
    recipientRole: "CUSTOMER",
  });
  await createPortalNotificationForProfile(client, {
    ...event,
    profileType: "deliveryDriver",
    profileId: "driver-1",
    recipientRole: "DRIVER",
  });
  await createPortalNotificationForProfile(client, {
    ...event,
    profileType: "marketingPartner",
    profileId: "partner-1",
    recipientRole: "MARKETING_PARTNER",
  });

  assert.deepEqual(saved.map(({ recipientAccountId, recipientRole }) => [recipientAccountId, recipientRole]), [
    ["customer-account", "CUSTOMER"],
    ["driver-account", "DRIVER"],
    ["partner-account", "MARKETING_PARTNER"],
  ]);
  await assert.rejects(createPortalNotificationForProfile(client, {
    ...event,
    profileType: "user",
    profileId: "customer-1",
    recipientRole: "DRIVER",
  }));
});

test("customer order status notifications show product names instead of order references", async () => {
  let savedNotification;
  const client = {
    order: {
      findUnique: async ({ where }) => {
        assert.equal(where.id, "order-1");
        return {
          userId: "customer-1",
          items: [
            { name: "Everyday Shirt", quantity: 1 },
            { name: "Denim Trousers", quantity: 1 },
          ],
        };
      },
    },
    user: {
      findUnique: async () => ({ accountId: "customer-account" }),
    },
    portalNotification: {
      createMany: async ({ data }) => {
        [savedNotification] = data;
        return { count: 1 };
      },
    },
  };

  await createCustomerOrderNotification(client, {
    customerProfileId: "customer-1",
    category: "ORDER_STATUS",
    title: "Order fulfillment update",
    message: "Your order ORD-123 is now package details complete.",
    entityType: "Order",
    entityId: "order-1",
    dedupeKey: "ORDER_STATUS:order-1:PACKAGE_DETAILS_COMPLETE",
  });

  assert.equal(
    savedNotification.message,
    "Your order for Everyday Shirt and 1 other product is now package details complete.",
  );
});

test("customer order status notifications omit order references when product names are unavailable", async () => {
  let savedNotification;
  const client = {
    order: {
      findUnique: async () => ({ userId: "customer-1", items: [] }),
    },
    user: {
      findUnique: async () => ({ accountId: "customer-account" }),
    },
    portalNotification: {
      createMany: async ({ data }) => {
        [savedNotification] = data;
        return { count: 1 };
      },
    },
  };

  await createCustomerOrderNotification(client, {
    customerProfileId: "customer-1",
    category: "ORDER_STATUS",
    title: "Order delivery update",
    message: "Your order ORD-456 is now dispatched.",
    entityType: "Order",
    entityId: "order-2",
    dedupeKey: "ORDER_STATUS:order-2:DISPATCHED",
  });

  assert.equal(savedNotification.message, "Your order is now dispatched.");
});

test("customer NCM delivery notification preserves explicit delivered wording", async () => {
  let savedNotification;
  const client = {
    order: {
      findUnique: async () => ({ userId: "another-customer", items: [] }),
    },
    user: {
      findUnique: async () => ({ accountId: "customer-account" }),
    },
    portalNotification: {
      createMany: async ({ data }) => {
        [savedNotification] = data;
        return { count: 1 };
      },
    },
  };

  await createCustomerOrderNotification(client, {
    customerProfileId: "customer-1",
    category: "ORDER_STATUS",
    title: "Order delivered",
    message: "Your order ORD-789 has been delivered.",
    entityType: "Order",
    entityId: "order-3",
    dedupeKey: "NCM_ORDER_STATUS:order-3:DELIVERED",
  });

  assert.equal(savedNotification.title, "Order delivered");
  assert.equal(savedNotification.message, "Your order ORD-789 has been delivered.");
});

test("new product announcements create one shared announcement and avoid legacy duplicates", async () => {
  let createArgs;
  const client = {
    portalNotification: {
      findFirst: async () => null,
    },
    storefrontAnnouncement: {
      createMany: async (args) => {
        createArgs = args;
        return { count: 1 };
      },
    },
  };
  const count = await createStorefrontProductAnnouncement(client, {
    productId: "product-1",
    productName: "Everyday shirt",
  });

  assert.equal(count, 1);
  assert.equal(createArgs.skipDuplicates, true);
  assert.deepEqual(createArgs.data, [{
    productId: "product-1",
    title: "New product available",
    message: "Everyday shirt is now available in the store.",
  }]);

  client.portalNotification.findFirst = async () => ({ id: "legacy-notification" });
  assert.equal(await createStorefrontProductAnnouncement(client, {
    productId: "legacy-product",
    productName: "Legacy product",
  }), 0);
});

test("customer notification pages merge shared announcements with account notifications", async () => {
  const createdAt = new Date(Date.UTC(2026, 0, 1));
  let portalQuery;
  let announcementQuery;
  const result = await listPortalNotifications({
    client: {
      portalNotification: {
        findMany: async (args) => {
          portalQuery = args;
          return [{
            id: "00000000-0000-0000-0000-000000000003",
            createdAt: new Date(createdAt.getTime() + 1000),
            href: "/orders/1",
            isRead: false,
          }];
        },
      },
      storefrontAnnouncement: {
        findMany: async (args) => {
          announcementQuery = args;
          return [{
            id: "00000000-0000-0000-0000-000000000002",
            productId: "product-1",
            title: "New product available",
            message: "Everyday shirt is now available in the store.",
            createdAt,
            reads: [{ readAt: createdAt }],
          }];
        },
      },
    },
    recipientAccountId: "account-1",
    recipientRole: "CUSTOMER",
  });

  assert.deepEqual(result.notifications.map(({ id }) => id), [
    "00000000-0000-0000-0000-000000000003",
    "product-announcement:00000000-0000-0000-0000-000000000002",
  ]);
  assert.equal(result.notifications[1].isRead, true);
  assert.equal(result.notifications[1].href, "/product/product-1");
  assert.equal(portalQuery.where.recipientAccountId, "account-1");
  assert.equal(announcementQuery.include.reads.where.recipientAccountId, "account-1");
});

test("customer notification feeds retain only return and exchange decisions plus NCM delivery", async () => {
  let listWhere;
  let countWhere;
  const client = {
    portalNotification: {
      findMany: async ({ where }) => {
        listWhere = where;
        return [];
      },
      count: async ({ where }) => {
        countWhere = where;
        return 0;
      },
    },
    storefrontAnnouncement: {
      findMany: async () => [],
      count: async () => 0,
    },
  };

  await listPortalNotifications({
    client,
    recipientAccountId: "account-1",
    recipientRole: "CUSTOMER",
  });
  await getPortalNotificationUnreadCount({
    client,
    recipientAccountId: "account-1",
    recipientRole: "CUSTOMER",
  });

  assert.deepEqual(listWhere.AND, [
    {
      OR: [
        { category: { notIn: ["CUSTOMER_RETURN", "CUSTOMER_EXCHANGE"] } },
        { category: "CUSTOMER_RETURN", title: { in: ["Return request approved", "Return request declined"] } },
        { category: "CUSTOMER_EXCHANGE", title: { in: ["Exchange request approved", "Exchange request declined"] } },
      ],
    },
    {
      OR: [
        { NOT: { dedupeKey: { startsWith: "NCM_ORDER_STATUS:" } } },
        { dedupeKey: { endsWith: ":DELIVERED" } },
      ],
    },
  ]);
  assert.deepEqual(countWhere.AND, listWhere.AND);
  assert.equal(countWhere.isRead, false);
});

test("notification cursors preserve ordering when personal and shared items share a timestamp and ID", async () => {
  const createdAt = new Date(Date.UTC(2026, 0, 1));
  const cursorId = "00000000-0000-0000-0000-000000000002";
  let portalQuery;
  let announcementQuery;

  await listPortalNotifications({
    client: {
      portalNotification: {
        findMany: async (args) => {
          portalQuery = args;
          return [];
        },
      },
      storefrontAnnouncement: {
        findMany: async (args) => {
          announcementQuery = args;
          return [];
        },
      },
    },
    recipientAccountId: "account-1",
    recipientRole: "CUSTOMER",
    cursor: encodePortalNotificationCursor({
      createdAt,
      id: cursorId,
      sourceType: "PRODUCT_ANNOUNCEMENT",
    }),
  });

  assert.deepEqual(portalQuery.where.OR, [
    { createdAt: { lt: createdAt } },
    { createdAt, id: { lt: cursorId } },
    { createdAt, id: cursorId },
  ]);
  assert.deepEqual(announcementQuery.where.OR, [
    { createdAt: { lt: createdAt } },
    { createdAt, id: { lt: cursorId } },
  ]);
});

test("notification pages are capped at ten and scoped by account and role", async () => {
  let query;
  const rows = Array.from({ length: 11 }, (_, index) => ({
    id: `notification-${index}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 11 - index)),
    href: "/orders/1",
    isRead: false,
  }));
  const result = await listPortalNotifications({
    client: {
      portalNotification: {
        findMany: async (args) => {
          query = args;
          return rows;
        },
      },
    },
    recipientAccountId: "account-1",
    recipientRole: "MANUFACTURER",
    limit: 50,
  });

  assert.equal(query.where.recipientAccountId, "account-1");
  assert.equal(query.where.recipientRole, "MANUFACTURER");
  assert.equal(query.take, 11);
  assert.equal(result.notifications.length, 10);
  assert.equal(result.hasMore, true);
  assert.deepEqual(decodePortalNotificationCursor(result.nextCursor), {
    createdAt: rows[9].createdAt,
    id: rows[9].id,
    sourceType: "PORTAL",
  });
});

test("unread count and read updates remain scoped to the current account and role", async () => {
  let countQuery;
  let updateQuery;
  const count = await getPortalNotificationUnreadCount({
    client: {
      portalNotification: {
        count: async ({ where }) => {
          countQuery = where;
          return 3;
        },
      },
    },
    recipientAccountId: "account-1",
    recipientRole: "DISTRIBUTOR",
  });

  assert.equal(count, 3);
  assert.deepEqual(countQuery, {
    recipientAccountId: "account-1",
    recipientRole: "DISTRIBUTOR",
    isRead: false,
  });

  await assert.rejects(
    markPortalNotificationRead({
      client: {
        portalNotification: {
          updateMany: async ({ where }) => {
            updateQuery = where;
            return { count: 0 };
          },
          findFirst: async () => null,
        },
      },
      recipientAccountId: "account-1",
      recipientRole: "MANUFACTURER",
      notificationId: "notification-1",
    }),
    (error) => error.statusCode === 404,
  );
  assert.equal(updateQuery.recipientAccountId, "account-1");
  assert.equal(updateQuery.recipientRole, "MANUFACTURER");
});

test("customer unread count includes unread shared announcements without recipient fan-out", async () => {
  let announcementCountQuery;
  const count = await getPortalNotificationUnreadCount({
    client: {
      portalNotification: {
        count: async () => 2,
      },
      storefrontAnnouncement: {
        count: async ({ where }) => {
          announcementCountQuery = where;
          return 3;
        },
      },
    },
    recipientAccountId: "account-1",
    recipientRole: "CUSTOMER",
  });

  assert.equal(count, 5);
  assert.deepEqual(announcementCountQuery, {
    reads: { none: { recipientAccountId: "account-1" } },
  });
});

test("reading a shared product announcement creates only the current customer's receipt", async () => {
  let readArgs;
  const createdAt = new Date(Date.UTC(2026, 0, 1));
  const result = await markPortalNotificationRead({
    client: {
      storefrontAnnouncement: {
        findUnique: async ({ where }) => ({
          id: where.id,
          productId: "product-1",
          title: "New product available",
          message: "Everyday shirt is now available in the store.",
          createdAt,
          reads: [],
        }),
      },
      storefrontAnnouncementRead: {
        createMany: async (args) => {
          readArgs = args;
          return { count: 1 };
        },
      },
    },
    recipientAccountId: "account-1",
    recipientRole: "CUSTOMER",
    notificationId: "product-announcement:announcement-1",
  });

  assert.deepEqual(readArgs.data, [{
    announcementId: "announcement-1",
    recipientAccountId: "account-1",
  }]);
  assert.equal(result.changed, true);
  assert.equal(result.notification.isRead, true);
});

test("mark all read updates only the current non-customer account and workspace", async () => {
  let updateArgs;
  const result = await markAllPortalNotificationsRead({
    client: {
      portalNotification: {
        updateMany: async (args) => {
          updateArgs = args;
          return { count: 4 };
        },
      },
    },
    recipientAccountId: "account-1",
    recipientRole: "DISTRIBUTOR",
  });

  assert.deepEqual(updateArgs.where, {
    recipientAccountId: "account-1",
    recipientRole: "DISTRIBUTOR",
    isRead: false,
  });
  assert.equal(updateArgs.data.isRead, true);
  assert.ok(updateArgs.data.readAt instanceof Date);
  assert.deepEqual(result, { changedCount: 4 });
});

test("mark all read includes shared product announcements for the current customer", async () => {
  let updateArgs;
  let announcementQuery;
  let readArgs;
  const transactionClient = {
    portalNotification: {
      updateMany: async (args) => {
        updateArgs = args;
        return { count: 2 };
      },
    },
    storefrontAnnouncement: {
      findMany: async (args) => {
        announcementQuery = args;
        return [{ id: "announcement-1" }, { id: "announcement-2" }];
      },
    },
    storefrontAnnouncementRead: {
      createMany: async (args) => {
        readArgs = args;
        return { count: 2 };
      },
    },
  };
  const result = await markAllPortalNotificationsRead({
    client: {
      $transaction: async (callback) => callback(transactionClient),
    },
    recipientAccountId: "customer-account",
    recipientRole: "CUSTOMER",
  });

  assert.deepEqual(updateArgs.where, {
    recipientAccountId: "customer-account",
    recipientRole: "CUSTOMER",
    isRead: false,
  });
  assert.deepEqual(announcementQuery.where, {
    reads: { none: { recipientAccountId: "customer-account" } },
  });
  assert.deepEqual(readArgs.data, [
    { announcementId: "announcement-1", recipientAccountId: "customer-account" },
    { announcementId: "announcement-2", recipientAccountId: "customer-account" },
  ]);
  assert.equal(readArgs.skipDuplicates, true);
  assert.deepEqual(result, { changedCount: 4 });
});
