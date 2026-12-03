// Watts (W = V × I) — Currency system
// Watts are earned on actions and spent on power-ups

import type { Difficulty } from "@/types/question";
import type { PowerUpType, QuizVoltage } from "@/types/reward-system";

// ─── Activity Voltages ──────────────────────────────────────────────────────

export const ACTIVITY_VOLTAGE: Record<string, QuizVoltage> = {
  daily_challenge: 277,
  review: 277,
  weak_spots: 120,
  circuit_breaker: 480,
};

export const INDEX_GAME_WATTS_PER_CORRECT = 12;
export const INDEX_SNIPER_WATTS_PER_CORRECT = 12;
export const TRANSLATION_ENGINE_WATTS_PER_CORRECT = 12;
export const FORMULA_BUILDER_WATTS_PER_CORRECT = 12;

// ─── Resistance Penalties ───────────────────────────────────────────────────

export const RESISTANCE_PENALTIES = {
  no_login: 120, // per missed day
  missed_review: 120, // once per login if overdue SRS exist
};

// ─── Pass/Fail ──────────────────────────────────────────────────────────────

export const PASS_THRESHOLD = 0.7;

// ─── Streak milestone rewards ───────────────────────────────────────────────

export const STREAK_WATTS_MILESTONES: Record<number, number> = {
  3: 50,
  7: 100,
  14: 200,
  21: 400,
  30: 800,
};

// ─── Power-up Costs ──────────────────────────────────────────────────────────

export const POWER_UP_COSTS: Record<PowerUpType, number> = {
  formula_sheet: 150,
  breaker_reset: 100,
};

// ─── Watts Calculation ───────────────────────────────────────────────────────

/**
 * Calculate total watts from an array of voltages earned per correct answer.
 * Each correct answer = 1 amp, so watts per answer = voltage × 1 = voltage.
 * If quiz is failed (<70%), each answer counts as 0.5 amps (half watts).
 */
export function calculateQuizTotal(
  correctVoltages: number[],
  passed: boolean
): number {
  const rawWatts = correctVoltages.reduce((sum, v) => sum + v, 0);
  return passed ? rawWatts : Math.round(rawWatts * 0.5);
}

/**
 * Get streak milestone reward if the current streak is a milestone.
 */
export function getStreakMilestoneReward(streakDays: number): number | null {
  return STREAK_WATTS_MILESTONES[streakDays] ?? null;
}

/**
 * Check if user can afford a power-up.
 */
export function canAffordPowerUp(wattsBalance: number, powerUpType: PowerUpType): boolean {
  return wattsBalance >= POWER_UP_COSTS[powerUpType];
}

// ─── Server-Side Watts Calculation ──────────────────────────────────────────

/** Base voltage per activity type for server-side calculation. */
const SERVER_ACTIVITY_VOLTAGE: Record<string, number> = {
  quiz_complete: 208,         // journeyman base (conservative middle)
  daily_challenge: 277,
  circuit_breaker_clear: 480,
  review_complete: 277,
  weak_spots_complete: 120,
  mock_exam_complete: 208,
  index_game: 12,
  index_sniper: 12,
  translation_engine: 12,
  formula_builder: 12,
  porta_jon: 100,             // break-time 3-question quiz; 3/3 also earns a Royal Flush bonus
  load_calculator: 240,
  calc_trainer: 208,          // what it already got as an unlisted type (no pass/fail halving)
};

/**
 * The most questions a real session of each activity can send, with room to
 * spare. Counts above this are cut to it, so a made-up request can't create
 * Watts by claiming thousands of answers. Real limits in the app (1.1.0 and
 * 1.2.0): a quiz is at most 100 questions, the Daily 5, review decks at most 50
 * (/api/review/due and /weak-spots), a Calc Trainer run 8 to 14 problems, the
 * longest Load Calculator scenario 17 prompts, the biggest Index Trace deck 275
 * cards, and Porta Jon runs until a miss (one pass of its pool is about 245).
 */
export const MAX_QUESTIONS_PER_SESSION: Readonly<Record<string, number>> = {
  quiz_complete: 100,
  daily_challenge: 10,
  mock_exam_complete: 100,
  review_complete: 50,
  weak_spots_complete: 50,
  circuit_breaker_clear: 10,
  porta_jon: 300,
  index_sniper: 400,
  index_game: 400,
  translation_engine: 400,
  formula_builder: 400,
  calc_trainer: 20,
  load_calculator: 40,
};
const DEFAULT_MAX_QUESTIONS = 100;

