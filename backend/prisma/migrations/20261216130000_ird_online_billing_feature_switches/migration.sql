ALTER TABLE `PlatformFeatureConfig`
  ADD COLUMN `irdBillingEnabled` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `irdHubBillingEnabled` BOOLEAN NOT NULL DEFAULT false;
