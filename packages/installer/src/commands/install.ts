import kleur from "kleur";
import { prepareBackend } from "../backend.js";
import { stageWindowsTaskbarIcons, windowsTaskbarIconPath } from "../windows-taskbar-icons.js";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync, mkdirSync, openSync, closeSync, unlinkSync, readdirSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { locateCodex, type CodexInstall } from "../platform.js";
import { ensureUserPaths } from "../paths.js";
import { backupOnce, patchAsar, readFileInAsar, readHeaderHash } from "../asar.js";
import { patchActivityImagePreviews } from "../activity-image-previews.js";
import { prepareIntegrityUpdate, type IntegrityUpdatePlan } from "../integrity.js";
import { clearQuarantine, prepareCodeSigning, signCodexApp } from "../codesign.js";
import { readPlist } from "../plist.js";
import { writeState } from "../state.js";
import { CODEXDC_VERSION } from "../version.js";
import { formatCliShimResult, installCliShims } from "../cli-shim.js";
import { findSourceRoot } from "../source-root.js";
import {
  CODEX_WINDOW_SERVICES_KEY,
  describeCodexWindowServicesSource,
  patchCodexWindowServicesSource,
  type CodexWindowServicesSourceDiagnostics,
} from "../codex-window-services.js";
import {
  WINDOWS_SHELL_HARNESS_KEY,
  describeWindowsShellHarnessSource,
  patchWindowsShellHarnessSource,
  type WindowsShellHarnessSourceDiagnostics,
} from "../windows-shell-harness.js";
import { chownForTargetUser } from "../ownership.js";
import { getOpenReport, type OpenReport } from "./debug.js";
import { openCodex, quitCodex } from "../alerts.js";
import { managedStorePackageRoot, pruneWindowsStoreMirrors } from "../windows-store-mirror-retention.js";
import { officialWindowsStartupTasks } from "../windows-startup.js";

interface Opts {
  app?: string;
  resign?: boolean;
  localSigning?: boolean;
  quiet?: boolean;
  verbose?: boolean;
}

const here = dirname(fileURLToPath(import.meta.url));
const assetsDir = resolve(here, "..", "..", "assets");
const sourceRoot = findSourceRoot(here);

