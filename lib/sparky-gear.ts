// Sparky's gear: users dress their Sparky in the app (Profile → Sparky's gear)
// and pay for each piece with Watts. The standard outfit (orange vest, white
// hard hat, slate work shirt, tan gloves, no safety glasses, no watch) is free.
// A hat is a hard hat, a ball cap or a knit beanie; the eye shield and the hat
// light clip onto a hard hat (the app draws them only there).
//
// Spending takes from users.watts_balance only. users.watts_lifetime, and the
// rank that comes from it, never go down.
//
// The pieces mirror the app's art (sparkypass-ui, scripts/sparky-poses.py) and
// the prices mirror the app's copy (sparkypass-mobile src/lib/sparky-gear.ts).
// Keep the three in lockstep; GET /api/gear sends these prices, so the app
// shows what this file charges.
import { and, eq, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db as appDb, sparkyGear, users } from "@/lib/db";

/** Watts a day of steady studying earns: the Daily (4 of 5 right × 277 W)
 *  plus one 10-question quiz (8 of 10 right × 208 W). The prices are set in
 *  study days with it. */
export const STUDY_DAY_WATTS = 4 * 277 + 8 * 208; // 2,772

/** What each piece costs, in Watts. A piece is "<part>:<choice>". */
export const GEAR_PRICES: Readonly<Record<string, number>> = Object.freeze({
  // Gloves: about a day of studying each.
  "gloves:gray": 2_500,
  "gloves:black": 2_500,
  "gloves:blue": 2_500,
  "gloves:green": 2_500,
  "gloves:red": 2_500,
  "gloves:lime": 2_500,
  // Plastic watch: about a day.
  "watch:plastic": 3_000,
  // Safety glasses: about a day and a half.
  "glasses:clear": 4_000,
  "glasses:smoke": 4_000,
  "glasses:amber": 4_000,
  "glasses:blue": 4_000,
  "glasses:red": 4_000,
  // Ball caps and knit beanies: about two days.
  "hat:cap-black": 5_000,
  "hat:cap-navy": 5_000,
  "hat:cap-red": 5_000,
  "hat:cap-gray": 5_000,
  "hat:beanie-black": 5_000,
  "hat:beanie-gray": 5_000,
  "hat:beanie-orange": 5_000,
  "hat:beanie-navy": 5_000,
  // T-shirts: about two days.
  "shirt:tee-white": 5_000,
  "shirt:tee-gray": 5_000,
  "shirt:tee-black": 5_000,
  "shirt:tee-pink": 5_000,
  // Polo shirts: about two and a half days.
  "shirt:polo-navy": 7_000,
  "shirt:polo-black": 7_000,
  "shirt:polo-blue": 7_000,
  "shirt:polo-red": 7_000,
  // Vests: about three days.
  "vest:green": 8_000,
  "vest:black": 8_000,
  "vest:yellow": 8_000,
  "vest:pink": 8_000,
  // The red hat light: about four days.
  "light:red": 10_000,
  // Long-sleeved shirts: about four days.
  "shirt:flannel": 11_000,
  "shirt:denim": 11_000,
  // Dress shirts: about four days.
  "shirt:dress-blue": 12_000,
  "shirt:dress-navy": 12_000,
  "shirt:dress-white": 12_000,
  // Office vests: about five and a half days.
  "vest:office-navy": 15_000,
  "vest:office-black": 15_000,
  "vest:office-gray": 15_000,
  "vest:office-tan": 15_000,
  // Navy hard hat: about five days. Eye shield: about a week.
  "hat:navy": 15_000,
  "shield:on": 20_000,
  // Silver watch: about nine days.
  "watch:silver": 25_000,
  // The hot work suits, the exclusive pieces: almost three months each (about
  // 87 study days). Tan is the classic; navy and black are the CAT 4 kit.
  "suit:tan": 240_000,
  "suit:navy": 240_000,
  "suit:black": 240_000,
  // The luxury watches: gold about six months, diamond about a year.
  "watch:gold": 500_000,
  "watch:diamond": 1_000_000,
});

export interface SparkyOutfit {
  vest: string;
  hat: string;
  eyeShield: boolean;
  shirt: string;
  gloves: string;
  glasses: string;
  /** On the raised arm's wrist. A suit's rubber gauntlets cover it. */
  watch: string;
  suit: string;
  /** A work light clipped to the front of the hard hat ("none": none). */
  light: string;
}

export const STANDARD_OUTFIT: Readonly<SparkyOutfit> = Object.freeze({
  vest: "orange",
  hat: "white",
  eyeShield: false,
  shirt: "work",
  gloves: "tan",
  glasses: "none",
  watch: "none",
  suit: "none",
  light: "none",
});

