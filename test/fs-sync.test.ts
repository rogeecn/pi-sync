import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
  copyEntryFromRepo, copyEntryToRepo, hashEntry, isEntrySymlink, isRuntimeOnlyDirectory, removeEntry,
} from "../src/fs-sync.ts";
import { getSyncPaths } from "../src/paths.ts";
import { DEFAULT_SETTINGS_IGNORE_KEYS } from "../src/store.ts";

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-sync-fs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agent = join(root, "agent");
  mkdirSync(agent);
  return { root, agent, repo: getSyncPaths(agent).repoAgentDir };
}

test("hashes binary bytes with a file prefix and follows leaf links", (t) => {
  const { root, agent, repo } = setup(t);
  const data = Buffer.from([0xff, 0x00, 0x80, 42]);
  writeFileSync(join(root, "source"), data);
  symlinkSync("../source", join(agent, "binary"));
  symlinkSync("missing", join(agent, "dangling"));
  const hash = createHash("sha256").update("file\0").update(data).digest("hex");
  assert.deepEqual(hashEntry(agent, "binary"), { kind: "file", hash });
  assert.equal(hashEntry(agent, "missing"), null);
  assert.equal(hashEntry(agent, "dangling"), null);
  assert.equal(isEntrySymlink(agent, "missing"), false);
  assert.equal(isEntrySymlink(agent, "dangling"), true);
  copyEntryToRepo(agent, repo, "binary");
  assert.equal(isEntrySymlink(repo, "binary"), false);
  assert.deepEqual(readFileSync(join(repo, "binary")), data);
  assert.throws(() => copyEntryFromRepo(repo, agent, "dangling"));
  assert.equal(isEntrySymlink(agent, "dangling"), true);
});

test("directory hashes include paths, empty directories and bytes independent of creation order", (t) => {
  const { agent } = setup(t);
  for (const dir of ["a", "b"]) {
    mkdirSync(join(agent, dir));
    for (const name of dir === "a" ? ["z", "A"] : ["A", "z"]) writeFileSync(join(agent, dir, name), name);
  }
  const baseline = hashEntry(agent, "a");
  assert.equal(baseline?.kind, "dir");
  assert.deepEqual(hashEntry(agent, "b"), baseline);
  mkdirSync(join(agent, "b/empty"));
  assert.notDeepEqual(hashEntry(agent, "b"), baseline);
  removeEntry(agent, "b/empty");
  writeFileSync(join(agent, "b/z"), "other");
  assert.notDeepEqual(hashEntry(agent, "b"), baseline);
  removeEntry(agent, "b/z");
  writeFileSync(join(agent, "b/y"), "z");
  assert.notDeepEqual(hashEntry(agent, "b"), baseline);
});

test("directory copies dereference aliases, preserve executable bits and skip noise, cycles and dangling links", (t) => {
  const { root, agent, repo } = setup(t);
  const source = join(root, "checkout");
  mkdirSync(join(source, "child/empty"), { recursive: true });
  writeFileSync(join(source, "child/run"), "run");
  chmodSync(join(source, "child/run"), 0o751);
  symlinkSync(source, join(agent, "skills"), "dir");
  symlinkSync("child", join(source, "alias"), "dir");
  symlinkSync("child/run", join(source, "file"));
  const baseline = hashEntry(agent, "skills");
  symlinkSync("..", join(source, "child/back"), "dir");
  symlinkSync("loop", join(source, "loop"));
  symlinkSync("nowhere", join(source, "broken"));
  for (const name of [".git", "node_modules", ".codegraph"]) {
    mkdirSync(join(source, "child", name));
    writeFileSync(join(source, "child", name, "noise"), "skip");
  }
  writeFileSync(join(source, ".DS_Store"), "skip");
  assert.deepEqual(hashEntry(agent, "skills"), baseline);
  copyEntryToRepo(agent, repo, "skills");
  assert.deepEqual(hashEntry(repo, "skills"), baseline);
  assert.deepEqual(readdirSync(join(repo, "skills")).sort(), ["alias", "child", "file"]);
  for (const name of ["skills", "skills/alias", "skills/file"]) assert.equal(isEntrySymlink(repo, name), false);
  assert.deepEqual(readdirSync(join(repo, "skills/alias")).sort(), ["empty", "run"]);
  assert.equal(statSync(join(repo, "skills/alias/run")).mode & 0o111, 0o111);
  removeEntry(agent, "skills");
  assert.ok(existsSync(source));
  copyEntryFromRepo(repo, agent, "skills");
  assert.deepEqual(hashEntry(agent, "skills"), baseline);
  assert.equal(isEntrySymlink(agent, "skills"), false);
});