export async function install(opts: Opts = {}): Promise<void> {
  const resign = opts.resign !== false;
  let localSigning = opts.localSigning === true;

  const step = makeStepper({ quiet: opts.quiet === true, verbose: opts.verbose === true });
  const codex = locateCodex(opts.app);
  if (codex.platform === "win32" && !managedStorePackageRoot(codex.appRoot)) throw new Error("Refusing to patch an unmanaged Windows installation.");
  const hasPatchMarker = hasCodexPlusPlusAsarMarker(codex.asarPath);
  const { headerHash: originalAsarHash } = readHeaderHash(codex.asarPath);
  const integrityPlan = prepareIntegrityUpdate(codex, originalAsarHash, {
    allowMismatch: hasPatchMarker,
  });
  // Like the host, serve the renderer from webview.asar when it exists and
  // from app.asar's webview directory otherwise.
  const webviewAsarPath = join(codex.resourcesDir, "webview.asar");
  const hasWebviewAsar = existsSync(webviewAsarPath);
  const webviewIntegrityPlan = hasWebviewAsar
    ? prepareIntegrityUpdate(codex, readHeaderHash(webviewAsarPath).headerHash, {
        allowMismatch: hasPatchMarker,
        archive: "webview.asar",
      })
    : null;
  const codexVersion = readCodexVersion(codex.metaPath);
  step(`Codex: ${kleur.cyan(codex.appRoot)}${codexVersion ? ` (${kleur.cyan(codexVersion)}, ${codex.channel})` : ` (${codex.channel})`}`);
  preflightSystemTools(codex.platform, resign, codex.metaPath !== null);
  step("Preparing selected Codex CLI");
  await prepareBackend();
  if (codex.platform === "win32") {
    const packageRoot = codex.sourceAppRoot
      ? dirname(codex.sourceAppRoot)
      : join(process.env.ProgramFiles!, "WindowsApps", basename(dirname(codex.appRoot)));
    stageWindowsTaskbarIcons(packageRoot, codex.resourcesDir);
  }
  const reopenAfterPatch = preflightAppClosed(codex, step);

  // Pre-flight every app-bundle target we will mutate so permission failures
  // surface before we patch app.asar or touch backups.
  preflightWritableTargets(codex, {
    integrityUpdate: integrityPlan !== null,
  });
  step.detail("Bundle writable");

  if (codex.platform === "win32") {
    const startupTasks = officialWindowsStartupTasks(codex, true);
    step(startupTasks.some(task => task.changed)
      ? "Disabled official Store app automatic startup to prevent first-launch conflicts"
      : "Official Store app automatic startup checked");
  }

  let preparedSigning: ReturnType<typeof prepareCodeSigning> = null;
  if (resign && codex.platform === "darwin") {
    try {
      preparedSigning = prepareCodeSigning({ useLocalIdentity: localSigning });
    } catch (e) {
      if (!localSigning) throw e;
      localSigning = false;
      console.warn(
        kleur.yellow(
          `Local signing setup failed; falling back to ad-hoc signing.\n${(e as Error).message}`,
        ),
      );
    }
  }

  const paths = ensureUserPaths();
  step.detail(`User dir: ${kleur.cyan(paths.root)}`);
  step(formatCliStep(formatCliShimResult(installCliShims(paths.binDir))));

  // macOS repairs copy the official app; installManagedMac owns bundle rollback.
  if (codex.platform !== "darwin") {
    backupOnce(codex.asarPath, join(paths.backup, "app.asar"));
    if (existsSync(`${codex.asarPath}.unpacked`)) {
      backupOnce(`${codex.asarPath}.unpacked`, join(paths.backup, "app.asar.unpacked"));
    }
    if (hasWebviewAsar) backupOnce(webviewAsarPath, join(paths.backup, "webview.asar"));
    if (codex.metaPath) backupOnce(codex.metaPath, join(paths.backup, "Info.plist"));
    step("Backup ready");
  }

  // 2. Stage runtime + loader into the user dir.
  stageAssets(paths.runtime);
  step("Runtime staged");

  // 3. Patch app.asar entry point to require our loader.
  const { originalMain: originalEntry, activityPreviews: appAsarActivityPreviews } = await injectLoader(
    codex.asarPath,
    paths.root,
    codex.appUserModelId,
    !hasWebviewAsar,
    step,
  );
  const { headerHash: patchedAsarHash } = readHeaderHash(codex.asarPath);
  step.detail(`Patched app.asar (entry was ${kleur.dim(originalEntry)})`);

  // 4. Update the host's embedded integrity metadata so the patched archive
  // remains launchable. Current Windows Owl builds store this inside the PE.
  const integrityUpdate = integrityPlan?.write(patchedAsarHash) ?? null;
  if (integrityUpdate) {
    step.detail(
      `Updated ${integrityUpdate.location === "windows-pe" ? "Windows embedded ASAR integrity" : "ElectronAsarIntegrity"} → ` +
        `${kleur.dim(patchedAsarHash.slice(0, 12))}…`,
    );
  }

  const activityPreviews = hasWebviewAsar
    ? await patchWebviewArchive(webviewAsarPath, webviewIntegrityPlan)
    : appAsarActivityPreviews!;
  if (activityPreviews.status === "unsupported") {
    step(`Skipped activity image preview patch (${activityPreviews.reason})`);
  } else {
    step.detail(activityPreviews.status === "applied"
      ? "Patched activity image previews"
      : "Detected existing activity image preview patch");
  }

  step("App patched");

  // 5. Re-sign on macOS.
  let resigned = false;
  let signingMode: "local-identity" | "adhoc" | undefined;
  let signingIdentity: string | undefined;
  let signingIdentityHash: string | undefined;
  if (resign && codex.platform === "darwin") {
    clearQuarantine(codex.appRoot);
    const signing = signCodexApp(codex.appRoot, {
      useLocalIdentity: localSigning,
      preparedIdentity: preparedSigning,
    });
    resigned = true;
    signingMode = signing?.mode;
    signingIdentity = signing?.identity;
    signingIdentityHash = signing?.identityHash;
    if (signing?.mode === "local-identity") {
      step(
        `Signing: ${signing.createdIdentity ? "created local identity" : "local identity"} ${kleur.cyan(signing.identity)}`,
      );
    } else {
      step("Signing: ad-hoc");
    }
  }


  // 6. Persist state.
  writeState(paths.stateFile, {
    version: CODEXDC_VERSION,
    installedAt: new Date().toISOString(),
    appRoot: codex.appRoot,
    originalAsarHash,
    patchedAsarHash,
    codexVersion,
    codexChannel: codex.channel,
    codexBundleId: codex.bundleId,
    appUserModelId: codex.appUserModelId,
    integrityUpdated: integrityUpdate?.changed === true,
    resigned,
    signingMode,
    signingIdentity,
    signingIdentityHash,
    originalEntryPoint: originalEntry,
    sourceRoot,
    nodePath: process.execPath,
    managedCopy: true,
    officialAppRoot: codex.sourceAppRoot,
  });
  chownForTargetUser(paths.root, { recursive: true });
  const launcher = installWindowsManagedAppLauncher(codex);
  if (launcher) {
    step(
      `Installed patched CodexDC launcher${launcher.shortcutPaths.length === 1 ? "" : "s"}: ${launcher.shortcutPaths.map((p) => kleur.cyan(p)).join(", ")}`,
    );
  }
  const mirrorRetention = pruneWindowsStoreMirrors(codex.appRoot);
  if (mirrorRetention.removed.length > 0) {
    step(`Removed ${mirrorRetention.removed.length} old CodexDC Store mirror${mirrorRetention.removed.length === 1 ? "" : "s"}`);
  }
  if (mirrorRetention.failed.length > 0) {
    console.warn(
      kleur.yellow(
        `Could not remove ${mirrorRetention.failed.length} old CodexDC Store mirror${mirrorRetention.failed.length === 1 ? "" : "s"}; cleanup will retry on the next launch.`,
      ),
    );
  }
  if (reopenAfterPatch) {
    openCodex(codex.appRoot, { detached: true, delayMs: 1_000 });
    step("Codex reopened");
  }

  if (!opts.quiet) {
    console.log();
    console.log(kleur.green().bold("✓ codexdc installed."));
    console.log(`  Tweaks: ${kleur.cyan(paths.tweaks)}`);
    console.log(`  Logs:   ${kleur.cyan(paths.logDir)}`);
    if (launcher) {
      console.log(`  Launch ${kleur.cyan("CodexDC")} from Start Menu or Desktop.`);
      console.log(`  Opening the Microsoft Store ${kleur.cyan("Codex")} app directly will launch the unpatched app.`);
    } else {
      console.log();
      console.log(`  Launch Codex normally; the Tweaks tab will appear in Settings.`);
      console.log();
    }
  }
}

