ALTER TABLE `CustomerReturn`
  ADD COLUMN `sourceExchangeRequestId` VARCHAR(191) NULL,
  ADD UNIQUE INDEX `CustomerReturn_sourceExchangeRequestId_key` (`sourceExchangeRequestId`),
  ADD CONSTRAINT `CustomerReturn_sourceExchangeRequestId_fkey`
    FOREIGN KEY (`sourceExchangeRequestId`) REFERENCES `OrderExchangeRequest` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;
