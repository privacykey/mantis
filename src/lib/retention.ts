import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { log } from "@/lib/log";
import { consumeRateLimit } from "@/lib/rate-limit";

/**
 * Background retention sweep, idempotent. Each category opts in via env:
 *   MANTIS_HIT_RETENTION_DAYS          — hits (cascades to notifications)
 *   MANTIS_NOTIFICATION_RETENTION_DAYS — settled notifications only
 *   MANTIS_AUDIT_RETENTION_DAYS        — append-only audit_events
 *   MANTIS_SESSION_RETENTION_DAYS      — terminated sessions only
 * Unset = retain forever.
 *
 * Two drivers, both roughly hourly and coordinated via runRetentionSweepIfDue():
 * the notify worker loop and — for deployments where that worker is off
 * (Vercel, RUN_NOTIFY_WORKER=0) — each authorised /api/cron/notifications call.
 * With the worker off and no cron scheduled, nothing is ever deleted
 * (instrumentation.ts warns at boot).
 *
 * The rate_limits sweep below is the exception: it always runs and is not
 * env-gated. That table is internal operational state (one row per limiter
 * key) with no value once its fixed-window has elapsed, so leaving rows
 * forever is pure unbounded growth — a slow disk-exhaustion vector, since
 * keys include attacker-rotatable IPs (login:<ip>, auth-fail:<ip>, …).
 */

// TTL for spent rate_limits rows. All limiter windows are ~1 minute, so a day
// is comfortably past any live window — a row this old cannot be in use.
const RATE_LIMIT_RETENTION_DAYS = 1;

// Cron-driven sweeps: at most one per interval across every instance. The cron
// endpoint is typically hit once a minute, and the rate_limits / terminated-
// sessions deletes are not index-backed, so an unthrottled sweep would rescan
// those tables on every call.
const CRON_SWEEP_INTERVAL_MS = 60 * 60_000; // hourly, same as the worker
const CRON_SWEEP_SLOT_KEY = "retention-sweep";
let nextCronSweepCheckAt = 0;

/**
 * Runs the sweep if none has been claimed in the last hour, else returns null.
 * The hourly slot is claimed in the shared rate_limits table so short-lived
 * serverless instances and multiple replicas agree on it; the in-process
 * timestamp only spares this instance the UPSERT until that slot has run out.
 * A sweep that fails is retried at the next slot, as in the worker loop.
 */
export async function runRetentionSweepIfDue(): Promise<Awaited<
  ReturnType<typeof runRetentionSweep>
> | null> {
  if (Date.now() < nextCronSweepCheckAt) return null;
  const slot = await consumeRateLimit(CRON_SWEEP_SLOT_KEY, {
    limit: 1,
    windowMs: CRON_SWEEP_INTERVAL_MS,
  });
  nextCronSweepCheckAt = slot.resetAt;
  if (!slot.ok) return null;
  return runRetentionSweep();
}

function readPositiveInt(name: string): number | null {
  const raw = process.env[name];
  if (!raw) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) {
    log.warn({ var: name, value: raw }, "retention env var ignored (not a positive integer)");
    return null;
  }
  return n;
}

function retentionConfig(): {
  hitDays: number | null;
  notificationDays: number | null;
  auditDays: number | null;
  sessionDays: number | null;
} {
  return {
    hitDays: readPositiveInt("MANTIS_HIT_RETENTION_DAYS"),
    notificationDays: readPositiveInt("MANTIS_NOTIFICATION_RETENTION_DAYS"),
    auditDays: readPositiveInt("MANTIS_AUDIT_RETENTION_DAYS"),
    sessionDays: readPositiveInt("MANTIS_SESSION_RETENTION_DAYS"),
  };
}

const DELETE_BATCH_SIZE = 5_000;
const CATEGORY_BUDGET_MS = 10_000;

async function deleteInBatches(
  runBatch: () => Promise<number>,
): Promise<number> {
  const deadlineMs = Date.now() + CATEGORY_BUDGET_MS;
  let total = 0;
  while (true) {
    const deleted = await runBatch();
    total += deleted;
    if (deleted < DELETE_BATCH_SIZE || Date.now() >= deadlineMs) {
      return total;
    }
  }
}