export function readCodexVersion(metaPath: string | null): string | null {
  if (!metaPath || !existsSync(metaPath)) return null;
  try {
    const pl = readPlist(metaPath);
    return (pl["CFBundleShortVersionString"] as string) ?? null;
  } catch {
    return null;
  }
}

export function hasCodexPlusPlusAsarMarker(asarPath: string): boolean {
  try {
    const pkg = JSON.parse(readFileInAsar(asarPath, "package.json").toString("utf8")) as {
      main?: unknown;
      __codexpp?: unknown;
    };
    return pkg.main === "codexdc-loader.cjs" || typeof pkg.__codexpp === "object";
  } catch {
    return false;
  }
}

/**
 * Replace app.asar's package.json `main` with our loader, copying the
 * loader.cjs into the asar so it can resolve. Returns the original entry path
 * and, when the renderer lives inside app.asar, the activity preview result.
 */
async function injectLoader(
  asarPath: string,
  userRoot: string,
  appUserModelId: string | null | undefined,
  patchRenderer: boolean,
  step: Stepper,
): Promise<{ originalMain: string; activityPreviews: ReturnType<typeof patchActivityImagePreviews> | null }> {
  let originalMain = "";
  let activityPreviews: ReturnType<typeof patchActivityImagePreviews> | null = null;
  await patchAsar(asarPath, (dir) => {
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) {
      throw new Error("app.asar has no package.json — Codex layout changed?");
    }
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    originalMain = String(pkg.main ?? "");
    if (!originalMain) throw new Error("app.asar package.json has no `main` field");

    const existingMeta =
      pkg["__codexpp"] && typeof pkg["__codexpp"] === "object"
        ? (pkg["__codexpp"] as Record<string, unknown>)
        : null;

    // Already patched? Refresh metadata that the loader needs.
    if (existingMeta) {
      originalMain = String(existingMeta.originalMain ?? "");
      if (appUserModelId && existingMeta.appUserModelId !== appUserModelId) {
        existingMeta.appUserModelId = appUserModelId;
        writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
      }
    } else {
      pkg["__codexpp"] = {
        originalMain,
        userRoot,
        loader: "codexdc-loader.cjs",
        ...(appUserModelId ? { appUserModelId } : {}),
      };
      pkg.main = "codexdc-loader.cjs";
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
    }

    // Copy our loader stub into the asar root.
    const loaderSrc = join(assetsDir, "loader.cjs");
    if (!existsSync(loaderSrc)) {
      // Fall back to the in-repo path during development.
      const devLoader = resolve(here, "..", "..", "..", "..", "loader", "loader.cjs");
      if (!existsSync(devLoader)) {
        throw new Error(`loader.cjs not found at ${loaderSrc} or ${devLoader}`);
      }
      cpSync(devLoader, join(dir, "codexdc-loader.cjs"));
    } else {
      cpSync(loaderSrc, join(dir, "codexdc-loader.cjs"));
    }

    patchCodexWindowServices(dir, originalMain, step.detail);
    patchWindowsShellHarness(dir, step.detail);
    if (patchRenderer) activityPreviews = patchActivityImagePreviews(dir);
  });
  return { originalMain, activityPreviews };
}

