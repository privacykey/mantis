import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Entry } from "@napi-rs/keyring";
import { maybeEmitKeychainNotice } from "./keychain-notice.js";
import type { ColorMode, OutputMode } from "./out.js";

const CONFIG_DIR = join(
  process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
  "mantis",
);
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

/** Absolute path to the config file (for `mantis config path`). */
export const CONFIG_PATH = CONFIG_FILE;
const KEYCHAIN_SERVICE = "mantis-cli";
const KEYCHAIN_SERVICE_CF = "mantis-cli-cf";

export type CloudflareAccessMode = "sso" | "service-auth";

export type ProfileEntry = {
  baseUrl: string;
  keyPrefix?: string;
  /** URL of the Cloudflare Access application gating this mantis (e.g. https://mantis.example.com). */
  cloudflareAccessAppUrl?: string;
  /** How the CLI gets a credential past Cloudflare Access. */
  cloudflareAccessMode?: CloudflareAccessMode;
  /** Default mantis-edge worker URL for `mantis edge mint` calls under this profile. */
  edgeWorkerUrl?: string;
};

/** Machine-wide defaults applied below explicit flags (see `mantis config`). */
export type CliDefaults = {
  output?: OutputMode;
  color?: ColorMode;
  "redact-webhooks"?: "on" | "off";
};

export type StoredConfig = {
  currentProfile: string;
  profiles: Record<string, ProfileEntry>;
  defaults?: CliDefaults;
};

export const DEFAULT_PROFILE = "default";

function isProfileShape(v: unknown): v is StoredConfig {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.currentProfile === "string" &&
    typeof o.profiles === "object" &&
    o.profiles !== null
  );
}

function isLegacyShape(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  return typeof (v as Record<string, unknown>).baseUrl === "string";
}

