ALTER TABLE `DistributorDeliveryChargeNegotiation`
  ADD COLUMN `commissionBasis` VARCHAR(16) NOT NULL DEFAULT 'NET_SALES';

ALTER TABLE `DistributorServiceEarning`
  ADD COLUMN `commissionBasis` VARCHAR(16) NOT NULL DEFAULT 'NET_SALES',
  ADD COLUMN `commissionEligibleAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  ADD COLUMN `costAmount` DECIMAL(20,2) NOT NULL DEFAULT 0,
  ADD COLUMN `commissionRateSnapshot` DECIMAL(20,2) NOT NULL DEFAULT 0;
