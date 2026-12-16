import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isSelfPackageEntry } from "./settings-filter.ts";
import type { PackageSpec, PackagesFile } from "./types.ts";

export interface PackageScanCandidate {
  identity: string;
  source: string;
  spec: PackageSpec;
  isLocalPath: boolean;
  category: "recommended" | "default_ignore";
  reason: string;
}

export interface PackagePullItem {
  identity: string;
  source: string;
  remoteSpec: PackageSpec;
  localSpec: PackageSpec | null;
  status: "remote_added" | "remote_modified";
}

export interface PackagePullPlan {
  hasPackagesFile: boolean;
  fromLegacySettings: boolean;
  installable: PackagePullItem[];
  alreadyInstalled: PackageSpec[];
  localOnly: PackageSpec[];
}

export interface PackagePushItem {
  identity: string;
  source: string;
  localSpec: PackageSpec | null;
  remoteSpec: PackageSpec | null;
  status: "local_added" | "local_modified" | "remote_only";
  isLocalPath: boolean;
}

export interface PackagePushPlan {
  hasPackagesFile: boolean;
  candidates: PackagePushItem[];
  unchanged: PackageSpec[];
}

export function packageSource(entry: unknown): string {
  const source = entry && typeof entry === "object" && "source" in entry ? entry.source : entry;
  return typeof source === "string" ? source.trim() : "";
}

export function isValidPackageSpec(entry: unknown): entry is PackageSpec {
  if (typeof entry === "string") return entry.trim().length > 0;
  return Boolean(
    entry && typeof entry === "object" && !Array.isArray(entry) &&
    typeof (entry as Record<string, unknown>).source === "string" &&
    ((entry as Record<string, unknown>).source as string).trim().length > 0,
  );
}

export function isLocalPathPackage(entry: PackageSpec): boolean {
  const source = packageSource(entry);
  return !/^(?:npm:|git:|https?:\/\/|ssh:\/\/|git@)/i.test(source);
}

export function packageIdentity(entry: PackageSpec, selfHints: string[] = []): string {
  if (isSelfPackageEntry(entry, selfHints)) return "self:@rogeecn/pi-sync";
  const source = packageSource(entry);
  if (/^npm:/i.test(source)) {
    const rest = source.slice(4).trim();
    const scoped = rest.match(/^(@[^/]+\/[^@]+)(?:@.+)?$/);
    if (scoped) return `npm:${scoped[1]}`;
    const unscoped = rest.match(/^([^@]+)(?:@.+)?$/);
    if (unscoped) return `npm:${unscoped[1]}`;
    return `npm:${rest}`;
  }
  if (/^(?:git:|https?:\/\/|ssh:\/\/|git@)/i.test(source)) {
    let normalized = source.replace(/#[^#]+$/, "");
    const lastSlash = normalized.lastIndexOf("/");
    if (lastSlash >= 0) {
      const head = normalized.slice(0, lastSlash + 1);
      const tail = normalized.slice(lastSlash + 1).replace(/@[^/]+$/, "");
      normalized = head + tail;
    }
    return normalized.replace(/\/+$/, "").replace(/\.git$/i, "");
  }
  return source.replaceAll("\\", "/").replace(/\/+$/, "");
}

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortObjectKeys);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortObjectKeys((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export function normalizePackageSpec(entry: PackageSpec): PackageSpec {
  if (typeof entry === "string") return entry.trim();
  const keys = Object.keys(entry);
  if (keys.length === 1 && keys[0] === "source") return entry.source.trim();
  return { ...entry, source: entry.source.trim() };
}

export function canonicalPackageSpec(entry: PackageSpec): string {
  return JSON.stringify(sortObjectKeys(normalizePackageSpec(entry)));
}

export function normalizePackagesList(entries: unknown[], selfHints: string[] = []): PackageSpec[] {
  const byIdentity = new Map<string, PackageSpec>();
  for (const raw of entries) {
    if (!isValidPackageSpec(raw)) continue;
    const spec = normalizePackageSpec(raw);
    const id = packageIdentity(spec, selfHints);
    if (!byIdentity.has(id)) byIdentity.set(id, spec);
  }
  return [...byIdentity.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([, spec]) => spec);
}

export function readPackagesFile(filePath: string, selfHints: string[] = []): PackagesFile {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PackagesFile>;
    if (parsed.version !== 1) throw new Error(`Unsupported packages file version: ${parsed.version}`);
    return {
      version: 1,
      packages: normalizePackagesList(Array.isArray(parsed.packages) ? parsed.packages : [], selfHints),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, packages: [] };
    throw error;
  }
}

export function writePackagesFile(filePath: string, packages: PackageSpec[], selfHints: string[] = []): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const data: PackagesFile = { version: 1, packages: normalizePackagesList(packages, selfHints) };
  writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
}

