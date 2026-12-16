import {
  cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { normalizeEntryPath, resolveSafeChild } from "./paths.ts";
import type { SyncConfig, SyncManifest, SyncState } from "./types.ts";

export const DEFAULT_SETTINGS_IGNORE_KEYS = ["lastChangelogVersion", "extensionChangelogVersions", "radiusIntroShown"];

function readJson<T>(filePath: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}

export function readConfig(filePath: string): SyncConfig | null {
  return readJson<SyncConfig | null>(filePath, null);
}

export function writeConfig(filePath: string, config: SyncConfig): void {
  writeJson(filePath, config);
}

export function readState(filePath: string): SyncState {
  return readJson<SyncState>(filePath, { version: 1, files: {} });
}

export function writeState(filePath: string, state: SyncState): void {
  writeJson(filePath, state);
}

export function createDefaultManifest(): SyncManifest {
  return {
    version: 1,
    include: [],
    ignore: [],
    ignorePackages: [],
    settingsIgnoreKeys: [...DEFAULT_SETTINGS_IGNORE_KEYS].sort(),
  };
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function normalizeManifest(manifest: Partial<SyncManifest> & { version: number }): SyncManifest {
  if (manifest.version !== 1) throw new Error(`Unsupported sync manifest version: ${manifest.version}`);
  return {
    version: 1,
    include: sortedUnique((manifest.include ?? []).map(normalizeEntryPath)),
    ignore: sortedUnique((manifest.ignore ?? []).map(normalizeEntryPath)),
    ignorePackages: sortedUnique((manifest.ignorePackages ?? []).map((item) => item.trim()).filter(Boolean)),
    settingsIgnoreKeys: sortedUnique((manifest.settingsIgnoreKeys ?? []).map((key) => key.trim()).filter(Boolean)),
  };
}

export function readManifest(filePath: string): SyncManifest {
  return normalizeManifest(readJson(filePath, createDefaultManifest()));
}

export function writeManifest(filePath: string, manifest: SyncManifest): void {
  writeJson(filePath, normalizeManifest(manifest));
}

function backupName(time: number): string {
  return new Date(time).toISOString().replace(/[-:Z]/g, "").replace(/[T.]/g, "-");
}

export function createBackupSession(backupsDir: string) {
  let time = Date.now();
  let dir = path.join(backupsDir, backupName(time));
  let created = false;

  function ensureDir(): void {
    mkdirSync(backupsDir, { recursive: true });
    while (!created) {
      try {
        mkdirSync(dir, { mode: 0o700 });
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        dir = path.join(backupsDir, backupName(++time));
      }
    }
  }

  return {
    get dir() { return dir; },
    backupPath(agentDir: string, relPath: string): void {
      const source = resolveSafeChild(agentDir, relPath);
      const stat = lstatSync(source, { throwIfNoEntry: false });
      if (!stat) return;
      if (!created) ensureDir();
      const target = resolveSafeChild(dir, relPath);
      if (lstatSync(target, { throwIfNoEntry: false })) return;
      mkdirSync(path.dirname(target), { recursive: true });
      // Node 22's cpSync fails when the source itself is a dangling link.
      if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
      else cpSync(source, target, { recursive: true, verbatimSymlinks: true, force: false });
    },
  };
}

export function pruneBackups(backupsDir: string, keepLatest = 20): void {
  if (!Number.isSafeInteger(keepLatest) || keepLatest < 0) throw new RangeError("Invalid backup count");
  if (!lstatSync(backupsDir, { throwIfNoEntry: false })?.isDirectory()) return;
  const names = readdirSync(backupsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{8}-\d{6}-\d{3}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const name of names.slice(keepLatest)) {
    rmSync(path.join(backupsDir, name), { recursive: true });
  }
}
