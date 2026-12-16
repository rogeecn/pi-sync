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
  delete settings.packages;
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
  _selfHints: string[] = [],
): string {
  const merged = parseSettings(remoteRaw);
  if (!merged) return remoteRaw;
  // Packages are synced separately via packages.json; never let settings.json pull alter local packages.
  delete merged.packages;
  const local = parseSettings(localRaw);
  if (local) {
    for (const key of ["packages", ...ignoreKeys]) {
      const descriptor = Object.getOwnPropertyDescriptor(local, key);
      if (descriptor) Object.defineProperty(merged, key, descriptor);
    }
  }
  return formatSettings(merged);
}

export function extractPackageSources(rawJson: string | null): string[] {
  const packages = parseSettings(rawJson)?.packages;
  if (!Array.isArray(packages)) return [];
  return [...new Set(packages.map(packageSource).filter(Boolean))].sort();
}
