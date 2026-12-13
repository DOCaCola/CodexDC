import assert from "node:assert/strict";
import test from "node:test";
import { markProductModeTrigger, patchRendererScript } from "../src/renderer-scripts";

const productSwitch = [
  'let title=i.formatMessage({id:"sidebarElectron.productMode.trigger",defaultMessage:"Switch mode, current mode: {mode}"},{mode:a});',
  'jsx(Button,{"aria-describedby":d,"aria-label":other,color:"secondary",variant:"ghost",pill:!1,size:"lg"});',
  'jsx(Button,{"aria-describedby":d,"aria-label":title,color:"secondary",variant:"ghost",pill:!1,size:"lg"});',
].join("");

test("renderer marks the control using the product mode message without altering its accessible label", () => {
  const patched = markProductModeTrigger(productSwitch);
  assert.ok(patched);
  assert.match(patched, /"data-codexdc-product-mode-trigger":!0,"aria-describedby":d,"aria-label":title/);
  assert.equal(patched.match(/data-codexdc-product-mode-trigger/g)?.length, 1);
});

test("renderer warns and preserves the script when the product switch is ambiguous", () => {
  const warnings: string[] = [];
  const ambiguous = productSwitch + productSwitch;
  assert.equal(patchRendererScript("/assets/menu.js", ambiguous, warning => warnings.push(warning)), ambiguous);
  assert.deepEqual(warnings, ["Product mode trigger patch no longer matches /assets/menu.js"]);
});
