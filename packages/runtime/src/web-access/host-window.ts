import { BrowserWindow, ipcMain, type IpcMainEvent, type MessagePortMain } from "electron";
import {
  HOST_CHANNELS,
  WEB_ACCESS_HOST_ARGUMENT,
  type BridgeCall,
  type BridgeResult,
  type BridgeSnapshot,
  type PortMessage,
} from "./protocol";

/** The parts of the desktop window manager and window services a host window needs. */
export interface HostWindowManager {
  getRendererPreferences(appearance: string): Electron.WebPreferences;
  registerWindow(
    window: BrowserWindow,
    hostId: string,
    primary: boolean,
    appearance: string,
    appServerEvents: "all",
  ): void;
  /** Opens a normal desktop window. */
  openDesktopWindow(): void;
}

export interface HostEvents {
  result(result: BridgeResult): void;
  viewMessage(data: unknown): void;
  workerMessage(workerId: string, data: unknown): void;
  portsForView(data: unknown, ports: MessagePortMain[]): void;
  closed(): void;
}

const READY_TIMEOUT_MS = 20_000;

/** Host windows by web contents id, so IPC from any other sender is ignored. */
const hosts = new Map<number, HostWindow>();
const hostFor = (event: IpcMainEvent) => hosts.get(event.sender.id);

ipcMain.on(HOST_CHANNELS.ready, (event, snapshot: BridgeSnapshot) => hostFor(event)?.markReady(snapshot));
ipcMain.on(HOST_CHANNELS.result, (event, result: BridgeResult) => hostFor(event)?.events.result(result));
ipcMain.on(HOST_CHANNELS.viewMessage, (event, data: unknown) => hostFor(event)?.events.viewMessage(data));
ipcMain.on(HOST_CHANNELS.workerMessage, (event, workerId: string, data: unknown) =>
  hostFor(event)?.events.workerMessage(workerId, data));
ipcMain.on(HOST_CHANNELS.portsForView, (event, data: unknown) => hostFor(event)?.events.portsForView(data, event.ports));

/**
 * A hidden desktop window that stands in for one browser tab. It is registered
 * with the window manager as a primary app window, which the desktop requires
 * before it starts the app in a window. It gets its own app view and app-server
 * events, and its preload owns the official `electronBridge`.
 */
export class HostWindow {
  readonly ready: Promise<BridgeSnapshot>;
  private readonly window: BrowserWindow;
  private settleReady!: { resolve(snapshot: BridgeSnapshot): void; reject(error: Error): void };

  constructor(windowManager: HostWindowManager, readonly events: HostEvents) {
    const preferences = windowManager.getRendererPreferences("secondary");
    this.window = new BrowserWindow({
      show: false,
      webPreferences: {
        ...preferences,
        // The window is never shown, but it serves a live page in the browser.
        backgroundThrottling: false,
        additionalArguments: [...(preferences.additionalArguments ?? []), WEB_ACCESS_HOST_ARGUMENT],
      },
    });
    this.ready = new Promise((resolve, reject) => {
      this.settleReady = { resolve, reject };
    });
    const timeout = setTimeout(() => {
      this.settleReady.reject(new Error("The Codex window for web access did not start in time."));
      this.dispose();
    }, READY_TIMEOUT_MS);
    void this.ready.then(() => clearTimeout(timeout), () => clearTimeout(timeout));

    const webContentsId = this.window.webContents.id;
    hosts.set(webContentsId, this);
    this.window.on("closed", () => {
      hosts.delete(webContentsId);
      this.settleReady.reject(new Error("The Codex window for web access closed."));
      events.closed();
    });
    this.window.webContents.on("render-process-gone", () => this.dispose());
    // As a primary window the host can be picked when Codex shows its window, for
    // example on a Dock click after every desktop window closed. It has no
    // surface of its own, so showing it opens a normal desktop window instead.
    this.window.show = this.window.showInactive = () => windowManager.openDesktopWindow();
    this.window.focus = () => {};
    windowManager.registerWindow(this.window, "local", true, "secondary", "all");
    void this.window.loadURL("about:blank");
  }

  markReady(snapshot: BridgeSnapshot): void {
    this.settleReady.resolve(snapshot);
  }

  call(call: BridgeCall): void {
    this.window.webContents.send(HOST_CHANNELS.call, call);
  }

  subscribeWorker(workerId: string): void {
    this.window.webContents.send(HOST_CHANNELS.subscribeWorker, workerId);
  }

  unsubscribeWorker(workerId: string): void {
    this.window.webContents.send(HOST_CHANNELS.unsubscribeWorker, workerId);
  }

  portsFromView(message: PortMessage, ports: MessagePortMain[]): void {
    this.window.webContents.postMessage(HOST_CHANNELS.portsFromView, message, ports);
  }

  dispose(): void {
    if (!this.window.isDestroyed()) this.window.destroy();
  }
}
