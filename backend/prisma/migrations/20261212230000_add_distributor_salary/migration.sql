CREATE TABLE `DistributorSalaryPlan` (
  `id` VARCHAR(191) NOT NULL,
  `distributorId` VARCHAR(191) NOT NULL,
  `periodType` VARCHAR(16) NOT NULL DEFAULT 'MONTHLY',
  `monthlyAmount` DECIMAL(20,2) NOT NULL,
  `status` VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
  `effectiveFrom` DATETIME(3) NOT NULL,
  `effectiveUntil` DATETIME(3) NULL,
  `notes` TEXT NULL,
  `createdBy` VARCHAR(191) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  INDEX `DistributorSalaryPlan_distributorId_status_effectiveFrom_idx`(`distributorId`, `status`, `effectiveFrom`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `DistributorSalaryEarning` (
  `id` VARCHAR(191) NOT NULL,
  `distributorId` VARCHAR(191) NOT NULL,
  `planId` VARCHAR(191) NOT NULL,
  `periodStart` DATETIME(3) NOT NULL,
  `periodEnd` DATETIME(3) NOT NULL,
  `amount` DECIMAL(20,2) NOT NULL,
  `idempotencyKey` VARCHAR(191) NOT NULL,
  `accountingDocumentId` VARCHAR(191) NULL,
  `journalEntryId` VARCHAR(191) NULL,
  `snapshot` JSON NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `DistributorSalaryEarning_idempotencyKey_key`(`idempotencyKey`),
  UNIQUE INDEX `DistributorSalaryEarning_accountingDocumentId_key`(`accountingDocumentId`),
  INDEX `DistributorSalaryEarning_distributorId_periodStart_idx`(`distributorId`, `periodStart`),
  INDEX `DistributorSalaryEarning_planId_periodStart_idx`(`planId`, `periodStart`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `DistributorSalaryPlan`
  ADD CONSTRAINT `DistributorSalaryPlan_distributorId_fkey`
    FOREIGN KEY (`distributorId`) REFERENCES `Distributor`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `DistributorSalaryEarning`
  ADD CONSTRAINT `DistributorSalaryEarning_distributorId_fkey`
    FOREIGN KEY (`distributorId`) REFERENCES `Distributor`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `DistributorSalaryEarning_planId_fkey`
    FOREIGN KEY (`planId`) REFERENCES `DistributorSalaryPlan`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
