ALTER TABLE `StockTransferReceiptLine`
  ADD COLUMN `putAwayQuantity` INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN `putAwayConfirmedAt` DATETIME(3) NULL;
