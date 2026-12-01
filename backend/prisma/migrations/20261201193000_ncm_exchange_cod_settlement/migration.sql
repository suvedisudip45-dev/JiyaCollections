ALTER TABLE `NcmSettlementBatchItem`
  MODIFY `settlementId` VARCHAR(191) NULL,
  ADD COLUMN `exchangeRequestId` VARCHAR(191) NULL,
  ADD COLUMN `accountingDocumentId` VARCHAR(191) NULL,
  ADD COLUMN `codAmount` DECIMAL(20,2) NULL,
  ADD UNIQUE INDEX `NcmBatchItem_batch_exchange_key` (`batchId`, `exchangeRequestId`),
  ADD INDEX `NcmBatchItem_exchange_idx` (`exchangeRequestId`),
  ADD INDEX `NcmBatchItem_document_idx` (`accountingDocumentId`);

ALTER TABLE `NcmSettlementBatchItem`
  ADD CONSTRAINT `NcmBatchItem_exchange_fkey`
    FOREIGN KEY (`exchangeRequestId`) REFERENCES `OrderExchangeRequest` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `NcmBatchItem_document_fkey`
    FOREIGN KEY (`accountingDocumentId`) REFERENCES `AccountingDocument` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO `Account` (`id`, `accountCode`, `accountName`, `accountType`, `normalBalance`, `parentAccountId`, `description`, `isSystemAccount`, `isActive`, `currentBalance`, `createdAt`, `updatedAt`)
SELECT UUID(), '2186', 'NCM Exchange COD Clearing', 'LIABILITY', 'CREDIT', parent.`id`, 'NCM exchange upgrade COD recognized at replacement delivery and reclassified when exchange accounting completes.', TRUE, TRUE, 0, NOW(3), NOW(3)
FROM `Account` parent
WHERE parent.`accountCode` = '2100'
  AND NOT EXISTS (SELECT 1 FROM `Account` existing WHERE existing.`accountCode` = '2186');
