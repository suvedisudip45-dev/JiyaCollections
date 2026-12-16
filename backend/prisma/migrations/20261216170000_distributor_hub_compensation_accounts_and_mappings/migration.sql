INSERT INTO `Account` (
  `id`,
  `accountCode`,
  `accountName`,
  `accountType`,
  `normalBalance`,
  `parentAccountId`,
  `isSystemAccount`,
  `isActive`,
  `currentBalance`,
  `createdAt`,
  `updatedAt`
)
SELECT
  UUID(),
  '2000',
  'Liabilities',
  'LIABILITY',
  'CREDIT',
  NULL,
  TRUE,
  TRUE,
  0,
  CURRENT_TIMESTAMP(3),
  CURRENT_TIMESTAMP(3)
WHERE NOT EXISTS (
  SELECT 1
  FROM `Account`
  WHERE `accountCode` = '2000'
);

INSERT INTO `Account` (
  `id`,
  `accountCode`,
  `accountName`,
  `accountType`,
  `normalBalance`,
  `parentAccountId`,
  `isSystemAccount`,
  `isActive`,
  `currentBalance`,
  `createdAt`,
  `updatedAt`
)
SELECT
  UUID(),
  '2100',
  'Current Liabilities',
  'LIABILITY',
  'CREDIT',
  `parent`.`id`,
  TRUE,
  TRUE,
  0,
  CURRENT_TIMESTAMP(3),
  CURRENT_TIMESTAMP(3)
FROM `Account` AS `parent`
WHERE `parent`.`accountCode` = '2000'
  AND NOT EXISTS (
    SELECT 1
    FROM `Account`
    WHERE `accountCode` = '2100'
  )
LIMIT 1;

INSERT INTO `Account` (
  `id`,
  `accountCode`,
  `accountName`,
  `accountType`,
  `normalBalance`,
  `parentAccountId`,
  `isSystemAccount`,
  `isActive`,
  `currentBalance`,
  `createdAt`,
  `updatedAt`
)
SELECT
  UUID(),
  '2190',
  'Distributor Payable (Control)',
  'LIABILITY',
  'CREDIT',
  `parent`.`id`,
  TRUE,
  TRUE,
  0,
  CURRENT_TIMESTAMP(3),
  CURRENT_TIMESTAMP(3)
FROM `Account` AS `parent`
WHERE `parent`.`accountCode` = '2100'
  AND NOT EXISTS (
    SELECT 1
    FROM `Account`
    WHERE `accountCode` = '2190'
  )
LIMIT 1;

INSERT INTO `Account` (
  `id`,
  `accountCode`,
  `accountName`,
  `accountType`,
  `normalBalance`,
  `parentAccountId`,
  `isSystemAccount`,
  `isActive`,
  `currentBalance`,
  `createdAt`,
  `updatedAt`
)
SELECT
  UUID(),
  '6000',
  'Operating Expenses',
  'EXPENSE',
  'DEBIT',
  NULL,
  TRUE,
  TRUE,
  0,
  CURRENT_TIMESTAMP(3),
  CURRENT_TIMESTAMP(3)
WHERE NOT EXISTS (
  SELECT 1
  FROM `Account`
  WHERE `accountCode` = '6000'
);

INSERT INTO `Account` (
  `id`,
  `accountCode`,
  `accountName`,
  `accountType`,
  `normalBalance`,
  `parentAccountId`,
  `isSystemAccount`,
  `isActive`,
  `currentBalance`,
  `createdAt`,
  `updatedAt`
)
SELECT
  UUID(),
  '6450',
  'Distributor Hub Counter Sale Expense',
  'EXPENSE',
  'DEBIT',
  `parent`.`id`,
  TRUE,
  TRUE,
  0,
  CURRENT_TIMESTAMP(3),
  CURRENT_TIMESTAMP(3)
FROM `Account` AS `parent`
WHERE `parent`.`accountCode` = '6000'
  AND NOT EXISTS (
    SELECT 1
    FROM `Account`
    WHERE `accountCode` = '6450'
  )
LIMIT 1;

INSERT INTO `Account` (
  `id`,
  `accountCode`,
  `accountName`,
  `accountType`,
  `normalBalance`,
  `parentAccountId`,
  `isSystemAccount`,
  `isActive`,
  `currentBalance`,
  `createdAt`,
  `updatedAt`
)
SELECT
  UUID(),
  '6460',
  'Distributor Sales Commission Expense',
  'EXPENSE',
  'DEBIT',
  `parent`.`id`,
  TRUE,
  TRUE,
  0,
  CURRENT_TIMESTAMP(3),
  CURRENT_TIMESTAMP(3)
FROM `Account` AS `parent`
WHERE `parent`.`accountCode` = '6000'
  AND NOT EXISTS (
    SELECT 1
    FROM `Account`
    WHERE `accountCode` = '6460'
  )
LIMIT 1;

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
SELECT UUID(), 'DISTRIBUTOR_PAYABLE', `account`.`id`, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3)
FROM `Account` AS `account`
WHERE `account`.`accountCode` = '2190'
  AND NOT EXISTS (
    SELECT 1
    FROM `AccountingAccountMapping`
    WHERE `mappingKey` = 'DISTRIBUTOR_PAYABLE'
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
