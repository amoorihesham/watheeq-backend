-- The zone a client shows times in, for display only: no stored time and no deadline reads it.
ALTER TABLE users ADD COLUMN time_zone text NOT NULL DEFAULT 'Asia/Riyadh';
