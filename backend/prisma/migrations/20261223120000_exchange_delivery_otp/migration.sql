ALTER TABLE `DeliveryOtpChallenge`
    ADD COLUMN `exchangeRequestId` VARCHAR(191) NULL,
    ADD COLUMN `activeExchangeKey` VARCHAR(191) NULL,
    ADD UNIQUE INDEX `DeliveryOtpChallenge_activeExchangeKey_key`(`activeExchangeKey`),
    ADD INDEX `DeliveryOtpChallenge_exchangeRequestId_status_createdAt_idx`(`exchangeRequestId`, `status`, `createdAt`),
    ADD CONSTRAINT `DeliveryOtpChallenge_exchangeRequestId_fkey`
        FOREIGN KEY (`exchangeRequestId`) REFERENCES `OrderExchangeRequest`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
