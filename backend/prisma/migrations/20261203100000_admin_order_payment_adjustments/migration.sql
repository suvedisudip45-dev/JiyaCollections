CREATE TABLE `OrderPriceAdjustment` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `amount` DECIMAL(20, 2) NOT NULL,
    `reason` VARCHAR(500) NOT NULL,
    `previousTotal` DECIMAL(20, 2) NOT NULL,
    `adjustedTotal` DECIMAL(20, 2) NOT NULL,
    `createdBy` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `OrderPriceAdjustment_idempotencyKey_key`(`idempotencyKey`),
    INDEX `OrderPriceAdjustment_orderId_createdAt_idx`(`orderId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `OrderAdminPaymentReceipt` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(20, 2) NOT NULL,
    `tenderMethod` VARCHAR(32) NOT NULL,
    `externalPaymentReference` VARCHAR(191) NOT NULL,
    `financialAccountId` VARCHAR(191) NOT NULL,
    `cashTransactionId` VARCHAR(191) NOT NULL,
    `journalEntryId` VARCHAR(191) NOT NULL,
    `applicationJournalEntryId` VARCHAR(191) NULL,
    `accountingDocumentId` VARCHAR(191) NULL,
    `receivedByAccountId` VARCHAR(191) NOT NULL,
    `receivedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `appliedAt` DATETIME(3) NULL,

    UNIQUE INDEX `OrderAdminPaymentReceipt_orderId_key`(`orderId`),
    UNIQUE INDEX `OrderAdminPaymentReceipt_idempotencyKey_key`(`idempotencyKey`),
    UNIQUE INDEX `OrderAdminPaymentReceipt_cashTransactionId_key`(`cashTransactionId`),
    UNIQUE INDEX `OrderAdminPaymentReceipt_journalEntryId_key`(`journalEntryId`),
    UNIQUE INDEX `OrderAdminPaymentReceipt_applicationJournalEntryId_key`(`applicationJournalEntryId`),
    INDEX `OrderAdminPaymentReceipt_receivedAt_idx`(`receivedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `OrderPriceAdjustment`
    ADD CONSTRAINT `OrderPriceAdjustment_orderId_fkey`
    FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `OrderAdminPaymentReceipt`
    ADD CONSTRAINT `OrderAdminPaymentReceipt_orderId_fkey`
    FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;
