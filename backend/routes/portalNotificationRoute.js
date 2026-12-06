import express from "express";
import { authenticate, authorize } from "../middleware/unifiedAuth.js";
import {
  markAllPortalNotificationsReadController,
  listPortalNotificationsController,
  markPortalNotificationReadController,
  unreadPortalNotificationCountController,
} from "../controllers/portalNotificationController.js";

const portalNotificationRouter = express.Router();
const supportedRoles = new Set([
  "ADMIN",
  "CUSTOMER",
  "MANUFACTURER",
  "DISTRIBUTOR",
  "DRIVER",
  "MARKETING_PARTNER",
]);

portalNotificationRouter.use(authenticate, (req, res, next) => {
  const role = String(req.auth?.role || "").toUpperCase();
  if (!supportedRoles.has(role) || !req.auth?.roles?.includes(role)) {
    return res.status(403).json({
      success: false,
      message: "Notifications are not available in this workspace.",
      code: "NOTIFICATION_WORKSPACE_FORBIDDEN",
    });
  }
  return next();
});

portalNotificationRouter.get("/", authorize("portal_notifications:read"), listPortalNotificationsController);
portalNotificationRouter.get("/unread-count", authorize("portal_notifications:read"), unreadPortalNotificationCountController);
portalNotificationRouter.patch("/read-all", authorize("portal_notifications:mark_read"), markAllPortalNotificationsReadController);
portalNotificationRouter.patch("/:id/read", authorize("portal_notifications:mark_read"), markPortalNotificationReadController);

export default portalNotificationRouter;
