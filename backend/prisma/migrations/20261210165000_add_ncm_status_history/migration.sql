CREATE TABLE `NcmStatusHistory` (
    `id` VARCHAR(191) NOT NULL,
    `eventKey` VARCHAR(191) NOT NULL,
    `ncmOrderId` INTEGER NOT NULL,
    `contextType` VARCHAR(32) NOT NULL,
    `leg` VARCHAR(32) NOT NULL,
    `source` VARCHAR(32) NOT NULL,
    `status` VARCHAR(191) NULL,
    `event` VARCHAR(191) NULL,
    `occurredAt` DATETIME(3) NULL,
    `rawJson` JSON NOT NULL,
    `customerReturnId` VARCHAR(191) NULL,
    `exchangeRequestId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `NcmStatusHistory_eventKey_key`(`eventKey`),
    INDEX `NcmStatusHistory_ncmOrderId_occurredAt_idx`(`ncmOrderId`, `occurredAt`),
    INDEX `NcmStatusHistory_customerReturnId_occurredAt_idx`(`customerReturnId`, `occurredAt`),
    INDEX `NcmStatusHistory_exchangeRequestId_occurredAt_idx`(`exchangeRequestId`, `occurredAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `NcmStatusHistory`
    ADD CONSTRAINT `NcmStatusHistory_customerReturnId_fkey`
    FOREIGN KEY (`customerReturnId`) REFERENCES `CustomerReturn`(`id`)
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `NcmStatusHistory`
    ADD CONSTRAINT `NcmStatusHistory_exchangeRequestId_fkey`
    FOREIGN KEY (`exchangeRequestId`) REFERENCES `OrderExchangeRequest`(`id`)
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE `OrderExchangeRequest`
    ADD COLUMN `ncmChargeSource` VARCHAR(32) NULL;
