import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { isManagedPath, scanAgentDir } from "../src/scanner.ts";
import { createDefaultManifest } from "../src/store.ts";

function setup(t: TestContext) {
  const agent = mkdtempSync(join(tmpdir(), "pi-sync-scan-"));
  t.after(() => rmSync(agent, { recursive: true, force: true }));
  return { agent, manifest: createDefaultManifest() };
}

test("manifest matching observes path boundaries and gives include precedence", () => {
  const manifest = createDefaultManifest();
  manifest.include = ["skills/demo", "settings.json"];
  manifest.ignore = ["skills", "cache"];
  assert.equal(isManagedPath("./settings.json", manifest), "included");
  assert.equal(isManagedPath("skills/demo", manifest), "included");
  assert.equal(isManagedPath("skills/demo/SKILL.md", manifest), "included");
  assert.equal(isManagedPath("skills/demo-2", manifest), "ignored");
  assert.equal(isManagedPath("cache/item", manifest), "ignored");
  assert.equal(isManagedPath("cache-other", manifest), "unmanaged");
});

test("scans individual container children and only reports newly discovered entries", (t) => {
  const { agent, manifest } = setup(t);
  for (const dir of ["extensions", "skills/demo/nested", "prompts", "themes"]) {
    mkdirSync(join(agent, dir), { recursive: true });
  }
  for (const name of ["extensions/foo.ts", "prompts/test.md", "themes/dark.json", "skills/demo/SKILL.md"]) {
    writeFileSync(join(agent, name), "");
  }
  const scanned = scanAgentDir(agent, manifest);
  assert.deepEqual(scanned.map(({ path, kind, reason }) => [path, kind, reason]), [
    ["extensions/foo.ts", "file", "Local extension"], ["prompts/test.md", "file", "Prompt"],
    ["skills/demo", "dir", "Skill"], ["themes/dark.json", "file", "Theme"],
  ]);
  assert.ok(scanned.every((entry) => entry.category === "recommended" && !entry.isSymlink));
  manifest.include = ["extensions/foo.ts", "themes"];
  manifest.ignore = ["prompts", "skills/demo"];
  assert.deepEqual(scanAgentDir(agent, manifest), []);
  for (const dir of ["extensions", "prompts", "skills", "themes"]) mkdirSync(join(agent, dir, "new"));
  assert.deepEqual(scanAgentDir(agent, manifest).map((entry) => entry.path), ["extensions/new", "skills/new"]);
});

test("classifies core files, credentials, and plugin files and data", (t) => {
  const { agent, manifest } = setup(t);
  const core = ["settings.json", "mcp.json", "keybindings.json", "models.json", "AGENTS.md", "SYSTEM.md"];
  const secrets = ["auth.json", "mcp-auth.json", "cloud-token"];
  const plugins = ["pi-fusion.json", "plannotator.json", "project.sqlite.json"];
  for (const file of [...core, ...secrets, ...plugins]) writeFileSync(join(agent, file), "");
  mkdirSync(join(agent, "pi-fusion"));
  writeFileSync(join(agent, "pi-fusion/data"), "");
  const scanned = scanAgentDir(agent, manifest);
  assert.ok(scanned.every((entry) => entry.category === "recommended"));
  assert.deepEqual(scanned.map((entry) => entry.path), [...core, ...secrets, ...plugins, "pi-fusion"].sort());
  const reasons = new Map(scanned.map((entry) => [entry.path, entry.reason]));
  for (const name of core) assert.equal(reasons.get(name), "Pi core config");
  for (const name of secrets) assert.equal(reasons.get(name), "Credentials");
  for (const name of plugins) assert.equal(reasons.get(name), "Plugin config");
  assert.equal(reasons.get("pi-fusion"), "Plugin data");
});

test("all local runtime and generated-file rules sort after recommendations", (t) => {
  const { agent, manifest } = setup(t);
  const dirs = ["sessions", "npm", "install", "bin", "tmp", "cache", "logs", "node_modules", ".codegraph", ".git"];
  const files = [
    "trust.json", "mcp-project-approvals.json", "models-store.json", "crashes.json", ".DS_Store", "package.json",
    "package-lock.json", "a.log", "a.log.1", "a.bak", "a.bak.2026", "a.backup", "a.old", "a.orig", "a.tmp",
    "a.temp", "a.swp", "a~", "a-cache.json", "a.sqlite", "a.sqlite-wal", "b.db", "b.db-shm", "a.lock", "a.pid",
  ];
  for (const dir of dirs) mkdirSync(join(agent, dir));
  for (const file of [...files, "zz.json"]) writeFileSync(join(agent, file), "");
  const [first, ...rest] = scanAgentDir(agent, manifest);
  assert.equal(first.path, "zz.json");
  assert.ok(rest.every((entry) => entry.category === "default_ignore" && entry.reason));
  assert.deepEqual(rest.map((entry) => entry.path), [...dirs, ...files].sort());
});

test("skips internal state and broken links and reports live symlink target kinds", (t) => {
  const { agent, manifest } = setup(t);
  mkdirSync(join(agent, ".pi-sync"));
  mkdirSync(join(agent, "skills"));
  mkdirSync(join(agent, "actual"));
  writeFileSync(join(agent, "actual/file"), "");
  manifest.ignore = ["actual"];
  symlinkSync("actual/file", join(agent, "config"));
  symlinkSync("../actual", join(agent, "skills/link"), "dir");
  symlinkSync("missing", join(agent, "skills/broken"));
  symlinkSync("self", join(agent, "self"));
  assert.deepEqual(scanAgentDir(agent, manifest), [
    { path: "config", kind: "file", isSymlink: true, category: "recommended", reason: "Plugin config" },
    { path: "skills/link", kind: "dir", isSymlink: true, category: "recommended", reason: "Skill" },
  ]);
});

test("ignores jsonl session files, cache dirs, and runtime-only plugin directories while keeping mixed config dirs", (t) => {
  const { agent, manifest } = setup(t);
  writeFileSync(join(agent, "run-history.jsonl"), '{"cmd":"test"}\n');
  writeFileSync(join(agent, "events.ndjson"), "{}\n");
  mkdirSync(join(agent, "web-search-cache"));
  mkdirSync(join(agent, "missions"));
  mkdirSync(join(agent, "pi-fusion/sidekick"), { recursive: true });
  writeFileSync(join(agent, "pi-fusion/sidekick/01.jsonl"), '{"session":1}\n');
  mkdirSync(join(agent, "fff/frecency"), { recursive: true });
  writeFileSync(join(agent, "fff/frecency/data.mdb"), "binary");
  mkdirSync(join(agent, "pi-web-access"));
  writeFileSync(join(agent, "pi-web-access/last-seen-version.json"), "{}");
  mkdirSync(join(agent, "context-prune"));
  writeFileSync(join(agent, "context-prune/settings.json"), '{"enabled":true}\n');
  writeFileSync(join(agent, "context-prune/usage.jsonl"), '{"tokens":1}\n');
  mkdirSync(join(agent, "extensions"));
  writeFileSync(join(agent, "extensions/trace.jsonl"), "{}\n");

  const scanned = scanAgentDir(agent, manifest);
  const byPath = new Map(scanned.map((entry) => [entry.path, entry]));
  assert.equal(byPath.get("context-prune")?.category, "recommended");
  for (const ignored of [
    "run-history.jsonl", "events.ndjson", "web-search-cache", "missions",
    "pi-fusion", "fff", "pi-web-access", "extensions/trace.jsonl",
  ]) {
    assert.equal(byPath.get(ignored)?.category, "default_ignore", `${ignored} should be default_ignore`);
  }
});
