import { spawnSync } from "node:child_process";
import type { ResolvedCloudflareAuth } from "./config.js";

/** Header name Cloudflare Access checks when authenticating via JWT. */
const HEADER_ACCESS_TOKEN = "cf-access-token";

/** Header pair Cloudflare Access checks when authenticating via Service Auth. */
const HEADER_CLIENT_ID = "CF-Access-Client-Id";
const HEADER_CLIENT_SECRET = "CF-Access-Client-Secret";

/**
 * Cached JWT for the current process. `cloudflared access token` also caches
 * on disk in ~/.cloudflared/, but we cache in memory to avoid the ~50ms
 * subprocess spawn cost on each API call within one CLI invocation.
 */
const jwtCache = new Map<string, { token: string; expMs: number | null }>();

export class CloudflareAuthError extends Error {}

function assertHttpAppUrl(appUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(appUrl);
  } catch {
    throw new CloudflareAuthError(`Invalid Cloudflare Access app URL: ${appUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new CloudflareAuthError(`Cloudflare Access app URL must use http(s): ${appUrl}`);
  }
  return parsed.toString();
}

function parseJwtExpMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

export function invalidateCloudflareJwt(appUrl: string): void {
  jwtCache.delete(appUrl);
  try {
    jwtCache.delete(assertHttpAppUrl(appUrl));
  } catch {
    // ignore invalid URLs during cache eviction
  }
}

export function cloudflaredInstalled(): boolean {
  const r = spawnSync("cloudflared", ["--version"], { encoding: "utf8" });
  return r.status === 0;
}

/**
 * Asks the local `cloudflared` daemon for the current Cloudflare Access JWT
 * for the given application URL. Returns null if no valid token is cached.
 *
 * `cloudflared access token` prints the token to stdout and exits 0 when
 * a cached token is available. When the cached token is missing or expired,
 * the command exits non-zero with a message like:
 *   "Unable to find token for provided application."
 */
export function fetchCloudflareJwt(appUrl: string): string {
  const normalizedUrl = assertHttpAppUrl(appUrl);
  const cached = jwtCache.get(normalizedUrl);
  // Refresh 30s before expiry so long-running watch/tail commands don't stall on a stale JWT.
  if (cached && (cached.expMs === null || Date.now() < cached.expMs - 30_000)) {
    return cached.token;
  }
  jwtCache.delete(normalizedUrl);

  if (!cloudflaredInstalled()) {
    throw new CloudflareAuthError(
      "`cloudflared` binary not found. Install from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ or use --mode service-auth instead.",
    );
  }

  const r = spawnSync(
    "cloudflared",
    ["access", "token", "--app", normalizedUrl],
    { encoding: "utf8" },
  );

  if (r.status !== 0) {
    const stderr = (r.stderr ?? "").trim();
    throw new CloudflareAuthError(
      `cloudflared access token failed: ${stderr || "no cached token"}. Run \`mantis cloudflare login\` to authenticate.`,
    );
  }

  // cloudflared sometimes emits informational lines on stderr and the token on stdout.
  // Strip whitespace and validate.
  const token = (r.stdout ?? "").trim();
  if (!token || token.includes(" ") || token.length < 50) {
    throw new CloudflareAuthError(
      `cloudflared returned no token. Run \`mantis cloudflare login\` to authenticate.`,
    );
  }
  jwtCache.set(normalizedUrl, { token, expMs: parseJwtExpMs(token) });
  return token;
}

/**
 * Drives `cloudflared access login` interactively — opens the user's browser
 * to the Cloudflare Access SSO flow for the given app URL. Returns once the
 * user has completed login and cloudflared has cached the resulting token.
 */
export function cloudflareInteractiveLogin(appUrl: string): void {
  const normalizedUrl = assertHttpAppUrl(appUrl);
  if (!cloudflaredInstalled()) {
    throw new CloudflareAuthError(
      "`cloudflared` binary not found. Install it first.",
    );
  }
  const r = spawnSync("cloudflared", ["access", "login", normalizedUrl], {
    stdio: "inherit",
  });
  if (r.status !== 0) {
    throw new CloudflareAuthError(
      "cloudflared access login failed or was cancelled.",
    );
  }
  jwtCache.delete(normalizedUrl);
}

export function cloudflareInteractiveLogout(appUrl: string): void {
  const normalizedUrl = assertHttpAppUrl(appUrl);
  if (!cloudflaredInstalled()) return;
  spawnSync("cloudflared", ["access", "logout", "--app", normalizedUrl], {
    stdio: "ignore",
  });
  jwtCache.delete(normalizedUrl);
}

/**
 * Builds the header set the request layer should inject for the configured
 * Cloudflare Access auth mode. Returns null when no CF auth is configured.
 */
export function buildCloudflareHeaders(
  cf: ResolvedCloudflareAuth | undefined,
): Record<string, string> | null {
  if (!cf) return null;
  if (cf.mode === "service-auth") {
    return {
      [HEADER_CLIENT_ID]: cf.clientId,
      [HEADER_CLIENT_SECRET]: cf.clientSecret,
    };
  }
  const token = fetchCloudflareJwt(cf.appUrl);
  return { [HEADER_ACCESS_TOKEN]: token };
}
