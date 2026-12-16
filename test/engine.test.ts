import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
  applyScanDecisions, diffEntries, executePull, executePush, getSyncStatus, initRepo, preparePull, preparePush,
} from "../src/engine.ts";
import { createGitClient } from "../src/git.ts";
import { getSyncPaths } from "../src/paths.ts";
import { readConfig, readManifest, readState } from "../src/store.ts";

const fusion = "pi-fusion.json";
const acp = "local-acp.json";
const retry = "pi-retry.json";
const settings = "settings.json";
const skill = "skills/demo";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-sync-engine-"));
  const original = process.env;
  process.env = { ...original };
  t.after(() => {
    process.env = original;
    rmSync(root, { recursive: true, force: true });
  });
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GIT_")) delete process.env[key];
  }
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  const repoUrl = join(root, "remote.git");
  git(root, "init", "--bare", "--initial-branch=main", repoUrl);
  const machineA = join(root, "machineA");
  const machineB = join(root, "machineB");
  mkdirSync(machineA);
  mkdirSync(machineB);
  return { root, repoUrl, machineA, machineB };
}

function write(agentDir: string, path: string, value: unknown): void {
  writeFileSync(join(agentDir, path), JSON.stringify(value));
}

function read(agentDir: string, path: string) {
  return JSON.parse(readFileSync(join(agentDir, path), "utf8"));
}

function linkSkill(root: string, agentDir: string): string {
  const source = join(root, "checkout");
  mkdirSync(source);
  writeFileSync(join(source, "SKILL.md"), "demo skill");
  mkdirSync(join(agentDir, "skills"));
  symlinkSync(source, join(agentDir, skill), "dir");
  return source;
}

async function push(agentDir: string, selectedPaths?: string[]) {
  return executePush(await preparePush({ agentDir }), { agentDir, selectedPaths });
}

async function syncedPair(t: TestContext, include = [fusion]) {
  const pair = setup(t);
  const { machineA, machineB, repoUrl } = pair;
  await initRepo({ agentDir: machineA, repoUrl });
  for (const path of include) write(machineA, path, "initial");
  applyScanDecisions({ agentDir: machineA, include });
  await push(machineA);
  await initRepo({ agentDir: machineB, repoUrl });
  const result = executePull(await preparePull({ agentDir: machineB }), { agentDir: machineB });
  assert.equal(result.backupDir, null);
  assert.deepEqual(result.applied, [...include].sort());
  return pair;
}

test("bootstrap and restore a new machine with settings preservation and a dereferenced skill", async (t) => {
  const { root, machineA, machineB, repoUrl } = setup(t);
  const init = await initRepo({ agentDir: machineA, repoUrl });
  assert.equal(init.hasRemoteManifest, false);
  assert.equal(init.branch, "main");
  assert.deepEqual(readConfig(getSyncPaths(machineA).configFile), init.config);
  write(machineA, settings, { theme: "dark", packages: ["npm:other"], lastChangelogVersion: "A" });
  write(machineA, fusion, { enabled: true });
  linkSkill(root, machineA);
  const manifest = applyScanDecisions({ agentDir: machineA, include: [settings, fusion, "./skills/demo/"] });
  const outgoing = await preparePush({ agentDir: machineA });
  assert.equal(outgoing.manifestDirty, true);
  assert.ok(outgoing.candidates.every((entry) => entry.status === "local_added"));
  assert.equal(outgoing.candidates.find((entry) => entry.path === skill)?.localIsSymlink, true);
  const sent = await executePush(outgoing, { agentDir: machineA, message: "initial sync" });
  assert.deepEqual(sent.pushedPaths, manifest.include);
  assert.ok(sent.committed && sent.pushed);
  assert.equal(git(repoUrl, "log", "-1", "--format=%s"), "initial sync");
  assert.deepEqual(JSON.parse(git(repoUrl, "show", `main:agent/${settings}`)), { theme: "dark", packages: ["npm:other"] });

  const self = { source: "npm:@rogeecn/pi-sync", extensions: ["./src/index.ts"] };
  const original = { packages: [self], lastChangelogVersion: "B" };
  write(machineB, settings, original);
  const restore = await initRepo({ agentDir: machineB, repoUrl });
  assert.equal(restore.hasRemoteManifest, true);
  assert.deepEqual(restore.manifest, manifest);
  const plan = await preparePull({ agentDir: machineB });
  assert.deepEqual(plan.promptRequired.map((entry) => entry.status), ["conflict"]);
  assert.deepEqual(plan.autoApply.map((entry) => entry.path), [fusion, skill]);
  const result = executePull(plan, { agentDir: machineB, decisions: { [settings]: "overwrite" } });
  assert.ok(result.backupDir);
  assert.deepEqual(read(result.backupDir, settings), original);
  assert.deepEqual(read(machineB, fusion), { enabled: true });
  assert.ok(lstatSync(join(machineB, skill)).isDirectory());
  assert.equal(readFileSync(join(machineB, skill, "SKILL.md"), "utf8"), "demo skill");
  assert.deepEqual(read(machineB, settings), { theme: "dark", packages: ["npm:other", self], lastChangelogVersion: "B" });
  assert.deepEqual(result.packagesBefore, [self.source]);
  assert.deepEqual(result.packagesAfter, [self.source, "npm:other"]);
  assert.ok(result.packagesChanged && result.settingsUpdated);
  const paths = getSyncPaths(machineB);
  const state = readState(paths.stateFile);
  assert.equal(state.files[settings].hash, plan.promptRequired[0].remoteHash);
  assert.ok(state.lastSyncAt);
});

