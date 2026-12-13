export const SETTINGS_SIDEBAR_SELECTOR = "nav [data-settings-nav-scroll-container]";

/** Match the stock navigation outlet across languages and filtered results. */
export function hasSettingsNavMarker(list: HTMLElement): boolean {
  return list.matches(SETTINGS_SIDEBAR_SELECTOR) &&
    !list.closest('[data-app-shell-active-page="false"]');
}

/** Resolve the native Settings outlet in the same shell as its sidebar. */
export function findSettingsContentPanel(
  sidebar: HTMLElement,
  isVisible: (panel: HTMLElement) => boolean,
): HTMLElement | null {
  const frame = sidebar.closest("[data-app-shell-frame]");
  if (!frame) return null;

  for (const panel of Array.from(frame.querySelectorAll<HTMLElement>("[data-settings-panel]"))) {
    if (panel.closest("[data-app-shell-frame]") === frame &&
        !panel.closest('[data-app-shell-active-page="false"]') && isVisible(panel)) {
      return panel;
    }
  }
  return null;
}
