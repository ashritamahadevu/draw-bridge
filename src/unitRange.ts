/** Lines are 1-based and inclusive. */
export type UnitLines = { startLine: number; endLine: number };

function normalized(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function sameCode(left: string, right: string): boolean {
  return normalized(left).trim() === normalized(right).trim();
}

function sliceLines(lines: string[], startLine: number, endLine: number): string {
  return lines.slice(startLine - 1, endLine).join("\n");
}

/**
 * Where `code` sits in `text`.
 * Planned lines win when they still contain that code. Otherwise the code is
 * found in the file, preferring the match nearest the planned start.
 */
export function unitLines(
  text: string,
  code: string,
  startLine?: number,
  endLine?: number,
): UnitLines | undefined {
  const lines = normalized(text).split("\n");
  const wanted = normalized(code).trim();
  if (!wanted) {
    return undefined;
  }
  if (startLine && startLine >= 1) {
    const last = Math.min(lines.length, Math.max(startLine, endLine ?? startLine));
    if (startLine <= lines.length && sameCode(sliceLines(lines, startLine, last), wanted)) {
      return { startLine, endLine: last };
    }
  }
  const haystack = lines.join("\n");
  let from = 0;
  let best: (UnitLines & { distance: number }) | undefined;
  while (from <= haystack.length) {
    const at = haystack.indexOf(wanted, from);
    if (at < 0) {
      break;
    }
    const start = haystack.slice(0, at).split("\n").length;
    const end = start + wanted.split("\n").length - 1;
    const distance = startLine ? Math.abs(start - startLine) : at;
    if (!best || distance < best.distance) {
      best = { startLine: start, endLine: end, distance };
    }
    from = at + Math.max(1, wanted.length);
  }
  if (best) {
    return { startLine: best.startLine, endLine: best.endLine };
  }
  if (startLine && startLine >= 1 && startLine <= lines.length) {
    return { startLine, endLine: Math.min(lines.length, Math.max(startLine, endLine ?? startLine)) };
  }
  return undefined;
}
