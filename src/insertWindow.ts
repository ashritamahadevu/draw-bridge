/** Inserted text for one document, added up over a short window. */
export type WindowTotal = { text: string; chars: number; start: number };

type Bucket = { text: string; chars: number; at: number; start: number };

/** A 1- or 2-character change is a keystroke. Longer pieces can be one AI stream. */
export const KEYSTROKE_MAX = 2;
export const STREAM_QUIET_MS = 2000;

export class InsertWindow {
  private keystrokes = new Map<string, Bucket>();
  private streams = new Map<string, Bucket>();

  constructor(
    private readonly keystrokeMs: number,
    private readonly now: () => number = Date.now,
    private readonly streamMs: number = STREAM_QUIET_MS,
  ) {}

  /** Keystrokes stay in the short window. Longer pieces join the stream bucket. */
  add(key: string, text: string, start = 0): WindowTotal {
    if (text.length <= KEYSTROKE_MAX) {
      return this.addKeystroke(key, text, start);
    }
    return this.addStream(key, text, start);
  }

  addKeystroke(key: string, text: string, start = 0): WindowTotal {
    return this.addInto(this.keystrokes, key, text, this.keystrokeMs, start);
  }

  addStream(key: string, text: string, start = 0): WindowTotal {
    return this.addInto(this.streams, key, text, this.streamMs, start);
  }

  stream(key: string): WindowTotal | undefined {
    const bucket = this.streams.get(key);
    if (!bucket) return undefined;
    return { text: bucket.text, chars: bucket.chars, start: bucket.start };
  }

  isStreamOpen(key: string): boolean {
    return this.streams.has(key);
  }

  clear(key: string): void {
    this.keystrokes.delete(key);
    this.streams.delete(key);
  }

  clearStream(key: string): void {
    this.streams.delete(key);
  }

  private addInto(buckets: Map<string, Bucket>, key: string, text: string, windowMs: number, start: number): WindowTotal {
    const at = this.now();
    const prev = buckets.get(key);
    const fresh = prev && at - prev.at <= windowMs
      ? prev
      : { text: "", chars: 0, at, start };
    fresh.text += text;
    fresh.chars += text.length;
    fresh.at = at;
    buckets.set(key, fresh);
    return { text: fresh.text, chars: fresh.chars, start: fresh.start };
  }
}

/** The joined stream is a check only after it reaches the character threshold. */
export function quizSnippet(total: WindowTotal | undefined, threshold: number): string {
  if (!total || total.chars < threshold) return "";
  return total.text;
}

/**
 * Ranges of inserted text after every change in one event has been applied.
 * Offsets are positions in the document as it is now.
 */
export function insertedSpans(
  changes: { rangeOffset: number; rangeLength: number; text: string }[],
): { start: number; end: number; text: string }[] {
  let shift = 0;
  const spans: { start: number; end: number; text: string }[] = [];
  for (const change of changes) {
    const start = change.rangeOffset + shift;
    if (change.text.length > 0) {
      spans.push({ start, end: start + change.text.length, text: change.text });
    }
    shift += change.text.length - change.rangeLength;
  }
  return spans;
}
