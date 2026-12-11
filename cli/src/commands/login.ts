import { MantisClient } from "../lib/api.js";
import {
  DEFAULT_PROFILE,
  getCurrentProfileName,
  getProfile,
  resolveCloudflareAuth,
  setKey,
  setProfile,
  useProfile,
} from "../lib/config.js";
import { c, ExitCode, fail, isJsonMode, mark } from "../lib/out.js";
import { canPrompt, createPrompter, readStdin, type Prompter } from "../lib/prompt.js";

const KEY_RE = /^mantis_live_[A-Za-z0-9_-]+$/;
const URL_RE = /^https?:\/\/.+/;

export async function loginCmd(opts: {
  url?: string;
  key?: string;
  /** Read the API key from stdin instead of prompting (leak-free for CI). */
  keyStdin?: boolean;
  profile?: string;
  /** Don't set this profile as the active one (e.g. when adding a second profile). */
  noSwitch?: boolean;
}): Promise<void> {
  const profileName =
    opts.profile ?? (await getCurrentProfileName()) ?? DEFAULT_PROFILE;
  const existing = await getProfile(profileName);

  let url = opts.url ?? existing?.baseUrl ?? "";
  let key = opts.key ?? "";
  if (!key && opts.keyStdin) {
    key = (await readStdin()).trim();
    if (!key) {
      return fail("login: --key-stdin was set but stdin was empty", ExitCode.Usage);
    }
  }

  // We must prompt if the URL still isn't known or the key wasn't supplied.
  // Without a usable terminal that would silently read piped/empty data and
  // surface a misleading "invalid URL"; fail with actionable guidance instead.
  const interactive = !isJsonMode() && canPrompt();
  if ((!url || !key) && !interactive) {
    return fail(
      "login needs an interactive terminal. To run non-interactively, pass --url and supply the key via --key-stdin (or --key).",
      ExitCode.Usage,
    );
  }

  let prompter: Prompter | undefined;
  try {
    if (interactive && !opts.url) {
      prompter ??= createPrompter();
      const prompt = url ? `Base URL [${url}]: ` : "Base URL: ";
      const answer = await prompter.ask(prompt);
      if (answer) url = answer;
    }
    if (!URL_RE.test(url)) {
      return fail(`invalid URL: ${url}`, ExitCode.Usage);
    }
    url = url.replace(/\/$/, "");

    if (interactive && !key) {
      prompter ??= createPrompter();
      process.stderr.write(
        `${c.dim('This is the bootstrap admin key printed to the server logs on first boot:')}\n` +
          `${c.dim('  docker compose logs mantis | grep "bootstrap API key" -A1')}\n` +
          `${c.dim("(or whatever you set via BOOTSTRAP_API_KEY)")}\n`,
      );
      key = await prompter.askSecret("API key (mantis_live_...): ");
    }
    if (!KEY_RE.test(key)) {
      return fail(
        'invalid API key format. The key is the bootstrap admin key printed to the server logs on first boot:\n' +
          '  docker compose logs mantis | grep "bootstrap API key" -A1\n' +
          "(or whatever you set via BOOTSTRAP_API_KEY)",
        ExitCode.Usage,
      );
    }

    // Access credentials belong to the stored server, not the profile name.
    // Changing --url must not forward the old server's JWT to another host.
    const accessProfile = existing && sameServerUrl(existing.baseUrl, url) ? existing : null;
    const client = new MantisClient({
      baseUrl: url,
      key,
      cloudflare: resolveCloudflareAuth(url, accessProfile),
    });
    try {
      await client.ping();
    } catch (err) {
      return fail(
        `failed to authenticate against ${url}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    setKey(url, key);
    await setProfile(profileName, {
      baseUrl: url,
      keyPrefix: key.slice(0, 18),
      cloudflareAccessAppUrl: accessProfile?.cloudflareAccessAppUrl,
      cloudflareAccessMode: accessProfile?.cloudflareAccessMode,
      edgeWorkerUrl: existing?.edgeWorkerUrl,
    });
    if (!opts.noSwitch) {
      await useProfile(profileName);
    }

    process.stderr.write(
      `${mark("ok")} stored credentials for ${c.link(url)} as profile ${c.bold(profileName)}${opts.noSwitch ? c.dim(" (not switched to)") : ""}\n`,
    );
    process.stderr.write(
      `${c.dim("Next:")} ${c.cyan("mantis doctor")} ${c.dim("# verify server health & auth")}\n`,
    );
  } finally {
    prompter?.close();
  }
}

function sameServerUrl(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return a.origin === b.origin && a.pathname.replace(/\/+$/, "") === b.pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
}
