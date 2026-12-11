import { timingSafeEqual } from "node:crypto";
import { type NextRequest, NextResponse } from "next/server";
import { log } from "@/lib/log";
import { processBatch } from "@/lib/notify";
import { rateLimit } from "@/lib/rate-limit";
import { extractIp } from "@/lib/request-info";
import { runRetentionSweepIfDue } from "@/lib/retention";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const CRON_SECRET = process.env.CRON_SECRET;
const UNAUTH_RATE_LIMIT = { limit: 10, windowMs: 60_000 } as const;
// Don't START a retention sweep once the drain has used this much of
// maxDuration; the hourly slot is left unclaimed, so the next call picks it up.
const SWEEP_LATEST_START_MS = 40_000;
// Stop claiming new batches before maxDuration (60s) hard-kills the handler.
const DRAIN_DEADLINE_MS = 45_000;

function authorized(req: NextRequest): boolean {
  if (!CRON_SECRET) return false; // fail closed when no shared secret is set
  const header = req.headers.get("authorization");
  if (!header) return false;
  const expected = `Bearer ${CRON_SECRET}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

async function handle(req: NextRequest): Promise<Response> {
  if (!CRON_SECRET) {
    log.warn(
      "/api/cron/notifications hit but CRON_SECRET is not set — refusing. Set CRON_SECRET to enable this endpoint.",
    );
  }
  if (!authorized(req)) {
    // Throttle unauth probes per source (per IP when trusted, global otherwise).
    const ip = extractIp(req);
    const rl = rateLimit(`cron:${ip ?? "anonymous"}`, UNAUTH_RATE_LIMIT);
    if (!rl.ok) {
      return NextResponse.json(
        { error: "rate_limited" },
        {
          status: 429,
          headers: {
            "Retry-After": String(
              Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000)),
            ),
          },
        },
      );
    }
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const rawMax = Number(url.searchParams.get("max") ?? "200");
  const max = Number.isFinite(rawMax)
    ? Math.min(1000, Math.max(1, Math.trunc(rawMax)))
    : 200;

  const startedAt = Date.now();
  let processed = 0;
  try {
    while (processed < max && Date.now() - startedAt < DRAIN_DEADLINE_MS) {
      const batch = await processBatch(Math.min(25, max - processed));
      if (batch === 0) break;
      processed += batch;
    }
  } finally {
    // With the in-process worker off (Vercel, RUN_NOTIFY_WORKER=0) this
    // endpoint is the only periodic entry point, so MANTIS_*_RETENTION_DAYS
    // and the rate_limits TTL are applied from here too — throttled to about
    // hourly, and never allowed to change the delivery outcome.
    if (Date.now() - startedAt < SWEEP_LATEST_START_MS) {
      try {
        await runRetentionSweepIfDue();
      } catch (err) {
        log.error({ err }, "retention sweep failed");
      }
    }
  }

  return NextResponse.json({ processed });
}

export const GET = handle;
export const POST = handle;
