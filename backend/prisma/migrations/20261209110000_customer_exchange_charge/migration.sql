ALTER TABLE `OrderExchangeRequest`
  ADD COLUMN `customerExchangeCharge` DECIMAL(20, 2) NOT NULL DEFAULT 0;
