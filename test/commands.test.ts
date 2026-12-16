import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { createSyncCommandHandler, parseSyncArgs } from "../src/commands.ts";
import type { SyncCommandContext, SyncCommandDeps } from "../src/commands.ts";
import type { SyncEntryDiff } from "../src/engine.ts";
import register from "../src/index.ts";
import { getSyncPaths } from "../src/paths.ts";
import type { ScanCandidate } from "../src/scanner.ts";
import { createDefaultManifest, readManifest, readState } from "../src/store.ts";
import {
  formatStatusReport, pickPackageScanDecisions, pickPullPackages, pickPushPackages, pickPushSelection,
  pickScanDecisions, resolvePullPrompts,
} from "../src/ui.ts";

const fusion = "pi-fusion.json";
const local = "local-acp.json";
const settings = "settings.json";
const overwrite = "Overwrite local (backup first)";
const skip = "Skip (keep local)";

function entry(path: string, status: SyncEntryDiff["status"]): SyncEntryDiff {
  return {
    path, status, localHash: "a", localKind: "file", localIsSymlink: false, baseHash: "b",
    remoteKind: status === "remote_deleted" ? null : "file", remoteHash: status === "remote_deleted" ? null : "c",
  };
}

function candidate(path: string, ignored = false): ScanCandidate {
  return { path, category: ignored ? "default_ignore" : "recommended", kind: "file", isSymlink: false, reason: "Plugin config" };
}

function mockUI() {
  const confirmations: boolean[] = [];
  const answers: (string | undefined)[] = [];
  const inputs: string[] = [];
  const questions: { title: string; choices: string[] }[] = [];
  const notices: string[] = [];
  let reloads = 0;
  const ctx: SyncCommandContext = {
    mode: "rpc",
    ui: {
      async input() { return inputs.shift(); },
      async confirm(title, message) {
        questions.push({ title, choices: [message] });
        return confirmations.shift() ?? false;
      },
      async select(title, choices) {
        questions.push({ title, choices });
        const answer = answers.shift();
        if (answer !== undefined) assert.ok(choices.includes(answer), `Unexpected answer ${answer} for ${title}`);
        return answer;
      },
      notify(message, type) { notices.push(`${type} ${message}`); },
    },
    async reload() { reloads++; },
  };
  return { ctx, questions, answers, inputs, notices, confirmations, get reloads() { return reloads; } };
}

function keyboard(keys: string[], message: string) {
  const { ctx } = mockUI();
  ctx.mode = "tui";
  const frames: string[] = [];
  ctx.ui.custom = async (factory, options) => {
    assert.deepEqual(options.blocked, { kind: "question", message });
    return new Promise((resolve) => {
      const component = factory({ terminal: { rows: 25 }, requestRender() {} }, { fg: (_, text) => text }, getKeybindings(), resolve);
      for (const key of keys) {
        const lines = component.render(90);
        assert.ok(lines.length <= 17);
        assert.ok(component.render(19).every((line) => visibleWidth(line) <= 19));
        frames.push(lines.join("\n"));
        component.handleInput?.(key);
      }
    });
  };
  return { ctx, frames };
}

test("parses commands, quoted paths, branch and force flags in either order, and commit messages", () => {
  assert.deepEqual(parseSyncArgs("  "), { action: "menu" });
  for (const action of ["init", "scan", "status", "pull", "push", "help"]) {
    assert.deepEqual(parseSyncArgs(` ${action} `), { action });
  }
  assert.deepEqual(parseSyncArgs("init git@example.org:user/repo.git --branch main --force"), {
    action: "init", repoUrl: "git@example.org:user/repo.git", branch: "main", force: true,
  });
  assert.deepEqual(parseSyncArgs(`init --force --branch 'sync' "/path with spaces/repo"`), {
    action: "init", repoUrl: "/path with spaces/repo", branch: "sync", force: true,
  });
  assert.deepEqual(parseSyncArgs("init --branch main"), { action: "init", branch: "main" });
  assert.throws(() => parseSyncArgs("init repo --branch --force"), /branch name/);
  assert.deepEqual(parseSyncArgs('push "fix theme" and skills'), { action: "push", message: "fix theme and skills" });
  assert.deepEqual(parseSyncArgs("push user's new config"), { action: "push", message: "user's new config" });
  assert.deepEqual(parseSyncArgs("other args"), { action: "unknown", token: "other" });
});