/** Patches the renderer inside webview.asar and records the archive's new integrity hash. */
async function patchWebviewArchive(
  webviewAsarPath: string,
  integrityPlan: IntegrityUpdatePlan | null,
): Promise<ReturnType<typeof patchActivityImagePreviews>> {
  let result: ReturnType<typeof patchActivityImagePreviews> | undefined;
  const { headerHash } = await patchAsar(webviewAsarPath, (dir) => {
    result = patchActivityImagePreviews(dir);
  });
  integrityPlan?.write(headerHash);
  return result!;
}

interface CodexWindowServicesCandidateDiagnostic {
  relativePath: string;
  bytes: number;
  diagnostics: CodexWindowServicesSourceDiagnostics;
  parserError?: string;
}

interface WindowsShellHarnessCandidateDiagnostic {
  relativePath: string;
  bytes: number;
  diagnostics: WindowsShellHarnessSourceDiagnostics;
  parserError?: string;
}

function patchCodexWindowServices(
  appDir: string,
  originalMain: string,
  step: (msg: string) => void = () => {},
): void {
  const candidates = findCodexMainCandidates(appDir, originalMain);
  const candidateNames = candidates.map((p) => relative(appDir, p) || basename(p));
  step(
    `Scanning Codex window services hook candidates (${candidates.length}): ${
      candidateNames.length ? candidateNames.map((p) => kleur.dim(p)).join(", ") : kleur.yellow("none")
    }`,
  );
  const diagnostics: CodexWindowServicesCandidateDiagnostic[] = [];

  for (const mainPath of candidates) {
    const source = readFileSync(mainPath, "utf8");
    const relativePath = relative(appDir, mainPath) || basename(mainPath);
    const candidateDiagnostic: CodexWindowServicesCandidateDiagnostic = {
      relativePath,
      bytes: source.length,
      diagnostics: describeCodexWindowServicesSource(source, CODEX_WINDOW_SERVICES_KEY),
    };
    diagnostics.push(candidateDiagnostic);

    let patched: ReturnType<typeof patchCodexWindowServicesSource> = null;
    try {
      patched = patchCodexWindowServicesSource(source, CODEX_WINDOW_SERVICES_KEY);
    } catch (e) {
      candidateDiagnostic.parserError = (e as Error).message;
      continue;
    }

    if (patched) {
      if (patched.changed) writeFileSync(mainPath, patched.source);
      step(
        `Exposed Codex window services from ${kleur.dim(relativePath)} using ${kleur.cyan(patched.strategy)}${
          patched.serviceVar ? ` (${patched.serviceVar})` : ""
        }`,
      );
      return;
    }
  }

  throw new Error(formatWindowServicesHookFailure(originalMain, diagnostics));
}

export function patchWindowsShellHarness(appDir: string, step: (msg: string) => void = () => {}): void {
  const candidates = findWindowsShellHarnessCandidates(appDir);
  const candidateNames = candidates.map((p) => relative(appDir, p) || basename(p));
  step(
    `Scanning Windows shell harness candidates (${candidates.length}): ${
      candidateNames.length ? candidateNames.map((p) => kleur.dim(p)).join(", ") : kleur.yellow("none")
    }`,
  );
  const diagnostics: WindowsShellHarnessCandidateDiagnostic[] = [];
  let patchedCandidates = 0;
  let guardCompatibleCandidates = 0;
  let envCompatibleCandidates = 0;

  for (const filePath of candidates) {
    const source = readFileSync(filePath, "utf8");
    const relativePath = relative(appDir, filePath) || basename(filePath);
    const candidateDiagnostic: WindowsShellHarnessCandidateDiagnostic = {
      relativePath,
      bytes: source.length,
      diagnostics: describeWindowsShellHarnessSource(source, WINDOWS_SHELL_HARNESS_KEY),
    };
    diagnostics.push(candidateDiagnostic);

    let patched: ReturnType<typeof patchWindowsShellHarnessSource> = null;
    try {
      patched = patchWindowsShellHarnessSource(source, WINDOWS_SHELL_HARNESS_KEY);
    } catch (e) {
      candidateDiagnostic.parserError = (e as Error).message;
      continue;
    }

    if (patched) {
      patchedCandidates += 1;
      if (patched.guardStatus !== "missing") guardCompatibleCandidates += 1;
      if (patched.envStatus !== "missing") envCompatibleCandidates += 1;
      if (patched.changed) writeFileSync(filePath, patched.source);
      const action =
        patched.strategy === "already-fixed"
          ? "Detected permissive Windows shell harness"
          : patched.strategy === "already-patched"
            ? "Detected existing Windows shell harness patch"
            : "Patched Windows shell harness";
      step(
        `${action} in ${kleur.dim(relativePath)} using ${kleur.cyan(patched.strategy)}${
          patched.matchCount > 1 ? ` (${patched.matchCount} matches)` : ""
        }`,
      );
    }
  }

  if (patchedCandidates > 0 && guardCompatibleCandidates > 0 && envCompatibleCandidates > 0) return;

  throw new Error(formatWindowsShellHarnessFailure(diagnostics));
}

