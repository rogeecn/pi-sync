import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { isRuntimeFileName } from "./filters.ts";
import {
  copyEntryFromRepo, copyEntryToRepo, hashEntry, isEntrySymlink, isRuntimeOnlyDirectory, removeEntry,
} from "./fs-sync.ts";
import { createGitClient } from "./git.ts";
import {
  mergePackagesIntoLocalSettings, packageIdentity, packageSource, planPackagePull, planPackagePush,
  readLocalPackages, readPackagesFile, readRepoPackages, scanLocalPackages, writePackagesFile,
} from "./packages.ts";
import type { PackagePullPlan, PackagePushPlan, PackageScanCandidate } from "./packages.ts";
import { getSyncPaths, normalizeEntryPath, resolveAgentDir, resolveSafeChild } from "./paths.ts";
import { scanAgentDir } from "./scanner.ts";
import type { ScanCandidate } from "./scanner.ts";
import { extractPackageSources, stripSettingsNoise } from "./settings-filter.ts";
import {
  createBackupSession, pruneBackups, readConfig, readManifest, readState, writeConfig, writeManifest, writeState,
} from "./store.ts";
import type {
  ChangeStatus, EntryKind, PackageSpec, PullDecision, SyncConfig, SyncManifest, SyncState,
} from "./types.ts";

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
  packagePull: PackagePullPlan;
  packagePush: PackagePushPlan;
  unmanagedPackages: PackageScanCandidate[];
}

export interface InitResult {
  config: SyncConfig;
  branch: string;
  hasRemoteManifest: boolean;
  hasRemotePackages: boolean;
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
  packages: PackagePullPlan;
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
  packagesAdded: string[];
  packagesUpdated: string[];
  packagesSkipped: string[];
  packagesKeptLocal: string[];
  settingsUpdated: boolean;
}

export interface PushPlan {
  blockedByRemoteAhead: boolean;
  behind: number;
  ahead: number;
  candidates: SyncEntryDiff[];
  manifestDirty: boolean;
  unmanagedRecommended: ScanCandidate[];
  packages: PackagePushPlan;
  unmanagedRecommendedPackages: PackageScanCandidate[];
}

export interface PushResult {
  pushedPaths: string[];
  deletedPaths: string[];
  skippedPaths: string[];
  packagesAdded: string[];
  packagesUpdated: string[];
  packagesRemoved: string[];
  packagesSkipped: string[];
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
    // Include any runtime files still present in an older repo so they show up and get cleaned on push.
    const remote = hashEntry(repoAgentDir, path, { ...manifest, includeRuntime: true });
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
    const packagesFile = join(clonedRepoDir, basename(paths.repoPackagesFile));
    const clonedAgentDir = join(clonedRepoDir, basename(paths.repoAgentDir));
    const hasRemoteManifest = existsSync(manifestFile);
    const manifest = readManifest(manifestFile);
    const repoPackages = readRepoPackages(packagesFile, clonedAgentDir, options.selfHints);
    const hasRemotePackages = repoPackages.hasPackagesFile || repoPackages.packages.length > 0;
    const config = { repoUrl: options.repoUrl, branch, createdAt: new Date().toISOString() };

