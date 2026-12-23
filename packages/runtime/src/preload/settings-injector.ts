/**
 * Adds Codex-DC pages to the native Settings navigation's scrolling list.
 * Controls reuse the desktop's theme and utility classes. Selecting one of
 * our pages temporarily hides the routed native content; native navigation
 * restores it.
 */

import { ipcRenderer } from "electron";
import { renderBackendSettings } from "./backend-settings";
import { renderWebAccessSettings } from "./web-access-settings";
import { findSettingsContentPanel, hasSettingsNavMarker, SETTINGS_SIDEBAR_SELECTOR } from "./settings-content";
import { settingsSearchQuery, syncSettingsGroups, type SettingsNavGroup } from "./settings-sidebar-order";
import {
  metadataBadgeClass,
  settingsActionsClass,
  settingsDescriptionClass,
  settingsInputClass,
  settingsLabelClass,
  settingsRow,
  settingsRowClass,
  settingsSelectClass,
  settingsSwitch,
  stockButton,
  stockButtonClass,
} from "./stock-settings-controls";
import type {
  SettingsSection,
  SettingsPage,
  SettingsHandle,
  TweakManifest,
} from "@codexdc/sdk";
import {
  buildTweakPublishIssueUrl,
  type TweakStorePublishSubmission,
} from "../tweak-store";
import {
  canUpdateFromStore,
  createTweakStoreClient,
  describeStoreUpdateCheck,
  hasStoreUpdate,
  orderStoreEntries,
  type TweakStoreEntryView,
  type TweakStoreRegistryView,
} from "./tweak-store-client";

const CODEXDC_RELEASES_URL = "https://github.com/DOCaCola/CodexDC/releases";

/** The live Tweak Store catalog shared with the navigation rail. */
export const tweakStore = createTweakStoreClient(() => ipcRenderer.invoke("codexpp:get-tweak-store"));

// Mirrors the runtime's main-side ListedTweak shape (kept in sync manually).
interface ListedTweak {
  manifest: TweakManifest;
  entry: string;
  dir: string;
  entryExists: boolean;
  enabled: boolean;
  update: TweakUpdateCheck | null;
}

interface TweakUpdateCheck {
  checkedAt: string;
  repo: string;
  currentVersion: string;
  latestVersion: string | null;
  latestTag: string | null;
  releaseUrl: string | null;
  updateAvailable: boolean;
  error?: string;
}

interface CodexPlusPlusConfig {
  version: string;
  platform: NodeJS.Platform;
  directoryOpus: boolean;
  windowsContextMenu: boolean;
  autoUpdate: boolean;
  updateChannel: SelfUpdateChannel;
  updateRepo: string;
  updateRef: string;
  updateCheck: CodexPlusPlusUpdateCheck | null;
  selfUpdate: SelfUpdateState | null;
  installationSource: InstallationSource;
}

interface CodexPlusPlusUpdateCheck {
  checkedAt: string;
  currentVersion: string;
  latestVersion: string | null;
  releaseUrl: string | null;
  releaseNotes: string | null;
  updateAvailable: boolean;
  error?: string;
}

type SelfUpdateChannel = "stable" | "prerelease" | "custom";
type SelfUpdateStatus = "checking" | "up-to-date" | "updated" | "failed" | "disabled";

interface SelfUpdateState {
  checkedAt: string;
  completedAt?: string;
  status: SelfUpdateStatus;
  currentVersion: string;
  latestVersion: string | null;
  targetRef: string | null;
  releaseUrl: string | null;
  repo: string;
  channel: SelfUpdateChannel;
  sourceRoot: string;
  installationSource?: InstallationSource;
  error?: string;
}

interface InstallationSource {
  kind: "github-source" | "homebrew" | "local-dev" | "source-archive" | "unknown";
  label: string;
  detail: string;
}

/**
 * A tweak-registered page. We carry the owning tweak's manifest so we can
 * resolve relative iconUrls and show authorship in the page header.
 */
interface RegisteredPage {
  /** Fully-qualified id: `<tweakId>:<pageId>`. */
  id: string;
  tweakId: string;
  manifest: TweakManifest;
  page: SettingsPage;
  /** Per-page DOM teardown returned by `page.render`, if any. */
  teardown?: (() => void) | null;
  /** The injected sidebar button (so we can update its active state). */
  navButton?: HTMLButtonElement | null;
}

/** What page is currently selected in our injected nav. */
type ActivePage =
  | { kind: "config" }
  | { kind: "store" }
  | { kind: "tweaks" }
  | { kind: "web-access" }
  | { kind: "registered"; id: string };

interface InjectorState {
  sections: Map<string, SettingsSection>;
  pages: Map<string, RegisteredPage>;
  listedTweaks: ListedTweak[];
  /** Our "Codex-DC" nav group (Config/Tweaks). */
  navGroup: HTMLElement | null;
  navButtons: {
    config: HTMLButtonElement;
    tweaks: HTMLButtonElement;
    store: HTMLButtonElement;
    "web-access": HTMLButtonElement;
  } | null;
  /** Sidebar update pill shown only when GitHub has a newer Codex-DC release. */
  codexPlusPlusUpdateButton: HTMLButtonElement | null;
  /** Our "Tweaks" nav group (per-tweak pages). Created lazily. */
  pagesGroup: HTMLElement | null;
  pagesGroupKey: string | null;
  panelHost: HTMLElement | null;
  observer: MutationObserver | null;
  injectionFrame: number | null;
  fingerprint: string | null;
  sidebarDumped: boolean;
  activePage: ActivePage | null;
  /** Page to open once Settings shows its sidebar and content. */
  pendingPage: ActivePage | null;
  sidebarRoot: HTMLElement | null;
  sidebarRestoreHandler: ((e: Event) => void) | null;
  settingsSurfaceVisible: boolean;
  settingsSurfaceHideTimer: ReturnType<typeof setTimeout> | null;
  /** The open options dialog, re-rendered when its tweak's sections change. */
  optionsDialog: TweakOptionsDialog | null;
}

interface TweakOptionsDialog {
  tweakId: string;
  dialog: HTMLDialogElement;
  content: HTMLElement;
  teardowns: (() => void)[];
}

const NAV_GROUP_TITLE = "Codex-DC";
const PAGES_GROUP_TITLE = "Tweaks";

const state: InjectorState = {
  sections: new Map(),
  pages: new Map(),
  listedTweaks: [],
  navGroup: null,
  navButtons: null,
  codexPlusPlusUpdateButton: null,
  pagesGroup: null,
  pagesGroupKey: null,
  panelHost: null,
  observer: null,
  injectionFrame: null,
  fingerprint: null,
  sidebarDumped: false,
  activePage: null,
  pendingPage: null,
  sidebarRoot: null,
  sidebarRestoreHandler: null,
  settingsSurfaceVisible: false,
  settingsSurfaceHideTimer: null,
  optionsDialog: null,
};

function plog(msg: string, extra?: unknown): void {
  ipcRenderer.send(
    "codexpp:preload-log",
    "info",
    `[settings-injector] ${msg}${extra === undefined ? "" : " " + safeStringify(extra)}`,
  );
}
function safeStringify(v: unknown): string {
  try {
    return typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    return String(v);
  }
}

// ───────────────────────────────────────────────────────────── public API ──

export function startSettingsInjector(): void {
  if (state.observer) return;

  tweakStore.subscribe(updateStoreUpdateBadge);
  const obs = new MutationObserver(scheduleInjection);
  obs.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributeFilter: ["data-app-shell-active-page", "data-settings-nav-scroll-container"],
  });
  state.observer = obs;
  // Two queries can share the same native results, which leaves the observer
  // with nothing to report.
  document.addEventListener("input", (e) => {
    if ((e.target as HTMLElement).id === "settings-search") scheduleInjection();
  });

  window.addEventListener("popstate", onNav);
  window.addEventListener("hashchange", onNav);
  for (const m of ["pushState", "replaceState"] as const) {
    const orig = history[m];
    history[m] = function (this: History, ...args: Parameters<typeof orig>) {
      const r = orig.apply(this, args);
      window.dispatchEvent(new Event(`codexpp-${m}`));
      return r;
    } as typeof orig;
    window.addEventListener(`codexpp-${m}`, onNav);
  }

  tryInject();
  maybeDumpDom();
  let ticks = 0;
  const interval = setInterval(() => {
    ticks++;
    tryInject();
    maybeDumpDom();
    if (ticks > 60) clearInterval(interval);
  }, 500);
}

function scheduleInjection(): void {
  if (state.injectionFrame !== null) return;
  state.injectionFrame = requestAnimationFrame(() => {
    state.injectionFrame = null;
    tryInject();
    maybeDumpDom();
  });
}

function onNav(): void {
  state.fingerprint = null;
  tryInject();
  maybeDumpDom();
}

/** Opens Codex's Settings and shows the Tweak Store once Settings has mounted. */
export async function openTweakStore(): Promise<void> {
  state.pendingPage = { kind: "store" };
  await ipcRenderer.invoke("codexpp:open-settings");
  scheduleInjection();
}

export function registerSection(section: SettingsSection): SettingsHandle {
  state.sections.set(section.id, section);
  if (state.activePage?.kind === "tweaks") rerender();
  renderOpenTweakOptions();
  return {
    unregister: () => {
      state.sections.delete(section.id);
      if (state.activePage?.kind === "tweaks") rerender();
      renderOpenTweakOptions();
    },
  };
}

export function clearSections(): void {
  state.sections.clear();
  renderOpenTweakOptions();
  // Drop registered pages too — they're owned by tweaks that just got
  // torn down by the host. Run any teardowns before forgetting them.
  for (const p of state.pages.values()) {
    try {
      p.teardown?.();
    } catch (e) {
      plog("page teardown failed", { id: p.id, err: String(e) });
    }
  }
  state.pages.clear();
  syncPagesGroup();
  // If we were on a registered page that no longer exists, fall back to
  // restoring Codex's view.
  if (
    state.activePage?.kind === "registered" &&
    !state.pages.has(state.activePage.id)
  ) {
    restoreCodexView();
  } else if (state.activePage?.kind === "tweaks") {
    rerender();
  }
}

/**
 * Register a tweak-owned settings page. The runtime injects a sidebar entry
 * under a "TWEAKS" group header (which appears only when at least one page
 * is registered) and routes clicks to the page's `render(root)`.
 */
export function registerPage(
  tweakId: string,
  manifest: TweakManifest,
  page: SettingsPage,
): SettingsHandle {
  const id = page.id; // already namespaced by tweak-host as `${tweakId}:${page.id}`
  const entry: RegisteredPage = { id, tweakId, manifest, page };
  state.pages.set(id, entry);
  plog("registerPage", { id, title: page.title, tweakId });
  syncPagesGroup();
  // If the user was already on this page (hot reload), re-mount its body.
  if (state.activePage?.kind === "registered" && state.activePage.id === id) {
    rerender();
  }
  return {
    unregister: () => {
      const e = state.pages.get(id);
      if (!e) return;
      try {
        e.teardown?.();
      } catch {}
      state.pages.delete(id);
      syncPagesGroup();
      if (state.activePage?.kind === "registered" && state.activePage.id === id) {
        restoreCodexView();
      }
    },
  };
}

/** Called by the tweak host after fetching the tweak list from main. */
export function setListedTweaks(list: ListedTweak[]): void {
  state.listedTweaks = list;
  const open = state.optionsDialog;
  if (open && !list.some((t) => t.manifest.id === open.tweakId)) open.dialog.close();
  if (state.activePage?.kind === "tweaks") rerender();
}

// ───────────────────────────────────────────────────────────── injection ──

function tryInject(): void {
  if (!injectSettingsNav() || !state.pendingPage) return;
  if (activatePage(state.pendingPage)) state.pendingPage = null;
}

