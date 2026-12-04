/**
 * Messages between the web access server (main process), the hidden host
 * window that runs the official preload, and the browser tab.
 */

/** Renderer argument that marks a hidden window as a web access host. */
export const WEB_ACCESS_HOST_ARGUMENT = "--codexdc-web-access-host";

/** IPC channels between the main process and a host window's preload. */
export const HOST_CHANNELS = {
  /** host → main: the bridge snapshot, once the official preload has run. */
  ready: "codexdc:web-access-host:ready",
  /** main → host: call an `electronBridge` method. */
  call: "codexdc:web-access-host:call",
  /** host → main: the outcome of a call. */
  result: "codexdc:web-access-host:result",
  /** main → host: start or stop forwarding messages for a worker. */
  subscribeWorker: "codexdc:web-access-host:subscribe-worker",
  unsubscribeWorker: "codexdc:web-access-host:unsubscribe-worker",
  /** host → main: a message the official preload dispatched to the page. */
  viewMessage: "codexdc:web-access-host:view-message",
  /** host → main: a worker message for the page. */
  workerMessage: "codexdc:web-access-host:worker-message",
  /** host → main: a message that hands message ports to the page. */
  portsForView: "codexdc:web-access-host:ports-for-view",
  /** main → host: a page message that hands message ports to the preload. */
  portsFromView: "codexdc:web-access-host:ports-from-view",
} as const;

/** The official `electronBridge`, split into what the browser can copy and what it must call. */
export interface BridgeSnapshot {
  /** Non-function members. */
  values: Record<string, unknown>;
  /** Results of synchronous getters, which the browser serves locally. */
  getters: Record<string, unknown>;
  /** Members the browser calls through the host. */
  methods: string[];
  /** `document.documentElement.dataset` as set by the official preload. */
  dataset: Record<string, string>;
  /** Method names per namespace of the preload's `__SENTRY_IPC__` global. */
  sentryIpc: Record<string, string[]>;
}

export interface BridgeCall {
  id: number;
  method: string;
  args: unknown[];
  /** Calls a `__SENTRY_IPC__` namespace instead of `electronBridge`. */
  sentryNamespace?: string;
}

export type BridgeResult = { id: number; value: unknown } | { id: number; error: string };

/**
 * A window message carrying message ports. `portFields` names the top-level
 * data fields that held a port, in transfer-list order, so the receiver can put
 * the transferred ports back.
 */
export interface PortMessage {
  data: Record<string, unknown>;
  portFields: Array<string | null>;
}

/** Data the server embeds in index.html for the browser client. */
export interface BrowserBoot {
  clientId: string;
  snapshot: BridgeSnapshot;
}

export const WEB_ACCESS_PATHS = {
  login: "/codexdc-web/login",
  client: "/codexdc-web/client.js",
  socket: "/codexdc-web/socket",
} as const;

export const BOOT_ELEMENT_ID = "codexdc-web-access-boot";

/** Browser → server WebSocket messages. */
export type BrowserMessage =
  | { type: "call"; call: BridgeCall }
  | { type: "subscribe-worker"; workerId: string }
  | { type: "unsubscribe-worker"; workerId: string }
  | { type: "ports-from-view"; message: PortMessage; portIds: string[] }
  | { type: "port-message"; portId: string; data: unknown };

/** Server → browser WebSocket messages. */
export type ServerMessage =
  | { type: "result"; result: BridgeResult }
  | { type: "view-message"; data: unknown }
  | { type: "worker-message"; workerId: string; data: unknown }
  | { type: "ports-for-view"; data: unknown; portIds: string[] }
  | { type: "port-message"; portId: string; data: unknown };

/** Splits ports out of a message's top-level fields. */
export function splitPorts(data: Record<string, unknown>, ports: readonly unknown[]): PortMessage {
  const rest = { ...data };
  const portFields = ports.map((port) => {
    const field = Object.keys(rest).find((key) => rest[key] === port) ?? null;
    if (field !== null) delete rest[field];
    return field;
  });
  return { data: rest, portFields };
}

/** Reverses {@link splitPorts} with the transferred ports. */
export function joinPorts(message: PortMessage, ports: readonly unknown[]): Record<string, unknown> {
  const data = { ...message.data };
  message.portFields.forEach((field, index) => {
    if (field !== null) data[field] = ports[index];
  });
  return data;
}
