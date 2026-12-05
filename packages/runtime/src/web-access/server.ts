import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { extname, isAbsolute, join, relative } from "node:path";
import { pipeline, Readable } from "node:stream";
import { createGzip } from "node:zlib";
import { MessageChannelMain, type MessagePortMain } from "electron";
import { patchRendererScript } from "../activity-image-previews";
import { LoginThrottle, SessionStore, sessionCookie, sessionToken, verifyPassword, type PasswordHash } from "./auth";
import { HostWindow, type HostWindowManager } from "./host-window";
import { BOOT_ELEMENT_ID, WEB_ACCESS_PATHS, type BrowserBoot, type BrowserMessage, type ServerMessage } from "./protocol";
import { acceptWebSocket, isWebSocketRequest, rejectUpgrade, type WebSocketConnection } from "./websocket";
import { decodeWire, encodeWire } from "./wire";

export const DEFAULT_WEB_ACCESS_PORT = 8765;
const MAX_BROWSERS = 8;
const CONNECT_TIMEOUT_MS = 30_000;
const MAX_LOGIN_BODY_BYTES = 4096;

export interface WebAccessSettings {
  enabled: boolean;
  port: number;
  allowNetwork: boolean;
  password: PasswordHash | null;
}

export interface WebAccessStatus {
  running: boolean;
  error: string | null;
  urls: string[];
  browsers: number;
}

type Log = (level: "info" | "warn" | "error", ...args: unknown[]) => void;

interface WebAccessServerOptions {
  /** Directory the desktop serves as app://-/ */
  webviewRoot: string;
  clientScriptPath: string;
  windowManager(): HostWindowManager;
  log: Log;
}

/**
 * Serves the desktop webview to browsers behind a password. Each browser tab
 * gets a hidden host window whose preload relays the official bridge.
 */
export class WebAccessServer {
  private server: Server | null = null;
  private listening: { port: number; allowNetwork: boolean } | null = null;
  private error: string | null = null;
  private password: PasswordHash | null = null;
  private readonly sessions = new SessionStore();
  private readonly throttle = new LoginThrottle();
  private readonly clients = new Map<string, BrowserClient>();
  private applying = Promise.resolve();

  constructor(private readonly options: WebAccessServerOptions) {}

  configure(settings: WebAccessSettings): Promise<void> {
    this.applying = this.applying.then(() => this.apply(settings));
    return this.applying;
  }

  status(): WebAccessStatus {
    return {
      running: this.listening !== null,
      error: this.error,
      urls: this.listening ? addresses(this.listening.port, this.listening.allowNetwork) : [],
      browsers: this.clients.size,
    };
  }

  private async apply(settings: WebAccessSettings): Promise<void> {
    if (settings.password?.hash !== this.password?.hash) {
      // A new password signs every browser out.
      this.sessions.clear();
      this.closeClients();
    }
    this.password = settings.password;
    const wanted = settings.enabled && settings.password ? { port: settings.port, allowNetwork: settings.allowNetwork } : null;
    const unchanged = wanted !== null && this.listening !== null &&
      wanted.port === this.listening.port && wanted.allowNetwork === this.listening.allowNetwork;
    if (unchanged) return;
    await this.stop();
    if (!wanted) return;
    try {
      await this.listen(wanted.port, wanted.allowNetwork);
      this.listening = wanted;
      this.options.log("info", `web access listening on port ${wanted.port}`, { allowNetwork: wanted.allowNetwork });
    } catch (error) {
      this.error = (error as Error).message;
      this.options.log("warn", "web access failed to start:", this.error);
    }
  }

