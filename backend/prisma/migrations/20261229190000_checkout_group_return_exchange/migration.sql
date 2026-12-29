CREATE TABLE `CheckoutReturnExchangeRequest` (
    `id` VARCHAR(191) NOT NULL,
    `checkoutGroupId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NULL,
    `requestKey` VARCHAR(128) NOT NULL,
    `requestHash` CHAR(64) NOT NULL,
    `requestType` VARCHAR(16) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`),
    UNIQUE INDEX `CheckoutReturnExchangeRequest_requestKey_key` (`requestKey`),
    INDEX `CheckoutReturnExchangeRequest_checkoutGroupId_createdAt_idx` (`checkoutGroupId`, `createdAt`),
    INDEX `CheckoutReturnExchangeRequest_userId_createdAt_idx` (`userId`, `createdAt`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `CustomerReturn`
    ADD COLUMN `checkoutRequestId` VARCHAR(191) NULL,
    ADD INDEX `CustomerReturn_checkoutRequestId_idx` (`checkoutRequestId`),
    ADD CONSTRAINT `CustomerReturn_checkoutRequestId_fkey`
        FOREIGN KEY (`checkoutRequestId`) REFERENCES `CheckoutReturnExchangeRequest` (`id`)
        ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `OrderExchangeRequest`
    ADD COLUMN `checkoutRequestId` VARCHAR(191) NULL,
    ADD INDEX `OrderExchangeRequest_checkoutRequestId_idx` (`checkoutRequestId`),
    ADD CONSTRAINT `OrderExchangeRequest_checkoutRequestId_fkey`
        FOREIGN KEY (`checkoutRequestId`) REFERENCES `CheckoutReturnExchangeRequest` (`id`)
        ON DELETE RESTRICT ON UPDATE CASCADE;
