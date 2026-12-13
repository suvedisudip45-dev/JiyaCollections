CREATE TABLE `DistributorGrowthRecommendation` (
  `id` VARCHAR(191) NOT NULL,
  `distributorId` VARCHAR(191) NOT NULL,
  `recommendationType` VARCHAR(24) NOT NULL,
  `status` VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  `currentValue` JSON NOT NULL,
  `proposedValue` JSON NOT NULL,
  `metricsSnapshot` JSON NOT NULL,
  `reason` TEXT NOT NULL,
  `idempotencyKey` VARCHAR(191) NOT NULL,
  `reviewedByAccountId` VARCHAR(191) NULL,
  `reviewedAt` DATETIME(3) NULL,
  `reviewNotes` TEXT NULL,
  `effectiveAt` DATETIME(3) NULL,
  `expiresAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `DistributorGrowthRecommendation_idempotencyKey_key`(`idempotencyKey`),
  INDEX `DGR_dist_status_created_idx`(`distributorId`, `status`, `createdAt`),
  INDEX `DGR_type_status_created_idx`(`recommendationType`, `status`, `createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `DistributorGrowthRecommendation`
  ADD CONSTRAINT `DistributorGrowthRecommendation_distributorId_fkey`
    FOREIGN KEY (`distributorId`) REFERENCES `Distributor`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
