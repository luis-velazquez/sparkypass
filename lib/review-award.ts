// Ends a review session and pays for it, once. Used by POST /api/review/complete
// (277 W per correct) and POST /api/review/weak-spots/complete (120 W).
//
// The session must be one the app opened for this user (POST /api/sessions) and
// not ended yet: ending it is the claim (UPDATE … WHERE ended_at IS NULL), the
// same gate lib/award-session.ts uses. So a retry, or two requests at once, pay
// once, and a made-up session id is paid nothing. The counts are cut to what a
// real review deck can hold (lib/watts.ts), and the balance moves in SQL
// (balance + n), never from an earlier read, so a purchase landing at the same
// moment isn't undone. The pay counts toward the daily limit (lib/watts.ts
// DAILY_WATTS_LIMIT), under the same guarded update as lib/award-session.ts.
import { and, eq, isNull, sql } from "drizzle-orm";
import crypto from "crypto";
import { db, studySessions, users, wattsTransactions } from "@/lib/db";
import { calculateWattsServerSide, clampSessionCounts, payableToday } from "@/lib/watts";
import { AWARD_ATTEMPTS, pauseBeforeRetry } from "@/lib/award-session";

export type ReviewActivity = "review_complete" | "weak_spots_complete";

export type ReviewAward =
  | { status: "awarded" | "already_ended"; wattsEarned: number; wattsBalance: number; wattsLifetime: number }
  | { status: "session_not_found" };

const VOLTAGE: Record<ReviewActivity, number> = { review_complete: 277, weak_spots_complete: 120 };
const LABEL: Record<ReviewActivity, string> = {
  review_complete: "Review session complete",
  weak_spots_complete: "Weak spots session complete",
};

async function wattsOf(userId: string) {
  const [u] = await db
    .select({ wattsBalance: users.wattsBalance, wattsLifetime: users.wattsLifetime })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return { wattsBalance: u?.wattsBalance ?? 0, wattsLifetime: u?.wattsLifetime ?? 0 };
}

export async function completeReviewSession(
  userId: string,
  sessionId: string,
  activity: ReviewActivity,
  questionsReviewed: unknown,
  questionsCorrect: unknown,
): Promise<ReviewAward> {
  const { answered, correct } = clampSessionCounts(activity, questionsReviewed, questionsCorrect);
  const wattsEarned = calculateWattsServerSide(activity, correct, answered);

  const claimed = await db
    .update(studySessions)
    .set({ endedAt: new Date(), wattsEarned: 0, questionsAnswered: answered, questionsCorrect: correct })
    .where(
      and(
        eq(studySessions.id, sessionId),
        eq(studySessions.userId, userId),
        // The app opens reviews as quiz sessions; a Daily or a load-calculator
        // session can't be cashed in at review rates.
        eq(studySessions.sessionType, "quiz"),
        isNull(studySessions.endedAt),
      ),
    )
    .returning({ id: studySessions.id });

  if (claimed.length === 0) {
    const [existing] = await db
      .select({ endedAt: studySessions.endedAt, wattsEarned: studySessions.wattsEarned })
      .from(studySessions)
      .where(and(eq(studySessions.id, sessionId), eq(studySessions.userId, userId), eq(studySessions.sessionType, "quiz")))
      .limit(1);
    if (!existing?.endedAt) return { status: "session_not_found" };
    // Ended before (a retry after a lost answer): what it paid then, nothing more.
    return { status: "already_ended", wattsEarned: existing.wattsEarned ?? 0, ...(await wattsOf(userId)) };
  }

  // Credit within today's limit, by one update that only goes through if no
  // other award changed the user since it was read (else read again).
  let updated: { wattsBalance: number; wattsLifetime: number } | undefined;
  let pay = 0;
  try {
  for (let attempt = 0; attempt < AWARD_ATTEMPTS && !updated; attempt++) {
    if (attempt > 0) await pauseBeforeRetry(attempt);
    const [u] = await db
      .select({ wattsDay: users.wattsDay, wattsDayEarned: users.wattsDayEarned, wattsAwardRev: users.wattsAwardRev })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!u) throw new Error(`completeReviewSession: user ${userId} not found`);
    const today = payableToday(wattsEarned, u.wattsDay, u.wattsDayEarned, new Date());
    pay = today.pay;
    [updated] = await db
      .update(users)
      .set({
        wattsBalance: sql`${users.wattsBalance} + ${pay}`,
        wattsLifetime: sql`${users.wattsLifetime} + ${pay}`,
        xp: sql`${users.wattsLifetime} + ${pay}`,
        wattsDay: today.day,
        wattsDayEarned: today.earnedAfter,
        wattsAwardRev: sql`${users.wattsAwardRev} + 1`,
        updatedAt: new Date(),
      })
      .where(and(eq(users.id, userId), eq(users.wattsAwardRev, u.wattsAwardRev ?? 0)))
      .returning({ wattsBalance: users.wattsBalance, wattsLifetime: users.wattsLifetime });
  }
  if (!updated) throw new Error(`completeReviewSession: ${sessionId} lost the award race ${AWARD_ATTEMPTS} times`);
  } catch (error) {
    // Nothing reached the balance: open the session again so a resend can pay it.
    if (!updated) {
      await db
        .update(studySessions)
        .set({ endedAt: null })
        .where(and(eq(studySessions.id, sessionId), eq(studySessions.userId, userId)))
        .catch(() => {});
    }
    throw error;
  }
  // The session keeps what it actually paid.
  await db.update(studySessions).set({ wattsEarned: pay }).where(eq(studySessions.id, sessionId));

  await db
    .insert(wattsTransactions)
    .values({
      id: crypto.randomUUID(),
      userId,
      type: activity,
      amount: pay,
      balanceAfter: updated.wattsBalance,
      sourceSessionId: sessionId,
      voltageAtTime: VOLTAGE[activity],
      ampsAtTime: correct,
      description: `${LABEL[activity]} (${answered} questions)${pay < wattsEarned ? " — daily limit reached" : ""}`,
    })
    .onConflictDoNothing();

  return {
    status: "awarded",
    wattsEarned: pay,
    wattsBalance: updated.wattsBalance,
    wattsLifetime: updated.wattsLifetime,
  };
}
