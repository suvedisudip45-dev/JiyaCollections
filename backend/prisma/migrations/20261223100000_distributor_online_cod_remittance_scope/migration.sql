ALTER TABLE `DistributorRemittanceBatch`
    ADD COLUMN `settlementScope` VARCHAR(24) NOT NULL DEFAULT 'ALL_RECEIVABLES';
