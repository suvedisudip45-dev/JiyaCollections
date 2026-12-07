ALTER TABLE `DirectIncome`
    ADD COLUMN `idempotencyKey` VARCHAR(191) NULL,
    ADD COLUMN `requestPayloadHash` CHAR(64) NULL,
    MODIFY COLUMN `amount` DECIMAL(20, 2) NOT NULL;

CREATE UNIQUE INDEX `DirectIncome_idempotencyKey_key`
    ON `DirectIncome`(`idempotencyKey`);
