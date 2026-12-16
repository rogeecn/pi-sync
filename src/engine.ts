import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { copyEntryFromRepo, copyEntryToRepo, hashEntry, isEntrySymlink, removeEntry } from "./fs-sync.ts";
import { createGitClient } from "./git.ts";
import { getSyncPaths, normalizeEntryPath, resolveAgentDir, resolveSafeChild } from "./paths.ts";
import { scanAgentDir } from "./scanner.ts";
import type { ScanCandidate } from "./scanner.ts";
import { extractPackageSources } from "./settings-filter.ts";
import {
  createBackupSession, pruneBackups, readConfig, readManifest, readState, writeConfig, writeManifest, writeState,
} from "./store.ts";
import type { ChangeStatus, EntryKind, PullDecision, SyncConfig, SyncManifest, SyncState } from "./types.ts";

export type GitClient = ReturnType<typeof createGitClient>;

interface SyncOptions {
  agentDir?: string;
  git?: GitClient;
  selfHints?: string[];
}

export interface SyncEntryDiff {
  path: string;
  status: ChangeStatus;
  localKind: EntryKind | null;
  remoteKind: EntryKind | null;
  localHash: string | null;
  remoteHash: string | null;
  baseHash: string | null;
  localIsSymlink: boolean;
}

export interface SyncStatusReport {
  config: SyncConfig;
  branch: string;
  ahead: number;
  behind: number;
  hasRemoteBranch: boolean;
  manifest: SyncManifest;
  entries: SyncEntryDiff[];
  unmanaged: ScanCandidate[];
  manifestDirty: boolean;
}

export interface InitResult {
  config: SyncConfig;
  branch: string;
  hasRemoteManifest: boolean;
  manifest: SyncManifest;
}

export interface PullPlan {
  entries: SyncEntryDiff[];
  autoApply: SyncEntryDiff[];
  promptRequired: SyncEntryDiff[];
  keptLocal: SyncEntryDiff[];
  unchanged: SyncEntryDiff[];
  manifest: SyncManifest;
  commitsPulled: number;
}

export interface PullResult {
  applied: string[];
  deleted: string[];
  skipped: string[];
  keptLocal: string[];
  backupDir: string | null;
  packagesBefore: string[];
  packagesAfter: string[];
  packagesChanged: boolean;
  settingsUpdated: boolean;
}

export interface PushPlan {
  blockedByRemoteAhead: boolean;
  behind: number;
  ahead: number;
  candidates: SyncEntryDiff[];
  manifestDirty: boolean;
  unmanagedRecommended: ScanCandidate[];
}

export interface PushResult {
  pushedPaths: string[];
  deletedPaths: string[];
  skippedPaths: string[];
  committed: boolean;
  pushed: boolean;
}

type Entry = ReturnType<typeof hashEntry>;

function changeStatus(local: Entry, remote: Entry, base: Entry): ChangeStatus {
  if (local?.hash === remote?.hash && local?.kind === remote?.kind) return "unchanged";
  if (!base) {
    if (!local) return "remote_added";
    if (!remote) return "local_added";
    return "conflict";
  }
  const localChanged = local?.hash !== base.hash || local?.kind !== base.kind;
  const remoteChanged = remote?.hash !== base.hash || remote?.kind !== base.kind;
  if (localChanged && remoteChanged) return "conflict";
  if (localChanged) return local ? "local_modified" : "local_deleted";
  return remote ? "remote_modified" : "remote_deleted";
}

export function diffEntries(
  agentDir: string, repoAgentDir: string, manifest: SyncManifest, state: SyncState,
): SyncEntryDiff[] {
  return manifest.include.map((path) => {
    const local = hashEntry(agentDir, path, manifest);
    const remote = hashEntry(repoAgentDir, path, manifest);
    const base = Object.hasOwn(state.files, path) ? state.files[path] : null;
    return {
      path,
      status: changeStatus(local, remote, base),
      localKind: local?.kind ?? null,
      remoteKind: remote?.kind ?? null,
      localHash: local?.hash ?? null,
      remoteHash: remote?.hash ?? null,
      baseHash: base?.hash ?? null,
      localIsSymlink: isEntrySymlink(agentDir, path),
    };
  });
}

async function openRepo(options: SyncOptions) {
  const agentDir = resolveAgentDir(options.agentDir);
  const paths = getSyncPaths(agentDir);
  const git = options.git ?? createGitClient();
  const config = readConfig(paths.configFile);
  if (!config || !(await git.isGitRepo(paths.repoDir))) {
    throw new Error("Not initialized. Run /sync init first.");
  }
  return { agentDir, paths, git, config };
}

