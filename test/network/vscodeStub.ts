/**
 * Minimal stand-in for the `vscode` module so src/llm.ts, src/quiz.ts,
 * src/store.ts and src/memory/sync.ts can run under plain node:test.
 *
 * Only what those modules touch is implemented. The webview panel is a fake
 * that tests drive directly (send "ready", "submit", "bypass", close, ...).
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type Listener<T> = (e: T) => unknown;

export class EventEmitter<T = void> {
  private listeners = new Set<Listener<T>>();
  event = (listener: Listener<T>) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(e: T): void {
    for (const l of [...this.listeners]) {
      l(e);
    }
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export class Position {
  constructor(public line: number, public character: number) {}
}

export class Range {
  constructor(public start: Position, public end: Position) {}
}

export const ViewColumn = { Active: -1, Beside: -2, One: 1, Two: 2 };
export const TextEditorRevealType = { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 };
export class RelativePattern { constructor(public base: string, public pattern: string) {} }

type StubUri = { fsPath: string; scheme: string; toString(): string };
type StubFolder = { uri: StubUri; name: string };

/** What a review did to the editor, in order: "show app.py", "highlight 3-9", "clear", "question". */
export const editorLog: string[] = [];
/** Answers for showInformationMessage, by the start of the message. Unlisted messages are dismissed. */
export const answers = new Map<string, string>();
export const executed: unknown[][] = [];

function openDocument(uri: StubUri) {
  const lines = readFileSync(uri.fsPath, "utf8").split(/\r?\n/);
  return {
    uri,
    lineCount: lines.length,
    getText: () => lines.join("\n"),
    lineAt: (line: number) => ({ text: lines[line], range: new Range(new Position(line, 0), new Position(line, lines[line].length)) }),
  };
}

function filesUnder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(folder, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}
export const ConfigurationTarget = { Global: 1, Workspace: 2 };
export const StatusBarAlignment = { Left: 1, Right: 2 };
export class ThemeColor { constructor(public id: string) {} }
export const OverviewRulerLane = { Left: 1, Center: 2, Right: 4, Full: 7 };

/** "section.key" -> value. Tests set this directly. */
export const settings = new Map<string, unknown>();
type ConfigListener = (event: { affectsConfiguration(section: string): boolean }) => void;
const configListeners = new Set<ConfigListener>();
export const statusMessages: string[] = [];
export const infoMessages: string[] = [];
export const warnMessages: string[] = [];
export const errorMessages: string[] = [];

export const workspace = {
  getConfiguration(section: string) {
    return {
      get<T>(key: string, fallback?: T): T {
        const full = section + "." + key;
        return (settings.has(full) ? settings.get(full) : fallback) as T;
      },
      inspect<T>(key: string) {
        const full = section + "." + key;
        return settings.has(full) ? { globalValue: settings.get(full) as T } : {};
      },
      async update(key: string, value: unknown): Promise<void> {
        const full = section + "." + key;
        settings.set(full, value);
        const event = { affectsConfiguration: (part: string) => full === part || full.startsWith(part + ".") };
        for (const listener of [...configListeners]) listener(event);
      },
    };
  },
  onDidChangeTextDocument: () => ({ dispose() {} }),
  onDidOpenTextDocument: () => ({ dispose() {} }),
  onDidSaveTextDocument: () => ({ dispose() {} }),
  onDidChangeConfiguration(listener: ConfigListener) {
    configListeners.add(listener);
    return { dispose: () => { configListeners.delete(listener); } };
  },
  textDocuments: [] as unknown[],
  workspaceFolders: undefined as unknown,
  getWorkspaceFolder(uri: StubUri): StubFolder | undefined {
    return ((workspace.workspaceFolders ?? []) as StubFolder[]).find((folder) => {
      const relative = path.relative(folder.uri.fsPath, uri.fsPath);
      return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
    });
  },
  openTextDocument: async (uri: StubUri) => openDocument(uri),
  findFiles: async (pattern: RelativePattern) => filesUnder(pattern.base).map((file) => Uri.file(file)),
  fs: { stat: async (uri: StubUri) => statSync(uri.fsPath) },
};

export type WebviewMessage = Record<string, unknown> & { type: string };

