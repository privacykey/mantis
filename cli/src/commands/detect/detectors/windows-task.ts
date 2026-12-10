import { spawnSync } from "node:child_process";
import { systemExe } from "../../../lib/system-exe.js";
import type { Detector, Finding } from "../types.js";

const TASK_NAME_RE = /^\\(?:Mantis|Canary) (Logon|Wake|Network) /i;

export const windowsTaskDetector: Detector = {
  kind: "windows-task",
  applicable(ctx) {
    return ctx.platform === "win32";
  },
  async run() {
    const findings: Finding[] = [];

    // `/fo csv` (without `/v`) puts TaskName in column 0 as a backslash-prefixed
    // path like `\Mantis Logon abc12345` across all Windows locales. (With `/v`,
    // column 0 is HostName and column 1 is TaskName.)
    const res = spawnSync(systemExe("schtasks"), ["/query", "/fo", "csv"], {
      encoding: "utf8",
    });
    if (res.error || res.status !== 0) {
      return {
        findings,
        error:
          res.error?.message ??
          `schtasks exited ${res.status}: ${String(res.stderr).trim()}`,
      };
    }

    const lines = String(res.stdout).split(/\r?\n/);
    for (const line of lines) {
      if (!line) continue;
      const cells = parseLeadingCsvCells(line, 2);
      const taskName = cells.find((c) => TASK_NAME_RE.test(c)) ?? null;
      if (!taskName) continue;

      findings.push({
        kind: "windows-task",
        severity: "confirmed",
        path: `schtasks://${taskName}`,
        summary: `mantis scheduled task (${taskName.trim()})`,
        removeHint: `schtasks /delete /tn "${taskName.replace(/^\\/, "")}" /f`,
      });
    }

    return { findings };
  },
};

function parseLeadingCsvCells(line: string, maxCells: number): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length && out.length < maxCells) {
    if (line[i] === '"') {
      i++;
      let cell = "";
      while (i < line.length) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            cell += '"';
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          cell += line[i++];
        }
      }
      out.push(cell);
      if (line[i] === ",") i++;
    } else {
      const comma = line.indexOf(",", i);
      if (comma === -1) {
        out.push(line.slice(i));
        break;
      }
      out.push(line.slice(i, comma));
      i = comma + 1;
    }
  }
  return out;
}
