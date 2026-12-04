import type { BrowserWindow, IpcMain, IpcMainInvokeEvent, Point, Screen } from "electron";

/**
 * Adds "Show Windows context menu" to Codex menus that contain a
 * "Show in File Explorer" item. Codex builds those menus in the renderer and
 * shows them through one main-process IPC handler. When the user picks the
 * added item, the handler reports the reveal item as chosen, so Codex resolves
 * the path exactly as it does for a normal reveal. The next file reveal is
 * then handed to codexdc-shell-menu.exe, which shows the Explorer context menu
 * for that path at the point where the Codex menu was opened.
 */

export const SHOW_CONTEXT_MENU_CHANNEL = "codex_desktop:show-context-menu";
export const WINDOWS_CONTEXT_MENU_ITEM_ID = "codexdc-show-windows-context-menu";
const WINDOWS_CONTEXT_MENU_LABEL = "Show Windows context menu";
const REQUEST_LIFETIME_MS = 10_000;

const FILE_MANAGER_REVEAL_IDS = new Set([
  "workspace-file-reveal-path",
  "reveal-project-folder",
  "open-in-file-manager",
  "fileManager",
]);
const FILE_MANAGER_OPEN_WITH_SUFFIX = "-target-fileManager";

export interface ContextMenuItem {
  id?: string;
  type?: string;
  label?: string;
  enabled?: boolean;
  submenu?: ContextMenuItem[];
}

export interface MenuPosition {
  x: number;
  y: number;
}

type ShowContextMenuListener = (
  event: IpcMainInvokeEvent,
  items: ContextMenuItem[],
  position: MenuPosition | null,
  ...rest: unknown[]
) => unknown;

interface HelperProcess {
  stderr: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null) => void): unknown;
}

export interface WindowsShellContextMenuOptions {
  helperPath: string;
  isEnabled(): boolean;
  menuPoint(event: IpcMainInvokeEvent, position: MenuPosition | null): Point;
  spawn(
    executable: string,
    args: string[],
    options: { stdio: ["ignore", "ignore", "pipe"] },
  ): HelperProcess;
  now?(): number;
  logWarning(message: string, error?: unknown): void;
}

/**
 * Finds the reveal item the added entry stands in for. A top-level reveal item
 * wins over one inside an "Open with" submenu, so the entry sits next to
 * "Show in File Explorer". `index` is the top-level item to insert after.
 */
export function findFileManagerRevealItem(
  items: ContextMenuItem[],
): { id: string; index: number } | null {
  const topLevelIndex = items.findIndex(
    (item) => isUsable(item) && item.id != null && isFileManagerRevealId(item.id),
  );
  if (topLevelIndex !== -1) return { id: items[topLevelIndex].id!, index: topLevelIndex };
  for (const [index, item] of items.entries()) {
    const id = fileManagerRevealId(item);
    if (id != null) return { id, index };
  }
  return null;
}

function fileManagerRevealId(item: ContextMenuItem): string | null {
  if (!isUsable(item)) return null;
  if (item.id != null && isFileManagerRevealId(item.id)) return item.id;
  for (const child of item.submenu ?? []) {
    const id = fileManagerRevealId(child);
    if (id != null) return id;
  }
  return null;
}

function isUsable(item: ContextMenuItem): boolean {
  return item.type !== "separator" && item.enabled !== false;
}

function isFileManagerRevealId(id: string): boolean {
  return FILE_MANAGER_REVEAL_IDS.has(id) || id.endsWith(FILE_MANAGER_OPEN_WITH_SUFFIX);
}

export function withShellContextMenuItem(
  items: ContextMenuItem[],
  index: number,
): ContextMenuItem[] {
  return [
    ...items.slice(0, index + 1),
    { id: WINDOWS_CONTEXT_MENU_ITEM_ID, label: WINDOWS_CONTEXT_MENU_LABEL, enabled: true },
    ...items.slice(index + 1),
  ];
}

export class WindowsShellContextMenu {
  private pending: { point: Point; expiresAt: number } | null = null;
  private readonly now: () => number;

  constructor(private readonly options: WindowsShellContextMenuOptions) {
    this.now = options.now ?? Date.now;
  }

  install(ipcMain: Pick<IpcMain, "handle">): void {
    const stockHandle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = (channel, listener) => {
      if (channel !== SHOW_CONTEXT_MENU_CHANNEL) return stockHandle(channel, listener);
      return stockHandle(channel, this.wrap(listener as ShowContextMenuListener));
    };
  }

  wrap(listener: ShowContextMenuListener): ShowContextMenuListener {
    return async (event, items, position, ...rest) => {
      this.pending = null;
      const reveal = findFileManagerRevealItem(items);
      if (reveal == null || !this.options.isEnabled()) {
        return listener(event, items, position, ...rest);
      }

      const point = this.options.menuPoint(event, position);
      const result = await listener(
        event,
        withShellContextMenuItem(items, reveal.index),
        position,
        ...rest,
      );
      if ((result as { id?: unknown } | null)?.id !== WINDOWS_CONTEXT_MENU_ITEM_ID) return result;

      this.pending = { point, expiresAt: this.now() + REQUEST_LIFETIME_MS };
      return { id: reveal.id };
    };
  }

  /** File reveal handler. Shows the Explorer context menu when the user requested it. */
  reveal = (path: string): boolean => {
    const request = this.pending;
    this.pending = null;
    if (request == null || this.now() > request.expiresAt) return false;

    const args = [String(Math.round(request.point.x)), String(Math.round(request.point.y)), path];
    const child = this.options.spawn(this.options.helperPath, args, {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) => {
      this.options.logWarning(`Windows context menu failed for ${path}`, error);
    });
    child.once("exit", (code) => {
      if (code === 0) return;
      this.options.logWarning(
        `Windows context menu exited with code ${code} for ${path}: ${stderr.trim()}`,
      );
    });
    return true;
  };
}

/**
 * Physical screen point of a Codex context menu, matching Codex's own
 * Menu.popup placement. The Owl host has no screen.dipToScreenPoint, so the
 * point is converted with the geometry of the display that contains it.
 */
export function nativeMenuScreenPoint(
  electron: { BrowserWindow: typeof BrowserWindow; screen: Screen },
  event: IpcMainInvokeEvent,
  position: MenuPosition | null,
): Point {
  const window = electron.BrowserWindow.fromWebContents(event.sender);
  let point = electron.screen.getCursorScreenPoint();
  if (position != null && window != null) {
    const content = window.getContentBounds();
    const zoom = event.sender.getZoomFactor();
    point = { x: content.x + position.x * zoom, y: content.y + position.y * zoom };
  }
  const display = electron.screen.getDisplayNearestPoint(point);
  return {
    x: display.nativeOrigin.x + (point.x - display.bounds.x) * display.scaleFactor,
    y: display.nativeOrigin.y + (point.y - display.bounds.y) * display.scaleFactor,
  };
}
