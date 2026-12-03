import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { getUserClassification, getClassificationTitle } from "@/lib/voltage";
import { completeReviewSession } from "@/lib/review-award";

// POST { sessionId, questionsReviewed, questionsCorrect }: end a review session
// (opened with POST /api/sessions) and pay 277 W per correct answer, once.
// lib/review-award.ts has the rules: no Watts for a session that doesn't exist,
// counts within a real review deck, the balance moved in SQL.
export async function POST(request: Request) {
  try {
    const session = await auth();

    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    const sessionId = body && typeof body.sessionId === "string" ? body.sessionId : "";
    if (!sessionId) {
      return NextResponse.json({ error: "Session ID required" }, { status: 400 });
    }

    const r = await completeReviewSession(
      session.user.id,
      sessionId,
      "review_complete",
      body.questionsReviewed,
      body.questionsCorrect,
    );
    if (r.status === "session_not_found") {
      return NextResponse.json({ error: "Session not found", code: "SESSION_NOT_FOUND" }, { status: 404 });
    }

    return NextResponse.json({
      success: true,
      // A retry after a lost answer: what it paid the first time.
      ...(r.status === "already_ended" ? { idempotent: true } : {}),
      wattsEarned: r.wattsEarned,
      wattsBalance: r.wattsBalance,
      classification: getUserClassification(r.wattsLifetime).classification,
      classificationTitle: getClassificationTitle(r.wattsLifetime),
    });
  } catch (error) {
    console.error("Error completing review session:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
