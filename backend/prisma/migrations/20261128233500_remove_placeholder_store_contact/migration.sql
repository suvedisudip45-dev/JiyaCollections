UPDATE `StorefrontContentConfig`
SET `contactPhone` = ''
WHERE `contactPhone` = '+1-8515-56789';

UPDATE `StorefrontContentConfig`
SET `contactEmail` = ''
WHERE `contactEmail` = 'contact@aamacollections.com';

ALTER TABLE `StorefrontContentConfig`
  ALTER COLUMN `contactPhone` SET DEFAULT '',
  ALTER COLUMN `contactEmail` SET DEFAULT '';
