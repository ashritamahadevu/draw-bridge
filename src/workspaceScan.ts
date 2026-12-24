import * as fs from "fs";
import * as path from "path";
import { isIgnoredCodePath, isWatchableSourcePath, looksBinary } from "./agentProtocol";
import { acceptedText, noteAccepted, noteExisting } from "./editorBaseline";

/** Larger files are known to exist, but no copy is kept. */
export const SCAN_MAX_FILE_CHARS = 400_000;

export type ScanLimits = {
  /** Stop listing past this many source files. */
  maxFiles: number;
  /** Stop keeping copies past this much text. Files are still listed. */
  maxTotalChars: number;
};

const DEFAULT_LIMITS: ScanLimits = { maxFiles: 50_000, maxTotalChars: 48_000_000 };
const READ_BATCH = 16;

/**
 * Records every source file already in the folder, using the same rules as the
 * file watcher. Returns true when the list is complete, which is what makes it
 * safe to treat an unlisted file as one the agent just created.
 */
export async function recordWorkspaceFiles(root: string, limits: ScanLimits = DEFAULT_LIMITS): Promise<boolean> {
  const files: string[] = [];
  let complete = true;
  const folders = [root];
  while (folders.length > 0) {
    const folder = folders.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(folder, { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!isIgnoredCodePath(full)) {
          folders.push(full);
        }
      } else if (isWatchableSourcePath(full)) {
        if (files.length >= limits.maxFiles) {
          return false;
        }
        files.push(full);
        noteExisting(full);
      }
    }
  }

  let kept = 0;
  for (let index = 0; index < files.length && kept < limits.maxTotalChars; index += READ_BATCH) {
    const texts = await Promise.all(files.slice(index, index + READ_BATCH).map(readSource));
    texts.forEach((text, offset) => {
      const file = files[index + offset];
      // An event that arrived during the scan already recorded a newer copy.
      if (text !== undefined && acceptedText(file) === undefined) {
        noteAccepted(file, text);
        kept += text.length;
      }
    });
  }
  return complete;
}

async function readSource(file: string): Promise<string | undefined> {
  try {
    if ((await fs.promises.stat(file)).size > SCAN_MAX_FILE_CHARS * 3) {
      return undefined;
    }
    const text = await fs.promises.readFile(file, "utf8");
    return text.length <= SCAN_MAX_FILE_CHARS && !looksBinary(text) ? text : undefined;
  } catch {
    return undefined;
  }
}
