CREATE TABLE `AdminGiftPurchase` (
    `id` VARCHAR(191) NOT NULL,
    `idempotencyKey` VARCHAR(191) NULL,
    `idempotencyRequestHash` VARCHAR(64) NULL,
    `supplierName` VARCHAR(191) NOT NULL,
    `supplierVatNumber` VARCHAR(9) NULL,
    `invoiceNumber` VARCHAR(191) NULL,
    `invoiceEvidenceUrl` VARCHAR(5000) NULL,
    `purchaseDate` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `vatBill` BOOLEAN NOT NULL DEFAULT false,
    `vatAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
    `vatRate` DECIMAL(5,2) NULL,
    `grossAmount` DECIMAL(20,2) NOT NULL,
    `landedCostAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
    `paidAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
    `payableAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
    `vatStatus` VARCHAR(24) NOT NULL DEFAULT 'NOT_CLAIMED',
    `vatReviewedAt` DATETIME(3) NULL,
    `vatReviewedBy` VARCHAR(191) NULL,
    `vatReviewReason` TEXT NULL,
    `vatJournalEntryId` VARCHAR(191) NULL,
    `journalEntryId` VARCHAR(191) NULL,
    `payableId` VARCHAR(191) NULL,
    `paidFromAccountId` VARCHAR(191) NULL,
    `createdBy` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `AdminGiftPurchase_idempotencyKey_key`(`idempotencyKey`),
    INDEX `AdminGiftPurchase_purchaseDate_idx`(`purchaseDate`),
    INDEX `AdminGiftPurchase_vatStatus_createdAt_idx`(`vatStatus`, `createdAt`),
    INDEX `AdminGiftPurchase_supplierVatNumber_invoiceNumber_idx`(`supplierVatNumber`, `invoiceNumber`),
    INDEX `AdminGiftPurchase_paidFromAccountId_idx`(`paidFromAccountId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `AdminGiftPurchaseLine` (
    `id` VARCHAR(191) NOT NULL,
    `purchaseId` VARCHAR(191) NOT NULL,
    `giftId` VARCHAR(191) NOT NULL,
    `quantity` INTEGER NOT NULL,
    `quantityAvailable` INTEGER NOT NULL,
    `grossAmount` DECIMAL(20,2) NOT NULL,
    `vatAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
    `landedCostAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
    `unitCost` DECIMAL(20,8) NOT NULL,
    `expiryDate` DATE NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `AdminGiftPurchaseLine_purchaseId_giftId_key`(`purchaseId`, `giftId`),
    INDEX `AdminGiftPurchaseLine_giftId_expiryDate_createdAt_idx`(`giftId`, `expiryDate`, `createdAt`),
    INDEX `AdminGiftPurchaseLine_purchaseId_idx`(`purchaseId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `AdminGiftMovementLog` (
    `id` VARCHAR(191) NOT NULL,
    `purchaseLineId` VARCHAR(191) NOT NULL,
    `giftId` VARCHAR(191) NOT NULL,
    `movementType` VARCHAR(32) NOT NULL,
    `quantity` INTEGER NOT NULL,
    `referenceId` VARCHAR(191) NULL,
    `notes` TEXT NULL,
    `actorId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AdminGiftMovementLog_purchaseLineId_createdAt_idx`(`purchaseLineId`, `createdAt`),
    INDEX `AdminGiftMovementLog_giftId_createdAt_idx`(`giftId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `GiftInventoryWriteOff` (
    `id` VARCHAR(191) NOT NULL,
    `giftId` VARCHAR(191) NOT NULL,
    `adminGiftPurchaseLineId` VARCHAR(191) NULL,
    `distributorGiftInventoryId` VARCHAR(191) NULL,
    `writeOffType` VARCHAR(24) NOT NULL,
    `quantity` INTEGER NOT NULL,
    `unitCost` DECIMAL(20,8) NOT NULL,
    `amount` DECIMAL(20,2) NOT NULL,
    `evidenceReference` VARCHAR(500) NOT NULL,
    `reason` TEXT NOT NULL,
    `journalEntryId` VARCHAR(191) NULL,
    `approvedBy` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `GiftInventoryWriteOff_giftId_createdAt_idx`(`giftId`, `createdAt`),
    INDEX `GiftInventoryWriteOff_adminGiftPurchaseLineId_createdAt_idx`(`adminGiftPurchaseLineId`, `createdAt`),
    INDEX `GiftInventoryWriteOff_distributorGiftInventoryId_createdAt_idx`(`distributorGiftInventoryId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `DistributorGiftInventory`
    ADD COLUMN `quantityMissing` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `quantityDamaged` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `quantityExpired` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `adminGiftPurchaseLineId` VARCHAR(191) NULL,
    ADD INDEX `DistributorGiftInventory_adminGiftPurchaseLineId_status_idx`(`adminGiftPurchaseLineId`, `status`);

ALTER TABLE `AdminGiftPurchase`
    ADD CONSTRAINT `AdminGiftPurchase_paidFromAccountId_fkey`
    FOREIGN KEY (`paidFromAccountId`) REFERENCES `FinancialAccount`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `AdminGiftPurchaseLine`
    ADD CONSTRAINT `AdminGiftPurchaseLine_purchaseId_fkey`
    FOREIGN KEY (`purchaseId`) REFERENCES `AdminGiftPurchase`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `AdminGiftPurchaseLine_giftId_fkey`
    FOREIGN KEY (`giftId`) REFERENCES `GiftCatalog`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `AdminGiftMovementLog`
    ADD CONSTRAINT `AdminGiftMovementLog_purchaseLineId_fkey`
    FOREIGN KEY (`purchaseLineId`) REFERENCES `AdminGiftPurchaseLine`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `AdminGiftMovementLog_giftId_fkey`
    FOREIGN KEY (`giftId`) REFERENCES `GiftCatalog`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `GiftInventoryWriteOff`
    ADD CONSTRAINT `GiftInventoryWriteOff_giftId_fkey`
    FOREIGN KEY (`giftId`) REFERENCES `GiftCatalog`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `GiftInventoryWriteOff_adminGiftPurchaseLineId_fkey`
    FOREIGN KEY (`adminGiftPurchaseLineId`) REFERENCES `AdminGiftPurchaseLine`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `GiftInventoryWriteOff_distributorGiftInventoryId_fkey`
    FOREIGN KEY (`distributorGiftInventoryId`) REFERENCES `DistributorGiftInventory`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `DistributorGiftInventory`
    ADD CONSTRAINT `DistributorGiftInventory_adminGiftPurchaseLineId_fkey`
    FOREIGN KEY (`adminGiftPurchaseLineId`) REFERENCES `AdminGiftPurchaseLine`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
