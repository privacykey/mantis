import type { Destination, NotificationChannel } from "../lib/api.js";
import { destinationError, destinationTarget } from "../lib/destination-format.js";
import {
  c,
  emit,
  fail,
  hintLines,
  mark,
  safeText,
  table,
  truncate,
} from "../lib/out.js";
import { deliveryLines } from "../lib/hit-format.js";
import { resolveKeyRef, resolveKeyRefForAction } from "../lib/resolve.js";
import { withClient, type GlobalOpts } from "../lib/runner.js";
import { ALL_CHANNELS } from "../lib/channels.js";

const VALID_CHANNELS = ALL_CHANNELS;

export async function listDestinationsCmd(
  keyId: string,
  opts: GlobalOpts,
): Promise<void> {
  await withClient(opts, async (client) => {
    const fullId = await resolveKeyRef(client, keyId);
    const key = await client.getKey(fullId);
    emit(
      () => {
        if (key.destinations.length === 0) {
          // Empty-state guidance goes to stderr so `dest list | wc -l` stays
          // honest; mirrors the dest-add error phrasing.
          process.stderr.write(
            "No destinations yet, so hits on this key are only logged.\n" +
              hintLines(
                `Add one with \`mantis dest add ${safeText(keyId)} webhook https://example.com/hook\`. Channels: ${VALID_CHANNELS.join(", ")}.`,
              ),
          );
          return;
        }
        // Targets are set by whoever configured the key; escape before cutting.
        const rows = key.destinations.map((d) => [
          safeText(d.id).slice(0, 8),
          safeText(d.channel),
          truncate(destinationTarget(d.channel, d.target), 60),
          statusIcon(d.last_activation_status),
        ]);
        process.stdout.write(
          table(["id", "channel", "target", "activation"], rows) + "\n",
        );
      },
      { data: key.destinations },
    );
  });
}

export async function addDestinationCmd(
  keyId: string,
  channelArg: string | undefined,
  targetArg: string | undefined,
  opts: GlobalOpts & { channel?: string; target?: string },
): Promise<void> {
  const channel = opts.channel ?? channelArg;
  const target = opts.target ?? targetArg;
  if (!channel || !(VALID_CHANNELS as readonly string[]).includes(channel)) {
    fail(
      `destination channel is required. Try \`mantis dest add ${keyId} webhook https://example.com/hook\` (channels: ${VALID_CHANNELS.join(", ")})`,
    );
  }
  if (!target) {
    fail(
      `destination target is required. Try \`mantis dest add ${keyId} ${channel} <url-or-email>\``,
    );
  }
  await withClient(opts, async (client) => {
    const fullId = await resolveKeyRefForAction(client, keyId);
    const key = await client.getKey(fullId);
    const next: Array<{ channel: NotificationChannel; target: string }> = [
      ...key.destinations.map((d) => ({ channel: d.channel, target: d.target })),
      { channel: channel as NotificationChannel, target },
    ];
    const updated = await client.patchKey(fullId, { destinations: next });
    const added = updated.destinations[updated.destinations.length - 1];
    emit(
      () => {
        if (!added) {
          process.stderr.write(c.red("added but no row returned\n"));
          return;
        }
        const ok = added.last_activation_status === "ok";
        process.stdout.write(
          `${ok ? mark("ok") : mark("warn")} Added ${safeText(added.channel)}: ${destinationTarget(added.channel, added.target)}\n`,
        );
        if (!ok && added.last_activation_error) {
          process.stdout.write(
            `  ${c.dim("activation failed:")} ${destinationError(added.channel, added.last_activation_error)}\n`,
          );
        }
        if (added.signing_secret) {
          process.stdout.write(
            `  ${c.dim("signing secret:")} ${safeText(added.signing_secret)}\n` +
              `  ${c.dim("(receiver verifies X-Mantis-Signature: sha256=hex of HMAC-SHA256(`{ts}.{body}`, secret))")}\n`,
          );
        }
      },
      { destinations: updated.destinations },
    );
  });
}