export function findCodexMainCandidates(appDir: string, originalMain: string): string[] {
  const originalPath = resolve(appDir, originalMain);
  const out = existsSync(originalPath) ? [originalPath] : [];
  const buildDir = resolve(appDir, ".vite", "build");
  const roots: Array<{ dir: string; recursive: boolean }> = [
    { dir: appDir, recursive: false },
    { dir: buildDir, recursive: true },
  ];
  const originalDir = dirname(originalPath);
  if (originalDir !== appDir && !isSameOrInside(originalDir, buildDir)) {
    roots.push({ dir: originalDir, recursive: true });
  }

  const discovered = roots
    .flatMap((root) => collectJavaScriptFiles(root.dir, root.recursive))
    .sort((a, b) => {
      const rank = candidateRank(basename(a)) - candidateRank(basename(b));
      if (rank !== 0) return rank;
      const name = basename(a).localeCompare(basename(b));
      if (name !== 0) return name;
      return relative(appDir, a).localeCompare(relative(appDir, b));
    });

  const seen = new Set(out);
  for (const candidate of discovered) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
  }
  return out;
}

function findWindowsShellHarnessCandidates(appDir: string): string[] {
  const buildDir = resolve(appDir, ".vite", "build");
  const roots: Array<{ dir: string; recursive: boolean }> = [
    { dir: buildDir, recursive: true },
    { dir: appDir, recursive: false },
  ];

  return roots
    .flatMap((root) => collectJavaScriptFiles(root.dir, root.recursive))
    .sort((a, b) => {
      const rank = windowsShellHarnessCandidateRank(basename(a)) - windowsShellHarnessCandidateRank(basename(b));
      if (rank !== 0) return rank;
      const name = basename(a).localeCompare(basename(b));
      if (name !== 0) return name;
      return relative(appDir, a).localeCompare(relative(appDir, b));
    });
}

function windowsShellHarnessCandidateRank(name: string): number {
  if (/^src(?:[-.].*)?\.js$/.test(name)) return 0;
  if (/^main(?:[-.].*)?\.js$/.test(name)) return 1;
  if (/^(app|desktop)(?:[-.].*)?\.js$/.test(name)) return 2;
  if (/worker|preload|renderer/i.test(name)) return 4;
  return 3;
}

function candidateRank(name: string): number {
  if (/^main(?:[-.].*)?\.js$/.test(name)) return 0;
  if (/^bootstrap(?:[-.].*)?\.js$/.test(name)) return 1;
  if (/^(app|desktop|src)(?:[-.].*)?\.js$/.test(name)) return 2;
  if (/preload|worker|service/i.test(name)) return 4;
  return 3;
}

function collectJavaScriptFiles(dir: string, recursive: boolean): string[] {
  const out: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const target = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive) out.push(...collectJavaScriptFiles(target, true));
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        out.push(target);
      }
    }
  } catch {}
  return out;
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel));
}

function formatWindowServicesHookFailure(
  originalMain: string,
  diagnostics: CodexWindowServicesCandidateDiagnostic[],
): string {
  const lines = [
    "Codex window services hook point not found.",
    "",
    "CodexDC could not identify Codex's main-process window services factory.",
    "This usually means Codex changed its bundled main-process layout or renamed the service object properties.",
    "",
    `Original entry point: ${originalMain}`,
    `Candidate files scanned: ${diagnostics.length}`,
  ];

  if (diagnostics.length === 0) {
    lines.push("No candidate files existed inside app.asar.");
    return lines.join("\n");
  }

  for (const candidate of diagnostics) {
    const fingerprints = candidate.diagnostics.matchedFingerprints;
    lines.push(
      "",
      `Candidate: ${candidate.relativePath}`,
      `  Bytes: ${candidate.bytes}`,
      `  Marker already present: ${candidate.diagnostics.hasMarker ? "yes" : "no"}`,
      `  Object factory calls: ${candidate.diagnostics.objectCalls}`,
      `  buildFlavor properties: ${candidate.diagnostics.buildFlavorProperties}`,
      `  Window-service fingerprints: ${fingerprints.length ? fingerprints.join(", ") : "none"}`,
    );
    if (candidate.parserError) {
      lines.push(`  Parser error: ${candidate.parserError}`);
    }
    if (candidate.diagnostics.snippet) {
      lines.push(`  Nearby source: ${candidate.diagnostics.snippet}`);
    }
  }

  return lines.join("\n");
}