/** Returns whether the Settings sidebar is present and carries our navigation. */
function injectSettingsNav(): boolean {
  removeMisplacedSettingsGroups();

  const itemsGroup = findSidebarItemsGroup();
  if (!itemsGroup) {
    scheduleSettingsSurfaceHidden();
    plog("sidebar not found");
    return false;
  }
  if (state.settingsSurfaceHideTimer) {
    clearTimeout(state.settingsSurfaceHideTimer);
    state.settingsSurfaceHideTimer = null;
  }
  setSettingsSurfaceVisible(true, "sidebar-found");
  // Keep injected sections in the scrolling list alongside native groups.
  const outer = itemsGroup;
  state.sidebarRoot = outer;

  if (state.navGroup && outer.contains(state.navGroup)) {
    syncPagesGroup();
    // Codex re-renders its native sidebar buttons on its own state changes.
    // If one of our pages is active, re-strip Codex's active styling so
    // General doesn't reappear as selected.
    if (state.activePage !== null) syncCodexNativeNavActive(true);
    return true;
  }

  // Sidebar was either freshly mounted (Settings just opened) or re-mounted
  // (closed and re-opened, or navigated away and back). In all of those
  // cases Codex resets to its default page (General), but our in-memory
  // `activePage` may still reference the last tweak/page the user had open
  // — which would cause that nav button to render with the active styling
  // even though Codex is showing General. Clear it so `syncPagesGroup` /
  // `setNavActive` start from a neutral state. The panelHost reference is
  // also stale (its DOM was discarded with the previous content area).
  if (state.activePage !== null || state.panelHost !== null) {
    plog("sidebar re-mount detected; clearing stale active state", {
      prevActive: state.activePage,
    });
    state.activePage = null;
    state.panelHost = null;
  }

  const existingCodexPpNavGroup =
    outer.querySelector<HTMLElement>(':scope > [data-codexpp="nav-group"]') ??
    outer.querySelector<HTMLElement>('[data-codexpp="nav-group"]');

  if (existingCodexPpNavGroup) {
    state.navGroup = existingCodexPpNavGroup;
    state.codexPlusPlusUpdateButton = existingCodexPpNavGroup.querySelector<HTMLButtonElement>(
      "[data-codexpp-sidebar-update]",
    );
    state.sidebarRoot = outer;
    syncPagesGroup();
    refreshSidebarCodexPlusPlusUpdateButton();
    if (state.activePage !== null) syncCodexNativeNavActive(true);
    return true;
  }

  // ── Group container ───────────────────────────────────────────────────
  const group = document.createElement("div");
  group.dataset.codexpp = "nav-group";
  group.className = "flex flex-col gap-px";

  const updateButton = sidebarUpdatePillButton();
  state.codexPlusPlusUpdateButton = updateButton;
  group.appendChild(sidebarGroupHeader(NAV_GROUP_TITLE, updateButton));
  refreshSidebarCodexPlusPlusUpdateButton();

  // ── Sidebar items ────────────────────────────────────────────────────
  const configBtn = makeSidebarItem("Config", configIconSvg());
  const tweaksBtn = makeSidebarItem("Tweaks", tweaksIconSvg());
  const storeBtn = makeSidebarItem("Tweak Store", storeIconSvg());
  appendSidebarStoreUpdateBadge(storeBtn);
  const webAccessBtn = makeSidebarItem("Web Access", webAccessIconSvg());

  configBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    activatePage({ kind: "config" });
  });
  tweaksBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    activatePage({ kind: "tweaks" });
  });
  storeBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    activatePage({ kind: "store" });
  });
  webAccessBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    activatePage({ kind: "web-access" });
  });

  group.appendChild(configBtn);
  group.appendChild(tweaksBtn);
  group.appendChild(storeBtn);
  group.appendChild(webAccessBtn);
  outer.appendChild(group);
  updateStoreUpdateBadge(tweakStore.updateCount());

  state.navGroup = group;
  state.navButtons = { config: configBtn, tweaks: tweaksBtn, store: storeBtn, "web-access": webAccessBtn };
  plog("nav group injected", { outerTag: outer.tagName });
  syncPagesGroup();
  return true;
}

function sidebarGroupHeader(text: string, trailing?: HTMLElement): HTMLElement {
  const header = document.createElement("div");
  header.className = "group/nav-section-title flex items-center justify-between gap-2 pe-0.5 ps-2";
  const label = document.createElement("span");
  label.className = "min-w-0 flex-1 text-base font-medium text-tertiary opacity-75";
  label.textContent = text;
  header.appendChild(label);
  if (trailing) header.appendChild(trailing);
  return header;
}

function scheduleSettingsSurfaceHidden(): void {
  if (!state.settingsSurfaceVisible || state.settingsSurfaceHideTimer) return;
  state.settingsSurfaceHideTimer = setTimeout(() => {
    state.settingsSurfaceHideTimer = null;
    const sidebar = findSidebarItemsGroup();
    if (!sidebar) setSettingsSurfaceVisible(false, "sidebar-not-found");
  }, 1500);
}

function codexPpVisibleBox(el: HTMLElement): DOMRect | null {
  if (!el.isConnected) return null;
  const style = getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return null;

  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return rect;
}

function setSettingsSurfaceVisible(visible: boolean, reason: string): void {
  if (state.settingsSurfaceVisible === visible) return;
  state.settingsSurfaceVisible = visible;
  if (visible) warmTweakStore();
  try {
    (window as Window & { __codexppSettingsSurfaceVisible?: boolean }).__codexppSettingsSurfaceVisible = visible;
    document.documentElement.dataset.codexppSettingsSurface = visible ? "true" : "false";
    window.dispatchEvent(
      new CustomEvent("codexpp:settings-surface", {
        detail: { visible, reason },
      }),
    );
  } catch {}
  plog("settings surface", { visible, reason, url: location.href });
}

/**
 * Render (or re-render) the second sidebar group of per-tweak pages. The
 * group is created lazily and removed when the last page unregisters, so
 * users with no page-registering tweaks never see an empty "Tweaks" header.
 */
function syncPagesGroup(): void {
  const outer = state.sidebarRoot;
  if (!outer) return;
  if (!outer.isConnected || !outer.matches(SETTINGS_SIDEBAR_SELECTOR)) {
    state.sidebarRoot = null;
    state.pagesGroup = null;
    state.pagesGroupKey = null;
    for (const p of state.pages.values()) p.navButton = null;
    return;
  }
  const pages = [...state.pages.values()];

  // Build a deterministic fingerprint of the desired group state. If the
  // current DOM group already matches, this is a no-op — critical, because
  // syncPagesGroup is called on every MutationObserver tick and any DOM
  // write would re-trigger that observer (infinite loop, app freeze).
  const desiredKey = pages.length === 0
    ? "EMPTY"
    : pages.map((p) => `${p.id}|${p.page.title}|${p.page.iconSvg ?? ""}`).join("\n");
  const groupAttached = !!state.pagesGroup && outer.contains(state.pagesGroup);
  if (state.pagesGroupKey === desiredKey && (pages.length === 0 ? !groupAttached : groupAttached)) {
    syncInjectedGroups(outer);
    return;
  }

  if (pages.length === 0) {
    if (state.pagesGroup) {
      state.pagesGroup.remove();
      state.pagesGroup = null;
    }
    for (const p of state.pages.values()) p.navButton = null;
    state.pagesGroupKey = desiredKey;
    syncInjectedGroups(outer);
    return;
  }

  let group = state.pagesGroup;
  if (!group || !outer.contains(group)) {
    group = document.createElement("div");
    group.dataset.codexpp = "pages-group";
    group.className = "flex flex-col gap-px";
    group.appendChild(sidebarGroupHeader(PAGES_GROUP_TITLE));
    outer.appendChild(group);
    state.pagesGroup = group;
  } else {
    // Strip prior buttons (keep the header at index 0).
    while (group.children.length > 1) group.removeChild(group.lastChild!);
  }

  for (const p of pages) {
    const icon = p.page.iconSvg ?? defaultPageIconSvg();
    const btn = makeSidebarItem(p.page.title, icon);
    btn.dataset.codexpp = `nav-page-${p.id}`;
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      activatePage({ kind: "registered", id: p.id });
    });
    p.navButton = btn;
    group.appendChild(btn);
  }
  state.pagesGroupKey = desiredKey;
  syncInjectedGroups(outer);
  plog("pages group synced", {
    count: pages.length,
    ids: pages.map((p) => p.id),
  });
  // Reflect current active state across the rebuilt buttons.
  setNavActive(state.activePage);
}

function syncInjectedGroups(sidebar: HTMLElement): void {
  const groups: SettingsNavGroup[] = [];
  if (state.navGroup) groups.push({ title: NAV_GROUP_TITLE, element: state.navGroup });
  if (state.pagesGroup) groups.push({ title: PAGES_GROUP_TITLE, element: state.pagesGroup });
  syncSettingsGroups(sidebar, groups, settingsSearchQuery(sidebar));
}

function makeSidebarItem(label: string, iconSvg: string): HTMLButtonElement {
  // Reuse native sidebar sizing, focus, hover, and theme utilities.
  const btn = document.createElement("button");
  btn.type = "button";
  btn.dataset.codexpp = `nav-${label.toLowerCase()}`;
  btn.setAttribute("aria-label", label);
  btn.className =
    "sidebar-item relative h-[var(--nav-item-height,var(--height-token-row))] px-[var(--padding-row-cell-x,var(--padding-row-x))] py-row-y cursor-interaction shrink-0 items-center overflow-hidden text-start text-sm focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-[-2px] disabled:cursor-not-allowed disabled:opacity-50 gap-2 flex w-full hover:bg-primary-ghost-hover font-normal";

  const inner = document.createElement("div");
  inner.className =
    "flex min-w-0 items-center text-base gap-2 flex-1 text-default";
  inner.innerHTML = `<span class="flex icon-leading-slot min-w-[var(--icon-leading-size)] shrink-0 items-center justify-center">${iconSvg}</span><span class="text-fade-truncate">${label}</span>`;
  btn.appendChild(inner);
  return btn;
}

function appendSidebarStoreUpdateBadge(btn: HTMLButtonElement): void {
  const inner = btn.firstElementChild as HTMLElement | null;
  if (!inner) return;
  const badge = document.createElement("span");
  badge.dataset.codexppStoreUpdateBadge = "true";
  badge.hidden = true;
  badge.title = "Installed tweaks with approved updates";
  applyStoreUpdateBadgeStyle(badge);
  btn.appendChild(badge);
}

/** Internal key for the built-in nav buttons. */
type BuiltinPage = "config" | "tweaks" | "store" | "web-access";

function setNavActive(active: ActivePage | null): void {
  // Built-in (Config/Tweaks) buttons.
  if (state.navButtons) {
    const builtin: BuiltinPage | null = active === null || active.kind === "registered" ? null : active.kind;
    for (const [key, btn] of Object.entries(state.navButtons) as [BuiltinPage, HTMLButtonElement][]) {
      applyNavActive(btn, key === builtin);
    }
  }
  // Per-page registered buttons.
  for (const p of state.pages.values()) {
    if (!p.navButton) continue;
    const isActive = active?.kind === "registered" && active.id === p.id;
    applyNavActive(p.navButton, isActive);
  }
  // Codex's own sidebar buttons (General, Appearance, etc). When one of
  // our pages is active, Codex still has aria-current="page" and the
  // active-bg class on whichever item it considered the route — typically
  // General. That makes both buttons look selected. Strip Codex's active
  // styling while one of ours is active; restore it when none is.
  syncCodexNativeNavActive(active !== null);
}

/**
 * Mute Codex's own active-state styling on its sidebar buttons. We don't
 * touch Codex's React state — when the user clicks a native item, Codex
 * re-renders the buttons and re-applies its own correct state, then our
 * sidebar-click listener fires `restoreCodexView` (which calls back into
 * `setNavActive(null)` and lets Codex's styling stand).
 *
 * `mute=true`  → strip aria-current and swap active bg → hover bg
 * `mute=false` → no-op (Codex's own re-render already restored things)
 */
function syncCodexNativeNavActive(mute: boolean): void {
  if (!mute) return;
  const root = state.sidebarRoot;
  if (!root) return;
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>("button"));
  for (const btn of buttons) {
    // Skip our own buttons.
    if (btn.dataset.codexpp) continue;
    if (btn.getAttribute("aria-current") === "page") {
      btn.removeAttribute("aria-current");
    }
    if (btn.classList.contains("bg-primary-ghost-hover")) {
      btn.classList.remove("bg-primary-ghost-hover");
      btn.classList.add("hover:bg-primary-ghost-hover");
    }
  }
}

function applyNavActive(btn: HTMLButtonElement, active: boolean): void {
  const inner = btn.firstElementChild as HTMLElement | null;
  if (active) {
      btn.classList.remove("hover:bg-primary-ghost-hover", "font-normal");
      btn.classList.add("bg-primary-ghost-hover");
      btn.setAttribute("aria-current", "page");
      if (inner) {
        inner.classList.remove("text-default");
        inner.classList.add("text-emphasis");
        inner
          .querySelector("svg")
          ?.classList.add("text-codex-icon-active");
      }
    } else {
      btn.classList.add("hover:bg-primary-ghost-hover", "font-normal");
      btn.classList.remove("bg-primary-ghost-hover");
      btn.removeAttribute("aria-current");
      if (inner) {
        inner.classList.add("text-default");
        inner.classList.remove("text-emphasis");
        inner
          .querySelector("svg")
          ?.classList.remove("text-codex-icon-active");
      }
    }
}

// ─────────────────────────────────────────────────────────── activation ──

function activatePage(page: ActivePage): boolean {
  const content = findContentArea();
  if (!content) {
    plog("activate: content area not found");
    return false;
  }
  state.activePage = page;
  plog("activate", { page });
  // Update results belong to the visit that started them.
  if (updateAll.running === null) updateAll.messages = [];

  // Hide Codex's content children, show ours.
  for (const child of Array.from(content.children) as HTMLElement[]) {
    if (child.dataset.codexpp === "tweaks-panel") continue;
    if (child.dataset.codexppHidden === undefined) {
      child.dataset.codexppHidden = child.style.display || "";
    }
    child.style.display = "none";
  }
  let panel = content.querySelector<HTMLElement>('[data-codexpp="tweaks-panel"]');
  if (!panel) {
    panel = document.createElement("div");
    panel.dataset.codexpp = "tweaks-panel";
    panel.style.cssText = "width:100%;min-height:0;flex:1;overflow:auto;";
    content.appendChild(panel);
  }
  panel.style.display = "block";
  state.panelHost = panel;
  rerender();
  setNavActive(page);
  // restore Codex's view. Re-register if needed.
  const sidebar = state.sidebarRoot;
  if (sidebar) {
    if (state.sidebarRestoreHandler) {
      sidebar.removeEventListener("click", state.sidebarRestoreHandler, true);
    }
    const handler = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (state.navGroup?.contains(target)) return; // our buttons
      if (state.pagesGroup?.contains(target)) return; // our page buttons
      if (target.closest("[data-codexpp-settings-search]")) return;
      restoreCodexView();
    };
    state.sidebarRestoreHandler = handler;
    sidebar.addEventListener("click", handler, true);
  }
  return true;
}

