import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const source = readFileSync(
  resolve(process.cwd(), "packages/runtime/src/preload/settings-injector.ts"),
  "utf8",
);

test("settings injector coalesces mutation observer work", () => {
  assert.match(source, /new MutationObserver\(scheduleInjection\)/);
  assert.match(source, /if \(state\.injectionFrame !== null\) return;/);
  assert.match(source, /state\.injectionFrame = requestAnimationFrame\(/);
});

test("settings injector uses the same native marker for insertion and placement", () => {
  assert.match(source, /querySelectorAll<HTMLElement>\(SETTINGS_SIDEBAR_SELECTOR\)/);
  assert.match(source, /group\.parentElement\?\.matches\(SETTINGS_SIDEBAR_SELECTOR\)/);
  assert.match(source, /outer\.matches\(SETTINGS_SIDEBAR_SELECTOR\)/);
});
