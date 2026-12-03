#!/usr/bin/env node
/**
 * Puts migration 0032 (Sparky's gear) on the production database, by hand,
 * BEFORE the server deploy that uses it (drizzle/0032_sparky_gear.sql):
 *   - table sparky_gear (the pieces each user bought)
 *   - column users.sparky_outfit (what their Sparky wears, JSON)
 *
 * Safe to run twice: the table is CREATE IF NOT EXISTS and the column is
 * added only when it's missing. Adds only; changes and deletes nothing.
 * Run from the main checkout, with its .env.local loaded:
 *
 *   cd ~/Projects/sparkypass && set -a && source .env.local && set +a && \
 *     node <this repo>/scripts/apply-0032-sparky-gear.mjs
 *
 * Prints "MIGRATION 0032 OK" at the end.
 */
import { createClient } from "@libsql/client";

const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
if (!url || !authToken) {
  console.error("TURSO_DATABASE_URL / TURSO_AUTH_TOKEN are not set: load .env.local first (see the top of this file).");
  process.exit(1);
}
const db = createClient({ url, authToken });
const columns = async (table) => (await db.execute(`PRAGMA table_info(\`${table}\`)`)).rows.map((r) => String(r.name));

await db.execute(`CREATE TABLE IF NOT EXISTS \`sparky_gear\` (
	\`user_id\` text NOT NULL,
	\`piece\` text NOT NULL,
	\`watts_spent\` integer NOT NULL,
	\`bought_at\` integer NOT NULL,
	PRIMARY KEY(\`user_id\`, \`piece\`),
	FOREIGN KEY (\`user_id\`) REFERENCES \`users\`(\`id\`) ON UPDATE no action ON DELETE cascade
)`);
console.log("sparky_gear table: ready");

if ((await columns("users")).includes("sparky_outfit")) {
  console.log("users.sparky_outfit: already there");
} else {
  await db.execute("ALTER TABLE `users` ADD COLUMN `sparky_outfit` text");
  console.log("users.sparky_outfit: added");
}

const gear = await columns("sparky_gear");
const want = ["user_id", "piece", "watts_spent", "bought_at"];
const missing = want.filter((c) => !gear.includes(c));
if (missing.length || !(await columns("users")).includes("sparky_outfit")) {
  console.error(`MIGRATION 0032 NOT OK: sparky_gear is missing ${missing.join(", ") || "nothing"}; users.sparky_outfit ${(await columns("users")).includes("sparky_outfit") ? "present" : "missing"}`);
  process.exit(1);
}
console.log("MIGRATION 0032 OK");
