INSERT INTO `AccountingAccountMapping` (`id`, `mappingKey`, `accountId`, `createdAt`, `updatedAt`)
SELECT UUID(), 'DISTRIBUTOR_HUB_SALE_RECEIVABLE', `account`.`id`, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM `Account` AS `account`
WHERE `account`.`accountCode` = '1190'
  AND NOT EXISTS (
    SELECT 1
    FROM `AccountingAccountMapping`
    WHERE `mappingKey` = 'DISTRIBUTOR_HUB_SALE_RECEIVABLE'
  )
LIMIT 1;
