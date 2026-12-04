import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { IpcMainInvokeEvent } from "electron";
import {
  findFileManagerRevealItem,
  nativeMenuScreenPoint,
  SHOW_CONTEXT_MENU_CHANNEL,
  WINDOWS_CONTEXT_MENU_ITEM_ID,
  WindowsShellContextMenu,
  withShellContextMenuItem,
  type ContextMenuItem,
  type WindowsShellContextMenuOptions,
} from "../src/windows-shell-context-menu";

const HELPER = "C:\\runtime\\native\\codexdc-shell-menu.exe";
const EVENT = {} as IpcMainInvokeEvent;

const fileMenu: ContextMenuItem[] = [
  { id: "workspace-file-open", label: "Open" },
  { id: "workspace-file-reveal-path", label: "Show in File Explorer" },
  { type: "separator" },
  { id: "workspace-file-copy-path", label: "Copy path" },
];

function fakeHelper(exitCode = 0) {
  const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
  queueMicrotask(() => {
    child.stderr.emit("data", Buffer.from("helper error\n"));
    child.emit("exit", exitCode);
  });
  return child;
}

function createMenu(overrides: Partial<WindowsShellContextMenuOptions> = {}) {
  const spawned: Array<{ executable: string; args: string[] }> = [];
  const warnings: string[] = [];
  const menu = new WindowsShellContextMenu({
    helperPath: HELPER,
    isEnabled: () => true,
    menuPoint: () => ({ x: 1200.4, y: 640.6 }),
    spawn: (executable, args) => {
      spawned.push({ executable, args });
      return fakeHelper();
    },
    logWarning: (message) => warnings.push(message),
    ...overrides,
  });
  return { menu, spawned, warnings };
}

function codexMenu(choice: string | null) {
  const shown: ContextMenuItem[][] = [];
  const listener = async (
    _event: IpcMainInvokeEvent,
    items: ContextMenuItem[],
    _position: { x: number; y: number } | null,
  ) => {
    shown.push(items);
    return { id: choice };
  };
  return { listener, shown };
}

test("the item goes after the top-level entry that contains the reveal item", () => {
  const openWithMenu: ContextMenuItem[] = [
    { id: "workspace-directory-tree-copy-path", label: "Copy path" },
    {
      id: "workspace-directory-tree-open-with",
      label: "Open with",
      submenu: [
        { id: "workspace-directory-tree-open-target-vscode", label: "VS Code" },
        { id: "workspace-directory-tree-open-target-fileManager", label: "File Explorer" },
      ],
    },
    { id: "workspace-directory-tree-delete", label: "Delete" },
  ];

  const reveal = findFileManagerRevealItem(openWithMenu);
  assert.deepEqual(reveal, { id: "workspace-directory-tree-open-target-fileManager", index: 1 });
  assert.deepEqual(
    withShellContextMenuItem(openWithMenu, reveal!.index).map((item) => item.id),
    [
      "workspace-directory-tree-copy-path",
      "workspace-directory-tree-open-with",
      WINDOWS_CONTEXT_MENU_ITEM_ID,
      "workspace-directory-tree-delete",
    ],
  );
});

test("disabled reveal items are ignored", () => {
  assert.equal(
    findFileManagerRevealItem([{ id: "open-in-file-manager", label: "Show", enabled: false }]),
    null,
  );
});

test("a top-level reveal item wins over the File Explorer target in Open with", () => {
  const chatFileLinkMenu: ContextMenuItem[] = [
    { id: "workspace-file-view-file", label: "Open file" },
    {
      id: "workspace-file-open-targets",
      label: "Open with",
      submenu: [{ id: "workspace-file-open-target-fileManager", label: "File Explorer" }],
    },
    { id: "workspace-file-copy-path", label: "Copy path" },
    { id: "workspace-file-reveal-path", label: "Open in Explorer" },
  ];

  assert.deepEqual(findFileManagerRevealItem(chatFileLinkMenu), {
    id: "workspace-file-reveal-path",
    index: 3,
  });
});

test("choosing the item reports the reveal item and shows the Explorer menu on reveal", async () => {
  const { menu, spawned } = createMenu();
  const codex = codexMenu(WINDOWS_CONTEXT_MENU_ITEM_ID);

  const result = await menu.wrap(codex.listener)(EVENT, fileMenu, { x: 10, y: 20 });

  assert.deepEqual(result, { id: "workspace-file-reveal-path" });
  assert.deepEqual(codex.shown[0].map((item) => item.id), [
    "workspace-file-open",
    "workspace-file-reveal-path",
    WINDOWS_CONTEXT_MENU_ITEM_ID,
    undefined,
    "workspace-file-copy-path",
  ]);
  assert.equal(menu.reveal("C:\\repo\\file.ts"), true);
  assert.deepEqual(spawned, [{ executable: HELPER, args: ["1200", "641", "C:\\repo\\file.ts"] }]);
  assert.equal(menu.reveal("C:\\repo\\file.ts"), false);
});

