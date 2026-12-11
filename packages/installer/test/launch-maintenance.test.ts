import assert from "node:assert/strict";
import test from "node:test";
import { maintainBeforeLaunch } from "../src/launch-maintenance";
import { UpdateRecoveryError, type UpdatedPackage } from "../src/package-update";
import type { InstallerState } from "../src/state";
import { CODEXDC_VERSION } from "../src/version";

function fixture() {
  const calls: string[] = [];
  const state = { appRoot: "/managed", version: CODEXDC_VERSION } as InstallerState;
  const services = {
    readInstall: () => state,
    isRunning: () => false,
    update: async (): Promise<UpdatedPackage | undefined> => { calls.push("update"); return undefined; },
    updateDesktop: async (): Promise<string | undefined> => { calls.push("desktop"); return undefined; },
    repair: async (force: boolean) => { calls.push(`repair:${force}`); },
    removeUnusedCopies: () => { calls.push("cleanup"); },
    updateBackend: async () => { calls.push("backend"); },
    needsRepair: (state: InstallerState) => state.version !== CODEXDC_VERSION,
    log: (message: string) => { calls.push(`log:${message}`); },
    report: (error: unknown) => { calls.push(`report:${String(error)}`); },
  };
  return { calls, state, services };
}

test("launch checks for updates before refreshing the managed desktop", async () => {
  const f = fixture();
  await maintainBeforeLaunch(true, f.services);
  assert.deepEqual(f.calls, ["update", "desktop", "repair:false", "cleanup", "backend"]);
});

test("opening an already-running desktop does not update or repair it", async () => {
  const f = fixture();
  f.services.isRunning = () => true;
  await maintainBeforeLaunch(true, f.services);
  assert.deepEqual(f.calls, ["log:CodexDC is already running; skipping update and repair checks."]);
});

test("changed startup assets force a repair even when the version number is unchanged", async () => {
  const f = fixture();
  f.services.needsRepair = () => true;
  await maintainBeforeLaunch(false, f.services);
  assert.deepEqual(f.calls, ["desktop", "repair:true", "cleanup", "backend"]);
});

test("successful update hands launch to the new package without repairing through the old package", async () => {
  const f = fixture();
  const next = { root: "/new-package", node: "/new-package/node/node" };
  f.services.update = async () => next;
  assert.deepEqual(await maintainBeforeLaunch(true, f.services), next);
  assert.deepEqual(f.calls, []);
});

test("the new package completes launch without checking for another update", async () => {
  const f = fixture();
  f.state.version = "0.0.1";
  await maintainBeforeLaunch(false, f.services);
  assert.deepEqual(f.calls, ["desktop", "repair:true", "cleanup", "backend"]);
});

test("download failure is reported and still allows the installed copy to be prepared", async () => {
  const f = fixture();
  f.services.update = async () => { throw new Error("offline"); };
  await maintainBeforeLaunch(true, f.services);
  assert.deepEqual(f.calls, ["report:Error: offline", "desktop", "repair:false", "cleanup", "backend"]);
});

test("failed repair leaves update copies for a later launch", async () => {
  const f = fixture();
  f.services.repair = async () => { throw new Error("repair failed"); };
  await assert.rejects(maintainBeforeLaunch(false, f.services), /repair failed/);
  assert.deepEqual(f.calls, ["desktop"]);
});

test("failed recovery stops launch instead of opening an uncertain installation", async () => {
  const f = fixture();
  f.services.update = async () => { throw new UpdateRecoveryError("needs repair"); };
  await assert.rejects(maintainBeforeLaunch(true, f.services), /needs repair/);
  assert.deepEqual(f.calls, []);
});