function readPackagesFromSettingsFile(settingsPath: string): PackageSpec[] {
  if (!statSync(settingsPath, { throwIfNoEntry: false })?.isFile()) return [];
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.packages)) return [];
    return parsed.packages.filter(isValidPackageSpec).map(normalizePackageSpec);
  } catch {
    return [];
  }
}

export function readLocalPackages(agentDir: string): PackageSpec[] {
  return readPackagesFromSettingsFile(path.join(agentDir, "settings.json"));
}

export function readRepoPackages(
  repoPackagesFile: string,
  repoAgentDir: string,
  selfHints: string[] = [],
): { packages: PackageSpec[]; hasPackagesFile: boolean; fromLegacySettings: boolean } {
  if (existsSync(repoPackagesFile)) {
    return {
      packages: readPackagesFile(repoPackagesFile, selfHints).packages,
      hasPackagesFile: true,
      fromLegacySettings: false,
    };
  }
  const legacy = normalizePackagesList(readPackagesFromSettingsFile(path.join(repoAgentDir, "settings.json")), selfHints);
  return {
    packages: legacy,
    hasPackagesFile: false,
    fromLegacySettings: legacy.length > 0,
  };
}

export function scanLocalPackages(
  localPackages: PackageSpec[],
  remotePackages: PackageSpec[],
  ignorePackages: string[],
  selfHints: string[] = [],
): PackageScanCandidate[] {
  const remoteIds = new Set(remotePackages.map((entry) => packageIdentity(entry, selfHints)));
  const ignoredIds = new Set(ignorePackages);
  const seen = new Set<string>();
  const candidates: PackageScanCandidate[] = [];

  for (const spec of localPackages) {
    const identity = packageIdentity(spec, selfHints);
    if (seen.has(identity) || remoteIds.has(identity) || ignoredIds.has(identity)) continue;
    seen.add(identity);
    const source = packageSource(spec);
    const localPath = isLocalPathPackage(spec);
    candidates.push({
      identity,
      source,
      spec,
      isLocalPath: localPath,
      category: localPath ? "default_ignore" : "recommended",
      reason: localPath
        ? "Local path (machine-specific)"
        : /^npm:/i.test(source) ? "npm package" : "Git package",
    });
  }

  return candidates.sort((a, b) => {
    if (a.category !== b.category) return a.category === "recommended" ? -1 : 1;
    return a.source < b.source ? -1 : a.source > b.source ? 1 : 0;
  });
}

