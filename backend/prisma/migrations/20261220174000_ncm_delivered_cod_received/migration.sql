UPDATE `DeliveryFinancialSettlement` AS settlement
INNER JOIN `DeliveryOrder` AS delivery
  ON delivery.`id` = settlement.`deliveryOrderId`
SET
  settlement.`codCollected` = settlement.`codExpected`,
  settlement.`settlementState` = CASE
    WHEN settlement.`settlementState` = 'PENDING' THEN 'COD_RECEIVED'
    ELSE settlement.`settlementState`
  END
WHERE delivery.`state` = 'DELIVERED'
  AND delivery.`ncmReconciliationRequired` = 0
  AND settlement.`codExpected` > 0
  AND settlement.`codCollected` = 0
  AND settlement.`settlementState` IN ('PENDING', 'COD_RECEIVED', 'REQUESTED');
