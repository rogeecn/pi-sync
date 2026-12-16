import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyPackageScanDecisions, applyScanDecisions, executePull, executePush, getSyncStatus, initRepo, preparePull,
  preparePush,
} from "./engine.ts";
import type { GitClient, PushPlan } from "./engine.ts";
import { createGitClient, execCommand } from "./git.ts";
import { readLocalPackages, readPackagesFile, scanLocalPackages } from "./packages.ts";
import { getSyncPaths, resolveAgentDir } from "./paths.ts";
import { scanAgentDir } from "./scanner.ts";
import { readManifest } from "./store.ts";
import type { ExecResult } from "./types.ts";
import {
  formatStatusReport, pickPackageScanDecisions, pickPullPackages, pickPushPackages, pickPushSelection,
  pickScanDecisions, resolvePullPrompts,
} from "./ui.ts";
import type { SyncUIContext } from "./ui.ts";

export interface SyncCommandContext extends SyncUIContext {
  reload(): Promise<void>;
}

export interface SyncCommandDeps {
  agentDir?: string;
  git?: GitClient;
  selfHints?: string[];
  exec?: (command: string, args: string[]) => Promise<ExecResult>;
  report?: (title: string, lines: string[]) => void;
  ui?: {
    pickPackageScanDecisions?: typeof pickPackageScanDecisions;
    pickScanDecisions?: typeof pickScanDecisions;
    pickPullPackages?: typeof pickPullPackages;
    pickPushPackages?: typeof pickPushPackages;
    pickPushSelection?: typeof pickPushSelection;
    resolvePullPrompts?: typeof resolvePullPrompts;
  };
}

export type ParsedSyncCommand =
  | { action: "menu" | "scan" | "status" | "pull" | "help" }
  | { action: "init"; repoUrl?: string; branch?: string; force?: boolean }
  | { action: "push"; message?: string }
  | { action: "unknown"; token: string };

export function parseSyncArgs(rawArgs: string): ParsedSyncCommand {
  const tokens = rawArgs.match(/"[^"]*"|'[^']*'|\S+/g)?.map((token) => token.replace(/^(["'])(.*)\1$/, "$2")) ?? [];
  const action = tokens.shift();
  switch (action) {
    case undefined: return { action: "menu" };
    case "scan": case "status": case "pull": case "help": return { action };
    case "push": return tokens.length ? { action, message: tokens.join(" ") } : { action };
    case "init": {
      const command: ParsedSyncCommand = { action };
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === "--force") command.force = true;
        else if (token === "--branch") {
          const branch = tokens[++i];
          if (!branch || branch.startsWith("--")) throw new Error("Expected a branch name after --branch.");
          command.branch = branch;
        } else if (token.startsWith("--") || command.repoUrl) throw new Error(`Unexpected init argument ${token}`);
        else command.repoUrl = token;
      }
      return command;
    }
    default: return { action: "unknown", token: action };
  }
}

const usage = [
  "/sync  Open the sync menu",
  "/sync init [repoUrl] [--branch <branch>] [--force]  Bind a private Git repository",
  "/sync scan  Choose which plugins and config files to sync or ignore",
  "/sync status  Check local and remote plugin & config changes",
  "/sync pull  Restore remote configs and install selected plugins",
  "/sync push [message]  Select and publish local config & plugin changes",
  "/sync help  Show this help",
];