test("other choices pass through and leave reveals alone", async () => {
  const { menu, spawned } = createMenu();
  const codex = codexMenu("workspace-file-reveal-path");

  const result = await menu.wrap(codex.listener)(EVENT, fileMenu, null);

  assert.deepEqual(result, { id: "workspace-file-reveal-path" });
  assert.equal(menu.reveal("C:\\repo\\file.ts"), false);
  assert.deepEqual(spawned, []);
});

test("menus without a reveal item and the disabled setting keep Codex's items", async () => {
  const otherMenu: ContextMenuItem[] = [{ id: "rename-thread", label: "Rename" }];
  for (const [items, enabled] of [[otherMenu, true], [fileMenu, false]] as const) {
    const { menu } = createMenu({ isEnabled: () => enabled });
    const codex = codexMenu(null);

    await menu.wrap(codex.listener)(EVENT, [...items], null);

    assert.deepEqual(codex.shown, [items]);
  }
});

test("an expired request does not take over the reveal", async () => {
  let now = 1_000;
  const { menu, spawned } = createMenu({ now: () => now });

  await menu.wrap(codexMenu(WINDOWS_CONTEXT_MENU_ITEM_ID).listener)(EVENT, fileMenu, null);
  now += 10_001;

  assert.equal(menu.reveal("C:\\repo\\file.ts"), false);
  assert.deepEqual(spawned, []);
});

test("a helper failure is logged with its error output", async () => {
  const { menu, warnings } = createMenu({ spawn: () => fakeHelper(1) });

  await menu.wrap(codexMenu(WINDOWS_CONTEXT_MENU_ITEM_ID).listener)(EVENT, fileMenu, null);
  menu.reveal("C:\\repo\\file.ts");
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(warnings, [
    "Windows context menu exited with code 1 for C:\\repo\\file.ts: helper error",
  ]);
});

test("install wraps only the show-context-menu channel", async () => {
  const registered = new Map<string, (...args: never[]) => unknown>();
  const ipcMain = {
    handle(channel: string, listener: (...args: never[]) => unknown) {
      registered.set(channel, listener);
    },
  };
  const { menu } = createMenu();
  menu.install(ipcMain as never);
  const codex = codexMenu(WINDOWS_CONTEXT_MENU_ITEM_ID);
  const other = () => "other";

  ipcMain.handle(SHOW_CONTEXT_MENU_CHANNEL, codex.listener as never);
  ipcMain.handle("codexpp:get-config", other);

  assert.equal(registered.get("codexpp:get-config"), other);
  const wrapped = registered.get(SHOW_CONTEXT_MENU_CHANNEL) as typeof codex.listener;
  assert.notEqual(wrapped, codex.listener);
  assert.deepEqual(await wrapped(EVENT, fileMenu, null), { id: "workspace-file-reveal-path" });
});

test("menu points convert to physical pixels on the display that contains them", () => {
  const window = { getContentBounds: () => ({ x: 2000, y: 100, width: 800, height: 600 }) };
  const event = { sender: { getZoomFactor: () => 1.25 } } as unknown as IpcMainInvokeEvent;
  const displayPoints: Array<{ x: number; y: number }> = [];
  const electron = {
    BrowserWindow: { fromWebContents: () => window },
    screen: {
      getCursorScreenPoint: () => ({ x: 1950, y: 40 }),
      getDisplayNearestPoint: (point: { x: number; y: number }) => {
        displayPoints.push(point);
        return { bounds: { x: 1920, y: 0 }, nativeOrigin: { x: 1920, y: 0 }, scaleFactor: 1.5 };
      },
    },
  } as unknown as Parameters<typeof nativeMenuScreenPoint>[0];

  assert.deepEqual(nativeMenuScreenPoint(electron, event, { x: 10, y: 20 }), { x: 2058.75, y: 187.5 });
  assert.deepEqual(nativeMenuScreenPoint(electron, event, null), { x: 1965, y: 60 });
  assert.deepEqual(displayPoints, [{ x: 2012.5, y: 125 }, { x: 1950, y: 40 }]);
});