function restoreCodexView(): void {
  plog("restore codex view");
  const content = findContentArea();
  if (!content) return;
  if (state.panelHost) state.panelHost.style.display = "none";
  for (const child of Array.from(content.children) as HTMLElement[]) {
    if (child === state.panelHost) continue;
    if (child.dataset.codexppHidden !== undefined) {
      child.style.display = child.dataset.codexppHidden;
      delete child.dataset.codexppHidden;
    }
  }
  state.activePage = null;
  setNavActive(null);
  if (state.sidebarRoot && state.sidebarRestoreHandler) {
    state.sidebarRoot.removeEventListener(
      "click",
      state.sidebarRestoreHandler,
      true,
    );
    state.sidebarRestoreHandler = null;
  }
}

function rerender(): void {
  if (!state.activePage) return;
  const host = state.panelHost;
  if (!host) return;
  host.innerHTML = "";

  const ap = state.activePage;
  if (ap.kind === "registered") {
    const entry = state.pages.get(ap.id);
    if (!entry) {
      restoreCodexView();
      return;
    }
    const root = panelShell(entry.page.title, entry.page.description);
    host.appendChild(root.outer);
    try {
      // Tear down any prior render before re-rendering (hot reload).
      try { entry.teardown?.(); } catch {}
      entry.teardown = null;
      const ret = entry.page.render(root.sectionsWrap);
      if (typeof ret === "function") entry.teardown = ret;
    } catch (e) {
      const err = document.createElement("div");
      err.className = "text-chart-red text-sm";
      err.textContent = `Error rendering page: ${(e as Error).message}`;
      root.sectionsWrap.appendChild(err);
    }
    return;
  }

  const title =
    ap.kind === "tweaks" ? "Tweaks" :
    ap.kind === "store" ? "Tweak Store" :
    ap.kind === "web-access" ? "Web Access" : "Codex-DC";
  const subtitle =
    ap.kind === "tweaks"
      ? "Manage your installed Codex-DC tweaks."
      : ap.kind === "store"
        ? "Install reviewed tweaks pinned to approved GitHub commits."
        : ap.kind === "web-access"
          ? "Use Codex-DC from a web browser on this computer or another device."
          : "Checking installed Codex-DC version.";
  const root = panelShell(title, subtitle);
  host.appendChild(root.outer);
  if (ap.kind === "tweaks") renderTweaksPage(root.sectionsWrap);
  else if (ap.kind === "store") renderTweakStorePage(root.sectionsWrap, root.headerActions);
  else if (ap.kind === "web-access") renderWebAccessPage(root.sectionsWrap);
  else renderConfigPage(root.sectionsWrap, root.subtitle);
}

// ───────────────────────────────────────────────────────────── pages ──

function renderWebAccessPage(sectionsWrap: HTMLElement): void {
  const card = roundedCard();
  const body = document.createElement("div");
  renderWebAccessSettings(body);
  card.appendChild(body);
  sectionsWrap.appendChild(card);
}

function renderConfigPage(
  sectionsWrap: HTMLElement,
  subtitle?: HTMLElement,
): void {
  const section = document.createElement("section");
  section.className = "flex flex-col gap-2";
  section.appendChild(sectionTitle("Codex-DC Updates"));
  const card = roundedCard();
  card.dataset.codexppConfigCard = "true";
  const loading = rowSimple("Loading update settings", "Checking current Codex-DC configuration.");
  card.appendChild(loading);
  section.appendChild(card);
  sectionsWrap.appendChild(section);

  const integrations = document.createElement("section");
  integrations.className = "flex flex-col gap-2";
  integrations.style.display = "none";
  integrations.appendChild(sectionTitle("Desktop Integration"));
  const integrationsCard = roundedCard();
  integrations.appendChild(integrationsCard);
  sectionsWrap.appendChild(integrations);

  void ipcRenderer
    .invoke("codexpp:get-config")
    .then((config) => {
      if (subtitle) {
        subtitle.textContent = `You have Codex-DC ${(config as CodexPlusPlusConfig).version} installed.`;
      }
      card.textContent = "";
      renderCodexPlusPlusConfig(card, config as CodexPlusPlusConfig);
      if ((config as CodexPlusPlusConfig).platform === "win32") {
        integrationsCard.appendChild(windowsContextMenuRow(config as CodexPlusPlusConfig));
        integrationsCard.appendChild(directoryOpusRow(config as CodexPlusPlusConfig));
        integrations.style.display = "";
      }
    })
    .catch((e) => {
      if (subtitle) subtitle.textContent = "Could not load installed Codex-DC version.";
      card.textContent = "";
      card.appendChild(rowSimple("Could not load update settings", String(e)));
    });

  const backend = document.createElement("section");
  backend.className = "flex flex-col gap-2";
  backend.appendChild(sectionTitle("Codex CLI"));
  const backendCard = roundedCard();
  const backendBody = document.createElement("div");
  renderBackendSettings(backendBody);
  backendCard.appendChild(backendBody);
  backend.appendChild(backendCard);
  sectionsWrap.appendChild(backend);

  const maintenance = document.createElement("section");
  maintenance.className = "flex flex-col gap-2";
  maintenance.appendChild(sectionTitle("Maintenance"));
  const maintenanceCard = roundedCard();
  maintenanceCard.appendChild(uninstallRow());
  maintenanceCard.appendChild(reportBugRow());
  maintenance.appendChild(maintenanceCard);
  sectionsWrap.appendChild(maintenance);
}

function renderCodexPlusPlusConfig(card: HTMLElement, config: CodexPlusPlusConfig): void {
  setSidebarCodexPlusPlusUpdateButton(config.updateCheck);
  card.appendChild(autoUpdateRow(config));
  card.appendChild(rowSimple("Release channel", "Stable releases from DOCaCola/CodexDC"));
  card.appendChild(installationSourceRow(config.installationSource));
  card.appendChild(selfUpdateStatusRow(config.selfUpdate));
  card.appendChild(checkForUpdatesRow(config));
  if (config.updateCheck) card.appendChild(releaseNotesRow(config.updateCheck));
}

function autoUpdateRow(config: CodexPlusPlusConfig): HTMLElement {
  const { row, actions } = settingsRow(
    "Update Codex-DC on launch",
    `Installed version v${config.version}. Checks for stable patcher updates when Codex-DC launches. No scheduled background tasks.`,
  );
  actions.appendChild(settingsSwitch(config.autoUpdate, async (next) => {
    await ipcRenderer.invoke("codexpp:set-auto-update", next);
  }, "Update Codex-DC on launch"));
  return row;
}

function directoryOpusRow(config: CodexPlusPlusConfig): HTMLElement {
  const row = actionRow(
    "Use Directory Opus",
    "Open folders and reveal files in Directory Opus. Requires Directory Opus to be installed. Restart Codex-DC after changing this setting.",
  );
  const toggle = switchControl(config.directoryOpus, async (next) => {
    await ipcRenderer.invoke("codexpp:set-directory-opus", next);
  });
  toggle.setAttribute("aria-label", "Use Directory Opus");
  row.querySelector<HTMLElement>("[data-codexpp-row-actions]")?.appendChild(toggle);
  return row;
}

function windowsContextMenuRow(config: CodexPlusPlusConfig): HTMLElement {
  const row = actionRow(
    "Show Windows context menu",
    "Adds \"Show Windows context menu\" next to \"Show in File Explorer\" in Codex file and folder menus. It opens the Explorer context menu for that file or folder. Changes apply immediately.",
  );
  const toggle = switchControl(config.windowsContextMenu, async (next) => {
    await ipcRenderer.invoke("codexpp:set-windows-context-menu", next);
  });
  toggle.setAttribute("aria-label", "Show Windows context menu");
  row.querySelector<HTMLElement>("[data-codexpp-row-actions]")?.appendChild(toggle);
  return row;
}

function updateChannelRow(config: CodexPlusPlusConfig): HTMLElement {
  const row = actionRow("Release channel", updateChannelSummary(config));
  const action = row.querySelector<HTMLElement>("[data-codexpp-row-actions]");
  const select = document.createElement("select");
  select.className =
    settingsSelectClass;
  for (const [value, label] of [
    ["stable", "Stable"],
    ["prerelease", "Prerelease"],
    ["custom", "Custom"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    option.selected = config.updateChannel === value;
    select.appendChild(option);
  }
  select.addEventListener("change", () => {
    void ipcRenderer
      .invoke("codexpp:set-update-config", { updateChannel: select.value })
      .then(() => refreshConfigCard(row))
      .catch((e) => plog("set update channel failed", String(e)));
  });
  action?.appendChild(select);
  if (config.updateChannel === "custom") {
    action?.appendChild(
      compactButton("Edit", () => {
        const repo = window.prompt("GitHub repo", config.updateRepo || "DOCaCola/CodexDC");
        if (repo === null) return;
        const ref = window.prompt("Git ref", config.updateRef || "main");
        if (ref === null) return;
        void ipcRenderer
          .invoke("codexpp:set-update-config", {
            updateChannel: "custom",
            updateRepo: repo,
            updateRef: ref,
          })
          .then(() => refreshConfigCard(row))
          .catch((e) => plog("set custom update source failed", String(e)));
      }),
    );
  }
  return row;
}

function installationSourceRow(source: InstallationSource): HTMLElement {
  return rowSimple("Installation source", `${source.label}: ${source.detail}`);
}

function selfUpdateStatusRow(state: SelfUpdateState | null): HTMLElement {
  const { row, actions } = settingsRow("Last Codex-DC update", selfUpdateSummary(state));
  if (state) actions.appendChild(statusBadge(selfUpdateStatusTone(state.status), selfUpdateStatusLabel(state.status)));
  return row;
}

function checkForUpdatesRow(config: CodexPlusPlusConfig): HTMLElement {
  const check = config.updateCheck;
  const { row, actions } = settingsRow(
    check?.updateAvailable ? "Codex-DC update available" : "Check for Codex-DC updates",
    updateSummary(check),
  );
  row.className = settingsRowClass + " max-sm:flex-col max-sm:items-stretch";
  actions.classList.add("flex-wrap");
  if (check?.releaseUrl) {
    actions.appendChild(
      compactButton("Release Notes", () => {
        void ipcRenderer.invoke("codexpp:open-external", check.releaseUrl);
      }),
    );
  }
  actions.appendChild(
    compactButton("Check Now", () => {
      row.style.opacity = "0.65";
      void ipcRenderer
        .invoke("codexpp:check-codexpp-update", true)
        .then((check) => {
          setSidebarCodexPlusPlusUpdateButton(check as CodexPlusPlusUpdateCheck);
          refreshConfigCard(row);
        })
        .catch((e) => plog("Codex-DC release check failed", String(e)))
        .finally(() => {
          row.style.opacity = "";
        });
    }),
  );
  actions.appendChild(
    compactButton("Download Update", () => {
      row.style.opacity = "0.65";
      const buttons = actions.querySelectorAll("button");
      buttons.forEach((button) => (button.disabled = true));
      void ipcRenderer
        .invoke("codexpp:run-codexpp-update")
        .then(() => {
          refreshSidebarCodexPlusPlusUpdateButton(true);
          refreshConfigCard(row);
        })
        .catch((e) => {
          plog("Codex-DC self-update failed", String(e));
          void refreshConfigCard(row);
        })
        .finally(() => {
          row.style.opacity = "";
          buttons.forEach((button) => (button.disabled = false));
        });
    }),
  );
  return row;
}

function releaseNotesRow(check: CodexPlusPlusUpdateCheck): HTMLElement {
  const row = document.createElement("div");
  row.className = "flex flex-col gap-2 px-4 py-3";
  const title = document.createElement("div");
  title.className = settingsLabelClass;
  title.textContent = "Latest release notes";
  row.appendChild(title);
  const body = document.createElement("div");
  body.className =
    "max-h-60 overflow-auto rounded-md border border-default bg-text/5 p-3 text-sm text-secondary";
  body.appendChild(renderReleaseNotesMarkdown(check.releaseNotes?.trim() || check.error || "No release notes available."));
  row.appendChild(body);
  return row;
}

function renderReleaseNotesMarkdown(markdown: string): HTMLElement {
  const root = document.createElement("div");
  root.className = "flex flex-col gap-2";
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let paragraph: string[] = [];
  let list: HTMLOListElement | HTMLUListElement | null = null;
  let codeLines: string[] | null = null;

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const p = document.createElement("p");
    p.className = "m-0 leading-5";
    appendInlineMarkdown(p, paragraph.join(" ").trim());
    root.appendChild(p);
    paragraph = [];
  };
  const flushList = () => {
    if (!list) return;
    root.appendChild(list);
    list = null;
  };
  const flushCode = () => {
    if (!codeLines) return;
    const pre = document.createElement("pre");
    pre.className =
      "m-0 overflow-auto rounded-md border border-default bg-text/10 p-2 text-xs text-default";
    const code = document.createElement("code");
    code.textContent = codeLines.join("\n");
    pre.appendChild(code);
    root.appendChild(pre);
    codeLines = null;
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      if (codeLines) flushCode();
      else {
        flushParagraph();
        flushList();
        codeLines = [];
      }
      continue;
    }
    if (codeLines) {
      codeLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }

    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      flushList();
      const h = document.createElement(heading[1].length === 1 ? "h3" : "h4");
      h.className = "m-0 text-sm font-medium text-default";
      appendInlineMarkdown(h, heading[2]);
      root.appendChild(h);
      continue;
    }

    const unordered = /^[-*]\s+(.+)$/.exec(trimmed);
    const ordered = /^\d+[.)]\s+(.+)$/.exec(trimmed);
    if (unordered || ordered) {
      flushParagraph();
      const wantOrdered = Boolean(ordered);
      if (!list || (wantOrdered && list.tagName !== "OL") || (!wantOrdered && list.tagName !== "UL")) {
        flushList();
        list = document.createElement(wantOrdered ? "ol" : "ul");
        list.className = wantOrdered
          ? "m-0 list-decimal space-y-1 pl-4 leading-5"
          : "m-0 list-disc space-y-1 pl-4 leading-5";
      }
      const li = document.createElement("li");
      appendInlineMarkdown(li, (unordered ?? ordered)?.[1] ?? "");
      list.appendChild(li);
      continue;
    }

    const quote = /^>\s?(.+)$/.exec(trimmed);
    if (quote) {
      flushParagraph();
      flushList();
      const blockquote = document.createElement("blockquote");
      blockquote.className = "m-0 border-l-2 border-default pl-3 leading-5";
      appendInlineMarkdown(blockquote, quote[1]);
      root.appendChild(blockquote);
      continue;
    }

    paragraph.push(trimmed);
  }

  flushParagraph();
  flushList();
  flushCode();
  return root;
}

