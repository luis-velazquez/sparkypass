-- Daily earning limit (2026-12-02). Watts from study (sessions, reviews) are
-- capped per user per UTC day (lib/watts.ts DAILY_WATTS_LIMIT), so a script
-- that opens many sessions can't create Watts without end. The two columns
-- hold the day and what was earned on it; watts_award_rev is bumped by every
-- study award, and an award's UPDATE only goes through if it is unchanged
-- since the award read the user (so awards at once can't double a streak
-- bonus, pass the Porta Jon cooldown twice or go past the limit).
-- 0029–0032 are taken by other branches (crew codes, notification log, offer
-- codes, flashcard progress, Sparky's gear).
ALTER TABLE `users` ADD COLUMN `watts_day` text;
ALTER TABLE `users` ADD COLUMN `watts_day_earned` integer DEFAULT 0 NOT NULL;
ALTER TABLE `users` ADD COLUMN `watts_award_rev` integer DEFAULT 0 NOT NULL;
