ALTER TABLE `DistributorSettlementRequestToken`
  ADD COLUMN `allocationPlan` JSON NULL;

ALTER TABLE `WarehouseCycleCount`
  ADD COLUMN `reviewNotes` TEXT NULL,
  ADD COLUMN `reviewEvidence` JSON NULL,
  ADD COLUMN `reviewIdempotencyKey` VARCHAR(191) NULL,
  ADD COLUMN `reviewRequestHash` CHAR(64) NULL,
  ADD UNIQUE INDEX `WarehouseCycleCount_reviewIdempotencyKey_key` (`reviewIdempotencyKey`);

ALTER TABLE `DistributorStockReturnInspection`
  ADD COLUMN `dispositionIdempotencyKey` VARCHAR(191) NULL,
  ADD COLUMN `dispositionRequestHash` CHAR(64) NULL,
  ADD COLUMN `dispositionAppliedAt` DATETIME(3) NULL,
  ADD COLUMN `dispositionAppliedByAccountId` VARCHAR(191) NULL,
  ADD UNIQUE INDEX `StockReturnInspect_disposition_key` (`dispositionIdempotencyKey`);

ALTER TABLE `DistributorStockReturnInspectionLine`
  ADD COLUMN `finalDisposition` VARCHAR(32) NULL,
  ADD COLUMN `dispositionAppliedAt` DATETIME(3) NULL;

CREATE TABLE `DistributorDamagedGoodsCollection` (
  `id` VARCHAR(191) NOT NULL,
  `distributorId` VARCHAR(191) NOT NULL,
  `status` VARCHAR(24) NOT NULL DEFAULT 'SCHEDULED',
  `scheduledFor` DATETIME(3) NOT NULL,
  `idempotencyKey` VARCHAR(191) NOT NULL,
  `requestHash` CHAR(64) NOT NULL,
  `collectionIdempotencyKey` VARCHAR(191) NULL,
  `collectionRequestHash` CHAR(64) NULL,
  `receiptLocationId` VARCHAR(191) NULL,
  `notes` TEXT NULL,
  `collectionNotes` TEXT NULL,
  `handoverEvidence` JSON NULL,
  `createdByAccountId` VARCHAR(191) NOT NULL,
  `collectedByAccountId` VARCHAR(191) NULL,
  `collectedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `DistributorDamagedGoodsCollection_idempotencyKey_key` (`idempotencyKey`),
  UNIQUE INDEX `DamagedGoodsCollection_collect_key` (`collectionIdempotencyKey`),
  INDEX `DamagedGoodsCollection_dist_status_date_idx` (`distributorId`, `status`, `scheduledFor`),
  INDEX `DamagedGoodsCollection_status_date_idx` (`status`, `scheduledFor`),
  INDEX `DamagedGoodsCollection_receipt_idx` (`receiptLocationId`),
  CONSTRAINT `DistributorDamagedGoodsCollection_distributorId_fkey`
    FOREIGN KEY (`distributorId`) REFERENCES `Distributor` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `DistributorDamagedGoodsCollection_receiptLocationId_fkey`
    FOREIGN KEY (`receiptLocationId`) REFERENCES `InventoryLocation` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `DistributorDamagedGoodsCollectionLine` (
  `id` VARCHAR(191) NOT NULL,
  `collectionId` VARCHAR(191) NOT NULL,
  `inventorySkuId` VARCHAR(191) NOT NULL,
  `scheduledQuantity` INTEGER NOT NULL,
  `collectedQuantity` INTEGER NOT NULL DEFAULT 0,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `DamagedGoodsCollectionLine_collection_sku_key` (`collectionId`, `inventorySkuId`),
  INDEX `DamagedGoodsCollectionLine_sku_date_idx` (`inventorySkuId`, `createdAt`),
  CONSTRAINT `DistributorDamagedGoodsCollectionLine_collectionId_fkey`
    FOREIGN KEY (`collectionId`) REFERENCES `DistributorDamagedGoodsCollection` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `DistributorDamagedGoodsCollectionLine_inventorySkuId_fkey`
    FOREIGN KEY (`inventorySkuId`) REFERENCES `InventorySku` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
