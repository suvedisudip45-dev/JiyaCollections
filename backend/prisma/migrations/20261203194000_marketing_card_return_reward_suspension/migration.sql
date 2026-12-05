ALTER TABLE `MarketingBenefitRedemption`
    ADD COLUMN `suspendedFromStatus` VARCHAR(24) NULL,
    ADD COLUMN `suspendedAt` DATETIME(3) NULL,
    ADD COLUMN `suspensionReason` VARCHAR(64) NULL,
    ADD COLUMN `suspendedForReturnId` VARCHAR(191) NULL;
