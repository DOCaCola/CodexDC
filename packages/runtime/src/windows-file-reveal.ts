import { existsSync, statSync } from "node:fs";
import { win32 } from "node:path";

interface ShellLike {
  showItemInFolder(path: string): void;
  openPath(path: string): Promise<string>;
}

interface ChildProcessLike {
  once?(event: "error", listener: (error: Error) => void): unknown;
  unref?(): void;
}

/** Returns true when it took over the reveal. The first handler that does wins. */
export type FileManagerRevealHandler = (path: string, isDirectory: boolean) => boolean;

interface WindowsFileRevealOptions {
  shell: ShellLike;
  handlers: FileManagerRevealHandler[];
  pathStat?(path: string): { isDirectory(): boolean };
  logWarning?(message: string, error: unknown): void;
}

/**
 * Routes Codex's "Show in File Explorer" calls through the handlers. Codex
 * reveals files with shell.showItemInFolder and folders with shell.openPath.
 * Calls that no handler takes, and openPath for files, keep Electron's
 * behavior.
 */
export function installWindowsFileRevealOverride(options: WindowsFileRevealOptions): void {
  const pathStat = options.pathStat ?? statSync;
  const stockShowItemInFolder = options.shell.showItemInFolder.bind(options.shell);
  const stockOpenPath = options.shell.openPath.bind(options.shell);
  const runHandlers = (path: string, isDirectory: boolean) =>
    options.handlers.some((handler) => handler(path, isDirectory));

  options.shell.showItemInFolder = (path: string) => {
    try {
      const normalized = win32.resolve(path);
      if (runHandlers(normalized, pathStat(normalized).isDirectory())) return;
    } catch (error) {
      options.logWarning?.(`File reveal failed for ${path}`, error);
    }
    stockShowItemInFolder(path);
  };
  options.shell.openPath = async (path: string) => {
    try {
      const normalized = win32.resolve(path);
      if (pathStat(normalized).isDirectory() && runHandlers(normalized, true)) return "";
    } catch (error) {
      options.logWarning?.(`Directory open failed for ${path}`, error);
    }
    return stockOpenPath(path);
  };
}

export function directoryOpusRevealHandler(options: {
  runtime: string;
  spawn(
    executable: string,
    args: string[],
    options: { detached: boolean; stdio: "ignore"; windowsHide: boolean },
  ): ChildProcessLike;
  logWarning?(message: string, error: unknown): void;
}): FileManagerRevealHandler {
  return (path, isDirectory) => {
    const args = isDirectory
      ? ["/acmd", "Go", path, "TOFRONT"]
      : ["/acmd", "Go", path, "OPENCONTAINER", "TOFRONT"];
    const child = options.spawn(options.runtime, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once?.("error", (error) => {
      options.logWarning?.(`Directory Opus reveal failed for ${path}`, error);
    });
    child.unref?.();
    return true;
  };
}

export function resolveDirectoryOpusRuntime(
  env: NodeJS.ProcessEnv,
  pathExists: (path: string) => boolean = existsSync,
): string | null {
  const roots = [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  for (const root of new Set(roots)) {
    const candidate = win32.resolve(root, "GPSoftware", "Directory Opus", "dopusrt.exe");
    if (pathExists(candidate)) return candidate;
  }
  return null;
}
