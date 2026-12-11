import { spawn } from "node:child_process";
import { c, emit, safeText, mark } from "../lib/out.js";
import { resolveKeyRefForAction } from "../lib/resolve.js";
import { withClient, type GlobalOpts } from "../lib/runner.js";
import { systemExe } from "../lib/system-exe.js";

export type OpenOpts = GlobalOpts & {
  dashboard?: boolean;
  trigger?: boolean;
};

export async function openCmd(
  idOrUndefined: string | undefined,
  opts: OpenOpts,
): Promise<void> {
  await withClient(opts, async (client) => {
    let target: string;
    let description: string;

    if (!idOrUndefined || opts.dashboard) {
      target = new URL("/keys", client.baseUrl).toString();
      description = "dashboard";
    } else {
      const fullId = await resolveKeyRefForAction(client, idOrUndefined);
      const key = await client.getKey(fullId);
      if (opts.trigger) {
        target = key.url;
        description = `trigger URL for ${safeText(key.memo)}`;
      } else {
        target = new URL(`/keys/${fullId}`, client.baseUrl).toString();
        description = `dashboard page for ${safeText(key.memo)}`;
      }
    }

    const launched = await launchBrowser(target);
    emit(
      () => {
        if (launched) {
          process.stderr.write(
            `${mark("ok")} opened ${description}: ${c.link(safeText(target))}\n`,
          );
        } else {
          process.stderr.write(
            `${mark("warn")} couldn't launch a browser; visit manually:\n  ${c.link(safeText(target))}\n`,
          );
        }
      },
      { url: target, launched },
    );
  });
}

function launchBrowser(rawUrl: string): Promise<boolean> {
  // Hard-validate before shelling out. spawn() with an args array doesn't
  // invoke a POSIX shell, but on Windows `cmd.exe /c start ...` re-parses
  // its command line through cmd.exe's own parser, where `&`, `|`, `>`,
  // `^` etc. are special — so a URL with those characters can break out
  // of the argv quoting Node applied. The fix:
  //   1) refuse anything that isn't a parseable http/https URL
  //   2) on Windows, use `rundll32.exe url.dll,FileProtocolHandler` so we
  //      never go through cmd.exe at all — launched by absolute path (see
  //      systemExe) so a rundll32.exe in the working directory can't stand in.
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return Promise.resolve(false);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return Promise.resolve(false);
  }
  const url = parsed.toString();

  const platform = process.platform;
  let cmd: string;
  let args: string[];
  if (platform === "darwin") {
    cmd = "open";
    args = [url];
  } else if (platform === "win32") {
    cmd = systemExe("rundll32.exe");
    args = ["url.dll,FileProtocolHandler", url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
      child.once("error", () => finish(false));
      child.once("spawn", () => {
        child.unref();
        finish(true);
      });
    } catch {
      finish(false);
    }
  });
}
