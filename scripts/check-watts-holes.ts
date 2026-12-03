// The Watts holes, closed (lib/watts.ts, lib/award-session.ts, lib/review-award.ts,
// lib/resistance.ts), checked against a throwaway local database built from
// drizzle/*.sql: a fresh SQLite file, or a throwaway sqld on this Mac (the
// server Turso runs). Never Turso itself. Run from the repo root:
//   npx tsx scripts/check-watts-holes.ts /tmp/watts-check.db
//   ~/.turso/sqld --db-path /tmp/watts-sqld --http-listen-addr 127.0.0.1:8898 &
//   npx tsx scripts/check-watts-holes.ts http://127.0.0.1:8898
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@libsql/client";

const target = process.argv[2];
const localServer = /^http:\/\/127\.0\.0\.1:\d+$/.test(target ?? "");
if (!target || (!localServer && /^[a-z]+:/i.test(target))) {
  throw new Error("usage: check-watts-holes.ts <new .db file | http://127.0.0.1:<port>> (never a remote database)");
}
if (!localServer && existsSync(target)) throw new Error(`${target} exists: give a path for a NEW file`);
const url = localServer ? target : `file:${target}`;
// lib/db reads this when first imported, so it is set before the imports below.
process.env.TURSO_DATABASE_URL = url;
delete process.env.TURSO_AUTH_TOKEN;
const client = createClient({ url });

let failed = 0;
let passed = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  if (ok) passed++;
  else {
    failed++;
    console.log("✗", name, detail);
  }
}
const one = async (sql: string, ...args: (string | number)[]) =>
  (await client.execute({ sql, args })).rows[0] as Record<string, unknown> | undefined;
const balance = async (id: string) => Number((await one("SELECT watts_balance b FROM users WHERE id = ?", id))?.b);
const lifetime = async (id: string) => Number((await one("SELECT watts_lifetime l FROM users WHERE id = ?", id))?.l);
const ledger = async (id: string) => Number((await one("SELECT count(*) n FROM watts_transactions WHERE user_id = ?", id))?.n);

async function buildSchema() {
  const tables = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).rows;
  if (tables.length) throw new Error("refusing to run: the database isn't empty; use a fresh one");
  const dir = join(process.cwd(), "drizzle");
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) {
    const text = readFileSync(join(dir, f), "utf8");
    for (const part of text.split(/-->\s*statement-breakpoint|;\s*$/m)) {
      const sql = part.replace(/^\s*--.*$/gm, "").trim();
      if (!sql) continue;
      try {
        await client.execute(sql);
      } catch {
        // Hand-written migrations repeat columns the generated ones made; the
        // columns this check needs are asserted below.
      }
    }
  }
  const cols = async (t: string) => (await client.execute(`PRAGMA table_info(${t})`)).rows.map((r) => String(r.name));
  const need: Record<string, string[]> = {
    users: ["id", "email", "watts_balance", "watts_lifetime", "xp", "last_penalty_date", "last_study_date", "study_streak",
      "watts_day", "watts_day_earned", "watts_award_rev", "throne_last_completed_at", "scrolls_dodged"],
    study_sessions: ["id", "user_id", "session_type", "started_at", "ended_at", "watts_earned"],
    watts_transactions: ["id", "user_id", "amount", "balance_after", "source_session_id"],
  };
  for (const [t, c] of Object.entries(need)) {
    const have = await cols(t);
    const missing = c.filter((x) => !have.includes(x));
    if (missing.length) throw new Error(`schema from drizzle/*.sql lacks ${t}.${missing.join(", ")}`);
  }
}

