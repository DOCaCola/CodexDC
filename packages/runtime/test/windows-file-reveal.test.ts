import assert from "node:assert/strict";
import test from "node:test";
import {
  directoryOpusRevealHandler,
  installWindowsFileRevealOverride,
  resolveDirectoryOpusRuntime,
  type FileManagerRevealHandler,
} from "../src/windows-file-reveal";

const DOPUSRT = "C:\\Program Files\\GPSoftware\\Directory Opus\\dopusrt.exe";

function recordingShell() {
  const stock = { shown: [] as string[], opened: [] as string[] };
  const shell = {
    showItemInFolder(path: string) {
      stock.shown.push(path);
    },
    async openPath(path: string) {
      stock.opened.push(path);
      return "stock-result";
    },
  };
  return { shell, stock };
}

test("resolveDirectoryOpusRuntime finds the standard 64-bit install", () => {
  assert.equal(
    resolveDirectoryOpusRuntime(
      { ProgramW6432: "C:\\Program Files" },
      (path) => path === DOPUSRT,
    ),
    DOPUSRT,
  );
});

test("showItemInFolder passes the resolved path to the first handler that takes it", () => {
  const { shell, stock } = recordingShell();
  const calls: string[] = [];
  const declining: FileManagerRevealHandler = (path, isDirectory) => {
    calls.push(`declining ${path} ${isDirectory}`);
    return false;
  };
  const taking: FileManagerRevealHandler = (path, isDirectory) => {
    calls.push(`taking ${path} ${isDirectory}`);
    return true;
  };
  const unreached: FileManagerRevealHandler = () => {
    calls.push("unreached");
    return true;
  };
  installWindowsFileRevealOverride({
    shell,
    handlers: [declining, taking, unreached],
    pathStat: () => ({ isDirectory: () => false }),
  });

  shell.showItemInFolder("C:\\tmp\\..\\tmp\\image.png");

  assert.deepEqual(calls, [
    "declining C:\\tmp\\image.png false",
    "taking C:\\tmp\\image.png false",
  ]);
  assert.deepEqual(stock.shown, []);
});

test("showItemInFolder keeps Electron's behavior when no handler takes the path", () => {
  const { shell, stock } = recordingShell();
  installWindowsFileRevealOverride({
    shell,
    handlers: [() => false],
    pathStat: () => ({ isDirectory: () => false }),
  });

  shell.showItemInFolder("C:\\tmp\\image.png");

  assert.deepEqual(stock.shown, ["C:\\tmp\\image.png"]);
});

test("showItemInFolder logs a failed stat and keeps Electron's behavior", () => {
  const { shell, stock } = recordingShell();
  const warnings: string[] = [];
  installWindowsFileRevealOverride({
    shell,
    handlers: [() => true],
    pathStat: () => {
      throw new Error("ENOENT");
    },
    logWarning: (message) => warnings.push(message),
  });

  shell.showItemInFolder("C:\\tmp\\missing.png");

  assert.deepEqual(warnings, ["File reveal failed for C:\\tmp\\missing.png"]);
  assert.deepEqual(stock.shown, ["C:\\tmp\\missing.png"]);
});

test("openPath hands directories to the handlers", async () => {
  const { shell, stock } = recordingShell();
  const revealed: Array<[string, boolean]> = [];
  installWindowsFileRevealOverride({
    shell,
    handlers: [(path, isDirectory) => {
      revealed.push([path, isDirectory]);
      return true;
    }],
    pathStat: () => ({ isDirectory: () => true }),
  });

  const result = await shell.openPath("C:\\tmp");

  assert.equal(result, "");
  assert.deepEqual(revealed, [["C:\\tmp", true]]);
  assert.deepEqual(stock.opened, []);
});

test("openPath keeps Electron's behavior for files and unhandled directories", async () => {
  for (const isDirectory of [false, true]) {
    const { shell, stock } = recordingShell();
    let handlerCalls = 0;
    installWindowsFileRevealOverride({
      shell,
      handlers: [() => {
        handlerCalls += 1;
        return false;
      }],
      pathStat: () => ({ isDirectory: () => isDirectory }),
    });

    const result = await shell.openPath("C:\\tmp\\entry");

    assert.equal(result, "stock-result");
    assert.deepEqual(stock.opened, ["C:\\tmp\\entry"]);
    assert.equal(handlerCalls, isDirectory ? 1 : 0);
  }
});

test("Directory Opus handler selects files and opens directories", () => {
  const launches: Array<{ executable: string; args: string[] }> = [];
  let unrefCalls = 0;
  const handler = directoryOpusRevealHandler({
    runtime: DOPUSRT,
    spawn: (executable, args) => {
      launches.push({ executable, args });
      return { unref: () => { unrefCalls += 1; } };
    },
  });

  assert.equal(handler("C:\\tmp\\image.png", false), true);
  assert.equal(handler("C:\\tmp", true), true);

  assert.deepEqual(launches, [
    { executable: DOPUSRT, args: ["/acmd", "Go", "C:\\tmp\\image.png", "OPENCONTAINER", "TOFRONT"] },
    { executable: DOPUSRT, args: ["/acmd", "Go", "C:\\tmp", "TOFRONT"] },
  ]);
  assert.equal(unrefCalls, 2);
});