  private listen(port: number, allowNetwork: boolean): Promise<void> {
    const server = createServer((request, response) => {
      this.handle(request, response).catch((error: Error) => {
        this.options.log("warn", "web access request failed:", request.url, error.message);
        if (response.headersSent) response.destroy();
        else sendText(response, 500, error.message);
      });
    });
    server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => this.upgrade(request, socket, head));
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, allowNetwork ? "::" : "127.0.0.1", () => {
        server.off("error", reject);
        server.on("error", (error) => this.options.log("warn", "web access server error:", error.message));
        this.server = server;
        resolve();
      });
    });
  }

  private async stop(): Promise<void> {
    this.closeClients();
    this.error = null;
    this.listening = null;
    const server = this.server;
    if (!server) return;
    this.server = null;
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }

  private closeClients(): void {
    for (const client of this.clients.values()) client.close();
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    if (pathname === WEB_ACCESS_PATHS.login) return this.login(request, response);
    if (request.method !== "GET") return sendText(response, 405, "Method not allowed.");
    const isApp = pathname === "/" || pathname === "/index.html";
    if (!this.sessions.isValid(sessionToken(request.headers.cookie))) {
      if (isApp) return redirect(response, WEB_ACCESS_PATHS.login);
      return sendText(response, 401, "Sign in to Codex-DC web access first.");
    }
    if (isApp) return this.serveApp(response);
    if (pathname === WEB_ACCESS_PATHS.client) return serveFile(this.options.clientScriptPath, request, response, "no-cache");
    return this.serveWebview(pathname, request, response);
  }

  private async login(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === "GET") return sendLoginPage(response, 200);
    if (request.method !== "POST") return sendText(response, 405, "Method not allowed.");
    const address = request.socket.remoteAddress ?? "";
    const retryAfter = this.throttle.retryAfter(address);
    if (retryAfter > 0) {
      return sendLoginPage(response, 429, `Too many attempts. Try again in ${Math.ceil(retryAfter / 60_000)} min.`);
    }
    const password = new URLSearchParams(await readBody(request, MAX_LOGIN_BODY_BYTES)).get("password") ?? "";
    if (!(await verifyPassword(password, this.password!))) {
      this.throttle.fail(address);
      return sendLoginPage(response, 401, "Incorrect password.");
    }
    this.throttle.succeed(address);
    response.writeHead(303, {
      Location: "/",
      "Set-Cookie": sessionCookie(this.sessions.create()),
      "Cache-Control": "no-store",
    });
    response.end();
  }

  private async serveApp(response: ServerResponse): Promise<void> {
    if (this.clients.size >= MAX_BROWSERS) {
      return sendText(response, 503, `Web access serves up to ${MAX_BROWSERS} browser tabs at a time. Close one, then reload.`);
    }
    const client = new BrowserClient(this.options.windowManager(), this.options.log, () => this.clients.delete(client.id));
    this.clients.set(client.id, client);
    const [snapshot, html] = await Promise.all([
      client.host.ready,
      readFile(join(this.options.webviewRoot, "index.html"), "utf8"),
    ]);
    if (!html.includes("<head>")) throw new Error("The desktop index.html has no <head> to load web access into.");
    const boot: BrowserBoot = { clientId: client.id, snapshot };
    // The desktop CSP only runs same-origin scripts, so boot data travels as an inert JSON block.
    const json = JSON.stringify(encodeWire(boot)).replace(/</g, "\\u003c");
    const tags = `<script type="application/json" id="${BOOT_ELEMENT_ID}">${json}</script>` +
      `<script src="${WEB_ACCESS_PATHS.client}"></script>`;
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    response.end(html.replace("<head>", `<head>${tags}`));
  }

  private async serveWebview(pathname: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const root = this.options.webviewRoot;
    const file = join(root, decodeURIComponent(pathname));
    const inside = relative(root, file);
    if (inside.startsWith("..") || isAbsolute(inside)) return sendText(response, 404, "Not found.");
    // Hashed asset names change with every desktop build.
    const cacheControl = pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
    if (extname(file) !== ".js") return serveFile(file, request, response, cacheControl);
    // Scripts get the renderer patches that desktop windows load through app://.
    const source = await readFile(file, "utf8").catch(() => null);
    if (source === null) return sendText(response, 404, "Not found.");
    sendScript(request, response, patchRendererScript(pathname, source, (message) => this.options.log("warn", message)), cacheControl);
  }

  private upgrade(request: IncomingMessage, socket: Socket, head: Buffer): void {
    const url = new URL(request.url ?? "/", "http://localhost");
    const client = this.clients.get(url.searchParams.get("client") ?? "");
    const authorized = url.pathname === WEB_ACCESS_PATHS.socket &&
      this.sessions.isValid(sessionToken(request.headers.cookie)) &&
      isSameOrigin(request) &&
      client !== undefined &&
      !client.connected;
    if (!authorized) return rejectUpgrade(socket, 403, "Forbidden");
    if (!isWebSocketRequest(request)) return rejectUpgrade(socket, 400, "Bad Request");
    client.connect(request, socket, head);
  }
}

