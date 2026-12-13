ALTER TABLE `SalesInvoice`
    DROP INDEX `SalesInvoice_orderId_key`,
    ADD COLUMN `fulfillmentAttemptId` VARCHAR(191) NULL,
    ADD COLUMN `idempotencyKey` VARCHAR(191) NULL,
    ADD UNIQUE INDEX `SalesInvoice_fulfillmentAttemptId_key`(`fulfillmentAttemptId`),
    ADD INDEX `SalesInvoice_orderId_createdAt_idx`(`orderId`, `createdAt`);

UPDATE `SalesInvoice`
SET `idempotencyKey` = CASE
    WHEN `fulfillmentAttemptId` IS NULL THEN CONCAT('SALES_INVOICE_ORDER:', `orderId`)
    ELSE CONCAT('SALES_INVOICE_ATTEMPT:', `fulfillmentAttemptId`)
END;

ALTER TABLE `SalesInvoice`
    MODIFY COLUMN `idempotencyKey` VARCHAR(191) NOT NULL,
    ADD UNIQUE INDEX `SalesInvoice_idempotencyKey_key`(`idempotencyKey`);

ALTER TABLE `DistributorCashEvent`
    ADD COLUMN `deliveryFulfillmentAttemptId` VARCHAR(191) NULL,
    ADD UNIQUE INDEX `DistributorCashEvent_deliveryFulfillmentAttemptId_key`(`deliveryFulfillmentAttemptId`);

CREATE TABLE `DistributorDeliveryFulfillmentAttempt` (
    `id` VARCHAR(191) NOT NULL,
    `assignmentId` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `attemptNumber` INTEGER NOT NULL,
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `requestHash` CHAR(64) NOT NULL,
    `outcome` VARCHAR(16) NOT NULL,
    `deliveredItems` JSON NOT NULL,
    `accountingItems` JSON NOT NULL,
    `deliveredQuantity` INTEGER NOT NULL,
    `merchandiseAmount` DECIMAL(20,2) NOT NULL,
    `deliveryFeeAmount` DECIMAL(20,2) NOT NULL,
    `totalAmount` DECIMAL(20,2) NOT NULL,
    `collectionAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
    `collectionPaymentMethod` VARCHAR(32) NULL,
    `effectiveAt` DATETIME(3) NOT NULL,
    `actorAccountId` VARCHAR(191) NULL,
    `notes` TEXT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `DistributorDeliveryFulfillmentAttempt_idempotencyKey_key`(`idempotencyKey`),
    UNIQUE INDEX `DDAssignment_attemptNo_key`(`assignmentId`, `attemptNumber`),
    INDEX `DistributorDeliveryFulfillmentAttempt_orderId_effectiveAt_idx`(`orderId`, `effectiveAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `DistributorDeliveryFulfillmentAttempt`
    ADD CONSTRAINT `DistributorDeliveryFulfillmentAttempt_assignmentId_fkey`
        FOREIGN KEY (`assignmentId`) REFERENCES `OrderAssignment`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `DistributorDeliveryFulfillmentAttempt_orderId_fkey`
        FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `SalesInvoice`
    ADD CONSTRAINT `SalesInvoice_fulfillmentAttemptId_fkey`
        FOREIGN KEY (`fulfillmentAttemptId`) REFERENCES `DistributorDeliveryFulfillmentAttempt`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `DistributorCashEvent`
    ADD CONSTRAINT `DistributorCashEvent_deliveryFulfillmentAttemptId_fkey`
        FOREIGN KEY (`deliveryFulfillmentAttemptId`) REFERENCES `DistributorDeliveryFulfillmentAttempt`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `DeliveryOtpChallenge`
    ADD COLUMN `deliveryAttemptRequestHash` CHAR(64) NULL;
