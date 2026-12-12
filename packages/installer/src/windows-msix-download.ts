import { createHash } from "node:crypto";
import { createReadStream, rmSync, statSync } from "node:fs";
import { windowsUpdateRequest, type WindowsMsixSource, type WindowsStoreRelease } from "./windows-store-release.js";

const mib = 1024 ** 2;

function sourceArgs(source: WindowsMsixSource): string[] {
  return ["--proto", source.url.protocol === "https:" ? "=https" : "=http", ...(source.ipFlag ? [source.ipFlag] : [])];
}

async function probeSource(
  source: WindowsMsixSource, size: number, sample: number, request: typeof windowsUpdateRequest,
): Promise<number> {
  const range = `0-${sample - 1}`;
  const result = await request([...sourceArgs(source), "--connect-timeout", "2", "--max-time", "4",
    "--max-filesize", String(sample), "--range", range, "--output", "NUL", "--dump-header", "-",
    "--write-out", "\n%{http_code}\t%{size_download}\t%{speed_download}", source.url.href], { allowTimeout: true });
  const [httpStatus, downloaded, speedText] = result.slice(result.lastIndexOf("\n") + 1).split("\t");
  const contentRange = /^content-range:[ \t]*([^\r\n]+)/im.exec(result)?.[1]?.trim();
  const bytes = Number(downloaded);
  if (httpStatus !== "206" || contentRange !== `bytes ${range}/${size}` ||
      !Number.isInteger(bytes) || bytes <= 0 || bytes > sample) {
    throw new Error("The server did not return data for the requested MSIX range.");
  }
  return Number(speedText);
}

export async function availableWindowsMsixSources(
  release: WindowsStoreRelease, log: (message: string) => void, request = windowsUpdateRequest,
): Promise<WindowsMsixSource[]> {
  const checks = await Promise.allSettled(release.sources.map(source => probeSource(source, release.size, 1, request)));
  return release.sources.filter((source, index) => {
    const check = checks[index]!;
    if (check.status === "fulfilled") return true;
    log(`${source.label} availability check failed: ${String(check.reason)}`);
    return false;
  });
}

async function downloadMsix(
  release: WindowsStoreRelease, source: WindowsMsixSource, file: string, request: typeof windowsUpdateRequest,
): Promise<void> {
  const output = process.stdout;
  const total = (release.size / mib).toFixed(1);
  const render = (bytes: number, status: string) => {
    const fraction = Math.min(bytes / release.size, 1);
    const filled = Math.floor(fraction * 20);
    output.clearLine(0);
    output.cursorTo(0);
    output.write(`[${"#".repeat(filled)}${"-".repeat(20 - filled)}] ${Math.floor(fraction * 100)}%  ` +
      `${(bytes / mib).toFixed(1)} / ${total} MiB  ${status}`);
  };
  let progress: NodeJS.Timeout | undefined;
  if (output.isTTY) {
    let lastBytes = 0;
    let lastTime = performance.now();
    render(0, "0 KiB/s");
    progress = setInterval(() => {
      const bytes = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      const now = performance.now();
      const speed = (bytes - lastBytes) * 1000 / (now - lastTime) / 1024;
      render(bytes, `${speed.toFixed(0)} KiB/s`);
      lastBytes = bytes;
      lastTime = now;
    }, 1000);
  }
  try {
    // Let slow transfers run as long as data keeps arriving.
    const status = await request([...sourceArgs(source), "--speed-limit", "1", "--speed-time", "300",
      "--max-filesize", String(release.size), "--output", file, "--write-out", "%{http_code}", source.url.href]);
    if (status !== "200") throw new Error(`The MSIX download returned HTTP ${status}.`);
    if (statSync(file).size !== release.size) throw new Error("Incomplete MSIX download.");
    if (progress) render(release.size, "Download complete");
  } finally {
    if (progress) {
      clearInterval(progress);
      output.write("\n");
    }
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== release.sha256) {
    throw new Error("The downloaded MSIX does not match Microsoft's package metadata.");
  }
}

export async function downloadWindowsMsix(
  release: WindowsStoreRelease, file: string, report: (message: string) => void, request = windowsUpdateRequest,
): Promise<void> {
  report("Testing Codex Desktop download sources...");
  const ranked: { source: WindowsMsixSource; speed: number }[] = [];
  // Probe one source at a time so the samples don't compete for local bandwidth.
  for (const source of release.sources) {
    try {
      const speed = await probeSource(source, release.size, Math.min(4 * mib, release.size), request);
      if (!Number.isFinite(speed) || speed <= 0) throw new Error("The download speed could not be measured.");
      ranked.push({ source, speed });
      report(`${source.label}: ${(speed / mib).toFixed(2)} MiB/s`);
    } catch (error) {
      report(`${source.label} speed test failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!ranked.length) throw new Error("No Codex Desktop download source passed the speed test.");

  ranked.sort((a, b) => b.speed - a.speed);
  for (const { source } of ranked) {
    report(`Downloading ${(release.size / mib).toFixed(1)} MiB from ${source.label}...`);
    try {
      await downloadMsix(release, source, file, request);
      return;
    } catch (error) {
      report(`${source.label} download failed: ${error instanceof Error ? error.message : String(error)}`);
      rmSync(file, { force: true });
    }
  }
  throw new Error("All tested Codex Desktop download sources failed. See launch.log for details.");
}
