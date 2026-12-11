import { eq, isNull, and, inArray, sql } from "drizzle-orm";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { apiKeys, keys, type ApiKey, type Key } from "@/db/schema";
import {
  hashApiKey,
  isWellFormedApiKey,
  legacySha256ApiKey,
} from "@/lib/api-keys";
import {
  consumeRateLimit,
  rateLimitHeaders,
  type RateLimitResult,
} from "@/lib/rate-limit";
import { extractIp } from "@/lib/request-info";
import { log } from "@/lib/log";

export type AuthResult = { ok: true; key: ApiKey } | { ok: false; res: NextResponse };

// Throttle repeated API-key auth FAILURES per IP. Successful auths never touch
// the limiter, so legitimate traffic is unaffected. Keys are 192-bit (online
// brute force is already infeasible) — this is hygiene + a cluster-wide
// speed-bump that the old in-memory limiter couldn't provide.
const AUTH_FAIL_LIMIT = 60;
const AUTH_FAIL_WINDOW_MS = 60_000;
const API_KEY_LAST_USED_THROTTLE_MS = 60_000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Admin → all; non-admin → only rows they created. */
export function canAccessKey(
  authedKey: ApiKey,
  row: { createdByApiKeyId: string | null } | null | undefined,
): boolean {
  if (!row) return false;
  if (authedKey.isAdmin) return true;
  return row.createdByApiKeyId === authedKey.id;
}

/** Loads a mantis key by id, gated by canAccessKey. Returns null for missing or unowned. */
export async function loadOwnedKey(
  authed: ApiKey,
  id: string,
): Promise<Key | null> {
  if (!UUID_RE.test(id)) return null;
  const [row] = await db.select().from(keys).where(eq(keys.id, id)).limit(1);
  if (!canAccessKey(authed, row)) return null;
  return row ?? null;
}

function unauthorized(message: string): NextResponse {
  return NextResponse.json(
    { error: "unauthorized", message },
    {
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="mantis"' },
    },
  );
}

function authenticationUnavailable(): AuthResult {
  // Driver/framework errors may include request or connection details. Keep
  // the log and public response static rather than recording the exception.
  log.warn("authentication dependency unavailable");
  return {
    ok: false,
    res: NextResponse.json(
      { error: "unavailable", message: "authentication is temporarily unavailable" },
      {
        status: 503,
        headers: { "Cache-Control": "no-store", "Retry-After": "1" },
      },
    ),
  };
}

function forbiddenScope(): NextResponse {
  return NextResponse.json(
    {
      error: "forbidden",
      message:
        "this API key is enrollment-scoped; it can only create keys via POST /api/keys",
    },
    { status: 403 },
  );
}

function tooManyRequests(rl: RateLimitResult): NextResponse {
  return NextResponse.json(
    { error: "rate_limited", message: "too many authentication attempts" },
    { status: 429, headers: rateLimitHeaders(rl) },
  );
}

function extractBearer(req: NextRequest): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const [scheme, value] = header.split(/\s+/, 2);
  if (!scheme || scheme.toLowerCase() !== "bearer" || !value) return null;
  return value;
}

async function resolveByPlaintext(presented: string): Promise<ApiKey | null> {
  if (!isWellFormedApiKey(presented)) return null;
  // Look up by either the v2 (HMAC, current) or v1 (SHA-256, legacy) hash.
  // Both are 64-char hex; the column is indexed, so this is still O(1).
  // Once we've verified the row, opportunistically migrate v1 → v2 so the
  // legacy column drains over time.
  const v2 = hashApiKey(presented);
  const v1 = legacySha256ApiKey(presented);
  const rows = await db
    .select()
    .from(apiKeys)
    .where(and(inArray(apiKeys.hash, [v2, v1]), isNull(apiKeys.revokedAt)))
    .limit(1);
  const key = rows[0] ?? null;
  if (key) {
    const needsUpgrade = key.hash !== v2;
    const staleLastUsed =
      !key.lastUsedAt ||
      Date.now() - key.lastUsedAt.getTime() >= API_KEY_LAST_USED_THROTTLE_MS;
    if (needsUpgrade || staleLastUsed) {
      void db
        .update(apiKeys)
        .set({
          lastUsedAt: sql`now()`,
          ...(needsUpgrade ? { hash: v2 } : {}),
        })
        .where(eq(apiKeys.id, key.id))
        .catch(() => {});
    }
  }
  return key;
}

export type RequireApiKeyOpts = {
  /**
   * Accept enrollment-scoped keys. Default false — every route is full-scope
   * only unless it explicitly opts in, so a new route can't accidentally
   * widen what a fleet-embedded enroll key can reach. Only POST /api/keys
   * (key creation) sets this.
   */
  allowEnroll?: boolean;
};

