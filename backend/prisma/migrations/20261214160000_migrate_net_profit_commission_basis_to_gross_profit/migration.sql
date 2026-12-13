UPDATE `DistributorDeliveryChargeNegotiation`
SET `commissionBasis` = 'GROSS_PROFIT'
WHERE `commissionBasis` = 'NET_PROFIT'
  AND `status` IN ('APPROVED', 'PENDING')
  AND (`effectiveUntil` IS NULL OR `effectiveUntil` > UTC_TIMESTAMP());
