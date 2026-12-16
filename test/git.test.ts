import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createGitClient, execCommand } from "../src/git.ts";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execCommand("git", args, cwd);
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim();
}

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-sync-git-"));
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
  process.env.LC_ALL = "C";
  const remote = join(root, "origin repo.git");
  await git(root, "init", "--bare", "--initial-branch=main", remote);
  return { root, remote, a: join(root, "work a"), b: join(root, "work b"), client: createGitClient() };
}

test("execCommand passes literal arguments and returns nonzero status but rejects spawn failure", async () => {
  const result = await execCommand(process.execPath, ["-e", "process.stdout.write(process.argv[1]); process.stderr.write('failed'); process.exitCode=7", "$(echo unsafe)"]);
  assert.deepEqual(result, { code: 7, stdout: "$(echo unsafe)", stderr: "failed" });
  await assert.rejects(execCommand("pi-sync-missing-executable", []), { code: "ENOENT" });
  const client = createGitClient(async () => ({ code: 1, stdout: "", stderr: "git unavailable" }));
  await assert.rejects(client.ensureGitAvailable(), /git unavailable/);
});

test("empty clone supports unborn HEAD, empty fetch and an explicitly chosen branch", async (t) => {
  const { root, remote, a, b, client } = await setup(t);
  await client.ensureGitAvailable();
  assert.equal(await client.isGitRepo(root), false);
  assert.equal(await client.isGitRepo(a), false);
  await client.clone(remote, a);
  assert.equal(await client.isGitRepo(a), true);
  assert.equal(await client.getCurrentBranch(a), "main");
  assert.equal(await client.hasCommits(a), false);
  await client.fetch(a);
  await client.pullFastForward(a);
  assert.deepEqual(await client.getAheadBehind(a), { ahead: 0, behind: 0, hasRemoteBranch: false });
  assert.deepEqual(await client.commitAndPush(a, "empty"), { committed: false, pushed: false });
  await client.clone(remote, b, "sync");
  assert.equal(await client.getCurrentBranch(b), "sync");
  assert.equal(await client.hasCommits(b), false);
});

test("fallback identity is temporary, tracks origin, stages removals and skips unchanged commits", async (t) => {
  const { remote, a, client } = await setup(t);
  await client.clone(remote, a);
  assert.equal(await client.hasWorkingTreeChanges(a), false);
  writeFileSync(join(a, "config"), "initial");
  assert.equal(await client.hasWorkingTreeChanges(a), true);
  assert.deepEqual(await client.commitAndPush(a, "initial"), { committed: true, pushed: true });
  assert.equal(await git(a, "log", "-1", "--format=%an <%ae>"), "pi-sync <pi-sync@local>");
  assert.equal((await execCommand("git", ["config", "--get", "user.email"], a)).code, 1);
  assert.equal(await git(a, "rev-parse", "--abbrev-ref", "@{u}"), "origin/main");
  assert.equal(await client.hasWorkingTreeChanges(a), false);
  assert.equal(await client.hasCommits(a), true);
  assert.deepEqual(await client.commitAndPush(a, "nothing"), { committed: false, pushed: false });
  await git(a, "config", "user.name", "Configured User");
  await git(a, "config", "user.email", "test@example.org");
  rmSync(join(a, "config"));
  await client.commitAndPush(a, "remove file");
  assert.equal(await git(a, "log", "-1", "--format=%an <%ae>"), "Configured User <test@example.org>");
  assert.equal(await git(remote, "ls-tree", "--name-only", "main"), "");
  assert.equal(await git(remote, "rev-list", "--count", "main"), "2");
});

test("two clones count incoming commits, fast-forward from unborn and existing HEAD, and reject divergence", async (t) => {
  const { remote, a, b, client } = await setup(t);
  await client.clone(remote, a);
  await client.clone(remote, b);
  writeFileSync(join(a, "file"), "first");
  await client.commitAndPush(a, "first");
  await client.fetch(b);
  assert.deepEqual(await client.getAheadBehind(b), { ahead: 0, behind: 1, hasRemoteBranch: true });
  await client.pullFastForward(b);
  assert.equal(readFileSync(join(b, "file"), "utf8"), "first");
  writeFileSync(join(a, "file"), "second");
  await client.commitAndPush(a, "second");
  await client.pullFastForward(b, "main");
  assert.equal(readFileSync(join(b, "file"), "utf8"), "second");
  assert.deepEqual(await client.getAheadBehind(b), { ahead: 0, behind: 0, hasRemoteBranch: true });
  writeFileSync(join(a, "remote"), "remote");
  await client.commitAndPush(a, "remote");
  writeFileSync(join(b, "local"), "local");
  await assert.rejects(client.commitAndPush(b, "local"), /rejected|failed to push/);
  await client.fetch(b);
  assert.deepEqual(await client.getAheadBehind(b), { ahead: 1, behind: 1, hasRemoteBranch: true });
  const before = await git(b, "rev-parse", "HEAD");
  await assert.rejects(client.pullFastForward(b), /fast-forward/i);
  assert.equal(await git(b, "rev-parse", "HEAD"), before);
  assert.equal(existsSync(join(b, "remote")), false);
});

test("retry pushes an existing local commit and explicit branch clone checks out that branch", async (t) => {
  const { remote, a, b, client } = await setup(t);
  await client.clone(remote, a);
  writeFileSync(join(a, "initial"), "main");
  await client.commitAndPush(a, "main");
  await git(a, "switch", "-c", "sync");
  mkdirSync(join(a, "folder"));
  writeFileSync(join(a, "folder/branch"), "sync");
  await git(a, "remote", "set-url", "--push", "origin", join(a, "nonexistent"));
  await assert.rejects(client.commitAndPush(a, "sync", "sync"));
  assert.deepEqual(await client.getAheadBehind(a, "sync"), { ahead: 2, behind: 0, hasRemoteBranch: false });
  await git(a, "remote", "set-url", "--push", "origin", remote);
  assert.deepEqual(await client.commitAndPush(a, "retry", "sync"), { committed: false, pushed: true });
  await client.clone(remote, b, "sync");
  assert.equal(await client.getCurrentBranch(b), "sync");
  assert.equal(readFileSync(join(b, "folder/branch"), "utf8"), "sync");
  await assert.rejects(client.pullFastForward(b, "main"), /Expected branch/);
  await assert.rejects(client.commitAndPush(b, "wrong branch", "main"), /Expected branch/);
  await git(b, "switch", "--detach");
  assert.equal(await client.getCurrentBranch(b), "main");
  await assert.rejects(client.commitAndPush(b, "detached"), /detached HEAD/);
});
