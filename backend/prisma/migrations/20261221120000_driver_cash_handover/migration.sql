CREATE TABLE `DeliveryCashHandover` (
    `id` VARCHAR(191) NOT NULL,
    `distributorId` VARCHAR(191) NOT NULL,
    `driverId` VARCHAR(191) NOT NULL,
    `correctionOfId` VARCHAR(191) NULL,
    `correctionDirection` VARCHAR(16) NULL,
    `expectedAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
    `submittedAmount` DECIMAL(20,2) NOT NULL,
    `confirmedAmount` DECIMAL(20,2) NULL,
    `discrepancyAmount` DECIMAL(20,2) NULL,
    `status` VARCHAR(24) NOT NULL DEFAULT 'PENDING_VERIFICATION',
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `evidenceReference` TEXT NULL,
    `reason` TEXT NULL,
    `submittedByAccountId` VARCHAR(191) NULL,
    `verifiedByAccountId` VARCHAR(191) NULL,
    `verifiedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `DeliveryCashHandover_idempotencyKey_key`(`idempotencyKey`),
    INDEX `DeliveryCashHandover_distributorId_status_createdAt_idx`(`distributorId`, `status`, `createdAt`),
    INDEX `DeliveryCashHandover_driverId_status_createdAt_idx`(`driverId`, `status`, `createdAt`),
    INDEX `DeliveryCashHandover_correctionOfId_status_idx`(`correctionOfId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `DeliveryCashHandover`
    ADD CONSTRAINT `DeliveryCashHandover_distributorId_fkey`
        FOREIGN KEY (`distributorId`) REFERENCES `Distributor`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `DeliveryCashHandover_driverId_fkey`
        FOREIGN KEY (`driverId`) REFERENCES `DeliveryDriver`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `DeliveryCashHandover_correctionOfId_fkey`
        FOREIGN KEY (`correctionOfId`) REFERENCES `DeliveryCashHandover`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE `DeliveryCashHandoverAllocation` (
    `id` VARCHAR(191) NOT NULL,
    `handoverId` VARCHAR(191) NOT NULL,
    `collectionEventId` VARCHAR(191) NOT NULL,
    `expectedAmount` DECIMAL(20,2) NOT NULL,
    `confirmedAmount` DECIMAL(20,2) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `DeliveryCashHandoverAllocation_handoverId_collectionEventId_key`(`handoverId`, `collectionEventId`),
    INDEX `DeliveryCashHandoverAllocation_collectionEventId_createdAt_idx`(`collectionEventId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `DeliveryCashHandoverAllocation`
    ADD CONSTRAINT `DeliveryCashHandoverAllocation_handoverId_fkey`
        FOREIGN KEY (`handoverId`) REFERENCES `DeliveryCashHandover`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `DeliveryCashHandoverAllocation_collectionEventId_fkey`
        FOREIGN KEY (`collectionEventId`) REFERENCES `DistributorCashEvent`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