export async function initRepo(
  options: SyncOptions & { repoUrl: string; branch?: string; force?: boolean },
): Promise<InitResult> {
  const paths = getSyncPaths(resolveAgentDir(options.agentDir));
  const git = options.git ?? createGitClient();
  await git.ensureGitAvailable();
  if (!options.force && existsSync(paths.configFile) && await git.isGitRepo(paths.repoDir)) {
    throw new Error("Already initialized. Use force to replace the local sync mirror.");
  }
  mkdirSync(paths.syncDir, { recursive: true });
  const tempDir = mkdtempSync(join(paths.syncDir, ".repo-clone-"));
  try {
    const clonedRepoDir = join(tempDir, "repo");
    await git.clone(options.repoUrl, clonedRepoDir, options.branch);
    const branch = options.branch || await git.getCurrentBranch(clonedRepoDir);
    const manifestFile = join(clonedRepoDir, basename(paths.repoManifestFile));
    const hasRemoteManifest = existsSync(manifestFile);
    const manifest = readManifest(manifestFile);
    const config = { repoUrl: options.repoUrl, branch, createdAt: new Date().toISOString() };

    rmSync(paths.repoDir, { recursive: true, force: true });
    renameSync(clonedRepoDir, paths.repoDir);
    if (options.force) rmSync(paths.stateFile, { force: true });
    writeConfig(paths.configFile, config);
    return { config, branch, hasRemoteManifest, manifest };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function applyScanDecisions(options: SyncOptions & { include?: string[]; ignore?: string[] }): SyncManifest {
  const { repoManifestFile } = getSyncPaths(resolveAgentDir(options.agentDir));
  const manifest = readManifest(repoManifestFile);
  const include = new Set(manifest.include);
  const ignore = new Set(manifest.ignore);
  for (const path of (options.include ?? []).map(normalizeEntryPath)) {
    include.add(path);
    ignore.delete(path);
  }
  for (const path of (options.ignore ?? []).map(normalizeEntryPath)) {
    ignore.add(path);
    include.delete(path);
  }
  manifest.include = [...include].sort();
  manifest.ignore = [...ignore].sort();
  writeManifest(repoManifestFile, manifest);
  return manifest;
}

export async function getSyncStatus(options: SyncOptions & { fetch?: boolean } = {}): Promise<SyncStatusReport> {
  const { agentDir, paths, git, config } = await openRepo(options);
  if (options.fetch !== false) await git.fetch(paths.repoDir);
  const branch = config.branch || await git.getCurrentBranch(paths.repoDir);
  const counts = await git.getAheadBehind(paths.repoDir, branch);
  const manifestDirty = await git.hasWorkingTreeChanges(paths.repoDir);
  // Only preparePull advances the mirror. Push must still see unpulled commits after status.
  const manifest = readManifest(paths.repoManifestFile);
  const entries = diffEntries(agentDir, paths.repoAgentDir, manifest, readState(paths.stateFile));
  return { config, branch, ...counts, manifest, entries, unmanaged: scanAgentDir(agentDir, manifest), manifestDirty };
}

function isLocalChange(entry: SyncEntryDiff): boolean {
  return entry.status === "local_added" || entry.status === "local_modified" || entry.status === "local_deleted";
}

export async function preparePull(options: SyncOptions = {}): Promise<PullPlan> {
  const { agentDir, paths, git, config } = await openRepo(options);
  await git.fetch(paths.repoDir);
  const { ahead, behind } = await git.getAheadBehind(paths.repoDir, config.branch);
  if (behind > 0) {
    if (ahead > 0) throw new Error("Local sync mirror has unpushed commits and has diverged from the remote.");
    if (await git.hasWorkingTreeChanges(paths.repoDir)) {
      throw new Error("Local sync mirror has uncommitted changes. Push or discard the mirror edits before pulling.");
    }
    await git.pullFastForward(paths.repoDir, config.branch);
  }
  const manifest = readManifest(paths.repoManifestFile);
  const entries = diffEntries(agentDir, paths.repoAgentDir, manifest, readState(paths.stateFile));
  return {
    entries, manifest, commitsPulled: behind,
    autoApply: entries.filter(({ status }) => status === "remote_added" || status === "remote_modified"),
    promptRequired: entries.filter(({ status }) => status === "conflict" || status === "remote_deleted"),
    keptLocal: entries.filter(isLocalChange),
    unchanged: entries.filter(({ status }) => status === "unchanged"),
  };
}

function readPackages(agentDir: string): string[] {
  const file = join(agentDir, "settings.json");
  return statSync(file, { throwIfNoEntry: false })?.isFile() ? extractPackageSources(readFileSync(file, "utf8")) : [];
}

function recordEntry(state: SyncState, path: string, entry: NonNullable<Entry>, updatedAt: string): void {
  // Filenames such as __proto__ must remain ordinary own keys in the JSON record.
  Object.defineProperty(state.files, path, {
    value: { ...entry, updatedAt }, enumerable: true, configurable: true, writable: true,
  });
}

function saveSyncState(file: string, state: SyncState, manifest: SyncManifest, updatedAt: string): void {
  const included = new Set(manifest.include);
  for (const path of Object.keys(state.files)) {
    if (!included.has(path)) delete state.files[path];
  }
  state.lastSyncAt = updatedAt;
  writeState(file, state);
}

export function executePull(plan: PullPlan, options: SyncOptions & {
  decisions?: Record<string, PullDecision>;
  defaultConflictDecision?: PullDecision;
} = {}): PullResult {
  const agentDir = resolveAgentDir(options.agentDir);
  const paths = getSyncPaths(agentDir);
  const packagesBefore = readPackages(agentDir);
  const backup = createBackupSession(paths.backupsDir);
  let backupUsed = false;
  const state = readState(paths.stateFile);
  const updatedAt = new Date().toISOString();
  const applied: string[] = [];
  const deleted: string[] = [];
  const skipped: string[] = [];
  const keptLocal = plan.keptLocal.map((entry) => entry.path);
  const settingsIgnoreKeys = plan.manifest.settingsIgnoreKeys;

  for (const { path, localHash, remoteHash, remoteKind } of plan.unchanged) {
    if (localHash && remoteHash && remoteKind) recordEntry(state, path, { hash: remoteHash, kind: remoteKind }, updatedAt);
  }
  for (const entry of [...plan.autoApply, ...plan.promptRequired]) {
    const { path, status, remoteHash, remoteKind } = entry;
    const prompt = status === "conflict" || status === "remote_deleted";
    const fallback = prompt ? options.defaultConflictDecision ?? "skip" : "overwrite";
    const decision = options.decisions && Object.hasOwn(options.decisions, path) ? options.decisions[path] : fallback;
    if (decision !== "overwrite") {
      skipped.push(path);
      continue;
    }
    if (lstatSync(resolveSafeChild(agentDir, path), { throwIfNoEntry: false })) {
      backup.backupPath(agentDir, path);
      backupUsed = true;
    }
    if (remoteHash !== null && remoteKind !== null) {
      copyEntryFromRepo(paths.repoAgentDir, agentDir, path, { settingsIgnoreKeys, selfHints: options.selfHints });
      recordEntry(state, path, { hash: remoteHash, kind: remoteKind }, updatedAt);
      applied.push(path);
    } else {
      removeEntry(agentDir, path);
      delete state.files[path];
      deleted.push(path);
    }
  }
  saveSyncState(paths.stateFile, state, plan.manifest, updatedAt);
  if (backupUsed) pruneBackups(paths.backupsDir);
  const packagesAfter = readPackages(agentDir);
  const packagesChanged = packagesBefore.length !== packagesAfter.length ||
    packagesBefore.some((source, index) => source !== packagesAfter[index]);
  return {
    applied, deleted, skipped, keptLocal, backupDir: backupUsed ? backup.dir : null,
    packagesBefore, packagesAfter, packagesChanged,
    settingsUpdated: applied.includes("settings.json") || deleted.includes("settings.json"),
  };
}

export async function preparePush(options: SyncOptions = {}): Promise<PushPlan> {
  const { ahead, behind, entries, manifestDirty, unmanaged } = await getSyncStatus(options);
  return {
    blockedByRemoteAhead: behind > 0, behind, ahead, manifestDirty,
    candidates: entries.filter((entry) => isLocalChange(entry) || entry.status === "conflict"),
    unmanagedRecommended: unmanaged.filter(({ category }) => category === "recommended"),
  };
}

export async function executePush(
  plan: PushPlan, options: SyncOptions & { selectedPaths?: string[]; message?: string } = {},
): Promise<PushResult> {
  if (plan.blockedByRemoteAhead) throw new Error("Remote has newer commits; run pull first");
  const { agentDir, paths, git, config } = await openRepo(options);
  const manifest = readManifest(paths.repoManifestFile);
  const selected = new Set(options.selectedPaths ?? plan.candidates.filter(isLocalChange).map(({ path }) => path));
  const pushedPaths: string[] = [];
  const deletedPaths: string[] = [];
  const skippedPaths: string[] = [];
  for (const { path, localHash } of plan.candidates) {
    if (!selected.has(path)) {
      skippedPaths.push(path);
    } else if (localHash !== null) {
      copyEntryToRepo(agentDir, paths.repoAgentDir, path, manifest);
      pushedPaths.push(path);
    } else {
      removeEntry(paths.repoAgentDir, path);
      deletedPaths.push(path);
    }
  }
  if (!existsSync(paths.repoManifestFile)) writeManifest(paths.repoManifestFile, manifest);
  const count = pushedPaths.length + deletedPaths.length;
  const message = options.message ?? (count ? `sync: update ${count} entries` : "sync: update manifest");
  const { committed, pushed } = await git.commitAndPush(paths.repoDir, message, config.branch);
  const state = readState(paths.stateFile);
  const updatedAt = new Date().toISOString();
  // A retry may publish a previous commit without copying any entries this time.
  for (const path of manifest.include) {
    const local = hashEntry(agentDir, path, manifest);
    const repo = hashEntry(paths.repoAgentDir, path, manifest);
    if (local && repo && local.hash === repo.hash && local.kind === repo.kind) {
      recordEntry(state, path, repo, updatedAt);
    } else if (!local && !repo) {
      delete state.files[path];
    }
  }
  saveSyncState(paths.stateFile, state, manifest, updatedAt);
  return { pushedPaths, deletedPaths, skippedPaths, committed, pushed };
}
