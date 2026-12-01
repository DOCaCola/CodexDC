import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const STORE_APPS_DIR = "store-apps";
const MANAGED_ROOT_DIR = "codex-dc";
const REMOVAL_DIR = ".removing";
const STORE_PACKAGE_NAME = /_\d+(?:\.\d+)+_[^_]+__/i;

export interface WindowsStoreMirrorRetentionResult {
  storeRoot: string | null;
  removed: string[];
  failed: { path: string; error: unknown }[];
}

export interface WindowsStoreMirrorRemovalResult {
  packageRoot: string | null;
  removed: boolean;
  error: unknown | null;
}

/**
 * Keep only the active writable Store mirror. Windows refuses to rename a
 * directory while a process holds one of its files open, so a mirror still used
 * by a running desktop stays in place until a later launch. Moving mirrors aside
 * before deleting them keeps a partial deletion out of the mirror directory.
 */
export function pruneWindowsStoreMirrors(
  activeAppRoot: string,
): WindowsStoreMirrorRetentionResult {
  const activePackageRoot = managedStorePackageRoot(activeAppRoot);
  if (!activePackageRoot) return emptyResult();

  const storeRoot = dirname(activePackageRoot);
  const removalRoot = join(storeRoot, REMOVAL_DIR);
  const activeKey = pathKey(activePackageRoot);
  let packageRoots: string[];
  try {
    packageRoots = readdirSync(storeRoot)
      .map((name) => join(storeRoot, name))
      .filter((path) => {
        try {
          return statSync(path).isDirectory() && STORE_PACKAGE_NAME.test(basename(path));
        } catch {
          return false;
        }
      });
  } catch {
    return { ...emptyResult(), storeRoot };
  }

  const removed: string[] = [];
  const failed: { path: string; error: unknown }[] = [];
  for (const path of packageRoots) {
    if (pathKey(path) === activeKey) continue;
    try {
      mkdirSync(removalRoot, { recursive: true });
      renameSync(path, join(removalRoot, `${basename(path)}-${randomUUID()}`));
      removed.push(path);
    } catch (error) {
      failed.push({ path, error });
    }
  }

  // Also retries mirrors whose deletion failed after an earlier move.
  try {
    rmSync(removalRoot, { recursive: true, force: true });
  } catch (error) {
    failed.push({ path: removalRoot, error });
  }

  return { storeRoot, removed, failed };
}

/** Remove a failed writable Store mirror without touching non-managed paths. */
export function removeWindowsStoreMirror(
  appRoot: string,
): WindowsStoreMirrorRemovalResult {
  const packageRoot = managedStorePackageRoot(appRoot);
  if (!packageRoot) return { packageRoot: null, removed: false, error: null };

  try {
    rmSync(packageRoot, { recursive: true, force: true });
    return { packageRoot, removed: true, error: null };
  } catch (error) {
    return { packageRoot, removed: false, error };
  }
}

export function managedStorePackageRoot(appRoot: string): string | null {
  const normalizedAppRoot = resolve(appRoot);
  const packageRoot = basename(normalizedAppRoot).toLowerCase() === "app"
    ? dirname(normalizedAppRoot)
    : normalizedAppRoot;
  const storeRoot = dirname(packageRoot);
  if (basename(storeRoot).toLowerCase() !== STORE_APPS_DIR) return null;
  if (basename(dirname(storeRoot)).toLowerCase() !== MANAGED_ROOT_DIR) return null;
  return packageRoot;
}

function pathKey(path: string): string {
  return resolve(path).replace(/\\/g, "/").toLowerCase();
}

function emptyResult(): WindowsStoreMirrorRetentionResult {
  return { storeRoot: null, removed: [], failed: [] };
}
