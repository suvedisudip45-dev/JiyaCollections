CREATE TABLE `PurchaseRewardCampaign` (
    `id` VARCHAR(36) NOT NULL,
    `name` VARCHAR(160) NOT NULL,
    `description` TEXT NULL,
    `terms` TEXT NULL,
    `triggerType` VARCHAR(32) NOT NULL,
    `minimumSpend` DECIMAL(20, 2) NOT NULL DEFAULT 0,
    `productIds` JSON NOT NULL,
    `minimumProductQuantity` INTEGER NOT NULL DEFAULT 1,
    `loyaltyTierName` VARCHAR(120) NULL,
    `rewardMode` VARCHAR(16) NOT NULL,
    `winProbabilityBps` INTEGER NULL,
    `rewardTitle` VARCHAR(160) NOT NULL,
    `rewardDescription` TEXT NULL,
    `startsAt` DATETIME(3) NOT NULL,
    `endsAt` DATETIME(3) NOT NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `maxAwards` INTEGER NULL,
    `awardsReserved` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    PRIMARY KEY (`id`),
    INDEX `PurchaseRewardCampaign_isActive_startsAt_endsAt_idx` (`isActive`, `startsAt`, `endsAt`),
    INDEX `PurchaseRewardCampaign_triggerType_isActive_idx` (`triggerType`, `isActive`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `PurchaseRewardOutcome` (
    `id` VARCHAR(36) NOT NULL,
    `campaignId` VARCHAR(36) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `checkoutKey` VARCHAR(191) NOT NULL,
    `customerId` VARCHAR(191) NOT NULL,
    `status` VARCHAR(24) NOT NULL DEFAULT 'PENDING_DELIVERY',
    `isWinner` BOOLEAN NOT NULL,
    `snapshot` JSON NOT NULL,
    `qualifiedAt` DATETIME(3) NOT NULL,
    `resolvedAt` DATETIME(3) NULL,
    `revokedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE INDEX `PurchaseRewardOutcome_campaignId_checkoutKey_key` (`campaignId`, `checkoutKey`),
    INDEX `PurchaseRewardOutcome_customerId_status_createdAt_idx` (`customerId`, `status`, `createdAt`),
    INDEX `PurchaseRewardOutcome_orderId_status_idx` (`orderId`, `status`),
    CONSTRAINT `PurchaseRewardOutcome_campaignId_fkey`
        FOREIGN KEY (`campaignId`) REFERENCES `PurchaseRewardCampaign` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT `PurchaseRewardOutcome_orderId_fkey`
        FOREIGN KEY (`orderId`) REFERENCES `Order` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT `PurchaseRewardOutcome_customerId_fkey`
        FOREIGN KEY (`customerId`) REFERENCES `User` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `PurchaseRewardVoucher` (
    `id` VARCHAR(36) NOT NULL,
    `campaignId` VARCHAR(36) NOT NULL,
    `encryptedCode` JSON NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'AVAILABLE',
    `assignedOutcomeId` VARCHAR(36) NULL,
    `expiresAt` DATETIME(3) NULL,
    `assignedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (`id`),
    UNIQUE INDEX `PurchaseRewardVoucher_fingerprint_key` (`fingerprint`),
    UNIQUE INDEX `PurchaseRewardVoucher_assignedOutcomeId_key` (`assignedOutcomeId`),
    INDEX `PurchaseRewardVoucher_campaignId_status_createdAt_idx` (`campaignId`, `status`, `createdAt`),
    INDEX `PurchaseRewardVoucher_expiresAt_status_idx` (`expiresAt`, `status`),
    CONSTRAINT `PurchaseRewardVoucher_campaignId_fkey`
        FOREIGN KEY (`campaignId`) REFERENCES `PurchaseRewardCampaign` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT `PurchaseRewardVoucher_assignedOutcomeId_fkey`
        FOREIGN KEY (`assignedOutcomeId`) REFERENCES `PurchaseRewardOutcome` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
