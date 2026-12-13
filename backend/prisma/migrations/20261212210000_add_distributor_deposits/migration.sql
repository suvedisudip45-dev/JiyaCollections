ALTER TABLE `Distributor`
  ADD COLUMN `depositStatus` VARCHAR(24) NOT NULL DEFAULT 'NOT_REQUIRED',
  ADD COLUMN `depositAmount` DECIMAL(20,2) NOT NULL DEFAULT 0;

CREATE TABLE `DistributorDeposit` (
  `id` VARCHAR(191) NOT NULL,
  `distributorId` VARCHAR(191) NOT NULL,
  `status` VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  `requiredAmount` DECIMAL(20,2) NOT NULL,
  `heldAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `refundedAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `financialAccountId` VARCHAR(191) NULL,
  `receiptReference` VARCHAR(191) NULL,
  `receiptEvidenceUrl` TEXT NULL,
  `refundReference` VARCHAR(191) NULL,
  `refundEvidenceUrl` TEXT NULL,
  `idempotencyKey` VARCHAR(191) NOT NULL,
  `journalEntryId` VARCHAR(191) NULL,
  `refundJournalEntryId` VARCHAR(191) NULL,
  `cashTransactionId` VARCHAR(191) NULL,
  `refundCashTransactionId` VARCHAR(191) NULL,
  `receivedAt` DATETIME(3) NULL,
  `heldAt` DATETIME(3) NULL,
  `refundRequestedAt` DATETIME(3) NULL,
  `refundedAt` DATETIME(3) NULL,
  `rejectedAt` DATETIME(3) NULL,
  `createdByAccountId` VARCHAR(191) NULL,
  `heldByAccountId` VARCHAR(191) NULL,
  `refundedByAccountId` VARCHAR(191) NULL,
  `rejectedByAccountId` VARCHAR(191) NULL,
  `notes` TEXT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `DistributorDeposit_idempotencyKey_key`(`idempotencyKey`),
  UNIQUE INDEX `DistributorDeposit_journalEntryId_key`(`journalEntryId`),
  UNIQUE INDEX `DistributorDeposit_refundJournalEntryId_key`(`refundJournalEntryId`),
  UNIQUE INDEX `DistributorDeposit_cashTransactionId_key`(`cashTransactionId`),
  UNIQUE INDEX `DistributorDeposit_refundCashTransactionId_key`(`refundCashTransactionId`),
  INDEX `DistributorDeposit_distributorId_status_createdAt_idx`(`distributorId`, `status`, `createdAt`),
  INDEX `DistributorDeposit_status_createdAt_idx`(`status`, `createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `DistributorDeposit`
  ADD CONSTRAINT `DistributorDeposit_distributorId_fkey`
    FOREIGN KEY (`distributorId`) REFERENCES `Distributor`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `DistributorDeposit_financialAccountId_fkey`
    FOREIGN KEY (`financialAccountId`) REFERENCES `FinancialAccount`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `DistributorDeposit_journalEntryId_fkey`
    FOREIGN KEY (`journalEntryId`) REFERENCES `JournalEntry`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `DistributorDeposit_refundJournalEntryId_fkey`
    FOREIGN KEY (`refundJournalEntryId`) REFERENCES `JournalEntry`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `DistributorDeposit_cashTransactionId_fkey`
    FOREIGN KEY (`cashTransactionId`) REFERENCES `CashTransaction`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `DistributorDeposit_refundCashTransactionId_fkey`
    FOREIGN KEY (`refundCashTransactionId`) REFERENCES `CashTransaction`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
