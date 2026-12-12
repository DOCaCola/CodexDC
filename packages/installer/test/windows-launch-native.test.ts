import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import test from "node:test";
import type { DesktopProcess } from "../src/windows-launch-guard.js";

const script = resolve("packages/installer/assets/windows-launch-guard.ps1");
const invoke = (action: string, targets?: DesktopProcess[]) => execFileSync("powershell.exe", [
  "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", script, action,
], {
  encoding: "utf8", windowsHide: true, timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, CODEXDC_LAUNCH_TARGETS: JSON.stringify(targets) },
});

test("native inspection reports the launcher and a disposable app-server's token elevation", {
  skip: process.platform !== "win32",
}, async () => {
  const backend = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "--", "app-server"], {
    windowsHide: true, stdio: "ignore",
  });
  try {
    await once(backend, "spawn");
    const snapshot = JSON.parse(invoke("inspect"));
    const cli = snapshot.processes.find((row: DesktopProcess) => row.pid === backend.pid);
    assert.ok(cli);
    assert.equal(typeof snapshot.launcherElevated, "boolean");
    assert.equal(cli.elevated, snapshot.launcherElevated, "both child processes inherit the test runner's token");
    const principal = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"
    ], { encoding: "utf8", timeout: 10_000 }).trim();
    assert.equal(snapshot.launcherElevated, principal === "True");
  } finally {
    const exited = once(backend, "exit");
    backend.kill();
    await exited;
  }
});

test("native kill revalidates identity and stops only the confirmed disposable process tree", { skip: process.platform !== "win32" }, async () => {
  const parent = spawn(process.execPath, ["-e", `
    const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    const daemon=spawn(process.execPath,['-e','setInterval(()=>{},1000)','--','--managed-daemon'],{stdio:'ignore',detached:true});
    console.log(JSON.stringify({child:child.pid,daemon:daemon.pid}));
    setInterval(()=>{},1000);
  `], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let childPid: number | undefined, daemonPid: number | undefined;
  try {
    const [chunk] = await once(parent.stdout!, "data");
    ({ child: childPid, daemon: daemonPid } = JSON.parse(chunk.toString()));
    const snapshot = JSON.parse(invoke("inspect"));
    assert.equal(typeof snapshot.launcherElevated, "boolean");
    const rows = snapshot.processes as DesktopProcess[];
    const target = rows.find(row => row.pid === parent.pid)!;
    assert.ok(target);
    // A recycled or changed PID must not inherit the user's confirmation.
    assert.throws(() => invoke("kill", [{ ...target, startedAt: "2000-01-01T00:00:00Z" }]), /instance changed/);
    assert.doesNotThrow(() => process.kill(parent.pid!, 0));
    const exited = once(parent, "exit");
    invoke("kill", [target]);
    await exited;
    assert.throws(() => process.kill(childPid!, 0));
    assert.doesNotThrow(() => process.kill(daemonPid!, 0), "shared daemon branch must survive");
  } finally {
    for (const pid of [parent.pid, childPid, daemonPid]) {
      if (pid) try { process.kill(pid); } catch { /* Disposable process already exited. */ }
    }
  }
});
