ALTER TABLE `FixedAsset`
  ADD COLUMN `availableForUseDate` DATETIME(3) NULL,
  ADD COLUMN `depreciationOpeningDate` DATETIME(3) NULL,
  ADD COLUMN `bookDepreciationMethod` VARCHAR(32) NOT NULL DEFAULT 'STRAIGHT_LINE',
  ADD COLUMN `bookDepreciationRate` DOUBLE NOT NULL DEFAULT 25,
  ADD COLUMN `taxAccumulatedDepreciation` DOUBLE NOT NULL DEFAULT 0,
  ADD COLUMN `taxWrittenDownValue` DOUBLE NOT NULL DEFAULT 0;

UPDATE `FixedAsset`
SET
  `availableForUseDate` = `purchaseDate`,
  `depreciationOpeningDate` = CURRENT_TIMESTAMP(3),
  `taxAccumulatedDepreciation` = `accumulatedDepreciation`,
  `taxWrittenDownValue` = `currentBookValue`;

ALTER TABLE `FixedAsset`
  MODIFY COLUMN `availableForUseDate` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  MODIFY COLUMN `depreciationOpeningDate` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

CREATE TABLE `FixedAssetDepreciationRun` (
  `id` VARCHAR(191) NOT NULL,
  `periodName` VARCHAR(16) NOT NULL,
  `periodStart` DATETIME(3) NOT NULL,
  `periodEnd` DATETIME(3) NOT NULL,
  `status` VARCHAR(16) NOT NULL DEFAULT 'POSTED',
  `financialDepreciationTotal` DECIMAL(20, 2) NOT NULL DEFAULT 0,
  `taxDepreciationTotal` DECIMAL(20, 2) NOT NULL DEFAULT 0,
  `journalEntryId` VARCHAR(191) NULL,
  `previewHash` VARCHAR(64) NOT NULL,
  `createdByAccountId` VARCHAR(191) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `postedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `FixedAssetDepreciationRun_periodName_key` (`periodName`),
  UNIQUE INDEX `FixedAssetDepreciationRun_journalEntryId_key` (`journalEntryId`),
  INDEX `FixedAssetDepreciationRun_periodStart_periodEnd_idx` (`periodStart`, `periodEnd`),
  PRIMARY KEY (`id`),
  CONSTRAINT `FixedAssetDepreciationRun_journalEntryId_fkey`
    FOREIGN KEY (`journalEntryId`) REFERENCES `JournalEntry` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `FixedAssetDepreciationEntry` (
  `id` VARCHAR(191) NOT NULL,
  `fixedAssetId` VARCHAR(191) NOT NULL,
  `runId` VARCHAR(191) NULL,
  `periodName` VARCHAR(32) NOT NULL,
  `periodStart` DATETIME(3) NOT NULL,
  `periodEnd` DATETIME(3) NOT NULL,
  `entryType` VARCHAR(24) NOT NULL,
  `bookType` VARCHAR(16) NOT NULL,
  `openingCostBasis` DECIMAL(20, 2) NOT NULL,
  `openingAccumulatedDepreciation` DECIMAL(20, 2) NOT NULL,
  `openingNetBookValue` DECIMAL(20, 2) NOT NULL,
  `depreciationAmount` DECIMAL(20, 2) NOT NULL DEFAULT 0,
  `closingAccumulatedDepreciation` DECIMAL(20, 2) NOT NULL,
  `closingNetBookValue` DECIMAL(20, 2) NOT NULL,
  `methodSnapshot` VARCHAR(32) NOT NULL,
  `rateSnapshot` DECIMAL(8, 4) NULL,
  `usefulLifeMonthsSnapshot` INTEGER NULL,
  `residualValueSnapshot` DECIMAL(20, 2) NULL,
  `depreciationDays` INTEGER NOT NULL DEFAULT 0,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE INDEX `FixedAssetDepreciationEntry_fixedAssetId_bookType_periodName_key`
    (`fixedAssetId`, `bookType`, `periodName`),
  INDEX `FixedAssetDepreciationEntry_runId_periodName_idx` (`runId`, `periodName`),
  INDEX `FixedAssetDepreciationEntry_fixedAssetId_periodStart_idx` (`fixedAssetId`, `periodStart`),
  PRIMARY KEY (`id`),
  CONSTRAINT `FixedAssetDepreciationEntry_fixedAssetId_fkey`
    FOREIGN KEY (`fixedAssetId`) REFERENCES `FixedAsset` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `FixedAssetDepreciationEntry_runId_fkey`
    FOREIGN KEY (`runId`) REFERENCES `FixedAssetDepreciationRun` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

INSERT INTO `FixedAssetDepreciationEntry` (
  `id`,
  `fixedAssetId`,
  `periodName`,
  `periodStart`,
  `periodEnd`,
  `entryType`,
  `bookType`,
  `openingCostBasis`,
  `openingAccumulatedDepreciation`,
  `openingNetBookValue`,
  `depreciationAmount`,
  `closingAccumulatedDepreciation`,
  `closingNetBookValue`,
  `methodSnapshot`,
  `usefulLifeMonthsSnapshot`,
  `residualValueSnapshot`,
  `createdAt`
)
SELECT
  UUID(),
  `id`,
  'OPENING',
  `depreciationOpeningDate`,
  `depreciationOpeningDate`,
  'OPENING_BALANCE',
  'FINANCIAL',
  `purchaseCost`,
  `accumulatedDepreciation`,
  `currentBookValue`,
  0,
  `accumulatedDepreciation`,
  `currentBookValue`,
  'LEGACY_OPENING',
  `usefulLifeMonths`,
  `salvageValue`,
  CURRENT_TIMESTAMP(3)
FROM `FixedAsset`;

INSERT INTO `FixedAssetDepreciationEntry` (
  `id`,
  `fixedAssetId`,
  `periodName`,
  `periodStart`,
  `periodEnd`,
  `entryType`,
  `bookType`,
  `openingCostBasis`,
  `openingAccumulatedDepreciation`,
  `openingNetBookValue`,
  `depreciationAmount`,
  `closingAccumulatedDepreciation`,
  `closingNetBookValue`,
  `methodSnapshot`,
  `rateSnapshot`,
  `createdAt`
)
SELECT
  UUID(),
  `id`,
  'OPENING',
  `depreciationOpeningDate`,
  `depreciationOpeningDate`,
  'OPENING_BALANCE',
  'TAX',
  `purchaseCost`,
  `taxAccumulatedDepreciation`,
  `taxWrittenDownValue`,
  0,
  `taxAccumulatedDepreciation`,
  `taxWrittenDownValue`,
  `depreciationMethod`,
  `depreciationRate`,
  CURRENT_TIMESTAMP(3)
FROM `FixedAsset`;