function formatWindowsShellHarnessFailure(
  diagnostics: WindowsShellHarnessCandidateDiagnostic[],
): string {
  const lines = [
    "Windows shell harness patch point not found.",
    "",
    "CodexDC could not identify both Codex's Windows SHELL guard and shell environment hydration.",
    "This usually means Codex changed the local-environment shell helpers or already fixed the issue in a new shape.",
    "",
    `Candidate files scanned: ${diagnostics.length}`,
  ];

  if (diagnostics.length === 0) {
    lines.push("No candidate files existed inside app.asar.");
    return lines.join("\n");
  }

  for (const candidate of diagnostics) {
    lines.push(
      "",
      `Candidate: ${candidate.relativePath}`,
      `  Bytes: ${candidate.bytes}`,
      `  Marker already present: ${candidate.diagnostics.hasMarker ? "yes" : "no"}`,
      `  Restrictive SHELL guards: ${candidate.diagnostics.restrictiveMatches}`,
      `  Permissive SHELL guards: ${candidate.diagnostics.permissiveMatches}`,
      `  Environment marker already present: ${candidate.diagnostics.hasEnvMarker ? "yes" : "no"}`,
      `  Shell environment hydrations: ${candidate.diagnostics.envHydrationMatches}`,
      `  Legacy shell environment hydrations: ${candidate.diagnostics.legacyEnvHydrationMatches}`,
      `  SHELL mentions: ${candidate.diagnostics.shellMentions}`,
      `  powershell mentions: ${candidate.diagnostics.powershellMentions}`,
    );
    if (candidate.parserError) {
      lines.push(`  Parser error: ${candidate.parserError}`);
    }
    if (candidate.diagnostics.snippet) {
      lines.push(`  Nearby source: ${candidate.diagnostics.snippet}`);
    }
  }

  return lines.join("\n");
}

export function stageAssets(runtimeDir: string): void {
  mkdirSync(runtimeDir, { recursive: true });
  const src = join(assetsDir, "runtime");
  if (existsSync(src)) {
    cpSync(src, runtimeDir, { recursive: true });
    chownForTargetUser(runtimeDir, { recursive: true });
    return;
  }
  // Dev fallback: copy from the in-tree built runtime.
  const devSrc = resolve(here, "..", "..", "..", "..", "runtime", "dist");
  if (existsSync(devSrc)) {
    cpSync(devSrc, runtimeDir, { recursive: true });
    chownForTargetUser(runtimeDir, { recursive: true });
    return;
  }
  throw new Error(
    `Runtime assets not found. Expected at ${src} (built package) or ${devSrc} (dev).\n` +
      `Run \`npm run build\` from the workspace root.`,
  );
}

interface Stepper {
  (msg: string): void;
  detail(msg: string): void;
}

function makeStepper(opts: { quiet?: boolean; verbose?: boolean } = {}): Stepper {
  let n = 1;
  const emit = (msg: string) => {
    if (!opts.quiet) console.log(`${kleur.dim(`[${n++}]`)} ${msg}`);
  };
  const step = emit as Stepper;
  step.detail = (msg: string) => {
    if (opts.verbose) emit(msg);
  };
  return step;
}

function formatCliStep(message: string): string {
  return message.replace(/^Installed CLI(?::)?/, "CLI");
}

export function preflightWritableTargets(
  codex: Pick<CodexInstall, "resourcesDir" | "asarPath" | "metaPath" | "executable" | "platform">,
  opts: { integrityUpdate?: boolean },
): void {
  preflightWritableDirectory(codex.resourcesDir, codex.platform);
  preflightWritableFile(codex.asarPath, codex.platform);
  const webviewAsarPath = join(codex.resourcesDir, "webview.asar");
  if (existsSync(webviewAsarPath)) preflightWritableFile(webviewAsarPath, codex.platform);
  if (codex.metaPath) preflightWritableFile(codex.metaPath, codex.platform);
  if (opts.integrityUpdate && codex.platform === "win32") {
    preflightWritableFile(codex.executable, codex.platform);
  }
}

/**
 * Touch a probe file inside the app bundle to surface (and trigger) macOS
 * App Management TCC denials before we begin destructive work.
 */
