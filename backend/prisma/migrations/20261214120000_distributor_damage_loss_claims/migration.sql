CREATE TABLE `DistributorDamageLossClaim` (
  `id` VARCHAR(191) NOT NULL,
  `distributorId` VARCHAR(191) NOT NULL,
  `discrepancyId` VARCHAR(191) NOT NULL,
  `requestKey` VARCHAR(191) NOT NULL,
  `requestHash` CHAR(64) NOT NULL,
  `decision` VARCHAR(40) NOT NULL,
  `status` VARCHAR(32) NOT NULL,
  `amount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `reason` TEXT NOT NULL,
  `evidence` JSON NULL,
  `journalEntryId` VARCHAR(191) NULL,
  `accountingDocumentId` VARCHAR(191) NULL,
  `reviewedByAccountId` VARCHAR(191) NOT NULL,
  `reviewedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `DistributorDamageLossClaim_discrepancyId_key` (`discrepancyId`),
  UNIQUE INDEX `DistributorDamageLossClaim_requestKey_key` (`requestKey`),
  UNIQUE INDEX `DistributorDamageLossClaim_journalEntryId_key` (`journalEntryId`),
  UNIQUE INDEX `DistributorDamageLossClaim_accountingDocumentId_key` (`accountingDocumentId`),
  INDEX `DistributorDamageLossClaim_distributorId_status_reviewedAt_idx` (`distributorId`, `status`, `reviewedAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `DistributorDamageLossClaim_distributorId_fkey`
    FOREIGN KEY (`distributorId`) REFERENCES `Distributor` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `DistributorDamageLossClaim_discrepancyId_fkey`
    FOREIGN KEY (`discrepancyId`) REFERENCES `InventoryDiscrepancy` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `DistributorDamageLossClaim_journalEntryId_fkey`
    FOREIGN KEY (`journalEntryId`) REFERENCES `JournalEntry` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `DistributorDamageLossClaim_accountingDocumentId_fkey`
    FOREIGN KEY (`accountingDocumentId`) REFERENCES `AccountingDocument` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