export function createSyncCommandHandler(deps: SyncCommandDeps = {}) {
  const git = deps.git ?? createGitClient();
  const exec = deps.exec ?? execCommand;
  const selfHints = deps.selfHints ?? [dirname(dirname(fileURLToPath(import.meta.url)))];
  const ui = {
    pickPackageScanDecisions,
    pickScanDecisions,
    pickPullPackages,
    pickPushPackages,
    pickPushSelection,
    resolvePullPrompts,
    ...deps.ui,
  };

  return async (args: string, ctx: SyncCommandContext): Promise<void> => {
    const agentDir = resolveAgentDir(deps.agentDir);
    const paths = getSyncPaths(agentDir);
    const options = { agentDir, git, selfHints };
    const initialized = () => existsSync(paths.configFile) && git.isGitRepo(paths.repoDir);

    function report(title: string, lines: string[]) {
      if (deps.report) {
        deps.report(title, lines);
        ctx.ui.notify(`${title} · ${lines[0]}`, "info");
      } else ctx.ui.notify([title, ...lines].join("\n"), "info");
    }

    async function reconcilePackages(): Promise<boolean> {
      const update = ["update", "--extensions"];
      const argv = deps.agentDir ? ["--agent-dir", agentDir, ...update] : update;
      try {
        const result = await exec("pi", argv);
        if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `Exit code ${result.code}`);
        ctx.ui.notify("Pi extension packages updated.", "info");
        return true;
      } catch (error) {
        ctx.ui.notify(`Package update failed. Run pi update --extensions manually. ${errorMessage(error)}`, "warning");
        return false;
      }
    }

    async function scan(scope: { packages?: boolean; files?: boolean } = {}) {
      if (!await initialized()) throw new Error("Not initialized. Run /sync init first.");
      const manifest = readManifest(paths.repoManifestFile);
      const remotePackages = existsSync(paths.repoPackagesFile)
        ? readPackagesFile(paths.repoPackagesFile, selfHints).packages
        : [];
      const packageCandidates = scope.packages === false ? [] : scanLocalPackages(
        readLocalPackages(agentDir),
        remotePackages,
        manifest.ignorePackages,
        selfHints,
      );
      const fileCandidates = scope.files === false ? [] : scanAgentDir(agentDir, manifest);
      if (!packageCandidates.length && !fileCandidates.length) {
        ctx.ui.notify("No unmanaged plugins or config files found.", "info");
        return { includeFiles: 0, ignoreFiles: 0, includePackages: 0, ignorePackages: 0 };
      }

      let includePackages = 0;
      let ignorePackages = 0;
      if (packageCandidates.length) {
        const pkgDecisions = await ui.pickPackageScanDecisions(ctx, packageCandidates);
        if (!pkgDecisions) {
          ctx.ui.notify("Scan cancelled.", "info");
          return null;
        }
        applyPackageScanDecisions({ agentDir, selfHints, ...pkgDecisions });
        includePackages = pkgDecisions.include.length;
        ignorePackages = pkgDecisions.ignore.length;
      }

      let includeFiles = 0;
      let ignoreFiles = 0;
      if (fileCandidates.length) {
        const fileDecisions = await ui.pickScanDecisions(ctx, fileCandidates);
        if (!fileDecisions) {
          ctx.ui.notify("Scan cancelled.", "info");
          return null;
        }
        applyScanDecisions({ agentDir, ...fileDecisions });
        includeFiles = fileDecisions.include.length;
        ignoreFiles = fileDecisions.ignore.length;
      }

      const lines: string[] = [];
      if (packageCandidates.length) lines.push(`Plugins  Included ${includePackages} · Ignored ${ignorePackages}`);
      if (fileCandidates.length) lines.push(`Configs  Included ${includeFiles} · Ignored ${ignoreFiles}`);
      report("pi-sync scan", lines);
      return { includeFiles, ignoreFiles, includePackages, ignorePackages };
    }

    async function pull(isInitialRestore = false) {
      const plan = await preparePull(options);
      const hasConfigWork = plan.autoApply.length > 0 || plan.promptRequired.length > 0;
      const hasPackageWork = plan.packages.installable.length > 0;
      if (!isInitialRestore && !hasConfigWork && !hasPackageWork) {
        const notes: string[] = [];
        if (plan.keptLocal.length) notes.push(`Kept ${plan.keptLocal.length} local config difference(s).`);
        if (plan.packages.localOnly.length) notes.push(`Kept ${plan.packages.localOnly.length} local-only plugin(s).`);
        ctx.ui.notify(`Already up to date.${notes.length ? " " + notes.join(" ") : ""}`, "info");
        return;
      }
      // Step 1: Resolve config conflicts / remote deletions.
      const decisions = plan.promptRequired.length ? await ui.resolvePullPrompts(ctx, plan.promptRequired) : {};
      if (!decisions) {
        ctx.ui.notify("Pull cancelled.", "info");
        return;
      }
      // Step 2: Separately pick which plugins from packages.json to install/update.
      const selectedPackages = plan.packages.installable.length
        ? await ui.pickPullPackages(ctx, plan.packages.installable)
        : [];
      if (!selectedPackages) {
        ctx.ui.notify("Pull cancelled.", "info");
        return;
      }

      const result = executePull(plan, { ...options, decisions, selectedPackages });
      const lines = [
        `Configs  Applied ${result.applied.length} · Deleted ${result.deleted.length} · Skipped ${result.skipped.length} · Kept local ${result.keptLocal.length}`,
      ];
      if (
        plan.packages.installable.length || result.packagesKeptLocal.length || plan.packages.alreadyInstalled.length
      ) {
        lines.push(
          `Plugins  Added ${result.packagesAdded.length} · Updated ${result.packagesUpdated.length} · Skipped ${result.packagesSkipped.length} · Kept local ${result.packagesKeptLocal.length}`,
        );
      }
      if (result.backupDir) lines.push(`Backup  ${result.backupDir}`);
      report("pi-sync pull", lines);
      const reconciled = result.packagesChanged && await reconcilePackages();
      if (result.applied.length || result.deleted.length || reconciled) {
        ctx.ui.notify("Reloading Pi...", "info");
        await ctx.reload();
        return;
      }
    }

    function blocked(plan: PushPlan): boolean {
      if (!plan.blockedByRemoteAhead) return false;
      ctx.ui.notify(`Remote is ahead by ${plan.behind} commit(s). Run /sync pull first.`, "warning");
      return true;
    }

    async function push(message?: string) {
      let plan = await preparePush(options);
      if (blocked(plan)) return;
      if (plan.unmanagedRecommended.length && await ctx.ui.confirm(
        "Review new config files", `Review ${plan.unmanagedRecommended.length} new recommended config file(s) before pushing?`,
      )) {
        if (await scan({ packages: false, files: true }) === null) return;
        plan = await preparePush(options);
        if (blocked(plan)) return;
      }
      if (!plan.candidates.length && !plan.packages.candidates.length && !plan.manifestDirty && !plan.ahead) {
        ctx.ui.notify("Nothing to push.", "info");
        return;
      }
      // Step 1: Pick config file changes.
      const selectedPaths = plan.candidates.length ? await ui.pickPushSelection(ctx, plan.candidates) : [];
      if (!selectedPaths) {
        ctx.ui.notify("Push cancelled.", "info");
        return;
      }
      // Step 2: Separately pick plugin list changes (packages.json).
      const selectedPackages = plan.packages.candidates.length
        ? await ui.pickPushPackages(ctx, plan.packages.candidates)
        : [];
      if (!selectedPackages) {
        ctx.ui.notify("Push cancelled.", "info");
        return;
      }
      if (!selectedPaths.length && !selectedPackages.length && !plan.manifestDirty && !plan.ahead) {
        ctx.ui.notify("No changes selected to push.", "info");
        return;
      }
      const result = await executePush(plan, { ...options, selectedPaths, selectedPackages, message });
      const lines = [
        `Configs  Pushed ${result.pushedPaths.length} · Deleted ${result.deletedPaths.length} · Skipped ${result.skippedPaths.length}`,
      ];
      if (plan.packages.candidates.length) {
        lines.push(
          `Plugins  Added ${result.packagesAdded.length} · Updated ${result.packagesUpdated.length} · Removed ${result.packagesRemoved.length} · Skipped ${result.packagesSkipped.length}`,
        );
      }
      report("pi-sync push", lines);
    }

    async function init(command: Extract<ParsedSyncCommand, { action: "init" }>) {
      const repoUrl = (command.repoUrl ?? await ctx.ui.input("Private Git repository URL", "git@github.com:user/pi-config.git"))?.trim();
      if (!repoUrl) return;
      if (!await ctx.ui.confirm("Confirm Private Repository",
        `Confirm that ${repoUrl} is private and trusted. Selected credentials and plugin configs are synced verbatim without redaction. Anyone with repository access can read them.`)) return;
      let force = command.force;
      if (!force && await initialized()) {
        force = await ctx.ui.confirm("Already initialized", "Replace the local sync mirror and reset sync state? Unpushed changes in the mirror will be lost.");
        if (!force) return;
      }
      const result = await initRepo({ ...options, repoUrl, branch: command.branch, force });
      if (result.hasRemoteManifest || result.hasRemotePackages) return pull(true);
      const scanned = await scan();
      const total = (scanned?.includeFiles ?? 0) + (scanned?.includePackages ?? 0);
      if (!scanned || !total) return;
      const summary = [
        scanned.includePackages ? `${scanned.includePackages} plugin(s)` : "",
        scanned.includeFiles ? `${scanned.includeFiles} config(s)` : "",
      ].filter(Boolean).join(" and ");
      if (!await ctx.ui.confirm("Initial Push", `Push ${summary} to the private repository?`)) return;
      const plan = await preparePush(options);
      if (blocked(plan)) return;
      // Scan already wrote included plugins into packages.json; pass selectedPackages: [] so undecided ones are not auto-added.
      const sent = await executePush(plan, { ...options, selectedPackages: [], message: "sync: initial backup" });
      report("pi-sync push", [
        `Initial backup · Plugins ${scanned.includePackages} · Configs ${sent.pushedPaths.length}`,
      ]);
    }

    try {
      let command = parseSyncArgs(args);
      if (command.action === "menu") {
        const choices = await initialized() ? [
          "status - Check sync status", "pull - Pull remote configs & plugins", "push - Push local configs & plugins",
          "scan - Scan & manage plugins & files", "init - Re-bind repository",
        ] : ["init - Initialize sync", "help - Show usage"];
        const answer = await ctx.ui.select("pi-sync", choices);
        if (!answer) return;
        command = parseSyncArgs(answer.split(" ")[0]);
      }
      switch (command.action) {
        case "init": await init(command); break;
        case "scan": await scan(); break;
        case "status": report("pi-sync status", formatStatusReport(await getSyncStatus({ ...options, fetch: true }))); break;
        case "pull": await pull(); break;
        case "push": await push(command.message); break;
        case "unknown": report("pi-sync help", [`Unknown subcommand ${command.token}`, ...usage]); break;
        case "help": report("pi-sync help", usage); break;
      }
    } catch (error) {
      ctx.ui.notify(errorMessage(error), "error");
    }
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