export function planPackagePull(
  localPackages: PackageSpec[],
  remotePackages: PackageSpec[],
  meta: { hasPackagesFile: boolean; fromLegacySettings: boolean },
  selfHints: string[] = [],
): PackagePullPlan {
  const localById = new Map<string, PackageSpec>();
  for (const spec of localPackages) {
    const id = packageIdentity(spec, selfHints);
    if (!localById.has(id)) localById.set(id, spec);
  }
  const remoteById = new Map<string, PackageSpec>();
  for (const spec of remotePackages) {
    const id = packageIdentity(spec, selfHints);
    if (!remoteById.has(id)) remoteById.set(id, spec);
  }

  const installable: PackagePullItem[] = [];
  const alreadyInstalled: PackageSpec[] = [];
  for (const [identity, remoteSpec] of [...remoteById.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const localSpec = localById.get(identity) ?? null;
    if (!localSpec) {
      installable.push({ identity, source: packageSource(remoteSpec), remoteSpec, localSpec: null, status: "remote_added" });
    } else if (isSelfPackageEntry(localSpec, selfHints) || canonicalPackageSpec(localSpec) === canonicalPackageSpec(remoteSpec)) {
      alreadyInstalled.push(localSpec);
    } else {
      installable.push({ identity, source: packageSource(remoteSpec), remoteSpec, localSpec, status: "remote_modified" });
    }
  }

  const localOnly = [...localById.entries()]
    .filter(([identity]) => !remoteById.has(identity))
    .map(([, spec]) => spec);

  return {
    hasPackagesFile: meta.hasPackagesFile,
    fromLegacySettings: meta.fromLegacySettings,
    installable,
    alreadyInstalled,
    localOnly,
  };
}

export function planPackagePush(
  localPackages: PackageSpec[],
  remotePackages: PackageSpec[],
  ignorePackages: string[],
  hasPackagesFile: boolean,
  selfHints: string[] = [],
): PackagePushPlan {
  const ignored = new Set(ignorePackages);
  const localById = new Map<string, PackageSpec>();
  for (const spec of localPackages) {
    const id = packageIdentity(spec, selfHints);
    if (!localById.has(id)) localById.set(id, spec);
  }
  const remoteById = new Map<string, PackageSpec>();
  for (const spec of remotePackages) {
    const id = packageIdentity(spec, selfHints);
    if (!remoteById.has(id)) remoteById.set(id, spec);
  }

  const candidates: PackagePushItem[] = [];
  const unchanged: PackageSpec[] = [];
  const allIds = [...new Set([...localById.keys(), ...remoteById.keys()])].sort();

  for (const identity of allIds) {
    const localSpec = localById.get(identity) ?? null;
    const remoteSpec = remoteById.get(identity) ?? null;
    if (localSpec && !remoteSpec) {
      if (ignored.has(identity)) continue;
      candidates.push({
        identity,
        source: packageSource(localSpec),
        localSpec,
        remoteSpec: null,
        status: "local_added",
        isLocalPath: isLocalPathPackage(localSpec),
      });
    } else if (!localSpec && remoteSpec) {
      candidates.push({
        identity,
        source: packageSource(remoteSpec),
        localSpec: null,
        remoteSpec,
        status: "remote_only",
        isLocalPath: isLocalPathPackage(remoteSpec),
      });
    } else if (localSpec && remoteSpec) {
      if (
        canonicalPackageSpec(localSpec) === canonicalPackageSpec(remoteSpec) ||
        (isSelfPackageEntry(localSpec, selfHints) && isLocalPathPackage(localSpec) && !isLocalPathPackage(remoteSpec))
      ) {
        unchanged.push(remoteSpec);
      } else {
        candidates.push({
          identity,
          source: packageSource(localSpec),
          localSpec,
          remoteSpec,
          status: "local_modified",
          isLocalPath: isLocalPathPackage(localSpec),
        });
      }
    }
  }

  return { hasPackagesFile, candidates, unchanged };
}

export function mergePackagesIntoLocalSettings(
  agentDir: string,
  selectedRemoteSpecs: PackageSpec[],
  selfHints: string[] = [],
): { added: string[]; updated: string[]; changed: boolean } {
  if (!selectedRemoteSpecs.length) return { added: [], updated: [], changed: false };
  const settingsPath = path.join(agentDir, "settings.json");
  let settings: Record<string, unknown> = {};
  if (statSync(settingsPath, { throwIfNoEntry: false })?.isFile()) {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Local settings.json must be a JSON object to update packages.");
    }
    settings = parsed as Record<string, unknown>;
  }

  const current: unknown[] = Array.isArray(settings.packages) ? [...settings.packages] : [];
  const added: string[] = [];
  const updated: string[] = [];

  for (const rawSpec of selectedRemoteSpecs) {
    const spec = normalizePackageSpec(rawSpec);
    const id = packageIdentity(spec, selfHints);
    const existingIndex = current.findIndex(
      (entry) => isValidPackageSpec(entry) && packageIdentity(entry, selfHints) === id,
    );
    if (existingIndex === -1) {
      current.push(spec);
      added.push(packageSource(spec));
    } else {
      const existing = current[existingIndex] as PackageSpec;
      if (!isSelfPackageEntry(existing, selfHints) && canonicalPackageSpec(existing) !== canonicalPackageSpec(spec)) {
        current[existingIndex] = spec;
        updated.push(packageSource(spec));
      }
    }
  }

  if (!added.length && !updated.length) return { added, updated, changed: false };

  settings.packages = current;
  mkdirSync(agentDir, { recursive: true });
  if (lstatSync(settingsPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    rmSync(settingsPath, { force: true });
  }
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  return { added, updated, changed: true };
}
