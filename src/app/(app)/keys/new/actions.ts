"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { keys, type NotificationChannel, type ResponseKind } from "@/db/schema";
import { audit } from "@/lib/audit";
import { clientIpFromHeaders } from "@/lib/request-info";
import { getSessionApiKey } from "@/lib/session";
import { newPublicId } from "@/lib/keys";
import { validateDestination } from "@/lib/notify/channels";
import {
  createKeyWithDestinations,
  type DestinationInput,
} from "@/lib/notify/destinations";
import { getPreset, isPresetId } from "@/lib/presets";
import { hasControlChars } from "@/lib/validators";

export type CreateState = {
  error?: string;
  destinationWarnings?: Array<{ index: number; error: string }>;
};

const VALID_KINDS: ResponseKind[] = ["gif", "empty", "json", "redirect", "html"];
// home_assistant was missing here, so the dashboard rejected a channel the
// API, schema and senders all support.
const VALID_CHANNELS: NotificationChannel[] = [
  "webhook",
  "email",
  "slack",
  "discord",
  "teams",
  "home_assistant",
];

export async function createKeyAction(
  _prev: CreateState,
  formData: FormData,
): Promise<CreateState> {
  const session = await getSessionApiKey();
  if (!session) redirect("/login");

  const memo = String(formData.get("memo") ?? "").trim();
  if (!memo) return { error: "memo is required" };
  if (memo.length > 500) return { error: "memo too long (max 500)" };
  if (hasControlChars(memo)) return { error: "memo must not contain control characters" };

  const presetRaw = String(formData.get("preset") ?? "");
  const preset = getPreset(isPresetId(presetRaw) ? presetRaw : null);
  const responseKindRaw = String(formData.get("response_kind") ?? preset.responseKind);
  if (!(VALID_KINDS as string[]).includes(responseKindRaw)) {
    return { error: "invalid trigger response" };
  }
  const responseKind = responseKindRaw as ResponseKind;

  let responsePayload: unknown = null;
  if (responseKind === "redirect") {
    const url = String(formData.get("redirect_url") ?? "").trim();
    if (!url) return { error: "redirect URL is required" };
    if (url.length > 2048) return { error: "redirect URL too long (max 2048)" };
    if (hasControlChars(url)) return { error: "redirect URL must not contain control characters" };
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { error: "redirect URL is malformed" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { error: "redirect URL must be http(s)" };
    }
    responsePayload = { url };
  } else if (responseKind === "html") {
    const html = String(formData.get("html_body") ?? "").trim();
    if (!html) return { error: "HTML body is required" };
    if (html.length > 64 * 1024) return { error: "HTML body too long (max 64KB)" };
    responsePayload = { html };
  } else if (responseKind === "json") {
    const raw = String(formData.get("json_body") ?? "").trim();
    if (raw) {
      if (raw.length > 64 * 1024) return { error: "JSON body too long (max 64KB)" };
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { error: "JSON body is invalid JSON" };
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { error: "JSON body must be a JSON object" };
      }
      responsePayload = parsed;
    }
  }

  // Destinations: form fields `destinations[N][channel]` and `destinations[N][target]`,
  // capped at 50 (matching the HTTP API) and deduplicated per (channel, target).
  const destinations: DestinationInput[] = [];
  const seenIdx = new Set<number>();
  for (const [k] of formData.entries()) {
    const m = /^destinations\[(\d+)\]\[channel\]$/.exec(k);
    if (m) seenIdx.add(Number(m[1]));
  }
  const seenPairs = new Set<string>();
  for (const idx of [...seenIdx].sort((a, b) => a - b)) {
    const channelRaw = String(formData.get(`destinations[${idx}][channel]`) ?? "");
    const target = String(formData.get(`destinations[${idx}][target]`) ?? "").trim();
    if (!target) continue; // skip blank rows
    if (destinations.length >= 50) {
      return { error: "use at most 50 destinations" };
    }
    if (hasControlChars(target)) {
      return { error: `destination ${idx + 1}: target must not contain control characters` };
    }
    if (!(VALID_CHANNELS as string[]).includes(channelRaw)) {
      return { error: `destination ${idx + 1}: invalid channel` };
    }
    const channel = channelRaw as NotificationChannel;
    const v = validateDestination(channel, target);
    if (!v.ok) {
      return { error: `destination ${idx + 1}: ${v.error}` };
    }
    const pair = `${channel}\0${target}`;
    if (seenPairs.has(pair)) continue;
    seenPairs.add(pair);
    destinations.push({ channel, target });
  }

  const dedupRaw = String(formData.get("dedupe_window_seconds") ?? preset.dedupeWindowSeconds);
  const dedupeWindowSeconds = Number.parseInt(dedupRaw, 10);
  if (!Number.isFinite(dedupeWindowSeconds) || dedupeWindowSeconds < 0 || dedupeWindowSeconds > 86_400) {
    return { error: "dedupe window must be 0–86400 seconds" };
  }

  const { key: row, results } = await createKeyWithDestinations(
    {
      publicId: newPublicId(),
      memo,
      responseKind,
      responsePayload: responsePayload as object | null,
      dedupeWindowSeconds,
      createdByApiKeyId: session.id,
    },
    destinations,
  );

  const h = await headers();
  await audit({
    type: "key.created",
    actorApiKeyId: session.id,
    actorLabel: session.name,
    subjectKind: "key",
    subjectId: row.id,
    metadata: {
      memo: row.memo,
      response_kind: row.responseKind,
      destination_count: results.length,
      destination_channels: results.map((r) => r.destination.channel),
      via: "dashboard",
    },
    ip: clientIpFromHeaders((n) => h.get(n)),
  });

  // Carry the preset through so the key page can surface the matching
  // download format instead of a generic format list.
  const presetQuery = isPresetId(presetRaw) ? `?preset=${presetRaw}` : "";
  redirect(`/keys/${row.id}${presetQuery}`);
}
