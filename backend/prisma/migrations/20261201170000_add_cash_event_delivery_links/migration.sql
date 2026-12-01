ALTER TABLE `DistributorCashEvent`
  ADD COLUMN `deliveryManifestStopId` VARCHAR(191) NULL,
  ADD COLUMN `deliveryDriverId` VARCHAR(191) NULL,
  ADD INDEX `DistributorCashEvent_deliveryManifestStopId_eventType_status_idx`(`deliveryManifestStopId`, `eventType`, `status`),
  ADD INDEX `DistributorCashEvent_deliveryDriverId_eventType_status_occurredAt_idx`(`deliveryDriverId`, `eventType`, `status`, `occurredAt`);

ALTER TABLE `DistributorCashEvent`
  ADD CONSTRAINT `DistributorCashEvent_deliveryManifestStopId_fkey`
    FOREIGN KEY (`deliveryManifestStopId`) REFERENCES `DeliveryManifestStop`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT `DistributorCashEvent_deliveryDriverId_fkey`
    FOREIGN KEY (`deliveryDriverId`) REFERENCES `DeliveryDriver`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
