import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { InstallerState } from "../src/state";
import { acquireWindowsUpdateLock, offerWindowsDesktopUpdate } from "../src/windows-startup-update";

const state = {
  appRoot: "C:\\CodexDC\\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\\app",
  managedCopy: true,
} as InstallerState;
const latest = "26.1209.2433.0";
const checking = `Checking download availability for Codex Desktop ${latest} (x64)`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "codexdc-msix-test-"));
  const calls: string[] = [];
  let version = "26.1201.5006.0";
  const release = {
    size: 2, sha256: "a".repeat(64),
    sources: [{ label: "Microsoft Store (IPv4)", url: new URL("https://tlu.dl.delivery.mp.microsoft.com/package") }],
  };
  const deps = {
    acquire: async () => async () => { calls.push("release"); },
    installed: () => ({ version, installLocation: "C:\\WindowsApps\\Codex" }),
    latest: async () => latest,
    confirm: async () => { calls.push("confirm"); return true; },
    resolve: async (target: string, arch: string) => {
      assert.equal(target, latest);
      assert.equal(arch, "x64");
      calls.push("resolve");
      return release;
    },
    availableSources: async (offer: typeof release) => {
      assert.equal(offer, release);
      calls.push("probe");
      return release.sources;
    },
    download: async (offer: typeof release, file: string) => {
      assert.deepEqual(offer, release);
      calls.push("download");
      writeFileSync(file, "PK");
    },
    install: async (file: string, target: string, arch: string, sha256: string) => {
      assert.ok(existsSync(file));
      assert.deepEqual([target, arch, sha256], [latest, "x64", release.sha256]);
      calls.push("install");
      version = latest;
      return true;
    },
    isRunning: () => false,
    notice: async (message: string) => { calls.push(`notice:${message}`); },
    log: (message: string) => { calls.push(message); },
  };
  return { root, calls, deps };
}

test("startup checks availability, asks before downloading, then verifies registration and cleans up", async () => {
  const { root, calls, deps } = fixture();
  try {
    assert.equal(await offerWindowsDesktopUpdate(state, deps, root), "C:\\WindowsApps\\Codex\\app");
    assert.deepEqual(calls, [
      checking, "resolve", "probe", "confirm", "download", "install",
      `Windows registered Codex Desktop ${latest}; refreshing the managed copy`, "release",
    ]);
    await offerWindowsDesktopUpdate(state, deps, root);
    assert.equal(calls.filter(call => call === "confirm").length, 1);
  } finally { rmSync(root, { force: true, recursive: true }); }
});

test("declining the offer or cancelling UAC continues startup", async () => {
  const { root, calls, deps } = fixture();
  try {
    const confirm = deps.confirm;
    deps.confirm = async () => false;
    await offerWindowsDesktopUpdate(state, deps, root);
    assert.deepEqual(calls, [checking, "resolve", "probe", "release"]);
    deps.confirm = confirm;
    deps.install = async () => false;
    await offerWindowsDesktopUpdate(state, deps, root);
    assert.equal(calls.at(-2), "Windows desktop update cancelled");
    assert.ok(!calls.some(call => call.startsWith("notice:")));
  } finally { rmSync(root, { force: true, recursive: true }); }
});

test("an advertised build is skipped silently when its package metadata or download is unavailable", async () => {
  const { root, calls, deps } = fixture();
  const olderMirror = { ...state, appRoot: state.appRoot.replace("26.1201.5006.0", "26.1120.6357.0") };
  try {
    const resolve = deps.resolve;
    deps.resolve = async () => { throw new Error("Missing package metadata."); };
    assert.equal(await offerWindowsDesktopUpdate(olderMirror, deps, root), "C:\\WindowsApps\\Codex\\app");
    assert.deepEqual(calls, [checking, "Windows desktop update skipped: Missing package metadata.", "release"]);

    calls.length = 0;
    deps.resolve = resolve;
    deps.availableSources = async () => [];
    assert.equal(await offerWindowsDesktopUpdate(olderMirror, deps, root), "C:\\WindowsApps\\Codex\\app");
    assert.deepEqual(calls, [checking, "resolve", `Codex Desktop ${latest} is advertised, but no source serves the MSIX yet`, "release"]);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { force: true, recursive: true }); }
});

test("an install that does not register the package reports failure and continues startup", async () => {
  const { root, calls, deps } = fixture();
  try {
    deps.install = async () => true;
    await offerWindowsDesktopUpdate(state, deps, root);
    assert.equal(calls.at(-2), `notice:Windows has not registered Codex Desktop ${latest} for this user.`);
  } finally { rmSync(root, { force: true, recursive: true }); }
});

test("startup clears abandoned downloads under the update lock even when already up to date", async () => {
  const { root, deps } = fixture();
  const abandoned = mkdtempSync(join(root, ".desktop-msix-"));
  const empty = mkdtempSync(join(root, ".desktop-msix-"));
  const elsewhere = join(root, "other-downloads");
  const unrelated = join(root, ".desktop-msix-not-staging");
  const link = join(root, ".desktop-msix-Link01");
  try {
    mkdirSync(elsewhere);
    mkdirSync(unrelated);
    symlinkSync(elsewhere, link, process.platform === "win32" ? "junction" : "dir");
    for (const dir of [abandoned, elsewhere, unrelated]) writeFileSync(join(dir, "ChatGPT.msix"), "old");
    deps.acquire = async () => {
      assert.ok(existsSync(abandoned));
      return async () => {};
    };
    deps.latest = async () => "26.1201.5006.0";
    await offerWindowsDesktopUpdate(state, deps, root);
    assert.ok(!existsSync(abandoned));
    assert.ok(!existsSync(empty));
    assert.ok(existsSync(join(link, "ChatGPT.msix")));
    assert.ok(existsSync(join(unrelated, "ChatGPT.msix")));
  } finally { rmSync(root, { force: true, recursive: true }); }
});

test("Windows holds the startup lock until the owning launcher releases it", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "codexdc-msix-lock-"));
  try {
    const release = await acquireWindowsUpdateLock(dir);
    try { await assert.rejects(acquireWindowsUpdateLock(dir), /Another CodexDC startup/); }
    finally { await release(); }
    const releaseAgain = await acquireWindowsUpdateLock(dir);
    await releaseAgain();
  } finally { rmSync(dir, { force: true, recursive: true }); }
});
