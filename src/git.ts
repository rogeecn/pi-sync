import { execFile } from "node:child_process";

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export type ExecFn = (command: string, args: string[], cwd?: string) => Promise<ExecResult>;

export const execCommand: ExecFn = (command, args, cwd) => new Promise((resolve, reject) => {
  execFile(command, args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      if (typeof code !== "number") return reject(error);
      resolve({ stdout, stderr, code });
    });
});

export function createGitClient(exec: ExecFn = execCommand) {
  async function git(args: string[], cwd?: string, allowed = [0]): Promise<ExecResult> {
    const result = await exec("git", args, cwd);
    if (!allowed.includes(result.code)) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || `Git exited with code ${result.code}`);
    }
    return result;
  }

  async function ensureGitAvailable(): Promise<void> {
    await git(["--version"]);
  }

  async function clone(repoUrl: string, targetDir: string, branch?: string): Promise<void> {
    await git(["clone", "--", repoUrl, targetDir]);
    if (!branch || await getCurrentBranch(targetDir) === branch) return;
    // Empty remotes have no branch to pass to clone --branch.
    if (!(await hasCommits(targetDir)) && !(await remoteExists(targetDir, branch))) {
      await git(["switch", "--orphan", branch], targetDir);
    } else {
      await git(["switch", "--", branch], targetDir);
    }
  }

  async function isGitRepo(repoDir: string): Promise<boolean> {
    try {
      const result = await exec("git", ["rev-parse", "--is-inside-work-tree", "--show-prefix"], repoDir);
      return result.code === 0 && result.stdout.trim() === "true";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async function symbolicBranch(repoDir: string): Promise<string> {
    const result = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], repoDir, [0, 1]);
    return result.stdout.trim();
  }

  async function getCurrentBranch(repoDir: string): Promise<string> {
    return await symbolicBranch(repoDir) || "main";
  }

  async function checkedOutBranch(repoDir: string, branch?: string): Promise<string> {
    const current = await symbolicBranch(repoDir);
    if (!current) throw new Error("Cannot sync a detached HEAD");
    if (branch && current !== branch) throw new Error(`Expected branch ${branch}, found ${current}`);
    return current;
  }

  async function hasCommits(repoDir: string): Promise<boolean> {
    return (await git(["rev-parse", "--verify", "--quiet", "HEAD"], repoDir, [0, 1])).code === 0;
  }

  async function fetch(repoDir: string): Promise<void> {
    await git(["fetch", "--prune", "origin"], repoDir);
  }

  async function remoteExists(repoDir: string, branch: string): Promise<boolean> {
    const ref = `refs/remotes/origin/${branch}`;
    return (await git(["show-ref", "--verify", "--quiet", ref], repoDir, [0, 1])).code === 0;
  }

  async function getAheadBehind(repoDir: string, branch?: string) {
    const name = branch ?? await getCurrentBranch(repoDir);
    const remote = `refs/remotes/origin/${name}`;
    const hasRemoteBranch = await remoteExists(repoDir, name);
    const hasLocal = await hasCommits(repoDir);
    if (!hasLocal && !hasRemoteBranch) return { ahead: 0, behind: 0, hasRemoteBranch };
    if (!hasLocal || !hasRemoteBranch) {
      const count = Number((await git(["rev-list", "--count", hasLocal ? "HEAD" : remote], repoDir)).stdout);
      return { ahead: hasLocal ? count : 0, behind: hasLocal ? 0 : count, hasRemoteBranch };
    }
    const result = await git(["rev-list", "--left-right", "--count", `HEAD...${remote}`], repoDir);
    const [ahead, behind] = result.stdout.trim().split(/\s+/).map(Number);
    return { ahead, behind, hasRemoteBranch };
  }

  async function pullFastForward(repoDir: string, branch?: string): Promise<void> {
    const name = await checkedOutBranch(repoDir, branch);
    await fetch(repoDir);
    if (await remoteExists(repoDir, name)) await git(["merge", "--ff-only", `refs/remotes/origin/${name}`], repoDir);
  }

  async function hasWorkingTreeChanges(repoDir: string): Promise<boolean> {
    return (await git(["status", "--porcelain"], repoDir)).stdout.length > 0;
  }

  async function commitAndPush(repoDir: string, message: string, branch?: string) {
    const name = await checkedOutBranch(repoDir, branch);
    await git(["add", "-A"], repoDir);
    const committed = (await git(["diff", "--cached", "--quiet"], repoDir, [0, 1])).code === 1;
    if (committed) {
      const identity: string[] = [];
      for (const [key, fallback] of [["user.name", "pi-sync"], ["user.email", "pi-sync@local"]]) {
        const value = await git(["config", "--get", key], repoDir, [0, 1]);
        if (!value.stdout.trim()) identity.push("-c", `${key}=${fallback}`);
      }
      await git([...identity, "commit", "-m", message], repoDir);
    } else {
      // A previous push may have failed after the local commit succeeded.
      const { ahead } = await getAheadBehind(repoDir, name);
      if (!ahead) return { committed: false, pushed: false };
    }
    await git(["push", "-u", "origin", name], repoDir);
    return { committed, pushed: true };
  }

  return {
    ensureGitAvailable, clone, isGitRepo, getCurrentBranch, hasCommits, fetch, getAheadBehind,
    pullFastForward, hasWorkingTreeChanges, commitAndPush,
  };
}
