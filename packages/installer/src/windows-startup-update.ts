import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join, win32 } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isCodexRunning } from "./alerts.js";
import { ensureUserPaths } from "./paths.js";
import type { InstallerState } from "./state.js";
import { confirmInLaunchConsole, waitInLaunchConsole } from "./windows-launch-console.js";
import { logWindowsLaunch } from "./windows-launch-diagnostics.js";
import { availableWindowsMsixSources, downloadWindowsMsix } from "./windows-msix-download.js";
import { compareStoreVersions, queryInstalledStorePackage } from "./windows-store-update.js";
import { codexStoreFamily, resolveWindowsStoreRelease, windowsStoreBuild, type WindowsStoreArch } from "./windows-store-release.js";

const exec = promisify(execFile);
const installScript = fileURLToPath(new URL("../assets/windows-install-msix.ps1", import.meta.url));
const msixFile = "ChatGPT.msix";
const encode = (script: string) => Buffer.from(script, "utf16le").toString("base64");
const psString = (value: string) => `([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encode(value)}')))`;
const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const shellArgs = (script: string) => ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encode(script)];

async function powerShell(script: string, env = process.env): Promise<string> {
  const { stdout } = await exec(shell, shellArgs(script), { windowsHide: true, env }).catch(error => {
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
  return confirmInLaunchConsole(`Codex Desktop ${version} is available (installed: ${installed})`,
    `Download and install ${version}`, `Start with ${installed}`);
}

async function notifyUpdateFailure(message: string): Promise<void> {
  console.warn(`Codex Desktop update skipped. ${message}`);
  await waitInLaunchConsole("Start with the installed version");
}

async function handleInstallMessages(socket: Socket, nonce: string, reportError: (message: string) => void): Promise<void> {
  socket.setTimeout(5000, () => socket.destroy());
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  let authenticated = false;
  for await (const line of lines) {
    const event = JSON.parse(line) as { type: string; message: string };
    if (!authenticated) {
      if (event.type !== "hello" || event.message !== nonce) {
        socket.destroy();
        return;
      }
      authenticated = true;
      socket.setTimeout(0);
      continue;
    }
    if (event.type === "in-use") {
      console.warn("Windows reports that the official Codex Desktop package is in use (0x80073D02). " +
        "Retrying can interrupt active tasks and temporarily stop the Codex sandbox service.");
      const retry = await confirmInLaunchConsole("How should CodexDC continue?",
        "Close the official Codex processes and retry", "Skip update and start the installed version");
      socket.write(retry ? "retry\n" : "skip\n");
    } else if (event.type === "warning") {
      logWindowsLaunch(event.message);
      console.warn(event.message);
      await waitInLaunchConsole("Acknowledge the sandbox service warning");
      socket.write("continue\n");
    } else if (event.type === "error") {
      reportError(event.message);
    }
  }
}

async function installMsix(file: string, version: string, arch: WindowsStoreArch, sha256: string): Promise<boolean> {
  // ShellExecute RunAs cannot inherit the launcher's input and output pipes.
  const pipeName = `CodexDC.WindowsMsix.${randomUUID()}`;
  const nonce = randomUUID();
  let connection: Socket | undefined;
  let messages: Promise<void> | undefined;
  let installerError: string | undefined;
  const server = createServer(socket => {
    connection = socket;
    messages = handleInstallMessages(socket, nonce, message => { installerError = message; }).catch(error => {
      installerError = `Could not communicate with the Windows update helper: ${String(error)}`;
      socket.destroy();
    });
  });
  server.maxConnections = 1;
  // Capture the installer script before UAC so the elevated process only executes
  // the approved invocation, even if the script file is changed while UAC is open.
  const command = `& {\n${readFileSync(installScript, "utf8")}\n} -PackagePath ${psString(file)} ` +
    `-PackageVersion ${psString(version)} -Architecture ${psString(arch)} -Sha256 ${psString(sha256)} ` +
    `-LauncherPipe '${pipeName}' -LauncherPid ${process.pid} -LauncherNonce '${nonce}' -ExpectedSid `;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(`\\\\.\\pipe\\${pipeName}`, resolve);
  });
  try {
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
        try { $child = Start-Process -FilePath $shell -ArgumentList $childArgs -Verb RunAs -WindowStyle Hidden -Wait -PassThru }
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
    exit $code`, { ...process.env, CODEXDC_MSIX_COMMAND: command }).catch(async error => {
      await messages;
      throw installerError ? new Error(installerError) : error;
    });
    await messages;
    if (installerError) throw new Error(installerError);
    return result !== "cancelled";
  } finally {
    connection?.destroy();
    server.close();
  }
}

const services = {
  acquire: acquireWindowsUpdateLock,
  installed: () => queryInstalledStorePackage(codexStoreFamily),
  latest: windowsStoreBuild,
  confirm: confirmUpdate,
  resolve: resolveWindowsStoreRelease,
  availableSources: availableWindowsMsixSources,
  download: downloadWindowsMsix,
  install: installMsix,
  isRunning: isCodexRunning,
  notice: notifyUpdateFailure,
  log: logWindowsLaunch,
};

function removeAbandonedMsixDownloads(root: string, log: (message: string) => void): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\.desktop-msix-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    try {
      rmSync(join(directory, msixFile), { force: true });
      rmdirSync(directory);
      log(`Removed abandoned MSIX staging directory ${entry.name}`);
    } catch (error) {
      log(`Could not clean up MSIX staging directory ${entry.name}: ${String(error)}`);
    }
  }
}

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
    removeAbandonedMsixDownloads(userRoot, deps.log);
    const installed = deps.installed();
    if (!installed) return;
    if (compareStoreVersions(installed.version, match[1]!) > 0) {
      installedSource = win32.join(installed.installLocation, "app");
    }
    const latest = await deps.latest();
    if (compareStoreVersions(latest, installed.version) <= 0) return installedSource;
    deps.log(`Checking download availability for Codex Desktop ${latest} (${arch})`);
    const release = await deps.resolve(latest, arch, deps.log);
    const sources = await deps.availableSources(release, deps.log);
    if (!sources.length) {
      deps.log(`Codex Desktop ${latest} is advertised, but no source serves the MSIX yet`);
      return installedSource;
    }
    accepted = await deps.confirm(installed.version, latest);
    if (!accepted) return installedSource;
    if (deps.isRunning(state.appRoot)) throw new Error("CodexDC is already open.");
    work = mkdtempSync(join(userRoot, ".desktop-msix-"));
    const file = join(work, msixFile);
    await deps.download({ ...release, sources }, file, message => {
      console.log(message);
      deps.log(message);
    });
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