function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  const pattern = /(`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*)/g;
  let lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index === undefined) continue;
    appendText(parent, text.slice(lastIndex, match.index));
    if (match[2] !== undefined) {
      const code = document.createElement("code");
      code.className =
        "rounded border border-default bg-text/10 px-1 py-0.5 text-xs text-default";
      code.textContent = match[2];
      parent.appendChild(code);
    } else if (match[3] !== undefined && match[4] !== undefined) {
      const a = document.createElement("a");
      a.className = "text-default underline underline-offset-2";
      a.href = match[4];
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = match[3];
      parent.appendChild(a);
    } else if (match[5] !== undefined) {
      const strong = document.createElement("strong");
      strong.className = "font-medium text-default";
      strong.textContent = match[5];
      parent.appendChild(strong);
    } else if (match[6] !== undefined) {
      const em = document.createElement("em");
      em.textContent = match[6];
      parent.appendChild(em);
    }
    lastIndex = match.index + match[0].length;
  }
  appendText(parent, text.slice(lastIndex));
}

function appendText(parent: HTMLElement, text: string): void {
  if (text) parent.appendChild(document.createTextNode(text));
}

function statusBadge(status: "ok" | "warn" | "error", label?: string): HTMLElement {
  const badge = document.createElement("span");
  badge.className = metadataBadgeClass;
  if (status === "error") {
    badge.classList.remove("text-secondary");
    badge.classList.add("text-danger");
  }
  badge.textContent = label || (status === "ok" ? "OK" : status === "warn" ? "Review" : "Error");
  return badge;
}

function updateSummary(check: CodexPlusPlusUpdateCheck | null): string {
  if (!check) return "No update check has run yet.";
  const latest = check.latestVersion ? `Latest v${check.latestVersion}. ` : "";
  const checked = `Checked ${new Date(check.checkedAt).toLocaleString()}.`;
  if (check.error) return `${latest}${checked} ${check.error}`;
  return `${latest}${checked}`;
}

function updateChannelSummary(config: CodexPlusPlusConfig): string {
  if (config.updateChannel === "custom") {
    return `${config.updateRepo || "DOCaCola/CodexDC"} ${config.updateRef || "(no ref set)"}`;
  }
  if (config.updateChannel === "prerelease") {
    return "Use the newest published GitHub release, including prereleases.";
  }
  return "Use the latest stable GitHub release.";
}

function selfUpdateSummary(state: SelfUpdateState | null): string {
  if (!state) return "No automatic Codex-DC update has run yet.";
  const checked = new Date(state.completedAt ?? state.checkedAt).toLocaleString();
  const target = state.latestVersion ? ` Target v${state.latestVersion}.` : state.targetRef ? ` Target ${state.targetRef}.` : "";
  const source = state.installationSource?.label ?? "unknown source";
  if (state.status === "failed") return `Failed ${checked}.${target} ${state.error ?? "Unknown error"}`;
  if (state.status === "updated") return `Updated ${checked}.${target} Source: ${source}.`;
  if (state.status === "up-to-date") return `Up to date ${checked}.${target} Source: ${source}.`;
  if (state.status === "disabled") return `Skipped ${checked}; automatic refresh is disabled.`;
  return `Checking for updates. Source: ${source}.`;
}

function selfUpdateStatusTone(status: SelfUpdateStatus): "ok" | "warn" | "error" {
  if (status === "failed") return "error";
  if (status === "disabled" || status === "checking") return "warn";
  return "ok";
}

function selfUpdateStatusLabel(status: SelfUpdateStatus): string {
  if (status === "up-to-date") return "Up to date";
  if (status === "updated") return "Updated";
  if (status === "failed") return "Failed";
  if (status === "disabled") return "Disabled";
  return "Checking";
}

function refreshConfigCard(row: HTMLElement): void {
  const card = row.closest("[data-codexpp-config-card]") as HTMLElement | null;
  if (!card) return;
  card.textContent = "";
  card.appendChild(rowSimple("Refreshing", "Loading current Codex-DC update status."));
  void ipcRenderer
    .invoke("codexpp:get-config")
    .then((config) => {
      card.textContent = "";
      renderCodexPlusPlusConfig(card, config as CodexPlusPlusConfig);
    })
    .catch((e) => {
      card.textContent = "";
      card.appendChild(rowSimple("Could not refresh update settings", String(e)));
    });
}

function uninstallRow(): HTMLElement {
  return rowSimple("Uninstall Codex-DC", "Quit Codex-DC, open its Setup launcher, and choose Uninstall Codex-DC.");
}

function reportBugRow(): HTMLElement {
  const row = actionRow(
    "Report a bug",
    "Open a GitHub issue with runtime, installer, or tweak-manager details.",
  );
  const action = row.querySelector<HTMLElement>("[data-codexpp-row-actions]");
  action?.appendChild(
    compactButton("Open Issue", () => {
      const title = encodeURIComponent("[Bug]: ");
      const body = encodeURIComponent(
        [
          "## What happened?",
          "",
          "## Steps to reproduce",
          "1. ",
          "",
          "## Environment",
          "- Codex-DC version: ",
          "- Codex app version: ",
          "- OS: ",
          "",
          "## Logs",
          "Attach relevant lines from the Codex-DC log directory.",
        ].join("\n"),
      );
      void ipcRenderer.invoke(
        "codexpp:open-external",
        `https://github.com/DOCaCola/CodexDC/issues/new?title=${title}&body=${body}`,
      );
    }),
  );
  return row;
}

function actionRow(titleText: string, description: string): HTMLElement {
  return settingsRow(titleText, description).row;
}

function renderTweakStorePage(
  sectionsWrap: HTMLElement,
  headerActions?: HTMLElement,
): void {
  const section = document.createElement("section");
  section.className = "flex flex-col gap-4";

  const source = document.createElement("span");
  source.hidden = true;
  source.dataset.codexppStoreSource = "true";
  source.textContent = "Loading live registry";

  const notice = storeNotice();
  const actions = document.createElement("div");
  actions.className = settingsActionsClass + " flex-wrap";
  actions.appendChild(updateAllTweaksButton("page", () => void refreshTweakStoreGrid(grid, source)));
  actions.appendChild(checkTweakUpdatesButton(() => refreshTweakStoreGrid(grid, source)));
  actions.appendChild(storeToolbarButton("Publish Tweak", openPublishTweakDialog, "primary"));
  if (headerActions) {
    headerActions.replaceChildren(actions);
  }

  const grid = document.createElement("div");
  grid.dataset.codexppStoreGrid = "true";
  grid.className = "grid gap-4";
  const cached = tweakStore.current();
  if (cached) {
    grid.dataset.codexppStore = JSON.stringify(cached);
    renderTweakStoreGrid(grid, source);
  } else {
    renderTweakStoreGhostGrid(grid);
  }
  section.appendChild(source);
  section.appendChild(notice);
  section.appendChild(grid);
  sectionsWrap.appendChild(section);
  void refreshTweakStoreGrid(grid, source);
}

/** Reloads the catalog into the grid. Resolves to null after showing a failure there. */
function refreshTweakStoreGrid(
  grid: HTMLElement,
  source: HTMLElement,
): Promise<TweakStoreRegistryView | null> {
  return tweakStore.load(true)
    .then((store) => {
      grid.dataset.codexppStore = JSON.stringify(store);
      renderTweakStoreGrid(grid, source);
      return store;
    })
    .catch((e) => {
      grid.dataset.codexppStore = "";
      grid.removeAttribute("aria-busy");
      source.textContent = "Live registry unavailable";
      grid.textContent = "";
      grid.appendChild(storeMessageCard("Could not load tweak store", String(e)));
      return null;
    });
}

function warmTweakStore(): void {
  void tweakStore.load().catch(() => {
    // The main process logs catalog failures; the Store page shows them.
  });
}

function renderTweakStoreGrid(grid: HTMLElement, source: HTMLElement): void {
  const store = parseStoreDataset(grid);
  if (!store) return;
  const entries = store.entries;
  grid.removeAttribute("aria-busy");
  source.textContent = `Refreshed ${new Date(store.fetchedAt).toLocaleString()}`;
  grid.textContent = "";
  if (store.entries.length === 0) {
    grid.appendChild(storeMessageCard("No tweaks yet", "Use Publish Tweak to submit the first one."));
    return;
  }
  for (const entry of orderStoreEntries(entries)) grid.appendChild(tweakStoreCard(entry));
}

function parseStoreDataset(grid: HTMLElement): TweakStoreRegistryView | null {
  const raw = grid.dataset.codexppStore;
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TweakStoreRegistryView;
  } catch {
    return null;
  }
}

function tweakStoreCard(entry: TweakStoreEntryView): HTMLElement {
  const installed = entry.installed;
  const hasUpdate = hasStoreUpdate(entry);
  const shell = tweakStoreCardShell(hasUpdate || entry.unseen);
  const { card, left, stack, versions, actions } = shell;

  left.insertBefore(storeAvatar(entry), stack);

  const titleRow = tweakStoreTitleRow();
  const heading = document.createElement("div");
  heading.className = "flex min-w-0 flex-wrap items-center gap-2";
  const title = document.createElement("div");
  title.className = "min-w-0 break-words text-base font-medium text-default";
  title.textContent = entry.manifest.name;
  heading.appendChild(title);
  if (hasUpdate) heading.appendChild(storeUpdateBadge());
  if (entry.unseen) {
    heading.appendChild(storeNewBadge());
    settleNewHighlightAfterFirstLook(card, entry.id);
  }
  titleRow.appendChild(heading);
  titleRow.appendChild(verifiedSafeBadge());
  stack.appendChild(titleRow);

  if (entry.manifest.description) {
    const desc = tweakStoreDescription();
    desc.textContent = entry.manifest.description;
    stack.appendChild(desc);
  }

  stack.appendChild(tweakStoreReadMoreButton(entry.repo));
  versions.appendChild(tweakStoreVersionBadge(entry));

  if (entry.releaseUrl) {
    actions.appendChild(
      compactButton("Release", () => {
        void ipcRenderer.invoke("codexpp:open-external", entry.releaseUrl);
      }),
    );
  }
  if (installed?.source === "development") {
    appendDevelopmentStoreActions(entry, installed, card, versions, actions);
  } else if (installed?.source === "manual" && hasUpdate) {
    actions.appendChild(storeStatusPill("Installed manually"));
    showStoreCardMessage(
      card,
      `Store v${entry.manifest.version} is available. This copy was installed manually; remove it from the Codex-DC tweaks folder, then install it here to receive Store updates.`,
    );
  } else if (installed && !hasUpdate) {
    actions.appendChild(storeStatusPill(installed.status === "ahead" ? "Newer than Store" : "Installed"));
  } else if (entry.platform && !entry.platform.compatible) {
    card.classList.add("opacity-70");
    actions.appendChild(storeStatusPill(platformLockedLabel(entry.platform)));
  } else if (entry.runtime && !entry.runtime.compatible) {
    card.classList.add("opacity-70");
    actions.appendChild(storeStatusPill(runtimeLockedLabel(entry.runtime)));
  } else {
    const installLabel = entry.installed ? "Update" : "Install";
    const installButton = storeInstallButton(installLabel, (button) => {
      const grid = card.closest("[data-codexpp-store-grid]") as HTMLElement | null;
      const source = grid?.parentElement?.querySelector("[data-codexpp-store-source]") as HTMLElement | null;
      showStoreButtonLoading(button, entry.installed ? "Updating" : "Installing");
      actions.querySelectorAll("button").forEach((button) => (button.disabled = true));
      void ipcRenderer
        .invoke("codexpp:install-store-tweak", entry.id)
        .then(() => {
          showStoreCardMessage(card, `${entry.manifest.name} installed.`);
          showStoreButtonInstalled(button);
          setStoreCardHighlight(card, false);
          card.querySelector("[data-codexpp-store-update-label]")?.remove();
          versions.replaceChildren(tweakStoreVersionBadge(entry, entry.manifest.version));
          tweakStore.markInstalled(entry.id);
          setTimeout(() => {
            actions.replaceChildren(storeStatusPill("Installed"));
            if (grid && source) void refreshTweakStoreGrid(grid, source);
          }, 900);
        })
        .catch((e) => {
          resetStoreInstallButton(button, installLabel);
          actions.querySelectorAll("button").forEach((button) => (button.disabled = false));
          showStoreCardMessage(card, String((e as Error).message ?? e));
        });
    });
    actions.appendChild(installButton);
  }
  return card;
}

