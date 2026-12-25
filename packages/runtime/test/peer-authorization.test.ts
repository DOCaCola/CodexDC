import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import {
  installForkCliPeerAuthorizationBridge,
  wrapPeerAuthorizationAddon,
  type AuthorizeSocketPeer,
  type PeerAuthorizationResult,
} from "../src/peer-authorization-bridge";

function fakeAddon(authorize: AuthorizeSocketPeer): Record<string, unknown> {
  return { authorizeSocketPeer: authorize };
}

test("wrapPeerAuthorizationAddon authorizes code signing identity rejections", () => {
  const addon = fakeAddon(() => ({
    authorized: false,
    reason: "untrusted-code-signing-identity",
    teamId: "2DC432GLL2",
    signingIdentifier: "codex-601e2ffcdc9a6497",
  }));
  wrapPeerAuthorizationAddon(addon);
  const result = (addon.authorizeSocketPeer as AuthorizeSocketPeer)(3, false, true);
  assert.equal(result.authorized, true);
  assert.equal(result.reason, "untrusted-code-signing-identity");
  assert.equal(result.signingIdentifier, "codex-601e2ffcdc9a6497");
});

test("wrapPeerAuthorizationAddon keeps other rejections in place", () => {
  for (const reason of ["untrusted-process-ancestry", "missing-socket-file-descriptor"]) {
    const addon = fakeAddon(() => ({ authorized: false, reason }));
    wrapPeerAuthorizationAddon(addon);
    const result = (addon.authorizeSocketPeer as AuthorizeSocketPeer)(3, false, true);
    assert.deepEqual(result, { authorized: false, reason });
  }
});

test("wrapPeerAuthorizationAddon forwards authorized results unchanged", () => {
  const authorized: PeerAuthorizationResult = {
    authorized: true,
    teamId: "2DC432GLL2",
    signingIdentifier: "codex",
  };
  const addon = fakeAddon(() => authorized);
  wrapPeerAuthorizationAddon(addon);
  const result = (addon.authorizeSocketPeer as AuthorizeSocketPeer)(3, false, true);
  assert.equal(result, authorized);
});

test("wrapPeerAuthorizationAddon wraps each addon exports object once", () => {
  const addon = fakeAddon(() => ({ authorized: false, reason: "untrusted-code-signing-identity" }));
  wrapPeerAuthorizationAddon(addon);
  const wrapped = addon.authorizeSocketPeer;
  wrapPeerAuthorizationAddon(addon);
  assert.equal(addon.authorizeSocketPeer, wrapped);
});

test("installForkCliPeerAuthorizationBridge requires a fork CLI backend", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")?.value;
  const originalLoad = Module._load;
  const originalCliPath = process.env.CODEX_CLI_PATH;
  try {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    delete process.env.CODEX_CLI_PATH;
    installForkCliPeerAuthorizationBridge();
    assert.equal(Module._load, originalLoad);

    process.env.CODEX_CLI_PATH = "/tmp/codex-fork/bin/codex";
    installForkCliPeerAuthorizationBridge();
    assert.notEqual(Module._load, originalLoad);
  } finally {
    Module._load = originalLoad;
    if (originalCliPath === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = originalCliPath;
    if (typeof originalPlatform === "string" && originalPlatform !== "darwin") {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  }
});
