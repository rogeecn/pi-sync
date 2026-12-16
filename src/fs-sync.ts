import { createHash } from "node:crypto";
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { isIgnoredSubtreeEntry, isRuntimeFileName } from "./filters.ts";
import { normalizeEntryPath, resolveSafeChild } from "./paths.ts";
import { mergeSettingsOnPull, stripSettingsNoise } from "./settings-filter.ts";
import type { EntryKind } from "./types.ts";

export const SKIP_SUBTREE_NAMES = new Set([".git", "node_modules", ".DS_Store", ".codegraph"]);

interface SyncOptions {
  settingsIgnoreKeys?: string[];
  includeRuntime?: boolean;
}

interface TreeEntry {
  relative: string;
  source: string;
  kind: EntryKind;
}

function entryKind(source: string): EntryKind | null {
  try {
    const stat = statSync(source, { throwIfNoEntry: false });
    if (stat?.isFile()) return "file";
    if (stat?.isDirectory()) return "dir";
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") return null;
    throw error;
  }
}

function treeEntries(root: string, includeRuntime = false): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const ancestors = new Set<string>();

  function visit(source: string, relative: string): boolean {
    const kind = entryKind(source);
    if (!kind) return false;
    if (kind === "file") {
      entries.push({ source, relative, kind });
      return true;
    }
    const real = realpathSync(source);
    if (ancestors.has(real)) return false;
    ancestors.add(real);
    const startIndex = entries.length;
    const names = readdirSync(source);
    let keptAny = false;
    for (const name of names) {
      const childSource = path.join(real, name);
      const childKind = entryKind(childSource);
      if (!childKind) continue;
      const skip = includeRuntime ? SKIP_SUBTREE_NAMES.has(name) : isIgnoredSubtreeEntry(name, childKind);
      if (skip) continue;
      if (visit(childSource, relative ? `${relative}/${name}` : name)) keptAny = true;
    }
    ancestors.delete(real);
    // Keep genuinely empty directories, but omit directories that only held filtered runtime files.
    if (relative && (keptAny || names.length === 0)) {
      entries.splice(startIndex, 0, { source, relative, kind });
      return true;
    }
    return keptAny;
  }

  visit(root, "");
  return entries.sort((a, b) => a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0);
}

export function isRuntimeOnlyDirectory(dirPath: string): boolean {
  if (entryKind(dirPath) !== "dir") return false;
  return readdirSync(dirPath).length > 0 && treeEntries(dirPath).length === 0;
}

function fileHash(content: string | Buffer): string {
  return createHash("sha256").update("file\0").update(content).digest("hex");
}

export function hashEntry(rootDir: string, relPath: string, options?: SyncOptions): { hash: string; kind: EntryKind } | null {
  const source = resolveSafeChild(rootDir, relPath);
  const kind = entryKind(source);
  if (!kind) return null;
  if (!options?.includeRuntime) {
    if (kind === "file" && isRuntimeFileName(path.basename(source))) return null;
    if (kind === "dir" && isRuntimeOnlyDirectory(source)) return null;
  }
  if (kind === "file") {
    const content = normalizeEntryPath(relPath) === "settings.json"
      ? stripSettingsNoise(readFileSync(source, "utf8"), options?.settingsIgnoreKeys ?? [])
      : readFileSync(source);
    return { hash: fileHash(content), kind };
  }
  const digest = createHash("sha256").update("dir\0");
  for (const entry of treeEntries(source, options?.includeRuntime)) {
    digest.update(`${entry.kind}\0${entry.relative}\0`);
    if (entry.kind === "file") digest.update(fileHash(readFileSync(entry.source)));
  }
  return { hash: digest.digest("hex"), kind };
}

function pruneNonIgnoredDir(dirPath: string): boolean {
  let preserved = false;
  for (const name of readdirSync(dirPath)) {
    const child = path.join(dirPath, name);
    const stat = lstatSync(child, { throwIfNoEntry: false });
    if (!stat) continue;
    const childKind: EntryKind | null = stat.isDirectory() ? "dir" : stat.isFile() ? "file" : entryKind(child);
    if (childKind && isIgnoredSubtreeEntry(name, childKind)) {
      preserved = true;
      continue;
    }
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      if (!pruneNonIgnoredDir(child)) preserved = true;
    } else {
      rmSync(child, { recursive: true, force: true });
    }
  }
  if (!preserved) {
    rmSync(dirPath, { recursive: true, force: true });
    return true;
  }
  return false;
}