// Once an IP's durable failure window is exhausted, every further reject in
// that window is a 429 whatever the row says. Remember it in-process so a
// flood of rejected requests stops costing one write each on a row shared
// with the pool that trigger capture and alert delivery use.
const EXHAUSTED_CACHE_MAX = 10_000;
const exhaustedUntil = new Map<string, number>();

/** Test hook: forget remembered exhausted windows. */
export function clearAuthFailureCache(): void {
  exhaustedUntil.clear();
}

/**
 * Every bearer failure consumes a per-IP token; once the window is exhausted
 * we return 429 instead of 401 to blunt brute force. Valid keys skip this
 * entirely, so the DB is only touched on failed attempts. Shared by both
 * auth entrypoints so a route can't become a limiter-free guessing oracle.
 */
async function failBearer(
  req: NextRequest,
  message: string,
): Promise<AuthResult> {
  const ip = extractIp(req) ?? "unknown";
  const blockedUntil = exhaustedUntil.get(ip);
  if (blockedUntil !== undefined) {
    if (blockedUntil > Date.now()) {
      return {
        ok: false,
        res: tooManyRequests({ ok: false, remaining: 0, resetAt: blockedUntil }),
      };
    }
    exhaustedUntil.delete(ip);
  }
  const rl = await consumeRateLimit(`auth-fail:${ip}`, {
    limit: AUTH_FAIL_LIMIT,
    windowMs: AUTH_FAIL_WINDOW_MS,
  });
  if (!rl.ok) {
    if (exhaustedUntil.size >= EXHAUSTED_CACHE_MAX) exhaustedUntil.clear();
    exhaustedUntil.set(ip, rl.resetAt);
    return { ok: false, res: tooManyRequests(rl) };
  }
  return { ok: false, res: unauthorized(message) };
}


export async function requireApiKey(
  req: NextRequest,
  opts: RequireApiKeyOpts = {},
): Promise<AuthResult> {
  try {
    const presented = extractBearer(req);
    const fail = (message: string) => failBearer(req, message);

    if (!presented) return await fail("missing Authorization: Bearer token");
    if (!isWellFormedApiKey(presented)) return await fail("malformed API key");
    const key = await resolveByPlaintext(presented);
    if (!key) return await fail("invalid or revoked API key");
    // Valid credential, insufficient scope — 403 without consuming the
    // brute-force limiter (this isn't a guessing attempt).
    if (key.scope === "enroll" && !opts.allowEnroll) {
      return { ok: false, res: forbiddenScope() };
    }
    return { ok: true, key };
  } catch {
    return authenticationUnavailable();
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Verify that a cookie-authenticated state-changing request came from the same
 * origin (blocking both cross-site and same-site sibling-subdomain CSRF under
 * SameSite=Lax). Bearer-authenticated API/CLI requests do not use cookies and
 * are exempt.
 */
export function isSameOriginSessionRequest(req: NextRequest): boolean {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return true;

  const fetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }

  const expectedHost = (
    (process.env.TRUST_PROXY_HEADERS === "1"
      ? req.headers.get("x-forwarded-host")?.split(",")[0]?.trim()
      : null) ||
    req.headers.get("host")?.trim() ||
    new URL(req.url).host
  ).toLowerCase();

  const origin = req.headers.get("origin")?.trim();
  if (origin) {
    if (origin.toLowerCase() === "null") return false;
    try {
      return new URL(origin).host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  const referer = req.headers.get("referer")?.trim();
  if (referer) {
    try {
      return new URL(referer).host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  return true;
}

// Allow either Bearer token (CLI/API) or the session cookie (dashboard browser).
// Always full-scope: everything session-reachable is dashboard surface, which
// enrollment-scoped keys must not touch (login rejects them too).
export async function requireApiKeyOrSession(
  req: NextRequest,
): Promise<AuthResult> {
  try {
    const bearer = extractBearer(req);
    if (bearer) {
      const key = await resolveByPlaintext(bearer);
      if (key?.scope === "enroll") return { ok: false, res: forbiddenScope() };
      if (key) return { ok: true, key };
      return await failBearer(req, "invalid or revoked API key");
    }
    const { getSessionApiKey } = await import("@/lib/session");
    const session = await getSessionApiKey();
    if (session) {
      if (!isSameOriginSessionRequest(req)) {
        return {
          ok: false,
          res: NextResponse.json(
            { error: "forbidden", message: "cross-origin session request rejected" },
            { status: 403 },
          ),
        };
      }
      return { ok: true, key: session };
    }
    return { ok: false, res: unauthorized("missing Authorization or session") };
  } catch {
    return authenticationUnavailable();
  }
}
