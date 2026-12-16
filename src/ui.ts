import type { Component, KeybindingsManager } from "@earendil-works/pi-tui";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { SyncEntryDiff, SyncStatusReport } from "./engine.ts";
import { packageSource } from "./packages.ts";
import type { PackagePullItem, PackagePushItem, PackageScanCandidate } from "./packages.ts";
import type { ScanCandidate } from "./scanner.ts";
import type { PackageSpec, PullDecision } from "./types.ts";

export interface SyncUIContext {
  mode: "tui" | "rpc" | "json" | "print";
  ui: {
    select(title: string, options: string[]): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
    input(title: string, placeholder?: string): Promise<string | undefined>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
    custom?<T>(factory: (
      tui: { terminal: { rows: number }; requestRender(): void },
      theme: { fg(color: "accent" | "dim", text: string): string },
      keys: Pick<KeybindingsManager, "matches">,
      done: (result: T) => void,
    ) => Component, options: { blocked: { kind: "question"; message: string } }): Promise<T>;
  };
}

type ScanChoice = "include" | "ignore" | "skip";
type ScanDecisions = { include: string[]; ignore: string[] };
type PackageScanDecisions = { include: PackageSpec[]; ignore: string[] };

interface Checklist<T> {
  title: string;
  help: string;
  length: number;
  row: (index: number) => string;
  change: (index: number, key: string) => void;
  submit: () => T;
}

function checklist<T>(ctx: SyncUIContext, list: Checklist<T>): Promise<T | null> {
  if (!ctx.ui.custom) throw new Error("Interactive selection is unavailable.");
  return ctx.ui.custom<T | null>((tui, theme, keys, done) => {
    let cursor = 0;
    return {
      invalidate() {},
      render(width) {
        const size = Math.min(14, Math.max(1, tui.terminal.rows - 6));
        const start = Math.max(0, Math.min(cursor - Math.floor(size / 2), list.length - size));
        const end = Math.min(start + size, list.length);
        const lines = [theme.fg("accent", `${list.title}  ${cursor + 1}/${list.length}`)];
        for (let i = start; i < end; i++) {
          const row = list.row(i).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
          lines.push(i === cursor ? theme.fg("accent", `> ${row}`) : `  ${row}`);
        }
        lines.push(theme.fg("dim", list.help), theme.fg("dim", "↑/↓ or k/j move · Enter submit · Esc cancel"));
        return lines.map((line) => truncateToWidth(line, width));
      },
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel")) return done(null);
        if (keys.matches(data, "tui.select.confirm")) return done(list.submit());
        if (keys.matches(data, "tui.select.up") || data === "k") cursor = Math.max(0, cursor - 1);
        else if (keys.matches(data, "tui.select.down") || data === "j") cursor = Math.min(list.length - 1, cursor + 1);
        else list.change(cursor, matchesKey(data, Key.space) ? " " : data);
        tui.requestRender();
      },
    };
  }, { blocked: { kind: "question", message: list.title } });
}

export async function pickPackageScanDecisions(
  ctx: SyncUIContext, candidates: PackageScanCandidate[],
): Promise<PackageScanDecisions | null> {
  const choices: ScanChoice[] = candidates.map((item) => item.category === "recommended" ? "include" : "ignore");
  const submit = (): PackageScanDecisions => {
    const result: PackageScanDecisions = { include: [], ignore: [] };
    choices.forEach((choice, i) => {
      if (choice === "include") result.include.push(candidates[i].spec);
      else if (choice === "ignore") result.ignore.push(candidates[i].identity);
    });
    return result;
  };
  if (!candidates.length) return submit();
  if (ctx.mode !== "tui") {
    const defaults = submit();
    const message = `Include ${defaults.include.length} plugin(s) in packages.json and ignore ${defaults.ignore.length}?\n` +
      defaults.include.map(packageSource).join("\n");
    return await ctx.ui.confirm("Select plugins to sync (packages.json)", message) ? defaults : null;
  }
  const marks = { include: "[+]", ignore: "[-]", skip: "[ ]" };
  const next: Record<ScanChoice, ScanChoice> = { include: "ignore", ignore: "skip", skip: "include" };
  return checklist(ctx, {
    title: "Select plugins to sync (packages.json)",
    help: "Space cycle · i include · x ignore · u undecided",
    length: candidates.length,
    row(i) {
      const { source, reason } = candidates[i];
      return `${marks[choices[i]]} ${source}  ${reason}`;
    },
    change(i, key) {
      if (key === " ") choices[i] = next[choices[i]];
      if (key === "i") choices[i] = "include";
      if (key === "x") choices[i] = "ignore";
      if (key === "u") choices[i] = "skip";
    },
    submit,
  });
}

