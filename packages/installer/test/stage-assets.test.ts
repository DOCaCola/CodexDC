import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stageAssets } from "../src/commands/install";

test("staging the runtime removes files earlier runtimes shipped", () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "codexdc-stage-assets-"));
  try {
    mkdirSync(join(runtimeDir, "native"));
    mkdirSync(join(runtimeDir, "retired", "nested"), { recursive: true });
    writeFileSync(join(runtimeDir, "main.js"), "old main");
    writeFileSync(join(runtimeDir, "retired-module.js"), "");
    writeFileSync(join(runtimeDir, "native", "retired-helper.exe"), "");
    writeFileSync(join(runtimeDir, "retired", "nested", "file.js"), "");

    stageAssets(runtimeDir);

    assert.notEqual(readFileSync(join(runtimeDir, "main.js"), "utf8"), "old main");
    assert.ok(existsSync(join(runtimeDir, "preload.js")));
    assert.ok(!existsSync(join(runtimeDir, "retired-module.js")));
    assert.ok(!existsSync(join(runtimeDir, "native", "retired-helper.exe")));
    assert.ok(!existsSync(join(runtimeDir, "retired")));
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});
