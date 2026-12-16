import type { EntryKind } from "./types.ts";

// Session transcripts, event/history streams, logs, backups, editor swaps, locks, caches, and local databases.
export const RUNTIME_FILE_PATTERN =
  /(?:\.(?:jsonl|ndjson|log|bak|backup|old|orig|tmp|temp|swp|swo|lock|pid|mdb|ldb)|(?:\.(?:log|bak)\.[^.]+)|-cache\.json|\.(?:sqlite|db)(?:-.*)?|~)$/i;

export const RUNTIME_DIR_PATTERN = /(?:^|[-_])(cache|caches|logs|sessions|tmp|temp)$/i;

export const SKIP_SUBTREE_DIR_NAMES = new Set([
  ".git", "node_modules", ".codegraph", "sessions", "cache", "caches", "tmp", "temp", "logs",
]);

export const TOP_LEVEL_IGNORED_DIRS = new Set([
  ...SKIP_SUBTREE_DIR_NAMES, "npm", "install", "bin", "missions",
]);

export const RUNTIME_FILE_NAMES = new Set([
  ".DS_Store", "last-seen-version.json",
]);

export const TOP_LEVEL_IGNORED_FILES = new Set([
  ...RUNTIME_FILE_NAMES,
  "trust.json", "mcp-project-approvals.json", "models-store.json", "crashes.json",
  "package.json", "package-lock.json",
]);

export function isRuntimeFileName(name: string): boolean {
  return RUNTIME_FILE_NAMES.has(name) || RUNTIME_FILE_PATTERN.test(name);
}

export function isIgnoredSubtreeEntry(name: string, kind: EntryKind): boolean {
  if (kind === "file") return isRuntimeFileName(name);
  return SKIP_SUBTREE_DIR_NAMES.has(name) || RUNTIME_DIR_PATTERN.test(name);
}

export function isTopLevelIgnoredDir(name: string): boolean {
  return TOP_LEVEL_IGNORED_DIRS.has(name) || RUNTIME_DIR_PATTERN.test(name);
}

export function isTopLevelIgnoredFile(name: string): boolean {
  return TOP_LEVEL_IGNORED_FILES.has(name) || isRuntimeFileName(name);
}