function preflightWritableDirectory(targetDir: string, platform: string): void {
  const probe = join(targetDir, ".codexpp-write-probe");
  const copyProbe = join(targetDir, ".codexpp-copy-probe");
  try {
    const fd = openSync(probe, "w");
    closeSync(fd);
    copyFileSync(probe, copyProbe);
    unlinkSync(probe);
    unlinkSync(copyProbe);
  } catch (e) {
    try {
      unlinkSync(probe);
    } catch {}
    try {
      unlinkSync(copyProbe);
    } catch {}
    throw writableError(e, targetDir, platform);
  }
}

function preflightWritableFile(targetFile: string, platform: string): void {
  try {
    const fd = openSync(targetFile, "r+");
    closeSync(fd);
  } catch (e) {
    throw writableError(e, targetFile, platform);
  }
}

function writableError(e: unknown, target: string, platform: string): unknown {
  const err = e as NodeJS.ErrnoException;
  if (err.code !== "EPERM" && err.code !== "EACCES") return e;

  const isMac = platform === "darwin";
  const inWindowsApps =
    platform === "win32" && /\\WindowsApps\\/i.test(`${target}\\`);
  const msg =
    `Cannot write to ${target}.\n\n` +
    (isMac
      ? macAppManagementFix(target, err.code)
      : inWindowsApps
        ? `Windows Store installs live under WindowsApps and Windows is blocking the patch write.\n` +
          `Fix:\n` +
          `  1. Quit Codex completely\n` +
          `  2. Re-open PowerShell as Administrator\n` +
          `  3. Re-run this command.\n\n` +
          `If Administrator still cannot write here, this Store install is locked by Windows package protections.\n` +
          `Use a writable Codex install folder and rerun with --app pointing at it.\n`
        : `Check filesystem permissions for the Codex install folder.\n`) +
    `\nOriginal error: ${err.message}`;
  return new Error(msg);
}

function macAppManagementFix(target: string, code: string | undefined): string {
  const permissionSteps =
    `macOS App Management is blocking modification of ${target}.\n` +
    `Run "codexdc repair" in your terminal.\n`;
  const sudoFallback =
    code === "EACCES"
      ? `If Codex.app is root-owned and repair still cannot write to it, run "sudo codexdc repair".\n`
      : "";

  return permissionSteps + sudoFallback;
}

export function assertCodexNotRunning(
  codex: CodexInstall,
  open: OpenReport = getOpenReport(codex),
): void {
  if (open.status === "closed") return;
  if (open.hasMainProcess === false) return;

  throw new Error(formatCodexRunningError(codex, open));
}

export interface PrepareCodexForPatchingController {
  getOpenReport?: (codex: CodexInstall) => OpenReport;
  quitCodex?: (appRoot: string) => void;
  step?: (msg: string) => void;
}

export function prepareCodexForPatching(
  codex: CodexInstall,
  controller: PrepareCodexForPatchingController = {},
): boolean {
  const readOpenReport = controller.getOpenReport ?? getOpenReport;
  const open = readOpenReport(codex);
  if (open.status === "closed") return false;
  if (open.hasMainProcess === false) return false;

  const quit = controller.quitCodex ?? quitCodex;
  if (codex.platform === "darwin") {
    controller.step?.("Codex is running; quitting it before patching");
    quit(codex.appRoot);
    assertCodexNotRunning(codex, readOpenReport(codex));
    return true;
  }

  throw new Error(formatCodexRunningError(codex, open));
}

function formatCodexRunningError(codex: CodexInstall, open: OpenReport): string {
  const status = open.status === "unknown" ? "running" : open.status;
  const pid = open.pid === null ? "" : `\n  PID: ${open.pid}`;
  const openedAt = open.openedAt ?? open.openedAtRaw;
  const opened = openedAt ? `\n  Opened at: ${openedAt}` : "";
  const related = formatRelatedPids(open.relatedPids);
  const stuckCommand =
    codex.platform === "win32" && open.pid !== null
      ? `\nIf it is stuck, run:\n  Stop-Process -Id ${open.pid}\n`
      : "";

  return (
    `[!] Close Codex before patching\n\n` +
    `Codex is currently ${status}:\n` +
    `  ${codex.appName}\n` +
    `  ${codex.appRoot}${pid}${opened}${related}\n\n` +
    `CodexDC cannot safely patch app.asar while Codex is running. ` +
    `Changing the bundle underneath an active process can make lazy-loaded Codex surfaces crash until restart.\n\n` +
    `Quit Codex completely, then rerun this command from Terminal.\n` +
    stuckCommand
  );
}

