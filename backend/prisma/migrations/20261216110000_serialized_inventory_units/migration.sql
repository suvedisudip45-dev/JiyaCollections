CREATE TABLE `InventoryUnit` (
    `id` VARCHAR(191) NOT NULL,
    `unitCode` VARCHAR(191) NOT NULL,
    `inventorySkuId` VARCHAR(191) NOT NULL,
    `currentLocationId` VARCHAR(191) NULL,
    `originMovementId` VARCHAR(191) NOT NULL,
    `costLayerId` VARCHAR(191) NULL,
    `status` VARCHAR(24) NOT NULL DEFAULT 'IN_STOCK',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `InventoryUnit_unitCode_key`(`unitCode`),
    INDEX `InventoryUnit_inventorySkuId_currentLocationId_status_idx`(`inventorySkuId`, `currentLocationId`, `status`),
    INDEX `InventoryUnit_status_currentLocationId_idx`(`status`, `currentLocationId`),
    INDEX `InventoryUnit_costLayerId_idx`(`costLayerId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `InventoryUnitMovement` (
    `id` VARCHAR(191) NOT NULL,
    `inventoryUnitId` VARCHAR(191) NOT NULL,
    `inventoryLedgerEntryId` VARCHAR(191) NOT NULL,
    `sourceLocationId` VARCHAR(191) NULL,
    `destinationLocationId` VARCHAR(191) NULL,
    `statusAfter` VARCHAR(24) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `InventoryUnitMovement_inventoryUnitId_inventoryLedgerEntryId_key`(`inventoryUnitId`, `inventoryLedgerEntryId`),
    INDEX `InventoryUnitMovement_inventoryLedgerEntryId_idx`(`inventoryLedgerEntryId`),
    INDEX `InventoryUnitMovement_sourceLocationId_createdAt_idx`(`sourceLocationId`, `createdAt`),
    INDEX `InventoryUnitMovement_destinationLocationId_createdAt_idx`(`destinationLocationId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `InventoryUnitSale` (
    `id` VARCHAR(191) NOT NULL,
    `inventoryUnitId` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `exchangeRequestId` VARCHAR(191) NULL,
    `distributorId` VARCHAR(191) NULL,
    `soldAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `InventoryUnitSale_inventoryUnitId_soldAt_idx`(`inventoryUnitId`, `soldAt`),
    INDEX `InventoryUnitSale_orderId_idx`(`orderId`),
    INDEX `InventoryUnitSale_distributorId_soldAt_idx`(`distributorId`, `soldAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `InventoryLedgerEntry`
    ADD COLUMN `serializedUnitIds` JSON NULL;

ALTER TABLE `InventoryUnit`
    ADD CONSTRAINT `InventoryUnit_inventorySkuId_fkey`
    FOREIGN KEY (`inventorySkuId`) REFERENCES `InventorySku`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `InventoryUnit_currentLocationId_fkey`
    FOREIGN KEY (`currentLocationId`) REFERENCES `InventoryLocation`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `InventoryUnit_originMovementId_fkey`
    FOREIGN KEY (`originMovementId`) REFERENCES `InventoryLedgerEntry`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `InventoryUnit_costLayerId_fkey`
    FOREIGN KEY (`costLayerId`) REFERENCES `ManufacturerInventoryCostLayer`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `InventoryUnitMovement`
    ADD CONSTRAINT `InventoryUnitMovement_inventoryUnitId_fkey`
    FOREIGN KEY (`inventoryUnitId`) REFERENCES `InventoryUnit`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `InventoryUnitMovement_inventoryLedgerEntryId_fkey`
    FOREIGN KEY (`inventoryLedgerEntryId`) REFERENCES `InventoryLedgerEntry`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `InventoryUnitMovement_sourceLocationId_fkey`
    FOREIGN KEY (`sourceLocationId`) REFERENCES `InventoryLocation`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `InventoryUnitMovement_destinationLocationId_fkey`
    FOREIGN KEY (`destinationLocationId`) REFERENCES `InventoryLocation`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `InventoryUnitSale`
    ADD CONSTRAINT `InventoryUnitSale_inventoryUnitId_fkey`
    FOREIGN KEY (`inventoryUnitId`) REFERENCES `InventoryUnit`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `InventoryUnitSale_orderId_fkey`
    FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `InventoryUnitSale_exchangeRequestId_fkey`
    FOREIGN KEY (`exchangeRequestId`) REFERENCES `OrderExchangeRequest`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT `InventoryUnitSale_distributorId_fkey`
    FOREIGN KEY (`distributorId`) REFERENCES `Distributor`(`id`)
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `WarehouseScanEvent`
    ADD COLUMN `inventoryUnitId` VARCHAR(191) NULL,
    ADD INDEX `WarehouseScanEvent_inventoryUnitId_idx`(`inventoryUnitId`),
    ADD CONSTRAINT `WarehouseScanEvent_inventoryUnitId_fkey`
    FOREIGN KEY (`inventoryUnitId`) REFERENCES `InventoryUnit`(`id`)
    ON DELETE SET NULL ON UPDATE CASCADE;
