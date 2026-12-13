ALTER TABLE `Distributor`
    ADD COLUMN `hubSaleReturnWindowDays` INTEGER NOT NULL DEFAULT 7;

ALTER TABLE `Order`
    ADD COLUMN `hubSaleReturnWindowDaysSnapshot` INTEGER NULL;

UPDATE `Order`
SET `hubSaleReturnWindowDaysSnapshot` = 7
WHERE `orderType` = 'DIRECT_DISTRIBUTOR'
  AND UPPER(TRIM(COALESCE(`directOrderType`, ''))) = 'HUB_VISIT';
