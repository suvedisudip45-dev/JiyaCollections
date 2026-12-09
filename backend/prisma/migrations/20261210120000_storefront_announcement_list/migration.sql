ALTER TABLE `StorefrontContentConfig`
    ADD COLUMN `announcements` JSON NULL;

UPDATE `StorefrontContentConfig`
SET `announcements` = JSON_ARRAY(`announcementPrimary`, `announcementSecondary`);
