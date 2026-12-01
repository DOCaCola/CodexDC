import kleur from "kleur";
import { ensureUserPaths } from "../paths.js";
import { readState } from "../state.js";
import { readHeaderHash } from "../asar.js";
import { verifySignature } from "../codesign.js";
import { existsSync, accessSync, constants } from "node:fs";
import { inspectManagedCodexInstall } from "../codex-target.js";
import { getIntegrity } from "../integrity.js";
import { officialWindowsStartupCheck, officialWindowsStartupTasks } from "../windows-startup.js";

interface Check {
  name: string;
  ok: boolean | "warn";
  detail: string;
}

export async function doctor(): Promise<void> {
  const checks: Check[] = [];
  const paths = ensureUserPaths();
  const state = readState(paths.stateFile);

  checks.push({
    name: "user dir writable",
    ok: tryWrite(paths.root),
    detail: paths.root,
  });

  if (!state) {
    checks.push({
      name: "installed",
      ok: false,
      detail: "no state file — run `codexdc install`",
    });
    print(checks);
    return;
  }

  let codex;
  try {
    const inspection = inspectManagedCodexInstall(state.appRoot);
    codex = inspection.install;
    checks.push({ name: "Codex.app present", ok: true, detail: codex.appRoot });
    if (inspection.currentAppRoot !== state.appRoot) {
      checks.push({
        name: "tracked app root",
        ok: "warn",
        detail: `state=${state.appRoot} current=${inspection.currentAppRoot}; launch CodexDC or run \`codexdc repair\``,
      });
    }
  } catch (e) {
    checks.push({
      name: "Codex.app present",
      ok: false,
      detail: (e as Error).message,
    });
    print(checks);
    return;
  }

  if (codex.platform === "win32") {
    try {
      checks.push({ name: "official app startup", ...officialWindowsStartupCheck(officialWindowsStartupTasks(codex)) });
    } catch (error) {
      checks.push({ name: "official app startup", ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }

  if (existsSync(codex.asarPath)) {
    const { headerHash } = readHeaderHash(codex.asarPath);
    checks.push({
      name: "asar header hash",
      ok: headerHash === state.patchedAsarHash || "warn",
      detail:
        headerHash === state.patchedAsarHash
          ? "matches patched"
          : headerHash === state.originalAsarHash
            ? "matches ORIGINAL — Codex updated; run `codexdc repair`"
            : "drift from both original and patched",
    });
    try {
      const integrity = getIntegrity(codex);
      if (integrity) {
        checks.push({
          name: "host integrity hash",
          ok: integrity.hash === headerHash,
          detail:
            integrity.hash === headerHash
              ? "matches current app.asar"
              : `host=${integrity.hash.slice(0, 16)}… asar=${headerHash.slice(0, 16)}…`,
        });
      }
    } catch (error) {
      checks.push({
        name: "host integrity hash",
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (codex.platform === "darwin") {
    const sig = verifySignature(codex.appRoot);
    checks.push({
      name: "code signature",
      ok: sig.ok,
      detail: sig.ok ? "valid" : sig.output.split("\n")[0],
    });
  }

  for (const dir of [paths.runtime, paths.tweaks, paths.logDir]) {
    checks.push({
      name: `${dir.split("/").slice(-1)} dir`,
      ok: existsSync(dir),
      detail: dir,
    });
  }

  print(checks);
}

function tryWrite(p: string): boolean {
  try {
    accessSync(p, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function print(checks: Check[]): void {
  console.log(kleur.bold("codexdc doctor\n"));
  for (const c of checks) {
    const mark =
      c.ok === true
        ? kleur.green("✓")
        : c.ok === "warn"
          ? kleur.yellow("!")
          : kleur.red("✗");
    console.log(`  ${mark} ${c.name.padEnd(24)} ${kleur.dim(c.detail)}`);
  }
  const failed = checks.filter((c) => c.ok === false).length;
  const warnings = checks.filter((c) => c.ok === "warn").length;
  console.log();
  if (failed === 0) {
    console.log(warnings ? kleur.yellow(`${warnings} warning(s); review the checks above.`) : kleur.green("All checks passed."));
  } else {
    console.log(kleur.red(`${failed} check(s) failed.`));
    process.exitCode = 1;
  }
}