function formatRelatedPids(pids: number[]): string {
  if (pids.length === 0) return "";
  const shown = pids.slice(0, 12).join(", ");
  const more = pids.length > 12 ? `, +${pids.length - 12} more` : "";
  return `\n  Related PIDs: ${shown}${more}`;
}

function preflightAppClosed(codex: CodexInstall, step: (msg: string) => void): boolean {
  return prepareCodexForPatching(codex, { step });
}

function escapePowerShellSingleQuotedString(value: string): string {
  return value.replace(/'/g, "''");
}

export function installWindowsManagedAppLauncher(codex: CodexInstall): { shortcutPaths: string[] } | null {
  if (codex.platform !== "win32") return null;
  if (!/\\codex-dc\\store-apps\\/i.test(`${codex.appRoot.replace(/\//g, "\\")}\\`)) {
    return null;
  }

  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;

  const shimDir = join(localAppData, "Microsoft", "WindowsApps");
  mkdirSync(shimDir, { recursive: true });
  const commandPath = join(shimDir, "codexdc-codex.cmd");
  const appUserModelIdLine = codex.appUserModelId
    ? `set "CODEXDC_APP_USER_MODEL_ID=${codex.appUserModelId}"\r\n`
    : "";
  writeFileSync(
    commandPath,
    `@echo off\r\n${appUserModelIdLine}"${process.execPath}" "${join(sourceRoot, "packages", "installer", "dist", "desktop-launch.js")}" %*\r\n`,
    "utf8",
  );
  const shortcutPaths = [commandPath];

  const startMenuRoot = process.env.APPDATA
    ? join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs")
    : null;
  if (!startMenuRoot) return { shortcutPaths };

  const startMenuShortcut = join(startMenuRoot, "CodexDC.lnk");
  const iconPath = windowsTaskbarIconPath(codex.resourcesDir);
  if (createWindowsCodexShortcut(startMenuShortcut, commandPath, iconPath, codex.appUserModelId)) {
    shortcutPaths.push(startMenuShortcut);
  }
  const desktopShortcut = join(homedir(), "Desktop", "CodexDC.lnk");
  if (createWindowsCodexShortcut(desktopShortcut, commandPath, iconPath, codex.appUserModelId)) {
    shortcutPaths.push(desktopShortcut);
  }

  return { shortcutPaths };
}

function createWindowsCodexShortcut(
  shortcutPath: string,
  targetPath: string,
  iconPath?: string,
  appUserModelId?: string | null,
): boolean {
  try {
    mkdirSync(dirname(shortcutPath), { recursive: true });
    const helperPath = join(assetsDir, "windows-shortcut.ps1");
    if (existsSync(helperPath)) {
      const args = [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        helperPath,
        "-ShortcutPath",
        shortcutPath,
        "-TargetPath",
        targetPath,
        "-WorkingDirectory",
        dirname(targetPath),
      ];
      if (iconPath) args.push("-IconPath", iconPath);
      if (appUserModelId) args.push("-AppUserModelId", appUserModelId);
      execFileSync("powershell.exe", args, { stdio: "ignore" });
      return true;
    }

    const script = [
      `$shortcutPath = '${escapePowerShellSingleQuotedString(shortcutPath)}'`,
      `$targetPath = '${escapePowerShellSingleQuotedString(targetPath)}'`,
      `$workingDirectory = '${escapePowerShellSingleQuotedString(dirname(targetPath))}'`,
      "$shell = New-Object -ComObject WScript.Shell",
      "$shortcut = $shell.CreateShortcut($shortcutPath)",
      "$shortcut.TargetPath = $targetPath",
      "$shortcut.WorkingDirectory = $workingDirectory",
      `$shortcut.IconLocation = "${escapePowerShellDoubleQuotedString(iconPath ?? targetPath)},0"`,
      "$shortcut.Save()",
    ].join("; ");
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
      { stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

function escapePowerShellDoubleQuotedString(value: string): string {
  return value.replace(/[`"$]/g, (character) => `\`${character}`);
}

function preflightSystemTools(platform: string, resign: boolean, hasPlist: boolean): void {
  if (platform !== "darwin") return;
  if (resign) requireCommand("codesign", "macOS codesign is required to re-sign Codex.app after patching.");
  if (hasPlist) requireCommand("plutil", "macOS plutil is required to update Codex.app's Info.plist.");
}

function requireCommand(command: string, message: string): void {
  const result = spawnSync("/bin/sh", ["-c", `command -v ${command}`], {
    stdio: "ignore",
  });
  if (result.status !== 0) {
    throw new Error(`[!] ${command} not installed\n\n${message}\nPaste this error into Codex if you need help.`);
  }
}
