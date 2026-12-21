CREATE TABLE `OrderAdminPaymentApplication` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `receiptId` VARCHAR(191) NOT NULL,
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(20, 2) NOT NULL,
    `journalEntryId` VARCHAR(191) NOT NULL,
    `accountingDocumentId` VARCHAR(191) NULL,
    `appliedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `reversalJournalEntryId` VARCHAR(191) NULL,
    `reversalReturnId` VARCHAR(191) NULL,
    `reversedAt` DATETIME(3) NULL,

    UNIQUE INDEX `OrderAdminPaymentApplication_idempotencyKey_key`(`idempotencyKey`),
    INDEX `OrderAdminPaymentApplication_orderId_appliedAt_idx`(`orderId`, `appliedAt`),
    INDEX `OrderAdminPaymentApplication_receiptId_idx`(`receiptId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `OrderAdminPaymentApplication`
    ADD CONSTRAINT `OrderAdminPaymentApplication_orderId_fkey`
    FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `OrderAdminPaymentApplication`
    ADD CONSTRAINT `OrderAdminPaymentApplication_receiptId_fkey`
    FOREIGN KEY (`receiptId`) REFERENCES `OrderAdminPaymentReceipt`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
