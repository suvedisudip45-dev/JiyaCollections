CREATE TABLE `ManufacturerDamageClaim` (
    `id` VARCHAR(191) NOT NULL,
    `requestKey` VARCHAR(191) NOT NULL,
    `requestHash` CHAR(64) NOT NULL,
    `distributorId` VARCHAR(191) NOT NULL,
    `manufacturerId` VARCHAR(191) NOT NULL,
    `customerReturnId` VARCHAR(191) NULL,
    `exchangeRequestId` VARCHAR(191) NULL,
    `status` VARCHAR(32) NOT NULL DEFAULT 'DRAFT',
    `resolutionType` VARCHAR(32) NULL,
    `reason` TEXT NOT NULL,
    `evidence` JSON NULL,
    `manufacturerEvidence` JSON NULL,
    `adminDecision` TEXT NULL,
    `totalClaimAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
    `accountingJournalEntryId` VARCHAR(191) NULL,
    `accountingDocumentId` VARCHAR(191) NULL,
    `stockTransferId` VARCHAR(191) NULL,
    `receiptRequestKey` VARCHAR(191) NULL,
    `receiptRequestHash` CHAR(64) NULL,
    `manufacturerReceiptQuantity` INTEGER NULL,
    `manufacturerReceiptLines` JSON NULL,
    `manufacturerReceiptEvidence` JSON NULL,
    `manufacturerReceiptNotes` TEXT NULL,
    `manufacturerReceivedAt` DATETIME(3) NULL,
    `receiptReconciliationRequestKey` VARCHAR(191) NULL,
    `receiptReconciliationRequestHash` CHAR(64) NULL,
    `receiptReconciliationDecision` VARCHAR(32) NULL,
    `receiptReconciliationNotes` TEXT NULL,
    `receiptReconciliationEvidence` JSON NULL,
    `receiptReconciledBy` VARCHAR(191) NULL,
    `receiptReconciledAt` DATETIME(3) NULL,
    `manufacturerDecision` TEXT NULL,
    `submittedAt` DATETIME(3) NULL,
    `manufacturerRespondedAt` DATETIME(3) NULL,
    `adminReviewedAt` DATETIME(3) NULL,
    `decidedAt` DATETIME(3) NULL,
    `closedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ManufacturerDamageClaim_requestKey_key`(`requestKey`),
    UNIQUE INDEX `ManufacturerDamageClaim_stockTransferId_key`(`stockTransferId`),
    UNIQUE INDEX `ManufacturerDamageClaim_receiptRequestKey_key`(`receiptRequestKey`),
    UNIQUE INDEX `ManufacturerDamageClaim_receiptReconciliationRequestKey_key`(`receiptReconciliationRequestKey`),
    INDEX `ManufacturerDamageClaim_distributorId_status_createdAt_idx`(`distributorId`, `status`, `createdAt`),
    INDEX `ManufacturerDamageClaim_manufacturerId_status_createdAt_idx`(`manufacturerId`, `status`, `createdAt`),
    INDEX `ManufacturerDamageClaim_customerReturnId_createdAt_idx`(`customerReturnId`, `createdAt`),
    INDEX `ManufacturerDamageClaim_exchangeRequestId_createdAt_idx`(`exchangeRequestId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ManufacturerDamageClaimLine` (
    `id` VARCHAR(191) NOT NULL,
    `claimId` VARCHAR(191) NOT NULL,
    `discrepancyId` VARCHAR(191) NOT NULL,
    `inventorySkuId` VARCHAR(191) NOT NULL,
    `quantity` INTEGER NOT NULL,
    `unitCost` DECIMAL(20,2) NOT NULL,
    `claimAmount` DECIMAL(20,2) NOT NULL,
    `damageType` VARCHAR(64) NOT NULL,
    `evidence` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `ManufacturerDamageClaimLine_discrepancyId_key`(`discrepancyId`),
    INDEX `ManufacturerDamageClaimLine_claimId_idx`(`claimId`),
    INDEX `ManufacturerDamageClaimLine_inventorySkuId_idx`(`inventorySkuId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `ManufacturerDamageClaim`
    ADD CONSTRAINT `ManufacturerDamageClaim_distributorId_fkey`
    FOREIGN KEY (`distributorId`) REFERENCES `Distributor`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `ManufacturerDamageClaim_manufacturerId_fkey`
    FOREIGN KEY (`manufacturerId`) REFERENCES `Manufacturer`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `ManufacturerDamageClaim_customerReturnId_fkey`
    FOREIGN KEY (`customerReturnId`) REFERENCES `CustomerReturn`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `ManufacturerDamageClaim_exchangeRequestId_fkey`
    FOREIGN KEY (`exchangeRequestId`) REFERENCES `OrderExchangeRequest`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `ManufacturerDamageClaim`
    ADD CONSTRAINT `ManufacturerDamageClaim_stockTransferId_fkey`
    FOREIGN KEY (`stockTransferId`) REFERENCES `StockTransfer`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `ManufacturerDamageClaimLine`
    ADD CONSTRAINT `ManufacturerDamageClaimLine_claimId_fkey`
    FOREIGN KEY (`claimId`) REFERENCES `ManufacturerDamageClaim`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT `ManufacturerDamageClaimLine_discrepancyId_fkey`
    FOREIGN KEY (`discrepancyId`) REFERENCES `InventoryDiscrepancy`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `ManufacturerDamageClaimLine_inventorySkuId_fkey`
    FOREIGN KEY (`inventorySkuId`) REFERENCES `InventorySku`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
