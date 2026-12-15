ALTER TABLE `CustomerReturn`
  ADD COLUMN `ncmReturnPickupOrderId` INTEGER NULL,
  ADD COLUMN `ncmReturnDropoffOrderId` INTEGER NULL,
  ADD COLUMN `ncmReturnPickupCodCharge` DECIMAL(20, 2) NULL,
  ADD COLUMN `ncmReturnDropoffCodCharge` DECIMAL(20, 2) NULL;
