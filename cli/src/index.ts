#!/usr/bin/env node
import { Command, Help, Option } from "commander";
import { CLI_VERSION } from "./version.js";
import { type CliDefaults, getDefaults, readConfig } from "./lib/config.js";
import { setRedactWebhooks } from "./lib/destination-format.js";
import { listEdgeKeyWorkers } from "./lib/edge-key.js";
import {
  hostOnly,
  arrow,
  c,
  cmd,
  type ColorMode,
  colorOn,
  fail,
  hintLines,
  isDebug,
  prose,
  safeBlock,
  safeText,
  setColorMode,
  setDebug,
  setJsonMode,
  setNoHeaders,
  setOutputMode,
  setQuiet,
  type OutputMode,
} from "./lib/out.js";
import { ALL_CHANNELS, EDGE_CHANNELS } from "./lib/channels.js";

type GlobalRaw = {
  baseUrl?: string;
  key?: string;
  profile?: string;
  json?: boolean;
  quiet?: boolean;
  output?: OutputMode;
  headers?: boolean;
  color?: ColorMode;
  debug?: boolean;
  timeout?: string;
  retries?: string;
};

function withGlobals<TOpts extends Record<string, unknown>>(
  program: Command,
  local: TOpts,
): TOpts & GlobalRaw {
  const globals = program.opts<GlobalRaw>();
  return { ...local, ...globals };
}

function collect(value: string, prev?: string[]): string[] {
  const arr = prev ?? [];
  arr.push(value);
  return arr;
}

const program = new Command();