test("re-copy removes stale children and replaces leaf links without touching their targets", (t) => {
  const { root, agent, repo } = setup(t);
  mkdirSync(join(agent, "skills/demo"), { recursive: true });
  writeFileSync(join(agent, "skills/demo/old"), "old");
  copyEntryToRepo(agent, repo, "skills/demo");
  removeEntry(agent, "skills/demo/old");
  copyEntryToRepo(agent, repo, "skills/demo");
  assert.deepEqual(readdirSync(join(repo, "skills/demo")), []);
  writeFileSync(join(root, "outside"), "original");
  removeEntry(agent, "skills/demo");
  symlinkSync(join(root, "outside"), join(agent, "skills/demo"));
  copyEntryFromRepo(repo, agent, "skills/demo");
  assert.equal(isEntrySymlink(agent, "skills/demo"), false);
  assert.ok(statSync(join(agent, "skills/demo")).isDirectory());
  assert.equal(readFileSync(join(root, "outside"), "utf8"), "original");
  removeEntry(agent, "missing");
});

test("settings hash and push strip packages and noise, pull preserves local packages and keys through a symlink", (t) => {
  const { root, agent, repo } = setup(t);
  const options = { settingsIgnoreKeys: DEFAULT_SETTINGS_IGNORE_KEYS, selfHints: ["/work/custom"] };
  const local = { theme: "dark", packages: ["/work/custom", "npm:local-only"], radiusIntroShown: false };
  const target = join(root, "original.json");
  writeFileSync(target, JSON.stringify(local));
  symlinkSync(target, join(agent, "settings.json"));
  const expected = JSON.stringify({ theme: "dark" }, null, 2) + "\n";
  const hash = createHash("sha256").update("file\0" + expected).digest("hex");
  assert.deepEqual(hashEntry(agent, "settings.json", options), { kind: "file", hash });
  copyEntryToRepo(agent, repo, "./settings.json", options);
  assert.equal(readFileSync(join(repo, "settings.json"), "utf8"), expected);
  writeFileSync(join(repo, "settings.json"), '{"theme":"light","packages":["npm:ignored-legacy"]}');
  copyEntryFromRepo(repo, agent, "settings.json", options);
  assert.equal(isEntrySymlink(agent, "settings.json"), false);
  assert.deepEqual(JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")), { ...local, theme: "light" });
  assert.equal(readFileSync(target, "utf8"), JSON.stringify(local));
  removeEntry(agent, "settings.json");
  copyEntryFromRepo(repo, agent, "settings.json", options);
  assert.equal(readFileSync(join(agent, "settings.json"), "utf8"), '{\n  "theme": "light"\n}\n');
});

test("dereferencing a link to the existing destination preserves its contents", (t) => {
  const { agent, repo } = setup(t);
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "config"), "keep");
  symlinkSync(join(repo, "config"), join(agent, "config"));
  copyEntryToRepo(agent, repo, "config");
  assert.deepEqual(readdirSync(repo), ["config"]);
  assert.equal(readFileSync(join(repo, "config"), "utf8"), "keep");
  assert.equal(isEntrySymlink(repo, "config"), false);
});

