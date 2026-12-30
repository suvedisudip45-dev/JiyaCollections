ALTER TABLE `AuthAccount`
  MODIFY `email` VARCHAR(512) NOT NULL,
  MODIFY `phone` VARCHAR(512) NULL,
  ADD COLUMN `emailBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `phoneBlindIndex` VARCHAR(43) NULL,
  ADD UNIQUE INDEX `AuthAccount_emailBlindIndex_key` (`emailBlindIndex`),
  ADD UNIQUE INDEX `AuthAccount_phoneBlindIndex_key` (`phoneBlindIndex`);

ALTER TABLE `User`
  MODIFY `firstName` VARCHAR(512) NULL DEFAULT '',
  MODIFY `lastName` VARCHAR(512) NULL DEFAULT '',
  MODIFY `name` VARCHAR(512) NOT NULL,
  MODIFY `email` VARCHAR(512) NOT NULL,
  MODIFY `phone` VARCHAR(512) NULL DEFAULT '',
  MODIFY `socialCustomerPhone` VARCHAR(512) NULL DEFAULT '',
  ADD COLUMN `firstNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `lastNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `nameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `emailBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `phoneBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `socialCustomerPhoneBlindIndex` VARCHAR(43) NULL,
  ADD UNIQUE INDEX `User_emailBlindIndex_key` (`emailBlindIndex`),
  ADD INDEX `User_phoneBlindIndex_idx` (`phoneBlindIndex`);

ALTER TABLE `Admin`
  MODIFY `displayName` VARCHAR(512) NOT NULL DEFAULT '',
  MODIFY `firstName` VARCHAR(512) NULL,
  MODIFY `lastName` VARCHAR(512) NULL,
  MODIFY `email` VARCHAR(512) NOT NULL,
  MODIFY `phone` VARCHAR(512) NULL,
  ADD COLUMN `displayNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `firstNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `lastNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `emailBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `phoneBlindIndex` VARCHAR(43) NULL,
  ADD UNIQUE INDEX `Admin_emailBlindIndex_key` (`emailBlindIndex`);

ALTER TABLE `Manufacturer`
  MODIFY `name` VARCHAR(512) NOT NULL,
  MODIFY `email` VARCHAR(512) NOT NULL,
  MODIFY `phone` VARCHAR(512) NOT NULL,
  MODIFY `pickupContactName` VARCHAR(512) NULL DEFAULT '',
  MODIFY `pickupContactPhone` VARCHAR(512) NULL DEFAULT '',
  ADD COLUMN `nameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `emailBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `phoneBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `pickupContactNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `pickupContactPhoneBlindIndex` VARCHAR(43) NULL,
  ADD UNIQUE INDEX `Manufacturer_emailBlindIndex_key` (`emailBlindIndex`),
  ADD INDEX `Manufacturer_phoneBlindIndex_idx` (`phoneBlindIndex`);

ALTER TABLE `Distributor`
  MODIFY `name` VARCHAR(512) NOT NULL,
  MODIFY `phone` VARCHAR(512) NULL,
  MODIFY `street` VARCHAR(512) NULL,
  MODIFY `landmark` VARCHAR(512) NULL,
  MODIFY `pickupContactName` VARCHAR(512) NULL DEFAULT '',
  MODIFY `pickupContactPhone` VARCHAR(512) NULL DEFAULT '',
  ADD COLUMN `nameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `phoneBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `pickupContactNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `pickupContactPhoneBlindIndex` VARCHAR(43) NULL,
  ADD INDEX `Distributor_phoneBlindIndex_idx` (`phoneBlindIndex`);

ALTER TABLE `DeliveryDriver`
  MODIFY `name` VARCHAR(512) NOT NULL,
  MODIFY `phone` VARCHAR(512) NOT NULL,
  MODIFY `licenseNumber` VARCHAR(512) NULL,
  MODIFY `vehicleRegistration` VARCHAR(512) NULL,
  ADD COLUMN `nameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `phoneBlindIndex` VARCHAR(43) NULL,
  ADD INDEX `DeliveryDriver_phoneBlindIndex_idx` (`phoneBlindIndex`);

ALTER TABLE `MarketingPartner`
  MODIFY `name` VARCHAR(512) NOT NULL,
  MODIFY `email` VARCHAR(512) NULL,
  MODIFY `contactPhone` VARCHAR(512) NULL,
  ADD COLUMN `nameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `emailBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `contactPhoneBlindIndex` VARCHAR(43) NULL,
  ADD UNIQUE INDEX `MarketingPartner_emailBlindIndex_key` (`emailBlindIndex`);

ALTER TABLE `OtpChallenge`
  MODIFY `destination` VARCHAR(512) NOT NULL,
  ADD COLUMN `destinationBlindIndex` VARCHAR(43) NULL,
  DROP INDEX `OtpChallenge_destination_purpose_isInvalidated_idx`,
  ADD INDEX `OtpChallenge_destinationBlindIndex_purpose_isInvalidated_idx` (`destinationBlindIndex`, `purpose`, `isInvalidated`);

ALTER TABLE `AuthAuditLog`
  MODIFY `identifier` VARCHAR(512) NOT NULL,
  ADD COLUMN `identifierBlindIndex` VARCHAR(43) NULL,
  DROP INDEX `AuthAuditLog_identifier_createdAt_idx`,
  ADD INDEX `AuthAuditLog_identifierBlindIndex_createdAt_idx` (`identifierBlindIndex`, `createdAt`);

ALTER TABLE `Notification`
  MODIFY `recipientName` VARCHAR(512) NULL,
  MODIFY `recipientAddress` VARCHAR(512) NOT NULL;

