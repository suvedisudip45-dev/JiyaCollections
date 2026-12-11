ALTER TABLE `ManufacturerDamageClaim`
  ADD COLUMN `replacementStockTransferId` VARCHAR(191) NULL,
  ADD UNIQUE INDEX `ManufacturerDamageClaim_replacementStockTransferId_key`(`replacementStockTransferId`);

ALTER TABLE `ManufacturerDamageClaim`
  ADD CONSTRAINT `ManufacturerDamageClaim_replacementStockTransferId_fkey`
  FOREIGN KEY (`replacementStockTransferId`) REFERENCES `StockTransfer`(`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;
