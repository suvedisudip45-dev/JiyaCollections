CREATE TABLE `TreasuryReconciliation` (
    `id` VARCHAR(191) NOT NULL,
    `financialAccountId` VARCHAR(191) NOT NULL,
    `reconciliationType` VARCHAR(24) NOT NULL,
    `status` VARCHAR(24) NOT NULL,
    `periodStart` DATE NULL,
    `periodEnd` DATE NULL,
    `statementOpeningBalance` DECIMAL(20, 2) NULL,
    `statementClosingBalance` DECIMAL(20, 2) NULL,
    `bookOpeningBalance` DECIMAL(20, 2) NULL,
    `countedBalance` DECIMAL(20, 2) NULL,
    `sourceFileName` VARCHAR(191) NULL,
    `sourceFileHash` CHAR(64) NULL,
    `notes` TEXT NULL,
    `summaryJson` JSON NULL,
    `createdByAccountId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    INDEX `TreasuryRecon_account_type_created_idx` (`financialAccountId`, `reconciliationType`, `createdAt`),
    INDEX `TreasuryRecon_status_created_idx` (`status`, `createdAt`),
    PRIMARY KEY (`id`),
    CONSTRAINT `TreasuryReconciliation_financialAccountId_fkey`
        FOREIGN KEY (`financialAccountId`) REFERENCES `FinancialAccount` (`id`)
        ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `TreasuryReconciliationLine` (
    `id` VARCHAR(191) NOT NULL,
    `reconciliationId` VARCHAR(191) NOT NULL,
    `lineNumber` INTEGER NOT NULL,
    `transactionDate` DATE NOT NULL,
    `description` VARCHAR(255) NULL,
    `reference` VARCHAR(191) NULL,
    `amount` DECIMAL(20, 2) NOT NULL,
    `runningBalance` DECIMAL(20, 2) NULL,
    `matchedCashTransactionId` VARCHAR(191) NULL,
    `matchMethod` VARCHAR(16) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE INDEX `TreasuryReconLine_reconciliation_line_key` (`reconciliationId`, `lineNumber`),
    UNIQUE INDEX `TreasuryReconLine_reconciliation_cash_tx_key` (`reconciliationId`, `matchedCashTransactionId`),
    INDEX `TreasuryReconLine_cash_tx_idx` (`matchedCashTransactionId`),
    PRIMARY KEY (`id`),
    CONSTRAINT `TreasuryReconciliationLine_reconciliationId_fkey`
        FOREIGN KEY (`reconciliationId`) REFERENCES `TreasuryReconciliation` (`id`)
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `TreasuryReconciliationLine_matchedCashTransactionId_fkey`
        FOREIGN KEY (`matchedCashTransactionId`) REFERENCES `CashTransaction` (`id`)
        ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
