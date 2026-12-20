UPDATE `MarketingBenefitRedemption` AS redemption
INNER JOIN `MarketingBenefit` AS benefit
  ON benefit.`id` = redemption.`benefitId`
SET redemption.`rewardExpiresAt` = COALESCE(
  benefit.`expiresAt`,
  DATE_ADD(redemption.`claimedAt`, INTERVAL benefit.`rewardValidityDays` DAY)
)
WHERE redemption.`rewardExpiresAt` IS NULL
  AND redemption.`claimedAt` IS NOT NULL
  AND (
    redemption.`status` = 'CLAIMED'
    OR (
      redemption.`status` = 'SUSPENDED'
      AND redemption.`suspendedFromStatus` = 'CLAIMED'
    )
  )
  AND (
    benefit.`expiresAt` IS NOT NULL
    OR benefit.`rewardValidityDays` IS NOT NULL
  );
