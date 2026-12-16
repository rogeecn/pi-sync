import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function resolveAgentDir(override?: string): string {
  return override || process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent");
}

export function getSyncPaths(agentDir: string) {
  const syncDir = path.join(agentDir, ".pi-sync");
  const repoDir = path.join(syncDir, "repo");
  return {
    syncDir,
    configFile: path.join(syncDir, "config.json"),
    stateFile: path.join(syncDir, "state.json"),
    repoDir,
    repoAgentDir: path.join(repoDir, "agent"),
    repoManifestFile: path.join(repoDir, "sync-manifest.json"),
    repoPackagesFile: path.join(repoDir, "packages.json"),
    backupsDir: path.join(syncDir, "backups"),
  };
}

export function normalizeEntryPath(relPath: string): string {
  const input = relPath.trim().replaceAll("\\", "/");
  const parts = input.split("/").filter((part) => part && part !== ".");
  if (
    !parts.length || input.startsWith("/") || input.includes("\0") ||
    parts.includes("..") || /^[a-z]:/i.test(parts[0]) || parts[0] === ".pi-sync"
  ) {
    throw new Error(`Unsafe sync entry path: ${relPath}`);
  }
  return parts.join("/");
}

export function resolveSafeChild(rootDir: string, relPath: string): string {
  const root = path.resolve(rootDir);
  const child = path.resolve(root, normalizeEntryPath(relPath));
  const relative = path.relative(root, child);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Path escapes sync root: ${relPath}`);
  }

  // A leaf symlink can be copied as a link. Never follow a link through a parent.
  for (let parent = path.dirname(child); parent !== root; parent = path.dirname(parent)) {
    if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Symlink in sync path: ${relPath}`);
    }
  }
  return child;
}
