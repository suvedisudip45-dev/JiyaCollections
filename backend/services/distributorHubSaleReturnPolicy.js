import { prisma } from "../config/db.js";

export const DEFAULT_HUB_SALE_RETURN_WINDOW_DAYS = 7;
export const MAX_HUB_SALE_RETURN_WINDOW_DAYS = 365;

const fail = (message, code, statusCode = 409) =>
  Object.assign(new Error(message), { code, statusCode });

export const isDistributorHubSale = (order) =>
  order?.orderType === "DIRECT_DISTRIBUTOR" &&
  String(order?.directOrderType || "").toUpperCase() === "HUB_VISIT";

export const isOnlineSelfDeliveryOrder = (assignment, order) =>
  String(assignment?.deliveryType || "SELF_DELIVERY").trim().toUpperCase() === "SELF_DELIVERY" &&
  String(order?.orderType || "").trim().toUpperCase() === "ONLINE_STORE" &&
  !String(order?.directOrderType || "").trim();

export const resolveHubSaleReturnWindow = async ({
  order,
  client = prisma,
} = {}) => {
  if (!isDistributorHubSale(order)) return null;

  let days = order.hubSaleReturnWindowDaysSnapshot;
  if (days === null || days === undefined) {
    const distributorId = order.distributorId;
    if (!distributorId) {
      throw fail("This hub sale has no distributor return policy.", "HUB_SALE_RETURN_POLICY_MISSING");
    }
    const distributor = await client.distributor.findUnique({
      where: { id: distributorId },
      select: { hubSaleReturnWindowDays: true },
    });
    days = distributor?.hubSaleReturnWindowDays ?? DEFAULT_HUB_SALE_RETURN_WINDOW_DAYS;
  }

  const windowDays = Number(days);
  if (!Number.isInteger(windowDays) || windowDays < 0 || windowDays > MAX_HUB_SALE_RETURN_WINDOW_DAYS) {
    throw fail("The configured hub-sale return window is invalid.", "HUB_SALE_RETURN_POLICY_INVALID");
  }
  const soldAtMilliseconds = Number(order.date);
  if (!Number.isFinite(soldAtMilliseconds) || soldAtMilliseconds <= 0) {
    throw fail("The original hub-sale date is unavailable.", "HUB_SALE_DATE_REQUIRED");
  }

  return {
    windowDays,
    soldAt: new Date(soldAtMilliseconds),
    deadline: new Date(soldAtMilliseconds + windowDays * 24 * 60 * 60 * 1000),
  };
};

export const assertHubSaleReturnWithinWindow = async ({
  order,
  at = new Date(),
  client = prisma,
  allowAdminOverride = false,
} = {}) => {
  const policy = await resolveHubSaleReturnWindow({ order, client });
  if (!policy) return null;
  if (allowAdminOverride) return policy;
  if (policy.windowDays === 0 || at.getTime() > policy.deadline.getTime()) {
    throw fail(
      policy.windowDays === 0
        ? "Returns are disabled for this hub sale."
        : "The hub-sale return window has expired. The distributor cannot accept this return.",
      "HUB_SALE_RETURN_WINDOW_EXPIRED",
    );
  }
  return policy;
};
