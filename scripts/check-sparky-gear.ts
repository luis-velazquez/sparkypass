// Sparky's gear shop (lib/sparky-gear.ts) against a throwaway local SQLite
// file, or a throwaway sqld on this Mac (the server Turso runs, so the batch
// goes over the same HTTP protocol as production), never Turso itself.
// Run from the repo root:
//   npx tsx scripts/check-sparky-gear.ts /tmp/gear-check.db drizzle/0032_sparky_gear.sql
//   ~/.turso/sqld --db-path /tmp/gear-sqld --http-listen-addr 127.0.0.1:8899 &
//   npx tsx scripts/check-sparky-gear.ts http://127.0.0.1:8899 drizzle/0032_sparky_gear.sql
import { readFileSync } from "node:fs";
import { createClient, type InValue } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import * as schema from "@/lib/db/schema";
import type { db as appDb } from "@/lib/db";
import {
  buyGear,
  getGear,
  saveOutfit,
  GEAR_PRICES,
  STUDY_DAY_WATTS,
  OUTFIT_CHOICES,
  isFreePiece,
  type BuyResult,
} from "@/lib/sparky-gear";

const file = process.argv[2];
const migration = process.argv[3];
const localServer = /^http:\/\/127\.0\.0\.1:\d+$/.test(file ?? "");
if (!file || !migration || (!localServer && /^[a-z]+:/i.test(file))) {
  throw new Error(
    "usage: check-sparky-gear.ts <local .db file | http://127.0.0.1:<port>> <migration .sql> (never a remote database)",
  );
}
const client = createClient({ url: localServer ? file : `file:${file}` });
const db = drizzle(client, { schema }) as unknown as typeof appDb;

const row = async (sql: string, ...args: InValue[]) =>
  (await client.execute({ sql, args })).rows[0] as Record<string, unknown> | undefined;
const balance = async (id: string) => Number((await row("SELECT watts_balance b FROM users WHERE id = ?", id))?.b);
const lifetime = async (id: string) => Number((await row("SELECT watts_lifetime l FROM users WHERE id = ?", id))?.l);
const addUser = (id: string, watts: number, lifetimeWatts: number) =>
  client.execute({
    sql: "INSERT INTO users (id, watts_balance, watts_lifetime) VALUES (?, ?, ?)",
    args: [id, watts, lifetimeWatts],
  });

let failed = 0;
let passed = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  if (ok) passed++;
  else {
    failed++;
    console.log("✗", name, detail);
  }
}
const code = (r: BuyResult) => (r.ok ? "ok" : r.code);

