// PUT /api/gear/outfit { outfit } — save what this user's Sparky wears, so it
// follows them to a new phone. Pieces they don't own are put back to the
// standard ones; the saved outfit comes back.
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { saveOutfit } from "@/lib/sparky-gear";

export async function PUT(request: Request) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const body = await request.json().catch(() => null);
    const outfit = await saveOutfit(db, session.user.id, body?.outfit);
    return NextResponse.json({ outfit });
  } catch (error) {
    console.error("Error saving Sparky's outfit:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
