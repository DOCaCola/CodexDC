/**
 * Preload side of a web access host window: a hidden about:blank window whose
 * official preload provides `electronBridge` for a browser tab. Calls arrive
 * from the main process and run against the bridge in the main world; messages
 * the preload would deliver to the page go back to the main process.
 */
import { contextBridge, ipcRenderer } from "electron";
import {
  HOST_CHANNELS,
  WEB_ACCESS_HOST_ARGUMENT,
  joinPorts,
  type BridgeCall,
  type BridgeResult,
  type BridgeSnapshot,
  type PortMessage,
} from "../web-access/protocol";

type Bridge = Record<string, (...args: unknown[]) => unknown>;
type MainWorld = { electronBridge: Bridge; __SENTRY_IPC__: Record<string, Bridge> };

export function isWebAccessHost(): boolean {
  return process.argv.includes(WEB_ACCESS_HOST_ARGUMENT);
}

/** Runs `func` in the page's main world. It is serialized, so it may only use its arguments and globals. */
function inMainWorld<T>(func: (...args: any[]) => T, args: unknown[] = []): T {
  return contextBridge.executeInMainWorld({ func, args });
}

function takeSnapshot(): BridgeSnapshot {
  const { electronBridge: bridge, __SENTRY_IPC__: sentryIpc } = window as unknown as MainWorld;
  const snapshot: BridgeSnapshot = {
    values: {},
    getters: {},
    methods: [],
    dataset: { ...document.documentElement.dataset } as Record<string, string>,
    sentryIpc: Object.fromEntries(Object.entries(sentryIpc).map(([namespace, api]) => [namespace, Object.keys(api)])),
  };
  for (const [name, member] of Object.entries(bridge)) {
    if (typeof member !== "function") {
      snapshot.values[name] = member;
      continue;
    }
    // Synchronous getters must stay synchronous in the browser, so their values travel with the snapshot.
    if (/^(get|is|uses)[A-Z]/.test(name)) {
      try {
        const value = member();
        if (value instanceof Promise) value.catch(() => {});
        else {
          snapshot.getters[name] = value;
          continue;
        }
      } catch {
        // Needs arguments; the browser calls it remotely.
      }
    }
    snapshot.methods.push(name);
  }
  return snapshot;
}

async function runCall({ id, method, args, sentryNamespace }: BridgeCall): Promise<BridgeResult> {
  try {
    const value = await inMainWorld(
      (name: string, callArgs: unknown[], namespace: string | undefined) => {
        const world = window as unknown as MainWorld;
        const target = namespace === undefined ? world.electronBridge : world.__SENTRY_IPC__[namespace]!;
        return target[name]!(...callArgs);
      },
      [method, args, sentryNamespace],
    );
    return { id, value };
  } catch (error) {
    return { id, error: error instanceof Error ? error.message : String(error) };
  }
}

function forwardPortsToView(data: unknown, ports: MessagePort[]): void {
  ipcRenderer.postMessage(HOST_CHANNELS.portsForView, data, ports);
}

export function startWebAccessHost(): void {
  window.addEventListener("load", () => {
    ipcRenderer.send(HOST_CHANNELS.ready, inMainWorld(takeSnapshot));
  }, { once: true });

  ipcRenderer.on(HOST_CHANNELS.call, async (_event, call: BridgeCall) => {
    ipcRenderer.send(HOST_CHANNELS.result, await runCall(call));
  });

  const workerSubscriptions = new Map<string, () => void>();
  ipcRenderer.on(HOST_CHANNELS.subscribeWorker, (_event, workerId: string) => {
    const forward = (data: unknown) => ipcRenderer.send(HOST_CHANNELS.workerMessage, workerId, data);
    workerSubscriptions.set(workerId, inMainWorld(
      (id: string, listener: (data: unknown) => void) =>
        (window as unknown as MainWorld).electronBridge.subscribeToWorkerMessages!(id, listener) as () => void,
      [workerId, forward],
    ));
  });
  ipcRenderer.on(HOST_CHANNELS.unsubscribeWorker, (_event, workerId: string) => {
    workerSubscriptions.get(workerId)!();
    workerSubscriptions.delete(workerId);
  });

  // The official preload dispatches app messages for the page as untrusted
  // events. Trusted ones are the port handshakes posted below.
  window.addEventListener("message", (event) => {
    if (event.isTrusted || event.source !== window) return;
    ipcRenderer.send(HOST_CHANNELS.viewMessage, event.data);
  });

  ipcRenderer.on(HOST_CHANNELS.portsFromView, (event, message: PortMessage) => {
    window.postMessage(joinPorts(message, event.ports), "*", event.ports);
  });

  // The official preload posts these to the page with window.location.origin as
  // the target, which an about:blank window does not have, so the host takes them
  // straight from IPC in the shape that preload would post.
  ipcRenderer.on("codex_desktop:git-worker-port", (event, data: { requestId: unknown; closed: unknown }) => {
    forwardPortsToView({ type: "codex_desktop:git-worker-port", requestId: data.requestId, closed: data.closed }, event.ports);
  });
  ipcRenderer.on("codex_desktop:mcp-app-sandbox-host-message", (event, data: unknown) => {
    forwardPortsToView(data, event.ports);
  });
}