test("status separates plugins and config changes, reports mirror state and previews recommended files", () => {
  const lines = formatStatusReport({
    config: { repoUrl: "private.git", createdAt: "now" }, branch: "sync", ahead: 2, behind: 3, hasRemoteBranch: true,
    manifestDirty: true, manifest: createDefaultManifest(), unmanaged: [candidate("ignored.log", true), candidate("new.json")],
    entries: [entry(fusion, "conflict"), entry(settings, "remote_modified"), entry(local, "local_deleted"), entry("ok", "unchanged")],
    packagePull: {
      hasPackagesFile: true,
      fromLegacySettings: false,
      installable: [{ identity: "npm:pi-new", source: "npm:pi-new", remoteSpec: "npm:pi-new", localSpec: null, status: "remote_added" }],
      alreadyInstalled: ["npm:pi-same"],
      localOnly: ["npm:pi-local"],
    },
    packagePush: {
      hasPackagesFile: true,
      candidates: [{ identity: "npm:pi-local", source: "npm:pi-local", localSpec: "npm:pi-local", remoteSpec: null, status: "local_added", isLocalPath: false }],
      unchanged: ["npm:pi-same"],
    },
    unmanagedPackages: [],
  }).join("\n");
  for (const text of ["private.git", "sync", "2 ahead", "3 behind", "/sync pull", "Plugins (packages.json)", "npm:pi-new", "npm:pi-local",
    "Conflicts (1)", fusion, "Remote changes (1)", settings, "Local changes (1)", local, "Unchanged (1)", "manifest", "new.json", "/sync scan"]) {
    assert.ok(lines.includes(text), text);
  }
  assert.ok(!lines.includes("ignored.log"));
});

test("scan TUI cycles choices, honors shortcuts, scrolls and truncates every line", async () => {
  const candidates = Array.from({ length: 18 }, (_, i) => candidate(`file-${i}`, i === 1));
  candidates[0].isSymlink = true;
  const keys = [" ", " ", " ", "j", "i", "k", "x", "\x1b[B", "u", ...Array(16).fill("j"), "\r"];
  const { ctx, frames } = keyboard(keys, "Select config files to sync (sync-manifest.json)");
  const result = await pickScanDecisions(ctx, candidates);
  assert.match(frames[0], /\[\+\] file-0.*Plugin config.*symlink -> copy/);
  assert.match(frames[0], /\[-\] file-1 /);
  assert.match(frames[2], /\[ \] file-0/);
  assert.match(frames.at(-1)!, /18\/18/);
  assert.deepEqual(result, { include: candidates.slice(2).map((item) => item.path), ignore: ["file-0"] });
  assert.equal(await pickScanDecisions(keyboard(["\x1b"], "Select config files to sync (sync-manifest.json)").ctx, candidates), null);
});

test("push TUI preselects only local modifications and allows deselection", async () => {
  const candidates = [entry(fusion, "local_modified"), entry(local, "local_added"), entry(settings, "conflict")];
  const pick = (keys: string[]) => pickPushSelection(keyboard(keys, "Select config changes to push").ctx, candidates);
  assert.deepEqual(await pick(["\r"]), [fusion]);
  assert.deepEqual(await pick([" ", "\r"]), []);
});