export async function pickScanDecisions(ctx: SyncUIContext, candidates: ScanCandidate[]): Promise<ScanDecisions | null> {
  const choices: ScanChoice[] = candidates.map((item) => item.category === "recommended" ? "include" : "ignore");
  const submit = () => {
    const result: ScanDecisions = { include: [], ignore: [] };
    choices.forEach((choice, i) => {
      if (choice !== "skip") result[choice].push(candidates[i].path);
    });
    return result;
  };
  if (!candidates.length) return submit();
  if (ctx.mode !== "tui") {
    const defaults = submit();
    const message = `Include ${defaults.include.length} recommended config(s) and ignore ${defaults.ignore.length} others?\n` +
      defaults.include.join("\n");
    return await ctx.ui.confirm("Select config files to sync", message) ? defaults : null;
  }
  const marks = { include: "[+]", ignore: "[-]", skip: "[ ]" };
  const next: Record<ScanChoice, ScanChoice> = { include: "ignore", ignore: "skip", skip: "include" };
  return checklist(ctx, {
    title: "Select config files to sync (sync-manifest.json)",
    help: "Space cycle · i include · x ignore · u undecided",
    length: candidates.length,
    row(i) {
      const { path, reason, isSymlink } = candidates[i];
      return `${marks[choices[i]]} ${path}  ${reason}${isSymlink ? " (symlink -> copy)" : ""}`;
    },
    change(i, key) {
      if (key === " ") choices[i] = next[choices[i]];
      if (key === "i") choices[i] = "include";
      if (key === "x") choices[i] = "ignore";
      if (key === "u") choices[i] = "skip";
    },
    submit,
  });
}

export async function pickPullPackages(ctx: SyncUIContext, items: PackagePullItem[]): Promise<string[] | null> {
  const checked = items.map(() => true);
  const submit = () => items.filter((_, i) => checked[i]).map((item) => item.identity);
  const label = (item: PackagePullItem) => item.status === "remote_modified"
    ? `update   ${item.source} (was ${packageSource(item.localSpec)})`
    : `install  ${item.source}`;
  if (!items.length) return [];
  if (ctx.mode !== "tui") {
    for (const [i, item] of items.entries()) {
      const action = item.status === "remote_modified" ? "Update" : "Install";
      const answer = await ctx.ui.select(label(item), [action, "Skip"]);
      if (answer === undefined) return null;
      checked[i] = answer === action;
    }
    return submit();
  }
  return checklist(ctx, {
    title: "Select plugins to install (from packages.json)",
    help: "Space toggle · a toggle all",
    length: items.length,
    row: (i) => `${checked[i] ? "[x]" : "[ ]"} ${label(items[i])}`,
    change(i, key) {
      if (key === " ") checked[i] = !checked[i];
      if (key === "a") {
        const select = checked.some((value) => !value);
        checked.fill(select);
      }
    },
    submit,
  });
}

export async function pickPushPackages(ctx: SyncUIContext, candidates: PackagePushItem[]): Promise<string[] | null> {
  const isDefaultChecked = (item: PackagePushItem) =>
    (item.status === "local_added" && !item.isLocalPath) || item.status === "local_modified";
  const checked = candidates.map(isDefaultChecked);
  const submit = () => candidates.filter((_, i) => checked[i]).map((item) => item.identity);
  const label = (item: PackagePushItem) => {
    if (item.status === "remote_only") return `REMOVE from remote  ${item.source} (not installed locally)`;
    if (item.status === "local_modified") return `update  ${item.source} (remote: ${packageSource(item.remoteSpec)})`;
    return `add     ${item.source}${item.isLocalPath ? " (local path, machine-specific)" : ""}`;
  };
  if (!candidates.length) return [];
  if (ctx.mode !== "tui") {
    for (const [i, item] of candidates.entries()) {
      const choices = checked[i] ? ["Push", "Skip"] : ["Skip", "Push"];
      const answer = await ctx.ui.select(label(item), choices);
      if (answer === undefined) return null;
      checked[i] = answer === "Push";
    }
    return submit();
  }
  return checklist(ctx, {
    title: "Select plugin changes to push (packages.json)",
    help: "Space toggle · a toggle all installable additions/updates",
    length: candidates.length,
    row: (i) => `${checked[i] ? "[x]" : "[ ]"} ${label(candidates[i])}`,
    change(i, key) {
      if (key === " ") checked[i] = !checked[i];
      if (key === "a") {
        const select = candidates.some((item, n) => isDefaultChecked(item) && !checked[n]);
        candidates.forEach((item, n) => {
          if (isDefaultChecked(item)) checked[n] = select;
        });
      }
    },
    submit,
  });
}