test("local-only edits survive an unrelated pull and selective push", async (t) => {
  const { machineA, machineB, repoUrl } = await syncedPair(t, [fusion, acp, retry]);
  const paths = getSyncPaths(machineB);
  const base = readState(paths.stateFile).files[acp];
  write(machineB, acp, "machine B");
  write(machineA, fusion, "machine A");
  await push(machineA);
  const plan = await preparePull({ agentDir: machineB });
  assert.equal(plan.commitsPulled, 1);
  assert.equal(plan.autoApply[0].status, "remote_modified");
  const result = executePull(plan, { agentDir: machineB });
  assert.deepEqual(result.keptLocal, [acp]);
  assert.deepEqual(result.applied, [fusion]);
  assert.equal(read(machineB, fusion), "machine A");
  assert.equal(read(machineB, acp), "machine B");
  assert.equal(result.settingsUpdated, false);
  assert.equal(result.packagesChanged, false);
  write(machineB, retry, "selected");
  const sent = await push(machineB, [retry]);
  assert.deepEqual(sent.pushedPaths, [retry]);
  assert.deepEqual(sent.skippedPaths, [acp]);
  assert.deepEqual(readState(paths.stateFile).files[acp], base);
  assert.equal(read(paths.repoAgentDir, acp), "initial");
  assert.equal(JSON.parse(git(repoUrl, "show", `main:agent/${acp}`)), "initial");
  assert.equal(JSON.parse(git(repoUrl, "show", `main:agent/${retry}`)), "selected");
});

test("conflicts default to skip in both directions and overwrite creates a backup", async (t) => {
  const { machineA, machineB } = await syncedPair(t);
  const paths = getSyncPaths(machineB);
  const base = readState(paths.stateFile).files[fusion];
  write(machineA, fusion, "remote");
  write(machineB, fusion, "local");
  await push(machineA);
  const plan = await preparePull({ agentDir: machineB });
  assert.deepEqual(plan.promptRequired.map((entry) => entry.status), ["conflict"]);
  const skipped = executePull(plan, { agentDir: machineB });
  assert.deepEqual(skipped.skipped, [fusion]);
  assert.equal(skipped.backupDir, null);
  assert.equal(read(machineB, fusion), "local");
  const outgoing = await preparePush({ agentDir: machineB });
  assert.equal(outgoing.candidates[0].status, "conflict");
  const sent = await executePush(outgoing, { agentDir: machineB });
  assert.deepEqual(sent.skippedPaths, [fusion]);
  assert.ok(!sent.committed && !sent.pushed);
  assert.deepEqual(readState(paths.stateFile).files[fusion], base);
  assert.equal(read(paths.repoAgentDir, fusion), "remote");
  const applied = executePull(await preparePull({ agentDir: machineB }), {
    agentDir: machineB, defaultConflictDecision: "overwrite",
  });
  assert.ok(applied.backupDir);
  assert.equal(read(applied.backupDir, fusion), "local");
  assert.equal(read(machineB, fusion), "remote");
  assert.equal(diffEntries(machineB, paths.repoAgentDir, plan.manifest, readState(paths.stateFile))[0].status, "unchanged");
});

