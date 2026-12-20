ALTER TABLE `MarketingBenefit`
  ADD COLUMN `rewardValidityDays` INTEGER NULL;

ALTER TABLE `MarketingBenefitRedemption`
  ADD COLUMN `rewardExpiresAt` DATETIME(3) NULL;

CREATE INDEX `MBR_customer_status_expiry_idx`
  ON `MarketingBenefitRedemption` (`customerId`, `status`, `rewardExpiresAt`);