async function main() {
  // The test drops and rebuilds its tables, so it only runs on a database that
  // holds nothing else (a fresh file or sqld, or one this script made before).
  const ours = new Set(["users", "watts_transactions", "sparky_gear"]);
  const others = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
    .rows.map((r) => String(r.name)).filter((n) => !ours.has(n));
  if (others.length) {
    throw new Error(`refusing to run: this database has other tables (${others.slice(0, 5).join(", ")}…); use a fresh one`);
  }
  // Just the columns the shop touches, plus the migration's own table.
  await client.executeMultiple(`
    DROP TABLE IF EXISTS sparky_gear; DROP TABLE IF EXISTS watts_transactions; DROP TABLE IF EXISTS users;
    CREATE TABLE users (id text PRIMARY KEY, watts_balance integer NOT NULL DEFAULT 0,
      watts_lifetime integer NOT NULL DEFAULT 0, updated_at integer NOT NULL DEFAULT 0, sparky_outfit text);
    CREATE TABLE watts_transactions (id text PRIMARY KEY, user_id text NOT NULL, type text NOT NULL,
      amount integer NOT NULL, balance_after integer NOT NULL, voltage_at_time integer NOT NULL,
      amps_at_time real NOT NULL, description text, source_session_id text, created_at integer NOT NULL);
  `);
  await client.executeMultiple(readFileSync(migration, "utf8").replace(/ALTER TABLE `users`.*$/m, ""));
  await addUser("u1", 10_000, 50_000);
  await addUser("u2", 240_000, 240_000);
  await addUser("u3", 8_000, 8_000);

  let r = await buyGear(db, "u1", "gloves:red");
  check("buy red gloves", r.ok && r.wattsBalance === 7_500 && r.owned.join() === "gloves:red", r);
  const tx = (await client.execute("SELECT amount, type, balance_after FROM watts_transactions WHERE user_id = 'u1'")).rows;
  check(
    "one transaction of -2500",
    tx.length === 1 && tx[0].amount === -2500 && tx[0].type === "gear_purchase" && tx[0].balance_after === 7500,
    tx,
  );

  r = await buyGear(db, "u1", "gloves:red");
  check("buying it again: owned, no charge", code(r) === "owned" && (await balance("u1")) === 7_500, r);

  r = await buyGear(db, "u1", "suit:navy");
  check(
    "the suit without the Watts: refused, nothing taken, not owned",
    !r.ok && r.code === "not_enough_watts" && r.price === 240_000 && (await balance("u1")) === 7_500 &&
      (await getGear(db, "u1")).owned.join() === "gloves:red",
    r,
  );

  r = await buyGear(db, "u1", "vest:pink");
  check(
    "pink vest at 7,500 W: refused, the claim given back",
    code(r) === "not_enough_watts" && (await getGear(db, "u1")).owned.join() === "gloves:red",
    r,
  );

  for (const piece of ["vest:orange", "shield:off", "suit:none", "gloves:tan", "shirt:work", "hat:white", "glasses:none"]) {
    check(`${piece} is free, never sold`, code(await buyGear(db, "u1", piece)) === "free_piece");
  }
  for (const piece of ["vest:purple", "__proto__", "toString", "", "suit:navy ", "suit:hotwork", "glasses:gold"]) {
    check(`${JSON.stringify(piece)} is unknown`, code(await buyGear(db, "u1", piece)) === "unknown_piece");
  }

  const both = await Promise.all([buyGear(db, "u3", "vest:pink"), buyGear(db, "u3", "vest:pink")]);
  check(
    "a double tap pays once",
    both.map(code).sort().join() === "ok,owned" && (await balance("u3")) === 0,
    both,
  );
  check("a double tap: one row", Number((await row("SELECT count(*) n FROM sparky_gear WHERE user_id = 'u3'"))?.n) === 1);

  check("spending never lowers lifetime Watts", (await lifetime("u1")) === 50_000 && (await lifetime("u3")) === 8_000);

  // All or nothing: when a step of the purchase fails, nothing changes.
  await client.execute("ALTER TABLE watts_transactions RENAME TO watts_transactions_away");
  const before = await balance("u3");
  await addUser("u4", 9_000, 9_000);
  const threw = await buyGear(db, "u4", "gloves:blue").then(() => false, () => true);
  await client.execute("ALTER TABLE watts_transactions_away RENAME TO watts_transactions");
  check(
    "a failing step changes nothing: no Watts taken, no piece",
    threw && (await balance("u4")) === 9_000 && (await getGear(db, "u4")).owned.length === 0 && (await balance("u3")) === before,
  );
  r = await buyGear(db, "u4", "gloves:blue");
  check("the same purchase works once the step works again", r.ok && r.wattsBalance === 6_500, r);
  const bought = await row("SELECT bought_at t FROM sparky_gear WHERE user_id = 'u4'");
  check("bought_at is in seconds", Math.abs(Number(bought?.t) - Date.now() / 1000) < 60, bought);
  check(
    "refused purchases log nothing",
    Number((await row("SELECT count(*) n FROM watts_transactions WHERE user_id = 'u1'"))?.n) === 1,
  );

  r = await buyGear(db, "u2", "suit:black");
  check("exactly enough buys the suit", r.ok && r.wattsBalance === 0, r);

  r = await buyGear(db, "u1", "glasses:amber");
  check("buy amber safety glasses", r.ok && r.wattsSpent === 4_000 && r.wattsBalance === 3_500, r);

  const wanted = {
    vest: "pink", hat: "navy", eyeShield: true, shirt: "tee-black", gloves: "red", glasses: "amber", suit: "black",
  };
  const saved = await saveOutfit(db, "u1", wanted);
  check(
    "saving puts back what isn't owned",
    JSON.stringify(saved) ===
      JSON.stringify({
        vest: "orange", hat: "white", eyeShield: false, shirt: "work", gloves: "red", glasses: "amber", suit: "none",
      }),
    saved,
  );
  check("an outfit saved before the glasses reads as none",
    (await saveOutfit(db, "u1", { vest: "orange", gloves: "red" })).glasses === "none");
  const gear = await getGear(db, "u1");
  check(
    "getGear: outfit, owned, balance, prices",
    gear.outfit?.gloves === "red" && gear.wattsBalance === 3_500 && gear.prices["suit:navy"] === 240_000 &&
      gear.prices["glasses:blue"] === 4_000 && gear.owned.join() === "glasses:amber,gloves:red",
    gear,
  );
  check("a garbage outfit saves as standard", (await saveOutfit(db, "u1", "nope")).gloves === "tan");
  check("never saved: outfit null", (await getGear(db, "u2")).outfit === null);
  check("the suit owner can wear it", (await saveOutfit(db, "u2", wanted)).suit === "black");
  check("but not a suit they don't own", (await saveOutfit(db, "u2", { ...wanted, suit: "tan" })).suit === "none");

  // The price list: every piece that isn't standard has one; the suit costs
  // the most, almost three months of study days.
  const pieces = [
    ...Object.entries(OUTFIT_CHOICES).flatMap(([part, choices]) => choices.map((c) => `${part}:${c}`)),
    "shield:on",
  ].filter((p) => !isFreePiece(p));
  check(
    "every piece has a price",
    pieces.every((p) => GEAR_PRICES[p] > 0) && Object.keys(GEAR_PRICES).length === pieces.length,
    pieces.filter((p) => !GEAR_PRICES[p]),
  );
  const suits = ["suit:tan", "suit:navy", "suit:black"];
  check("the three suits cost the most, all the same",
    suits.every((p) => GEAR_PRICES[p] === Math.max(...Object.values(GEAR_PRICES))));
  const days = GEAR_PRICES["suit:navy"] / STUDY_DAY_WATTS;
  check("the suit is almost three months of study days (80–90)", days > 80 && days < 90, days);

  console.log(`\nSparky's gear (server): ${passed} passed, ${failed} failed; the suit = ${days.toFixed(1)} study days`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
