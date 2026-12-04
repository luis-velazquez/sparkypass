// POST /api/gear/buy { piece: "vest:green" } — buy a piece of Sparky's gear
// with Watts (lib/sparky-gear.ts buyGear). Takes from watts_balance only.
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { buyGear } from "@/lib/sparky-gear";

export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const body = await request.json().catch(() => null);
    const piece = body && typeof body.piece === "string" ? body.piece : "";
    const result = await buyGear(db, session.user.id, piece);
    if (result.ok) {
      return NextResponse.json({
        success: true,
        piece: result.piece,
        wattsSpent: result.wattsSpent,
        wattsBalance: result.wattsBalance,
        owned: result.owned,
      });
    }
    switch (result.code) {
      case "owned":
        return NextResponse.json(
          { error: "You already have this piece.", code: "owned", wattsBalance: result.wattsBalance, owned: result.owned },
          { status: 409 },
        );
      case "not_enough_watts":
        return NextResponse.json(
          {
            error: `Not enough Watts. This piece is ${result.price}W.`,
            code: "not_enough_watts",
            price: result.price,
            wattsBalance: result.wattsBalance,
          },
          { status: 400 },
        );
      default:
        return NextResponse.json({ error: "That piece can't be bought.", code: result.code }, { status: 400 });
    }
  } catch (error) {
    console.error("Error buying Sparky's gear:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
