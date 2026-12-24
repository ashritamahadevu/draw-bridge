import { flattenToolCall, isInsideWorkspace, isShellTool } from "./agentProtocol";

/**
 * Tracks which agent terminal commands are running, so files they write are
 * checked for as long as the command lasts. No VS Code imports.
 */

/** Writes can reach the file watcher a little after the command ends. */
export const SHELL_GRACE_MS = 8000;
/** An end signal can be lost (the agent was killed), so no command counts as running forever. */
export const SHELL_MAX_MS = 30 * 60 * 1000;

export type ShellSignal = {
  phase: "start" | "end";
  id: string;
  session: string;
  /** Folders the agent says it is working in. Empty when it does not say. */
  folders: string[];
  /** The tool call returned, but its command keeps running. */
  background: boolean;
};

/** Reads a hook event about a terminal tool. Any other event returns undefined. */
export function shellSignal(body: unknown): ShellSignal | undefined {
  const envelope = asRecord(body);
  if (!envelope) {
    return undefined;
  }
  const payload = flattenToolCall(asRecord(envelope.payload) ?? envelope);
  const name = text(payload.tool_name) || text(payload.toolName);
  if (envelope.agentActive !== true && !isShellTool(name)) {
    return undefined;
  }
  const event = (text(payload.hook_event_name) || text(payload.hookEventName) || text(payload.event)).toLowerCase();
  const input = asRecord(payload.tool_input) ?? asRecord(payload.toolInput) ?? {};
  const call = asRecord(payload.toolCall);
  return {
    phase: envelope.agentActive === true || event === "pretooluse" || event === "beforetool" ? "start" : "end",
    id: text(payload.tool_use_id) || text(payload.toolUseId) || text(call?.id),
    session: text(payload.session_id) || text(payload.conversation_id) || text(payload.conversationId),
    folders: [text(payload.cwd), ...list(payload.workspace_roots), ...list(payload.workspacePaths)].filter(Boolean),
    background: input.run_in_background === true || input.IsDaemon === true,
  };
}

/** True when the command could be working on one of these workspace folders. */
export function shellTouchesWorkspace(signal: ShellSignal, roots: string[]): boolean {
  return (
    signal.folders.length === 0 ||
    signal.folders.some(
      (folder) => isInsideWorkspace(folder, roots) || roots.some((root) => isInsideWorkspace(root, [folder])),
    )
  );
}

export class ShellActivity {
  private readonly commands = new Map<string, { since: number; background: boolean }>();
  private graceUntil = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** `related` is false for a command in another project, which only gets the short window. */
  note(signal: ShellSignal, related = true): void {
    this.graceUntil = this.now() + SHELL_GRACE_MS;
    if (!related) {
      return;
    }
    // Some agents send no call id. One entry per session is enough for those.
    const key = signal.id || "session:" + signal.session;
    if (signal.phase === "start" || signal.background) {
      this.commands.set(key, { since: this.now(), background: signal.background });
    } else {
      this.commands.delete(key);
    }
  }

  /** Files changing now may have been written by an agent command. */
  active(): boolean {
    this.dropExpired();
    return this.commands.size > 0 || this.now() < this.graceUntil;
  }

  /** A command the agent is waiting on has not finished yet. */
  running(): boolean {
    this.dropExpired();
    return [...this.commands.values()].some((command) => !command.background);
  }

  private dropExpired(): void {
    for (const [key, command] of this.commands) {
      if (this.now() - command.since > SHELL_MAX_MS) {
        this.commands.delete(key);
      }
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text) : [];
}