test("remote deletions require a decision and only remove the local file on overwrite", async (t) => {
  const { machineA, machineB } = await syncedPair(t);
  rmSync(join(machineA, fusion));
  const sent = await push(machineA);
  assert.deepEqual(sent.deletedPaths, [fusion]);
  assert.equal(readState(getSyncPaths(machineA).stateFile).files[fusion], undefined);
  const plan = await preparePull({ agentDir: machineB });
  assert.equal(plan.promptRequired[0].status, "remote_deleted");
  const skipped = executePull(plan, { agentDir: machineB, decisions: { [fusion]: "skip" } });
  assert.deepEqual(skipped.skipped, [fusion]);
  assert.equal(skipped.backupDir, null);
  assert.equal(read(machineB, fusion), "initial");
  const applied = executePull(plan, { agentDir: machineB, decisions: { [fusion]: "overwrite" } });
  assert.deepEqual(applied.deleted, [fusion]);
  assert.ok(applied.backupDir);
  assert.equal(read(applied.backupDir, fusion), "initial");
  assert.equal(existsSync(join(machineB, fusion)), false);
  assert.equal(readState(getSyncPaths(machineB).stateFile).files[fusion], undefined);
  assert.equal((await preparePull({ agentDir: machineB })).unchanged[0].localHash, null);
});

test("status fetches without advancing the mirror and push stays blocked until pull", async (t) => {
  const { machineA, machineB } = await syncedPair(t);
  const paths = getSyncPaths(machineB);
  const head = git(paths.repoDir, "rev-parse", "HEAD");
  write(machineA, fusion, "new");
  await push(machineA);
  assert.equal((await getSyncStatus({ agentDir: machineB, fetch: false })).behind, 0);
  const report = await getSyncStatus({ agentDir: machineB });
  assert.equal(report.behind, 1);
  assert.equal(report.ahead, 0);
  assert.ok(report.hasRemoteBranch);
  assert.equal(report.entries[0].status, "unchanged");
  assert.equal(git(paths.repoDir, "rev-parse", "HEAD"), head);
  const blocked = await preparePush({ agentDir: machineB });
  assert.ok(blocked.blockedByRemoteAhead);
  await assert.rejects(executePush(blocked, { agentDir: machineB }), /Remote has newer commits; run pull first/);
  assert.equal(read(paths.repoAgentDir, fusion), "initial");
  executePull(await preparePull({ agentDir: machineB }), { agentDir: machineB });
  assert.equal((await preparePush({ agentDir: machineB })).blockedByRemoteAhead, false);
});

test("unchanged symlinked skill stays linked on its originating machine", async (t) => {
  const { root, machineA, repoUrl } = setup(t);
  await initRepo({ agentDir: machineA, repoUrl });
  const source = linkSkill(root, machineA);
  applyScanDecisions({ agentDir: machineA, include: [skill] });
  await push(machineA);
  const plan = await preparePull({ agentDir: machineA });
  assert.ok(plan.unchanged[0].localIsSymlink);
  assert.equal(plan.unchanged[0].remoteKind, "dir");
  const result = executePull(plan, { agentDir: machineA });
  assert.equal(result.backupDir, null);
  assert.deepEqual(result.applied, []);
  assert.equal(readlinkSync(join(machineA, skill)), source);
});

test("initialization guards, manifest-only commits, scan decisions and forced reset", async (t) => {
  const { machineA: agentDir, repoUrl } = setup(t);
  const paths = getSyncPaths(agentDir);
  await assert.rejects(getSyncStatus({ agentDir }), /Not initialized/);
  await assert.rejects(preparePush({ agentDir }), /Not initialized/);
  await assert.rejects(preparePull({ agentDir }), /Not initialized/);
  mkdirSync(paths.repoDir, { recursive: true });
  write(paths.repoDir, "stale", true);
  await initRepo({ agentDir, repoUrl, branch: "main" });
  assert.equal(existsSync(join(paths.repoDir, "stale")), false);
  await assert.rejects(initRepo({ agentDir, repoUrl }), /Already initialized/);
  const sent = await push(agentDir);
  assert.ok(sent.pushed && sent.committed);
  assert.equal(git(repoUrl, "log", "-1", "--format=%s"), "sync: update manifest");
  write(agentDir, fusion, true);
  write(agentDir, acp, true);
  write(agentDir, "app.log", "ignored");
  applyScanDecisions({ agentDir, include: [fusion], ignore: [acp] });
  const manifest = applyScanDecisions({ agentDir, include: [acp, `./${acp}`], ignore: [`./${fusion}`] });
  assert.deepEqual(manifest.include, [acp]);
  assert.deepEqual(manifest.ignore, [fusion]);
  assert.deepEqual(readManifest(paths.repoManifestFile), manifest);
  write(agentDir, retry, "new");
  const plan = await preparePush({ agentDir });
  assert.deepEqual(plan.unmanagedRecommended.map((entry) => entry.path), [retry]);
  assert.ok(plan.manifestDirty);
  await executePush(plan, { agentDir });
  assert.ok(existsSync(paths.stateFile));
  const reset = await initRepo({ agentDir, repoUrl, force: true });
  assert.deepEqual(reset.manifest, manifest);
  assert.equal(existsSync(paths.stateFile), false);
  assert.equal(read(agentDir, acp), true);
});

