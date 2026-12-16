INSERT INTO `AccountingAccountMapping` (`id`, `mappingKey`, `accountId`, `createdAt`, `updatedAt`)
SELECT UUID(), 'DISTRIBUTOR_COUNTER_SALE_EXPENSE', `account`.`id`, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM `Account` AS `account`
WHERE `account`.`accountCode` = '6450'
  AND NOT EXISTS (
    SELECT 1
    FROM `AccountingAccountMapping`
    WHERE `mappingKey` = 'DISTRIBUTOR_COUNTER_SALE_EXPENSE'
  )
LIMIT 1;

INSERT INTO `AccountingAccountMapping` (`id`, `mappingKey`, `accountId`, `createdAt`, `updatedAt`)
SELECT UUID(), 'DISTRIBUTOR_COMMISSION_EXPENSE', `account`.`id`, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM `Account` AS `account`
WHERE `account`.`accountCode` = '6460'
  AND NOT EXISTS (
    SELECT 1
    FROM `AccountingAccountMapping`
    WHERE `mappingKey` = 'DISTRIBUTOR_COMMISSION_EXPENSE'
  )
LIMIT 1;
