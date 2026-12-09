ALTER TABLE `OrderExchangeRequest`
  ADD COLUMN `replacementStockRecoveredAt` DATETIME(3) NULL,
  ADD COLUMN `replacementInventorySource` VARCHAR(32) NULL,
  ADD COLUMN `returnItemHoldAt` DATETIME(3) NULL;

ALTER TABLE `StockTransfer`
  ADD COLUMN `exchangeRequestId` VARCHAR(191) NULL,
  ADD INDEX `StockTransfer_exchangeRequestId_transferKind_idx` (`exchangeRequestId`, `transferKind`),
  ADD CONSTRAINT `StockTransfer_exchangeRequestId_fkey`
    FOREIGN KEY (`exchangeRequestId`) REFERENCES `OrderExchangeRequest` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;
