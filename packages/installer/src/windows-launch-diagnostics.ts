import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { userPaths } from "./paths.js";
import { capLogFile } from "./logging.js";
import { waitInLaunchConsole } from "./windows-launch-console.js";

export function logWindowsLaunch(message: string): void {
  const paths = userPaths();
  mkdirSync(paths.logDir, { recursive: true });
  const file = join(paths.logDir, "launch.log");
  capLogFile(file);
  appendFileSync(file, `[${new Date().toISOString()}] [launcher ${process.pid}] ${message}\n`);
}

const diagnostics = {
  log: logWindowsLaunch,
  showError: async (message: string): Promise<void> => {
    console.error(`CodexDC could not start. ${message}\nLog file ${join(userPaths().logDir, "launch.log")}`);
    if (process.env.CODEXDC_LAUNCH_SHORTCUT === "1") await waitInLaunchConsole("Close the launch console");
  },
  reportDisplayFailure: (error: unknown) => console.error("Could not display the CodexDC launch error:", error),
};

/** A shortcut's console disappears on exit; retain errors and show them first. */
export async function withWindowsLaunchDiagnostics(action: () => Promise<void>, deps = diagnostics): Promise<void> {
  try {
    deps.log("Launch requested");
    await action();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try { deps.log(`Launch failed: ${error instanceof Error ? error.stack ?? message : message}`); }
    catch (loggingError) { console.error("Could not save the launch diagnostic:", loggingError); }
    try { await deps.showError(message); }
    catch (displayError) { deps.reportDisplayFailure(displayError); }
    throw error;
  }
}