    rmSync(paths.repoDir, { recursive: true, force: true });
    renameSync(clonedRepoDir, paths.repoDir);
    if (options.force) rmSync(paths.stateFile, { force: true });
    writeConfig(paths.configFile, config);
    return { config, branch, hasRemoteManifest, hasRemotePackages, manifest };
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

export function applyPackageScanDecisions(
  options: SyncOptions & { include?: PackageSpec[]; ignore?: string[] },
): { packages: PackageSpec[]; manifest: SyncManifest } {
  const paths = getSyncPaths(resolveAgentDir(options.agentDir));
  const manifest = readManifest(paths.repoManifestFile);
  const current = existsSync(paths.repoPackagesFile)
    ? readPackagesFile(paths.repoPackagesFile, options.selfHints).packages
    : [];
  const byId = new Map<string, PackageSpec>();
  for (const spec of current) byId.set(packageIdentity(spec, options.selfHints), spec);
  const ignored = new Set(manifest.ignorePackages);

  for (const spec of options.include ?? []) {
    const id = packageIdentity(spec, options.selfHints);
    byId.set(id, spec);
    ignored.delete(id);
  }
  for (const id of options.ignore ?? []) {
    const trimmed = id.trim();
    if (!trimmed) continue;
    ignored.add(trimmed);
    byId.delete(trimmed);
  }

  manifest.ignorePackages = [...ignored].sort();
  const packages = [...byId.values()];
  if ((options.include?.length ?? 0) > 0 || existsSync(paths.repoPackagesFile)) {
    writePackagesFile(paths.repoPackagesFile, packages, options.selfHints);
  }
  if ((options.ignore?.length ?? 0) > 0 || existsSync(paths.repoManifestFile)) {
    writeManifest(paths.repoManifestFile, manifest);
  }
  return { packages: readPackagesFile(paths.repoPackagesFile, options.selfHints).packages, manifest };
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
  const localPackages = readLocalPackages(agentDir);
  const repoPackagesForPull = readRepoPackages(paths.repoPackagesFile, paths.repoAgentDir, options.selfHints);
  const repoPackagesForPush = repoPackagesForPull.hasPackagesFile ? repoPackagesForPull.packages : [];
  const packagePull = planPackagePull(
    localPackages,
    repoPackagesForPull.packages,
    { hasPackagesFile: repoPackagesForPull.hasPackagesFile, fromLegacySettings: repoPackagesForPull.fromLegacySettings },
    options.selfHints,
  );
  const packagePush = planPackagePush(
    localPackages,
    repoPackagesForPush,
    manifest.ignorePackages,
    repoPackagesForPull.hasPackagesFile,
    options.selfHints,
  );
  const unmanagedPackages = scanLocalPackages(
    localPackages,
    repoPackagesForPush,
    manifest.ignorePackages,
    options.selfHints,
  );
  return {
    config, branch, ...counts, manifest, entries,
    unmanaged: scanAgentDir(agentDir, manifest),
    manifestDirty,
    packagePull,
    packagePush,
    unmanagedPackages,
  };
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
  const localPackages = readLocalPackages(agentDir);
  const repoPackages = readRepoPackages(paths.repoPackagesFile, paths.repoAgentDir, options.selfHints);
  const packages = planPackagePull(
    localPackages,
    repoPackages.packages,
    { hasPackagesFile: repoPackages.hasPackagesFile, fromLegacySettings: repoPackages.fromLegacySettings },
    options.selfHints,
  );
  return {
    entries, manifest, commitsPulled: behind, packages,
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
  selectedPackages?: string[];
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
    else if (!localHash && !remoteHash) delete state.files[path];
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

  // Separate incremental plugin merge into local settings.json.
  const selectedPackageIds = options.selectedPackages !== undefined
    ? new Set(options.selectedPackages)
    : new Set(plan.packages.installable.map((item) => item.identity));
  const selectedSpecs: PackageSpec[] = [];
  const packagesSkipped: string[] = [];
  for (const item of plan.packages.installable) {
    if (selectedPackageIds.has(item.identity)) selectedSpecs.push(item.remoteSpec);
    else packagesSkipped.push(item.source);
  }
  let packagesAdded: string[] = [];
  let packagesUpdated: string[] = [];
  if (selectedSpecs.length) {
    if (lstatSync(resolveSafeChild(agentDir, "settings.json"), { throwIfNoEntry: false })) {
      backup.backupPath(agentDir, "settings.json");
      backupUsed = true;
    }
    const merged = mergePackagesIntoLocalSettings(agentDir, selectedSpecs, options.selfHints);
    packagesAdded = merged.added;
    packagesUpdated = merged.updated;
  }

  saveSyncState(paths.stateFile, state, plan.manifest, updatedAt);
  if (backupUsed) pruneBackups(paths.backupsDir);
  const packagesAfter = readPackages(agentDir);
  const packagesChanged = packagesAdded.length > 0 || packagesUpdated.length > 0;
  return {
    applied, deleted, skipped, keptLocal, backupDir: backupUsed ? backup.dir : null,
    packagesBefore, packagesAfter, packagesChanged,
    packagesAdded, packagesUpdated, packagesSkipped,
    packagesKeptLocal: plan.packages.localOnly.map(packageSource),
    settingsUpdated: applied.includes("settings.json") || deleted.includes("settings.json"),
  };
}

export async function preparePush(options: SyncOptions = {}): Promise<PushPlan> {
  const { ahead, behind, entries, manifestDirty, unmanaged, packagePush, unmanagedPackages } = await getSyncStatus(options);
  return {
    blockedByRemoteAhead: behind > 0, behind, ahead, manifestDirty,
    candidates: entries.filter((entry) => isLocalChange(entry) || entry.status === "conflict"),
    unmanagedRecommended: unmanaged.filter(({ category }) => category === "recommended"),
    packages: packagePush,
    unmanagedRecommendedPackages: unmanagedPackages.filter(({ category }) => category === "recommended"),
  };
}

function isBlockedRuntimeOnDisk(agentDir: string, relPath: string): boolean {
  const source = resolveSafeChild(agentDir, relPath);
  const stat = statSync(source, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isFile()) return isRuntimeFileName(basename(source));
  if (stat.isDirectory()) return isRuntimeOnlyDirectory(source);
  return false;
}

function stripLegacyPackagesFromRepoSettings(repoAgentDir: string, ignoreKeys: string[]): boolean {
  const settingsFile = join(repoAgentDir, "settings.json");
  if (!statSync(settingsFile, { throwIfNoEntry: false })?.isFile()) return false;
  const raw = readFileSync(settingsFile, "utf8");
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, "packages")) {
    return false;
  }
  writeFileSync(settingsFile, stripSettingsNoise(raw, ignoreKeys), { mode: 0o600 });
  return true;
}

