import { prisma } from "../config/db.js";
import {
  cachePortalNotificationData,
  getCachedPortalNotificationData,
} from "./storefrontRedisCache.js";

export const PORTAL_NOTIFICATION_ROLES = new Set([
  "ADMIN",
  "CUSTOMER",
  "MANUFACTURER",
  "DISTRIBUTOR",
  "DRIVER",
  "MARKETING_PARTNER",
]);
export const PORTAL_NOTIFICATION_PAGE_SIZE = 10;
const PRODUCT_ANNOUNCEMENT_ID_PREFIX = "product-announcement:";
const NOTIFICATION_SOURCE_ORDER = {
  PORTAL: 0,
  PRODUCT_ANNOUNCEMENT: 1,
};
const CUSTOMER_NOTIFICATION_VISIBILITY_FILTER = {
  AND: [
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
  ],
};
const PROFILE_NOTIFICATION_TARGETS = {
  user: { model: "user", role: "CUSTOMER" },
  manufacturer: { model: "manufacturer", role: "MANUFACTURER" },
  distributor: { model: "distributor", role: "DISTRIBUTOR" },
  deliverydriver: { model: "deliveryDriver", role: "DRIVER" },
  marketingpartner: { model: "marketingPartner", role: "MARKETING_PARTNER" },
};

const invalidCursor = () => Object.assign(new Error("Notification cursor is invalid."), {
  statusCode: 400,
  code: "INVALID_NOTIFICATION_CURSOR",
});

export const encodePortalNotificationCursor = ({ createdAt, id, sourceType = "PORTAL" }) =>
  Buffer.from(JSON.stringify({
    createdAt: new Date(createdAt).toISOString(),
    id: String(id).startsWith(PRODUCT_ANNOUNCEMENT_ID_PREFIX)
      ? String(id).slice(PRODUCT_ANNOUNCEMENT_ID_PREFIX.length)
      : id,
    sourceType,
  }), "utf8").toString("base64url");

export const decodePortalNotificationCursor = (cursor) => {
  if (!cursor) return null;
  try {
    const encoded = String(cursor);
    if (encoded.length > 512) throw invalidCursor();
    const value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    const createdAt = new Date(value.createdAt);
    const sourceType = value.sourceType || "PORTAL";
    if (!value.id || typeof value.id !== "string" || Number.isNaN(createdAt.getTime()) ||
        !Object.prototype.hasOwnProperty.call(NOTIFICATION_SOURCE_ORDER, sourceType)) throw invalidCursor();
    return { createdAt, id: value.id, sourceType };
  } catch (error) {
    if (error.statusCode) throw error;
    throw invalidCursor();
  }
};

const normalizeNotification = (notification) => ({
  ...notification,
  href: typeof notification.href === "string" && notification.href.startsWith("/") && !notification.href.startsWith("//")
    ? notification.href
    : null,
});

const restorePortalNotificationDates = (result) => ({
  ...result,
  notifications: result.notifications.map((notification) => ({
    ...notification,
    createdAt: new Date(notification.createdAt),
    readAt: notification.readAt ? new Date(notification.readAt) : null,
  })),
});

export const createPortalNotification = async (client, {
  recipientAccountId,
  recipientRole,
  category,
  title,
  message,
  href = null,
  entityType = null,
  entityId = null,
  dedupeKey,
}) => {
  const normalizedRole = String(recipientRole || "").trim().toUpperCase();
  if (!recipientAccountId || !PORTAL_NOTIFICATION_ROLES.has(normalizedRole) ||
      !category || !title || !message || !dedupeKey) {
    throw new Error("Portal notification is missing required recipient or event details.");
  }
  const safeHref = typeof href === "string" && href.startsWith("/") && !href.startsWith("//")
    ? href.slice(0, 512)
    : null;
  const result = await client.portalNotification.createMany({
    data: [{
      recipientAccountId,
      recipientRole: normalizedRole,
      category: String(category).slice(0, 64),
      title: String(title).slice(0, 160),
      message: String(message).slice(0, 500),
      href: safeHref,
      entityType: entityType ? String(entityType).slice(0, 64) : null,
      entityId: entityId ? String(entityId).slice(0, 191) : null,
      dedupeKey: String(dedupeKey).slice(0, 191),
    }],
    skipDuplicates: true,
  });
  return result.count;
};

