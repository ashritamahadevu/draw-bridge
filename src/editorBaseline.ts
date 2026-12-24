import { normPath } from "./agentProtocol";

/**
 * Last text we treated as already accepted for an open file.
 * The disk fallback diffs against this so an agent edit can be reverted
 * without a hook snapshot.
 */
const accepted = new Map<string, string>();

/** Files that were already on disk, including ones we hold no text for. */
const existing = new Set<string>();
let listingComplete = false;

export function noteAccepted(fsPath: string, text: string): void {
  accepted.set(normPath(fsPath), text);
  existing.add(normPath(fsPath));
}

/** The file was there before the agent wrote to it, but its earlier text is not known. */
export function noteExisting(fsPath: string): void {
  existing.add(normPath(fsPath));
}

/** Call once every source file in the workspace has been recorded. */
export function markListingComplete(): void {
  listingComplete = true;
}

/** The file was removed, so a later file at this path is a new one. */
export function forgetFile(fsPath: string): void {
  accepted.delete(normPath(fsPath));
  existing.delete(normPath(fsPath));
}

export type Baseline =
  | { kind: "text"; text: string }
  /** The file did not exist before this write. */
  | { kind: "new" }
  /** It may have existed. Its earlier text is lost, so the write cannot be undone. */
  | { kind: "unknown" };

export function baselineOf(fsPath: string): Baseline {
  const text = acceptedText(fsPath);
  if (text !== undefined) {
    return { kind: "text", text };
  }
  return listingComplete && !existing.has(normPath(fsPath)) ? { kind: "new" } : { kind: "unknown" };
}

/** True when some file already had exactly this text, as after a move or a copy. */
export function isKnownText(text: string): boolean {
  for (const known of accepted.values()) {
    if (known.length === text.length && known === text) {
      return true;
    }
  }
  return false;
}

export function acceptedText(fsPath: string): string | undefined {
  return accepted.get(normPath(fsPath));
}

export function resetBaselines(): void {
  accepted.clear();
  existing.clear();
  listingComplete = false;
}
