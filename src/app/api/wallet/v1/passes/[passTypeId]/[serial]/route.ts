import { type NextRequest, NextResponse } from "next/server";
import { generateApplePass } from "@/lib/installers/apple-wallet";
import { keyUrl } from "@/lib/env";
import {
  authenticateWalletRequest,
  recordWalletHit,
} from "@/lib/installers/wallet-hit";
import { rateLimit, rateLimitHeaders } from "@/lib/rate-limit";
import { extractIp } from "@/lib/request-info";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// PKCS#7 signing + ZIP generation is CPU-bound; bound refreshes per key + IP
// so a holder of a pass authenticationToken cannot amplify signing load.
const PASS_FETCH_RATE_LIMIT = { limit: 20, windowMs: 60_000 } as const;

type Ctx = {
  params: Promise<{ passTypeId: string; serial: string }>;
};

/**
 * Wallet fetches the latest version of a pass from this endpoint. Happens
 * when it thinks the pass has been updated (we don't push updates, but it
 * can be a manual refresh too).
 */
export async function GET(req: NextRequest, ctx: Ctx) {
  const { passTypeId, serial } = await ctx.params;
  const auth = await authenticateWalletRequest(req, passTypeId, serial);
  if (!auth.ok) return new NextResponse(null, { status: auth.status });

  // Rate-limit before hit recording and signing so a burst of pass-refresh
  // requests cannot amplify PKCS#7 signing CPU or flood the hits table.
  const ip = extractIp(req);
  const rl = rateLimit(
    `wallet-pass:${auth.key.id}:${ip ?? "anon"}`,
    PASS_FETCH_RATE_LIMIT,
  );
  if (!rl.ok) {
    return new NextResponse(null, {
      status: 429,
      headers: rateLimitHeaders(rl),
    });
  }

  if (!await recordWalletHit(req, auth.key, "wallet-fetched")) return new NextResponse(null, { status: 503, headers: { "Retry-After": "1" } });

  const buf = await generateApplePass({
    publicId: auth.key.publicId,
    keyId: auth.key.id,
    memo: auth.key.memo,
    triggerUrl: keyUrl(auth.key.publicId),
  });
  return new NextResponse(new Uint8Array(buf), {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.apple.pkpass",
      "Cache-Control": "no-store",
    },
  });
}
