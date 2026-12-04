/**
 * Browser side of web access. Loads before the desktop webview's own scripts
 * and gives it the `electronBridge` and window messages the official preload
 * would, relayed over a WebSocket to the hidden host window.
 */
import {
  BOOT_ELEMENT_ID,
  WEB_ACCESS_PATHS,
  splitPorts,
  type BrowserBoot,
  type BrowserMessage,
  type ServerMessage,
} from "./protocol";
import { decodeWire, encodeWire } from "./wire";

const boot = decodeWire(JSON.parse(document.getElementById(BOOT_ELEMENT_ID)!.textContent!)) as BrowserBoot;

// ── Socket ─────────────────────────────────────────────────────────────

const socketUrl = new URL(WEB_ACCESS_PATHS.socket, location.href);
socketUrl.protocol = location.protocol === "https:" ? "wss:" : "ws:";
socketUrl.searchParams.set("client", boot.clientId);
const socket = new WebSocket(socketUrl);
const unsent: string[] = [];

function send(message: BrowserMessage): void {
  const text = JSON.stringify(encodeWire(message));
  if (socket.readyState === WebSocket.CONNECTING) unsent.push(text);
  else socket.send(text);
}

socket.addEventListener("open", () => {
  for (const text of unsent.splice(0)) socket.send(text);
});
socket.addEventListener("message", (event) => receive(decodeWire(JSON.parse(event.data as string)) as ServerMessage));
socket.addEventListener("close", showDisconnected);

function receive(message: ServerMessage): void {
  switch (message.type) {
    case "result": {
      const call = pendingCalls.get(message.result.id)!;
      pendingCalls.delete(message.result.id);
      if ("error" in message.result) call.reject(new Error(message.result.error));
      else call.resolve(message.result.value);
      return;
    }
    case "view-message":
      dispatchToPage(message.data, []);
      return;
    case "worker-message":
      for (const listener of workerListeners.get(message.workerId) ?? []) listener(message.data);
      return;
    case "ports-for-view":
      dispatchToPage(message.data, message.portIds.map((portId) => {
        const { port1, port2 } = new MessageChannel();
        relayPort(port1, portId);
        return port2;
      }));
      return;
    case "port-message":
      ports.get(message.portId)!.postMessage(message.data);
      return;
  }
}

/** Delivers a message the way the official preload does, as an event on the page's window. */
function dispatchToPage(data: unknown, transferred: MessagePort[]): void {
  window.dispatchEvent(new MessageEvent("message", { data, origin: location.origin, source: window, ports: transferred }));
}

// ── Message ports ──────────────────────────────────────────────────────

const ports = new Map<string, MessagePort>();
let nextPortId = 1;

function relayPort(port: MessagePort, portId: string): void {
  ports.set(portId, port);
  port.onmessage = (event) => send({ type: "port-message", portId, data: event.data });
}

// The page connects to the app host and app-server managers by posting ports to
// its own window for the preload to pick up. Events dispatched above are
// untrusted, so they never come back this way.
window.addEventListener("message", (event) => {
  if (!event.isTrusted || event.source !== window || event.ports.length === 0) return;
  const portIds = event.ports.map((port) => {
    const portId = `b${nextPortId++}`;
    relayPort(port, portId);
    return portId;
  });
  send({ type: "ports-from-view", message: splitPorts(event.data, event.ports), portIds });
});

// ── Bridge ─────────────────────────────────────────────────────────────

const pendingCalls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
let nextCallId = 1;

function call(method: string, args: unknown[], sentryNamespace?: string): Promise<unknown> {
  const id = nextCallId++;
  return new Promise((resolve, reject) => {
    pendingCalls.set(id, { resolve, reject });
    send({ type: "call", call: { id, method, args, sentryNamespace } });
  });
}

const workerListeners = new Map<string, Set<(data: unknown) => void>>();

function subscribeToWorkerMessages(workerId: string, listener: (data: unknown) => void): () => void {
  let listeners = workerListeners.get(workerId);
  if (!listeners) {
    listeners = new Set();
    workerListeners.set(workerId, listeners);
    send({ type: "subscribe-worker", workerId });
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || workerListeners.get(workerId) !== listeners) return;
    workerListeners.delete(workerId);
    send({ type: "unsubscribe-worker", workerId });
  };
}

const darkScheme = matchMedia("(prefers-color-scheme: dark)");
const systemThemeVariant = () => (darkScheme.matches ? "dark" : "light");

const { snapshot } = boot;
const bridge: Record<string, unknown> = { ...snapshot.values };
for (const method of snapshot.methods) bridge[method] = (...args: unknown[]) => call(method, args);
for (const [getter, value] of Object.entries(snapshot.getters)) bridge[getter] = () => value;
Object.assign(bridge, {
  getPreloadStartedAtMs: () => performance.timeOrigin,
  getSystemThemeVariant: systemThemeVariant,
  subscribeToSystemThemeVariant: (listener: () => void) => {
    darkScheme.addEventListener("change", listener);
    return () => darkScheme.removeEventListener("change", listener);
  },
  subscribeToWorkerMessages,
  // Browser files have no local path, and native drags cannot start from a browser tab.
  getPathForFile: () => null,
  startFileDrag: () => false,
  startLinkDrag: () => {},
});
// Without these the page uses its own DOM context menus and drop handling.
delete bridge.showContextMenu;
delete bridge.readDraggedImage;

Object.assign(document.documentElement.dataset, snapshot.dataset, { theme: systemThemeVariant() });

// Renderer error reporting goes through the desktop like it does in a desktop window.
const sentryIpc = Object.fromEntries(Object.entries(snapshot.sentryIpc).map(([namespace, methods]) => [
  namespace,
  Object.fromEntries(methods.map((method) => [method, (...args: unknown[]) => void call(method, args, namespace)])),
]));

Object.assign(window, { codexWindowType: bridge.windowType, electronBridge: bridge, __SENTRY_IPC__: sentryIpc });

// crypto.randomUUID only exists in secure contexts, and plain HTTP from another device is not one.
if (!window.isSecureContext) {
  crypto.randomUUID = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as ReturnType<Crypto["randomUUID"]>;
  };
}

function showDisconnected(): void {
  for (const pending of pendingCalls.values()) pending.reject(new Error("Disconnected from Codex-DC."));
  pendingCalls.clear();
  const banner = document.createElement("div");
  banner.setAttribute("role", "alert");
  banner.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;align-items:center;gap:12px;" +
    "padding:10px 12px 10px 16px;border-radius:12px;background:#1f1f1f;color:#fff;font:14px/20px system-ui,sans-serif;" +
    "box-shadow:0 8px 24px rgb(0 0 0 / 0.3)";
  banner.textContent = "Disconnected from Codex-DC.";
  const reload = document.createElement("button");
  reload.textContent = "Reload";
  reload.style.cssText = "border:0;border-radius:8px;padding:4px 10px;background:#fff;color:#1f1f1f;font:inherit;cursor:pointer";
  reload.addEventListener("click", () => location.reload());
  banner.append(reload);
  document.documentElement.append(banner);
}
