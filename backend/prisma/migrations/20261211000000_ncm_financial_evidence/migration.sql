ALTER TABLE `OrderExchangeRequest`
    ADD COLUMN `ncmPaymentStatus` VARCHAR(64) NULL;

ALTER TABLE `NcmSettlementBatch`
    ADD COLUMN `evidenceUrl` TEXT NULL;
