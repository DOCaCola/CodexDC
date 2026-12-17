import assert from "node:assert/strict";
import test from "node:test";
import { markProductModeTrigger, markSidebarFooterControls, patchRendererScript } from "../src/renderer-scripts";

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

const sidebarFooter = [
  'let{alignTrailingWithRows:a,compact:c,leading:p,showProfileDivider:d,trailing:y}=e;',
  'let row=(0,r.jsx)("div",{className:p,children:d});',
  'let style=cn("flex items-center empty:hidden",c?"flex-col":"gap-1");',
  'let controls=(0,r.jsx)("div",{className:style,children:y});',
].join("");

test("the sidebar footer hook marks only the horizontal group that contains Usage", () => {
  const patched = markSidebarFooterControls(sidebarFooter);
  assert.ok(patched);
  assert.match(patched, /"data-codexdc-sidebar-footer-controls":a&&!c\?!0:void 0,className:style,children:y/);
  assert.equal(patched.match(/data-codexdc-sidebar-footer-controls/g)?.length, 1);
});

test("the Desktop footer without a compact mode marks the Usage group regardless of spacing", () => {
  const source = [
    'function footer(e){let{alignTrailingWithRows:u,leading:h,showProfileDivider:p,trailing:f}=e;',
    'let a=cn("flex items-center gap-1 empty:hidden",{"pe-row-x":u});',
    'return (0,r.jsx)("div",{className:a,children:f})}',
    'function other(f){return (0,r.jsx)("div",{className:a,children:f})}',
  ].join("");
  const patched = patchRendererScript("/assets/sidebar.js", source, assert.fail);
  assert.equal(patched, source.replace("className:a", '"data-codexdc-sidebar-footer-controls":u?!0:void 0,className:a'));
});

test("footer changes warn even when the previous class list is gone", () => {
  const warnings: string[] = [];
  const source = 'function footer(e){let{alignTrailingWithRows:u,leading:h,showProfileDivider:p,trailing:f}=e;return f}';
  assert.equal(patchRendererScript("/sidebar.js", source, warning => warnings.push(warning)), source);
  assert.deepEqual(warnings, ["Sidebar footer controls patch no longer matches /sidebar.js"]);
});

test("the renderer preserves an ambiguous footer and still marks the product switch", () => {
  const warnings: string[] = [];
  const source = sidebarFooter + sidebarFooter + productSwitch;
  const patched = patchRendererScript("/assets/sidebar.js", source, warning => warnings.push(warning));
  assert.ok(patched.includes("data-codexdc-product-mode-trigger"));
  assert.ok(patched.startsWith(sidebarFooter + sidebarFooter));
  assert.deepEqual(warnings, ["Sidebar footer controls patch no longer matches /assets/sidebar.js"]);
});