test("push TUI leaves additions and deletions unchecked and protects conflicts from bulk toggles", async () => {
  const candidates = [entry(fusion, "local_added"), entry(local, "local_deleted"), entry(settings, "conflict")];
  assert.deepEqual(await pickPushSelection(keyboard(["\r"], "Select config changes to push").ctx, candidates), []);
  const { ctx, frames } = keyboard(["a", "j", " ", "j", " ", "\r"], "Select config changes to push");
  assert.deepEqual(await pickPushSelection(ctx, candidates), [fusion, settings]);
  assert.match(frames[0], /\[ \] pi-fusion\.json/);
  assert.match(frames[0], /\[ \] local-acp\.json/);
  assert.match(frames[0], /\[ \] CONFLICT \(overwrites remote\)/);
  assert.match(frames[1], /\[x\] pi-fusion\.json/);
  assert.match(frames[1], /\[x\] local-acp\.json/);
  assert.match(frames[1], /\[ \] CONFLICT/);
  assert.equal(await pickPushSelection(keyboard(["\x1b"], "Select config changes to push").ctx, candidates), null);
});

test("plugin TUI checklists support per-plugin selection for scan, pull, and push", async () => {
  const scanRes = await pickPackageScanDecisions(
    keyboard([" ", "\r"], "Select plugins to sync (packages.json)").ctx,
    [
      { identity: "npm:a", source: "npm:a", spec: "npm:a", isLocalPath: false, category: "recommended", reason: "npm package" },
      { identity: "npm:b", source: "npm:b", spec: "npm:b", isLocalPath: false, category: "recommended", reason: "npm package" },
      { identity: "./local", source: "./local", spec: "./local", isLocalPath: true, category: "default_ignore", reason: "Local path (machine-specific)" },
    ],
  );
  assert.deepEqual(scanRes, { include: ["npm:b"], ignore: ["npm:a", "./local"] });

  const pullRes = await pickPullPackages(
    keyboard(["j", " ", "\r"], "Select plugins to install (from packages.json)").ctx,
    [
      { identity: "npm:a", source: "npm:a", remoteSpec: "npm:a", localSpec: null, status: "remote_added" },
      { identity: "npm:b", source: "npm:b", remoteSpec: "npm:b", localSpec: null, status: "remote_added" },
    ],
  );
  assert.deepEqual(pullRes, ["npm:a"]);

  const pushCandidates = [
    { identity: "npm:new", source: "npm:new", localSpec: "npm:new", remoteSpec: null, status: "local_added" as const, isLocalPath: false },
    { identity: "./local", source: "./local", localSpec: "./local", remoteSpec: null, status: "local_added" as const, isLocalPath: true },
    { identity: "npm:other-machine", source: "npm:other-machine", localSpec: null, remoteSpec: "npm:other-machine", status: "remote_only" as const, isLocalPath: false },
  ];
  assert.deepEqual(
    await pickPushPackages(keyboard(["\r"], "Select plugin changes to push (packages.json)").ctx, pushCandidates),
    [],
  );
  const pushRes = await pickPushPackages(
    keyboard(["a", "\r"], "Select plugin changes to push (packages.json)").ctx,
    pushCandidates,
  );
  assert.deepEqual(pushRes, ["npm:new"]);
});

