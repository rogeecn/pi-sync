import { createHash } from "node:crypto";
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { normalizeEntryPath, resolveSafeChild } from "./paths.ts";
import { mergeSettingsOnPull, stripSettingsNoise } from "./settings-filter.ts";
import type { EntryKind } from "./types.ts";

export const SKIP_SUBTREE_NAMES = new Set([".git", "node_modules", ".DS_Store", ".codegraph"]);

interface SyncOptions {
  settingsIgnoreKeys?: string[];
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

function treeEntries(root: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const ancestors = new Set<string>();

  function visit(source: string, relative: string): void {
    const kind = entryKind(source);
    if (!kind) return;
    if (kind === "file") {
      entries.push({ source, relative, kind });
      return;
    }
    const real = realpathSync(source);
    if (ancestors.has(real)) return;
    ancestors.add(real);
    if (relative) entries.push({ source, relative, kind });
    for (const name of readdirSync(source)) {
      if (!SKIP_SUBTREE_NAMES.has(name)) {
        visit(path.join(real, name), relative ? `${relative}/${name}` : name);
      }
    }
    ancestors.delete(real);
  }

  visit(root, "");
  return entries.sort((a, b) => a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0);
}

function fileHash(content: string | Buffer): string {
  return createHash("sha256").update("file\0").update(content).digest("hex");
}

export function hashEntry(rootDir: string, relPath: string, options?: SyncOptions): { hash: string; kind: EntryKind } | null {
  const source = resolveSafeChild(rootDir, relPath);
  const kind = entryKind(source);
  if (!kind) return null;
  if (kind === "file") {
    const content = normalizeEntryPath(relPath) === "settings.json"
      ? stripSettingsNoise(readFileSync(source, "utf8"), options?.settingsIgnoreKeys ?? [])
      : readFileSync(source);
    return { hash: fileHash(content), kind };
  }
  const digest = createHash("sha256").update("dir\0");
  for (const entry of treeEntries(source)) {
    digest.update(`${entry.kind}\0${entry.relative}\0`);
    if (entry.kind === "file") digest.update(fileHash(readFileSync(entry.source)));
  }
  return { hash: digest.digest("hex"), kind };
}

function copyEntry(
  from: string, to: string, relPath: string,
  transformSettings: (raw: string, target: string) => string,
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
    rmSync(target, { recursive: true, force: true });
    renameSync(staged, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

export function copyEntryToRepo(agentDir: string, repoAgentDir: string, relPath: string, options?: SyncOptions): void {
  copyEntry(agentDir, repoAgentDir, relPath, (raw) => stripSettingsNoise(raw, options?.settingsIgnoreKeys ?? []));
}

export function copyEntryFromRepo(
  repoAgentDir: string, agentDir: string, relPath: string, options?: SyncOptions & { selfHints?: string[] },
): void {
  copyEntry(repoAgentDir, agentDir, relPath, (remote, target) => {
    const local = entryKind(target) === "file" ? readFileSync(target, "utf8") : null;
    return mergeSettingsOnPull(local, remote, options?.settingsIgnoreKeys ?? [], options?.selfHints);
  });
}

export function removeEntry(rootDir: string, relPath: string): void {
  rmSync(resolveSafeChild(rootDir, relPath), { recursive: true, force: true });
}

export function isEntrySymlink(rootDir: string, relPath: string): boolean {
  return lstatSync(resolveSafeChild(rootDir, relPath), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}
