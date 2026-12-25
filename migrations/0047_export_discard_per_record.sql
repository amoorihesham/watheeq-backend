-- Each discard is a row of its own, removed by its id. With one row per key, a build that stored its
-- object while a cancel stood between deleting that object and deleting the row could not record it
-- again, and the object was left with no row to remove it by.
ALTER TABLE tenant_export_discards DROP CONSTRAINT tenant_export_discards_storage_key_key;