export async function pickPushSelection(ctx: SyncUIContext, candidates: SyncEntryDiff[]): Promise<string[] | null> {
  const checked = candidates.map((item) => item.status !== "conflict");
  const submit = () => candidates.filter((_, i) => checked[i]).map((item) => item.path);
  const label = (item: SyncEntryDiff) => item.status === "conflict"
    ? `CONFLICT (overwrites remote)  ${item.path}` : `${item.path}  ${item.status}`;
  if (!candidates.length) return [];
  if (ctx.mode !== "tui") {
    for (const [i, item] of candidates.entries()) {
      const choices = checked[i] ? ["Push", "Skip"] : ["Skip", "Push"];
      const answer = await ctx.ui.select(label(item), choices);
      if (answer === undefined) return null;
      checked[i] = answer === "Push";
    }
    return submit();
  }
  return checklist(ctx, {
    title: "Select config changes to push",
    help: "Space toggle · a toggle all non-conflicts",
    length: candidates.length,
    row: (i) => `${checked[i] ? "[x]" : "[ ]"} ${label(candidates[i])}`,
    change(i, key) {
      if (key === " ") checked[i] = !checked[i];
      if (key === "a") {
        const select = candidates.some((item, n) => item.status !== "conflict" && !checked[n]);
        candidates.forEach((item, n) => {
          if (item.status !== "conflict") checked[n] = select;
        });
      }
    },
    submit,
  });
}

export async function resolvePullPrompts(
  ctx: SyncUIContext, entries: SyncEntryDiff[],
): Promise<Record<string, PullDecision> | null> {
  const decisions = new Map<string, PullDecision>();
  const all = "Overwrite all remaining (backup first)";
  const skipAll = "Skip all remaining";
  const skip = "Skip (keep local)";
  for (const [i, entry] of entries.entries()) {
    const kind = entry.localKind ?? entry.remoteKind;
    const title = `${entry.path} · ${entry.status} · ${kind}${entry.localIsSymlink ? " (local symlink)" : ""}`;
    const overwrite = entry.remoteHash === null ? "Delete local (backup first)" : "Overwrite local (backup first)";
    const choices = [overwrite, skip];
    if (i + 1 < entries.length) choices.push(all, skipAll);
    const answer = await ctx.ui.select(title, choices);
    if (answer === undefined) return null;
    if (answer === all || answer === skipAll) {
      for (const item of entries.slice(i)) decisions.set(item.path, answer === all ? "overwrite" : "skip");
      break;
    }
    decisions.set(entry.path, answer === overwrite ? "overwrite" : "skip");
  }
  return Object.fromEntries(decisions);
}

export function formatStatusReport(report: SyncStatusReport): string[] {
  const lines = [
    `Repository  ${report.config.repoUrl}`,
    `Branch  ${report.branch} · ${report.ahead} ahead · ${report.behind} behind`,
  ];
  if (!report.hasRemoteBranch) lines.push("No remote branch yet.");
  if (report.behind) lines.push("Run /sync pull to fetch the latest configurations.");
  if (report.manifestDirty) lines.push("Uncommitted changes in the sync mirror (manifest, packages, or files).");

  // Plugins (packages.json) section
  const { packagePull, packagePush } = report;
  const pushAddUpdate = packagePush.candidates.filter((item) => item.status !== "remote_only");
  lines.push(
    `Plugins (packages.json)  ${packagePull.alreadyInstalled.length} synced · ${packagePull.installable.length} to install/update · ${pushAddUpdate.length} local to push · ${packagePull.localOnly.length} local-only`,
  );
  if (!packagePull.hasPackagesFile && packagePull.fromLegacySettings) {
    lines.push("  Legacy packages found in settings.json · Run /sync push to migrate to packages.json");
  }
  for (const item of packagePull.installable) {
    lines.push(`  [pull:${item.status === "remote_modified" ? "update" : "install"}] ${item.source}`);
  }
  for (const item of pushAddUpdate) {
    lines.push(`  [push:${item.status === "local_modified" ? "update" : "add"}] ${item.source}`);
  }

  // Config files (sync-manifest.json) section
  for (const [label, prefix] of [
    ["Conflicts", "conflict"], ["Remote changes", "remote_"], ["Local changes", "local_"], ["Unchanged", "unchanged"],
  ]) {
    const entries = report.entries.filter((entry) => entry.status.startsWith(prefix));
    lines.push(`${label} (${entries.length})`);
    for (const entry of entries) {
      const detail = prefix.endsWith("_") ? ` · ${entry.status.slice(prefix.length)}` : "";
      lines.push(`  ${entry.path}${detail}`);
    }
  }
  const unmanaged = report.unmanaged.filter((entry) => entry.category === "recommended");
  if (unmanaged.length) {
    lines.push(`Unmanaged recommended (${unmanaged.length}) · Review with /sync scan`);
    lines.push(...unmanaged.slice(0, 5).map((entry) => `  ${entry.path}`));
    if (unmanaged.length > 5) lines.push(`  … and ${unmanaged.length - 5} more`);
  }
  return lines;
}
