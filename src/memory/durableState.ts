import type * as vscode from "vscode";

type GlobalState = vscode.ExtensionContext["globalState"];

/** A value this window saved, and the older values of that key it replaced, as JSON. */
type Saved = { value: unknown; replaced: Set<string | undefined> };

/** How long to wait before checking that a save is still there. */
const SETTLE_MS = 500;
const MAX_REPAIRS = 5;

/**
 * Keeps recent saves from being undone.
 *
 * VS Code sometimes replaces the extension's whole in-memory state with a slightly older copy, even
 * after a save was awaited. Every value saved in between is then gone without an error, which lost
 * finished checks and their review cards. So each saved value is remembered until it has stayed in
 * place for a moment, is served from memory until then, and is saved again if it disappeared.
 *
 * Only a value this window already replaced counts as undone. Anything else is a newer save from
 * another window, which wins. Otherwise two windows would keep overwriting each other.
 */
export function durableState(state: GlobalState, settleMs = SETTLE_MS): GlobalState {
  const recent = new Map<string, Saved>();

  const forget = (key: string, entry: Saved): void => {
    if (recent.get(key) === entry) recent.delete(key);
  };
  /** The save VS Code undid for this key, if it did. Also stops tracking a key another window has changed. */
  const undone = (key: string): Saved | undefined => {
    const entry = recent.get(key);
    if (!entry) return undefined;
    const current = JSON.stringify(state.get(key));
    if (current === JSON.stringify(entry.value)) return undefined;
    if (entry.replaced.has(current)) return entry;
    recent.delete(key);
    return undefined;
  };
  const settle = async (key: string, entry: Saved): Promise<void> => {
    for (let repairs = 0; repairs <= MAX_REPAIRS; repairs += 1) {
      await new Promise((resolve) => setTimeout(resolve, settleMs));
      // A newer save of this key has its own check.
      if (recent.get(key) !== entry) return;
      if (undone(key) !== entry) return;
      await state.update(key, entry.value);
    }
  };
  const get = (key: string, fallback?: unknown): unknown => {
    const entry = undone(key);
    return entry ? entry.value ?? fallback : state.get(key, fallback);
  };
  const update = async (key: string, value: unknown): Promise<void> => {
    // VS Code copies the value too, so later changes to the caller's array are not saved by accident.
    const copy = value !== null && typeof value === "object" ? JSON.parse(JSON.stringify(value)) as unknown : value;
    undone(key);
    const previous = recent.get(key);
    const replaced = new Set(previous?.replaced).add(JSON.stringify(state.get(key)));
    if (previous) replaced.add(JSON.stringify(previous.value));
    const entry: Saved = { value: copy, replaced };
    recent.set(key, entry);
    try {
      await state.update(key, entry.value);
    } catch (error) {
      forget(key, entry);
      throw error;
    }
    void settle(key, entry).catch(() => undefined).finally(() => forget(key, entry));
  };
  const keys = (): readonly string[] => {
    const all = new Set(state.keys());
    for (const key of [...recent.keys()]) {
      const entry = undone(key);
      if (!entry) continue;
      if (entry.value === undefined) all.delete(key);
      else all.add(key);
    }
    return [...all];
  };
  return { get, update, keys, setKeysForSync: (list: readonly string[]) => state.setKeysForSync(list) } as GlobalState;
}

/** The same context, with saves that VS Code cannot silently undo. */
export function withDurableState(context: vscode.ExtensionContext): vscode.ExtensionContext {
  return Object.create(context, {
    globalState: { value: durableState(context.globalState), enumerable: true },
  }) as vscode.ExtensionContext;
}
