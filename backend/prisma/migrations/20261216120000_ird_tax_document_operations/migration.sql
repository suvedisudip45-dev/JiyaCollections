ALTER TABLE `OrderAssignment`
    ADD COLUMN `billMedium` VARCHAR(24) NOT NULL DEFAULT 'NOT_SELECTED';

UPDATE `OrderAssignment`
SET `billMedium` = 'PHYSICAL'
WHERE `paperBillStatus` IN ('ISSUED', 'VOIDED', 'CREDITED', 'PARTIALLY_CREDITED')
  AND `paperBillNumber` IS NOT NULL;

UPDATE `OrderAssignment`
SET `billMedium` = 'LEGACY_NO_PHYSICAL'
WHERE `paperBillStatus` = 'NO_PHYSICAL_COPY';

ALTER TABLE `SalesInvoice`
    ADD COLUMN `billMedium` VARCHAR(24) NOT NULL DEFAULT 'NOT_SELECTED';

UPDATE `SalesInvoice`
SET `billMedium` = CASE
    WHEN `invoiceNumber` IS NOT NULL
      OR `status` IN ('PAPER_ISSUED', 'PAPER_BILL_TYPE_MISMATCH', 'CREDITED', 'PARTIALLY_CREDITED')
      THEN 'PHYSICAL'
    WHEN `status` = 'INTERNAL_ONLY'
      THEN 'NONE'
    WHEN `status` = 'NO_PHYSICAL_COPY'
      THEN 'LEGACY_NO_PHYSICAL'
    ELSE 'NOT_SELECTED'
END;

CREATE TABLE `TaxDocumentOperation` (
    `id` VARCHAR(191) NOT NULL,
    `salesInvoiceId` VARCHAR(191) NOT NULL,
    `salesInvoiceAdjustmentId` VARCHAR(191) NULL,
    `operationType` VARCHAR(24) NOT NULL,
    `billMedium` VARCHAR(24) NOT NULL,
    `provider` VARCHAR(100) NOT NULL,
    `idempotencyKey` VARCHAR(191) NOT NULL,
    `status` VARCHAR(32) NOT NULL DEFAULT 'NOT_CONFIGURED',
    `attemptCount` INTEGER NOT NULL DEFAULT 0,
    `providerReference` VARCHAR(191) NULL,
    `providerDocumentNumber` VARCHAR(191) NULL,
    `responseCode` VARCHAR(100) NULL,
    `responseMessage` TEXT NULL,
    `nextAttemptAt` DATETIME(3) NULL,
    `lastAttemptAt` DATETIME(3) NULL,
    `completedAt` DATETIME(3) NULL,
    `createdBy` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    UNIQUE INDEX `TaxDocumentOperation_idempotencyKey_key` (`idempotencyKey`),
    INDEX `TaxDocumentOperation_status_nextAttemptAt_idx` (`status`, `nextAttemptAt`),
    INDEX `TaxDocumentOperation_salesInvoiceId_operationType_createdAt_idx` (`salesInvoiceId`, `operationType`, `createdAt`),
    INDEX `TaxDocumentOperation_salesInvoiceAdjustmentId_createdAt_idx` (`salesInvoiceAdjustmentId`, `createdAt`),
    PRIMARY KEY (`id`),
    CONSTRAINT `TaxDocumentOperation_salesInvoiceId_fkey`
      FOREIGN KEY (`salesInvoiceId`) REFERENCES `SalesInvoice` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT `TaxDocumentOperation_salesInvoiceAdjustmentId_fkey`
      FOREIGN KEY (`salesInvoiceAdjustmentId`) REFERENCES `SalesInvoiceAdjustment` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `TaxDocumentOperationAttempt` (
    `id` VARCHAR(191) NOT NULL,
    `operationId` VARCHAR(191) NOT NULL,
    `attemptNumber` INTEGER NOT NULL,
    `status` VARCHAR(24) NOT NULL,
    `requestHash` CHAR(64) NULL,
    `providerReference` VARCHAR(191) NULL,
    `providerDocumentNumber` VARCHAR(191) NULL,
    `responseCode` VARCHAR(100) NULL,
    `responseMessage` TEXT NULL,
    `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `completedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE INDEX `TaxDocumentOperationAttempt_operationId_attemptNumber_key` (`operationId`, `attemptNumber`),
    INDEX `TaxDocumentOperationAttempt_status_startedAt_idx` (`status`, `startedAt`),
    PRIMARY KEY (`id`),
    CONSTRAINT `TaxDocumentOperationAttempt_operationId_fkey`
      FOREIGN KEY (`operationId`) REFERENCES `TaxDocumentOperation` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO `TaxDocumentOperation` (
    `id`, `salesInvoiceId`, `operationType`, `billMedium`, `provider`,
    `idempotencyKey`, `status`, `createdAt`, `updatedAt`
)
SELECT
    UUID(), `id`, 'ISSUE', `billMedium`, 'IRD',
    CONCAT('IRD:ISSUE:', `id`), 'NOT_CONFIGURED', CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM `SalesInvoice`
WHERE `billMedium` IN ('PHYSICAL', 'ELECTRONIC')
  AND `documentType` IN ('VAT_TAX_INVOICE', 'PAN_BILL');

INSERT INTO `TaxDocumentOperation` (
    `id`, `salesInvoiceId`, `salesInvoiceAdjustmentId`, `operationType`,
    `billMedium`, `provider`, `idempotencyKey`, `status`, `createdAt`, `updatedAt`
)
SELECT
    UUID(), adjustment.`salesInvoiceId`, adjustment.`id`, 'REVERSAL',
    invoice.`billMedium`, 'IRD', CONCAT('IRD:REVERSAL:', adjustment.`id`),
    'NOT_CONFIGURED', CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM `SalesInvoiceAdjustment` AS adjustment
JOIN `SalesInvoice` AS invoice ON invoice.`id` = adjustment.`salesInvoiceId`
WHERE adjustment.`status` = 'CREDIT_NOTE_REQUIRED'
  AND adjustment.`adjustmentType` IN ('CREDIT_NOTE', 'DEBIT_NOTE')
  AND invoice.`billMedium` IN ('PHYSICAL', 'ELECTRONIC')
  AND invoice.`documentType` IN ('VAT_TAX_INVOICE', 'PAN_BILL');

UPDATE `SalesInvoice`
SET `providerStatus` = 'NOT_CONFIGURED'
WHERE `billMedium` IN ('PHYSICAL', 'ELECTRONIC')
  AND `documentType` IN ('VAT_TAX_INVOICE', 'PAN_BILL')
  AND `providerStatus` = 'NOT_SUBMITTED';
