CREATE TABLE `StorefrontAnnouncement` (
    `id` VARCHAR(36) NOT NULL,
    `productId` VARCHAR(191) NOT NULL,
    `title` VARCHAR(160) NOT NULL,
    `message` VARCHAR(500) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `StorefrontAnnouncement_productId_key` (`productId`),
    INDEX `StorefrontAnnouncement_createdAt_id_idx` (`createdAt`, `id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `StorefrontAnnouncementRead` (
    `announcementId` VARCHAR(36) NOT NULL,
    `recipientAccountId` VARCHAR(191) NOT NULL,
    `readAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `StorefrontAnnouncementRead_recipientAccountId_announcementId_idx` (`recipientAccountId`, `announcementId`),
    PRIMARY KEY (`announcementId`, `recipientAccountId`),
    CONSTRAINT `StorefrontAnnouncementRead_announcementId_fkey`
      FOREIGN KEY (`announcementId`) REFERENCES `StorefrontAnnouncement` (`id`)
      ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `StorefrontAnnouncementRead_recipientAccountId_fkey`
      FOREIGN KEY (`recipientAccountId`) REFERENCES `AuthAccount` (`id`)
      ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
