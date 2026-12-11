import assert from "node:assert/strict";
import test from "node:test";
import { findSettingsContentPanel } from "../src/preload/settings-content";

test("settings uses the visible native outlet next to its sidebar", () => {
  const frame = {
    querySelectorAll(selector: string) {
      assert.equal(selector, "[data-settings-panel]");
      return [nested, inactive, hidden, active];
    },
  };
  const inactivePage = {};
  const otherFrame = {};
  const closest = (owner: object, inactive = false) => (selector: string) => {
    if (selector === "[data-app-shell-frame]") return owner;
    assert.equal(selector, '[data-app-shell-active-page="false"]');
    return inactive ? inactivePage : null;
  };
  const nested = { closest: closest(otherFrame) };
  const inactive = { closest: closest(frame, true) };
  const hidden = { closest: closest(frame) };
  const active = { closest: closest(frame) };
  const sidebar = { closest: closest(frame) } as unknown as HTMLElement;

  assert.equal(findSettingsContentPanel(sidebar, panel => panel !== (hidden as unknown as HTMLElement)), active);
  assert.equal(findSettingsContentPanel(sidebar, () => false), null);
});