/**
 * One browser tab: its hidden host window, its socket, and the message ports
 * relayed between them.
 */
class BrowserClient {
  readonly id = randomBytes(16).toString("hex");
  readonly host: HostWindow;
  private socket: WebSocketConnection | null = null;
  /** Messages from the host before the browser connects. */
  private readonly outbox: string[] = [];
  private readonly ports = new Map<string, MessagePortMain>();
  private nextPortId = 1;
  private closed = false;
  private readonly connectTimeout: NodeJS.Timeout;

  constructor(windowManager: HostWindowManager, private readonly log: Log, private readonly onClosed: () => void) {
    this.host = new HostWindow(windowManager, {
      result: (result) => this.send({ type: "result", result }),
      viewMessage: (data) => this.send({ type: "view-message", data }),
      workerMessage: (workerId, data) => this.send({ type: "worker-message", workerId, data }),
      portsForView: (data, ports) => this.send({
        type: "ports-for-view",
        data,
        portIds: ports.map((port) => this.relayPort(port, `m${this.nextPortId++}`)),
      }),
      closed: () => this.close(),
    });
    this.host.ready.catch(() => this.close());
    this.connectTimeout = setTimeout(() => this.close(), CONNECT_TIMEOUT_MS);
  }

  get connected(): boolean {
    return this.socket !== null;
  }

  connect(request: IncomingMessage, socket: Socket, head: Buffer): void {
    clearTimeout(this.connectTimeout);
    this.socket = acceptWebSocket(request, socket, head, {
      text: (text) => this.receive(text),
      close: () => this.close(),
    });
    for (const text of this.outbox.splice(0)) this.socket.send(text);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.connectTimeout);
    for (const port of this.ports.values()) port.close();
    this.socket?.close();
    this.host.dispose();
    this.onClosed();
  }

  private receive(text: string): void {
    try {
      this.handle(decodeWire(JSON.parse(text)) as BrowserMessage);
    } catch (error) {
      this.log("warn", "web access closed a browser after a bad message:", String(error));
      this.close();
    }
  }

  private handle(message: BrowserMessage): void {
    switch (message.type) {
      case "call":
        this.host.call(message.call);
        return;
      case "subscribe-worker":
        this.host.subscribeWorker(message.workerId);
        return;
      case "unsubscribe-worker":
        this.host.unsubscribeWorker(message.workerId);
        return;
      case "ports-from-view":
        this.host.portsFromView(message.message, message.portIds.map((portId) => {
          const { port1, port2 } = new MessageChannelMain();
          this.relayPort(port1, portId);
          return port2;
        }));
        return;
      case "port-message":
        this.ports.get(message.portId)!.postMessage(message.data);
        return;
    }
  }

  private relayPort(port: MessagePortMain, portId: string): string {
    this.ports.set(portId, port);
    port.on("message", (event) => this.send({ type: "port-message", portId, data: event.data }));
    port.start();
    return portId;
  }

  private send(message: ServerMessage): void {
    let text: string;
    try {
      text = JSON.stringify(encodeWire(message));
    } catch (error) {
      this.log("warn", `web access dropped a ${message.type} message:`, String(error));
      return;
    }
    if (this.socket) this.socket.send(text);
    else this.outbox.push(text);
  }
}

