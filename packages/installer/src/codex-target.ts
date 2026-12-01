import {
  currentWindowsManagedAppRoot,
  detectPlatform,
  hasUsableWindowsStoreMirror,
  locateCodex,
  type CodexInstall,
  type Platform,
} from "./platform.js";

interface ResolveManagedCodexOptions {
  override?: string;
  recordedAppRoot?: string;
  platform?: Platform;
  locate?: (override?: string) => CodexInstall;
}

export function resolveManagedCodexInstall(opts: ResolveManagedCodexOptions = {}): CodexInstall {
  const locate = opts.locate ?? locateCodex;
  const platform = opts.platform ?? detectPlatform();

  if (opts.override) {
    return locate(opts.override);
  }

  if (platform === "win32") {
    try {
      return locate();
    } catch (error) {
      if (opts.recordedAppRoot) {
        return locate(opts.recordedAppRoot);
      }
      throw error;
    }
  }

  if (opts.recordedAppRoot) {
    return locate(opts.recordedAppRoot);
  }

  return locate();
}

export interface ManagedCodexInspection {
  install: CodexInstall;
  /** Root the next repair patches. It differs from `install.appRoot` after an official Codex update. */
  currentAppRoot: string;
}

/** Diagnostics read the recorded managed copy and never copy a Store package. */
export function inspectManagedCodexInstall(recordedAppRoot: string): ManagedCodexInspection {
  if (detectPlatform() !== "win32") {
    const install = locateCodex(recordedAppRoot);
    return { install, currentAppRoot: install.appRoot };
  }
  // A missing override makes locateCodex search again, which copies the Store package.
  if (!hasUsableWindowsStoreMirror(recordedAppRoot)) {
    throw new Error(`Managed Codex copy is missing at ${recordedAppRoot}. Run repair.`);
  }
  return { install: locateCodex(recordedAppRoot), currentAppRoot: currentWindowsManagedAppRoot() };
}
