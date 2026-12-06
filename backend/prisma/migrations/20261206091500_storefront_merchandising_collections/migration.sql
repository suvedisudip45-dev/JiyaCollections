CREATE TABLE `StorefrontCollection` (
  `id` VARCHAR(191) NOT NULL,
  `name` VARCHAR(191) NOT NULL,
  `slug` VARCHAR(191) NOT NULL,
  `type` VARCHAR(24) NOT NULL DEFAULT 'CURATED',
  `description` TEXT NULL,
  `cardImage` TEXT NULL,
  `bannerImage` TEXT NULL,
  `isFeatured` BOOLEAN NOT NULL DEFAULT false,
  `isPublished` BOOLEAN NOT NULL DEFAULT false,
  `sortOrder` INTEGER NOT NULL DEFAULT 0,
  `startsAt` DATETIME(3) NULL,
  `endsAt` DATETIME(3) NULL,
  `rightsHolderName` VARCHAR(191) NULL,
  `rightsReference` VARCHAR(191) NULL,
  `rightsApprovedAt` DATETIME(3) NULL,
  `rightsValidUntil` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,

  UNIQUE INDEX `StorefrontCollection_slug_key`(`slug`),
  INDEX `StorefrontCollection_isPublished_isFeatured_sortOrder_idx`(`isPublished`, `isFeatured`, `sortOrder`),
  INDEX `StorefrontCollection_type_isPublished_idx`(`type`, `isPublished`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `StorefrontCollectionProduct` (
  `collectionId` VARCHAR(191) NOT NULL,
  `productId` VARCHAR(191) NOT NULL,
  `sortOrder` INTEGER NOT NULL DEFAULT 0,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  INDEX `StorefrontCollectionProduct_productId_sortOrder_idx`(`productId`, `sortOrder`),
  INDEX `StorefrontCollectionProduct_collectionId_sortOrder_idx`(`collectionId`, `sortOrder`),
  PRIMARY KEY (`collectionId`, `productId`),
  CONSTRAINT `StorefrontCollectionProduct_collectionId_fkey`
    FOREIGN KEY (`collectionId`) REFERENCES `StorefrontCollection`(`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `StorefrontCollectionProduct_productId_fkey`
    FOREIGN KEY (`productId`) REFERENCES `Product`(`id`)
    ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
