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
  STANDARD_OUTFIT,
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

  for (const piece of [
    "vest:orange", "shield:off", "suit:none", "gloves:tan", "shirt:work", "hat:white", "glasses:none", "watch:none",
  ]) {
    check(`${piece} is free, never sold`, code(await buyGear(db, "u1", piece)) === "free_piece");
  }
  for (const piece of [
    "vest:purple", "__proto__", "toString", "", "suit:navy ", "suit:hotwork", "glasses:gold", "watch:platinum", "watch:",
    "vest:office", "shirt:dress",
  ]) {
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
    vest: "pink", hat: "navy", eyeShield: true, shirt: "tee-black", gloves: "red", glasses: "amber", watch: "gold",
    suit: "black", light: "red",
  };
  const saved = await saveOutfit(db, "u1", wanted);
  check(
    "saving puts back what isn't owned",
    JSON.stringify(saved) ===
      JSON.stringify({
        vest: "orange", hat: "white", eyeShield: false, shirt: "work", gloves: "red", glasses: "amber", watch: "none",
        suit: "none", light: "none",
      }),
    saved,
  );
  const older = await saveOutfit(db, "u1", { vest: "orange", gloves: "red" });
  check("an outfit saved before the glasses and the watch reads as none",
    older.glasses === "none" && older.watch === "none", older);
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

  // The office vests, dress shirts and watches.
  await addUser("u5", 30_000, 30_000);
  r = await buyGear(db, "u5", "watch:plastic");
  check("buy the plastic watch", r.ok && r.wattsSpent === 3_000 && r.wattsBalance === 27_000, r);
  r = await buyGear(db, "u5", "vest:office-navy");
  check("buy the navy office vest", r.ok && r.wattsSpent === 15_000 && r.wattsBalance === 12_000, r);
  r = await buyGear(db, "u5", "shirt:dress-white");
  check("buy the white dress shirt", r.ok && r.wattsSpent === 12_000 && r.wattsBalance === 0, r);
  const tx5 = (await client.execute("SELECT amount FROM watts_transactions WHERE user_id = 'u5' ORDER BY balance_after DESC"))
    .rows.map((t) => Number(t.amount));
  check("each one logged at its price", tx5.join() === "-3000,-15000,-12000", tx5);
  r = await buyGear(db, "u5", "watch:silver");
  check("the silver watch at 0 W: refused", code(r) === "not_enough_watts" && (await balance("u5")) === 0, r);
  check(
    "u5 owns the watch, the vest and the shirt",
    (await getGear(db, "u5")).owned.join() === "shirt:dress-white,vest:office-navy,watch:plastic",
  );

  const office = { ...STANDARD_OUTFIT, vest: "office-navy", shirt: "dress-white", watch: "plastic" };
  const dressed = await saveOutfit(db, "u5", office);
  check("saving keeps a watch they own", JSON.stringify(dressed) === JSON.stringify(office), dressed);
  check("but not one they don't own", (await saveOutfit(db, "u5", { ...office, watch: "silver" })).watch === "none");

  // An outfit stored before watches: no watch key at all.
  await client.execute({
    sql: "UPDATE users SET sparky_outfit = ? WHERE id = 'u5'",
    args: [JSON.stringify({
      vest: "office-navy", hat: "white", eyeShield: false, shirt: "dress-white", gloves: "tan", glasses: "none", suit: "none",
    })],
  });
  const stored = (await getGear(db, "u5")).outfit;
  check("a stored outfit with no watch key reads as no watch",
    stored?.watch === "none" && stored.vest === "office-navy" && stored.shirt === "dress-white", stored);

  // Caps, beanies and the red hat light (Dec 3).
  await addUser("u8", 20_000, 20_000);
  r = await buyGear(db, "u8", "hat:cap-red");
  check("buy the red cap", r.ok && r.wattsSpent === 5_000 && r.wattsBalance === 15_000, r);
  r = await buyGear(db, "u8", "hat:beanie-orange");
  check("buy the orange beanie", r.ok && r.wattsSpent === 5_000 && r.wattsBalance === 10_000, r);
  r = await buyGear(db, "u8", "light:red");
  check("buy the red hat light", r.ok && r.wattsSpent === 10_000 && r.wattsBalance === 0, r);
  r = await buyGear(db, "u8", "light:none");
  check("no light can't be bought (it's free)", !r.ok, r);
  check("u8 owns the cap, the beanie and the light",
    (await getGear(db, "u8")).owned.join() === "hat:beanie-orange,hat:cap-red,light:red");
  const capped = await saveOutfit(db, "u8", { ...STANDARD_OUTFIT, hat: "cap-red", light: "red" });
  check("saving keeps a cap and a light they own", capped.hat === "cap-red" && capped.light === "red", capped);
  check("but not a cap they don't own", (await saveOutfit(db, "u8", { ...STANDARD_OUTFIT, hat: "cap-navy" })).hat === "white");
  check("a light they don't own comes off", (await saveOutfit(db, "u1", { ...STANDARD_OUTFIT, light: "red" })).light === "none");
  check("an unknown light reads as none", (await saveOutfit(db, "u8", { ...STANDARD_OUTFIT, light: "blue" })).light === "none");
  check("an outfit saved before the light reads as none", stored?.light === "none", stored);

  // The luxury watches need every Watt.
  await addUser("u6", 499_999, 2_000_000);
  r = await buyGear(db, "u6", "watch:gold");
  check(
    "the gold watch at 1 W short: refused, nothing taken, not owned",
    !r.ok && r.code === "not_enough_watts" && r.price === 500_000 && (await balance("u6")) === 499_999 &&
      (await getGear(db, "u6")).owned.length === 0,
    r,
  );
  r = await buyGear(db, "u6", "watch:diamond");
  check("the diamond watch at 499,999 W: refused",
    !r.ok && r.code === "not_enough_watts" && r.price === 1_000_000 && (await balance("u6")) === 499_999, r);
  await client.execute("UPDATE users SET watts_balance = watts_balance + 1 WHERE id = 'u6'");
  r = await buyGear(db, "u6", "watch:gold");
  check("exactly enough buys the gold watch", r.ok && r.wattsSpent === 500_000 && r.wattsBalance === 0, r);
  await addUser("u7", 1_000_000, 1_000_000);
  r = await buyGear(db, "u7", "watch:diamond");
  check("exactly enough buys the diamond watch", r.ok && r.wattsSpent === 1_000_000 && r.wattsBalance === 0, r);
  check("buying a luxury watch never lowers lifetime Watts",
    (await lifetime("u6")) === 2_000_000 && (await lifetime("u7")) === 1_000_000);

  // The price list: every piece that isn't standard has one; the suits cost
  // the most of the clothes (almost three months of study days), the luxury
  // watches more.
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
  const clothes = Object.entries(GEAR_PRICES).filter(([p]) => !p.startsWith("watch:")).map(([, w]) => w);
  check("the three suits cost the most of the clothes, all the same",
    suits.every((p) => GEAR_PRICES[p] === Math.max(...clothes)));
  const days = GEAR_PRICES["suit:navy"] / STUDY_DAY_WATTS;
  check("the suit is almost three months of study days (80–90)", days > 80 && days < 90, days);

  // The new pieces, at their prices, and the choices in the order sparkypass-ui 0.4.2 lists them
  // (typed in here: a change in the art needs this list changed too).
  const priced = (pieces: string[], watts: number) => pieces.every((p) => GEAR_PRICES[p] === watts);
  check("dress shirts 12,000 W each", priced(["shirt:dress-blue", "shirt:dress-navy", "shirt:dress-white"], 12_000));
  check("office vests 15,000 W each",
    priced(["vest:office-navy", "vest:office-black", "vest:office-gray", "vest:office-tan"], 15_000));
  check(
    "watches: plastic 3,000, silver 25,000, gold 500,000, diamond 1,000,000",
    GEAR_PRICES["watch:plastic"] === 3_000 && GEAR_PRICES["watch:silver"] === 25_000 &&
      GEAR_PRICES["watch:gold"] === 500_000 && GEAR_PRICES["watch:diamond"] === 1_000_000,
  );
  check("the diamond watch costs the most of anything",
    GEAR_PRICES["watch:diamond"] === Math.max(...Object.values(GEAR_PRICES)) &&
      GEAR_PRICES["watch:gold"] > GEAR_PRICES["suit:navy"]);
  const goldDays = GEAR_PRICES["watch:gold"] / STUDY_DAY_WATTS;
  const diamondDays = GEAR_PRICES["watch:diamond"] / STUDY_DAY_WATTS;
  check("the gold watch is about six months of study days (170–190)", goldDays > 170 && goldDays < 190, goldDays);
  check("the diamond watch is about a year of study days (350–370)", diamondDays > 350 && diamondDays < 370, diamondDays);
  check(
    "the new vests, shirts and watches in the order the art lists them",
    OUTFIT_CHOICES.vest.join() === "orange,green,black,yellow,pink,office-navy,office-black,office-gray,office-tan" &&
      OUTFIT_CHOICES.shirt.join() ===
        "work,flannel,denim,tee-white,tee-gray,tee-black,tee-pink,polo-navy,polo-black,polo-blue,polo-red," +
          "dress-blue,dress-navy,dress-white" &&
      OUTFIT_CHOICES.watch.join() === "none,plastic,silver,gold,diamond" &&
      STANDARD_OUTFIT.watch === "none",
    OUTFIT_CHOICES,
  );
  check(
    "the hats and the light in the order sparkypass-ui 0.4.3 lists them",
    OUTFIT_CHOICES.hat.join() ===
      "white,navy,cap-black,cap-navy,cap-red,cap-gray,beanie-black,beanie-gray,beanie-orange,beanie-navy" &&
      OUTFIT_CHOICES.light.join() === "none,red" && STANDARD_OUTFIT.light === "none" && STANDARD_OUTFIT.hat === "white",
    OUTFIT_CHOICES,
  );
  check("caps and beanies 5,000 W each, the hat light 10,000 W",
    priced(OUTFIT_CHOICES.hat.filter((h) => h.startsWith("cap-") || h.startsWith("beanie-")).map((h) => `hat:${h}`), 5_000) &&
      GEAR_PRICES["light:red"] === 10_000);

  console.log(`\nSparky's gear (server): ${passed} passed, ${failed} failed; the suit = ${days.toFixed(1)} study days`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
