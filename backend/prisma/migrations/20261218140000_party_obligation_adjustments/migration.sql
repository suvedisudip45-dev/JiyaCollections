CREATE TABLE `AccountingDocumentAdjustment` (
  `id` VARCHAR(191) NOT NULL,
  `approvalId` VARCHAR(191) NOT NULL,
  `documentId` VARCHAR(191) NOT NULL,
  `journalEntryId` VARCHAR(191) NOT NULL,
  `amountBefore` DECIMAL(20, 2) NOT NULL,
  `amountAfter` DECIMAL(20, 2) NOT NULL,
  `remainingBefore` DECIMAL(20, 2) NOT NULL,
  `remainingAfter` DECIMAL(20, 2) NOT NULL,
  `reason` TEXT NOT NULL,
  `evidenceReference` VARCHAR(191) NOT NULL,
  `adjustedByAccountId` VARCHAR(191) NOT NULL,
  `approvedByAccountId` VARCHAR(191) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `AccountingDocumentAdjustment_approvalId_key` (`approvalId`),
  INDEX `AccountingDocumentAdjustment_documentId_createdAt_idx` (`documentId`, `createdAt`),
  INDEX `AccountingDocumentAdjustment_journalEntryId_idx` (`journalEntryId`),
  CONSTRAINT `AccountingDocumentAdjustment_approvalId_fkey`
    FOREIGN KEY (`approvalId`) REFERENCES `AccountingActionApproval` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `AccountingDocumentAdjustment_documentId_fkey`
    FOREIGN KEY (`documentId`) REFERENCES `AccountingDocument` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `AccountingDocumentAdjustment_journalEntryId_fkey`
    FOREIGN KEY (`journalEntryId`) REFERENCES `JournalEntry` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `AccountingDocumentAdjustmentLine` (
  `id` VARCHAR(191) NOT NULL,
  `adjustmentId` VARCHAR(191) NOT NULL,
  `accountId` VARCHAR(191) NOT NULL,
  `debit` DECIMAL(20, 2) NOT NULL DEFAULT 0,
  `credit` DECIMAL(20, 2) NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  INDEX `AccountingDocumentAdjustmentLine_adjustmentId_idx` (`adjustmentId`),
  INDEX `AccountingDocumentAdjustmentLine_accountId_idx` (`accountId`),
  CONSTRAINT `AccountingDocumentAdjustmentLine_adjustmentId_fkey`
    FOREIGN KEY (`adjustmentId`) REFERENCES `AccountingDocumentAdjustment` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `AccountingDocumentAdjustmentLine_accountId_fkey`
    FOREIGN KEY (`accountId`) REFERENCES `Account` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
