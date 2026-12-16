import assert from "node:assert/strict";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { getSyncPaths, normalizeEntryPath, resolveAgentDir, resolveSafeChild } from "../src/paths.ts";
import {
  createBackupSession, createDefaultManifest, DEFAULT_SETTINGS_IGNORE_KEYS, pruneBackups,
  readConfig, readManifest, readState, writeConfig, writeManifest, writeState,
} from "../src/store.ts";
import type { SyncManifest, SyncState } from "../src/types.ts";

function temporaryAgent(t: TestContext): string {
  const root = mkdtempSync(path.join(tmpdir(), "pi-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("agent directory precedence and sync layout", () => {
  const original = process.env.PI_CODING_AGENT_DIR;
  try {
    delete process.env.PI_CODING_AGENT_DIR;
    assert.equal(resolveAgentDir(), path.join(homedir(), ".pi", "agent"));
    process.env.PI_CODING_AGENT_DIR = "env-agent";
    assert.equal(resolveAgentDir(), "env-agent");
    assert.equal(resolveAgentDir("override"), "override");
  } finally {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
  }
  const syncDir = path.join("agent", ".pi-sync");
  const repoDir = path.join(syncDir, "repo");
  assert.deepEqual(getSyncPaths("agent"), {
    syncDir,
    configFile: path.join(syncDir, "config.json"),
    stateFile: path.join(syncDir, "state.json"),
    repoDir,
    repoAgentDir: path.join(repoDir, "agent"),
    repoManifestFile: path.join(repoDir, "sync-manifest.json"),
    repoPackagesFile: path.join(repoDir, "packages.json"),
    backupsDir: path.join(syncDir, "backups"),
  });
});

test("entry paths normalize separators and reject traversal and internal sync data", (t) => {
  const root = temporaryAgent(t);
  assert.equal(normalizeEntryPath("./skills//./demo/"), "skills/demo");
  assert.equal(normalizeEntryPath(".\\skills\\demo\\"), "skills/demo");
  assert.equal(resolveSafeChild(root, "./skills/demo"), path.join(root, "skills", "demo"));
  for (const bad of ["", " ", ".", "./", "/etc", "C:\\demo", "\\\\host\\dir", "..", "a/../b", "a\\..\\b", ".pi-sync", "./.pi-sync/repo", "a\0b"]) {
    assert.throws(() => normalizeEntryPath(bad), /Unsafe/, bad);
    assert.throws(() => resolveSafeChild(root, bad), /Unsafe/, bad);
  }
  symlinkSync(tmpdir(), path.join(root, "outside"), "dir");
  assert.throws(() => resolveSafeChild(root, "outside/file"), /Symlink/);
});

test("config and state round-trip, with defaults only for missing files", (t) => {
  const { configFile, stateFile } = getSyncPaths(temporaryAgent(t));
  assert.equal(readConfig(configFile), null);
  assert.deepEqual(readState(stateFile), { version: 1, files: {} });
  const createdAt = "2026-01-02T03:04:05.000Z";
  const config = { repoUrl: "https://example.org/repo.git", branch: "main", createdAt };
  const state: SyncState = {
    version: 1,
    lastSyncAt: createdAt,
    files: { skills: { hash: "abc", kind: "dir", updatedAt: createdAt } },
  };
  writeConfig(configFile, config);
  writeState(stateFile, state);
  assert.deepEqual(readConfig(configFile), config);
  assert.deepEqual(readState(stateFile), state);
  writeFileSync(stateFile, "{");
  assert.throws(() => readState(stateFile), SyntaxError);
});

test("manifest defaults are independent and entries are canonical on disk and on read", (t) => {
  const { repoManifestFile } = getSyncPaths(temporaryAgent(t));
  const defaults = createDefaultManifest();
  assert.deepEqual(defaults.settingsIgnoreKeys, [...DEFAULT_SETTINGS_IGNORE_KEYS].sort());
  assert.deepEqual(readManifest(repoManifestFile), defaults);
  defaults.settingsIgnoreKeys.length = 0;
  assert.equal(createDefaultManifest().settingsIgnoreKeys.length, 3);
  const manifest: SyncManifest = {
    version: 1,
    include: ["skills/", "./skills", "./agents/"],
    ignore: ["zzz/", "./cache/", "cache"],
    ignorePackages: [" npm:z ", "npm:a", "npm:a", ""],
    settingsIgnoreKeys: ["z", " a ", "a", ""],
  };
  const expected = {
    version: 1,
    include: ["agents", "skills"],
    ignore: ["cache", "zzz"],
    ignorePackages: ["npm:a", "npm:z"],
    settingsIgnoreKeys: ["a", "z"],
  };
  writeManifest(repoManifestFile, manifest);
  assert.equal(readFileSync(repoManifestFile, "utf8"), JSON.stringify(expected, null, 2) + "\n");
  assert.deepEqual(readManifest(repoManifestFile), expected);
  writeFileSync(repoManifestFile, JSON.stringify({ version: 1, include: manifest.include, ignore: manifest.ignore, settingsIgnoreKeys: manifest.settingsIgnoreKeys }));
  assert.deepEqual(readManifest(repoManifestFile), { ...expected, ignorePackages: [] });
  assert.throws(() => writeManifest(repoManifestFile, { ...manifest, include: ["../escape"] }), /Unsafe/);
});

test("backup sessions are lazy and preserve files, trees, and verbatim links", (t) => {
  const root = temporaryAgent(t);
  const { backupsDir } = getSyncPaths(root);
  const session = createBackupSession(backupsDir);
  assert.match(path.basename(session.dir), /^\d{8}-\d{6}-\d{3}$/);
  session.backupPath(root, "missing");
  assert.equal(existsSync(backupsDir), false);
  mkdirSync(path.join(root, "skills/demo"), { recursive: true });
  writeFileSync(path.join(root, "skills/demo/README"), "skill");
  writeFileSync(path.join(root, "settings.json"), "original");
  symlinkSync("../../settings.json", path.join(root, "skills/demo/link"));
  symlinkSync("missing", path.join(root, "dangling"));
  symlinkSync("missing", path.join(root, "skills/demo/dangling"));
  for (const name of ["settings.json", "skills", "dangling"]) session.backupPath(root, name);
  writeFileSync(path.join(root, "settings.json"), "edited");
  session.backupPath(root, "settings.json");
  assert.equal(readFileSync(path.join(session.dir, "settings.json"), "utf8"), "original");
  assert.equal(readFileSync(path.join(session.dir, "skills/demo/README"), "utf8"), "skill");
  assert.equal(readlinkSync(path.join(session.dir, "skills/demo/link")), "../../settings.json");
  assert.equal(readlinkSync(path.join(session.dir, "dangling")), "missing");
  assert.equal(readlinkSync(path.join(session.dir, "skills/demo/dangling")), "missing");
  assert.throws(() => session.backupPath(root, "../escape"), /Unsafe/);
});

test("two sessions never share a backup directory", (t) => {
  const root = temporaryAgent(t);
  const { backupsDir } = getSyncPaths(root);
  writeFileSync(path.join(root, "file"), "first");
  const first = createBackupSession(backupsDir);
  mkdirSync(first.dir, { recursive: true });
  const occupied = first.dir;
  first.backupPath(root, "file");
  assert.notEqual(first.dir, occupied);
  assert.deepEqual(readdirSync(occupied), []);
});

test("pruning retains newest timestamps and leaves unrelated files and links alone", (t) => {
  const root = temporaryAgent(t);
  const { backupsDir } = getSyncPaths(root);
  pruneBackups(backupsDir);
  for (const name of ["20250101-000000-000", "20250201-000000-001", "20250201-000000-002", "other"]) {
    mkdirSync(path.join(backupsDir, name), { recursive: true });
  }
  writeFileSync(path.join(backupsDir, "20240304-000000-000"), "file");
  symlinkSync(root, path.join(backupsDir, "20240305-000000-000"), "dir");
  pruneBackups(backupsDir, 1);
  assert.deepEqual(readdirSync(backupsDir).sort(), ["20240304-000000-000", "20240305-000000-000", "20250201-000000-002", "other"]);
  pruneBackups(backupsDir, 0);
  assert.equal(existsSync(path.join(backupsDir, "20250201-000000-002")), false);
  assert.ok(lstatSync(path.join(backupsDir, "20240305-000000-000")).isSymbolicLink());
});