ALTER TABLE `StorefrontContentConfig`
  MODIFY `contactPhone` VARCHAR(512) NOT NULL DEFAULT '',
  MODIFY `contactEmail` VARCHAR(512) NOT NULL DEFAULT '';

ALTER TABLE `PartnerEquity`
  MODIFY `partnerName` VARCHAR(512) NOT NULL,
  MODIFY `email` VARCHAR(512) NOT NULL,
  MODIFY `phone` VARCHAR(512) NULL DEFAULT '',
  ADD COLUMN `partnerNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `emailBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `phoneBlindIndex` VARCHAR(43) NULL,
  ADD UNIQUE INDEX `PartnerEquity_emailBlindIndex_key` (`emailBlindIndex`);

ALTER TABLE `InvestorLiability`
  MODIFY `investorName` VARCHAR(512) NOT NULL,
  MODIFY `contactPhone` VARCHAR(512) NULL DEFAULT '',
  MODIFY `contactEmail` VARCHAR(512) NULL DEFAULT '',
  ADD COLUMN `investorNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `contactPhoneBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `contactEmailBlindIndex` VARCHAR(43) NULL;

ALTER TABLE `CustomerReturn`
  MODIFY `customerName` VARCHAR(512) NOT NULL,
  MODIFY `customerPhone` VARCHAR(512) NULL DEFAULT '',
  ADD COLUMN `customerNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `customerPhoneBlindIndex` VARCHAR(43) NULL;

ALTER TABLE `OrderExchangeRequest`
  MODIFY `customerName` VARCHAR(512) NOT NULL,
  MODIFY `customerPhone` VARCHAR(512) NULL DEFAULT '',
  ADD COLUMN `customerNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `customerPhoneBlindIndex` VARCHAR(43) NULL;

ALTER TABLE `JournalLine`
  MODIFY `customerName` VARCHAR(512) NULL DEFAULT '',
  MODIFY `supplierName` VARCHAR(512) NULL DEFAULT '',
  ADD COLUMN `customerNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `supplierNameBlindIndex` VARCHAR(43) NULL;

ALTER TABLE `DeliveryManifestStop`
  MODIFY `recipientNameSnapshot` VARCHAR(512) NULL,
  ADD COLUMN `recipientNameSnapshotBlindIndex` VARCHAR(43) NULL;

ALTER TABLE `DeliveryProofOfDelivery`
  MODIFY `recipientName` VARCHAR(512) NOT NULL,
  ADD COLUMN `recipientNameBlindIndex` VARCHAR(43) NULL;

CREATE TABLE `DeliveryAttempt` (
  `id` VARCHAR(191) NOT NULL,
  `stopId` VARCHAR(191) NOT NULL,
  `driverId` VARCHAR(191) NOT NULL,
  `attemptNumber` INTEGER NOT NULL,
  `outcome` VARCHAR(32) NOT NULL,
  `reasonCode` VARCHAR(64) NULL,
  `reasonDetails` TEXT NULL,
  `recipientName` VARCHAR(512) NULL,
  `recipientNameBlindIndex` VARCHAR(43) NULL,
  `photoPath` TEXT NULL,
  `signaturePath` TEXT NULL,
  `latitude` DECIMAL(10, 7) NULL,
  `longitude` DECIMAL(10, 7) NULL,
  `deviceTimestamp` DATETIME(3) NULL,
  `nextAttemptAt` DATETIME(3) NULL,
  `notes` TEXT NULL,
  `idempotencyKey` VARCHAR(191) NOT NULL,
  `actorAccountId` VARCHAR(191) NULL,
  `occurredAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  UNIQUE INDEX `DeliveryAttempt_idempotencyKey_key` (`idempotencyKey`),
  UNIQUE INDEX `DeliveryAttempt_stopId_attemptNumber_key` (`stopId`, `attemptNumber`),
  INDEX `DeliveryAttempt_driverId_outcome_occurredAt_idx` (`driverId`, `outcome`, `occurredAt`),
  INDEX `DeliveryAttempt_stopId_occurredAt_idx` (`stopId`, `occurredAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `DeliveryAttempt_stopId_fkey` FOREIGN KEY (`stopId`) REFERENCES `DeliveryManifestStop` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `DeliveryAttempt_driverId_fkey` FOREIGN KEY (`driverId`) REFERENCES `DeliveryDriver` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `Review`
  MODIFY `userName` VARCHAR(512) NOT NULL,
  MODIFY `userEmail` VARCHAR(512) NOT NULL,
  ADD COLUMN `userNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `userEmailBlindIndex` VARCHAR(43) NULL;

ALTER TABLE `CustomerLetterImage`
  MODIFY `userEmail` VARCHAR(512) NULL,
  ADD COLUMN `userEmailBlindIndex` VARCHAR(43) NULL;

ALTER TABLE `CompanyValuation`
  MODIFY `leadInvestor` VARCHAR(512) NULL DEFAULT '',
  ADD COLUMN `leadInvestorBlindIndex` VARCHAR(43) NULL;

ALTER TABLE `ShareTransaction`
  MODIFY `fromPartnerName` VARCHAR(512) NULL DEFAULT '',
  MODIFY `toPartnerName` VARCHAR(512) NULL DEFAULT '',
  ADD COLUMN `fromPartnerNameBlindIndex` VARCHAR(43) NULL,
  ADD COLUMN `toPartnerNameBlindIndex` VARCHAR(43) NULL;

ALTER TABLE `StockTransferShipment`
  MODIFY `deliveryContactPhone` VARCHAR(512) NULL,
  ADD COLUMN `deliveryContactPhoneBlindIndex` VARCHAR(43) NULL;

ALTER TABLE `SettlementReversion`
  MODIFY `revertedByEmail` VARCHAR(512) NULL,
  ADD COLUMN `revertedByEmailBlindIndex` VARCHAR(43) NULL;
