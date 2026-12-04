import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const runtimeRoot = resolve(here, "..");
const repoRoot = resolve(runtimeRoot, "..", "..");
const names = process.platform === "win32"
  ? ["codexdc_windows_restart.node", "codexdc-shell-menu.exe"]
  : ["codexpp_native_host.node"];
const srcDir = resolve(repoRoot, "packages/native-host/dist");
const outDir = resolve(runtimeRoot, "dist/native");

rmSync(outDir, { recursive: true, force: true });
if (!["darwin", "win32"].includes(process.platform)) {
  process.exit(0);
}

mkdirSync(outDir, { recursive: true });
for (const name of names) {
  const src = resolve(srcDir, name);
  if (!existsSync(src)) throw new Error(`Required native host build is missing: ${name}`);
  const out = resolve(outDir, name);
  cpSync(src, out);
  console.log(`[runtime] native host -> ${out}`);
}
