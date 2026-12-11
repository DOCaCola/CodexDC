import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isCodexRunning } from "./alerts.js";
import { ensureUserPaths } from "./paths.js";
import type { InstallerState } from "./state.js";
import { logWindowsLaunch } from "./windows-launch-diagnostics.js";
import { compareStoreVersions, queryInstalledStorePackage } from "./windows-store-update.js";
import { codexStoreFamily, resolveWindowsStoreRelease, windowsStoreBuild, windowsUpdateRequest,
  type WindowsStoreArch, type WindowsStoreRelease } from "./windows-store-release.js";

const exec = promisify(execFile);
const installScript = fileURLToPath(new URL("../assets/windows-install-msix.ps1", import.meta.url));
const encode = (script: string) => Buffer.from(script, "utf16le").toString("base64");
const psString = (value: string) => `([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encode(value)}')))`;
const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const shellArgs = (script: string) => ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encode(script)];

async function powerShell(script: string, env = process.env): Promise<string> {
  const { stdout } = await exec(shell, shellArgs(script), { windowsHide: false, env }).catch(error => {
    throw new Error(`The Windows update helper did not complete (PowerShell ${error.code ?? "error"}).`);
  });
  return stdout.trim();
}

export async function acquireWindowsUpdateLock(root: string): Promise<() => Promise<void>> {
  // Windows releases the mutex if the helper exits. The pipe makes the
  // helper exit when the launcher dies, including during UAC or download.
  const key = createHash("sha256").update(win32.normalize(root).toLowerCase()).digest("hex");
  const script = `$ErrorActionPreference = 'Stop'
    $lock = [Threading.Mutex]::new($false, 'Local\\CodexDC.WindowsDesktopUpdate.${key}')
    $held = $false
    try {
        try { $held = $lock.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) { [Console]::WriteLine('busy'); exit 0 }
        [Console]::WriteLine('locked')
        $null = [Console]::ReadLine()
    } finally {
        if ($held) { $lock.ReleaseMutex() }
        $lock.Dispose()
    }`;
  const child = spawn(shell, shellArgs(script), { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.stdin.on("error", () => { /* An exited helper has already released its lock. */ });
  const release = async () => { child.stdin.end(); await closed; };
  try {
    const output = await new Promise<string>((resolve, reject) => {
      child.stdout.once("data", data => resolve(String(data).trim()));
      child.once("error", reject);
      child.once("close", () => reject(new Error("Could not acquire the CodexDC desktop update lock.")));
    });
    if (output === "locked") return release;
    if (output === "busy") throw new Error("Another CodexDC startup is checking or installing a desktop update.");
    throw new Error("The Windows desktop updater returned an invalid lock result.");
  } catch (error) {
    await release();
    throw error;
  }
}

async function confirmUpdate(installed: string, version: string): Promise<boolean> {
  const message = `Install Codex Desktop ${version} before opening CodexDC?\n\n` +
    `Installed package: ${installed}. CodexDC will download the signed MSIX from Microsoft. ` +
    "Windows will ask for administrator approval if needed. Choose No to open the current version.";
  return await powerShell(`Add-Type -AssemblyName System.Windows.Forms
    [Console]::WriteLine([Windows.Forms.MessageBox]::Show(${psString(message)}, 'Codex Desktop update',
      [Windows.Forms.MessageBoxButtons]::YesNo, [Windows.Forms.MessageBoxIcon]::Question,
      [Windows.Forms.MessageBoxDefaultButton]::Button2))`) === "Yes";
}

async function notifyUpdateFailure(message: string): Promise<void> {
  await powerShell(`Add-Type -AssemblyName System.Windows.Forms
    $null = [Windows.Forms.MessageBox]::Show(${psString(`${message}\n\nCodexDC will continue starting with the installed package.`)},
      'Codex Desktop update skipped', [Windows.Forms.MessageBoxButtons]::OK, [Windows.Forms.MessageBoxIcon]::Warning)`);
}

async function downloadMsix(release: WindowsStoreRelease, file: string): Promise<void> {
  const status = await windowsUpdateRequest(["--proto", "=https,http", "--max-time", "1200",
    "--max-filesize", String(release.size), "--output", file, "--write-out", "%{http_code}", release.url.href]);
  if (status !== "200") throw new Error(`Microsoft's MSIX download returned HTTP ${status}.`);
  if (statSync(file).size !== release.size) throw new Error("Incomplete MSIX download.");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== release.sha256) {
    throw new Error("The downloaded MSIX does not match Microsoft's package metadata.");
  }
}

async function installMsix(file: string, version: string, arch: WindowsStoreArch, sha256: string): Promise<boolean> {
  // Capture the installer script before UAC so the elevated process only executes
  // the approved invocation, even if the script file is changed while UAC is open.
  const command = `& {\n${readFileSync(installScript, "utf8")}\n} -PackagePath ${psString(file)} ` +
    `-PackageVersion ${psString(version)} -Architecture ${psString(arch)} -Sha256 ${psString(sha256)} -ExpectedSid `;
  const result = await powerShell(`
    $ErrorActionPreference = 'Stop'
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $admin = [Security.Principal.WindowsPrincipal]::new($id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $command = $env:CODEXDC_MSIX_COMMAND + "'" + $id.User.Value + "'"
    Remove-Item Env:CODEXDC_MSIX_COMMAND
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $shell = Join-Path $PSHOME 'powershell.exe'
    $childArgs = @('-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', $encoded)
    if ($admin) {
        & $shell @childArgs
        $code = $LASTEXITCODE
    } else {
        try { $child = Start-Process -FilePath $shell -ArgumentList $childArgs -Verb RunAs -Wait -PassThru }
        catch {
            for ($err = $_.Exception; $null -ne $err; $err = $err.InnerException) {
                if ($err -is [ComponentModel.Win32Exception] -and $err.NativeErrorCode -eq 1223) {
                    [Console]::WriteLine('cancelled')
                    exit 0
                }
            }
            throw
        }
        $code = $child.ExitCode
    }
    if ($code -eq 2) { [Console]::WriteLine('cancelled'); exit 0 }
    exit $code`, { ...process.env, CODEXDC_MSIX_COMMAND: command });
  return result !== "cancelled";
}

const services = {
  acquire: acquireWindowsUpdateLock,
  installed: () => queryInstalledStorePackage(codexStoreFamily),
  latest: windowsStoreBuild,
  confirm: confirmUpdate,
  resolve: resolveWindowsStoreRelease,
  download: downloadMsix,
  install: installMsix,
  isRunning: isCodexRunning,
  notice: notifyUpdateFailure,
  log: logWindowsLaunch,
};

/** Update the official package before normal launch maintenance selects the managed mirror. */
export async function offerWindowsDesktopUpdate(state: InstallerState, deps = services, root?: string): Promise<string | undefined> {
  const match = /^OpenAI\.Codex_(\d+(?:\.\d+){3})_(x64|arm64)__2p2nqsd0c76g0$/i.exec(
    win32.basename(win32.dirname(state.appRoot)),
  );
  if (!state.managedCopy || !match) return;
  const arch = match[2]!.toLowerCase() as WindowsStoreArch;
  const userRoot = root ?? ensureUserPaths().root;
  const releaseLock = await deps.acquire(userRoot);
  let accepted = false;
  let work: string | undefined;
  let installedSource: string | undefined;
  try {
    const installed = deps.installed();
    if (!installed) return;
    if (compareStoreVersions(installed.version, match[1]!) > 0) {
      installedSource = win32.join(installed.installLocation, "app");
    }
    const latest = await deps.latest();
    if (compareStoreVersions(latest, installed.version) <= 0) return installedSource;
    accepted = await deps.confirm(installed.version, latest);
    if (!accepted) return installedSource;
    if (deps.isRunning(state.appRoot)) throw new Error("CodexDC is already open.");
    deps.log(`Preparing Windows Store package ${latest} for ${arch}`);
    const release = await deps.resolve(latest, arch);
    work = mkdtempSync(join(userRoot, ".desktop-msix-"));
    const file = join(work, "ChatGPT.msix");
    console.log(`Downloading Codex Desktop ${latest} (${Math.ceil(release.size / 1e6)} MB)...`);
    await deps.download(release, file);
    if (deps.isRunning(state.appRoot)) throw new Error("CodexDC opened while the update was downloading.");
    if (!await deps.install(file, latest, arch, release.sha256)) {
      deps.log("Windows desktop update cancelled");
      return installedSource;
    }
    const updated = deps.installed();
    if (!updated || compareStoreVersions(updated.version, latest) < 0) {
      throw new Error(`Windows has not registered Codex Desktop ${latest} for this user.`);
    }
    deps.log(`Windows registered Codex Desktop ${updated.version}; refreshing the managed copy`);
    return win32.join(updated.installLocation, "app");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.log(`Windows desktop update skipped: ${message}`);
    if (accepted) {
      try { await deps.notice(message); }
      catch { console.warn(message); }
    }
    return installedSource;
  } finally {
    try { if (work) rmSync(work, { recursive: true, force: true }); }
    catch (error) { deps.log(`Could not remove the downloaded MSIX: ${String(error)}`); }
    finally { await releaseLock(); }
  }
}
