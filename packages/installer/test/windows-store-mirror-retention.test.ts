import assert from "node:assert/strict";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  pruneWindowsStoreMirrors,
  removeWindowsStoreMirror,
} from "../src/windows-store-mirror-retention";

test("Store mirror retention keeps only the active mirror", () => {
  const root = mkdtempSync(join(tmpdir(), "codexpp-store-retention-"));
  try {
    const storeRoot = join(root, "codex-dc", "store-apps");
    const oldest = createMirror(storeRoot, "OpenAI.Codex_26.707.3748.0_x64__publisher");
    const previous = createMirror(storeRoot, "OpenAI.Codex_26.715.8383.0_x64__publisher");
    const active = createMirror(storeRoot, "OpenAI.Codex_26.715.9079.0_x64__publisher");
    mkdirSync(join(storeRoot, "custom-data"));

    const result = pruneWindowsStoreMirrors(active);

    assert.deepEqual(result.removed.sort(), [dirname(oldest), dirname(previous)]);
    assert.equal(existsSync(oldest), false);
    assert.equal(existsSync(previous), false);
    assert.equal(existsSync(active), true);
    assert.equal(existsSync(join(storeRoot, "custom-data")), true);
    assert.equal(existsSync(join(storeRoot, ".removing")), false);
    assert.deepEqual(result.failed, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Store mirror retention preserves an explicitly active older mirror", () => {
  const root = mkdtempSync(join(tmpdir(), "codexpp-store-retention-"));
  try {
    const storeRoot = join(root, "codex-dc", "store-apps");
    const active = createMirror(storeRoot, "OpenAI.Codex_26.707.3748.0_x64__publisher");
    const newest = createMirror(storeRoot, "OpenAI.Codex_26.715.9079.0_x64__publisher");

    const result = pruneWindowsStoreMirrors(active);

    assert.equal(existsSync(active), true);
    assert.equal(existsSync(newest), false);
    assert.deepEqual(result.removed, [dirname(newest)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Store mirror retention keeps a mirror whose files are open", { skip: process.platform !== "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "codexpp-store-retention-"));
  try {
    const storeRoot = join(root, "codex-dc", "store-apps");
    const inUse = createMirror(storeRoot, "OpenAI.Codex_26.715.8383.0_x64__publisher");
    const active = createMirror(storeRoot, "OpenAI.Codex_26.715.9079.0_x64__publisher");
    const handle = openSync(join(inUse, "resources", "app.asar"), "r");
    let result;
    try {
      result = pruneWindowsStoreMirrors(active);
      assert.equal(existsSync(join(inUse, "resources", "app.asar")), true);
    } finally {
      closeSync(handle);
    }

    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.failed.map((failure) => failure.path), [dirname(inUse)]);
    assert.deepEqual(pruneWindowsStoreMirrors(active).removed, [dirname(inUse)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Store mirror retention finishes removals left by an earlier cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "codexpp-store-retention-"));
  try {
    const storeRoot = join(root, "codex-dc", "store-apps");
    const active = createMirror(storeRoot, "OpenAI.Codex_26.715.9079.0_x64__publisher");
    createMirror(join(storeRoot, ".removing"), "OpenAI.Codex_26.715.8383.0_x64__publisher-leftover");

    const result = pruneWindowsStoreMirrors(active);

    assert.deepEqual(result, { storeRoot, removed: [], failed: [] });
    assert.equal(existsSync(join(storeRoot, ".removing")), false);
    assert.equal(existsSync(active), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Store mirror retention ignores paths outside the managed Store root", () => {
  const root = mkdtempSync(join(tmpdir(), "codexpp-store-retention-"));
  try {
    const appRoot = join(root, "OpenAI.Codex_26.715.9079.0_x64__publisher", "app");
    mkdirSync(appRoot, { recursive: true });

    assert.deepEqual(pruneWindowsStoreMirrors(appRoot), {
      storeRoot: null,
      removed: [],
      failed: [],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed Store mirror cleanup removes only the managed package root", () => {
  const root = mkdtempSync(join(tmpdir(), "codexpp-store-retention-"));
  try {
    const storeRoot = join(root, "codex-dc", "store-apps");
    const appRoot = createMirror(
      storeRoot,
      "OpenAI.Codex_26.818.3698.0_x64__publisher",
    );

    const result = removeWindowsStoreMirror(appRoot);

    assert.equal(result.removed, true);
    assert.equal(result.error, null);
    assert.equal(existsSync(appRoot), false);
    assert.equal(existsSync(storeRoot), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed Store mirror cleanup ignores paths outside the managed root", () => {
  const root = mkdtempSync(join(tmpdir(), "codexpp-store-retention-"));
  try {
    const appRoot = join(
      root,
      "OpenAI.Codex_26.818.3698.0_x64__publisher",
      "app",
    );
    mkdirSync(appRoot, { recursive: true });

    assert.deepEqual(removeWindowsStoreMirror(appRoot), {
      packageRoot: null,
      removed: false,
      error: null,
    });
    assert.equal(existsSync(appRoot), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function createMirror(storeRoot: string, packageName: string): string {
  const appRoot = join(storeRoot, packageName, "app");
  const resources = join(appRoot, "resources");
  mkdirSync(resources, { recursive: true });
  writeFileSync(join(resources, "app.asar"), "");
  return appRoot;
}
