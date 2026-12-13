import express from "express";
import {
  getInventoryLedgerOptions,
  listInventoryLedgerEntries,
  reconcileManufacturerFactoryInventory,
  reconcileInventory,
  reconcileProductStockProjection,
} from "../controllers/inventoryLedgerController.js";
import { authenticate, authorize, requireRole } from "../middleware/unifiedAuth.js";

const inventoryLedgerRouter = express.Router();
const requireInventoryAuditAccess = [authenticate, requireRole("ADMIN"), authorize("inventory:ledger_read")];

inventoryLedgerRouter.get("/options", ...requireInventoryAuditAccess, getInventoryLedgerOptions);
inventoryLedgerRouter.get("/reconciliation", ...requireInventoryAuditAccess, reconcileInventory);
inventoryLedgerRouter.get("/product-projection-reconciliation", ...requireInventoryAuditAccess, reconcileProductStockProjection);
inventoryLedgerRouter.get("/manufacturer-factory-reconciliation", ...requireInventoryAuditAccess, reconcileManufacturerFactoryInventory);
inventoryLedgerRouter.get("/", ...requireInventoryAuditAccess, listInventoryLedgerEntries);

export default inventoryLedgerRouter;
