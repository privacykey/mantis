import { and, desc, eq, gt, lt, or, sql, type SQL } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { db } from "@/db/client";
import { auditEvents } from "@/db/schema";
import { requireApiKeyOrSession } from "@/lib/auth";
import { encodeHitCursor, parseHitCursor } from "@/lib/hit-cursor";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_LIMIT = 500;
const MAX_EVENT_TYPES = 20;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LIMIT = 100;
const cursorTime = sql<string>`to_char(${auditEvents.occurredAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * GET /api/audit
 *
 *   ?limit=<n>           page size (default 100, max 500)
 *   ?cursor=<cursor>     keyset cursor (microsecond timestamp + id, or legacy ISO)
 *   ?since=<iso>         filter: occurred_at strictly after this
 *   ?event_type=<type>   filter by event_type (repeat for OR, max 20)
 *   ?actor=<api_key_id>  filter by actor api_key_id
 *
 * Admin-gated: non-admin API keys 403. Audit visibility belongs to whoever
 * is operating the instance, not to the keys that get audited.
 */
export async function GET(req: NextRequest) {
  const auth = await requireApiKeyOrSession(req);
  if (!auth.ok) return auth.res;
  if (!auth.key.isAdmin) {
    return NextResponse.json(
      { error: "forbidden", message: "audit log is admin-only" },
      { status: 403 },
    );
  }

  const url = new URL(req.url);
  const rawLimit = Number(url.searchParams.get("limit") ?? DEFAULT_LIMIT);
  const limit = Math.max(
    1,
    Math.min(Number.isFinite(rawLimit) ? rawLimit : DEFAULT_LIMIT, MAX_LIMIT),
  );

  const conditions: SQL[] = [];

  const cursorRaw = url.searchParams.get("cursor");
  if (cursorRaw) {
    const parsedCursor = parseHitCursor(cursorRaw);
    if (parsedCursor) {
      const at = sql`${parsedCursor.at}::timestamptz`;
      conditions.push(
        parsedCursor.id
          ? or(
              lt(auditEvents.occurredAt, at),
              and(eq(auditEvents.occurredAt, at), lt(auditEvents.id, parsedCursor.id)),
            )!
          : lt(auditEvents.occurredAt, at),
      );
    }
  }

  const since = url.searchParams.get("since");
  if (since) {
    const t = Date.parse(since);
    if (!Number.isNaN(t)) {
      conditions.push(gt(auditEvents.occurredAt, new Date(t)));
    }
  }

  const eventTypes = url.searchParams.getAll("event_type").slice(0, MAX_EVENT_TYPES);
  if (eventTypes.length === 1) {
    conditions.push(eq(auditEvents.eventType, eventTypes[0]!));
  } else if (eventTypes.length > 1) {
    conditions.push(
      sql`${auditEvents.eventType} IN (${sql.join(
        eventTypes.map((t) => sql`${t}`),
        sql`, `,
      )})`,
    );
  }

  const actor = url.searchParams.get("actor");
  if (actor) {
    if (!UUID_RE.test(actor)) {
      return NextResponse.json(
        { error: "validation_error", message: "actor must be a full UUID" },
        { status: 422 },
      );
    }
    conditions.push(eq(auditEvents.actorApiKeyId, actor));
  }

  const rows = await db
    .select({ event: auditEvents, cursorTime })
    .from(auditEvents)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(sql`${auditEvents.occurredAt} DESC NULLS LAST`, desc(auditEvents.id))
    .limit(limit + 1);

  const overflow = rows.length > limit;
  const data = overflow ? rows.slice(0, limit) : rows;
  const last = overflow ? data[data.length - 1] : undefined;
  const nextCursor = last ? encodeHitCursor(last.cursorTime, last.event.id) : null;

  return NextResponse.json({
    data: data.map(({ event: r }) => ({
      id: r.id,
      occurred_at: r.occurredAt.toISOString(),
      event_type: r.eventType,
      actor_api_key_id: r.actorApiKeyId,
      actor_label: r.actorLabel,
      subject_kind: r.subjectKind,
      subject_id: r.subjectId,
      metadata: r.metadata,
      ip: r.ip,
    })),
    next_cursor: nextCursor,
  });
}
