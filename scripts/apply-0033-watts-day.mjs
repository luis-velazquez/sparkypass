#!/usr/bin/env node
/**
 * Puts migration 0033 (the daily Watts limit) on the production database, by
 * hand, BEFORE the server deploy that uses it (drizzle/0033_watts_day.sql):
 *   users.watts_day        text      the UTC day the earnings below are for
 *   users.watts_day_earned integer   Watts earned from study on that day
 *   users.watts_award_rev  integer   bumped by every study award
 *
 * Safe to run twice: each column is added only when it's missing. Adds only;
 * changes and deletes nothing. Run from the main checkout, with its .env.local
 * loaded:
 *
 *   cd ~/Projects/sparkypass && set -a && source .env.local && set +a && \
 *     node <this repo>/scripts/apply-0033-watts-day.mjs
 *
 * Prints "MIGRATION 0033 OK" at the end.
 */
import { createClient } from "@libsql/client";

const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
if (!url || !authToken) {
  console.error("TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are not set: load .env.local first (see the top of this file).");
  process.exit(1);
}
const db = createClient({ url, authToken });
const columns = async () => (await db.execute("PRAGMA table_info(`users`)")).rows.map((r) => String(r.name));

const wanted = [
  ["watts_day", "ALTER TABLE `users` ADD COLUMN `watts_day` text"],
  ["watts_day_earned", "ALTER TABLE `users` ADD COLUMN `watts_day_earned` integer DEFAULT 0 NOT NULL"],
  ["watts_award_rev", "ALTER TABLE `users` ADD COLUMN `watts_award_rev` integer DEFAULT 0 NOT NULL"],
];
for (const [name, sql] of wanted) {
  if ((await columns()).includes(name)) {
    console.log(`users.${name}: already there`);
  } else {
    await db.execute(sql);
    console.log(`users.${name}: added`);
  }
}

const have = await columns();
const missing = wanted.map(([n]) => n).filter((n) => !have.includes(n));
if (missing.length) {
  console.error(`MIGRATION 0033 NOT OK: users is missing ${missing.join(", ")}`);
  process.exit(1);
}
console.log("MIGRATION 0033 OK");