test("unsafe paths are rejected before removing or overwriting data", (t) => {
  const { root, agent, repo } = setup(t);
  symlinkSync(root, join(agent, "link"), "dir");
  writeFileSync(join(root, "secret"), "keep");
  for (const name of ["link/secret", "../secret", ".pi-sync"]) {
    assert.throws(() => hashEntry(agent, name));
    assert.throws(() => copyEntryToRepo(agent, repo, name));
    assert.throws(() => copyEntryFromRepo(repo, agent, name));
    assert.throws(() => removeEntry(agent, name));
  }
  assert.equal(readFileSync(join(root, "secret"), "utf8"), "keep");
});

test("directory sync skips session and runtime files on push and preserves local runtime files on pull", (t) => {
  const { agent, repo } = setup(t);
  mkdirSync(join(agent, "context-prune/sidekick"), { recursive: true });
  mkdirSync(join(agent, "context-prune/cache"), { recursive: true });
  writeFileSync(join(agent, "context-prune/settings.json"), '{"enabled":true}\n');
  writeFileSync(join(agent, "context-prune/usage.jsonl"), '{"tokens":10}\n');
  writeFileSync(join(agent, "context-prune/settings.json.bak"), "backup");
  writeFileSync(join(agent, "context-prune/sidekick/01.jsonl"), '{"role":"user"}\n');
  writeFileSync(join(agent, "context-prune/cache/index.json"), "{}");

  const baseline = hashEntry(agent, "context-prune");
  writeFileSync(join(agent, "context-prune/usage.jsonl"), '{"tokens":999}\n');
  assert.deepEqual(hashEntry(agent, "context-prune"), baseline);
  assert.notDeepEqual(hashEntry(agent, "context-prune", { includeRuntime: true }), baseline);

  copyEntryToRepo(agent, repo, "context-prune");
  assert.deepEqual(readdirSync(join(repo, "context-prune")), ["settings.json"]);
  assert.deepEqual(hashEntry(repo, "context-prune", { includeRuntime: true }), baseline);

  // Pull updated config into an existing local directory without deleting local runtime/session files.
  writeFileSync(join(repo, "context-prune/settings.json"), '{"enabled":false}\n');
  writeFileSync(join(agent, "context-prune/stale.json"), "remove me");
  copyEntryFromRepo(repo, agent, "context-prune");
  assert.equal(readFileSync(join(agent, "context-prune/settings.json"), "utf8"), '{"enabled":false}\n');
  assert.equal(existsSync(join(agent, "context-prune/stale.json")), false);
  assert.equal(readFileSync(join(agent, "context-prune/usage.jsonl"), "utf8"), '{"tokens":999}\n');
  assert.equal(readFileSync(join(agent, "context-prune/sidekick/01.jsonl"), "utf8"), '{"role":"user"}\n');
  assert.equal(readFileSync(join(agent, "context-prune/cache/index.json"), "utf8"), "{}");

  mkdirSync(join(agent, "pi-fusion/sidekick"), { recursive: true });
  writeFileSync(join(agent, "pi-fusion/sidekick/session.jsonl"), '{"event":"start"}\n');
  mkdirSync(join(agent, "empty-dir"));
  assert.equal(isRuntimeOnlyDirectory(join(agent, "pi-fusion")), true);
  assert.equal(isRuntimeOnlyDirectory(join(agent, "context-prune")), false);
  assert.equal(isRuntimeOnlyDirectory(join(agent, "empty-dir")), false);

  // Top-level logs, backups, jsonl, and runtime-only dirs are never hashed or copied to repo.
  for (const blocked of ["debug.log", "app.log.1", "config.bak", "config.bak.old", "config.backup", "edit.swp", "settings.json~", "run-history.jsonl"]) {
    writeFileSync(join(agent, blocked), "runtime");
    assert.equal(hashEntry(agent, blocked), null, blocked);
    assert.ok(hashEntry(agent, blocked, { includeRuntime: true }), blocked);
    assert.throws(() => copyEntryToRepo(agent, repo, blocked), /Refusing to sync/, blocked);
  }
  assert.equal(hashEntry(agent, "pi-fusion"), null);
  assert.ok(hashEntry(agent, "pi-fusion", { includeRuntime: true }));
  assert.throws(() => copyEntryToRepo(agent, repo, "pi-fusion"), /Refusing to sync/);
});