export const createPortalNotificationForProfile = async (client, {
  profileType,
  profileId,
  recipientRole,
  ...notification
}) => {
  const modelName = String(profileType || "").trim().toLowerCase();
  const target = PROFILE_NOTIFICATION_TARGETS[modelName];
  if (!target || !profileId || String(recipientRole || "").trim().toUpperCase() !== target.role) {
    throw new Error("Portal notification profile target is invalid.");
  }
  const profile = await client[target.model].findUnique({
    where: { id: profileId },
    select: { accountId: true },
  });
  if (!profile?.accountId) return 0;
  return createPortalNotification(client, {
    ...notification,
    recipientAccountId: profile.accountId,
    recipientRole,
  });
};

const customerOrderProductNames = (items) => {
  let orderItems = items;
  if (typeof orderItems === "string") {
    try {
      orderItems = JSON.parse(orderItems);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(orderItems)) return [];
  return [...new Set(orderItems
    .map((item) => String(item?.name || item?.productName || "").trim())
    .filter(Boolean))];
};

const includeOrderProductName = async (client, customerProfileId, notification) => {
  if (String(notification.category || "").toUpperCase() !== "ORDER_STATUS" ||
      String(notification.entityType || "").toLowerCase() !== "order" ||
      !notification.entityId || typeof client.order?.findUnique !== "function") {
    return notification;
  }

  const order = await client.order.findUnique({
    where: { id: String(notification.entityId) },
    select: { userId: true, items: true },
  });
  if (!order || order.userId !== customerProfileId) return notification;

  const names = customerOrderProductNames(order.items);
  const status = String(notification.message || "").match(/^Your order\b.*\bis now (.+?)(?:\.)?$/i)?.[1];
  if (!status) return notification;

  const productDescription = names.length === 1
    ? names[0]
    : names.length > 1
      ? `${names[0]} and ${names.length - 1} other product${names.length === 2 ? "" : "s"}`
      : null;
  return {
    ...notification,
    message: productDescription
      ? `Your order for ${productDescription} is now ${status}.`
      : `Your order is now ${status}.`,
  };
};

export const createCustomerOrderNotification = async (client, {
  customerProfileId,
  ...notification
}) => {
  const customerNotification = await includeOrderProductName(client, customerProfileId, notification);
  return createPortalNotificationForProfile(client, {
    ...customerNotification,
    profileType: "user",
    profileId: customerProfileId,
    recipientRole: "CUSTOMER",
  });
};

export const createStorefrontProductAnnouncement = async (client, { productId, productName }) => {
  if (!productId || !productName) {
    throw new Error("A product ID and name are required for a product announcement.");
  }
  const message = `${String(productName).slice(0, 450)} is now available in the store.`;
  const legacyNotification = await client.portalNotification.findFirst({
    where: {
      recipientRole: "CUSTOMER",
      category: "NEW_PRODUCT",
      entityType: "Product",
      entityId: String(productId),
    },
    select: { id: true },
  });
  if (legacyNotification) return 0;

  const result = await client.storefrontAnnouncement.createMany({
    data: [{
      productId: String(productId),
      title: "New product available",
      message,
    }],
    skipDuplicates: true,
  });
  return result.count;
};

export const createAdminPortalNotifications = async (client, notification, { excludeAccountId = null } = {}) => {
  const administrators = await client.authAccount.findMany({
    where: {
      status: "ACTIVE",
      ...(excludeAccountId ? { id: { not: excludeAccountId } } : {}),
      roleMappings: {
        some: {
          isActive: true,
          role: { isActive: true, portalScope: "ADMIN" },
        },
      },
    },
    select: { id: true },
  });
  if (!administrators.length) return 0;
  const result = await client.portalNotification.createMany({
    data: administrators.map(({ id }) => ({
      recipientAccountId: id,
      recipientRole: "ADMIN",
      category: String(notification.category).slice(0, 64),
      title: String(notification.title).slice(0, 160),
      message: String(notification.message).slice(0, 500),
      href: typeof notification.href === "string" && notification.href.startsWith("/") && !notification.href.startsWith("//")
        ? notification.href.slice(0, 512)
        : null,
      entityType: notification.entityType ? String(notification.entityType).slice(0, 64) : null,
      entityId: notification.entityId ? String(notification.entityId).slice(0, 191) : null,
      dedupeKey: String(notification.dedupeKey).slice(0, 191),
    })),
    skipDuplicates: true,
  });
  return result.count;
};

export const listPortalNotifications = async ({
  client = prisma,
  recipientAccountId,
  recipientRole,
  cursor,
  limit = PORTAL_NOTIFICATION_PAGE_SIZE,
}) => {
  const normalizedRole = String(recipientRole || "").trim().toUpperCase();
  if (!recipientAccountId || !PORTAL_NOTIFICATION_ROLES.has(normalizedRole)) {
    throw new Error("A valid notification recipient and workspace role are required.");
  }
  const pageSize = Math.min(PORTAL_NOTIFICATION_PAGE_SIZE, Math.max(1, Number(limit) || PORTAL_NOTIFICATION_PAGE_SIZE));
  const decodedCursor = decodePortalNotificationCursor(cursor);
  const cacheKey = {
    kind: normalizedRole === "CUSTOMER" ? "customer-page-v2" : "page",
    recipientAccountId,
    recipientRole: normalizedRole,
    cursor: cursor || null,
    pageSize,
  };
  const cached = await getCachedPortalNotificationData(cacheKey);
  if (cached?.hit) return restorePortalNotificationDates(cached.data);

  const [portalRows, announcementRows] = await Promise.all([
    client.portalNotification.findMany({
      where: {
        recipientAccountId,
        recipientRole: normalizedRole,
        ...cursorWhereForSource(decodedCursor, "PORTAL"),
        ...(normalizedRole === "CUSTOMER" ? CUSTOMER_NOTIFICATION_VISIBILITY_FILTER : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: pageSize + 1,
    }),
    normalizedRole === "CUSTOMER"
      ? client.storefrontAnnouncement.findMany({
        where: cursorWhereForSource(decodedCursor, "PRODUCT_ANNOUNCEMENT"),
        include: {
          reads: {
            where: { recipientAccountId },
            select: { readAt: true },
            take: 1,
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: pageSize + 1,
      })
      : Promise.resolve([]),
  ]);
  const rows = [
    ...portalRows.map((notification) => ({
      notification: normalizeNotification(notification),
      cursorId: notification.id,
      sourceType: "PORTAL",
    })),
    ...announcementRows.map((announcement) => ({
      notification: productAnnouncementNotification(announcement, recipientAccountId),
      cursorId: announcement.id,
      sourceType: "PRODUCT_ANNOUNCEMENT",
    })),
  ].sort((left, right) =>
    right.notification.createdAt.getTime() - left.notification.createdAt.getTime() ||
    right.cursorId.localeCompare(left.cursorId) ||
    NOTIFICATION_SOURCE_ORDER[right.sourceType] - NOTIFICATION_SOURCE_ORDER[left.sourceType]
  );
  const hasMore = rows.length > pageSize;
  const page = rows.slice(0, pageSize);
  const last = page[page.length - 1];
  const result = {
    notifications: page.map(({ notification }) => notification),
    hasMore,
    nextCursor: hasMore && last
      ? encodePortalNotificationCursor({
        createdAt: last.notification.createdAt,
        id: last.cursorId,
        sourceType: last.sourceType,
      })
      : null,
  };
  if (cached) await cachePortalNotificationData(cacheKey, result, cached.generation);
  return result;
};

const cursorWhereForSource = (cursor, sourceType) => {
  if (!cursor) return {};
  const alternatives = [
    { createdAt: { lt: cursor.createdAt } },
    { createdAt: cursor.createdAt, id: { lt: cursor.id } },
  ];
  if (NOTIFICATION_SOURCE_ORDER[sourceType] < NOTIFICATION_SOURCE_ORDER[cursor.sourceType]) {
    alternatives.push({ createdAt: cursor.createdAt, id: cursor.id });
  }
  return { OR: alternatives };
};

const productAnnouncementNotification = (announcement, recipientAccountId) => {
  const read = announcement.reads[0] || null;
  return {
    id: `${PRODUCT_ANNOUNCEMENT_ID_PREFIX}${announcement.id}`,
    recipientAccountId,
    recipientRole: "CUSTOMER",
    category: "NEW_PRODUCT",
    title: announcement.title,
    message: announcement.message,
    href: `/product/${announcement.productId}`,
    entityType: "Product",
    entityId: announcement.productId,
    dedupeKey: `NEW_PRODUCT:${announcement.productId}`,
    isRead: Boolean(read),
    readAt: read?.readAt || null,
    createdAt: announcement.createdAt,
  };
};

export const getPortalNotificationUnreadCount = async ({
  client = prisma,
  recipientAccountId,
  recipientRole,
}) => {
  const normalizedRole = String(recipientRole || "").trim().toUpperCase();
  if (!recipientAccountId || !PORTAL_NOTIFICATION_ROLES.has(normalizedRole)) {
    throw new Error("A valid notification recipient and workspace role are required.");
  }
  const cacheKey = {
    kind: normalizedRole === "CUSTOMER" ? "customer-unread-count-v2" : "unread-count",
    recipientAccountId,
    recipientRole: normalizedRole,
  };
  const cached = await getCachedPortalNotificationData(cacheKey);
  if (cached?.hit) return cached.data;

  const [portalCount, announcementCount] = await Promise.all([
    client.portalNotification.count({
      where: {
        recipientAccountId,
        recipientRole: normalizedRole,
        isRead: false,
        ...(normalizedRole === "CUSTOMER" ? CUSTOMER_NOTIFICATION_VISIBILITY_FILTER : {}),
      },
    }),
    normalizedRole === "CUSTOMER"
      ? client.storefrontAnnouncement.count({
        where: { reads: { none: { recipientAccountId } } },
      })
      : Promise.resolve(0),
  ]);
  const count = portalCount + announcementCount;
  if (cached) await cachePortalNotificationData(cacheKey, count, cached.generation);
  return count;
};

export const markPortalNotificationRead = async ({
  client = prisma,
  recipientAccountId,
  recipientRole,
  notificationId,
}) => {
  const normalizedRole = String(recipientRole || "").trim().toUpperCase();
  if (!recipientAccountId || !PORTAL_NOTIFICATION_ROLES.has(normalizedRole) || !notificationId) {
    throw new Error("A valid notification recipient, workspace role, and notification ID are required.");
  }

  if (String(notificationId).startsWith(PRODUCT_ANNOUNCEMENT_ID_PREFIX)) {
    if (normalizedRole !== "CUSTOMER") throw portalNotificationNotFound();
    const announcementId = String(notificationId).slice(PRODUCT_ANNOUNCEMENT_ID_PREFIX.length);
    const announcement = await client.storefrontAnnouncement.findUnique({
      where: { id: announcementId },
      include: {
        reads: {
          where: { recipientAccountId },
          select: { readAt: true },
          take: 1,
        },
      },
    });
    if (!announcement) throw portalNotificationNotFound();

    const result = await client.storefrontAnnouncementRead.createMany({
      data: [{ announcementId, recipientAccountId }],
      skipDuplicates: true,
    });
    const notification = productAnnouncementNotification(announcement, recipientAccountId);
    return {
      notification: {
        ...notification,
        isRead: true,
        readAt: notification.readAt || new Date(),
      },
      changed: result.count > 0,
    };
  }

  const where = {
    id: notificationId,
    recipientAccountId,
    recipientRole: normalizedRole,
  };
  const updated = await client.portalNotification.updateMany({
    where: { ...where, isRead: false },
    data: { isRead: true, readAt: new Date() },
  });
  const notification = await client.portalNotification.findFirst({ where });
  if (!notification) throw portalNotificationNotFound();
  return { notification, changed: updated.count > 0 };
};

export const markAllPortalNotificationsRead = async ({
  client = prisma,
  recipientAccountId,
  recipientRole,
}) => {
  const normalizedRole = String(recipientRole || "").trim().toUpperCase();
  if (!recipientAccountId || !PORTAL_NOTIFICATION_ROLES.has(normalizedRole)) {
    throw new Error("A valid notification recipient and workspace role are required.");
  }

  const markAll = async (transactionClient) => {
    const updated = await transactionClient.portalNotification.updateMany({
      where: { recipientAccountId, recipientRole: normalizedRole, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });

    let announcementCount = 0;
    if (normalizedRole === "CUSTOMER") {
      const unreadAnnouncements = await transactionClient.storefrontAnnouncement.findMany({
        where: { reads: { none: { recipientAccountId } } },
        select: { id: true },
      });
      if (unreadAnnouncements.length) {
        const created = await transactionClient.storefrontAnnouncementRead.createMany({
          data: unreadAnnouncements.map(({ id }) => ({ announcementId: id, recipientAccountId })),
          skipDuplicates: true,
        });
        announcementCount = created.count;
      }
    }

    return { changedCount: updated.count + announcementCount };
  };

  return normalizedRole === "CUSTOMER"
    ? client.$transaction(markAll)
    : markAll(client);
};

const portalNotificationNotFound = () => {
  const error = new Error("Notification not found.");
  error.statusCode = 404;
  error.code = "NOTIFICATION_NOT_FOUND";
  return error;
};