export async function readConfig(): Promise<StoredConfig | null> {
  try {
    const raw = await readFile(CONFIG_FILE, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (isProfileShape(parsed)) return parsed;
    if (isLegacyShape(parsed)) {
      const o = parsed as {
        baseUrl: string;
        keyPrefix?: string;
        cloudflareAccessAppUrl?: string;
        cloudflareAccessMode?: CloudflareAccessMode;
      };
      const migrated: StoredConfig = {
        currentProfile: DEFAULT_PROFILE,
        profiles: {
          [DEFAULT_PROFILE]: {
            baseUrl: o.baseUrl,
            keyPrefix: o.keyPrefix,
            cloudflareAccessAppUrl: o.cloudflareAccessAppUrl,
            cloudflareAccessMode: o.cloudflareAccessMode,
          },
        },
      };
      await writeConfig(migrated);
      return migrated;
    }
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

const FORBIDDEN_PROFILE_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function assertSafeProfileName(name: string): void {
  if (!name || FORBIDDEN_PROFILE_NAMES.has(name)) {
    throw new AuthError(`invalid profile name: '${name}'`);
  }
}

function lookupProfile(
  stored: StoredConfig | null | undefined,
  name: string,
): ProfileEntry | undefined {
  if (
    !stored ||
    FORBIDDEN_PROFILE_NAMES.has(name) ||
    !Object.hasOwn(stored.profiles, name)
  ) {
    return undefined;
  }
  return stored.profiles[name];
}

export async function writeConfig(cfg: StoredConfig): Promise<void> {
  const dir = dirname(CONFIG_FILE);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpFile = `${CONFIG_FILE}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tmpFile, JSON.stringify(cfg, null, 2) + "\n", {
      mode: 0o600,
    });
    await chmod(tmpFile, 0o600).catch(() => {});
    await rename(tmpFile, CONFIG_FILE);
  } catch (err) {
    await rm(tmpFile, { force: true }).catch(() => {});
    throw err;
  }
}

export async function clearConfig(): Promise<void> {
  try {
    await rm(CONFIG_FILE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export function getKey(baseUrl: string): string | null {
  const eraseNotice = maybeEmitKeychainNotice();
  try {
    return new Entry(KEYCHAIN_SERVICE, baseUrl).getPassword();
  } catch {
    return null;
  } finally {
    eraseNotice?.();
  }
}

export function setKey(baseUrl: string, key: string): void {
  const eraseNotice = maybeEmitKeychainNotice();
  try {
    new Entry(KEYCHAIN_SERVICE, baseUrl).setPassword(key);
  } finally {
    eraseNotice?.();
  }
}

export function deleteKey(baseUrl: string): void {
  const eraseNotice = maybeEmitKeychainNotice();
  try {
    new Entry(KEYCHAIN_SERVICE, baseUrl).deletePassword();
  } catch {
    /* nonexistent entries throw on some platforms; ignore */
  } finally {
    eraseNotice?.();
  }
}

export type CloudflareServiceAuth = {
  client_id: string;
  client_secret: string;
};

export function getCloudflareServiceAuth(
  baseUrl: string,
): CloudflareServiceAuth | null {
  const eraseNotice = maybeEmitKeychainNotice();
  try {
    const raw = new Entry(KEYCHAIN_SERVICE_CF, baseUrl).getPassword();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CloudflareServiceAuth;
    if (
      typeof parsed?.client_id !== "string" ||
      typeof parsed?.client_secret !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  } finally {
    eraseNotice?.();
  }
}

export function setCloudflareServiceAuth(
  baseUrl: string,
  creds: CloudflareServiceAuth,
): void {
  const eraseNotice = maybeEmitKeychainNotice();
  try {
    new Entry(KEYCHAIN_SERVICE_CF, baseUrl).setPassword(JSON.stringify(creds));
  } finally {
    eraseNotice?.();
  }
}

export function deleteCloudflareServiceAuth(baseUrl: string): void {
  const eraseNotice = maybeEmitKeychainNotice();
  try {
    new Entry(KEYCHAIN_SERVICE_CF, baseUrl).deletePassword();
  } catch {
    /* ignore */
  } finally {
    eraseNotice?.();
  }
}

export type ResolvedCloudflareAuth =
  | { mode: "sso"; appUrl: string }
  | { mode: "service-auth"; clientId: string; clientSecret: string };

export type ResolvedAuth = {
  baseUrl: string;
  key: string;
  profile?: string;
  cloudflare?: ResolvedCloudflareAuth;
};

export class AuthError extends Error {}

/**
 * Profile-resolution order:
 *   1. opts.baseUrl override (ad-hoc; no profile lookup)
 *   2. opts.profile (explicit --profile flag)
 *   3. MANTIS_PROFILE env var
 *   4. stored currentProfile
 */
function resolveProfileName(
  opts: { profile?: string },
  stored: StoredConfig | null,
): string | undefined {
  return (
    opts.profile ?? process.env.MANTIS_PROFILE ?? stored?.currentProfile
  );
}

/**
 * Resolve which server to talk to and the API key for it.
 *
 * Base URL precedence:
 *   1. opts.baseUrl (`--base-url`)          — ad-hoc, no profile / CF Access
 *   2. explicit profile (`--profile` / `MANTIS_PROFILE`) — must exist
 *   3. `MANTIS_BASE_URL` env var            — ad-hoc (CI / containers)
 *   4. stored `currentProfile`
 *
 * API key precedence: `--key` > `MANTIS_API_KEY` > keychain entry for the
 * resolved base URL. The env vars let headless/CI runs supply credentials
 * without putting the secret on argv (where it leaks via `ps` / shell history)
 * or depending on an OS keychain that may not exist on a CI runner.
 */
export async function resolveAuth(opts: {
  baseUrl?: string;
  key?: string;
  profile?: string;
}): Promise<ResolvedAuth> {
  const stored = await readConfig();

  let baseUrl: string | undefined;
  let profileName: string | undefined;
  let profileEntry: ProfileEntry | undefined;

  if (opts.baseUrl) {
    baseUrl = opts.baseUrl.replace(/\/$/, "");
  } else {
    const namedProfile = opts.profile ?? process.env.MANTIS_PROFILE;
    if (namedProfile) {
      // An explicitly requested profile must exist — don't silently fall back
      // to MANTIS_BASE_URL and talk to a different server than the user named.
      const found = lookupProfile(stored, namedProfile);
      if (!found) {
        throw new AuthError(
          `profile '${namedProfile}' not found. Run \`mantis login --profile ${namedProfile}\` or \`mantis profile list\``,
        );
      }
      profileName = namedProfile;
      profileEntry = found;
      baseUrl = found.baseUrl;
    } else if (process.env.MANTIS_BASE_URL) {
      baseUrl = process.env.MANTIS_BASE_URL.replace(/\/$/, "");
    } else if (stored?.currentProfile) {
      const found = lookupProfile(stored, stored.currentProfile);
      if (!found) {
        throw new AuthError(
          `profile '${stored.currentProfile}' not found. Run \`mantis login --profile ${stored.currentProfile}\` or \`mantis profile list\``,
        );
      }
      profileName = stored.currentProfile;
      profileEntry = found;
      baseUrl = found.baseUrl;
    } else {
      throw new AuthError(
        "no profile configured. Run `mantis login`, pass --base-url / --profile, or set MANTIS_BASE_URL + MANTIS_API_KEY",
      );
    }
  }

  const key = opts.key ?? process.env.MANTIS_API_KEY ?? getKey(baseUrl);
  if (!key) {
    throw new AuthError(
      `no API key for ${baseUrl}. Run \`mantis login${profileName ? ` --profile ${profileName}` : ""}\`, pass --key, or set MANTIS_API_KEY`,
    );
  }

  const cloudflare = resolveCloudflareAuth(baseUrl, profileEntry);
  return { baseUrl, key, profile: profileName, cloudflare };
}