function appendDevelopmentStoreActions(
  entry: TweakStoreEntryView,
  installed: NonNullable<TweakStoreEntryView["installed"]>,
  card: HTMLElement,
  versions: HTMLElement,
  actions: HTMLElement,
): void {
  const linked = storeStatusPill("Development link");
  linked.title = `Linked to ${installed.checkout}. Git manages updates for this tweak.`;
  if (installed.status !== "update") {
    actions.appendChild(linked);
    return;
  }
  const pullButton = storeInstallButton("Pull from upstream", (button) => {
    const grid = card.closest("[data-codexpp-store-grid]") as HTMLElement | null;
    const source = grid?.parentElement?.querySelector("[data-codexpp-store-source]") as HTMLElement | null;
    showStoreButtonLoading(button, "Pulling");
    actions.querySelectorAll("button").forEach((button) => (button.disabled = true));
    void ipcRenderer
      .invoke("codexpp:pull-development-tweak", entry.id)
      .then((result) => {
        const { version, before, after, upstream } = result as {
          version: string | null; before: string; after: string; upstream: string;
        };
        if (before === after) {
          showStoreCardMessage(card, `${installed.checkout} already matches ${upstream}.`);
        } else {
          showStoreCardMessage(card, `Pulled ${upstream} into ${installed.checkout}.`);
        }
        if (version) versions.replaceChildren(tweakStoreVersionBadge(entry, version));
        setTimeout(() => {
          if (grid && source) void refreshTweakStoreGrid(grid, source);
        }, 900);
      })
      .catch((e) => {
        resetStoreInstallButton(button, "Pull from upstream");
        actions.querySelectorAll("button").forEach((button) => (button.disabled = false));
        showStoreCardMessage(card, String((e as Error).message ?? e));
      });
  });
  pullButton.title = `Run git pull --rebase in ${installed.checkout}`;
  actions.appendChild(pullButton);
}

function platformLockedLabel(platform: NonNullable<TweakStoreEntryView["platform"]>): string {
  const supported = platform.supported ?? [];
  if (supported.includes("win32")) return "Windows only";
  if (supported.includes("darwin")) return "macOS only";
  if (supported.includes("linux")) return "Linux only";
  return "Unavailable";
}

function runtimeLockedLabel(runtime: NonNullable<TweakStoreEntryView["runtime"]>): string {
  return runtime.required ? `Requires Codex-DC ${runtime.required}` : "Requires newer Codex-DC";
}

function showStoreCardMessage(card: HTMLElement, message: string): void {
  card.querySelector("[data-codexpp-store-card-message]")?.remove();
  const notice = document.createElement("div");
  notice.dataset.codexppStoreCardMessage = "true";
  notice.setAttribute("role", "status");
  notice.className =
    settingsDescriptionClass;
  notice.textContent = message;
  const actions = card.lastElementChild;
  if (actions) card.insertBefore(notice, actions);
  else card.appendChild(notice);
}

const storeCardHighlightClasses = ["border-blue", "bg-info-surface"];
const storeCardDefaultClasses = ["border-default", "bg-surface-card"];

function setStoreCardHighlight(card: HTMLElement, highlighted: boolean): void {
  card.classList.remove(...(highlighted ? storeCardDefaultClasses : storeCardHighlightClasses));
  card.classList.add(...(highlighted ? storeCardHighlightClasses : storeCardDefaultClasses));
}

/**
 * Records the entry as seen the first time the pointer or keyboard focus
 * reaches its card, and drops the highlight once the user moves on.
 */
function settleNewHighlightAfterFirstLook(card: HTMLElement, id: string): void {
  const markSeen = () => {
    card.removeEventListener("pointerenter", markSeen);
    card.removeEventListener("focusin", markSeen);
    tweakStore.markSeen(id);
    void ipcRenderer
      .invoke("codexpp:mark-store-tweak-seen", id)
      .catch((e) => plog("mark store tweak seen failed", { id, err: String(e) }));
    card.addEventListener("pointerleave", settle);
    card.addEventListener("focusout", settleOnFocusOut);
  };
  const settle = () => {
    card.removeEventListener("pointerleave", settle);
    card.removeEventListener("focusout", settleOnFocusOut);
    setStoreCardHighlight(card, false);
    card.querySelector("[data-codexpp-store-new-label]")?.remove();
  };
  const settleOnFocusOut = (event: FocusEvent) => {
    if (!card.contains(event.relatedTarget as Node | null) && !card.matches(":hover")) settle();
  };
  card.addEventListener("pointerenter", markSeen);
  card.addEventListener("focusin", markSeen);
}

function tweakStoreCardShell(highlighted: boolean): {
  card: HTMLElement;
  left: HTMLElement;
  stack: HTMLElement;
  versions: HTMLElement;
  actions: HTMLElement;
} {
  const card = document.createElement("div");
  card.className = "flex flex-col gap-4 rounded-2xl border p-4";
  setStoreCardHighlight(card, highlighted);

  const left = document.createElement("div");
  left.className = "flex min-w-0 flex-1 items-start gap-3";
  const stack = document.createElement("div");
  stack.className = "flex min-w-0 flex-1 flex-col gap-2";
  left.appendChild(stack);
  card.appendChild(left);

  const footer = document.createElement("div");
  footer.className = "mt-auto flex min-w-0 flex-wrap items-center justify-between gap-2";
  const versions = document.createElement("div");
  versions.className = "flex min-w-0 flex-1 items-center gap-2";
  footer.appendChild(versions);
  const actions = document.createElement("div");
  actions.className = "flex shrink-0 items-center justify-end gap-2";
  footer.appendChild(actions);
  card.appendChild(footer);

  return { card, left, stack, versions, actions };
}

function tweakStoreTitleRow(): HTMLElement {
  const titleRow = document.createElement("div");
  titleRow.className = "flex min-w-0 flex-wrap items-center justify-between gap-2";
  return titleRow;
}

function tweakStoreDescription(): HTMLElement {
  const desc = document.createElement("div");
  desc.className = "line-clamp-3 min-w-0 text-sm leading-5 text-secondary";
  return desc;
}

function tweakStoreReadMoreButton(repo: string): HTMLButtonElement {
  const readMore = document.createElement("button");
  readMore.type = "button";
  readMore.className =
    "inline-flex w-fit items-center gap-1 text-sm font-medium text-info hover:underline";
  readMore.innerHTML =
    `Read More` +
    `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">` +
    `<path d="M6 3.5h6.5V10M12.25 3.75 4 12" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>`;
  readMore.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    void ipcRenderer.invoke("codexpp:open-external", `https://github.com/${repo}`);
  });
  return readMore;
}

function renderTweakStoreGhostGrid(grid: HTMLElement): void {
  grid.setAttribute("aria-busy", "true");
  grid.textContent = "";
  grid.appendChild(tweakStoreGhostCard());
}

function tweakStoreGhostCard(): HTMLElement {
  const { card, left, stack, versions, actions } = tweakStoreCardShell(false);
  card.classList.add("pointer-events-none");
  card.setAttribute("aria-hidden", "true");

  left.insertBefore(storeAvatarGhost(), stack);

  const titleRow = tweakStoreTitleRow();
  const title = document.createElement("div");
  title.className = "min-w-0 break-words text-base font-medium text-default";
  title.appendChild(ghostBlock("my-1 h-5 w-44 rounded-md"));
  titleRow.appendChild(title);
  titleRow.appendChild(verifiedSafeGhostBadge());
  stack.appendChild(titleRow);

  const desc = tweakStoreDescription();
  desc.appendChild(ghostBlock("mt-1 h-3 w-full rounded"));
  desc.appendChild(ghostBlock("mt-2 h-3 w-11/12 rounded"));
  desc.appendChild(ghostBlock("mt-2 h-3 w-7/12 rounded"));
  stack.appendChild(desc);

  const readMore = tweakStoreReadMoreButton("");
  readMore.replaceChildren(ghostBlock("h-5 w-24 rounded"));
  stack.appendChild(readMore);

  versions.appendChild(storeVersionGhostBadge());
  actions.appendChild(storeStatusGhostPill());
  return card;
}

function storeAvatarGhost(): HTMLElement {
  const avatar = document.createElement("div");
  avatar.className =
    "flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-default bg-transparent text-codex-description";
  avatar.appendChild(ghostBlock("h-full w-full"));
  return avatar;
}

function verifiedSafeGhostBadge(): HTMLElement {
  const badge = verifiedSafeBadge();
  badge.replaceChildren(ghostBlock("h-[13px] w-[13px] rounded-sm"), ghostBlock("h-3 w-20 rounded"));
  return badge;
}

function storeStatusGhostPill(): HTMLElement {
  const pill = storeStatusPill("Installed");
  pill.classList.add("animate-pulse");
  pill.style.color = "transparent";
  return pill;
}

function storeVersionGhostBadge(): HTMLElement {
  const badge = storeVersionBadgeShell(false);
  badge.appendChild(ghostBlock("h-3 w-36 rounded"));
  return badge;
}

function ghostBlock(className: string): HTMLElement {
  const block = document.createElement("div");
  block.className = `animate-pulse bg-text/10 ${className}`;
  block.setAttribute("aria-hidden", "true");
  return block;
}

function storeAvatar(entry: TweakStoreEntryView): HTMLElement {
  const avatar = document.createElement("div");
  avatar.className =
    "flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-default bg-transparent text-codex-description";
  const initial = (entry.manifest.name?.[0] ?? "?").toUpperCase();
  const fallback = document.createElement("span");
  fallback.textContent = initial;
  avatar.appendChild(fallback);
  const iconUrl = storeEntryIconUrl(entry);
  if (iconUrl) {
    const img = document.createElement("img");
    img.alt = "";
    img.className = "h-full w-full object-cover";
    img.style.display = "none";
    img.addEventListener("load", () => {
      fallback.remove();
      img.style.display = "";
    });
    img.addEventListener("error", () => {
      img.remove();
    });
    img.src = iconUrl;
    avatar.appendChild(img);
  }
  return avatar;
}