/** Every choice of each part, the standard one first. */
export const OUTFIT_CHOICES: Readonly<Record<Exclude<keyof SparkyOutfit, "eyeShield">, readonly string[]>> = {
  vest: ["orange", "green", "black", "yellow", "pink", "office-navy", "office-black", "office-gray", "office-tan"],
  hat: ["white", "navy", "cap-black", "cap-navy", "cap-red", "cap-gray", "beanie-black", "beanie-gray", "beanie-orange",
    "beanie-navy"],
  shirt: ["work", "flannel", "denim", "tee-white", "tee-gray", "tee-black", "tee-pink", "polo-navy", "polo-black", "polo-blue", "polo-red",
    "dress-blue", "dress-navy", "dress-white"],
  gloves: ["tan", "gray", "black", "blue", "green", "red", "lime"],
  glasses: ["none", "clear", "smoke", "amber", "blue", "red"],
  watch: ["none", "plastic", "silver", "gold", "diamond"],
  suit: ["none", "tan", "navy", "black"],
  light: ["none", "red"],
};

/** The pieces an outfit is made of, standard ones included. */
export function outfitPieces(o: SparkyOutfit): string[] {
  return [
    `vest:${o.vest}`,
    `hat:${o.hat}`,
    `shield:${o.eyeShield ? "on" : "off"}`,
    `light:${o.light}`,
    `shirt:${o.shirt}`,
    `gloves:${o.gloves}`,
    `glasses:${o.glasses}`,
    `watch:${o.watch}`,
    `suit:${o.suit}`,
  ];
}

/** A piece every user has without buying it. */
export function isFreePiece(piece: string): boolean {
  return outfitPieces(STANDARD_OUTFIT).includes(piece);
}

/** A received or stored outfit made safe: anything unknown or missing (like the
 *  watch in an outfit saved before watches) is the standard piece. */
export function normalizeOutfit(value: unknown): SparkyOutfit {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const pick = (part: Exclude<keyof SparkyOutfit, "eyeShield">): string =>
    typeof v[part] === "string" && OUTFIT_CHOICES[part].includes(v[part] as string)
      ? (v[part] as string)
      : STANDARD_OUTFIT[part];
  return {
    vest: pick("vest"),
    hat: pick("hat"),
    eyeShield: typeof v.eyeShield === "boolean" ? v.eyeShield : STANDARD_OUTFIT.eyeShield,
    shirt: pick("shirt"),
    gloves: pick("gloves"),
    glasses: pick("glasses"),
    watch: pick("watch"),
    suit: pick("suit"),
    light: pick("light"),
  };
}

/** The outfit with every piece the user doesn't own put back to the standard one. */
export function wearableOutfit(o: SparkyOutfit, owned: Iterable<string>): SparkyOutfit {
  const have = new Set(owned);
  const ok = (piece: string) => isFreePiece(piece) || have.has(piece);
  return {
    vest: ok(`vest:${o.vest}`) ? o.vest : STANDARD_OUTFIT.vest,
    hat: ok(`hat:${o.hat}`) ? o.hat : STANDARD_OUTFIT.hat,
    eyeShield: o.eyeShield && ok("shield:on"),
    shirt: ok(`shirt:${o.shirt}`) ? o.shirt : STANDARD_OUTFIT.shirt,
    gloves: ok(`gloves:${o.gloves}`) ? o.gloves : STANDARD_OUTFIT.gloves,
    glasses: ok(`glasses:${o.glasses}`) ? o.glasses : STANDARD_OUTFIT.glasses,
    watch: ok(`watch:${o.watch}`) ? o.watch : STANDARD_OUTFIT.watch,
    suit: ok(`suit:${o.suit}`) ? o.suit : STANDARD_OUTFIT.suit,
    light: ok(`light:${o.light}`) ? o.light : STANDARD_OUTFIT.light,
  };
}

// ── the database ─────────────────────────────────────────────────────────────
// Each function takes the database, so a test can hand it a local one.

type Db = typeof appDb;

export async function ownedPieces(db: Db, userId: string): Promise<string[]> {
  const rows = await db
    .select({ piece: sparkyGear.piece })
    .from(sparkyGear)
    .where(eq(sparkyGear.userId, userId));
  return rows.map((r: { piece: string }) => r.piece).sort();
}

async function balanceOf(db: Db, userId: string): Promise<number> {
  const [u] = await db
    .select({ wattsBalance: users.wattsBalance })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return u?.wattsBalance ?? 0;
}

export interface GearState {
  owned: string[];
  /** What their Sparky wears, as last saved; null when it was never saved. */
  outfit: SparkyOutfit | null;
  wattsBalance: number;
  prices: Readonly<Record<string, number>>;
}

