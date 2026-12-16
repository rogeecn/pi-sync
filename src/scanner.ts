import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { normalizeEntryPath } from "./paths.ts";
import type { EntryKind, SyncManifest } from "./types.ts";

export type ScanCategory = "recommended" | "default_ignore";

export interface ScanCandidate {
  path: string;
  kind: EntryKind;
  isSymlink: boolean;
  category: ScanCategory;
  reason: string;
}

const containers = new Map([
  ["extensions", "Local extension"], ["skills", "Skill"], ["prompts", "Prompt"], ["themes", "Theme"],
]);
const ignoredDirs = new Set([
  "sessions", "npm", "install", "bin", "tmp", "cache", "logs", "node_modules", ".codegraph", ".git",
]);
const ignoredFiles = new Set([
  "trust.json", "mcp-project-approvals.json", "models-store.json", "crashes.json", ".DS_Store",
  "package.json", "package-lock.json",
]);
const ignoredSuffix = /(?:\.(?:log|bak|tmp|lock|pid)|-cache\.json|\.(?:sqlite|db)(?:-.*)?)$/;
const coreFiles = new Set(["settings.json", "mcp.json", "keybindings.json", "models.json", "AGENTS.md", "SYSTEM.md"]);

export function isManagedPath(relPath: string, manifest: SyncManifest): "included" | "ignored" | "unmanaged" {
  const normalized = normalizeEntryPath(relPath);
  const matches = (entry: string) => normalized === entry || normalized.startsWith(`${entry}/`);
  if (manifest.include.some(matches)) return "included";
  if (manifest.ignore.some(matches)) return "ignored";
  return "unmanaged";
}

function classify(name: string, kind: EntryKind, container?: string): Pick<ScanCandidate, "category" | "reason"> {
  if (kind === "dir" && ignoredDirs.has(name)) return { category: "default_ignore", reason: "Runtime directory" };
  if (kind === "file" && (ignoredFiles.has(name) || ignoredSuffix.test(name))) {
    return { category: "default_ignore", reason: "Local state or generated file" };
  }
  let reason = container ? containers.get(container) : undefined;
  if (!reason && kind === "file") {
    if (coreFiles.has(name)) reason = "Pi core config";
    else if (name === "auth.json" || name === "mcp-auth.json" || name.endsWith("-token")) reason = "Credentials";
  }
  return { category: "recommended", reason: reason ?? (kind === "file" ? "Plugin config" : "Plugin data") };
}

export function scanAgentDir(agentDir: string, manifest: SyncManifest): ScanCandidate[] {
  const candidates: ScanCandidate[] = [];

  function scan(container?: string): void {
    const dir = container ? path.join(agentDir, container) : agentDir;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".pi-sync") continue;
      const relPath = container ? `${container}/${entry.name}` : entry.name;
      if (isManagedPath(relPath, manifest) !== "unmanaged") continue;
      const isSymlink = entry.isSymbolicLink();
      let stat;
      try {
        stat = isSymlink ? statSync(path.join(dir, entry.name), { throwIfNoEntry: false }) : entry;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ELOOP" || code === "ENOTDIR") continue;
        throw error;
      }
      if (!stat?.isDirectory() && !stat?.isFile()) continue;
      const kind = stat.isDirectory() ? "dir" : "file";
      if (!container && kind === "dir" && containers.has(entry.name)) {
        scan(entry.name);
        continue;
      }
      candidates.push({ path: relPath, kind, isSymlink, ...classify(entry.name, kind, container) });
    }
  }

  scan();
  return candidates.sort((a, b) => {
    if (a.category !== b.category) return a.category === "recommended" ? -1 : 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}
