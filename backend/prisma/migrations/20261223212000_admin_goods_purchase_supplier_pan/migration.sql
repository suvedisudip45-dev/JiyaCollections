ALTER TABLE `AdminGoodsPurchase`
    ADD COLUMN `supplierPanNumber` VARCHAR(9) NULL,
    ADD COLUMN `invoiceType` VARCHAR(16) NOT NULL DEFAULT 'NO_TAX_BILL';

UPDATE `AdminGoodsPurchase`
SET `invoiceType` = CASE WHEN `vatBill` = true THEN 'VAT' ELSE 'NO_TAX_BILL' END;

CREATE INDEX `AdminGoodsPurchase_supplierPanNumber_invoiceNumber_idx`
    ON `AdminGoodsPurchase` (`supplierPanNumber`, `invoiceNumber`);