export async function rmDestinationCmd(
  keyId: string,
  destinationIdOrPrefix: string,
  opts: GlobalOpts,
): Promise<void> {
  await withClient(opts, async (client) => {
    const fullId = await resolveKeyRefForAction(client, keyId);
    const key = await client.getKey(fullId);
    const matches = key.destinations.filter(
      (d) => d.id === destinationIdOrPrefix || d.id.startsWith(destinationIdOrPrefix),
    );
    if (matches.length === 0) {
      fail(`no destination matches ${destinationIdOrPrefix} on key ${fullId}`);
    }
    if (matches.length > 1) {
      fail(
        `ambiguous prefix ${destinationIdOrPrefix} matches ${matches.length} destinations — use a longer id`,
      );
    }
    const target = matches[0]!;
    const next = key.destinations
      .filter((d) => d.id !== target.id)
      .map((d) => ({ channel: d.channel, target: d.target }));
    await client.patchKey(fullId, { destinations: next });
    emit(
      () => {
        process.stdout.write(
          `${mark("ok")} Removed ${safeText(target.channel)}: ${truncate(destinationTarget(target.channel, target.target), 60)}\n`,
        );
      },
      { removed: target },
    );
  });
}

export async function testDestinationCmd(
  keyId: string,
  opts: GlobalOpts & { yes?: boolean },
): Promise<void> {
  await withClient(opts, async (client) => {
    // Without --yes this only previews (and names the key itself); with it,
    // the key is fired, so say which key a symbolic ref picked first.
    const fullId = opts.yes
      ? await resolveKeyRefForAction(client, keyId)
      : await resolveKeyRef(client, keyId);
    const key = await client.getKey(fullId);

    if (key.destinations.length === 0) {
      fail(
        `key ${fullId} has no destinations. Run \`mantis dest add ${fullId} <channel> <target>\` first.`,
      );
    }

    if (!opts.yes) {
      process.stderr.write(
        `${mark("warn")} ${c.yellow(`This will trigger the key URL and fire all ${key.destinations.length} configured destination(s).`)}\n`,
      );
      // The test is indistinguishable from a real fire on the server side.
      process.stderr.write(
        c.yellow(
          `   it records a REAL hit: the hit stays in this key's history, trips the key's monitor if one is enabled (latch mode stays tripped until \`mantis reset\`), and anchors the key's dedupe window — a genuine hit inside that window is recorded as a duplicate and sends no notification.\n`,
        ),
      );
      process.stderr.write(
        c.dim(`   key:  ${safeText(fullId).slice(0, 8)} — ${safeText(key.memo)}\n`),
      );
      process.stderr.write(
        c.dim(`   url:  ${safeText(key.url)}\n`),
      );
      for (const d of key.destinations) {
        process.stderr.write(
          c.dim(`     → ${safeText(d.channel)}: ${destinationTarget(d.channel, d.target)}\n`),
        );
      }
      process.stderr.write(c.dim(`\n   re-run with --yes to confirm.\n`));
      return;
    }

    // Find the most recent hit id (if any) so we can detect the new one.
    const beforePage = await client.listHits(fullId, { limit: 1 });
    const previousLatestId = beforePage.data[0]?.id ?? null;

    // Trigger via a normal GET with a distinctive UA so the receiver can
    // distinguish a CLI-issued test from a real fire. Never follow redirects
    // (redirect-kind canaries should not redirect the CLI into internal hosts).
    const triggerRes = await fetch(key.url, {
      method: "GET",
      headers: { "User-Agent": "mantis-cli-test/1.0" },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    void triggerRes.body?.cancel().catch(() => {});
    process.stderr.write(
      `${c.dim("trigger:")} ${triggerRes.status} ${safeText(triggerRes.statusText)}\n`,
    );

    // Poll for the new hit and its notification statuses (up to ~10s).
    const deadline = Date.now() + 10_000;
    let newHit: Awaited<ReturnType<typeof client.listHits>>["data"][0] | null = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      const page = await client.listHits(fullId, { limit: 5 });
      const latest = page.data[0];
      if (latest && latest.id !== previousLatestId) {
        newHit = latest;
        if (latest.notifications.length === key.destinations.length) break;
      }
    }

    if (!newHit) {
      fail(
        "trigger completed but no new hit appeared after 10s. Check the server logs.",
      );
    }

    emit(
      () => {
        const w = process.stdout.write.bind(process.stdout);
        w(`${mark("ok")} Test hit ${c.bold(safeText(newHit.id).slice(0, 8))} recorded ${c.dim(formatRelative(newHit.occurred_at))}\n`);
        if (newHit.notifications.length === 0) {
          w(
            hintLines(
              `Notifications are still pending. \`mantis hits ${fullId.slice(0, 8)} --verbose\` shows them once they land.`,
              "  ",
            ),
          );
          return;
        }
        for (const line of deliveryLines(newHit.notifications, (process.stdout.columns ?? 80) - 2)) {
          w(`  ${line}\n`);
        }
      },
      {
        hit_id: newHit.id,
        occurred_at: newHit.occurred_at,
        notifications: newHit.notifications,
      },
    );
  });
}

function formatRelative(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 1000) return "just now";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  return `${Math.round(ms / 60_000)}m ago`;
}