/**
 * The most Watts a user can earn from study in one UTC day (sessions, the
 * Daily, reviews, Porta Jon, streak bonuses). About 36 days of steady study
 * (2,772 W a day): no real user comes near it, but a script that opens many
 * sessions can't create Watts without end. Spending is not limited.
 */
export const DAILY_WATTS_LIMIT = 100_000;

/** How far back an offline session's end time is believed (the phone sets it):
 *  older ones count as played this long ago, and none in the future. */
export const OFFLINE_PLAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The UTC day of a moment, "2026-12-02". */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** What an award can pay today under DAILY_WATTS_LIMIT, given what the user's
 *  row says was earned (on `wattsDay`). */
export function payableToday(
  amount: number,
  wattsDay: string | null | undefined,
  wattsDayEarned: number | null | undefined,
  now: Date,
): { pay: number; day: string; earnedAfter: number } {
  // Never back to an earlier day: an award whose clock is a moment behind one
  // that already started the new day counts toward the new day.
  const today = utcDay(now);
  const day = wattsDay && wattsDay > today ? wattsDay : today;
  const earned = wattsDay === day ? Math.max(0, wattsDayEarned ?? 0) : 0;
  const pay = Math.max(0, Math.min(Math.max(0, Math.floor(amount)), DAILY_WATTS_LIMIT - earned));
  return { pay, day, earnedAfter: earned + pay };
}

/** A session's answered and correct counts made safe: whole, not negative,
 *  correct never above answered, and both within the activity's limit. */
export function clampSessionCounts(
  activityType: string,
  questionsAnswered: unknown,
  questionsCorrect: unknown,
): { answered: number; correct: number } {
  const cap = Object.prototype.hasOwnProperty.call(MAX_QUESTIONS_PER_SESSION, activityType)
    ? MAX_QUESTIONS_PER_SESSION[activityType]
    : DEFAULT_MAX_QUESTIONS;
  const whole = (v: unknown) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n > 0 ? n : Number(v) === Infinity ? cap : 0;
  };
  const answered = Math.min(cap, whole(questionsAnswered));
  const correct = Math.min(answered, whole(questionsCorrect));
  return { answered, correct };
}

/**
 * Which activities each kind of session can be paid as (the stored
 * session_type decides, not the request): the app opens Porta Jon, Index
 * Trace and the Calc Trainer as "quiz" sessions, the Daily and the Load
 * Calculator as their own. Anything else is paid as the session's first,
 * standard activity, so a quiz can't claim the Daily's or a circuit
 * breaker's higher rate.
 */
const SESSION_ACTIVITIES: Readonly<Record<string, readonly string[]>> = {
  quiz: ["quiz_complete", "porta_jon", "index_sniper", "calc_trainer", "index_game", "translation_engine", "formula_builder"],
  daily_challenge: ["daily_challenge"],
  load_calculator: ["load_calculator"],
  mock_exam: ["mock_exam_complete", "quiz_complete"],
  flashcard: ["quiz_complete"],
};

export function activityForSession(sessionType: string | null | undefined, requested: unknown): string {
  const allowed =
    sessionType && Object.prototype.hasOwnProperty.call(SESSION_ACTIVITIES, sessionType)
      ? SESSION_ACTIVITIES[sessionType]
      : SESSION_ACTIVITIES.quiz;
  return typeof requested === "string" && allowed.includes(requested) ? requested : allowed[0];
}

/**
 * Calculate watts earned server-side based on activity type and questions correct/answered.
 * Uses base voltage for the activity type (no client-provided streak boosts).
 * Applies pass/fail penalty for quiz types (< 70% = half watts).
 */
export function calculateWattsServerSide(
  activityType: string,
  questionsCorrect: number,
  questionsAnswered: number
): number {
  // Whole, not negative, correct <= answered, and within the activity's limit.
  const { answered: safeAnswered, correct: clampedCorrect } = clampSessionCounts(
    activityType,
    questionsAnswered,
    questionsCorrect,
  );

  if (clampedCorrect === 0 || safeAnswered === 0) {
    return 0;
  }

  const voltage = SERVER_ACTIVITY_VOLTAGE[activityType] ?? 208;

  // Raw watts = voltage per correct answer
  const rawWatts = clampedCorrect * voltage;

  // Quiz-type activities apply pass/fail penalty
  const quizTypes = ["quiz_complete", "mock_exam_complete", "load_calculator"];
  if (quizTypes.includes(activityType)) {
    const passed = (clampedCorrect / safeAnswered) >= PASS_THRESHOLD;
    return passed ? rawWatts : Math.round(rawWatts * 0.5);
  }

  // Daily challenge, circuit breaker, review — no pass/fail penalty
  return rawWatts;
}
