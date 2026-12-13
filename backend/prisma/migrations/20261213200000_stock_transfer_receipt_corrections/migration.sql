ALTER TABLE `StockTransferReceipt`
  ADD COLUMN `correctionOfId` VARCHAR(191) NULL,
  ADD COLUMN `correctionReason` TEXT NULL,
  ADD COLUMN `correctionEvidence` JSON NULL,
  ADD COLUMN `correctedBy` VARCHAR(191) NULL,
  ADD COLUMN `correctedAt` DATETIME(3) NULL,
  ADD INDEX `StockTransferReceipt_correctionOfId_idx`(`correctionOfId`);

ALTER TABLE `StockTransferReceipt`
  ADD CONSTRAINT `StockTransferReceipt_correctionOfId_fkey`
  FOREIGN KEY (`correctionOfId`) REFERENCES `StockTransferReceipt`(`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;
