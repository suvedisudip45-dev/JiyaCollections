ALTER TABLE `NcmSettlementBatch`
  ADD COLUMN `totalReturnRefundOffset` DECIMAL(20,2) NOT NULL DEFAULT 0;

ALTER TABLE `NcmSettlementBatchItem`
  ADD COLUMN `returnRefundOffsetAmount` DECIMAL(20,2) NULL;
