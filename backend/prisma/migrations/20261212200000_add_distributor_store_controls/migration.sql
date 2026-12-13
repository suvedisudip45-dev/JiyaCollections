ALTER TABLE `Distributor`
  ADD COLUMN `storeCode` VARCHAR(64) NULL,
  ADD COLUMN `initialStockLimit` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `maximumStockLimit` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `stockLimitUpdatedAt` DATETIME(3) NULL,
  ADD COLUMN `stockLimitUpdatedBy` VARCHAR(191) NULL,
  ADD COLUMN `settlementCycle` VARCHAR(16) NOT NULL DEFAULT 'WEEKLY';

CREATE UNIQUE INDEX `Distributor_storeCode_key` ON `Distributor`(`storeCode`);
