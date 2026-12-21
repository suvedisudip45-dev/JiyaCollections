DROP INDEX `OrderAdminPaymentReceipt_orderId_key` ON `OrderAdminPaymentReceipt`;

DROP INDEX `OrderAdminPaymentReceipt_applicationJournalEntryId_key` ON `OrderAdminPaymentReceipt`;

ALTER TABLE `OrderAdminPaymentReceipt`
    ADD COLUMN `receiptType` VARCHAR(24) NOT NULL DEFAULT 'PREPAYMENT';

UPDATE `OrderAdminPaymentReceipt` AS receipt
JOIN `CashTransaction` AS cash
    ON cash.`id` = receipt.`cashTransactionId`
SET receipt.`receiptType` = 'COD_RECEIPT'
WHERE cash.`idempotencyKey` LIKE 'ORDER_ADMIN_COD_RECEIPT:%';

CREATE INDEX `OrderAdminPaymentReceipt_orderId_receivedAt_idx`
    ON `OrderAdminPaymentReceipt`(`orderId`, `receivedAt`);
