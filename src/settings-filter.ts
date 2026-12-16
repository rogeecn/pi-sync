type Settings = Record<string, unknown>;

function parseSettings(raw: string | null): Settings | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function formatSettings(settings: Settings): string {
  return JSON.stringify(settings, null, 2) + "\n";
}

export function stripSettingsNoise(rawJson: string, ignoreKeys: string[]): string {
  const settings = parseSettings(rawJson);
  if (!settings) return rawJson;
  for (const key of ignoreKeys) delete settings[key];
  return formatSettings(settings);
}

function packageSource(entry: unknown): string {
  const source = entry && typeof entry === "object" && "source" in entry ? entry.source : entry;
  return typeof source === "string" ? source.trim() : "";
}

export function isSelfPackageEntry(entry: unknown, selfHints: string[] = []): boolean {
  const source = packageSource(entry);
  if (!source) return false;
  if (selfHints.some((hint) => hint.trim() === source)) return true;
  if (/^(?:npm:|@)/.test(source)) return /^(?:npm:)?@rogeecn\/pi-sync(?:@.+)?$/.test(source);

  const normalized = source.replaceAll("\\", "/").replace(/\/+$/, "");
  if (/^(?:git:|https?:|ssh:|git@|github\.com\/)/i.test(normalized)) {
    return /[/:]rogeecn\/pi-sync(?:\.git)?(?:@.+)?$/i.test(normalized);
  }
  return normalized.endsWith("/pi-sync");
}

export function mergeSettingsOnPull(
  localRaw: string | null,
  remoteRaw: string,
  ignoreKeys: string[],
  selfHints: string[] = [],
): string {
  const merged = parseSettings(remoteRaw);
  if (!merged) return remoteRaw;
  const local = parseSettings(localRaw);
  if (local) {
    for (const key of ignoreKeys) {
      const descriptor = Object.getOwnPropertyDescriptor(local, key);
      if (descriptor) Object.defineProperty(merged, key, descriptor);
    }
    const isSelf = (entry: unknown) => isSelfPackageEntry(entry, selfHints);
    const localSelf = Array.isArray(local.packages) ? local.packages.find(isSelf) : undefined;
    if (localSelf !== undefined) {
      const packages = Array.isArray(merged.packages) ? merged.packages : [];
      if (!packages.some(isSelf)) merged.packages = [...packages, localSelf];
    }
  }
  return formatSettings(merged);
}

export function extractPackageSources(rawJson: string | null): string[] {
  const packages = parseSettings(rawJson)?.packages;
  if (!Array.isArray(packages)) return [];
  return [...new Set(packages.map(packageSource).filter(Boolean))].sort();
}