function storeEntryIconUrl(entry: TweakStoreEntryView): string | null {
  const iconUrl = entry.manifest.iconUrl?.trim();
  if (!iconUrl) return null;
  if (/^(https?:|data:)/i.test(iconUrl)) return iconUrl;
  // Relative icons live next to the manifest, so resolve them inside the
  // entry's catalog directory at the approved commit.
  const rel = iconUrl.replace(/^\.?\//, "");
  if (rel.split("/").some((part) => !part || part === "." || part === "..")) return null;
  const dir = !entry.path || entry.path === "." ? "" : `${entry.path}/`;
  return `https://raw.githubusercontent.com/${entry.repo}/${entry.approvedCommitSha}/${dir}${rel}`;
}

function sidebarUpdatePillButton(): HTMLButtonElement {
  const button = stockButton("Update", () => {
    void ipcRenderer.invoke("codexpp:open-external", button.dataset.codexppReleaseUrl || CODEXDC_RELEASES_URL);
  }, "secondary", "compact");
  button.dataset.codexppSidebarUpdate = "true";
  button.style.display = "none";
  button.title = "Open Codex-DC update";
  return button;
}

function refreshSidebarCodexPlusPlusUpdateButton(force = false): void {
  const btn = state.codexPlusPlusUpdateButton;
  if (!btn) return;
  void ipcRenderer
    .invoke("codexpp:check-codexpp-update", force)
    .then((check) => setSidebarCodexPlusPlusUpdateButton(check as CodexPlusPlusUpdateCheck))
    .catch((e) => {
      plog("Codex-DC sidebar release check failed", String(e));
      setSidebarCodexPlusPlusUpdateButton(null);
    });
}

function setSidebarCodexPlusPlusUpdateButton(check: CodexPlusPlusUpdateCheck | null): void {
  const btn = state.codexPlusPlusUpdateButton;
  if (!btn) return;
  const updateAvailable = check?.updateAvailable === true;
  btn.style.display = updateAvailable ? "inline-flex" : "none";
  btn.hidden = !updateAvailable;
  btn.dataset.codexppReleaseUrl = check?.releaseUrl || CODEXDC_RELEASES_URL;
  btn.title =
    updateAvailable && check?.latestVersion
      ? `Open Codex-DC ${check.latestVersion} update`
      : "Open Codex-DC update";
}

function updateStoreUpdateBadge(count: number | null): void {
  const badge = document.querySelector<HTMLElement>("[data-codexpp-store-update-badge]");
  if (!badge) return;
  applyStoreUpdateBadgeStyle(badge);
  badge.hidden = count === null || count <= 0;
  badge.textContent = count && count > 0 ? String(count) : "";
  badge.title =
    count && count > 0
      ? `${count} installed tweak${count === 1 ? "" : "s"} can be updated`
      : "Installed tweaks are up to date";
}

function applyStoreUpdateBadgeStyle(badge: HTMLElement): void {
  badge.className = metadataBadgeClass + " tabular-nums";
}

function storeToolbarButton(
  label: string,
  onClick: () => void,
  variant: "primary" | "secondary" = "secondary",
): HTMLButtonElement {
  return stockButton(label, onClick, variant, "page");
}

function verifiedSafeBadge(): HTMLElement {
  const badge = document.createElement("span");
  badge.className =
    metadataBadgeClass;
  badge.innerHTML =
    `<svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">` +
    `<path d="M7 1.75 11.25 3.4v3.2c0 2.6-1.65 4.25-4.25 5.4-2.6-1.15-4.25-2.8-4.25-5.4V3.4L7 1.75Z" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/>` +
    `<path d="M4.85 7.05 6.3 8.45l2.85-3.05" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>` +
    `<span>Verified as safe</span>`;
  return badge;
}

function tweakStoreVersionBadge(entry: TweakStoreEntryView, installedOverride?: string): HTMLElement {
  const installed = installedOverride ?? entry.installed?.version ?? null;
  const latest = entry.manifest.version;
  const hasUpdate = installedOverride === undefined && hasStoreUpdate(entry);
  const replaced = installedOverride === undefined ? entry.installed?.replaces[0] : undefined;
  const badge = storeVersionBadgeShell(hasUpdate);
  const label = document.createElement("span");
  label.className = "truncate";
  label.textContent = replaced
    ? `Replaces ${replaced.name} v${replaced.version} → v${latest}`
    : hasUpdate
      ? `Installed v${installed} → v${latest}`
      : installed
        ? `Installed v${installed} · Store v${latest}`
        : `Store v${latest}`;
  badge.title = replaced
    ? `Installed as ${replaced.name} ${replaced.version}. Updating installs ${entry.manifest.name} ${latest} in its place and keeps its settings.`
    : installed
      ? `Installed version ${installed}. Approved Store version ${latest}.`
      : `Approved Store version ${latest}.`;
  badge.appendChild(label);
  return badge;
}

function storeVersionBadgeShell(hasUpdate: boolean): HTMLElement {
  const badge = document.createElement("span");
  badge.className = `inline-flex min-w-0 max-w-full items-center text-xs ${hasUpdate ? "font-medium text-info" : "text-secondary"}`;
  return badge;
}

function storeUpdateBadge(): HTMLElement {
  const badge = document.createElement("span");
  badge.dataset.codexppStoreUpdateLabel = "true";
  badge.className = "inline-flex shrink-0 items-center gap-1 rounded-md bg-info-soft px-2 py-0.5 text-xs font-medium text-info";
  badge.innerHTML =
    `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">` +
    `<path d="M8 12.5V3.75M4.25 7.5 8 3.75l3.75 3.75" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>` +
    `<span>Update available</span>`;
  return badge;
}

function storeNewBadge(): HTMLElement {
  const badge = document.createElement("span");
  badge.dataset.codexppStoreNewLabel = "true";
  badge.className = "inline-flex shrink-0 items-center rounded-md bg-info-soft px-2 py-0.5 text-xs font-medium text-info";
  badge.textContent = "New";
  return badge;
}

/** Update All progress and the latest update results, shared by every page that shows them. */
const updateAll: {
  running: number | null;
  messages: { title: string; description?: string }[];
  listeners: Set<() => void>;
} = { running: null, messages: [], listeners: new Set() };

function emitUpdateAll(): void {
  for (const listener of updateAll.listeners) listener();
}

/** Re-renders `el` when Update All or the Store catalog changes, until `el` leaves the page. */
function renderWithUpdateAll(el: HTMLElement, render: () => void): void {
  const listener = () => {
    if (el.isConnected) {
      render();
      return;
    }
    updateAll.listeners.delete(listener);
    unsubscribe();
  };
  updateAll.listeners.add(listener);
  const unsubscribe = tweakStore.subscribe(listener);
  render();
}

function pendingStoreUpdates(): TweakStoreEntryView[] {
  return tweakStore.current()?.entries.filter(canUpdateFromStore) ?? [];
}

interface StoreUpdateAllResult {
  updated: string[];
  failed: { id: string; name: string; error: string }[];
}

/**
 * Installs every approved update for tweaks the Store owns. Development links
 * and manual installs keep their own update paths.
 */
function runUpdateAll(onDone: () => void): void {
  const entries = pendingStoreUpdates();
  updateAll.running = entries.length;
  updateAll.messages = [];
  emitUpdateAll();
  const names = new Map(entries.map((entry) => [entry.id, entry.manifest.name]));
  void (ipcRenderer.invoke("codexpp:update-store-tweaks") as Promise<StoreUpdateAllResult>)
    .then((result) => {
      for (const id of result.updated) tweakStore.markInstalled(id);
      if (result.updated.length > 0) {
        updateAll.messages.push({
          title: `Updated ${result.updated.length} tweak${result.updated.length === 1 ? "" : "s"}`,
          description: result.updated.map((id) => names.get(id) ?? id).join(", "),
        });
      }
      for (const failure of result.failed) {
        updateAll.messages.push({ title: `Could not update ${failure.name}`, description: failure.error });
      }
      if (result.updated.length === 0 && result.failed.length === 0) {
        updateAll.messages.push({ title: "Tweaks are up to date" });
      }
    })
    .catch((e) => {
      updateAll.messages.push({ title: "Could not update tweaks", description: String((e as Error).message ?? e) });
    })
    .finally(() => {
      updateAll.running = null;
      emitUpdateAll();
      onDone();
    });
}

/** Results of the latest Update All or update check. Empty until one runs. */
function storeNotice(): HTMLElement {
  const notice = document.createElement("div");
  notice.dataset.codexppStoreNotice = "true";
  notice.setAttribute("role", "status");
  notice.className = "flex flex-col gap-2 empty:hidden";
  renderWithUpdateAll(notice, () => {
    notice.replaceChildren(...updateAll.messages.map((m) => storeMessageCard(m.title, m.description)));
  });
  return notice;
}

/** Shown while the loaded catalog has Store updates to install, or while they install. */
function updateAllTweaksButton(size: "page" | "toolbar", onDone: () => void): HTMLButtonElement {
  const button = stockButton("Update All", () => runUpdateAll(onDone), "secondary", size);
  button.dataset.codexppUpdateAll = "true";
  renderWithUpdateAll(button, () => {
    const running = updateAll.running;
    const count = running ?? pendingStoreUpdates().length;
    const visible = count > 0;
    button.hidden = !visible;
    button.style.display = visible ? "" : "none";
    if (running !== null) {
      showStoreButtonLoading(button, "Updating");
      return;
    }
    button.disabled = false;
    button.removeAttribute("aria-busy");
    button.textContent = count > 1 ? `Update All (${count})` : "Update All";
    button.title = `Install approved Store updates for ${count} tweak${count === 1 ? "" : "s"}`;
  });
  return button;
}

/** Looks for new catalog versions on request and reports what it found. */
function checkTweakUpdatesButton(check: () => Promise<TweakStoreRegistryView | null>): HTMLButtonElement {
  let checking = false;
  const button = stockButton("Check for Updates", () => {
    checking = true;
    updateAll.messages = [];
    emitUpdateAll();
    void check().then((store) => {
      checking = false;
      // Update All reports its own results, and leaving the page drops these.
      if (store && updateAll.running === null && button.isConnected) {
        updateAll.messages = [describeStoreUpdateCheck(store)];
      }
      emitUpdateAll();
    });
  }, "secondary", "page");
  button.dataset.codexppCheckTweakUpdates = "true";
  renderWithUpdateAll(button, () => {
    if (checking) {
      showStoreButtonLoading(button, "Checking");
      return;
    }
    button.disabled = updateAll.running !== null;
    button.removeAttribute("aria-busy");
    button.textContent = "Check for Updates";
  });
  return button;
}

function storeStatusPill(label: string): HTMLElement {
  const status = document.createElement("span");
  status.className = "inline-flex items-center whitespace-nowrap text-sm text-secondary";
  status.textContent = label;
  return status;
}

function storeInstallButton(label: string, onClick: (button: HTMLButtonElement) => void): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className =
    storeInstallButtonClass();
  btn.textContent = label;
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick(btn);
  });
  return btn;
}

function storeInstallButtonClass(): string {
  return stockButtonClass("primary", "page");
}

function showStoreButtonLoading(button: HTMLButtonElement, label: string): void {
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.innerHTML =
    `<svg class="animate-spin" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">` +
    `<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="2" opacity=".25"/>` +
    `<path d="M13.5 8A5.5 5.5 0 0 0 8 2.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>` +
    `</svg>` +
    `<span>${label}</span>`;
}

function showStoreButtonInstalled(button: HTMLButtonElement): void {
  button.className = storeInstallButtonClass();
  button.disabled = true;
  button.removeAttribute("aria-busy");
  button.innerHTML =
    `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">` +
    `<path d="M3.75 8.15 6.65 11 12.25 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>` +
    `</svg>` +
    `<span>Installed</span>`;
}

function resetStoreInstallButton(button: HTMLButtonElement, label: string): void {
  button.className = storeInstallButtonClass();
  button.disabled = false;
  button.removeAttribute("aria-busy");
  button.textContent = label;
}

function storeMessageCard(title: string, description?: string): HTMLElement {
  const card = document.createElement("div");
  card.className =
    "border-default bg-surface-card flex flex-col gap-1 rounded-2xl border px-4 py-3 text-sm";
  const t = document.createElement("div");
  t.className = "font-medium text-default";
  t.textContent = title;
  card.appendChild(t);
  if (description) {
    const d = document.createElement("div");
    d.className = "text-secondary";
    d.textContent = description;
    card.appendChild(d);
  }
  return card;
}

function shortSha(value: string): string {
  return value.slice(0, 7);
}

function renderTweaksPage(sectionsWrap: HTMLElement): void {
  const openBtn = openInPlaceButton("Open Tweaks Folder", () => {
    void ipcRenderer.invoke("codexpp:reveal", tweaksPath());
  });
  const reloadBtn = openInPlaceButton("Force Reload", () => {
    // Full page refresh — same as DevTools Cmd-R / our CDP Page.reload.
    // Main re-discovers tweaks first so the new renderer comes up with a
    // fresh tweak set; then location.reload restarts the renderer so the
    // preload re-initializes against it.
    void ipcRenderer
      .invoke("codexpp:reload-tweaks")
      .catch((e) => plog("force reload (main) failed", String(e)))
      .finally(() => {
        location.reload();
      });
  });
  // Drop the diagonal-arrow icon from the reload button — it implies "open
  // out of app" which doesn't fit. Replace its trailing svg with a refresh.
  const reloadSvg = reloadBtn.querySelector("svg");
  if (reloadSvg) {
    reloadSvg.outerHTML =
      `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" class="icon-2xs" aria-hidden="true">` +
      `<path d="M4 10a6 6 0 0 1 10.24-4.24L16 7.5M16 4v3.5h-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<path d="M16 10a6 6 0 0 1-10.24 4.24L4 12.5M4 16v-3.5h3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>` +
      `</svg>`;
  }

  const trailing = document.createElement("div");
  trailing.className = "flex items-center gap-2";
  const notice = storeNotice();
  trailing.appendChild(updateAllTweaksButton("toolbar", () => {
    void tweakStore.load(true).catch((e) => plog("tweak store refresh failed", String(e)));
  }));
  trailing.appendChild(reloadBtn);
  trailing.appendChild(openBtn);
  warmTweakStore();

  if (state.listedTweaks.length === 0) {
    const section = document.createElement("section");
    section.className = "flex flex-col gap-2";
    section.appendChild(sectionTitle("Installed Tweaks", trailing));
    const card = roundedCard();
    card.appendChild(
      rowSimple(
        "No tweaks installed",
        `Drop a tweak folder into ${tweaksPath()} and reload.`,
      ),
    );
    section.appendChild(card);
    sectionsWrap.appendChild(section);
    return;
  }

  const pagesByTweak = new Map<string, RegisteredPage[]>();
  for (const p of state.pages.values()) {
    if (!pagesByTweak.has(p.tweakId)) pagesByTweak.set(p.tweakId, []);
    pagesByTweak.get(p.tweakId)!.push(p);
  }

  const wrap = document.createElement("section");
  wrap.className = "flex flex-col gap-2";
  wrap.appendChild(sectionTitle("Installed Tweaks", trailing));
  wrap.appendChild(notice);

  const card = roundedCard();
  for (const t of state.listedTweaks) {
    card.appendChild(
      tweakRow(
        t,
        tweakSections(t.manifest.id).length > 0,
        pagesByTweak.get(t.manifest.id) ?? [],
      ),
    );
  }
  wrap.appendChild(card);
  sectionsWrap.appendChild(wrap);
}