test("auto-apply can be skipped and removing a manifest entry forgets only its state", async (t) => {
  const { machineA, machineB } = await syncedPair(t, [fusion, acp]);
  const paths = getSyncPaths(machineB);
  const base = readState(paths.stateFile).files[fusion];
  write(machineA, fusion, "updated");
  applyScanDecisions({ agentDir: machineA, ignore: [acp] });
  await push(machineA);
  const plan = await preparePull({ agentDir: machineB });
  const result = executePull(plan, { agentDir: machineB, decisions: { [fusion]: "skip" } });
  assert.deepEqual(result.skipped, [fusion]);
  assert.equal(result.backupDir, null);
  assert.equal(read(machineB, acp), "initial");
  assert.equal(read(machineB, fusion), "initial");
  const state = readState(paths.stateFile);
  assert.equal(state.files[acp], undefined);
  assert.deepEqual(state.files[fusion], base);
  assert.equal((await preparePull({ agentDir: machineB })).autoApply[0].status, "remote_modified");
});

test("local deletion versus remote modification is a conflict and requires explicit push selection", async (t) => {
  const { machineA, machineB, repoUrl } = await syncedPair(t);
  rmSync(join(machineB, fusion));
  write(machineA, fusion, "new");
  await push(machineA);
  const plan = await preparePull({ agentDir: machineB });
  assert.equal(plan.promptRequired[0].status, "conflict");
  assert.equal(plan.promptRequired[0].localHash, null);
  executePull(plan, { agentDir: machineB });
  const sent = await push(machineB, [fusion]);
  assert.deepEqual(sent.deletedPaths, [fusion]);
  assert.equal(git(repoUrl, "ls-tree", "main", `agent/${fusion}`), "");
});

test("dirty and divergent mirrors cannot be advanced by pull", async (t) => {
  const { machineA, machineB } = await syncedPair(t);
  const paths = getSyncPaths(machineB);
  applyScanDecisions({ agentDir: machineB, ignore: ["tmp"] });
  write(machineA, fusion, "new");
  await push(machineA);
  await assert.rejects(preparePull({ agentDir: machineB }), /uncommitted changes/);
  git(paths.repoDir, "add", "-A");
  git(paths.repoDir, "-c", "user.name=test", "-c", "user.email=test@local", "commit", "-m", "local manifest");
  await assert.rejects(preparePull({ agentDir: machineB }), /unpushed commits.*diverged/);
  assert.equal(read(paths.repoAgentDir, fusion), "initial");
  assert.equal(read(machineB, fusion), "initial");
});

test("settings noise and package reordering do not trigger package changes", async (t) => {
  const { machineA, machineB, repoUrl } = setup(t);
  await initRepo({ agentDir: machineA, repoUrl });
  write(machineA, settings, { packages: ["npm:a", "npm:b"], theme: "light" });
  applyScanDecisions({ agentDir: machineA, include: [settings] });
  await push(machineA);
  await initRepo({ agentDir: machineB, repoUrl });
  executePull(await preparePull({ agentDir: machineB }), { agentDir: machineB });
  write(machineB, settings, { packages: ["npm:a", "npm:b"], theme: "light", lastChangelogVersion: "B" });
  assert.deepEqual((await preparePush({ agentDir: machineB })).candidates, []);
  write(machineA, settings, { packages: [{ source: "npm:b" }, "npm:a", "npm:a"], theme: "dark" });
  await push(machineA);
  const result = executePull(await preparePull({ agentDir: machineB }), { agentDir: machineB });
  assert.ok(result.settingsUpdated);
  assert.equal(result.packagesChanged, false);
  assert.deepEqual(result.packagesAfter, ["npm:a", "npm:b"]);
  assert.equal(read(machineB, settings).lastChangelogVersion, "B");
  assert.equal(read(machineB, settings).theme, "dark");
});

