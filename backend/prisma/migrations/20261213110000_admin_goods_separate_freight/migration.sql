CREATE TABLE `AdminGoodsInboundFreightBill` (
  `id` VARCHAR(191) NOT NULL,
  `purchaseId` VARCHAR(191) NOT NULL,
  `idempotencyKey` VARCHAR(191) NOT NULL,
  `idempotencyRequestHash` VARCHAR(64) NOT NULL,
  `carrierName` VARCHAR(191) NOT NULL,
  `supplierVatNumber` VARCHAR(9) NULL,
  `invoiceNumber` VARCHAR(191) NOT NULL,
  `invoiceEvidenceUrl` VARCHAR(5000) NOT NULL,
  `billDate` DATETIME(3) NOT NULL,
  `vatBill` BOOLEAN NOT NULL DEFAULT false,
  `freightAmount` DECIMAL(20,2) NOT NULL,
  `vatAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `vatRate` DECIMAL(5,2) NOT NULL DEFAULT 0,
  `grossAmount` DECIMAL(20,2) NOT NULL,
  `paidAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `payableAmount` DECIMAL(20,2) NOT NULL,
  `consumedFreightAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `inventoryFreightAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `consumedVatAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `inventoryVatAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  `paidFromAccountId` VARCHAR(191) NULL,
  `vatStatus` VARCHAR(24) NOT NULL DEFAULT 'PENDING_REVIEW',
  `vatReviewedAt` DATETIME(3) NULL,
  `vatReviewedBy` VARCHAR(191) NULL,
  `vatReviewReason` TEXT NULL,
  `vatJournalEntryId` VARCHAR(191) NULL,
  `journalEntryId` VARCHAR(191) NULL,
  `payableId` VARCHAR(191) NULL,
  `createdBy` VARCHAR(191) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `AdminGoodsInboundFreightBill_idempotencyKey_key`(`idempotencyKey`),
  INDEX `AdminGoodsInboundFreightBill_purchaseId_billDate_idx`(`purchaseId`, `billDate`),
  INDEX `AdminGoodsInboundFreightBill_supplierVatNumber_invoiceNumber_idx`(`supplierVatNumber`, `invoiceNumber`),
  INDEX `AdminGoodsInboundFreightBill_vatStatus_createdAt_idx`(`vatStatus`, `createdAt`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AdminGoodsInboundFreightBill`
  ADD CONSTRAINT `AdminGoodsInboundFreightBill_purchaseId_fkey`
  FOREIGN KEY (`purchaseId`) REFERENCES `AdminGoodsPurchase`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `AdminGoodsInboundFreightBill_paidFromAccountId_fkey`
  FOREIGN KEY (`paidFromAccountId`) REFERENCES `FinancialAccount`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
