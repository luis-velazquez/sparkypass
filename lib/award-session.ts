// Shared session-award path. Computes Watts + streak, ends the session, updates
// the balance, and writes the ledger — IDEMPOTENTLY. Called by BOTH the online
// PATCH /api/sessions and the offline sync ingest (handleSessionEnd), so an
// offline session credits Watts exactly once instead of being stuck at 0.
// (Audit: docs/mobile-conversion-plan.md §8 durable-outbox reframe.)

import { db, users, studySessions, wattsTransactions } from "@/lib/db";
import { eq, and, isNull, isNotNull, ne, sql } from "drizzle-orm";
import crypto from "crypto";
import {
  getStreakMilestoneReward,
  calculateWattsServerSide,
  clampSessionCounts,
  OFFLINE_PLAY_WINDOW_MS,
  payableToday,
} from "@/lib/watts";
import { isStreakSkipAvailable } from "@/lib/streak";
import {
  getUserClassification,
  getClassificationTitle,
  checkClassificationAdvancement,
} from "@/lib/voltage";
import {
  PORTA_JON_ACTIVITY_TYPE,
  PORTA_JON_QUESTION_COUNT,
  PORTA_JON_ROYAL_FLUSH_BONUS,
  getPortaJonTitle,
  portaJonCooldownRemaining,
} from "@/lib/porta-jon";
import type { UserClassification } from "@/types/reward-system";

export interface AwardSessionInput {
  userId: string;
  sessionId: string;
  activityType: string;
  /** Stored session row's type — used for load-calculator repeat decay. */
  sessionType: string;
  categorySlug: string | null;
  questionsAnswered: number;
  questionsCorrect: number;
  /** When the session ended (play time). Defaults to now; used for the streak date. */
  at?: Date;
}

export interface AwardSessionResult {
  awarded: boolean; // false = idempotent skip (already ended/awarded)
  wattsEarned: number;
  wattsBalance: number;
  newStreak: number;
  classification: UserClassification;
  classificationTitle: string;
  advancement: { newClassification: UserClassification; newTitle: string } | null;
  // Porta Jon Challenge extras — only populated when activityType === 'porta_jon'.
  portaJon?: {
    throneStreak: number;
    throneStreakBest: number;
    scrollsDodged: number;
    title: string;
    royalFlush: boolean;
    longestStreak: number; // all-time best consecutive-correct streak
  };
}

