-- Remove dealer/wholesale feature data while retaining shared orders and accounting history.
DROP TABLE IF EXISTS `B2BDealerPayment`;
DROP TABLE IF EXISTS `B2BWholesaleInvoice`;
DROP TABLE IF EXISTS `B2BWholesaleOrderLine`;
DROP TABLE IF EXISTS `B2BWholesaleOrder`;
DROP TABLE IF EXISTS `B2BQuotationLine`;
DROP TABLE IF EXISTS `B2BQuotation`;
DROP TABLE IF EXISTS `B2BDealerCreditTransaction`;
DROP TABLE IF EXISTS `B2BDealerContractPrice`;
DROP TABLE IF EXISTS `B2BDealerAccount`;
DROP TABLE IF EXISTS `B2BWholesaleQuantityDiscount`;
DROP TABLE IF EXISTS `B2BWholesalePriceTier`;

DELETE rolePermission
FROM `RolePermissionMapping` AS rolePermission
INNER JOIN `Permission` AS permission ON permission.`id` = rolePermission.`permissionId`
WHERE permission.`code` IN (
  'distributor:dealer_manage',
  'distributor:wholesale_manage',
  'distributor:credit_approve',
  'distributor:statement_read'
);

DELETE FROM `Permission`
WHERE `code` IN (
  'distributor:dealer_manage',
  'distributor:wholesale_manage',
  'distributor:credit_approve',
  'distributor:statement_read'
);
