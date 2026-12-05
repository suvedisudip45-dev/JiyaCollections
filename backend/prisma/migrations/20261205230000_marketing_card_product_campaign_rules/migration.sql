ALTER TABLE `MarketingCard`
  ADD COLUMN `serialNumber` INTEGER NOT NULL DEFAULT 0;

UPDATE `MarketingCard`
SET `serialNumber` = CAST(SUBSTRING_INDEX(`cardCode`, 'B', -1) AS UNSIGNED)
WHERE `cardCode` REGEXP 'B[0-9]+$';

CREATE INDEX `MarketingCard_campaignId_physicalStatus_serialNumber_idx`
  ON `MarketingCard`(`campaignId`, `physicalStatus`, `serialNumber`);

CREATE INDEX `MarketingCardEvent_referenceId_eventType_cardId_idx`
  ON `MarketingCardEvent`(`referenceId`, `eventType`, `cardId`);

CREATE TABLE `MarketingCampaignProductRule` (
  `productId` VARCHAR(191) NOT NULL,
  `campaignId` VARCHAR(191) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  INDEX `MarketingCampaignProductRule_campaignId_idx`(`campaignId`),
  PRIMARY KEY (`productId`),
  CONSTRAINT `MarketingCampaignProductRule_productId_fkey`
    FOREIGN KEY (`productId`) REFERENCES `Product`(`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `MarketingCampaignProductRule_campaignId_fkey`
    FOREIGN KEY (`campaignId`) REFERENCES `MarketingCampaign`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