export async function executePush(
  plan: PushPlan,
  options: SyncOptions & { selectedPaths?: string[]; selectedPackages?: string[]; message?: string } = {},
): Promise<PushResult> {
  if (plan.blockedByRemoteAhead) throw new Error("Remote has newer commits; run pull first");
  const { agentDir, paths, git, config } = await openRepo(options);
  const manifest = readManifest(paths.repoManifestFile);
  let manifestChanged = false;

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
      if (isBlockedRuntimeOnDisk(agentDir, path)) {
        manifest.include = manifest.include.filter((item) => item !== path);
        if (!manifest.ignore.includes(path)) manifest.ignore = [...manifest.ignore, path].sort();
        manifestChanged = true;
      }
    }
  }

  // Separate plugin list updates into <repo>/packages.json.
  const defaultPackageSelection = plan.packages.candidates
    .filter((item) => (item.status === "local_added" && !item.isLocalPath) || item.status === "local_modified")
    .map((item) => item.identity);
  const selectedPackageIds = new Set(options.selectedPackages ?? defaultPackageSelection);
  const currentRemotePackages = existsSync(paths.repoPackagesFile)
    ? readPackagesFile(paths.repoPackagesFile, options.selfHints).packages
    : [];
  const nextPackages = new Map<string, PackageSpec>();
  for (const spec of currentRemotePackages) nextPackages.set(packageIdentity(spec, options.selfHints), spec);

  const packagesAdded: string[] = [];
  const packagesUpdated: string[] = [];
  const packagesRemoved: string[] = [];
  const packagesSkipped: string[] = [];

  for (const item of plan.packages.candidates) {
    if (!selectedPackageIds.has(item.identity)) {
      packagesSkipped.push(item.source);
      continue;
    }
    if (item.status === "local_added" && item.localSpec) {
      nextPackages.set(item.identity, item.localSpec);
      packagesAdded.push(item.source);
    } else if (item.status === "local_modified" && item.localSpec) {
      nextPackages.set(item.identity, item.localSpec);
      packagesUpdated.push(item.source);
    } else if (item.status === "remote_only") {
      nextPackages.delete(item.identity);
      packagesRemoved.push(item.source);
    }
  }

  const packageChangeCount = packagesAdded.length + packagesUpdated.length + packagesRemoved.length;
  if (packageChangeCount > 0) {
    writePackagesFile(paths.repoPackagesFile, [...nextPackages.values()], options.selfHints);
  }
  if (existsSync(paths.repoPackagesFile) || packageChangeCount > 0) {
    stripLegacyPackagesFromRepoSettings(paths.repoAgentDir, manifest.settingsIgnoreKeys);
  }
  if (manifestChanged || !existsSync(paths.repoManifestFile)) {
    writeManifest(paths.repoManifestFile, manifest);
  }

  const fileCount = pushedPaths.length + deletedPaths.length;
  const summaryParts: string[] = [];
  if (fileCount) summaryParts.push(`${fileCount} config${fileCount === 1 ? "" : "s"}`);
  if (packageChangeCount) summaryParts.push(`${packageChangeCount} plugin${packageChangeCount === 1 ? "" : "s"}`);
  const message = options.message ?? (summaryParts.length ? `sync: update ${summaryParts.join(", ")}` : "sync: update manifest");

  const { committed, pushed } = await git.commitAndPush(paths.repoDir, message, config.branch);
  const state = readState(paths.stateFile);
  const updatedAt = new Date().toISOString();
  // A retry may publish a previous commit without copying any entries this time.
  for (const path of manifest.include) {
    const local = hashEntry(agentDir, path, manifest);
    const repo = hashEntry(paths.repoAgentDir, path, { ...manifest, includeRuntime: true });
    if (local && repo && local.hash === repo.hash && local.kind === repo.kind) {
      recordEntry(state, path, repo, updatedAt);
    } else if (!local && !repo) {
      delete state.files[path];
    }
  }
  saveSyncState(paths.stateFile, state, manifest, updatedAt);
  return {
    pushedPaths, deletedPaths, skippedPaths,
    packagesAdded, packagesUpdated, packagesRemoved, packagesSkipped,
    committed, pushed,
  };
}