function syncStagedDir(stagedDir: string, targetDir: string): void {
  for (const name of readdirSync(targetDir)) {
    const targetChild = path.join(targetDir, name);
    const stat = lstatSync(targetChild, { throwIfNoEntry: false });
    if (!stat) continue;
    const childKind: EntryKind | null = stat.isDirectory() ? "dir" : stat.isFile() ? "file" : entryKind(targetChild);
    if (childKind && isIgnoredSubtreeEntry(name, childKind)) continue;
    const stagedChild = path.join(stagedDir, name);
    const stagedStat = lstatSync(stagedChild, { throwIfNoEntry: false });
    if (!stagedStat) {
      if (stat.isDirectory() && !stat.isSymbolicLink()) pruneNonIgnoredDir(targetChild);
      else rmSync(targetChild, { recursive: true, force: true });
      continue;
    }
    if (stat.isDirectory() && !stat.isSymbolicLink() && stagedStat.isDirectory()) {
      syncStagedDir(stagedChild, targetChild);
    } else {
      rmSync(targetChild, { recursive: true, force: true });
      renameSync(stagedChild, targetChild);
    }
  }
  for (const name of readdirSync(stagedDir)) {
    const targetChild = path.join(targetDir, name);
    if (!lstatSync(targetChild, { throwIfNoEntry: false })) {
      renameSync(path.join(stagedDir, name), targetChild);
    }
  }
}

function copyEntry(
  from: string, to: string, relPath: string,
  transformSettings: (raw: string, target: string) => string,
  preserveTargetRuntime = false,
): void {
  const source = resolveSafeChild(from, relPath);
  const target = resolveSafeChild(to, relPath);
  const kind = entryKind(source);
  if (!kind) throw new Error(`Missing or unsupported sync entry: ${relPath}`);
  const settings = kind === "file" && normalizeEntryPath(relPath) === "settings.json"
    ? transformSettings(readFileSync(source, "utf8"), target)
    : undefined;
  const entries = kind === "dir" ? treeEntries(source) : [];
  const parent = path.dirname(target);
  mkdirSync(parent, { recursive: true });
  // A source symlink may reference the old target. Finish reading before replacing it.
  const staging = mkdtempSync(path.join(parent, ".pi-sync-copy-"));
  const staged = path.join(staging, "entry");
  try {
    if (settings !== undefined) writeFileSync(staged, settings, { mode: 0o600 });
    else if (kind === "file") copyFileSync(source, staged);
    else {
      mkdirSync(staged);
      for (const entry of entries) {
        const destination = path.join(staged, entry.relative);
        if (entry.kind === "dir") mkdirSync(destination);
        else copyFileSync(entry.source, destination);
      }
    }
    const existingTarget = preserveTargetRuntime && kind === "dir"
      ? lstatSync(target, { throwIfNoEntry: false })
      : undefined;
    if (existingTarget && existingTarget.isDirectory() && !existingTarget.isSymbolicLink()) {
      syncStagedDir(staged, target);
    } else {
      rmSync(target, { recursive: true, force: true });
      renameSync(staged, target);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function copyEntryToRepo(agentDir: string, repoAgentDir: string, relPath: string, options?: SyncOptions): void {
  const source = resolveSafeChild(agentDir, relPath);
  const kind = entryKind(source);
  if (kind === "file" && isRuntimeFileName(path.basename(source))) {
    throw new Error(`Refusing to sync runtime, log, or backup file: ${relPath}`);
  }
  if (kind === "dir" && isRuntimeOnlyDirectory(source)) {
    throw new Error(`Refusing to sync runtime-only directory: ${relPath}`);
  }
  copyEntry(agentDir, repoAgentDir, relPath, (raw) => stripSettingsNoise(raw, options?.settingsIgnoreKeys ?? []), false);
}

export function copyEntryFromRepo(
  repoAgentDir: string, agentDir: string, relPath: string, options?: SyncOptions & { selfHints?: string[] },
): void {
  copyEntry(repoAgentDir, agentDir, relPath, (remote, target) => {
    const local = entryKind(target) === "file" ? readFileSync(target, "utf8") : null;
    return mergeSettingsOnPull(local, remote, options?.settingsIgnoreKeys ?? [], options?.selfHints);
  }, true);
}

export function removeEntry(rootDir: string, relPath: string): void {
  rmSync(resolveSafeChild(rootDir, relPath), { recursive: true, force: true });
}

export function isEntrySymlink(rootDir: string, relPath: string): boolean {
  return lstatSync(resolveSafeChild(rootDir, relPath), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}