test("pull prompts describe symlinks, deletions and apply-to-remaining choices", async () => {
  const { ctx, questions, answers } = mockUI();
  const entries = [{ ...entry(fusion, "remote_deleted"), localIsSymlink: true }, entry(local, "conflict"), entry(settings, "conflict")];
  answers.push("Delete local (backup first)", "Skip all remaining");
  assert.deepEqual(await resolvePullPrompts(ctx, entries), { [fusion]: "overwrite", [local]: "skip", [settings]: "skip" });
  assert.match(questions[0].title, /pi-fusion.json.*remote_deleted.*file.*symlink/);
  assert.equal(questions.length, 2);
  answers.push("Overwrite all remaining (backup first)");
  assert.deepEqual(await resolvePullPrompts(ctx, entries), { [fusion]: "overwrite", [local]: "overwrite", [settings]: "overwrite" });
  answers.push(skip, undefined);
  assert.equal(await resolvePullPrompts(ctx, entries), null);
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function machine(agentDir: string, deps: SyncCommandDeps = {}) {
  mkdirSync(agentDir);
  const mock = mockUI();
  const reports: { title: string; lines: string[] }[] = [];
  const calls: string[][] = [];
  const handle = createSyncCommandHandler({
    agentDir,
    async exec(command, args) {
      calls.push([command, ...args]);
      return { stdout: "", stderr: "", code: 0 };
    },
    report(title, lines) { reports.push({ title, lines }); },
    ...deps,
  });
  return {
    agentDir, paths: getSyncPaths(agentDir), mock, reports, calls,
    write(path: string, value: unknown) { writeFileSync(join(agentDir, path), JSON.stringify(value)); },
    read(path: string) { return JSON.parse(readFileSync(join(agentDir, path), "utf8")); },
    async run(args: string) {
      await handle(args, mock.ctx);
      assert.deepEqual(mock.notices.filter((line) => line.startsWith("error ")), []);
    },
  };
}

function setup(t: TestContext, depsB: SyncCommandDeps = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-sync-command-"));
  const original = process.env;
  process.env = { ...original };
  t.after(() => {
    process.env = original;
    rmSync(root, { recursive: true, force: true });
  });
  for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  const repo = join(root, "private repo.git");
  git(root, "init", "--bare", "--initial-branch=main", repo);
  const a = machine(join(root, "A"));
  const b = machine(join(root, "B"), depsB);
  const init = `init "${repo}"`;
  async function bootstrap() {
    a.mock.confirmations.push(true, true, true);
    await a.run(init);
    assert.equal(git(repo, "log", "-1", "--format=%s"), "sync: initial backup");
  }
  return { a, b, repo, init, bootstrap };
}

async function pair(t: TestContext, depsB?: SyncCommandDeps) {
  const pair = setup(t, depsB);
  pair.a.write(fusion, "original");
  pair.a.write(local, "original");
  await pair.bootstrap();
  pair.b.mock.confirmations.push(true);
  await pair.b.run(pair.init);
  assert.equal(pair.b.mock.reloads, 1);
  return pair;
}

test("declining private repository confirmation prevents initialization even with --force", async (t) => {
  const { a, repo } = setup(t);
  a.mock.inputs.push(repo);
  a.mock.confirmations.push(false);
  await a.run("init --force");
  assert.equal(a.mock.questions[0].title, "Confirm Private Repository");
  assert.match(a.mock.questions[0].choices[0], /credentials.*without redaction/);
  assert.equal(existsSync(a.paths.syncDir), false);
  assert.deepEqual(a.calls, []);
});

test("first init scans, records defaults, pushes selected files and protects an existing mirror", async (t) => {
  const { a, repo, init, bootstrap } = setup(t);
  a.write(fusion, "initial");
  a.write("private.log", "ignored");
  await bootstrap();
  assert.deepEqual(a.mock.questions.map((question) => question.title), ["Confirm Private Repository", "Select config files to sync", "Initial Push"]);
  const manifest = readManifest(a.paths.repoManifestFile);
  assert.deepEqual(manifest.include, [fusion]);
  assert.deepEqual(manifest.ignore, ["private.log"]);
  assert.equal(JSON.parse(git(repo, "show", `main:agent/${fusion}`)), "initial");
  assert.equal(a.mock.reloads, 0);
  a.mock.confirmations.push(true, false);
  await a.run(init);
  assert.equal(a.mock.questions.at(-1)?.title, "Already initialized");
  assert.ok(existsSync(a.paths.stateFile));
});

test("restore separates config and plugin selection, preserves local-only plugins, updates packages then reloads", async (t) => {
  const { a, b, init, repo } = setup(t);
  a.write(settings, { theme: "dark", packages: ["npm:example", "npm:optional"] });
  // Confirm private repo, confirm plugin scan, confirm config scan, confirm initial push.
  a.mock.confirmations.push(true, true, true, true);
  await a.run(init);
  assert.deepEqual(JSON.parse(git(repo, "show", "main:packages.json")), { version: 1, packages: ["npm:example", "npm:optional"] });
  assert.deepEqual(JSON.parse(git(repo, "show", `main:agent/${settings}`)), { theme: "dark" });

  const self = { source: "npm:@rogeecn/pi-sync", extensions: ["./src/index.ts"] };
  const before = { lastChangelogVersion: "local", packages: [self, "npm:b-local-only"] };
  b.write(settings, before);
  b.mock.confirmations.push(true);
  // Overwrite settings.json conflict; install npm:example, skip npm:optional.
  b.mock.answers.push(overwrite, "Install", "Skip");
  await b.run(init);
  assert.deepEqual(b.read(settings), {
    theme: "dark",
    packages: [self, "npm:b-local-only", "npm:example"],
    lastChangelogVersion: "local",
  });
  const [backup] = readdirSync(b.paths.backupsDir);
  assert.deepEqual(JSON.parse(readFileSync(join(b.paths.backupsDir, backup, settings), "utf8")), before);
  assert.ok(b.reports.at(-1)?.lines.some((line) => line.includes(backup)));
  assert.deepEqual(b.calls, [["pi", "--agent-dir", b.agentDir, "update", "--extensions"]]);
  assert.equal(b.mock.reloads, 1);
});

test("skipping every initial restore conflict with no packages keeps Pi running", async (t) => {
  const { a, b, init, bootstrap } = setup(t);
  a.write(fusion, "remote");
  b.write(fusion, "local");
  await bootstrap();
  b.mock.confirmations.push(true);
  b.mock.answers.push(skip);
  await b.run(init);
  assert.match(b.reports.at(-1)!.lines[0], /Applied 0.*Deleted 0.*Skipped 1/);
  assert.equal(b.read(fusion), "local");
  assert.equal(existsSync(b.paths.backupsDir), false);
  assert.deepEqual(b.calls, []);
  assert.equal(b.mock.reloads, 0);
});

test("failed package update on new plugin install warns without reloading or losing state", async (t) => {
  const { a, b, init } = setup(t, { exec: async () => ({ code: 1, stderr: "offline", stdout: "" }) });
  a.write(settings, { theme: "dark", packages: ["npm:example"] });
  a.mock.confirmations.push(true, true, true, true);
  await a.run(init);
  b.write(settings, { theme: "dark", packages: [] });
  b.mock.confirmations.push(true);
  b.mock.answers.push("Install");
  await b.run(init);
  assert.ok(b.mock.notices.some((line) => /warning .*offline/.test(line)));
  assert.equal(b.mock.reloads, 0);
  assert.ok(readState(b.paths.stateFile).files[settings]);
  await b.run("pull");
  assert.equal(b.mock.reloads, 0);
});

test("pull cancellation and skip preserve local changes, overwrite backs up and reloads", async (t) => {
  const { a, b } = await pair(t);
  a.write(fusion, "remote");
  b.write(fusion, "mine");
  a.mock.answers.push("Push");
  await a.run("push");
  const state = readState(b.paths.stateFile);
  await b.run("pull");
  assert.match(b.mock.notices.at(-1)!, /Pull cancelled/);
  assert.equal(b.read(fusion), "mine");
  assert.deepEqual(readState(b.paths.stateFile), state);
  b.mock.answers.push(skip);
  await b.run("pull");
  assert.equal(b.read(fusion), "mine");
  assert.equal(b.mock.reloads, 1);
  assert.equal(existsSync(b.paths.backupsDir), false);
  b.mock.answers.push(overwrite);
  await b.run("pull");
  assert.equal(b.read(fusion), "remote");
  assert.equal(b.mock.reloads, 2);
  const [backup] = readdirSync(b.paths.backupsDir);
  assert.equal(JSON.parse(readFileSync(join(b.paths.backupsDir, backup, fusion), "utf8")), "mine");
  assert.deepEqual(b.calls, []);
});

test("status reports a clean mirror and push warns when remote is ahead", async (t) => {
  const { a, b } = await pair(t);
  await b.run("status");
  const report = b.reports.at(-1)!;
  assert.equal(report.title, "pi-sync status");
  assert.ok(report.lines.includes("Unchanged (2)"));
  assert.match(report.lines[1], /0 ahead.*0 behind/);
  a.write(fusion, "remote");
  a.mock.answers.push("Push");
  await a.run("push");
  await b.run("status");
  await b.run("push");
  assert.match(b.mock.notices.at(-1)!, /warning Remote is ahead by 1 commit\(s\). Run \/sync pull first/);
  assert.equal(b.read(fusion), "original");
});

test("selective push keeps machine-specific files out of the remote commit", async (t) => {
  const { b, repo } = await pair(t, { ui: { pickPushSelection: async () => [fusion] } });
  b.write(fusion, "publish");
  b.write(local, "private");
  await b.run('push "selective commit"');
  assert.equal(git(repo, "log", "-1", "--format=%s"), "selective commit");
  assert.equal(JSON.parse(git(repo, "show", `main:agent/${fusion}`)), "publish");
  assert.equal(JSON.parse(git(repo, "show", `main:agent/${local}`)), "original");
  assert.equal(b.read(local), "private");
  assert.match(b.reports.at(-1)!.lines[0], /Pushed 1.*Skipped 1/);
});

test("push can include a newly discovered file after a scan and honors cancellation and empty selection", async (t) => {
  const { b, repo } = await pair(t);
  b.write("new.json", "new");
  b.mock.confirmations.push(true, true);
  b.mock.answers.push("Push");
  await b.run("push");
  assert.equal(JSON.parse(git(repo, "show", "main:agent/new.json")), "new");
  await b.run("push");
  assert.match(b.mock.notices.at(-1)!, /Nothing to push/);
  b.write(fusion, "change");
  await b.run("push");
  assert.match(b.mock.notices.at(-1)!, /Push cancelled/);
  b.mock.answers.push("Skip");
  await b.run("push");
  assert.match(b.mock.notices.at(-1)!, /No changes selected/);
  assert.equal(JSON.parse(git(repo, "show", `main:agent/${fusion}`)), "original");
});

test("menu reflects initialization, scan cancellation keeps the manifest intact and unknown commands show help", async (t) => {
  const { a, init, repo } = setup(t);
  a.mock.answers.push("help - Show usage");
  await a.run("");
  assert.equal(a.mock.questions[0].title, "pi-sync");
  assert.deepEqual(a.mock.questions[0].choices.map((line) => line.split(" ")[0]), ["init", "help"]);
  assert.equal(a.reports.at(-1)?.title, "pi-sync help");
  a.mock.confirmations.push(true);
  await a.run(init);
  assert.match(a.mock.notices.at(-1)!, /No unmanaged plugins or config files found/);
  a.write(fusion, "scanned");
  a.mock.answers.push("scan - Scan & manage plugins & files");
  a.mock.confirmations.push(false);
  await a.run("");
  assert.deepEqual(a.mock.questions.at(-2)?.choices.map((line) => line.split(" ")[0]), ["status", "pull", "push", "scan", "init"]);
  assert.match(a.mock.notices.at(-1)!, /Scan cancelled/);
  assert.equal(existsSync(a.paths.repoManifestFile), false);
  a.mock.confirmations.push(true);
  await a.run("scan");
  assert.deepEqual(readManifest(a.paths.repoManifestFile).include, [fusion]);
  assert.equal(git(repo, "branch", "--list"), "");
  await a.run("invalid");
  assert.ok(a.reports.at(-1)?.lines.some((line) => line.includes("/sync pull")));
});

test("default agent directory uses plain pi update and installs selected packages before reload", async (t) => {
  const { a, b, init } = setup(t);
  a.write(settings, { packages: ["npm:example"] });
  a.mock.confirmations.push(true, true, true, true);
  await a.run(init);
  b.write(settings, { packages: [] });
  process.env.PI_CODING_AGENT_DIR = b.agentDir;
  const calls: string[][] = [];
  b.mock.confirmations.push(true);
  b.mock.answers.push("Install");
  const handle = createSyncCommandHandler({
    async exec(command, args) {
      calls.push([command, ...args]);
      assert.equal(b.mock.reloads, 0);
      return { stdout: "ok", stderr: "", code: 0 };
    },
  });
  await handle(init, b.mock.ctx);
  assert.deepEqual(calls, [["pi", "update", "--extensions"]]);
  assert.equal(b.mock.reloads, 1);
  assert.ok(b.mock.notices.some((line) => line.includes("packages updated")));
});

test("subsequent push defaults to modified tracked configs and skips items deselected on init", async (t) => {
  const { a, init, repo } = setup(t);
  a.write(settings, { theme: "dark", packages: ["npm:keep", "npm:skip-on-init"] });
  a.write(fusion, "v1");
  a.write(local, "local-only");

  // Run init in TUI mode: keep npm:keep, mark npm:skip-on-init undecided (u); keep pi-fusion & settings, mark local-acp undecided (u).
  const keyQueues: Record<string, string[]> = {
    "Select plugins to sync (packages.json)": ["j", "u", "\r"],
    "Select config files to sync (sync-manifest.json)": ["u", "\r"],
    "Select config changes to push": ["\r"],
    "Select plugin changes to push (packages.json)": ["\r"],
  };
  a.mock.ctx.mode = "tui";
  a.mock.ctx.ui.custom = async (factory, options) => new Promise((resolve) => {
    const keys = keyQueues[options.blocked.message];
    assert.ok(keys, `Unexpected custom prompt: ${options.blocked.message}`);
    const component = factory({ terminal: { rows: 25 }, requestRender() {} }, { fg: (_, text) => text }, getKeybindings(), resolve);
    for (const key of keys) {
      component.render(90);
      component.handleInput?.(key);
    }
  });
  a.mock.confirmations.push(true, true);
  await a.run(init);
  assert.deepEqual(JSON.parse(git(repo, "show", "main:packages.json")), { version: 1, packages: ["npm:keep"] });
  assert.deepEqual(readManifest(a.paths.repoManifestFile).include, [fusion, settings]);

  // Modify pi-fusion.json and run subsequent push: decline reviewing unmanaged files, select only pi-fusion, press Enter on plugins.
  a.write(fusion, "v2");
  a.mock.confirmations.push(false);
  await a.run("push");
  assert.equal(JSON.parse(git(repo, "show", `main:agent/${fusion}`)), "v2");
  assert.deepEqual(JSON.parse(git(repo, "show", "main:packages.json")), { version: 1, packages: ["npm:keep"] });
  assert.equal(git(repo, "ls-tree", "main", `agent/${local}`), "");

  // Even when confirming "Review new config files" during push, package scan is not reopened and Enter on push selects nothing.
  keyQueues["Select config files to sync (sync-manifest.json)"] = ["u", "\r"];
  keyQueues["Select plugin changes to push (packages.json)"] = ["\r"];
  delete keyQueues["Select plugins to sync (packages.json)"];
  a.mock.confirmations.push(true);
  await a.run("push");
  assert.match(a.mock.notices.at(-1)!, /No changes selected to push/);
  assert.deepEqual(JSON.parse(git(repo, "show", "main:packages.json")), { version: 1, packages: ["npm:keep"] });
});

test("extension registers only a command and transcript renderer with completions", async () => {
  type Host = Parameters<typeof register>[0];
  let command: Parameters<Host["registerCommand"]>[1] | undefined;
  let renderer: Parameters<Host["registerEntryRenderer"]>[1] | undefined;
  const entries: { type: string; data: unknown }[] = [];
  register({
    registerCommand(name, value) { assert.equal(name, "sync"); command = value; },
    registerEntryRenderer(name, value) {
      assert.equal(name, "pi-sync-report");
      renderer = value as typeof renderer;
    },
    appendEntry(type, data) { entries.push({ type, data }); },
    async exec() { throw new Error("Unexpected package update"); },
  });
  assert.ok(command && renderer);
  assert.equal(entries.length, 0);
  assert.deepEqual(command.getArgumentCompletions("p")?.map((item) => item.value), ["pull", "push"]);
  const mock = mockUI();
  await command.handler("help", mock.ctx);
  assert.equal(entries[0].type, "pi-sync-report");
  const box = renderer(entries[0], {}, { fg: (_, text) => text, bg: (_, text) => text });
  assert.match(box!.render(90).join("\n"), /\/sync init/);
});
