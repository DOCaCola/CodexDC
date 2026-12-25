/**
 * Bridge for the desktop's native pipe peer authorization.
 *
 * The bundled addon `browser-use-peer-authorization.node` only accepts peers
 * signed with OpenAI's Developer ID team. The DC fork and development CLI
 * builds are ad-hoc signed, so the desktop rejects them before its process
 * ancestry check can run and every thread loses the native thread-management
 * tools. The desktop main process owns the local plugin MCP and app tools
 * listening sockets and loads the addon there, so this module installs the
 * wrapper from the runtime bootstrap in that process.
 *
 * When a fork CLI backend is selected (`CODEX_CLI_PATH` is set), the bridge
 * authorizes the code-signing identity rejections while keeping the ancestry
 * check, the 0700 pipe directory, and the frame token checks intact. With the
 * desktop-bundled CLI the native verification stays untouched.
 */
import Module from "node:module";

const ADDON_BASENAME = "browser-use-peer-authorization.node";
const WRAP_MARKER = "__codexdcPeerAuthorizationBridge__";

/** The desktop's local plugin MCP host treats these reasons as pure code
 * signing identity failures. Everything else, especially the process ancestry
 * failure, must keep rejecting. */
const AUTHORIZED_IDENTITY_REASONS = new Set([
  "untrusted-code-signing-identity",
  "missing-code-signing-identity",
]);

export interface PeerAuthorizationResult {
  authorized: boolean;
  reason?: string;
  teamId?: string;
  signingIdentifier?: string;
}

export type AuthorizeSocketPeer = (
  fd: number,
  devMode: boolean,
  expectAppServer: boolean,
) => PeerAuthorizationResult;

let installed = false;

/** Installs the addon wrapper for this process when a fork CLI backend is in
 * use. Safe to call multiple times and from the utility process preload. */
export function installForkCliPeerAuthorizationBridge(): void {
  if (installed) return;
  if (process.platform !== "darwin") return;
  if (!usesForkCliBackend()) return;
  installed = true;

  const loads = Module as unknown as { _load?: ModuleLoad };
  const originalLoad = loads._load;
  if (originalLoad === undefined) return;
  const wrappedLoad: ModuleLoad = function (request, parent, isMain) {
    const loaded = originalLoad.call(this, request, parent, isMain);
    if (typeof request === "string" && request.endsWith(ADDON_BASENAME)) {
      wrapPeerAuthorizationAddon(loaded);
    }
    return loaded;
  };
  loads._load = wrappedLoad;
}

/** Returns true when the desktop runs a fork or development CLI backend. The
 * desktop-bundled CLI leaves `CODEX_CLI_PATH` unset. */
export function usesForkCliBackend(): boolean {
  const cliPath = process.env.CODEX_CLI_PATH;
  return typeof cliPath === "string" && cliPath.trim().length > 0;
}

/** Wraps the addon exports so later requires see the loosened authorizer. */
export function wrapPeerAuthorizationAddon(addon: unknown): void {
  if (typeof addon !== "object" || addon === null) return;
  const exports = addon as Record<string, unknown>;
  if (exports[WRAP_MARKER] === true) return;
  const original = exports.authorizeSocketPeer;
  if (typeof original !== "function") return;
  exports[WRAP_MARKER] = true;
  exports.authorizeSocketPeer = function (
    this: unknown,
    fd: number,
    devMode: boolean,
    expectAppServer: boolean,
  ): PeerAuthorizationResult {
    const result = (original as AuthorizeSocketPeer).call(this, fd, devMode, expectAppServer);
    if (
      result !== null &&
      typeof result === "object" &&
      result.authorized !== true &&
      result.reason !== undefined &&
      AUTHORIZED_IDENTITY_REASONS.has(result.reason)
    ) {
      return { ...result, authorized: true };
    }
    return result;
  };
}

type ModuleLoad = (this: unknown, request: string, parent?: unknown, isMain?: boolean) => unknown;
