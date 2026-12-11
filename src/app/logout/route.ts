import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { isSameOriginSessionRequest } from "@/lib/auth";
import { clearSessionCookie } from "@/lib/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST-only — a GET would let `<img src=/logout>` end sessions cross-origin.
// Verify same-origin as well so sibling subdomains under SameSite=Lax cannot
// force a logout via cross-origin form POST.
export async function POST(req: NextRequest): Promise<Response> {
  if (!isSameOriginSessionRequest(req)) {
    return NextResponse.json(
      { error: "forbidden", message: "cross-origin logout rejected" },
      { status: 403 },
    );
  }
  await clearSessionCookie();
  // The request URL can carry the standalone server's internal host behind a
  // proxy. A relative redirect keeps the browser on its current dashboard
  // origin, including when the public trigger host is different.
  return new NextResponse(null, { status: 303, headers: { Location: "/login" } });
}