async function addUser(id: string, watts: number) {
  await client.execute({
    sql: `INSERT INTO users (id, email, name, watts_balance, watts_lifetime, xp, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
    args: [id, `${id}@example.test`, id, watts, watts, watts],
  });
}
async function addSession(id: string, userId: string, type = "quiz") {
  await client.execute({
    sql: "INSERT INTO study_sessions (id, user_id, session_type, started_at) VALUES (?, ?, ?, ?)",
    args: [id, userId, type, Math.floor(Date.now() / 1000) - 600],
  });
}

async function main() {
  await buildSchema();
  const { calculateWattsServerSide, clampSessionCounts, activityForSession } = await import("@/lib/watts");
  const { completeReviewSession } = await import("@/lib/review-award");
  const { awardSession } = await import("@/lib/award-session");
  const { applyResistanceForUser } = await import("@/lib/resistance");

  // ── Real sessions pay exactly what they paid before ──
  check("a 100-question quiz, all right: 20,800", calculateWattsServerSide("quiz_complete", 100, 100) === 20_800);
  check("a 10-question quiz, 6 right (fail): half", calculateWattsServerSide("quiz_complete", 6, 10) === 624);
  check("the Daily, 5/5: 1,385", calculateWattsServerSide("daily_challenge", 5, 5) === 1_385);
  check("Index Trace, biggest deck 275/275: 3,300", calculateWattsServerSide("index_sniper", 275, 275) === 3_300);
  check("Calc Trainer 14/14: 2,912 (as before)", calculateWattsServerSide("calc_trainer", 14, 14) === 2_912);
  check("Load Calculator 17/17: 4,080", calculateWattsServerSide("load_calculator", 17, 17) === 4_080);
  check("Porta Jon, a 250 streak: 25,000", calculateWattsServerSide("porta_jon", 250, 251) === 25_000);
  check("a 50-card review: 13,850", calculateWattsServerSide("review_complete", 50, 50) === 13_850);

  // ── Made-up counts are cut to a real session's size ──
  check("1,000/1,000 quiz pays a 100-question quiz", calculateWattsServerSide("quiz_complete", 1000, 1000) === 20_800);
  check("a 100-question 'Daily' pays 10 at most", calculateWattsServerSide("daily_challenge", 100, 100) === 2_770);
  check("Porta Jon stops at 300", calculateWattsServerSide("porta_jon", 1e9, 1e9) === 30_000);
  check("Infinity is cut, NaN is 0", clampSessionCounts("quiz_complete", Infinity, Infinity).correct === 100 &&
    clampSessionCounts("quiz_complete", NaN, "x").answered === 0);
  check("negative and fractional counts", JSON.stringify(clampSessionCounts("quiz_complete", 9.9, -3)) === '{"answered":9,"correct":0}');
  check("correct never above answered", clampSessionCounts("quiz_complete", 5, 50).correct === 5);

  // ── The stored session type decides the rate ──
  check("a quiz can't claim the circuit breaker's 480", activityForSession("quiz", "circuit_breaker_clear") === "quiz_complete");
  check("a quiz can't claim the Daily's 277", activityForSession("quiz", "daily_challenge") === "quiz_complete");
  check("a quiz can't claim review rates", activityForSession("quiz", "review_complete") === "quiz_complete");
  for (const a of ["quiz_complete", "porta_jon", "index_sniper", "calc_trainer"]) {
    check(`a quiz session can be ${a}`, activityForSession("quiz", a) === a);
  }
  check("a Daily stays a Daily", activityForSession("daily_challenge", "porta_jon") === "daily_challenge" &&
    activityForSession("daily_challenge", undefined) === "daily_challenge");
  check("a load-calculator session is always load_calculator", activityForSession("load_calculator", "quiz_complete") === "load_calculator");
  check("an unknown session type pays as a quiz", activityForSession("nope", "circuit_breaker_clear") === "quiz_complete");
  check("no activity sent: the session's own", activityForSession("quiz", undefined) === "quiz_complete");

  // ── Review routes: only a session the app opened, once ──
  await addUser("r1", 1_000);
  let r = await completeReviewSession("r1", "made-up-id", "review_complete", 1000, 1000);
  check("a made-up session pays nothing", r.status === "session_not_found" && (await balance("r1")) === 1_000 && (await ledger("r1")) === 0, r);
  await addUser("someone-else", 0);
  await addSession("s-other", "someone-else");
  r = await completeReviewSession("r1", "s-other", "review_complete", 10, 10);
  check("another user's session pays nothing", r.status === "session_not_found" && (await balance("r1")) === 1_000, r);
  await addSession("s1", "r1");
  r = await completeReviewSession("r1", "s1", "weak_spots_complete", 10, 8);
  check("a real weak-spots drill: 8 x 120", r.status === "awarded" && r.wattsEarned === 960 && (await balance("r1")) === 1_960 &&
    (await lifetime("r1")) === 1_960, r);
  r = await completeReviewSession("r1", "s1", "weak_spots_complete", 10, 10);
  check("sent again: what it paid, nothing more", r.status === "already_ended" && r.wattsEarned === 960 && (await balance("r1")) === 1_960, r);
  await addSession("s2", "r1");
  const both = await Promise.all([
    completeReviewSession("r1", "s2", "review_complete", 1000, 1000),
    completeReviewSession("r1", "s2", "review_complete", 1000, 1000),
  ]);
  check("two at once pay once, capped at a 50-card deck", both.filter((x) => x.status === "awarded").length === 1 &&
    (await balance("r1")) === 1_960 + 13_850, both);
  check("one ledger row per paid session", (await ledger("r1")) === 2);

  // ── The balance moves in SQL: a spend at the same moment isn't undone ──
  await addUser("r2", 10_000);
  await addSession("s3", "r2");
  await Promise.all([
    completeReviewSession("r2", "s3", "review_complete", 10, 10),
    client.execute("UPDATE users SET watts_balance = watts_balance - 8000 WHERE id = 'r2' AND watts_balance >= 8000"),
  ]);
  check("award + purchase together: both count", (await balance("r2")) === 10_000 + 2_770 - 8_000, await balance("r2"));

  // ── awardSession (PATCH /api/sessions and offline sync) ──
  await addUser("a1", 0);
  await addSession("q1", "a1");
  let a = await awardSession({
    userId: "a1", sessionId: "q1", activityType: "quiz_complete", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 5000, questionsCorrect: 5000,
  });
  const q1Paid = Number((await one("SELECT amount a FROM watts_transactions WHERE source_session_id = 'q1'"))?.a);
  check("a quiz claiming 5,000 answers pays a 100-question quiz", a.awarded && q1Paid === 20_800, { a, q1Paid });
  const stored = await one("SELECT questions_answered n, questions_correct c FROM study_sessions WHERE id = 'q1'");
  check("the stored counts are the cut ones", Number(stored?.n) === 100 && Number(stored?.c) === 100, stored);
  await addSession("q2", "a1");
  const future = new Date(Date.now() + 30 * 86_400_000);
  a = await awardSession({
    userId: "a1", sessionId: "q2", activityType: "quiz_complete", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 10, questionsCorrect: 10, at: future,
  });
  const lsd = Number((await one("SELECT last_study_date d FROM users WHERE id = 'a1'"))?.d);
  check("an end time in the future is today, not next month", lsd * 1000 <= Date.now() + 5_000, new Date(lsd * 1000));
  a = await awardSession({
    userId: "a1", sessionId: "q-missing", activityType: "quiz_complete", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 10, questionsCorrect: 10,
  });
  check("awardSession: a made-up session pays nothing", !a.awarded && a.wattsEarned === 0, a);

  // ── Resistance: once a day, and never from a stale balance ──
  await addUser("p1", 5_000);
  await client.execute({
    sql: "UPDATE users SET last_study_date = ?, last_penalty_date = NULL WHERE id = 'p1'",
    args: [Math.floor(Date.now() / 1000) - 5 * 86_400],
  });
  const pens = await Promise.all([applyResistanceForUser("p1"), applyResistanceForUser("p1")]);
  const applied = pens.filter((p) => p?.applied).length;
  const after = await balance("p1");
  check("two penalty checks at once charge once", applied === 1 && after < 5_000, { applied, after, pens });
  const charged = 5_000 - after;
  check("the penalty is logged with the right balance", (await ledger("p1")) >= 1 &&
    Number((await one("SELECT balance_after b FROM watts_transactions WHERE user_id = 'p1' LIMIT 1"))?.b) === after);
  await addUser("p2", 5_000);
  await client.execute({
    sql: "UPDATE users SET last_study_date = ?, last_penalty_date = NULL WHERE id = 'p2'",
    args: [Math.floor(Date.now() / 1000) - 5 * 86_400],
  });
  await Promise.all([
    applyResistanceForUser("p2"),
    client.execute("UPDATE users SET watts_balance = watts_balance + 1000 WHERE id = 'p2'"),
  ]);
  check("a penalty and an award together: both count", (await balance("p2")) === 5_000 + 1_000 - charged, await balance("p2"));
  check("a second check the same day does nothing", (await applyResistanceForUser("p1"))?.alreadyCheckedToday === true &&
    (await balance("p1")) === after);

  // ── Back-dated sessions are believed only 7 days back ──
  await addUser("b1", 0);
  await addSession("bq1", "b1");
  await awardSession({
    userId: "b1", sessionId: "bq1", activityType: "quiz_complete", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 10, questionsCorrect: 10, at: new Date("2000-01-01T12:00:00Z"),
  });
  const endedB = Number((await one("SELECT ended_at e FROM study_sessions WHERE id = 'bq1'"))?.e) * 1000;
  check("an end time in 2000 counts as 7 days ago at most", endedB >= Date.now() - 7 * 86_400_000 - 60_000, new Date(endedB));
  await addSession("bq2", "b1");
  const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000);
  await awardSession({
    userId: "b1", sessionId: "bq2", activityType: "quiz_complete", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 10, questionsCorrect: 10, at: threeDaysAgo,
  });
  const endedB2 = Number((await one("SELECT ended_at e FROM study_sessions WHERE id = 'bq2'"))?.e);
  check("a real offline session 3 days ago keeps its day", Math.abs(endedB2 - Math.floor(threeDaysAgo.getTime() / 1000)) <= 1);

  // ── A streak milestone pays once, even with many sessions ending at once ──
  await addUser("m1", 0);
  const yesterday = Math.floor((Date.now() - 86_400_000) / 1000);
  await client.execute({ sql: "UPDATE users SET study_streak = 29, best_study_streak = 29, last_study_date = ? WHERE id = 'm1'", args: [yesterday] });
  const ms = Array.from({ length: 10 }, (_, i) => `m1-s${i}`);
  for (const id of ms) await addSession(id, "m1");
  await Promise.all(ms.map((id) => awardSession({
    userId: "m1", sessionId: id, activityType: "quiz_complete", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 0, questionsCorrect: 0,
  })));
  const milestones = Number((await one("SELECT count(*) n FROM watts_transactions WHERE user_id = 'm1' AND type = 'streak_milestone'"))?.n);
  const streak = Number((await one("SELECT study_streak s FROM users WHERE id = 'm1'"))?.s);
  check("10 sessions ending at once on day 30: one milestone", milestones === 1 && streak === 30, { milestones, streak });
  check("and the balance is that one bonus", (await balance("m1")) === Number((await one("SELECT amount a FROM watts_transactions WHERE user_id = 'm1' AND type = 'streak_milestone'"))?.a));

  // ── Porta Jon: once per 2 hours on every path ──
  await addUser("pj", 0);
  const pjs = Array.from({ length: 5 }, (_, i) => `pj-s${i}`);
  for (const id of pjs) await addSession(id, "pj");
  const pjr = await Promise.all(pjs.map((id) => awardSession({
    userId: "pj", sessionId: id, activityType: "porta_jon", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 3, questionsCorrect: 3,
  })));
  const scrolls = Number((await one("SELECT scrolls_dodged s FROM users WHERE id = 'pj'"))?.s);
  const pjLedger = (await client.execute("SELECT type, amount FROM watts_transactions WHERE user_id = 'pj'")).rows;
  check("5 Porta Jon runs at once: one counts as a challenge", scrolls === 1 &&
    pjLedger.filter((r) => Number(r.amount) === 350).length === 1, { scrolls, pjLedger, pjr: pjr.map((x) => x.wattsEarned) });
  check("the other 4: Porta Jon's rate (3 x 100), no Royal Flush", pjLedger.filter((r) => r.type === "porta_jon" && Number(r.amount) === 300).length === 4, pjLedger);
  const stampNow = Number((await one("SELECT throne_last_completed_at t FROM users WHERE id = 'pj'"))?.t);
  await addSession("pj-back", "pj");
  await awardSession({
    userId: "pj", sessionId: "pj-back", activityType: "porta_jon", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 3, questionsCorrect: 3, at: new Date("2000-01-01T12:00:00Z"),
  });
  check("a back-dated run can't get past the cooldown", Number((await one("SELECT scrolls_dodged s FROM users WHERE id = 'pj'"))?.s) === 1 &&
    Number((await one("SELECT throne_last_completed_at t FROM users WHERE id = 'pj'"))?.t) === stampNow);
  // Offline runs keep their play time: 10 h ago stamped, then runs played 5 h, 4 h and 2 h ago.
  await client.execute({ sql: "UPDATE users SET throne_last_completed_at = ? WHERE id = 'pj'", args: [Math.floor(Date.now() / 1000) - 10 * 3600] });
  for (const [id, hoursAgo] of [["pj-o1", 5], ["pj-o2", 4], ["pj-o3", 2]] as const) {
    await addSession(id, "pj");
    await awardSession({
      userId: "pj", sessionId: id, activityType: "porta_jon", sessionType: "quiz", categorySlug: null,
      questionsAnswered: 3, questionsCorrect: 3, at: new Date(Date.now() - hoursAgo * 3600_000),
    });
  }
  const scrollsAfter = Number((await one("SELECT scrolls_dodged s FROM users WHERE id = 'pj'"))?.s);
  const stampAfter = Number((await one("SELECT throne_last_completed_at t FROM users WHERE id = 'pj'"))?.t);
  check("offline runs 5 h and 2 h ago count, the one 4 h ago (1 h later) doesn't", scrollsAfter === 3 &&
    Math.abs(stampAfter - (Math.floor(Date.now() / 1000) - 2 * 3600)) <= 5, { scrollsAfter, stampAfter });

  // ── Load Calculator replays of one scenario ending at once still decay ──
  await addUser("lc", 0);
  for (const id of ["lc-1", "lc-2"]) {
    await client.execute({
      sql: "INSERT INTO study_sessions (id, user_id, session_type, category_slug, started_at) VALUES (?, 'lc', 'load_calculator', 'warehouse-9', ?)",
      args: [id, Math.floor(Date.now() / 1000) - 600],
    });
  }
  const lcr = await Promise.all(["lc-1", "lc-2"].map((id) => awardSession({
    userId: "lc", sessionId: id, activityType: "load_calculator", sessionType: "load_calculator", categorySlug: "warehouse-9",
    questionsAnswered: 17, questionsCorrect: 17,
  })));
  check("two runs of one scenario at once: not both at 100%", !(lcr[0].wattsEarned === 4_080 && lcr[1].wattsEarned === 4_080) &&
    lcr.every((x) => x.wattsEarned >= 2_040), lcr.map((x) => x.wattsEarned));

  // ── A failure before the pay leaves the session open for the resend ──
  await addUser("f1", 0);
  await addSession("f1-s", "f1");
  await client.execute("CREATE TRIGGER fail_award BEFORE UPDATE OF watts_award_rev ON users WHEN NEW.id = 'f1' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const threw = await awardSession({
    userId: "f1", sessionId: "f1-s", activityType: "quiz_complete", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 10, questionsCorrect: 10,
  }).then(() => false, () => true);
  const open = (await one("SELECT ended_at e FROM study_sessions WHERE id = 'f1-s'"))?.e;
  check("a failed award leaves the session open and nothing paid", threw && open == null && (await balance("f1")) === 0, { threw, open });
  await client.execute("DROP TRIGGER fail_award");
  a = await awardSession({
    userId: "f1", sessionId: "f1-s", activityType: "quiz_complete", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 10, questionsCorrect: 10,
  });
  check("and the resend pays it, once", a.awarded && (await balance("f1")) === 2_080 && (await ledger("f1")) === 1, a);
  await addSession("f1-r", "f1");
  await client.execute("CREATE TRIGGER fail_award BEFORE UPDATE OF watts_award_rev ON users WHEN NEW.id = 'f1' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const rThrew = await completeReviewSession("f1", "f1-r", "review_complete", 10, 10).then(() => false, () => true);
  const rOpen = await one("SELECT ended_at e, watts_earned w FROM study_sessions WHERE id = 'f1-r'");
  check("same for a review", rThrew && rOpen?.e == null && Number(rOpen?.w) === 0, rOpen);
  await client.execute("DROP TRIGGER fail_award");

  // ── The day never goes back ──
  const { payableToday, utcDay } = await import("@/lib/watts");
  const tomorrow = utcDay(new Date(Date.now() + 86_400_000));
  const pt = payableToday(5_000, tomorrow, 100_000, new Date());
  check("an award a moment behind a new day counts toward the new day", pt.day === tomorrow && pt.pay === 0, pt);

  // ── The daily limit ──
  const { DAILY_WATTS_LIMIT } = await import("@/lib/watts");
  await addUser("d1", 0);
  const ds = Array.from({ length: 8 }, (_, i) => `d1-s${i}`);
  for (const id of ds) await addSession(id, "d1");
  await Promise.all(ds.map((id) => awardSession({
    userId: "d1", sessionId: id, activityType: "quiz_complete", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 100, questionsCorrect: 100,
  })));
  const d1 = await balance("d1");
  check(`8 full quizzes at once stop at the daily limit (${DAILY_WATTS_LIMIT})`, d1 === DAILY_WATTS_LIMIT, d1);
  const paidSum = Number((await one("SELECT sum(amount) s FROM watts_transactions WHERE user_id = 'd1'"))?.s);
  const sessSum = Number((await one("SELECT sum(watts_earned) s FROM study_sessions WHERE user_id = 'd1'"))?.s);
  check("the ledger and the sessions say what was paid", paidSum === DAILY_WATTS_LIMIT && sessSum === DAILY_WATTS_LIMIT, { paidSum, sessSum });
  await addSession("d1-review", "d1");
  r = await completeReviewSession("d1", "d1-review", "review_complete", 20, 20);
  check("a review after the limit pays 0, and says so", r.status === "awarded" && r.wattsEarned === 0 && (await balance("d1")) === DAILY_WATTS_LIMIT, r);
  await client.execute("UPDATE users SET watts_day = '2000-01-01' WHERE id = 'd1'");
  await addSession("d1-next", "d1");
  a = await awardSession({
    userId: "d1", sessionId: "d1-next", activityType: "quiz_complete", sessionType: "quiz", categorySlug: null,
    questionsAnswered: 10, questionsCorrect: 10,
  });
  check("a new day starts from zero", a.wattsEarned === 2_080 && (await balance("d1")) === DAILY_WATTS_LIMIT + 2_080, a);
  await addUser("d2", 0);
  const rs = Array.from({ length: 10 }, (_, i) => `d2-s${i}`);
  for (const id of rs) await addSession(id, "d2");
  await Promise.all(rs.map((id) => completeReviewSession("d2", id, "review_complete", 50, 50)));
  check("10 big reviews at once stop at the limit too", (await balance("d2")) === DAILY_WATTS_LIMIT, await balance("d2"));

  // ── Reviews only on the quiz sessions the app opens for them ──
  await addUser("t1", 0);
  await addSession("t1-daily", "t1", "daily_challenge");
  r = await completeReviewSession("t1", "t1-daily", "review_complete", 50, 50);
  check("a Daily session can't be cashed in at review rates", r.status === "session_not_found" && (await balance("t1")) === 0, r);

  console.log(`\nWatts holes: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