// Help is laid out once, here, and every subcommand inherits it: bold section
// titles, command names without the "[options]" noise, and on the root help
// the commands before the global options, because the commands are what a
// reader came for.
program.configureHelp({
  styleTitle: (title) => c.bold(title),
  subcommandTerm: (sub) => {
    const args = sub.registeredArguments
      .map((arg) => {
        const name = arg.name() + (arg.variadic ? "..." : "");
        return arg.required ? `<${name}>` : `[${name}]`;
      })
      .join(" ");
    return args ? `${sub.name()} ${args}` : sub.name();
  },
  formatHelp(command, helper) {
    const text = Help.prototype.formatHelp.call(helper, command, helper);
    if (command.parent) return text;
    const blocks = text.trimEnd().split("\n\n");
    const isOptions = (block: string) =>
      block.replace(/\x1b\[[0-9;]*m/g, "").startsWith("Options:");
    return (
      [...blocks.filter((b) => !isOptions(b)), ...blocks.filter(isOptions)].join(
        "\n\n",
      ) + "\n"
    );
  },
});
program.configureOutput({
  getOutHasColors: () => colorOn(),
  getErrHasColors: () => colorOn(),
});

/** Aligned `command   what it does` rows for the first screens. */
function commandRows(rows: [command: string, what: string][]): string {
  const width = Math.max(...rows.map(([command]) => command.length));
  return rows
    .map(
      ([command, what]) =>
        `  ${cmd(command)}${" ".repeat(width - command.length)}   ${what}\n`,
    )
    .join("");
}

/** The line every first screen opens with: the name, version and what it is. */
function banner(): string {
  return `${c.bold(c.green("mantis"))} ${c.dim(`${CLI_VERSION}  self-hostable tripwires`)}\n`;
}

program
  .name("mantis")
  .description("Mantis key CLI — self-hostable tripwires.")
  .version(CLI_VERSION, "-v, --version", "output the version number")
  .option("--base-url <url>", "override stored base URL (env: MANTIS_BASE_URL)")
  .option("--key <key>", "override stored API key (env: MANTIS_API_KEY)")
  .option("-p, --profile <name>", "use a named profile (env: MANTIS_PROFILE)")
  .option("--json", "emit machine-readable JSON to stdout")
  .addOption(
    new Option("--output <mode>", "output mode")
      .choices(["table", "json", "wide"]),
  )
  .option("-q, --quiet", "suppress human-readable stdout")
  .option("--no-headers", "hide table headers")
  .addOption(
    new Option(
      "--color <when>",
      "when to colorize output (env: NO_COLOR, FORCE_COLOR)",
    ).choices(["auto", "always", "never"]),
  )
  .option(
    "--debug",
    "print stack traces + HTTP request details on failure (env: MANTIS_DEBUG)",
  )
  .option("--timeout <duration>", "request timeout (examples: 500ms, 5s, 1m)")
  .option("--retries <n>", "GET retry count for transient failures (0-5)")
  .hook("preAction", async (cmd) => {
    const opts = cmd.opts<GlobalRaw>();
    // Stored defaults (mantis config set …) sit below explicit flags.
    const defaults: CliDefaults = await getDefaults().catch(() => ({}));
    const output = opts.output ?? (opts.json ? "json" : undefined) ?? defaults.output;
    if (output) setOutputMode(output);
    if (opts.json) setJsonMode(true);
    const color = opts.color ?? defaults.color;
    if (color) setColorMode(color);
    setRedactWebhooks(defaults["redact-webhooks"] === "on");
    setDebug(!!opts.debug);
    setQuiet(!!opts.quiet);
    setNoHeaders(opts.headers === false);
  })
  .action(async () => {
    const stored = await readConfig();
    const hasProfile = !!stored && Object.keys(stored.profiles).length > 0;
    const edgeWorkers = await listEdgeKeyWorkers();
    const hasEdge = edgeWorkers.length > 0;

    const out = process.stdout.write.bind(process.stdout);
    const helpPointer = () =>
      process.stdout.write(
        "\n" +
          prose(
            "`mantis --help` lists every command; `mantis <command> --help` explains one.",
            c.dim,
          ) +
          "\n",
      );

    // Case 1: brand-new — neither stateful login nor an edge key.
    if (!hasProfile && !hasEdge) {
      out(banner());
      out("Not set up yet. There are two ways to use mantis; pick one, or both.\n");
      out(`\n${c.bold("Guided setup")}\n`);
      out(commandRows([["mantis init", "asks server or edge, then does the rest"]]));
      out(`\n${c.bold("A mantis server")} ${c.dim("(dashboard, hit history, many destinations per key)")}\n`);
      out(commandRows([["mantis login", "asks for the server URL and an API key"]]));
      out(`\n${c.bold("A Cloudflare Worker edge")} ${c.dim("(no server, self-contained URLs)")}\n`);
      out(
        commandRows([
          ["mantis edge keygen", "generate an AES key"],
          ["mantis edge set-key <worker-url>", "store it on this machine"],
        ]),
      );
      helpPointer();
      return;
    }

    // Case 2: edge-only — no stateful profile yet, but an edge key is set up.
    if (!hasProfile && hasEdge) {
      out(banner());
      const shown = edgeWorkers.slice(0, 3).map((w) => c.link(safeText(w)));
      const more = edgeWorkers.length > 3 ? c.dim(` and ${edgeWorkers.length - 3} more`) : "";
      out(`${c.dim("Edge keys for")} ${shown.join(c.dim(", "))}${more}\n`);
      out(`\n${c.bold("Start here")}\n`);
      out(
        commandRows([
          ["mantis edge mint", "create an edge URL, step by step"],
          ["mantis edge mint --webhook <url> --channel discord", "create one in a single line"],
          ["mantis edge install <url> --type shell", "host snippet for a minted URL"],
        ]),
      );
      out(
        "\n" +
          hintLines(
            "No mantis server is set up, which most edge use does not need. For a dashboard and hit history, run `mantis login`.",
          ),
      );
      helpPointer();
      return;
    }

    // Case 3 + 4: stateful profile present (with or without edge).
    const profileName = stored!.currentProfile;
    const entry = stored!.profiles[profileName];
    out(banner());
    out(
      `${c.dim("Logged in as")} ${c.bold(safeText(profileName))} ${c.dim(arrow.right())} ${safeText(hostOnly(entry?.baseUrl ?? "?"))}\n`,
    );
    if (hasEdge) {
      out(
        `${c.dim("Edge keys for")} ${edgeWorkers.length === 1 ? c.link(safeText(edgeWorkers[0]!)) : `${edgeWorkers.length} workers`}\n`,
      );
    }
    out(`\n${c.bold("Start here")}\n`);
    const rows: [string, string][] = [
      ["mantis status", "which keys have tripped"],
      ["mantis list", "every key"],
      ["mantis hits last --follow", "hits on your newest key, as they arrive"],
      ['mantis new "first canary"', "create a key"],
    ];
    if (hasEdge) rows.push(["mantis edge mint", "create a stateless edge URL"]);
    rows.push(["mantis doctor", "check the server and your login"]);
    out(commandRows(rows));
    helpPointer();
  });

program
  .command("init")
  .description("guided first-time setup — walks you through server or edge (interactive)")
  .action(async () => {
    const { initCmd } = await import("./commands/init.js");
    await initCmd();
  });

program
  .command("login")
  .description("store API key for a profile (creates one if needed)")
  .option("-u, --url <url>", "Mantis server base URL (skips prompt)")
  .option(
    "--key-stdin",
    "read the API key from stdin instead of prompting (leak-free for CI)",
  )
  .option("--no-switch", "save the profile but don't switch the current profile to it")
  .action(async (opts, cmd: Command) => {
    const { loginCmd } = await import("./commands/login.js");
    const globals = cmd.parent!.opts<GlobalRaw>();
    await loginCmd({
      url: opts.url ?? globals.baseUrl,
      key: globals.key,
      keyStdin: opts.keyStdin,
      profile: globals.profile,
      noSwitch: opts.switch === false,
    });
  });

program
  .command("logout")
  .description("remove a profile; clear server credentials when no profiles share its URL")
  .option("--all", "clear all profiles and the config file")
  .action(async (opts, cmd: Command) => {
    const { logoutCmd } = await import("./commands/logout.js");
    const globals = cmd.parent!.opts<GlobalRaw>();
    await logoutCmd({ profile: globals.profile, all: !!opts.all });
  });

program
  .command("backup")
  .description(
    "export all profiles + plugin manifest into a passphrase-encrypted JSON file (it holds full API keys: keep it in a vault or a private repo, never a public one)",
  )
  .option(
    "-o, --out <file>",
    "write the encrypted bundle to this path",
    "./mantis-backup.json",
  )
  // Named `--only` (not `--profile`) so it doesn't collide with the global
  // `--profile <name>` option, which is owned by the root program and
  // shadows any subcommand option of the same name. Same pattern as
  // `--edge-key` on `mantis edge mint`.
  .option(
    "--only <name>",
    "back up only this profile instead of all of them",
  )
  .option(
    "--passphrase-stdin",
    "read the passphrase from stdin instead of prompting",
  )
  .option(
    "--passphrase-env <var>",
    "read the passphrase from the named environment variable",
  )
  .action(
    async (opts: {
      out?: string;
      only?: string;
      passphraseStdin?: boolean;
      passphraseEnv?: string;
    }) => {
      const { backupCmd } = await import("./commands/backup.js");
      await backupCmd({
        out: opts.out,
        profile: opts.only,
        passphraseStdin: opts.passphraseStdin,
        passphraseEnv: opts.passphraseEnv,
      });
    },
  );

program
  .command("restore")
  .description(
    "restore profiles + plugins from a `mantis backup` file. Existing profiles, and credentials already stored for the same server, are kept unless --overwrite.",
  )
  .argument("<file>", "path to a backup bundle produced by `mantis backup`")
  .option(
    "--overwrite",
    "replace profiles and stored server credentials that already exist on this machine (otherwise they're skipped)",
  )
  .option(
    "--skip-plugins",
    "don't re-install plugins from the manifest (you can run `mantis plugin add` later)",
  )
  .option(
    "--passphrase-stdin",
    "read the passphrase from stdin instead of prompting",
  )
  .option(
    "--passphrase-env <var>",
    "read the passphrase from the named environment variable",
  )
  .action(async (file: string, opts) => {
    const { restoreCmd } = await import("./commands/backup.js");
    await restoreCmd(file, opts);
  });

program
  .command("whoami")
  .description("show current profile: server, key prefix, Cloudflare Access state, edge worker")
  .action(async (_opts, cmd: Command) => {
    const { whoamiCmd } = await import("./commands/whoami.js");
    const globals = cmd.parent!.opts<GlobalRaw>();
    await whoamiCmd({ profile: globals.profile });
  });

program
  .command("doctor")
  .description("check CLI config, server health, auth, and split public/private hosts")
  .option("--public-url <url>", "public trigger base URL to verify (auto-detected when a key exists)")
  .action(async (opts, cmd: Command) => {
    const { doctorCmd } = await import("./commands/doctor.js");
    await doctorCmd(withGlobals(cmd.parent!, opts));
  });

program
  .command("detect")
  .description(
    "scan THIS machine for mantis-style installer artifacts (defensive self-audit, offline)",
  )
  .addOption(
    new Option("--scope <scope>", "what locations to scan")
      .choices(["user", "system", "all"])
      .default("user"),
  )
  .option("--verbose", "include matched line text in the report")
  .option(
    "--deep",
    "also walk $HOME for files containing mantis/canarytokens.*/canary.tools patterns (slow)",
  )
  .action(async (opts) => {
    const { detectCmd } = await import("./commands/detect.js");
    await detectCmd(opts);
  });

const profile = program
  .command("profile")
  .description("manage CLI profiles (multiple mantis servers + edge workers)");

profile
  .command("list")
  .alias("ls")
  .description("list all stored profiles")
  .action(async () => {
    const { profileListCmd } = await import("./commands/profile.js");
    await profileListCmd();
  });

profile
  .command("current")
  .description("print the name of the active profile")
  .action(async () => {
    const { profileCurrentCmd } = await import("./commands/profile.js");
    await profileCurrentCmd();
  });

profile
  .command("use")
  .description("switch the active profile")
  .argument("<name>", "profile name to activate")
  .action(async (name: string) => {
    const { profileUseCmd } = await import("./commands/profile.js");
    await profileUseCmd(name);
  });

profile
  .command("show")
  .description("show one profile's details (default: current)")
  .argument("[name]", "profile name (defaults to current)")
  .action(async (name: string | undefined) => {
    const { profileShowCmd } = await import("./commands/profile.js");
    await profileShowCmd(name);
  });

profile
  .command("rm")
  .alias("delete")
  .description("remove a stored profile + its keychain entry")
  .argument("<name>", "profile name to delete")
  .option("-y, --yes", "skip confirmation")
  .action(async (name: string, opts: { yes?: boolean }) => {
    const { profileRmCmd } = await import("./commands/profile.js");
    await profileRmCmd(name, opts);
  });

profile
  .command("set-edge")
  .description("link a default mantis-edge worker URL to a profile (used by `mantis edge mint`)")
  .argument("<name>", "profile name")
  .option("--worker <url>", "edge worker base URL (https://…)")
  .option("--clear", "remove the linked worker")
  .action(
    async (
      name: string,
      opts: { worker?: string; clear?: boolean },
    ) => {
      const { profileSetEdgeCmd } = await import("./commands/profile.js");
      await profileSetEdgeCmd(name, opts);
    },
  );

const cloudflare = program
  .command("cloudflare")
  .description("manage Cloudflare Access auth for the mantis API");

// Cloudflare Access settings belong to a stored profile, so these subcommands
// act on the profile named by the global --profile (else MANTIS_PROFILE, else
// the current one). --base-url has no profile behind it; the commands refuse
// it rather than quietly configuring a different server.
function cloudflareTarget(): { profile?: string; baseUrl?: string } {
  const globals = program.opts<GlobalRaw>();
  return { profile: globals.profile, baseUrl: globals.baseUrl };
}

cloudflare
  .command("login")
  .description("authenticate the CLI against Cloudflare Access (opens browser)")
  .option(
    "-a, --app <url>",
    "Cloudflare Access application URL (defaults to your mantis base URL)",
  )
  .action(async (opts) => {
    const { cloudflareLoginCmd } = await import("./commands/cloudflare.js");
    await cloudflareLoginCmd({ ...opts, ...cloudflareTarget() });
  });

cloudflare
  .command("logout")
  .description("clear cached Cloudflare Access credentials")
  .action(async () => {
    const { cloudflareLogoutCmd } = await import("./commands/cloudflare.js");
    await cloudflareLogoutCmd(cloudflareTarget());
  });

cloudflare
  .command("set-service-auth")
  .description(
    "configure Cloudflare Access Service-Auth client-id + client-secret (for headless CLI usage)",
  )
  .option("--client-id <id>", "Service Auth Client-ID (ends in .access)")
  .option("--client-secret <secret>", "Service Auth Client-Secret")
  .option(
    "--client-secret-stdin",
    "read the client secret from stdin instead of prompting (leak-free for CI)",
  )
  .action(async (opts) => {
    const { cloudflareSetServiceAuthCmd } = await import(
      "./commands/cloudflare.js"
    );
    await cloudflareSetServiceAuthCmd({ ...opts, ...cloudflareTarget() });
  });

cloudflare
  .command("status")
  .description("show Cloudflare Access auth state")
  .action(async () => {
    const { cloudflareStatusCmd } = await import("./commands/cloudflare.js");
    await cloudflareStatusCmd(cloudflareTarget());
  });

const device = program
  .command("device")
  .description("mint and install the full set of host alarms for one machine");

device
  .command("profiles")
  .description("list the alarms each OS profile would mint")
  .action(async () => {
    const { deviceProfilesCmd } = await import("./commands/device.js");
    await deviceProfilesCmd(withGlobals(program, {}));
  });

device
  .command("new")
  .description(
    "mint one key per host alarm for a machine (login, sudo, wake, boot, network)",
  )
  .addOption(
    new Option(
      "-o, --os <os>",
      "target OS; 'auto' uses this machine's, which is only safe when you are on it",
    ).choices(["macos", "linux", "windows", "auto"]),
  )
  .option(
    "-n, --name <name>",
    "machine these alarms are for; appears in every memo. Defaults to this host's name only with --install",
  )
  .option(
    "--vectors <list>",
    "comma-separated alarm slugs (see `mantis device profiles`); defaults to the profile's recommended set",
  )
  .option("--all", "every alarm in the profile, including ones needing extra setup")
  .option("--bundle <path>", "write the install bundle (.zip) to this path")
  .option("--install", "apply the alarms to THIS machine now (asks first)")
  .option("-y, --yes", "skip the --install confirmation")
  .option("--dry-run", "show what would be minted, and mint nothing")
  .action(async (opts) => {
    const { deviceNewCmd } = await import("./commands/device.js");
    await deviceNewCmd(withGlobals(program, opts));
  });

const edge = program
  .command("edge")
  .description("manage stateless mantis-edge (Cloudflare Worker) keys");

edge
  .command("keygen")
  .description("generate a 32-byte AES key for a mantis-edge worker (prints to stdout)")
  .action(async () => {
    const { keygenCmd } = await import("./commands/edge.js");
    keygenCmd();
  });

edge
  .command("deploy")
  .description("deploy the mantis-edge Worker (wraps `wrangler deploy`) and capture its URL")
  .option(
    "--dir <path>",
    "worker directory to deploy from (defaults to ./ or ./mantis-edge)",
  )
  .option(
    "--set-key",
    "after a successful deploy, store the AES key locally for the deployed URL (prompts)",
  )
  .argument(
    "[wranglerArgs...]",
    "extra args forwarded to `wrangler deploy` (put them after `--`)",
  )
  .action(
    async (
      wranglerArgs: string[],
      opts: { dir?: string; setKey?: boolean },
    ) => {
      const { deployCmd } = await import("./commands/edge.js");
      await deployCmd({
        dir: opts.dir,
        setKey: opts.setKey,
        args: wranglerArgs,
      });
    },
  );

edge
  .command("set-key")
  .description("store an edge AES key in the OS keychain for a given worker URL")
  .argument("[worker]", "worker base URL (https://…); alternative to --worker")
  .argument(
    "[key]",
    "base64url-encoded 32-byte AES key. Prompts for paste if omitted.",
  )
  .option("--worker <url>", "worker base URL (https://…)")
  // No `--key` flag: it collides with the global `--key` (which overrides the
  // mantis API key). Use the positional argument, --key-stdin, or the prompt.
  .option(
    "--key-stdin",
    "read the edge key from stdin instead of prompting (leak-free for CI)",
  )
  .action(
    async (
      workerArg: string | undefined,
      keyArg: string | undefined,
      opts: { worker?: string; keyStdin?: boolean },
    ) => {
      const { setKeyCmd } = await import("./commands/edge.js");
      await setKeyCmd({
        worker: opts.worker ?? workerArg,
        key: keyArg,
        keyStdin: opts.keyStdin,
      });
    },
  );

edge
  .command("delete-key")
  .description("remove a stored edge key for a worker URL")
  .option("--worker <url>", "worker base URL")
  .action(async (opts) => {
    const { deleteKeyCmd } = await import("./commands/edge.js");
    deleteKeyCmd(opts);
  });

edge
  .command("mint")
  .description("mint a stateless mantis-edge URL (no server round-trip; pure local crypto)")
  .option("--worker <url>", "worker base URL (https://…); falls back to current profile's edge worker")
  .option("--webhook <url>", "webhook URL the worker POSTs on hit")
  .addOption(
    new Option(
      "--channel <channel>",
      "destination channel formatter — sends a payload shaped for this service",
    ).choices([...EDGE_CHANNELS]),
  )
  .addOption(
    new Option("--response-kind <kind>", "trigger response shape")
      .choices(["gif", "empty", "json", "redirect", "html"]),
  )
  .option("--response-payload <json>", "payload for json/redirect/html responses (JSON)")
  .option("--memo <text>", "memo, forwarded to the webhook for context")
  .option("--expires-at <iso>", "ISO timestamp after which the URL stops working")
  // Renamed from --key to avoid colliding with the global --key (API-key
  // override). Maps to the internal `key` field below.
  .option("--edge-key <base64url>", "override stored AES key for one mint")
  .option("--copy", "copy the minted edge URL to the clipboard")
  .option(
    "--test",
    "fire a synthetic GET to the minted URL and report what the worker says (use to verify the chain end-to-end)",
  )
  .option(
    "--install <type>",
    "after minting, generate an installer snippet for the URL (shell, macos-login, css-background, …). Use --out to write to a file.",
  )
  .option(
    "--out <file>",
    "write the installer snippet to this path (only with --install)",
  )
  .option(
    "--ssh-only",
    "wrap shell/shell-sudo installers in `if [[ -n $SSH_CONNECTION ]]; then ... fi`",
  )
  .option(
    "--hostname <host>",
    "expected hostname (required for `--install js-clone-detector`)",
  )
  .action(
    async (
      opts: {
        edgeKey?: string;
        install?: string;
        out?: string;
        sshOnly?: boolean;
        hostname?: string;
      },
      cmd: Command,
    ) => {
      const { mintCmd } = await import("./commands/edge.js");
      const globals = cmd.parent!.parent!.opts<GlobalRaw>();
      await mintCmd({
        ...opts,
        key: opts.edgeKey,
        profile: globals.profile,
      });
    },
  );

edge
  .command("device")
  .description(
    "mint one stateless edge URL per host alarm for a machine and write an install bundle DIRECTORY (no server, no database)",
  )
  .addOption(
    new Option(
      "-o, --os <os>",
      "target OS; 'auto' uses this machine's, which is only safe when you are on it",
    ).choices(["macos", "linux", "windows", "auto"]),
  )
  .option(
    "-n, --name <name>",
    "machine these alarms are for; appears in every memo. Defaults to this host's name only with --install",
  )
  .option(
    "--vectors <list>",
    "comma-separated alarm slugs (see `mantis device profiles`); defaults to the profile's recommended set",
  )
  .option("--all", "every alarm in the profile, including ones needing extra setup")
  .option(
    "--bundle <dir>",
    "write the install bundle to this DIRECTORY (must not already have contents)",
  )
  .option("--install", "apply the alarms to THIS machine now (asks first)")
  .option("-y, --yes", "skip the --install confirmation")
  .option("--dry-run", "show what would be minted, and mint nothing")
  .option(
    "--worker <url>",
    "worker base URL (https://…); falls back to current profile's edge worker",
  )
  .option(
    "--webhook <url>",
    "webhook URL the worker POSTs on hit — every minted URL embeds it",
  )
  .addOption(
    new Option(
      "--channel <channel>",
      "destination channel formatter — sends a payload shaped for this service",
    ).choices([...EDGE_CHANNELS]),
  )
  .option("--edge-key <base64url>", "override stored AES key for this mint")
  .action(
    async (
      opts: {
        os?: string;
        name?: string;
        vectors?: string;
        all?: boolean;
        bundle?: string;
        install?: boolean;
        yes?: boolean;
        dryRun?: boolean;
        worker?: string;
        webhook?: string;
        channel?: string;
        edgeKey?: string;
      },
      cmd: Command,
    ) => {
      const { edgeDeviceCmd } = await import("./commands/edge-device.js");
      const globals = cmd.parent!.parent!.opts<GlobalRaw>();
      await edgeDeviceCmd({
        ...opts,
        key: opts.edgeKey,
        profile: globals.profile,
      });
    },
  );

edge
  .command("install")
  .description(
    "generate an installer snippet (shell, plist, systemd unit, CSS, …) for a stateless mantis-edge URL",
  )
  .argument("<url>", "the URL printed by `mantis edge mint`")
  .addOption(
    new Option("-t, --type <type>", "installer type").choices([
      "shell",
      "shell-sudo",
      "macos-login",
      "macos-boot",
      "macos-wake",
      "macos-network",
      "linux-boot",
      "linux-wake",
      "linux-network",
      "windows-logon",
      "windows-wake",
      "windows-network",
      "css-background",
      "js-clone-detector",
      "nfc-ndef",
      "homeassistant",
      "scrypted",
    ]),
  )
  .option(
    "-o, --out <file>",
    "write the snippet to this path (default: print to stdout)",
  )
  .option(
    "--ssh-only",
    "wrap shell/shell-sudo installers in `if [[ -n $SSH_CONNECTION ]]; then ... fi`",
  )
  .option(
    "-H, --hostname <host>",
    "expected hostname (required for js-clone-detector)",
  )
  .option("--memo <text>", "memo to embed in the snippet header comment")
  .action(
    async (
      url: string,
      opts: {
        type?: string;
        out?: string;
        sshOnly?: boolean;
        hostname?: string;
        memo?: string;
      },
    ) => {
      const { installCmd: edgeInstallCmd } = await import("./commands/edge.js");
      if (!opts.type) {
        // commander shows a friendly error already, but be explicit
        await edgeInstallCmd(url, {
          type: "",
          out: opts.out,
          sshOnly: opts.sshOnly,
          hostname: opts.hostname,
          memo: opts.memo,
        });
        return;
      }
      await edgeInstallCmd(url, {
        type: opts.type,
        out: opts.out,
        sshOnly: opts.sshOnly,
        hostname: opts.hostname,
        memo: opts.memo,
      });
    },
  );

program
  .command("new")
  .description("create a new mantis key")
  .argument("[memo]", "human-readable label for the key")
  .option(
    "-N, --notify <spec>",
    `notification destination as <channel>:<target>. Channels: ${ALL_CHANNELS.join(", ")}. Repeatable.`,
    collect,
    [] as string[],
  )
  .option("-w, --notify-webhook <url>", "shortcut for --notify webhook:<url>. Repeatable.", collect, [] as string[])
  .option("-e, --notify-email <email>", "shortcut for --notify email:<email>. Repeatable.", collect, [] as string[])
  .addOption(
    new Option("-r, --response-kind <kind>", "trigger response shape")
      .choices(["gif", "empty", "json", "redirect", "html"]),
  )
  .option("--response-payload <json>", "payload for json/redirect/html responses (JSON)")
  .option("--expires-at <iso>", "ISO timestamp at which the key disables itself")
  .option("--copy", "copy the created key URL to the clipboard")
  .option("--id-only", "print only the created key UUID")
  .option("--url-only", "print only the created trigger URL")
  .option("--qr <file>", "write a PNG QR code of the key URL to this path")
  .option("--docx <file>", "also generate a Word .docx file containing the mantis")
  .option("--xlsx <file>", "also generate an Excel .xlsx file containing the mantis")
  .option("--pptx <file>", "also generate a PowerPoint .pptx file containing the mantis")
  .option("--pdf <file>", "also generate a .pdf file containing the mantis")
  .option("--folder <file>", "also generate a honey-directory .zip bundle (multiple bait files)")
  .option("--svg <file>", "also generate an .svg image that fires on browser render (Immich/PhotoPrism)")
  .option("--html <file>", "also generate an .html page that fires on browser open")
  .option("--md <file>", "also generate a .md note that fires when rendered (Joplin/Trilium/Gitea)")
  .option("--eml <file>", "also generate an .eml email that fires when opened in a mail client")
  .option("--ics <file>", "also generate an .ics calendar event with image attachment URL")
  .option("--vcf <file>", "also generate a .vcf contact card with PHOTO URI")
  .option(
    "--install <type>",
    "after creating the key, generate an installer snippet (shell, macos-login, css-background, …). Use --out to write to a file.",
  )
  .option(
    "--out <file>",
    "write the installer snippet to this path (only with --install; default: stdout)",
  )
  .option(
    "--ssh-only",
    "wrap shell/shell-sudo installers in `if [[ -n $SSH_CONNECTION ]]; then ... fi`",
  )
  .option(
    "--hostname <host>",
    "expected hostname (required for `--install js-clone-detector`)",
  )
  .action(async (memo: string | undefined, opts, cmd: Command) => {
    const { newCmd } = await import("./commands/new.js");
    await newCmd(memo, withGlobals(cmd.parent!, opts));
  });

program
  .command("bulk-create")
  .alias("import-csv")
  .description("bulk create keys from a CSV and write an output CSV with URLs")
  .requiredOption("--csv <file>", "input CSV")
  .requiredOption("-o, --out <file>", "output CSV")
  .option("--memo-column <name>", "column to use as the memo")
  .option(
    "--memo-template <template>",
    "memo template using {{column}} placeholders, e.g. \"{{area}} - {{device}}\"",
  )
  .option(
    "-N, --notify <spec>",
    `destination for every row as <channel>:<target>. Channels: ${ALL_CHANNELS.join(", ")}. Repeatable.`,
    collect,
    [] as string[],
  )
  .option("-w, --notify-webhook <url>", "webhook destination for every row. Repeatable.", collect, [] as string[])
  .option("-e, --notify-email <email>", "email destination for every row. Repeatable.", collect, [] as string[])
  .addOption(
    new Option("-r, --response-kind <kind>", "default trigger response shape")
      .choices(["gif", "empty", "json", "redirect", "html"]),
  )
  .option("--response-payload <json>", "default payload for json/redirect/html responses")
  .option("--expires-at <iso>", "default ISO timestamp at which created keys disable themselves")
  .option("--concurrency <n>", "parallel create requests, 1-20", "4")
  .option("--fail-fast", "stop after the first row-level failure")
  .option("--dry-run", "validate rows and write the output CSV without creating keys")
  .action(async (opts, cmd: Command) => {
    const { bulkCreateCmd } = await import("./commands/bulk-create.js");
    await bulkCreateCmd(withGlobals(cmd.parent!, opts));
  });

program
  .command("download")
  .description("download generated files for an existing key")
  .argument("<id>", "key UUID, prefix (≥4 hex), or `last`")
  .option("--docx <file>", "save a Word .docx mantis to this path")
  .option("--xlsx <file>", "save an Excel .xlsx mantis to this path")
  .option("--pptx <file>", "save a PowerPoint .pptx mantis to this path")
  .option("--pdf <file>", "save a .pdf mantis to this path")
  .option("--folder <file>", "save a honey-directory .zip bundle to this path")
  .option("--nfc-label <file>", "save a printable NFC sticker PDF (QR fallback) to this path")
  .option("--apple-wallet <file>", "save a signed .pkpass Apple Wallet pass (requires APPLE_PASS_* env on server)")
  .option("--svg <file>", "save an .svg image (Immich/PhotoPrism) to this path")
  .option("--html <file>", "save an .html page to this path")
  .option("--md <file>", "save a .md note to this path")
  .option("--eml <file>", "save an .eml email message to this path")
  .option("--ics <file>", "save an .ics calendar event to this path")
  .option("--vcf <file>", "save a .vcf contact card to this path")
  .option("--rtf <file>", "save an .rtf document (beacons on open, plain text) to this path")
  // Credential and config stores: the bait fires when the URL inside is USED,
  // not when the file is opened. Save each under the name the real thing has —
  // cookies.txt, .netrc, ~/.aws/credentials — or it fools nobody.
  .option("--cookies <file>", "save a Netscape cookies.txt session jar to this path")
  .option("--bookmarks <file>", "save a browser bookmarks.html export to this path")
  .option("--env <file>", "save a .env credentials file to this path")
  .option("--aws-credentials <file>", "save an ~/.aws/credentials file to this path")
  .option("--netrc <file>", "save a .netrc (auto-read by curl/wget/git) to this path")
  .option("--kubeconfig <file>", "save a kubeconfig with a bait API server to this path")
  .option("--ovpn <file>", "save an OpenVPN profile to this path")
  .option("--rdp <file>", "save a Remote Desktop profile to this path")
  .action(async (id: string, opts, cmd: Command) => {
    const { downloadCmd } = await import("./commands/download.js");
    await downloadCmd(id, withGlobals(cmd.parent!, opts));
  });

program
  .command("monitor")
  .description("configure the Uptime Kuma status endpoint for a key")
  .argument("<id>", "key UUID, prefix (≥4 hex), or `last`")
  .addOption(
    new Option("-m, --mode <mode>", "monitor mode")
      .choices(["off", "latch", "window"]),
  )
  // Long-only: `-w` means `--watch` on `status`, so don't reuse it for a
  // value-taking window size here (avoids a silent muscle-memory hazard).
  .option("--window <seconds>", "window size in seconds (used with --mode window)")
  .action(async (id: string, opts, cmd: Command) => {
    const { monitorCmd } = await import("./commands/monitor.js");
    await monitorCmd(id, withGlobals(cmd.parent!, opts));
  });

program
  .command("reset")
  .description("reset a key's tripped monitor state (latch mode)")
  .argument("<id>", "key UUID, prefix (≥4 hex), or `last`")
  .action(async (id: string, opts, cmd: Command) => {
    const { resetCmd } = await import("./commands/reset.js");
    await resetCmd(id, withGlobals(cmd.parent!, opts));
  });

program
  .command("status")
  .description("show monitor state across keys, or details for one (window: hits + expiry; latch: hits since reset)")
  .argument("[id]", "key UUID, prefix, or `last`; omit for a summary across all monitored keys")
  .option("-n, --limit <n>", "max hits to consider (default: 50)", "50")
  .option("-w, --watch", "refresh continuously (default interval: 5s)")
  .option("-i, --interval <seconds>", "watch interval in seconds (used with --watch)", "5")
  .option("--tripped-only", "only show keys currently tripped (summary mode)")
  .action(async (id: string | undefined, opts, cmd: Command) => {
    const { statusCmd } = await import("./commands/status.js");
    await statusCmd(id, withGlobals(cmd.parent!, opts));
  });

program
  .command("last")
  .description("print the id of the key you created most recently with this API key. Or pass `last` as the <id> argument on any command.")
  .action(async (_opts, cmd: Command) => {
    const { lastCmd } = await import("./commands/last.js");
    await lastCmd(withGlobals(cmd.parent!, {}));
  });

program
  .command("open")
  .description("open a key's dashboard page in the browser (or the dashboard root)")
  .argument("[id]", "key UUID, prefix, or `last`; omit to open the dashboard root")
  .option("--dashboard", "always open the dashboard root, even if id is supplied")
  .option("--trigger", "open the trigger URL instead of the dashboard page (fires the canary!)")
  .action(async (id: string | undefined, opts, cmd: Command) => {
    const { openCmd } = await import("./commands/open.js");
    await openCmd(id, withGlobals(cmd.parent!, opts));
  });

program
  .command("install")
  .description(
    "generate a host-install or web-embed snippet for a key (built-in or plugin-provided type)",
  )
  .argument("<id>", "key UUID, prefix (≥4 hex), or `last`")
  // No `.choices()` here — installer types are validated inside installCmd
  // against the union of built-ins + installed plugins. Hardcoding the
  // built-ins here would block plugin types from being accepted at parse
  // time. The command surfaces the full list in its error messages.
  .option(
    "-t, --type <type>",
    "installer type (run `mantis install` with no --type to see the list)",
  )
  .option("-o, --out <file>", "write the snippet to a file (default: stdout)")
  .option(
    "-H, --hostname <host>",
    "expected hostname (required for js-clone-detector; the snippet won't fire on this host or its subdomains)",
  )
  .option(
    "--ssh-only",
    "wrap shell/shell-sudo installers in `if [[ -n $SSH_CONNECTION ]]; then ... fi` so they only fire for SSH-originated shells",
  )
  .action(async (id: string, opts, cmd: Command) => {
    const { installCmd } = await import("./commands/install.js");
    await installCmd(id, withGlobals(cmd.parent!, opts));
  });

program
  .command("list")
  .alias("ls")
  .description("list keys")
  .option("-n, --limit <n>", "max number of keys to fetch", "50")
  .option("-a, --all", "fetch all pages")
  .option("--id-only", "print only key UUIDs")
  .option("--url-only", "print only trigger URLs")
  .action(async (opts, cmd: Command) => {
    const { listCmd } = await import("./commands/list.js");
    await listCmd(withGlobals(cmd.parent!, opts));
  });

program
  .command("show")
  .description("show one key")
  .argument("<id>", "key UUID, prefix (≥4 hex), or `last`")
  .option("--copy", "copy the key URL to the clipboard")
  .option("--qr-terminal", "render the key URL as a QR code in the terminal")
  .option("--id-only", "print only the key UUID")
  .option("--url-only", "print only the trigger URL")
  .action(async (id: string, opts, cmd: Command) => {
    const { showCmd } = await import("./commands/show.js");
    await showCmd(id, withGlobals(cmd.parent!, opts));
  });

program
  .command("rm")
  .alias("delete")
  .description("delete one or more keys (cascades hits)")
  .argument(
    "<id...>",
    "key UUID(s), prefix (≥4 hex), or `last`; accepts many (e.g. `mantis list --id-only | xargs mantis rm -y`)",
  )
  .option("-y, --yes", "skip confirmation")
  .action(async (ids: string[], opts, cmd: Command) => {
    const { rmCmd } = await import("./commands/rm.js");
    await rmCmd(ids, withGlobals(cmd.parent!, opts));
  });

program
  .command("disable")
  .description("disable one or more keys (preserves history)")
  .argument("<id...>", "key UUID(s), prefix (≥4 hex), or `last`")
  .action(async (ids: string[], opts, cmd: Command) => {
    const { disableCmd } = await import("./commands/toggle.js");
    await disableCmd(ids, withGlobals(cmd.parent!, opts));
  });

program
  .command("enable")
  .description("re-enable one or more disabled keys")
  .argument("<id...>", "key UUID(s), prefix (≥4 hex), or `last`")
  .action(async (ids: string[], opts, cmd: Command) => {
    const { enableCmd } = await import("./commands/toggle.js");
    await enableCmd(ids, withGlobals(cmd.parent!, opts));
  });

const destinations = program
  .command("destinations")
  .alias("dest")
  .description("incrementally manage notification destinations on a key");

destinations
  .command("list")
  .alias("ls")
  .description("list configured destinations for a key")
  .argument("<key-id>", "key UUID, prefix, or `last`")
  .action(async (keyId: string, opts, cmd: Command) => {
    const { listDestinationsCmd } = await import("./commands/destinations.js");
    await listDestinationsCmd(keyId, withGlobals(cmd.parent!.parent!, opts));
  });

destinations
  .command("add")
  .description("add a destination to a key (fires an activation ping)")
  .argument("<key-id>", "key UUID, prefix, or `last`")
  .argument("[channel]", "destination channel")
  .argument("[target]", "URL or email")
  .addOption(
    new Option("--channel <channel>", "destination channel").choices(
      ALL_CHANNELS,
    ),
  )
  .option("--target <target>", "URL or email")
  .action(async (
    keyId: string,
    channel: string | undefined,
    target: string | undefined,
    opts,
    cmd: Command,
  ) => {
    const { addDestinationCmd } = await import("./commands/destinations.js");
    await addDestinationCmd(
      keyId,
      channel,
      target,
      withGlobals(cmd.parent!.parent!, opts),
    );
  });

destinations
  .command("rm")
  .alias("remove")
  .description("remove a destination from a key (id or unique prefix)")
  .argument("<key-id>", "key UUID, prefix, or `last`")
  .argument("<destination-id>", "destination UUID or unique prefix")
  .action(async (keyId: string, destId: string, opts, cmd: Command) => {
    const { rmDestinationCmd } = await import("./commands/destinations.js");
    await rmDestinationCmd(keyId, destId, withGlobals(cmd.parent!.parent!, opts));
  });

destinations
  .command("test")
  .description("fire a test hit on the key URL (recorded as a real hit) and report which destinations succeeded")
  .argument("<key-id>", "key UUID, prefix, or `last`")
  .option("-y, --yes", "skip the confirmation prompt")
  .action(async (keyId: string, opts: { yes?: boolean }, cmd: Command) => {
    const { testDestinationCmd } = await import("./commands/destinations.js");
    await testDestinationCmd(keyId, withGlobals(cmd.parent!.parent!, opts));
  });

destinations
  .command("rotate-secret")
  .description("rotate the HMAC signing secret on a webhook destination (the new secret is shown once)")
  .argument("<key-id>", "key UUID, prefix, or `last`")
  .argument("<destination-id>", "destination UUID or unique prefix")
  .option("-y, --yes", "skip the confirmation prompt")
  .action(
    async (
      keyId: string,
      destId: string,
      opts: { yes?: boolean },
      cmd: Command,
    ) => {
      const { rotateDestinationSecretCmd } = await import(
        "./commands/destinations.js"
      );
      await rotateDestinationSecretCmd(
        keyId,
        destId,
        withGlobals(cmd.parent!.parent!, opts),
      );
    },
  );

const audit = program
  .command("audit")
  .description("read the append-only audit log (admin keys only)");

audit
  .command("log")
  .description("list audit events (most recent first)")
  .option("-n, --limit <n>", "page size (1-500, default 100)", "100")
  .option(
    "--since <duration>",
    "only events within the last duration (e.g. 30s, 5m, 2h, 1d) or ISO timestamp",
  )
  .option(
    "-t, --type <event_type>",
    "filter to one event type (e.g. key.created, session.login)",
  )
  .option("--actor <api_key_id>", "filter to events caused by a specific API key id")
  .action(async (opts, cmd: Command) => {
    const { auditLogCmd } = await import("./commands/audit.js");
    await auditLogCmd(withGlobals(cmd.parent!.parent!, opts));
  });

program
  .command("hits")
  .description("show recent hits for a key (filterable; --follow for live tail)")
  .argument("<id>", "key UUID, prefix (≥4 hex), or `last`")
  .option("-n, --limit <n>", "max hits to fetch", "50")
  .option("-v, --verbose", "show full headers")
  .option("--since <duration>", "filter to hits within the last duration (e.g. 30s, 5m, 2h, 1d) or ISO timestamp")
  .option("--ip <addr>", "filter to hits from this exact IP")
  .option("--bot-only", "only show hits flagged as bots")
  .option("-f, --follow", "stream new hits as they arrive (ctrl-c to stop)")
  .option("-i, --interval <seconds>", "poll interval when --follow (default: 3)", "3")
  .action(async (id: string, opts, cmd: Command) => {
    const { hitsCmd } = await import("./commands/hits.js");
    await hitsCmd(id, withGlobals(cmd.parent!, opts));
  });

program
  .command("watch")
  .description("poll for new hits and print them as they arrive (all keys, or one)")
  .argument("[id]", "key UUID, prefix, or `last`; omit to watch all keys")
  .option("--id <id>", "(deprecated) watch a single key — use the positional <id> instead")
  .option("-i, --interval <seconds>", "poll interval in seconds", "5")
  .action(async (id: string | undefined, opts, cmd: Command) => {
    const { watchCmd } = await import("./commands/watch.js");
    await watchCmd({ ...withGlobals(cmd.parent!, opts), id: id ?? opts.id });
  });

program
  .command("completion")
  .description("print shell completion script")
  .argument("<shell>", "bash, zsh, or fish")
  .action(async (shell: string) => {
    const { completionCmd } = await import("./commands/completion.js");
    completionCmd(shell);
  });

const config = program
  .command("config")
  .description("get/set machine-wide CLI defaults (output, color, redact-webhooks)");

config
  .command("list")
  .alias("ls")
  .description("show the config file path and current defaults")
  .action(async () => {
    const { configListCmd } = await import("./commands/config.js");
    await configListCmd();
  });

config
  .command("get")
  .description("print one default value")
  .argument("<key>", "output | color | redact-webhooks")
  .action(async (key: string) => {
    const { configGetCmd } = await import("./commands/config.js");
    await configGetCmd(key);
  });

config
  .command("set")
  .description("set a default value (applied below explicit flags)")
  .argument("<key>", "output | color | redact-webhooks")
  .argument("<value>", "output: table|json|wide; color: auto|always|never; redact-webhooks: on|off")
  .action(async (key: string, value: string) => {
    const { configSetCmd } = await import("./commands/config.js");
    await configSetCmd(key, value);
  });

config
  .command("unset")
  .description("clear a default value")
  .argument("<key>", "output | color | redact-webhooks")
  .action(async (key: string) => {
    const { configUnsetCmd } = await import("./commands/config.js");
    await configUnsetCmd(key);
  });

config
  .command("path")
  .description("print the config file path")
  .action(async () => {
    const { configPathCmd } = await import("./commands/config.js");
    configPathCmd();
  });

const plugin = program
  .command("plugin")
  .description(
    "manage CLI plugins (third-party installer types + file formats; installed locally, never on the server)",
  );

plugin
  .command("add")
  .description("install a plugin from a GitHub repo (owner/repo[@ref]) or a local path")
  .argument(
    "<spec>",
    "GitHub spec (owner/repo, owner/repo@v1.0.0, owner/repo@<sha>) or local directory",
  )
  .action(async (spec: string) => {
    const { pluginAddCmd } = await import("./commands/plugin.js");
    await pluginAddCmd(spec);
  });

plugin
  .command("list")
  .alias("ls")
  .description("list installed plugins and what they provide")
  .action(async () => {
    const { pluginListCmd } = await import("./commands/plugin.js");
    await pluginListCmd();
  });

plugin
  .command("remove")
  .alias("rm")
  .description("uninstall a plugin")
  .argument("<name>", "plugin name (from `mantis plugin list`)")
  .action(async (name: string) => {
    const { pluginRemoveCmd } = await import("./commands/plugin.js");
    await pluginRemoveCmd(name);
  });

plugin
  .command("upgrade")
  .description("refresh a plugin from its source (errors out if pinned to a commit SHA)")
  .argument("<name>", "plugin name (from `mantis plugin list`)")
  .action(async (name: string) => {
    const { pluginUpgradeCmd } = await import("./commands/plugin.js");
    await pluginUpgradeCmd(name);
  });

// Short lines for the command list. A command's own --help keeps its full
// description, caveats included.
const SUMMARIES: Record<string, string> = {
  init: "guided first-time setup, for a server or an edge worker",
  login: "store an API key for a profile",
  logout: "remove a profile and its stored credentials",
  backup: "export every profile to a passphrase-encrypted file",
  restore: "restore profiles and plugins from a backup file",
  whoami: "show the current profile, server and key",
  doctor: "check config, server health, auth and hosts",
  detect: "scan this machine for mantis-style installer artifacts",
  profile: "manage profiles for several servers and edge workers",
  cloudflare: "manage Cloudflare Access auth for the API",
  device: "mint and install every host alarm for one machine",
  edge: "manage stateless mantis-edge (Cloudflare Worker) keys",
  new: "create a key",
  "bulk-create": "create keys from a CSV",
  download: "download generated canary files for a key",
  monitor: "set a key's monitor mode for uptime tools",
  reset: "clear a key's tripped state (latch mode)",
  status: "show which monitored keys have tripped, and why",
  last: "print the id of the key you created most recently",
  open: "open a key's dashboard page in the browser",
  install: "generate a host-install or web-embed snippet for a key",
  list: "list keys",
  show: "show one key",
  rm: "delete keys and their hits",
  destinations: "manage a key's notification destinations",
  audit: "read the audit log (admin keys only)",
  hits: "show recent hits for a key",
  watch: "print new hits as they arrive",
  completion: "print a shell completion script",
};

// The command list in --help, most used first.
const HELP_GROUPS: [heading: string, names: string[]][] = [
  ["Keys:", ["new", "list", "show", "hits", "watch", "install", "download", "open", "destinations", "disable", "enable", "rm", "bulk-create", "last"]],
  ["Monitoring:", ["status", "monitor", "reset"]],
  ["Hosts and edge:", ["device", "edge", "detect"]],
  ["Setup and account:", ["init", "login", "logout", "whoami", "doctor", "profile", "cloudflare", "config", "plugin", "backup", "restore", "audit", "completion"]],
];
{
  const order = new Map<string, number>();
  for (const [heading, names] of HELP_GROUPS) {
    for (const name of names) {
      order.set(name, order.size);
      program.commands.find((sub) => sub.name() === name)?.helpGroup(heading);
    }
  }
  for (const sub of program.commands) {
    const summary = SUMMARIES[sub.name()];
    if (summary) sub.summary(summary);
  }
  // Groups print in the order their first command was registered.
  (program.commands as Command[]).sort(
    (x, y) => (order.get(x.name()) ?? 999) - (order.get(y.name()) ?? 999),
  );
}

program.addHelpText(
  "after",
  () => `
${c.bold("Tips:")}
  Any <id> takes a full key id, its first 4 or more characters, or ${cmd("last")}
  (the key this API key created most recently): ${cmd("mantis hits last --follow")}
  ${cmd("--profile <name>")} targets another profile. For scripts, use ${cmd("--json")},
  ${cmd("--quiet")}, ${cmd("--no-headers")} or a command's --id-only and --url-only.
`,
);

program
  .configureOutput({
    writeErr: (str) => process.stderr.write(c.red(str)),
  })
  .showHelpAfterError("(use --help for usage)")
  .showSuggestionAfterError();

program.parseAsync(process.argv).catch((err) => {
  if (isDebug() && err instanceof Error && err.stack) {
    process.stderr.write(c.dim(safeBlock(err.stack) + "\n"));
  }
  fail(err instanceof Error ? err.message : String(err));
});
