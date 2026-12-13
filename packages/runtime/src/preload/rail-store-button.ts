/**
 * Shows a Tweak Store button beside the usage gauge in Codex's sidebar footer
 * while installed tweaks have approved updates. Clicking it opens the Tweak
 * Store in Settings.
 */

import { openTweakStore, tweakStore } from "./settings-injector";

const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const FOOTER_CONTROLS = "[data-codexdc-sidebar-footer-controls]";

let button: HTMLButtonElement | null = null;
let badge: HTMLSpanElement | null = null;
let count = 0;
let frame: number | null = null;

export function installRailStoreButton(): void {
  if (button) return;
  button = document.createElement("button");
  button.type = "button";
  button.dataset.codexppRailStore = "true";
  button.className = "relative inline-flex size-9 shrink-0 items-center justify-center rounded-full " +
    "hover:bg-secondary-ghost-hover focus-visible:outline-2 focus-visible:outline-offset-2";
  button.style.color = "var(--color-text-info)";
  button.innerHTML = storeIconSvg();
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    void openTweakStore();
  });
  badge = document.createElement("span");
  badge.className = "tabular-nums";
  badge.style.cssText =
    "position:absolute;top:1px;inset-inline-end:1px;min-width:16px;height:16px;padding:0 4px;" +
    "border-radius:9999px;background:var(--color-background-info-solid);color:var(--color-text-info-solid);" +
    "font-size:10px;font-weight:600;line-height:16px;text-align:center;pointer-events:none;";
  badge.setAttribute("aria-hidden", "true");
  button.append(badge);

  tweakStore.subscribe((next) => {
    count = next ?? 0;
    sync();
  });
  new MutationObserver(scheduleSync).observe(document.documentElement, { childList: true, subtree: true });
  const refresh = () => tweakStore.load(true).catch(() => {
    // The main process logs catalog failures; the button stays hidden meanwhile.
  });
  void refresh();
  setInterval(refresh, REFRESH_INTERVAL_MS);
}

function scheduleSync(): void {
  if (frame !== null) return;
  frame = requestAnimationFrame(() => {
    frame = null;
    sync();
  });
}

function sync(): void {
  if (!button || !badge) return;
  const footer = document.querySelector<HTMLElement>(FOOTER_CONTROLS);
  if (count <= 0 || !footer) {
    button.remove();
    return;
  }
  const label = count === 1 ? "1 tweak update available" : count + " tweak updates available";
  if (button.getAttribute("aria-label") !== label) {
    button.setAttribute("aria-label", label);
    button.title = label + " · Open Tweak Store";
    badge.textContent = String(count);
  }
  // Stock renders Usage first in this group and any desktop update after it.
  if (footer.firstElementChild !== button) footer.prepend(button);
}

function storeIconSvg(): string {
  return (
    '<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
    '<path d="M4 8.2 5.1 4.5A1.5 1.5 0 0 1 6.55 3.4h6.9a1.5 1.5 0 0 1 1.45 1.1L16 8.2" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>' +
    '<path d="M4.5 8h11v7.5A1.5 1.5 0 0 1 14 17H6a1.5 1.5 0 0 1-1.5-1.5V8Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>' +
    '<path d="M7.5 8v1a2.5 2.5 0 0 0 5 0V8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
    "</svg>"
  );
}
