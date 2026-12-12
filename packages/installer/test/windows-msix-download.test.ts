import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { availableWindowsMsixSources, downloadWindowsMsix } from "../src/windows-msix-download";
import type { WindowsStoreRelease } from "../src/windows-store-release";

const body = "package";
const storeUrl = new URL("http://tlu.dl.delivery.mp.microsoft.com/package");
const offlineUrl = new URL("https://persistent.oaistatic.com/package");
const release: WindowsStoreRelease = {
  size: body.length,
  sha256: createHash("sha256").update(body).digest("hex"),
  sources: [
    { label: "Microsoft IPv4", url: storeUrl, ipFlag: "--ipv4" },
    { label: "Microsoft IPv6", url: storeUrl, ipFlag: "--ipv6" },
    { label: "OpenAI", url: offlineUrl },
  ],
};

function probeResult(speed: number, size = body.length, received = body.length) {
  return `HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-${body.length - 1}/${size}\r\n\r\n\n206\t${received}\t${speed}`;
}

test("availability requires a one-byte response for the expected MSIX size", async () => {
  const messages: string[] = [];
  const available = await availableWindowsMsixSources(release, message => messages.push(message), async args => {
    assert.equal(args[args.indexOf("--range") + 1], "0-0");
    assert.equal(args[args.indexOf("--max-filesize") + 1], "1");
    if (args.includes("--ipv6")) throw new Error("HTTP 404");
    const size = args.includes("--ipv4") ? release.size : release.size + 1;
    return `HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/${size}\r\n\r\n\n206\t1\t0`;
  });
  assert.deepEqual(available, [release.sources[0]]);
  assert.deepEqual(messages.map(message => message.split(" availability check failed")[0]), ["Microsoft IPv6", "OpenAI"]);
});

for (const corruptFastest of [false, true]) {
  test(corruptFastest ? "rejects a corrupt download and tries the next measured source" : "downloads from the fastest measured source", async () => {
    const root = mkdtempSync(join(tmpdir(), "codexdc-msix-download-"));
    const file = join(root, "package.msix");
    const fullDownloads: string[] = [];
    try {
      await downloadWindowsMsix(release, file, () => {}, async (args, options) => {
        const fromOpenAI = args.at(-1) === offlineUrl.href;
        if (args.includes("--range")) {
          assert.equal(options?.allowTimeout, true);
          if (args.includes("--ipv6")) return probeResult(8_000_000, body.length + 1);
          return fromOpenAI ? probeResult(2_000_000) : probeResult(1_000_000, body.length, 2);
        }
        assert.ok(!existsSync(file));
        if (!fromOpenAI) assert.ok(args.includes("--ipv4"));
        fullDownloads.push(fromOpenAI ? "OpenAI" : "Microsoft IPv4");
        writeFileSync(file, corruptFastest && fromOpenAI ? "corrupt" : body);
        return "200";
      });
      assert.equal(readFileSync(file, "utf8"), body);
      assert.deepEqual(fullDownloads, corruptFastest ? ["OpenAI", "Microsoft IPv4"] : ["OpenAI"]);
    } finally { rmSync(root, { force: true, recursive: true }); }
  });
}

test("reports failure when no source serves the requested package range", async () => {
  await assert.rejects(downloadWindowsMsix(release, "unused", () => {}, async args => {
    assert.ok(args.includes("--range"));
    return "HTTP/1.1 200 OK\r\n\r\n\n200\t7\t1000000";
  }), /No Codex Desktop download source passed/);
});