function tweakRow(
  t: ListedTweak,
  hasOptions: boolean,
  pages: RegisteredPage[],
): HTMLElement {
  const m = t.manifest;

  const header = document.createElement("div");
  header.className = settingsRowClass + " max-sm:flex-col max-sm:items-stretch";
  if (!t.enabled) header.style.opacity = "0.7";

  const left = document.createElement("div");
  left.className = "flex min-w-0 flex-1 items-start gap-3";

  // ── Avatar ─────────────────────────────────────────────────────────────
  const avatar = document.createElement("div");
  avatar.className =
    "flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-default bg-surface-card text-secondary";
  if (m.iconUrl) {
    const img = document.createElement("img");
    img.alt = "";
    img.className = "size-full object-contain";
    // Initial: show fallback initial in case the icon fails to load.
    const initial = (m.name?.[0] ?? "?").toUpperCase();
    const fallback = document.createElement("span");
    fallback.className = "text-xl font-medium";
    fallback.textContent = initial;
    avatar.appendChild(fallback);
    img.style.display = "none";
    img.addEventListener("load", () => {
      fallback.remove();
      img.style.display = "";
    });
    img.addEventListener("error", () => {
      img.remove();
    });
    void resolveIconUrl(m.iconUrl, t.dir).then((url) => {
      if (url) img.src = url;
      else img.remove();
    });
    avatar.appendChild(img);
  } else {
    const initial = (m.name?.[0] ?? "?").toUpperCase();
    const span = document.createElement("span");
    span.className = "text-xl font-medium";
    span.textContent = initial;
    avatar.appendChild(span);
  }
  left.appendChild(avatar);

  // ── Text stack ────────────────────────────────────────────────────────
  const stack = document.createElement("div");
  stack.className = "flex min-w-0 flex-col gap-0.5";

  const titleRow = document.createElement("div");
  titleRow.className = "flex flex-wrap items-center gap-2";
  const name = document.createElement("div");
  name.className = "min-w-0 text-sm font-medium text-default";
  name.textContent = m.name;
  titleRow.appendChild(name);
  if (m.version) {
    const ver = document.createElement("span");
    ver.className =
      "text-secondary text-xs font-normal tabular-nums";
    ver.textContent = `v${m.version}`;
    titleRow.appendChild(ver);
  }
  if (t.update?.updateAvailable) {
    const badge = document.createElement("span");
    badge.className =
      metadataBadgeClass;
    badge.textContent = "Update Available";
    titleRow.appendChild(badge);
  }
  stack.appendChild(titleRow);

  if (m.description) {
    const desc = document.createElement("div");
    desc.className = settingsDescriptionClass;
    desc.textContent = m.description;
    stack.appendChild(desc);
  }

  const meta = document.createElement("div");
  meta.className = "flex flex-wrap items-center gap-2 text-xs text-secondary";
  const authorEl = renderAuthor(m.author);
  if (authorEl) meta.appendChild(authorEl);
  if (m.githubRepo) {
    if (meta.children.length > 0) meta.appendChild(dot());
    const repo = document.createElement("button");
    repo.type = "button";
    repo.className = "inline-flex text-info hover:underline";
    repo.textContent = m.githubRepo;
    repo.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void ipcRenderer.invoke("codexpp:open-external", `https://github.com/${m.githubRepo}`);
    });
    meta.appendChild(repo);
  }
  if (m.homepage) {
    if (meta.children.length > 0) meta.appendChild(dot());
    const link = document.createElement("a");
    link.href = m.homepage;
    link.target = "_blank";
    link.rel = "noreferrer";
    link.className = "inline-flex text-info hover:underline";
    link.textContent = "Homepage";
    meta.appendChild(link);
  }
  if (meta.children.length > 0) stack.appendChild(meta);

  // Tags row (if any) — small pill chips below the meta line.
  if (m.tags && m.tags.length > 0) {
    const tagsRow = document.createElement("div");
    tagsRow.className = "flex flex-wrap items-center gap-1 pt-0.5";
    for (const tag of m.tags) {
      const pill = document.createElement("span");
      pill.className =
        metadataBadgeClass;
      pill.textContent = tag;
      tagsRow.appendChild(pill);
    }
    stack.appendChild(tagsRow);
  }

  left.appendChild(stack);
  header.appendChild(left);

  // ── Toggle ────────────────────────────────────────────────────────────
  const right = document.createElement("div");
  right.className = settingsActionsClass;
  if (t.enabled && hasOptions) {
    const optionsBtn = compactButton("Options", () => openTweakOptionsDialog(t));
    optionsBtn.setAttribute("aria-haspopup", "dialog");
    optionsBtn.title = `Change ${m.name} options`;
    right.appendChild(optionsBtn);
  }
  if (t.enabled && pages.length > 0) {
    const configureBtn = compactButton("Configure", () => {
      activatePage({ kind: "registered", id: pages[0]!.id });
    });
    configureBtn.title = pages.length === 1
      ? `Open ${pages[0]!.page.title}`
      : `Open ${pages.map((p) => p.page.title).join(", ")}`;
    right.appendChild(configureBtn);
  }
  if (t.update?.updateAvailable && t.update.releaseUrl) {
    right.appendChild(
      compactButton("Review Release", () => {
        void ipcRenderer.invoke("codexpp:open-external", t.update!.releaseUrl);
      }),
    );
  }
  right.appendChild(
    settingsSwitch(t.enabled, async (next) => {
      await ipcRenderer.invoke("codexpp:set-tweak-enabled", m.id, next);
      // The main process broadcasts a reload to re-fetch and render the list.
    }, `Enable ${m.name}`),
  );
  header.appendChild(right);
  return header;
}

/** Settings sections a tweak registered. Tweak-host ids are `<tweakId>:<sectionId>`. */
function tweakSections(tweakId: string): SettingsSection[] {
  return [...state.sections.values()].filter((s) => s.id.split(":")[0] === tweakId);
}

function openTweakOptionsDialog(tweak: ListedTweak): void {
  const tweakId = tweak.manifest.id;
  const { dialog, content } = settingsDialog(
    "tweak-options",
    `${tweak.manifest.name} Options`,
    tweak.manifest.description,
    "Done",
  );
  dialog.style.width = "min(680px, 92vw)";
  content.classList.add("gap-4");
  const options: TweakOptionsDialog = { tweakId, dialog, content, teardowns: [] };
  state.optionsDialog = options;
  dialog.addEventListener("close", () => {
    teardownTweakOptions(options);
    if (state.optionsDialog === options) state.optionsDialog = null;
  });
  renderTweakOptions(options);
  dialog.showModal();
}

function renderOpenTweakOptions(): void {
  if (state.optionsDialog) renderTweakOptions(state.optionsDialog);
}

/** Mounts each section of the tweak, tearing down the previous mount first (hot reload). */
function renderTweakOptions(options: TweakOptionsDialog): void {
  teardownTweakOptions(options);
  options.content.replaceChildren();
  const sections = tweakSections(options.tweakId);
  if (sections.length === 0) {
    const card = roundedCard();
    card.appendChild(rowSimple("Options unavailable", "This tweak has no options while it is disabled or reloading."));
    options.content.appendChild(card);
    return;
  }
  for (const s of sections) {
    const group = document.createElement("section");
    group.className = "flex flex-col gap-2";
    if (sections.length > 1) {
      const heading = document.createElement("div");
      heading.className = "flex flex-col gap-1";
      const title = document.createElement("div");
      title.className = settingsLabelClass;
      title.textContent = s.title;
      heading.appendChild(title);
      if (s.description) {
        const description = document.createElement("div");
        description.className = settingsDescriptionClass;
        description.textContent = s.description;
        heading.appendChild(description);
      }
      group.appendChild(heading);
    }
    const card = roundedCard();
    const body = document.createElement("div");
    body.className = "px-4 py-3";
    try {
      const teardown = s.render(body);
      if (typeof teardown === "function") options.teardowns.push(teardown);
    } catch (e) {
      body.textContent = `Error rendering tweak options: ${(e as Error).message}`;
    }
    card.appendChild(body);
    group.appendChild(card);
    options.content.appendChild(group);
  }
}

function teardownTweakOptions(options: TweakOptionsDialog): void {
  for (const teardown of options.teardowns.splice(0)) {
    try {
      teardown();
    } catch (e) {
      plog("tweak options teardown failed", { id: options.tweakId, err: String(e) });
    }
  }
}

function renderAuthor(author: TweakManifest["author"]): HTMLElement | null {
  if (!author) return null;
  const wrap = document.createElement("span");
  wrap.className = "inline-flex items-center gap-1";
  if (typeof author === "string") {
    wrap.textContent = `by ${author}`;
    return wrap;
  }
  wrap.appendChild(document.createTextNode("by "));
  if (author.url) {
    const a = document.createElement("a");
    a.href = author.url;
    a.target = "_blank";
    a.rel = "noreferrer";
    a.className = "inline-flex text-info hover:underline";
    a.textContent = author.name;
    wrap.appendChild(a);
  } else {
    const span = document.createElement("span");
    span.textContent = author.name;
    wrap.appendChild(span);
  }
  return wrap;
}

function openPublishTweakDialog(): void {
  const { dialog, content } = settingsDialog(
    "publish",
    "Publish Tweak",
    "Submit a GitHub repo for admin review. Codex-DC records the exact commit admins must review and pin.",
  );
  content.classList.add("gap-4");

  const repoInput = document.createElement("input");
  repoInput.type = "text";
  repoInput.placeholder = "owner/repo or https://github.com/owner/repo";
  repoInput.className = settingsInputClass;
  repoInput.setAttribute("aria-label", "GitHub repository");
  content.appendChild(repoInput);

  const status = document.createElement("div");
  status.className = "min-h-5 text-sm text-secondary";
  status.setAttribute("role", "status");
  status.textContent = "The manifest should include an iconUrl suitable for the store.";
  content.appendChild(status);

  const actions = document.createElement("div");
  actions.className = "flex items-center justify-end gap-2";
  const submit = stockButton("Open Review Issue", () => {
    void submitPublishTweak(repoInput, status);
  }, "primary", "dialog");
  actions.appendChild(submit);
  content.appendChild(actions);

  dialog.showModal();
  repoInput.focus();
}

/**
 * A modal in the desktop's form dialog style. The header stays in place and
 * `content` scrolls when it outgrows the window. Closing removes the dialog.
 */
function settingsDialog(
  kind: string,
  titleText: string,
  description?: string,
  closeLabel = "Dismiss",
): { dialog: HTMLDialogElement; content: HTMLElement } {
  document.querySelector(`[data-codexpp-dialog="${kind}"]`)?.remove();

  const dialog = document.createElement("dialog");
  dialog.dataset.codexppDialog = kind;
  dialog.className =
    "codexpp-dialog m-auto w-130 max-w-[92vw] rounded-form-dialog border-0 bg-surface-elevated-secondary p-0 text-default shadow-form-dialog ring-[0.5px] ring-border";
  const titleId = `codexpp-${kind}-dialog-title`;
  dialog.setAttribute("aria-labelledby", titleId);
  const style = document.createElement("style");
  style.textContent =
    ".codexpp-dialog::backdrop { background: var(--color-dialog-overlay); }" +
    ".codexpp-dialog[open] { display: flex; flex-direction: column; max-height: min(85vh, 760px); }";
  dialog.appendChild(style);

  const header = document.createElement("div");
  header.className = "flex shrink-0 items-start justify-between gap-3 px-6 pt-6 pb-4";
  const titleStack = document.createElement("div");
  titleStack.className = "flex min-w-0 flex-col gap-1";
  const title = document.createElement("div");
  title.className = "text-base font-medium text-default";
  title.id = titleId;
  title.textContent = titleText;
  titleStack.appendChild(title);
  if (description) {
    const subtitle = document.createElement("div");
    subtitle.className = "text-sm text-secondary";
    subtitle.id = `codexpp-${kind}-dialog-description`;
    subtitle.textContent = description;
    titleStack.appendChild(subtitle);
    dialog.setAttribute("aria-describedby", subtitle.id);
  }
  header.appendChild(titleStack);
  header.appendChild(stockButton(closeLabel, () => dialog.close(), "ghost", "dialog"));
  dialog.appendChild(header);

  const content = document.createElement("div");
  content.className = "flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pb-6";
  dialog.appendChild(content);

  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
  });
  dialog.addEventListener("close", () => dialog.remove());
  document.body.appendChild(dialog);
  return { dialog, content };
}

async function submitPublishTweak(
  repoInput: HTMLInputElement,
  status: HTMLElement,
): Promise<void> {
  status.className = "min-h-5 text-sm text-secondary";
  status.textContent = "Resolving the repo commit to review.";
  try {
    const submission = await ipcRenderer.invoke(
      "codexpp:prepare-tweak-store-submission",
      repoInput.value,
    ) as TweakStorePublishSubmission;
    const url = buildTweakPublishIssueUrl(submission);
    await ipcRenderer.invoke("codexpp:open-external", url);
    status.textContent = `GitHub review issue opened for ${submission.commitSha.slice(0, 7)}.`;
  } catch (e) {
    status.className = "min-h-5 text-sm text-chart-red";
    status.textContent = String((e as Error).message ?? e);
  }
}