/** Resolve Access credentials without requiring an existing Mantis API key. */
export function resolveCloudflareAuth(
  baseUrl: string,
  profileEntry: ProfileEntry | null | undefined,
): ResolvedCloudflareAuth | undefined {
  if (profileEntry?.cloudflareAccessMode === "service-auth") {
    const sa = getCloudflareServiceAuth(baseUrl);
    if (sa) {
      return {
        mode: "service-auth",
        clientId: sa.client_id,
        clientSecret: sa.client_secret,
      };
    }
  } else if (
    profileEntry?.cloudflareAccessMode === "sso" &&
    profileEntry.cloudflareAccessAppUrl
  ) {
    return { mode: "sso", appUrl: profileEntry.cloudflareAccessAppUrl };
  }
}

/** Returns the profile name selected by env/current — used by login / profile / edge commands. */
export async function getCurrentProfileName(
  override?: string,
): Promise<string | undefined> {
  const stored = await readConfig();
  return resolveProfileName({ profile: override }, stored);
}

export async function listProfiles(): Promise<{
  current: string | null;
  profiles: Array<{ name: string; entry: ProfileEntry }>;
}> {
  const stored = await readConfig();
  if (!stored) return { current: null, profiles: [] };
  return {
    current: stored.currentProfile,
    profiles: Object.entries(stored.profiles).map(([name, entry]) => ({
      name,
      entry,
    })),
  };
}

export async function getProfile(name: string): Promise<ProfileEntry | null> {
  const stored = await readConfig();
  return lookupProfile(stored, name) ?? null;
}

export async function setProfile(
  name: string,
  entry: ProfileEntry,
): Promise<void> {
  assertSafeProfileName(name);
  const stored = (await readConfig()) ?? {
    currentProfile: name,
    profiles: {},
  };
  stored.profiles[name] = entry;
  if (!stored.currentProfile || !lookupProfile(stored, stored.currentProfile)) {
    stored.currentProfile = name;
  }
  await writeConfig(stored);
}

export async function patchProfile(
  name: string,
  patch: Partial<ProfileEntry>,
): Promise<ProfileEntry> {
  assertSafeProfileName(name);
  const stored = await readConfig();
  const existing = lookupProfile(stored, name);
  if (!stored || !existing) {
    throw new AuthError(`profile '${name}' not found`);
  }
  const merged = { ...existing, ...patch };
  stored.profiles[name] = merged;
  await writeConfig(stored);
  return merged;
}

export async function removeProfile(name: string): Promise<{
  removed: boolean;
  baseUrl?: string;
  wasCurrent: boolean;
  newCurrent?: string;
  credentialsRetained?: boolean;
}> {
  const stored = await readConfig();
  const removed = lookupProfile(stored, name);
  if (!stored || !removed) {
    return { removed: false, wasCurrent: false };
  }
  delete stored.profiles[name];
  const wasCurrent = stored.currentProfile === name;
  let newCurrent: string | undefined;
  if (wasCurrent) {
    const remaining = Object.keys(stored.profiles);
    if (remaining.length > 0) {
      stored.currentProfile = remaining[0]!;
      newCurrent = stored.currentProfile;
    } else {
      const hasDefaults =
        stored.defaults && Object.keys(stored.defaults).length > 0;
      if (hasDefaults) {
        stored.currentProfile = "";
        await writeConfig(stored);
      } else {
        // No profiles or defaults left — drop config entirely
        await clearConfig();
      }
      deleteKey(removed.baseUrl);
      deleteCloudflareServiceAuth(removed.baseUrl);
      return { removed: true, baseUrl: removed.baseUrl, wasCurrent, credentialsRetained: false };
    }
  }
  await writeConfig(stored);
  const credentialsRetained = Object.values(stored.profiles).some((p) => p.baseUrl === removed.baseUrl);
  if (!credentialsRetained) {
    deleteKey(removed.baseUrl);
    deleteCloudflareServiceAuth(removed.baseUrl);
  }
  return { removed: true, baseUrl: removed.baseUrl, wasCurrent, newCurrent, credentialsRetained };
}

export async function useProfile(name: string): Promise<void> {
  const stored = await readConfig();
  if (!stored || !lookupProfile(stored, name)) {
    throw new AuthError(`profile '${name}' not found`);
  }
  stored.currentProfile = name;
  await writeConfig(stored);
}

export async function getDefaults(): Promise<CliDefaults> {
  return (await readConfig())?.defaults ?? {};
}

/**
 * Merge a patch into the stored defaults. A key set to `undefined` is removed.
 * Creates the config file (with no profiles) if it doesn't exist yet, so a
 * preference can be set before logging in.
 */
export async function setDefaults(patch: CliDefaults): Promise<CliDefaults> {
  const stored = (await readConfig()) ?? { currentProfile: "", profiles: {} };
  const next: CliDefaults = { ...stored.defaults, ...patch };
  for (const key of Object.keys(next) as (keyof CliDefaults)[]) {
    if (next[key] === undefined) delete next[key];
  }
  stored.defaults = next;
  await writeConfig(stored);
  return next;
}
