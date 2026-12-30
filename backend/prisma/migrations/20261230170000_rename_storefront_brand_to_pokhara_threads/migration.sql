UPDATE `StorefrontContentConfig`
SET `storeName` = 'Pokhara Threads'
WHERE `id` = 'default'
  AND `storeName` IN ('Haven', 'Aashrit Corner', 'Aama Clothings Inc.');

ALTER TABLE `StorefrontContentConfig`
  MODIFY `storeName` VARCHAR(120) NOT NULL DEFAULT 'Pokhara Threads';
