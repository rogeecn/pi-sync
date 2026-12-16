import { Box, Text } from "@earendil-works/pi-tui";
import { createSyncCommandHandler } from "./commands.ts";
import type { SyncCommandDeps } from "./commands.ts";

// Keep the host boundary small. Pi's full API imports provider-specific declaration files.
interface ExtensionAPI {
  exec: NonNullable<SyncCommandDeps["exec"]>;
  appendEntry<T>(type: string, data: T): void;
  registerEntryRenderer<T>(type: string, render: (
    entry: { data?: T }, options: unknown,
    theme: { bg(color: "customMessageBg", text: string): string; fg(color: "accent", text: string): string },
  ) => Box | undefined): void;
  registerCommand(name: string, command: {
    description: string;
    getArgumentCompletions(prefix: string): { value: string; label: string }[] | null;
    handler: ReturnType<typeof createSyncCommandHandler>;
  }): void;
}

interface SyncReport {
  title: string;
  lines: string[];
}

const actions = ["init", "scan", "status", "pull", "push", "help"];

export default function (pi: ExtensionAPI) {
  pi.registerEntryRenderer<SyncReport>("pi-sync-report", (entry, _options, theme) => {
    if (!entry.data) return;
    const { title, lines } = entry.data;
    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.fg("accent", title), 0, 0));
    box.addChild(new Text(lines.join("\n"), 0, 0));
    return box;
  });

  pi.registerCommand("sync", {
    description: "Sync Pi plugins and configurations via a private Git repo",
    getArgumentCompletions(prefix) {
      const matches = actions.filter((action) => action.startsWith(prefix));
      return matches.length ? matches.map((value) => ({ value, label: value })) : null;
    },
    handler: createSyncCommandHandler({
      exec: (command, args) => pi.exec(command, args),
      report: (title, lines) => pi.appendEntry<SyncReport>("pi-sync-report", { title, lines }),
    }),
  });
}
