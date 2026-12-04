-- Sparky's gear (2026-12-02). Users dress their Sparky and pay for each piece
-- with Watts (users.watts_balance; watts_lifetime and the rank never drop).
-- sparky_gear: the pieces a user bought, one row per piece ("vest:green",
-- "suit:navy"). The standard outfit is free and has no rows.
-- users.sparky_outfit: what their Sparky wears (JSON), so it follows them to
-- a new phone.
-- 0029–0031 are taken by unmerged branches (crew codes, notification log,
-- offer codes, flashcard progress).
CREATE TABLE IF NOT EXISTS `sparky_gear` (
	`user_id` text NOT NULL,
	`piece` text NOT NULL,
	`watts_spent` integer NOT NULL,
	`bought_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `piece`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
ALTER TABLE `users` ADD COLUMN `sparky_outfit` text;
