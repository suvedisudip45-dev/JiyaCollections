ALTER TABLE `CustomerReturn`
  ADD COLUMN `distributorReceivedAt` DATETIME(3) NULL;

ALTER TABLE `StockTransfer`
  ADD COLUMN `customerReturnId` VARCHAR(191) NULL,
  ADD UNIQUE INDEX `StockTransfer_customerReturnId_key` (`customerReturnId`),
  ADD CONSTRAINT `StockTransfer_customerReturnId_fkey`
    FOREIGN KEY (`customerReturnId`) REFERENCES `CustomerReturn` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
