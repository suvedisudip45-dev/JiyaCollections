ALTER TABLE `Distributor`
    ADD COLUMN `allowAdminHubStockRequests` BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE `DistributorManufacturerStockAccess` (
    `distributorId` VARCHAR(191) NOT NULL,
    `manufacturerId` VARCHAR(191) NOT NULL,
    `grantedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `grantedByAccountId` VARCHAR(191) NULL,
    PRIMARY KEY (`distributorId`, `manufacturerId`),
    INDEX `DistributorManufacturerStockAccess_manufacturerId_distributorId_idx` (`manufacturerId`, `distributorId`),
    CONSTRAINT `DistributorManufacturerStockAccess_distributorId_fkey`
        FOREIGN KEY (`distributorId`) REFERENCES `Distributor` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `DistributorManufacturerStockAccess_manufacturerId_fkey`
        FOREIGN KEY (`manufacturerId`) REFERENCES `Manufacturer` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
