// GET /api/gear — Sparky's gear: the pieces this user bought, what their
// Sparky wears, their Watts to spend, and the price of every piece.
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getGear } from "@/lib/sparky-gear";

export async function GET() {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    return NextResponse.json(await getGear(db, session.user.id));
  } catch (error) {
    console.error("Error loading Sparky's gear:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
