import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
  isLocalPathPackage, mergePackagesIntoLocalSettings, packageIdentity, planPackagePull, planPackagePush,
  readLocalPackages, readPackagesFile, readRepoPackages, scanLocalPackages, writePackagesFile,
} from "../src/packages.ts";
import { isEntrySymlink } from "../src/fs-sync.ts";

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-sync-pkg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agent = join(root, "agent");
  const repo = join(root, "repo");
  mkdirSync(agent);
  mkdirSync(join(repo, "agent"), { recursive: true });
  return { root, agent, repo, packagesFile: join(repo, "packages.json"), repoAgentDir: join(repo, "agent") };
}

test("packageIdentity normalizes npm versions, git refs, local paths, and self packages", () => {
  assert.equal(packageIdentity("npm:@rogeecn/pi-local-acp@0.2.0"), "npm:@rogeecn/pi-local-acp");
  assert.equal(packageIdentity("npm:@rogeecn/pi-fusion"), "npm:@rogeecn/pi-fusion");
  assert.equal(packageIdentity("npm:pi-ntfy@1.0.0"), "npm:pi-ntfy");
  assert.equal(packageIdentity({ source: "npm:pi-ntfy@2.0.0", skills: [] }), "npm:pi-ntfy");
  assert.equal(packageIdentity("git:github.com/user/repo.git@v1.0.0"), "git:github.com/user/repo");
  assert.equal(packageIdentity("git:git@github.com:user/repo.git@main"), "git:git@github.com:user/repo");
  assert.equal(packageIdentity("https://github.com/user/repo.git#dev"), "https://github.com/user/repo");
  assert.equal(packageIdentity("/home/rogee/my-plugin/"), "/home/rogee/my-plugin");
  assert.equal(packageIdentity("npm:@rogeecn/pi-sync@0.2.0"), "self:@rogeecn/pi-sync");
  assert.equal(packageIdentity("/work/pi-sync"), "self:@rogeecn/pi-sync");
  assert.equal(packageIdentity("/work/custom", ["/work/custom"]), "self:@rogeecn/pi-sync");

  assert.equal(isLocalPathPackage("npm:pi-ntfy"), false);
  assert.equal(isLocalPathPackage("git:github.com/a/b"), false);
  assert.equal(isLocalPathPackage("https://github.com/a/b"), false);
  assert.equal(isLocalPathPackage("./local-ext"), true);
  assert.equal(isLocalPathPackage("/home/rogee/ext"), true);
});

test("packages.json round-trip deduplicates, sorts, and falls back to legacy agent/settings.json", (t) => {
  const { packagesFile, repoAgentDir } = setup(t);
  assert.deepEqual(readPackagesFile(packagesFile), { version: 1, packages: [] });
  writeFileSync(join(repoAgentDir, "settings.json"), JSON.stringify({
    theme: "dark",
    packages: ["npm:pi-b", "npm:pi-a"],
  }));
  const legacy = readRepoPackages(packagesFile, repoAgentDir);
  assert.equal(legacy.hasPackagesFile, false);
  assert.equal(legacy.fromLegacySettings, true);
  assert.deepEqual(legacy.packages, ["npm:pi-a", "npm:pi-b"]);

  writePackagesFile(packagesFile, [" npm:z ", { source: "npm:a", skills: [] }, "npm:z@1.0.0"]);
  const loaded = readRepoPackages(packagesFile, repoAgentDir);
  assert.equal(loaded.hasPackagesFile, true);
  assert.equal(loaded.fromLegacySettings, false);
  assert.deepEqual(loaded.packages, [{ source: "npm:a", skills: [] }, "npm:z"]);
});

test("scanLocalPackages classifies installable vs local paths and skips managed or ignored entries", () => {
  const local = [
    "npm:pi-a",
    "npm:pi-b@1.0.0",
    "git:github.com/user/pi-c@v1",
    "/home/rogee/local-plugin",
    "npm:pi-ignored",
  ];
  const scanned = scanLocalPackages(local, ["npm:pi-a"], ["npm:pi-ignored"]);
  assert.deepEqual(scanned.map((c) => [c.identity, c.category, c.isLocalPath]), [
    ["git:github.com/user/pi-c", "recommended", false],
    ["npm:pi-b", "recommended", false],
    ["/home/rogee/local-plugin", "default_ignore", true],
  ]);
});

test("planPackagePull and planPackagePush handle incremental merge, version updates, self-package, and remote-only items", () => {
  const local = [
    "/work/pi-sync",
    "npm:pi-same",
    "npm:pi-ver@1.0.0",
    "npm:pi-local-only",
    "./machine-only",
  ];
  const remote = [
    "npm:@rogeecn/pi-sync",
    "npm:pi-same",
    "npm:pi-ver@2.0.0",
    "npm:pi-new",
    "npm:pi-remote-only",
  ];

  const pullPlan = planPackagePull(local, remote, { hasPackagesFile: true, fromLegacySettings: false });
  assert.deepEqual(pullPlan.installable.map((item) => [item.source, item.status]), [
    ["npm:pi-new", "remote_added"],
    ["npm:pi-remote-only", "remote_added"],
    ["npm:pi-ver@2.0.0", "remote_modified"],
  ]);
  assert.equal(pullPlan.alreadyInstalled.length, 2); // pi-same + self
  assert.deepEqual(pullPlan.localOnly, ["npm:pi-local-only", "./machine-only"]);

  const pushPlan = planPackagePush(local, remote, [], true);
  assert.deepEqual(pushPlan.candidates.map((item) => [item.source, item.status, item.isLocalPath]), [
    ["./machine-only", "local_added", true],
    ["npm:pi-local-only", "local_added", false],
    ["npm:pi-new", "remote_only", false],
    ["npm:pi-remote-only", "remote_only", false],
    ["npm:pi-ver@1.0.0", "local_modified", false],
  ]);
  assert.equal(pushPlan.unchanged.length, 2); // pi-same + self (local checkout doesn't clobber npm self)
});

test("mergePackagesIntoLocalSettings incrementally adds and updates selected plugins while keeping local ones and replacing symlinks", (t) => {
  const { root, agent } = setup(t);
  const originalTarget = join(root, "real-settings.json");
  writeFileSync(originalTarget, JSON.stringify({
    theme: "dark",
    packages: ["npm:@rogeecn/pi-sync", "npm:local-only", "npm:pi-ver@1.0.0"],
  }));
  symlinkSync(originalTarget, join(agent, "settings.json"));

  const result = mergePackagesIntoLocalSettings(agent, [
    "npm:pi-new",
    { source: "npm:pi-ver@2.0.0", skills: [] },
    "npm:@rogeecn/pi-sync@0.2.0",
  ]);
  assert.equal(result.changed, true);
  assert.deepEqual(result.added, ["npm:pi-new"]);
  assert.deepEqual(result.updated, ["npm:pi-ver@2.0.0"]);
  assert.equal(isEntrySymlink(agent, "settings.json"), false);
  const updated = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8"));
  assert.equal(updated.theme, "dark");
  assert.deepEqual(updated.packages, [
    "npm:@rogeecn/pi-sync",
    "npm:local-only",
    { source: "npm:pi-ver@2.0.0", skills: [] },
    "npm:pi-new",
  ]);
  assert.deepEqual(readLocalPackages(agent), updated.packages);
});