// ───────────────────────────────────────────────────────────── components ──

/** The full panel shell (toolbar + scroll + heading + sections wrap). */
function panelShell(
  title: string,
  subtitle?: string,
  options?: { wide?: boolean },
): {
  outer: HTMLElement;
  sectionsWrap: HTMLElement;
  subtitle?: HTMLElement;
  headerActions: HTMLElement;
  headerTitleActions: HTMLElement;
} {
  const outer = document.createElement("div");
  outer.className = "bg-surface flex h-full min-h-0 flex-col";

  const toolbar = document.createElement("div");
  toolbar.className =
    "draggable flex items-center px-panel electron:h-toolbar extension:h-toolbar-sm";
  outer.appendChild(toolbar);

  const scroll = document.createElement("div");
  scroll.className = "flex-1 overflow-y-auto p-panel";
  outer.appendChild(scroll);

  const inner = document.createElement("div");
  inner.className =
    options?.wide
      ? "mx-auto flex w-full max-w-5xl flex-col"
      : "group/settings mx-auto flex w-full flex-col max-w-2xl";
  scroll.appendChild(inner);

  const headerWrap = document.createElement("div");
  headerWrap.className = "flex flex-wrap items-center justify-between gap-3 pb-panel";
  const headerInner = document.createElement("div");
  headerInner.className = "flex min-w-48 flex-1 flex-col gap-1.5";
  const titleLine = document.createElement("div");
  titleLine.className = "flex min-w-0 items-center gap-2";
  const heading = document.createElement("div");
  heading.className = "heading-lg truncate";
  heading.textContent = title;
  titleLine.appendChild(heading);
  const headerTitleActions = document.createElement("div");
  headerTitleActions.className = "flex shrink-0 items-center gap-2";
  titleLine.appendChild(headerTitleActions);
  headerInner.appendChild(titleLine);
  let subtitleElement: HTMLElement | undefined;
  if (subtitle) {
    const sub = document.createElement("div");
    sub.className = "text-secondary text-sm";
    sub.textContent = subtitle;
    headerInner.appendChild(sub);
    subtitleElement = sub;
  }
  headerWrap.appendChild(headerInner);
  const headerActions = document.createElement("div");
  headerActions.className = "flex max-w-full shrink-0 items-center gap-2";
  headerWrap.appendChild(headerActions);
  inner.appendChild(headerWrap);

  const sectionsWrap = document.createElement("div");
  sectionsWrap.className = "flex flex-col gap-[var(--padding-panel)]";
  inner.appendChild(sectionsWrap);

  return { outer, sectionsWrap, subtitle: subtitleElement, headerActions, headerTitleActions };
}

function sectionTitle(text: string, trailing?: HTMLElement): HTMLElement {
  const titleRow = document.createElement("div");
  titleRow.className =
    "flex h-toolbar items-center justify-between gap-2 px-0 py-0";
  const titleInner = document.createElement("div");
  titleInner.className = "flex min-w-0 flex-1 flex-col gap-1";
  const t = document.createElement("div");
  t.className = "text-base font-medium text-default";
  t.textContent = text;
  titleInner.appendChild(t);
  titleRow.appendChild(titleInner);
  if (trailing) {
    const right = document.createElement("div");
    right.className = "flex items-center gap-2";
    right.appendChild(trailing);
    titleRow.appendChild(right);
  }
  return titleRow;
}

/**
 * Codex's "Open config.toml"-style trailing button: ghost border, muted
 * label, top-right diagonal arrow icon. Markup mirrors Configuration panel.
 */
function openInPlaceButton(label: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = stockButtonClass("ghost", "toolbar");
  btn.innerHTML =
    `${label}` +
    `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" class="icon-2xs" aria-hidden="true">` +
    `<path d="M14.3349 13.3301V6.60645L5.47065 15.4707C5.21095 15.7304 4.78895 15.7304 4.52925 15.4707C4.26955 15.211 4.26955 14.789 4.52925 14.5293L13.3935 5.66504H6.66011C6.29284 5.66504 5.99507 5.36727 5.99507 5C5.99507 4.63273 6.29284 4.33496 6.66011 4.33496H14.9999L15.1337 4.34863C15.4369 4.41057 15.665 4.67857 15.665 5V13.3301C15.6649 13.6973 15.3672 13.9951 14.9999 13.9951C14.6327 13.9951 14.335 13.6973 14.3349 13.3301Z" fill="currentColor"></path>` +
    `</svg>`;
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function compactButton(label: string, onClick: () => void): HTMLButtonElement {
  return stockButton(label, onClick);
}

function roundedCard(): HTMLElement {
  const card = document.createElement("div");
  card.className =
    "border-default bg-surface-card flex flex-col divide-y divide-border overflow-hidden rounded-2xl border";
  return card;
}

function rowSimple(title: string | undefined, description?: string): HTMLElement {
  return settingsRow(title, description).row;
}

/** Uses the desktop's stock switch geometry and accent. */

function switchControl(
  initial: boolean,
  onChange: (next: boolean) => void | Promise<void>,
): HTMLButtonElement {
  return settingsSwitch(initial, onChange);
}

function dot(): HTMLElement {
  const s = document.createElement("span");
  s.className = "text-codex-description";
  s.textContent = "·";
  return s;
}

// ──────────────────────────────────────────────────────────────── icons ──

function configIconSvg(): string {
  // Sliders / settings glyph. 20x20 currentColor.
  return (
    `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" class="icon-sm inline-block align-middle" aria-hidden="true">` +
    `<path d="M3 5h9M15 5h2M3 10h2M8 10h9M3 15h11M17 15h0" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>` +
    `<circle cx="13" cy="5" r="1.6" fill="currentColor"/>` +
    `<circle cx="6" cy="10" r="1.6" fill="currentColor"/>` +
    `<circle cx="15" cy="15" r="1.6" fill="currentColor"/>` +
    `</svg>`
  );
}

function tweaksIconSvg(): string {
  // Sparkles / "++" glyph for tweaks.
  return (
    `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" class="icon-sm inline-block align-middle" aria-hidden="true">` +
    `<path d="M10 2.5 L11.4 8.6 L17.5 10 L11.4 11.4 L10 17.5 L8.6 11.4 L2.5 10 L8.6 8.6 Z" fill="currentColor"/>` +
    `<path d="M15.5 3 L16 5 L18 5.5 L16 6 L15.5 8 L15 6 L13 5.5 L15 5 Z" fill="currentColor" opacity="0.7"/>` +
    `</svg>`
  );
}

function storeIconSvg(): string {
  return (
    `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" class="icon-sm inline-block align-middle" aria-hidden="true">` +
    `<path d="M4 8.2 5.1 4.5A1.5 1.5 0 0 1 6.55 3.4h6.9a1.5 1.5 0 0 1 1.45 1.1L16 8.2" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>` +
    `<path d="M4.5 8h11v7.5A1.5 1.5 0 0 1 14 17H6a1.5 1.5 0 0 1-1.5-1.5V8Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>` +
    `<path d="M7.5 8v1a2.5 2.5 0 0 0 5 0V8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>` +
    `</svg>`
  );
}

function webAccessIconSvg(): string {
  // Globe glyph. 20x20 currentColor.
  return (
    `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" class="icon-sm inline-block align-middle" aria-hidden="true">` +
    `<circle cx="10" cy="10" r="7" stroke="currentColor" stroke-width="1.5"/>` +
    `<path d="M3 10h14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>` +
    `<path d="M10 3c-1.9 2-2.8 4.3-2.8 7s.9 5 2.8 7c1.9-2 2.8-4.3 2.8-7s-.9-5-2.8-7Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>` +
    `</svg>`
  );
}

function defaultPageIconSvg(): string {
  // Document/page glyph for tweak-registered pages without their own icon.
  return (
    `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" class="icon-sm inline-block align-middle" aria-hidden="true">` +
    `<path d="M5 3h7l3 3v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>` +
    `<path d="M12 3v3a1 1 0 0 0 1 1h2" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>` +
    `<path d="M7 11h6M7 14h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>` +
    `</svg>`
  );
}

async function resolveIconUrl(
  url: string,
  tweakDir: string,
): Promise<string | null> {
  if (/^(https?:|data:)/.test(url)) return url;
  // Relative path → ask main to read the file and return a data: URL.
  // Renderer is sandboxed so file:// won't load directly.
  const rel = url.startsWith("./") ? url.slice(2) : url;
  try {
    return (await ipcRenderer.invoke(
      "codexpp:read-tweak-asset",
      tweakDir,
      rel,
    )) as string;
  } catch (e) {
    plog("icon load failed", { url, tweakDir, err: String(e) });
    return null;
  }
}

// ─────────────────────────────────────────────────────── DOM heuristics ──

function isSettingsSidebar(list: HTMLElement): boolean {
  return hasSettingsNavMarker(list) && codexPpVisibleBox(list) !== null;
}

function findSidebarItemsGroup(): HTMLElement | null {
  // Native Settings exposes this marker on its scroll container, including
  // during search and in a collapsed or localized navigation rail.
  const lists = document.querySelectorAll<HTMLElement>(SETTINGS_SIDEBAR_SELECTOR);
  return Array.from(lists).find(isSettingsSidebar) ?? null;
}

function removeMisplacedSettingsGroups(): void {
  const groups = document.querySelectorAll<HTMLElement>(
    "[data-codexpp='nav-group'], [data-codexpp='pages-group']",
  );
  for (const group of Array.from(groups)) {
    if (isCodexPpInjectedSettingsGroupPlacementValid(group)) continue;
    resetCodexPpInjectedSettingsGroupState(group);
    group.remove();
  }
}

function isCodexPpInjectedSettingsGroupPlacementValid(group: HTMLElement): boolean {
  return group.parentElement?.matches(SETTINGS_SIDEBAR_SELECTOR) === true;
}

function resetCodexPpInjectedSettingsGroupState(group: HTMLElement): void {
  if (state.navGroup === group || (state.navGroup && group.contains(state.navGroup))) {
    state.navGroup = null;
    state.navButtons = null;
    state.codexPlusPlusUpdateButton = null;
  }
  if (state.pagesGroup === group || (state.pagesGroup && group.contains(state.pagesGroup))) {
    state.pagesGroup = null;
    state.pagesGroupKey = null;
    for (const p of state.pages.values()) p.navButton = null;
  }
  if (state.sidebarRoot && state.sidebarRoot.contains(group)) {
    state.sidebarRoot = null;
  }
}

function findContentArea(): HTMLElement | null {
  const sidebar = findSidebarItemsGroup();
  return sidebar ? findSettingsContentPanel(sidebar, panel => codexPpVisibleBox(panel) !== null) : null;
}

function maybeDumpDom(): void {
  try {
    const sidebar = findSidebarItemsGroup();
    if (sidebar && !state.sidebarDumped) {
      state.sidebarDumped = true;
      const sbRoot = sidebar.parentElement ?? sidebar;
      plog(`codex sidebar HTML`, sbRoot.outerHTML.slice(0, 32000));
    }
    const content = findContentArea();
    if (!content) {
      if (state.fingerprint !== location.href) {
        state.fingerprint = location.href;
        plog("dom probe (no content)", {
          url: location.href,
          sidebar: sidebar ? describe(sidebar) : null,
        });
      }
      return;
    }
    let panel: HTMLElement | null = null;
    for (const child of Array.from(content.children) as HTMLElement[]) {
      if (child.dataset.codexpp === "tweaks-panel") continue;
      if (child.style.display === "none") continue;
      panel = child;
      break;
    }
    const activeNav = sidebar
      ? Array.from(sidebar.querySelectorAll<HTMLElement>("button, a")).find(
          (b) =>
            b.getAttribute("aria-current") === "page" ||
            b.getAttribute("data-active") === "true" ||
            b.getAttribute("aria-selected") === "true" ||
            b.classList.contains("active"),
        )
      : null;
    const heading = panel?.querySelector<HTMLElement>(
      "h1, h2, h3, [class*='heading']",
    );
    const fingerprint = `${activeNav?.textContent ?? ""}|${heading?.textContent ?? ""}|${panel?.children.length ?? 0}`;
    if (state.fingerprint === fingerprint) return;
    state.fingerprint = fingerprint;
    plog("dom probe", {
      url: location.href,
      activeNav: activeNav?.textContent?.trim() ?? null,
      heading: heading?.textContent?.trim() ?? null,
      content: describe(content),
    });
    if (panel) {
      const html = panel.outerHTML;
      plog(
        `codex panel HTML (${activeNav?.textContent?.trim() ?? "?"})`,
        html.slice(0, 32000),
      );
    }
  } catch (e) {
    plog("dom probe failed", String(e));
  }
}

function describe(el: HTMLElement): Record<string, unknown> {
  return {
    tag: el.tagName,
    cls: el.className.slice(0, 120),
    id: el.id || undefined,
    children: el.children.length,
    rect: (() => {
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    })(),
  };
}

function tweaksPath(): string {
  return (
    (window as unknown as { __codexpp_tweaks_dir__?: string }).__codexpp_tweaks_dir__ ??
    "<user dir>/tweaks"
  );
}