function dayString(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export async function awardSession(
  rawInput: AwardSessionInput,
): Promise<AwardSessionResult> {
  // The counts within what a real session of this activity can send (lib/watts.ts),
  // for the Watts and for everything stored from them (Porta Jon's best streak too).
  const counts = clampSessionCounts(rawInput.activityType, rawInput.questionsAnswered, rawInput.questionsCorrect);
  const input = { ...rawInput, questionsAnswered: counts.answered, questionsCorrect: counts.correct };
  const now = new Date();
  // When it was played. An offline session's end time comes from the phone, so
  // it is believed only within OFFLINE_PLAY_WINDOW_MS and never in the future:
  // back-dated chains can't rebuild streaks for their bonuses.
  const requestedAt = input.at?.getTime();
  const at =
    requestedAt === undefined || !Number.isFinite(requestedAt)
      ? now
      : new Date(Math.min(now.getTime(), Math.max(now.getTime() - OFFLINE_PLAY_WINDOW_MS, requestedAt)));

  // Atomic claim: end the session only if it isn't already ended. If the other
  // path (online PATCH vs offline sync) ended it first, this updates 0 rows and
  // we skip the award — no double-credit. This is the idempotency gate.
  const claimed = await db
    .update(studySessions)
    .set({
      endedAt: at,
      questionsAnswered: input.questionsAnswered,
      questionsCorrect: input.questionsCorrect,
    })
    .where(
      and(
        eq(studySessions.id, input.sessionId),
        eq(studySessions.userId, input.userId),
        isNull(studySessions.endedAt),
      ),
    )
    .returning({ id: studySessions.id });

  if (claimed.length === 0) {
    const currentUser = await readAwardUser(input.userId);
    if (!currentUser) throw new Error(`awardSession: user ${input.userId} not found`);
    const current = getUserClassification(currentUser.wattsLifetime || 0);
    return {
      awarded: false,
      wattsEarned: 0,
      wattsBalance: currentUser.wattsBalance || 0,
      newStreak: currentUser.studyStreak || 0,
      classification: current.classification,
      classificationTitle: current.title,
      advancement: null,
      portaJon:
        input.activityType === PORTA_JON_ACTIVITY_TYPE
          ? {
              throneStreak: currentUser.throneStreak || 0,
              throneStreakBest: currentUser.throneStreakBest || 0,
              scrollsDodged: currentUser.scrollsDodged || 0,
              title: getPortaJonTitle(currentUser.scrollsDodged || 0).title,
              royalFlush: false,
              longestStreak: currentUser.portaJonLongestStreak || 0,
            }
          : undefined,
    };
  }

  // Load-calculator repeat decay: replaying the same scenario pays less (1st run
  // 100%, 2nd 50%, 3rd+ 25%). Counted AFTER the claim, leaving this session out,
  // so two runs of one scenario ending at once see each other (and a re-send
  // never gets here: it's stopped at the claim).
  let decay = 1;
  if (input.activityType === "load_calculator" && input.categorySlug !== null) {
    const [prior] = await db
      .select({ count: sql<number>`count(*)` })
      .from(studySessions)
      .where(
        and(
          eq(studySessions.userId, input.userId),
          eq(studySessions.categorySlug, input.categorySlug),
          eq(studySessions.sessionType, "load_calculator"),
          isNotNull(studySessions.endedAt),
          ne(studySessions.id, input.sessionId),
        ),
      );
    const priorRuns = Number(prior?.count ?? 0);
    if (priorRuns === 1) decay = 0.5;
    else if (priorRuns >= 2) decay = 0.25;
  }

  let credited = false;
  // Credit the user. Everything below is worked out from one read of the user
  // and written by ONE update that only goes through if no other award changed
  // the user since (wattsAwardRev). If one did, read again and redo it: so two
  // awards at once can't both pay a streak bonus, both pass the Porta Jon
  // cooldown, or together go past the daily limit.
  try {
    return await creditClaimedSession();
  } catch (error) {
    // Nothing reached the balance (the credit is one update, the last thing
    // that can fail before the ledger): open the session again, so the app's
    // resend pays it later instead of finding it ended and unpaid.
    if (!credited) {
      await db
        .update(studySessions)
        .set({ endedAt: null, wattsEarned: 0 })
        .where(and(eq(studySessions.id, input.sessionId), eq(studySessions.userId, input.userId)))
        .catch(() => {});
    }
    throw error;
  }

  async function creditClaimedSession(): Promise<AwardSessionResult> {
  for (let attempt = 0; attempt < AWARD_ATTEMPTS; attempt++) {
    if (attempt > 0) await pauseBeforeRetry(attempt);
    const currentUser = await readAwardUser(input.userId);
    if (!currentUser) {
      throw new Error(`awardSession: user ${input.userId} not found`);
    }

    // Porta Jon counts as a challenge once per cooldown, on every path (PATCH
    // checks it too; the offline sync relies on this one). Judged and stamped by
    // when it was played, so offline runs keep their days; the stamp only moves
    // forward (a run counts only 2 h or more after the last one, and `at` is
    // never in the future), so back-dated runs can't get past it. A run inside
    // the cooldown keeps Porta Jon's rate but adds no Royal Flush, throne day or
    // scroll.
    const portaJonAsked = input.activityType === PORTA_JON_ACTIVITY_TYPE;
    const isPortaJon =
      portaJonAsked && portaJonCooldownRemaining(currentUser.throneLastCompletedAt ?? null, at) === 0;
    const activity = input.activityType;
    let wattsEarned = calculateWattsServerSide(activity, input.questionsCorrect, input.questionsAnswered);
    if (decay !== 1) wattsEarned = Math.round(wattsEarned * decay);

    // Streak relative to `at` (the play day) — so a synced-late session is dated as
    // of when it was played, not when it reached the server.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const atDay = dayString(at);
    const yesterdayDay = dayString(new Date(at.getTime() - DAY_MS));
    const twoDaysAgoDay = dayString(new Date(at.getTime() - 2 * DAY_MS));
    const lastStudyDay = currentUser.lastStudyDate
      ? dayString(new Date(currentUser.lastStudyDate))
      : null;
    // Free automatic weekly grace: one missed day is forgiven, at most once per
    // rolling 7 days (replaces the paid Streak Fuse). Only bridges a SINGLE missed
    // day — a 2+ day gap always resets.
    const graceAvailable = isStreakSkipAvailable(currentUser.streakSkipUsedAt, at);

    // Only (re)compute the streak for a session on the NEWEST study day so far. A
    // same-day repeat OR a late/out-of-order offline session (at <= last study day)
    // leaves the streak untouched: no reset, no backward roll of lastStudyDate, no
    // milestone re-award. Watts are still awarded (idempotent per session).
    const advancesDay = lastStudyDay === null || atDay > lastStudyDay;

    let newStreak = currentUser.studyStreak || 0;
    let streakAdvanced = false;
    let graceUsed = false;
    if (advancesDay) {
      streakAdvanced = true;
      if (lastStudyDay === null) {
        newStreak = 1; // first ever session
      } else if (lastStudyDay === yesterdayDay) {
        newStreak = (currentUser.studyStreak || 0) + 1; // consecutive day
      } else if (lastStudyDay === twoDaysAgoDay && graceAvailable) {
        newStreak = (currentUser.studyStreak || 0) + 1; // one missed day, forgiven
        graceUsed = true;
      } else {
        newStreak = 1; // 2+ days missed, or the weekly skip is already spent → reset
      }
    }
    const newBestStreak = Math.max(newStreak, currentUser.bestStudyStreak || 0);
    // Milestone bonus only when the streak actually moved to a new day — never on a
    // same-day repeat — so a milestone (e.g. +800W at 30 days) can't be farmed by
    // replaying quizzes on the same day.
    const streakBonus = streakAdvanced ? getStreakMilestoneReward(newStreak) || 0 : 0;

    // ─ Porta Jon Challenge: throne streak (daily), scrolls-dodged, Royal Flush ─
    const royalFlush =
      isPortaJon &&
      input.questionsAnswered >= PORTA_JON_QUESTION_COUNT &&
      input.questionsCorrect >= PORTA_JON_QUESTION_COUNT;
    const royalFlushBonus = royalFlush ? PORTA_JON_ROYAL_FLUSH_BONUS : 0;

    let newThroneStreak = currentUser.throneStreak || 0;
    let newThroneBest = currentUser.throneStreakBest || 0;
    let newScrollsDodged = currentUser.scrollsDodged || 0;
    // Endless-run personal best. In the survival run the client only answers
    // correctly until the run-ending miss, so questionsCorrect IS the run's
    // consecutive-correct streak — no separate field needed.
    let newPortaJonLongest = currentUser.portaJonLongestStreak || 0;
    if (isPortaJon) {
      newThroneStreak = 1;
      if (currentUser.throneLastCompletedAt) {
        const lastThrone = dayString(new Date(currentUser.throneLastCompletedAt));
        if (lastThrone === yesterdayDay) newThroneStreak = (currentUser.throneStreak || 0) + 1;
        else if (lastThrone === atDay) newThroneStreak = currentUser.throneStreak || 1;
      }
      newThroneBest = Math.max(newThroneStreak, currentUser.throneStreakBest || 0);
      newScrollsDodged = (currentUser.scrollsDodged || 0) + 1;
      newPortaJonLongest = Math.max(currentUser.portaJonLongestStreak || 0, input.questionsCorrect || 0);
    }

    // What this session earned, within today's limit (lib/watts.ts DAILY_WATTS_LIMIT).
    const earned = wattsEarned + royalFlushBonus + streakBonus;
    const { pay, day, earnedAfter } = payableToday(earned, currentUser.wattsDay, currentUser.wattsDayEarned, new Date());
    // Classification keys off LIFETIME watts (monotonic), not the spendable balance.
    const previousLifetime = currentUser.wattsLifetime || 0;

    const [updated] = await db
      .update(users)
      .set({
        wattsBalance: sql`${users.wattsBalance} + ${pay}`,
        wattsLifetime: sql`${users.wattsLifetime} + ${pay}`,
        xp: sql`${users.wattsLifetime} + ${pay}`,
        wattsDay: day,
        wattsDayEarned: earnedAfter,
        wattsAwardRev: sql`${users.wattsAwardRev} + 1`,
        studyStreak: newStreak,
        bestStudyStreak: newBestStreak,
        // Never roll lastStudyDate backward: a late/out-of-order session keeps the
        // existing (newer) date so it can't corrupt future streak day-math.
        lastStudyDate: advancesDay ? at : currentUser.lastStudyDate,
        // Consume the weekly free skip only when it actually saved the streak.
        ...(graceUsed ? { streakSkipUsedAt: at } : {}),
        updatedAt: new Date(),
        // A Porta Jon run also advances its own throne streak + scrolls-dodged.
        ...(isPortaJon
          ? {
              throneStreak: newThroneStreak,
              throneStreakBest: newThroneBest,
              throneLastCompletedAt: at,
              scrollsDodged: newScrollsDodged,
              portaJonLongestStreak: newPortaJonLongest,
            }
          : {}),
      })
      .where(and(eq(users.id, input.userId), eq(users.wattsAwardRev, currentUser.wattsAwardRev ?? 0)))
      .returning({
        wattsBalance: users.wattsBalance,
        wattsLifetime: users.wattsLifetime,
      });
    if (!updated) continue; // another award got in first: read again
    credited = true;

    const newBalance = updated.wattsBalance;
    const newLifetime = updated.wattsLifetime;
    // Within the daily limit the session's own Watts come first, then the streak bonus.
    const sessionPaid = Math.min(wattsEarned + royalFlushBonus, pay);
    const bonusPaid = pay - sessionPaid;

    // The session keeps what it actually paid.
    await db
      .update(studySessions)
      .set({ wattsEarned: pay })
      .where(and(eq(studySessions.id, input.sessionId), eq(studySessions.userId, input.userId)));

    // Ledger — idempotent on (user_id, source_session_id) belt-and-suspenders.
    await db
      .insert(wattsTransactions)
      .values({
        id: crypto.randomUUID(),
        userId: input.userId,
        // Royal Flush bonus is folded into the main porta_jon entry (not a separate row).
        type: activity,
        amount: sessionPaid,
        balanceAfter: newBalance - bonusPaid,
        sourceSessionId: input.sessionId,
        voltageAtTime: 0,
        ampsAtTime: 0,
        description: `${activity} (${input.questionsCorrect}/${input.questionsAnswered} correct)${royalFlush ? " — Royal Flush!" : ""}${portaJonAsked && !isPortaJon ? " — inside the 2 h cooldown" : ""}${pay < earned ? " — daily limit reached" : ""}`,
      })
      .onConflictDoNothing();

    if (bonusPaid > 0) {
      await db
        .insert(wattsTransactions)
        .values({
          id: crypto.randomUUID(),
          userId: input.userId,
          type: "streak_milestone",
          amount: bonusPaid,
          balanceAfter: newBalance,
          sourceSessionId: `${input.sessionId}:streak`,
          voltageAtTime: 0,
          ampsAtTime: 0,
          description: `${newStreak}-day streak milestone!`,
        })
        .onConflictDoNothing();
    }

    const advancement = checkClassificationAdvancement(previousLifetime, newLifetime);
    const classification = getUserClassification(newLifetime);

    return {
      awarded: true,
      wattsEarned: pay,
      wattsBalance: newBalance,
      newStreak,
      classification: classification.classification,
      classificationTitle: classification.title,
      advancement,
      portaJon: portaJonAsked
        ? {
            throneStreak: newThroneStreak,
            throneStreakBest: newThroneBest,
            scrollsDodged: newScrollsDodged,
            title: getPortaJonTitle(newScrollsDodged).title,
            royalFlush,
            longestStreak: newPortaJonLongest,
          }
        : undefined,
    };
  }
  // Only under a storm of awards for one user at once.
  throw new Error(`awardSession: ${input.sessionId} for ${input.userId} lost the award race ${AWARD_ATTEMPTS} times`);
  }
}

/** How often an award reads again after another award changed the user first.
 *  One person's awards rarely meet; only a flood of them at once runs out. */
export const AWARD_ATTEMPTS = 25;

/** A short, random wait before reading again, so awards that keep meeting spread out. */
export function pauseBeforeRetry(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * Math.min(attempt, 8)));
}

/** The user fields an award works from. */
async function readAwardUser(userId: string) {
  const [u] = await db
    .select({
      wattsBalance: users.wattsBalance,
      wattsLifetime: users.wattsLifetime,
      wattsDay: users.wattsDay,
      wattsDayEarned: users.wattsDayEarned,
      wattsAwardRev: users.wattsAwardRev,
      studyStreak: users.studyStreak,
      bestStudyStreak: users.bestStudyStreak,
      lastStudyDate: users.lastStudyDate,
      streakSkipUsedAt: users.streakSkipUsedAt,
      throneStreak: users.throneStreak,
      throneStreakBest: users.throneStreakBest,
      throneLastCompletedAt: users.throneLastCompletedAt,
      scrollsDodged: users.scrollsDodged,
      portaJonLongestStreak: users.portaJonLongestStreak,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return u;
}
