ALTER TABLE `Product`
ADD COLUMN `categoryImages` JSON NULL;

UPDATE `Product`
SET `categoryImages` = JSON_OBJECT()
WHERE `categoryImages` IS NULL;

ALTER TABLE `Product`
MODIFY `categoryImages` JSON NOT NULL;
