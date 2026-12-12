ALTER TABLE `AdminGoodsPurchase`
  ADD COLUMN `landedCostAmount` DECIMAL(20, 2) NOT NULL DEFAULT 0;

ALTER TABLE `AdminGoodsPurchaseLine`
  ADD COLUMN `landedCostAmount` DECIMAL(20, 2) NOT NULL DEFAULT 0;