test("failed forced initialization preserves the old mirror, config, state and pending edits", async (t) => {
  const { machineA: agentDir, repoUrl } = await syncedPair(t);
  const paths = getSyncPaths(agentDir);
  applyScanDecisions({ agentDir, ignore: ["pending.json"] });
  const before = [paths.configFile, paths.stateFile, paths.repoManifestFile].map((path) => readFileSync(path));
  const head = git(paths.repoDir, "rev-parse", "HEAD");
  const files = readdirSync(paths.syncDir).sort();
  await assert.rejects(initRepo({ agentDir, repoUrl, branch: "missing-branch", force: true }), /missing-branch/);
  assert.deepEqual(readdirSync(paths.syncDir).sort(), files);
  assert.deepEqual([paths.configFile, paths.stateFile, paths.repoManifestFile].map((path) => readFileSync(path)), before);
  assert.equal(git(paths.repoDir, "rev-parse", "HEAD"), head);
  assert.equal(read(paths.repoAgentDir, fusion), "initial");
});

test("retrying a committed push refreshes matching bases and preserves skipped local edits", async (t) => {
  const { machineA: agentDir, machineB, repoUrl, root } = await syncedPair(t, [fusion, acp, retry, settings]);
  const paths = getSyncPaths(agentDir);
  const before = readState(paths.stateFile);
  write(agentDir, fusion, "committed offline");
  write(agentDir, acp, "only on A");
  rmSync(join(agentDir, retry));
  applyScanDecisions({ agentDir, ignore: [settings] });
  git(paths.repoDir, "remote", "set-url", "--push", "origin", join(root, "offline.git"));
  await assert.rejects(push(agentDir, [fusion, retry]), /offline\.git/);
  assert.deepEqual(readState(paths.stateFile), before);
  const commit = git(paths.repoDir, "rev-parse", "HEAD");
  assert.notEqual(commit, git(repoUrl, "rev-parse", "main"));
  git(paths.repoDir, "remote", "set-url", "--push", "origin", repoUrl);
  const plan = await preparePush({ agentDir });
  assert.equal(plan.ahead, 1);
  assert.deepEqual(plan.candidates.map((entry) => entry.path), [acp]);
  const result = await executePush(plan, { agentDir, selectedPaths: [] });
  assert.deepEqual(result, { committed: false, pushed: true, pushedPaths: [], deletedPaths: [], skippedPaths: [acp] });
  assert.equal(git(repoUrl, "rev-parse", "main"), commit);
  const state = readState(paths.stateFile);
  assert.notEqual(state.files[fusion].hash, before.files[fusion].hash);
  assert.deepEqual(state.files[acp], before.files[acp]);
  assert.equal(state.files[retry], undefined);
  assert.equal(state.files[settings], undefined);
  assert.ok(existsSync(join(agentDir, settings)));

  executePull(await preparePull({ agentDir: machineB }), { agentDir: machineB, defaultConflictDecision: "overwrite" });
  write(machineB, fusion, "next remote edit");
  await push(machineB);
  const incoming = await preparePull({ agentDir });
  assert.deepEqual(incoming.autoApply.map(({ path, status }) => [path, status]), [[fusion, "remote_modified"]]);
  assert.equal(incoming.keptLocal[0].baseHash, before.files[acp].hash);
  assert.deepEqual(incoming.promptRequired, []);
});

test("failed push leaves state untouched", async (t) => {
  const { machineA: agentDir } = await syncedPair(t);
  const paths = getSyncPaths(agentDir);
  const before = readState(paths.stateFile);
  write(agentDir, fusion, "changed");
  const plan = await preparePush({ agentDir });
  const git = { ...createGitClient(), async commitAndPush(): Promise<never> { throw new Error("push failed"); } };
  await assert.rejects(executePush(plan, { agentDir, git }), /push failed/);
  assert.deepEqual(readState(paths.stateFile), before);
});