export async function runRetentionSweep(): Promise<{
  hitsDeleted: number;
  notificationsDeleted: number;
  auditEventsDeleted: number;
  sessionsDeleted: number;
  rateLimitsDeleted: number;
}> {
  const cfg = retentionConfig();
  let hitsDeleted = 0;
  let notificationsDeleted = 0;
  let auditEventsDeleted = 0;
  let sessionsDeleted = 0;
  let rateLimitsDeleted = 0;

  if (cfg.hitDays !== null) {
    hitsDeleted = await deleteInBatches(async () => {
      const res = await db.execute<{ count: string }>(sql`
        WITH deleted AS (
          DELETE FROM hits
          WHERE ctid IN (
            SELECT ctid FROM hits
            WHERE occurred_at < now() - (${cfg.hitDays}::int * interval '1 day')
            LIMIT ${DELETE_BATCH_SIZE}
          )
          RETURNING 1
        )
        SELECT count(*) AS count FROM deleted
      `);
      return Number(res[0]?.count ?? 0);
    });
  }

  if (cfg.notificationDays !== null) {
    notificationsDeleted = await deleteInBatches(async () => {
      const res = await db.execute<{ count: string }>(sql`
        WITH deleted AS (
          DELETE FROM notifications
          WHERE ctid IN (
            SELECT ctid FROM notifications
            WHERE status IN ('succeeded', 'failed', 'aborted')
              AND updated_at < now() - (${cfg.notificationDays}::int * interval '1 day')
            LIMIT ${DELETE_BATCH_SIZE}
          )
          RETURNING 1
        )
        SELECT count(*) AS count FROM deleted
      `);
      return Number(res[0]?.count ?? 0);
    });
  }

  // audit_events has an append-only trigger (migration 0000_initial) that only
  // allows DELETE when the `mantis.allow_audit_purge` GUC is '1'. The
  // SET + DELETE must share one transaction so the `local` setting
  // survives to the DELETE.
  if (cfg.auditDays !== null) {
    auditEventsDeleted = await deleteInBatches(async () =>
      db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT set_config('mantis.allow_audit_purge', '1', true)`,
        );
        const res = await tx.execute<{ count: string }>(sql`
          WITH deleted AS (
            DELETE FROM audit_events
            WHERE ctid IN (
              SELECT ctid FROM audit_events
              WHERE occurred_at < now() - (${cfg.auditDays}::int * interval '1 day')
              LIMIT ${DELETE_BATCH_SIZE}
            )
            RETURNING 1
          )
          SELECT count(*) AS count FROM deleted
        `);
        return Number(res[0]?.count ?? 0);
      }),
    );
  }

  // Only purges terminated rows (revoked OR past expires_at). Split into two
  // sargable predicates so Postgres can use sessions_revoked_at_idx and
  // sessions_active_idx directly without an OR/COALESCE table scan.
  if (cfg.sessionDays !== null) {
    const revokedDeleted = await deleteInBatches(async () => {
      const res = await db.execute<{ count: string }>(sql`
        WITH deleted AS (
          DELETE FROM sessions
          WHERE ctid IN (
            SELECT ctid FROM sessions
            WHERE revoked_at IS NOT NULL
              AND revoked_at < now() - (${cfg.sessionDays}::int * interval '1 day')
            LIMIT ${DELETE_BATCH_SIZE}
          )
          RETURNING 1
        )
        SELECT count(*) AS count FROM deleted
      `);
      return Number(res[0]?.count ?? 0);
    });
    const expiredDeleted = await deleteInBatches(async () => {
      const res = await db.execute<{ count: string }>(sql`
        WITH deleted AS (
          DELETE FROM sessions
          WHERE ctid IN (
            SELECT ctid FROM sessions
            WHERE revoked_at IS NULL
              AND expires_at < now() - (${cfg.sessionDays}::int * interval '1 day')
            LIMIT ${DELETE_BATCH_SIZE}
          )
          RETURNING 1
        )
        SELECT count(*) AS count FROM deleted
      `);
      return Number(res[0]?.count ?? 0);
    });
    sessionsDeleted = revokedDeleted + expiredDeleted;
  }

  // Always-on, unlike the env-gated categories above: drop rate_limits rows
  // whose window elapsed long ago. A plain DELETE is idempotent and safe to
  // run concurrently — overlapping sweeps just delete intersecting row sets.
  {
    rateLimitsDeleted = await deleteInBatches(async () => {
      const res = await db.execute<{ count: string }>(sql`
        WITH deleted AS (
          DELETE FROM rate_limits
          WHERE ctid IN (
            SELECT ctid FROM rate_limits
            WHERE window_start < now() - (${RATE_LIMIT_RETENTION_DAYS}::int * interval '1 day')
            LIMIT ${DELETE_BATCH_SIZE}
          )
          RETURNING 1
        )
        SELECT count(*) AS count FROM deleted
      `);
      return Number(res[0]?.count ?? 0);
    });
  }

  if (
    hitsDeleted > 0 ||
    notificationsDeleted > 0 ||
    auditEventsDeleted > 0 ||
    sessionsDeleted > 0 ||
    rateLimitsDeleted > 0
  ) {
    log.info(
      {
        hitsDeleted,
        notificationsDeleted,
        auditEventsDeleted,
        sessionsDeleted,
        rateLimitsDeleted,
        cfg,
      },
      "retention sweep deleted rows",
    );
  }
  return {
    hitsDeleted,
    notificationsDeleted,
    auditEventsDeleted,
    sessionsDeleted,
    rateLimitsDeleted,
  };
}
