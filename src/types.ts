export type EntryKind = "file" | "dir";

export type PackageSpec = string | ({ source: string } & Record<string, unknown>);

export interface PackagesFile {
  version: 1;
  packages: PackageSpec[];
}

export interface SyncConfig {
  repoUrl: string;
  branch?: string;
  createdAt: string;
}

export interface SyncManifest {
  version: 1;
  include: string[];
  ignore: string[];
  ignorePackages: string[];
  settingsIgnoreKeys: string[];
}

export interface FileSyncRecord {
  hash: string;
  kind: EntryKind;
  updatedAt: string;
}

export interface SyncState {
  version: 1;
  lastSyncAt?: string;
  files: Record<string, FileSyncRecord>;
}

export type ChangeStatus =
  | "unchanged"
  | "local_modified"
  | "local_added"
  | "local_deleted"
  | "remote_modified"
  | "remote_added"
  | "remote_deleted"
  | "conflict";

export type PullDecision = "overwrite" | "skip";

export type { ExecFn, ExecResult } from "./git.ts";
