import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const REQUIRED_COLUMNS = {
  StockTransfer: [
    "id",
    "manufacturerId",
    "distributorId",
    "transferKind",
    "sourceDistributorId",
    "customerReturnId",
    "exchangeRequestId",
    "sourceLocationId",
    "destinationLocationId",
    "status",
    "requestedByAccountId",
    "requestedAt",
  ],
  StockTransferLine: [
    "id",
    "stockTransferId",
    "inventorySkuId",
    "requestedQuantity",
    "approvedQuantity",
    "dispatchedQuantity",
    "reservedShipmentQuantity",
  ],
  StockTransferShipment: [
    "id",
    "stockTransferId",
    "status",
    "bookingMode",
    "bookingIdempotencyKey",
    "deliveryContactPhone",
    "originBranch",
    "freightCharge",
    "freightPaidAmount",
    "freightSettlementStatus",
  ],
  Distributor: [
    "id",
    "qualityRating",
    "ratingCount",
  ],
  ApprovalPolicyRule: [
    "id",
    "module",
    "ruleName",
    "conditions",
    "action",
    "priority",
    "isActive",
  ],
};

try {
  const databaseName = await prisma.$queryRawUnsafe("SELECT DATABASE() AS name")
    .then((rows) => rows[0]?.name || "(unknown)");
  console.log(`Database: ${databaseName}`);

  try {
    const migrationRows = await prisma.$queryRaw`
      SELECT migration_name AS migrationName, finished_at AS finishedAt, rolled_back_at AS rolledBackAt
      FROM _prisma_migrations
      ORDER BY started_at DESC
      LIMIT 20
    `;
    console.log("Recent migrations:");
    for (const row of migrationRows) {
      const state = row.rolledBackAt ? "ROLLED_BACK" : row.finishedAt ? "APPLIED" : "INCOMPLETE";
      console.log(`  ${state}: ${row.migrationName}`);
    }
  } catch {
    console.log("MIGRATION HISTORY: unavailable (table missing or inaccessible)");
  }

  let missingCount = 0;
  for (const [tableName, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const existingRows = await prisma.$queryRaw`
      SELECT COLUMN_NAME AS columnName
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ${tableName}
    `;
    const existing = new Set(existingRows.map((row) => row.columnName));
    if (existing.size === 0) {
      missingCount += 1;
      console.log(`MISSING TABLE: ${tableName}`);
      continue;
    }
    for (const column of columns) {
      if (!existing.has(column)) {
        missingCount += 1;
        console.log(`MISSING COLUMN: ${tableName}.${column}`);
      }
    }
  }

  if (missingCount === 0) console.log("Required stock-transfer schema columns are present.");
  else process.exitCode = 2;
} finally {
  await prisma.$disconnect();
}
