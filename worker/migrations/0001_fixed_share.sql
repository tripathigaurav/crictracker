-- Run once on databases created before v2.2.0:
--   wrangler d1 execute crictracker --remote --file=migrations/0001_fixed_share.sql
ALTER TABLE match_players ADD COLUMN is_fixed INTEGER NOT NULL DEFAULT 0;