function addresses(port: number, allowNetwork: boolean): string[] {
  const urls = [`http://localhost:${port}/`];
  if (!allowNetwork) return urls;
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) urls.push(`http://${entry.address}:${port}/`);
    }
  }
  return urls;
}

function isSameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  return origin !== undefined && new URL(origin).host === request.headers.host;
}

function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("Request body too large."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".map", ".txt", ".svg", ".wasm"]);
/** Learning blocks ship gzipped; the desktop serves them as JSON. */
const PREGZIPPED_JSON = ".codex-gzip";

async function serveFile(file: string, request: IncomingMessage, response: ServerResponse, cacheControl: string): Promise<void> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return sendText(response, 404, "Not found.");
  const pregzipped = file.endsWith(PREGZIPPED_JSON);
  const extension = extname(pregzipped ? file.slice(0, -PREGZIPPED_JSON.length) : file);
  const headers: Record<string, string> = {
    "Content-Type": CONTENT_TYPES[extension] ?? "application/octet-stream",
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  };
  const compress = !pregzipped && COMPRESSIBLE.has(extension) && /\bgzip\b/.test(request.headers["accept-encoding"] ?? "");
  if (pregzipped || compress) {
    headers["Content-Encoding"] = "gzip";
    headers.Vary = "Accept-Encoding";
  }
  if (!compress) headers["Content-Length"] = String(info.size);
  response.writeHead(200, headers);
  // An error here means the browser went away mid-transfer; pipeline already cleaned up.
  const done = () => {};
  if (compress) pipeline(createReadStream(file), createGzip(), response, done);
  else pipeline(createReadStream(file), response, done);
}

function sendScript(request: IncomingMessage, response: ServerResponse, source: string, cacheControl: string): void {
  const headers: Record<string, string> = {
    "Content-Type": CONTENT_TYPES[".js"]!,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
  };
  if (!/\bgzip\b/.test(request.headers["accept-encoding"] ?? "")) {
    response.writeHead(200, { ...headers, "Content-Length": String(Buffer.byteLength(source)) });
    response.end(source);
    return;
  }
  response.writeHead(200, { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding" });
  // An error here means the browser went away mid-transfer; pipeline already cleaned up.
  pipeline(Readable.from([source]), createGzip(), response, () => {});
}

function sendText(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  response.end(body);
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(303, { Location: location, "Cache-Control": "no-store" });
  response.end();
}

function sendLoginPage(response: ServerResponse, status: number, error?: string): void {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  });
  response.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Codex-DC</title>
<style>
  :root { color-scheme: light dark; font: 15px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: light-dark(#f9f9f9, #0d0d0d); color: light-dark(#0d0d0d, #ececec); }
  form { width: min(320px, calc(100vw - 48px)); display: flex; flex-direction: column; gap: 12px; }
  h1 { margin: 0 0 4px; font-size: 20px; font-weight: 600; }
  input, button { font: inherit; padding: 10px 12px; border-radius: 10px; }
  input { border: 1px solid light-dark(#d0d0d0, #3a3a3a); background: transparent; color: inherit; }
  button { border: 0; background: light-dark(#0d0d0d, #ececec); color: light-dark(#fff, #0d0d0d); font-weight: 500; cursor: pointer; }
  p { margin: 0; color: #d4443c; }
</style>
</head>
<body>
<form method="post" action="${WEB_ACCESS_PATHS.login}">
  <h1>Codex-DC</h1>
  <input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required>
  ${error ? `<p role="alert">${error}</p>` : ""}
  <button type="submit">Sign in</button>
</form>
</body>
</html>
`);
}