export async function getGear(db: Db, userId: string): Promise<GearState> {
  const [u] = await db
    .select({ wattsBalance: users.wattsBalance, sparkyOutfit: users.sparkyOutfit })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const owned = await ownedPieces(db, userId);
  let outfit: SparkyOutfit | null = null;
  if (u?.sparkyOutfit) {
    try {
      outfit = wearableOutfit(normalizeOutfit(JSON.parse(u.sparkyOutfit)), owned);
    } catch {
      outfit = null;
    }
  }
  return { owned, outfit, wattsBalance: u?.wattsBalance ?? 0, prices: GEAR_PRICES };
}

export type BuyResult =
  | { ok: true; piece: string; wattsSpent: number; wattsBalance: number; owned: string[] }
  | { ok: false; code: "unknown_piece" | "free_piece" }
  | { ok: false; code: "owned"; wattsBalance: number; owned: string[] }
  | { ok: false; code: "not_enough_watts"; price: number; wattsBalance: number };

/** Buy one piece, all or nothing: one batch (one transaction) takes the Watts,
 *  adds the piece and logs it, so an error part way changes nothing.
 *  1. Take the price from watts_balance, only if the balance covers it and
 *     the user doesn't own the piece yet (so a double tap pays once).
 *  2. Add the piece, only if step 1 took the Watts (changes() = 1).
 *  3. Log the purchase, only if step 2 added the piece.
 *  When step 1 takes nothing, the reads after the batch say why. */
export async function buyGear(db: Db, userId: string, piece: string): Promise<BuyResult> {
  if (isFreePiece(piece)) return { ok: false, code: "free_piece" };
  const price = Object.prototype.hasOwnProperty.call(GEAR_PRICES, piece) ? GEAR_PRICES[piece] : undefined;
  if (price === undefined) return { ok: false, code: "unknown_piece" };
  // The batch below needs the libsql driver (production, and TURSO_DATABASE_URL=file:… locally).
  // The better-sqlite3 fallback would run the inserts outside any transaction, so stop first.
  if (typeof (db as { batch?: unknown }).batch !== "function") {
    throw new Error("buyGear needs the libsql driver: set TURSO_DATABASE_URL (file:local.db works locally)");
  }

  const now = new Date();
  const nowSeconds = Math.floor(now.getTime() / 1000); // timestamp columns hold seconds
  const notOwned = sql`NOT EXISTS (SELECT 1 FROM ${sparkyGear} WHERE ${sparkyGear.userId} = ${userId} AND ${sparkyGear.piece} = ${piece})`;
  const [paid] = await db.batch([
    db
      .update(users)
      .set({ wattsBalance: sql`${users.wattsBalance} - ${price}`, updatedAt: now })
      .where(and(eq(users.id, userId), sql`${users.wattsBalance} >= ${price}`, notOwned))
      .returning({ wattsBalance: users.wattsBalance }),
    db.run(sql`INSERT INTO sparky_gear (user_id, piece, watts_spent, bought_at)
      SELECT ${userId}, ${piece}, ${price}, ${nowSeconds} WHERE changes() = 1`),
    db.run(sql`INSERT INTO watts_transactions
        (id, user_id, type, amount, balance_after, voltage_at_time, amps_at_time, description, created_at)
      SELECT ${uuidv4()}, ${userId}, 'gear_purchase', ${-price}, watts_balance, 0, 0, ${`Sparky's gear: ${piece}`}, ${nowSeconds}
      FROM users WHERE id = ${userId} AND changes() = 1`),
  ]);

  const owned = await ownedPieces(db, userId);
  if ((paid as { wattsBalance: number }[]).length === 0) {
    const wattsBalance = await balanceOf(db, userId);
    return owned.includes(piece)
      ? { ok: false, code: "owned", wattsBalance, owned }
      : { ok: false, code: "not_enough_watts", price, wattsBalance };
  }
  if (!owned.includes(piece)) {
    // Can't happen while step 2 follows step 1 in one transaction; say so loudly if it ever does.
    console.error(`Sparky's gear: ${userId} paid ${price} W for ${piece} but it wasn't added`);
  }
  return { ok: true, piece, wattsSpent: price, wattsBalance: (paid as { wattsBalance: number }[])[0].wattsBalance, owned };
}

/** Save what their Sparky wears. Pieces they don't own are put back to the
 *  standard ones, so the saved outfit is always one they can wear. */
export async function saveOutfit(db: Db, userId: string, value: unknown): Promise<SparkyOutfit> {
  const outfit = wearableOutfit(normalizeOutfit(value), await ownedPieces(db, userId));
  await db
    .update(users)
    .set({ sparkyOutfit: JSON.stringify(outfit), updatedAt: new Date() })
    .where(eq(users.id, userId));
  return outfit;
}
