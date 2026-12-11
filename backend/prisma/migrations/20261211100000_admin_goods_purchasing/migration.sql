ALTER TABLE `ManufacturerInventoryCostLayer`
  DROP FOREIGN KEY `ManufacturerInventoryCostLayer_productionRequestId_fkey`,
  DROP FOREIGN KEY `ManufacturerInventoryCostLayer_manufacturerId_fkey`,
  MODIFY `productionRequestId` VARCHAR(191) NULL,
  MODIFY `manufacturerId` VARCHAR(191) NULL,
  ADD COLUMN `adminGoodsPurchaseLineId` VARCHAR(191) NULL,
  ADD UNIQUE INDEX `ManufacturerInventoryCostLayer_adminGoodsPurchaseLineId_key`(`adminGoodsPurchaseLineId`);

CREATE TABLE `AdminGoodsPurchase` (
  `id` VARCHAR(191) NOT NULL,
  `idempotencyKey` VARCHAR(191) NULL,
  `idempotencyRequestHash` VARCHAR(64) NULL,
  `supplierName` VARCHAR(191) NOT NULL,
  `supplierVatNumber` VARCHAR(9) NULL,
  `invoiceNumber` VARCHAR(191) NULL,
  `invoiceEvidenceUrl` VARCHAR(5000) NULL,
  `purchaseDate` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `vatBill` BOOLEAN NOT NULL DEFAULT false,
  `vatAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `vatRate` DECIMAL(5,2) NULL,
  `grossAmount` DECIMAL(20,2) NOT NULL,
  `paidAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `payableAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `vatStatus` VARCHAR(24) NOT NULL DEFAULT 'NOT_CLAIMED',
  `vatReviewedAt` DATETIME(3) NULL,
  `vatReviewedBy` VARCHAR(191) NULL,
  `vatReviewReason` TEXT NULL,
  `vatJournalEntryId` VARCHAR(191) NULL,
  `journalEntryId` VARCHAR(191) NULL,
  `payableId` VARCHAR(191) NULL,
  `paidFromAccountId` VARCHAR(191) NULL,
  `stockLocationId` VARCHAR(191) NOT NULL,
  `createdBy` VARCHAR(191) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  INDEX `AdminGoodsPurchase_purchaseDate_idx`(`purchaseDate`),
  INDEX `AdminGoodsPurchase_vatStatus_createdAt_idx`(`vatStatus`, `createdAt`),
  INDEX `AdminGoodsPurchase_supplierVatNumber_invoiceNumber_idx`(`supplierVatNumber`, `invoiceNumber`),
  UNIQUE INDEX `AdminGoodsPurchase_idempotencyKey_key`(`idempotencyKey`),
  INDEX `AdminGoodsPurchase_paidFromAccountId_idx`(`paidFromAccountId`),
  INDEX `AdminGoodsPurchase_stockLocationId_idx`(`stockLocationId`),
  PRIMARY KEY (`id`),
  CONSTRAINT `AdminGoodsPurchase_paidFromAccountId_fkey`
    FOREIGN KEY (`paidFromAccountId`) REFERENCES `FinancialAccount`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `AdminGoodsPurchase_stockLocationId_fkey`
    FOREIGN KEY (`stockLocationId`) REFERENCES `InventoryLocation`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `AdminGoodsPurchaseLine` (
  `id` VARCHAR(191) NOT NULL,
  `purchaseId` VARCHAR(191) NOT NULL,
  `productId` VARCHAR(191) NOT NULL,
  `inventorySkuId` VARCHAR(191) NOT NULL,
  `quantity` INTEGER NOT NULL,
  `grossAmount` DECIMAL(20,2) NOT NULL,
  `vatAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `AdminGoodsPurchaseLine_purchaseId_inventorySkuId_key`(`purchaseId`, `inventorySkuId`),
  INDEX `AdminGoodsPurchaseLine_productId_inventorySkuId_idx`(`productId`, `inventorySkuId`),
  INDEX `AdminGoodsPurchaseLine_inventorySkuId_idx`(`inventorySkuId`),
  PRIMARY KEY (`id`),
  CONSTRAINT `AdminGoodsPurchaseLine_purchaseId_fkey`
    FOREIGN KEY (`purchaseId`) REFERENCES `AdminGoodsPurchase`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `AdminGoodsPurchaseLine_productId_fkey`
    FOREIGN KEY (`productId`) REFERENCES `Product`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `AdminGoodsPurchaseLine_inventorySkuId_fkey`
    FOREIGN KEY (`inventorySkuId`) REFERENCES `InventorySku`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `ManufacturerInventoryCostLayer`
  ADD CONSTRAINT `ManufacturerInventoryCostLayer_adminGoodsPurchaseLineId_fkey`
    FOREIGN KEY (`adminGoodsPurchaseLineId`) REFERENCES `AdminGoodsPurchaseLine`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `ManufacturerInventoryCostLayer_productionRequestId_fkey`
    FOREIGN KEY (`productionRequestId`) REFERENCES `ManufacturerProductionRequest`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `ManufacturerInventoryCostLayer_manufacturerId_fkey`
    FOREIGN KEY (`manufacturerId`) REFERENCES `Manufacturer`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