export async function rotateDestinationSecretCmd(
  keyId: string,
  destinationIdOrPrefix: string,
  opts: GlobalOpts & { yes?: boolean },
): Promise<void> {
  await withClient(opts, async (client) => {
    const fullId = opts.yes
      ? await resolveKeyRefForAction(client, keyId)
      : await resolveKeyRef(client, keyId);
    const key = await client.getKey(fullId);
    const matches = key.destinations.filter(
      (d) =>
        d.id === destinationIdOrPrefix ||
        d.id.startsWith(destinationIdOrPrefix),
    );
    if (matches.length === 0) {
      fail(`no destination matches ${destinationIdOrPrefix} on key ${fullId}`);
    }
    if (matches.length > 1) {
      fail(
        `ambiguous prefix ${destinationIdOrPrefix} matches ${matches.length} destinations — use a longer id`,
      );
    }
    const target = matches[0]!;
    if (target.channel !== "webhook") {
      fail(
        `rotate-secret is only supported on webhook destinations (this one is ${target.channel})`,
      );
    }

    if (!opts.yes) {
      process.stderr.write(
        `${mark("warn")} ${c.yellow(`This rotates the HMAC signing secret on ${safeText(target.channel)}: ${truncate(destinationTarget(target.channel, target.target), 60)}.`)}\n`,
      );
      process.stderr.write(
        c.dim(
          `   in-flight notifications keep the old secret; future hits use the new one.\n   the new secret is shown ONCE and never again — capture it before closing the terminal.\n   re-run with --yes to proceed.\n`,
        ),
      );
      return;
    }

    const updated = await client.rotateDestinationSecret(fullId, target.id);
    emit(
      () => {
        process.stdout.write(
          `${mark("ok")} Rotated signing secret for ${safeText(target.channel)}: ${destinationTarget(target.channel, target.target)}\n`,
        );
        if (updated.signing_secret) {
          process.stdout.write(`\n${c.bold("new signing secret (save it now):")}\n`);
          process.stdout.write(`  ${c.cyan(safeText(updated.signing_secret))}\n\n`);
          process.stdout.write(
            c.dim(
              `Update your receiver to verify HMAC-SHA256(\`{ts}.{body}\`, secret) → X-Mantis-Signature.\n`,
            ),
          );
        }
      },
      updated,
    );
  });
}

function statusIcon(status: Destination["last_activation_status"]): string {
  if (status === "ok") return `${mark("ok")} ok`;
  if (status === "failed") return `${mark("fail")} ${c.red("failed")}`;
  return `${mark("pending")} ${c.dim("not activated yet")}`;
}