export class FakePanel {
  readonly toWebview: WebviewMessage[] = [];
  disposed = false;
  visible = true;
  viewColumn = 2;
  private receiver: ((m: unknown) => void) | undefined;
  private disposeListeners: (() => void)[] = [];

  webview = {
    html: "",
    cspSource: "stub-csp",
    postMessage: async (m: WebviewMessage) => {
      this.toWebview.push(m);
      return true;
    },
    onDidReceiveMessage: (cb: (m: unknown) => void) => {
      this.receiver = cb;
      return { dispose() {} };
    },
  };

  reveal(): void {}

  onDidChangeViewState() {
    return { dispose() {} };
  }

  onDidDispose(cb: () => void) {
    this.disposeListeners.push(cb);
    return { dispose() {} };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const cb of this.disposeListeners) {
      cb();
    }
  }

  /** Simulates a message posted by the webview script. */
  fromWebview(m: WebviewMessage): void {
    this.receiver?.(m);
  }

  /** Where an option or step sits on the question last shown. The app shuffles them. */
  slotOf(text: string): number {
    const shown = this.questions().at(-1) as { options?: string[]; items?: string[] } | undefined;
    const slot = [...(shown?.options ?? []), ...(shown?.items ?? [])].indexOf(text);
    if (slot < 0) {
      throw new Error("Not on the question: " + text);
    }
    return slot;
  }

  pick(option: string): void {
    this.fromWebview({ type: "submit", selectedIndex: this.slotOf(option) });
  }

  questions(): WebviewMessage[] {
    return this.toWebview.filter((m) => m.type === "showQuestion");
  }

  feedback(): WebviewMessage[] {
    return this.toWebview.filter((m) => m.type === "showFeedback");
  }
}

export const panels: FakePanel[] = [];

export const window = {
  createWebviewPanel: () => {
    const panel = new FakePanel();
    panels.push(panel);
    editorLog.push("panel");
    return panel;
  },
  createTextEditorDecorationType: () => ({ dispose() { editorLog.push("clear"); } }),
  showTextDocument: async (document: ReturnType<typeof openDocument>) => {
    editorLog.push("show " + path.basename(document.uri.fsPath));
    return {
      document,
      revealRange() {},
      setDecorations(_type: unknown, ranges: Range[]) {
        editorLog.push("highlight " + (ranges[0].start.line + 1) + "-" + (ranges[0].end.line + 1));
      },
    };
  },
  setStatusBarMessage: (m: string) => {
    statusMessages.push(m);
    return { dispose() {} };
  },
  showInformationMessage: async (m: string) => {
    infoMessages.push(m);
    return [...answers].find(([start]) => m.startsWith(start))?.[1];
  },
  showWarningMessage: async (m: string) => {
    warnMessages.push(m);
    return undefined;
  },
  showErrorMessage: async (m: string) => {
    errorMessages.push(m);
    return undefined;
  },
  createOutputChannel: () => ({
    appendLine() {},
    clear() {},
    show() {},
    dispose() {},
  }),
  activeTextEditor: undefined as unknown,
  visibleTextEditors: [] as unknown[],
  onDidChangeVisibleTextEditors: () => ({ dispose() {} }),
  onDidChangeWindowState: () => ({ dispose() {} }),
};

export const commands = {
  registerCommand: () => ({ dispose() {} }),
  executeCommand: async (...args: unknown[]): Promise<undefined> => {
    executed.push(args);
    return undefined;
  },
};

export const env = {
  uriScheme: "vscode",
  clipboard: { readText: async () => "", writeText: async () => undefined },
};

export const Uri = {
  file: (p: string): StubUri => ({ fsPath: p, scheme: "file", toString: () => "file:///" + p }),
  /** A folder the way VS Code reports it, so parse() gets back the same path. */
  folder: (p: string): StubUri => ({ fsPath: p, scheme: "file", toString: () => pathToFileURL(p).toString() }),
  parse: (value: string): StubUri => ({ fsPath: fileURLToPath(value), scheme: "file", toString: () => value }),
};

export function resetStub(): void {
  settings.clear();
  configListeners.clear();
  statusMessages.length = 0;
  infoMessages.length = 0;
  warnMessages.length = 0;
  errorMessages.length = 0;
  panels.length = 0;
  editorLog.length = 0;
  answers.clear();
  executed.length = 0;
  workspace.workspaceFolders = undefined;
}
