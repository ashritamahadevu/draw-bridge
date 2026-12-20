import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 4000;

export type GitSnapshot = {
  branch: string;
  commit: string;
  remote: string;
  dirty: boolean;
};

export type GitCommit = {
  commit: string;
  parent: string;
  parentAt: number | null;
  branch: string;
  subject: string;
  occurredAt: number;
  files: string[];
};

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return stdout.replace(/\s+$/, "");
  } catch {
    return null;
  }
}

/** Drop credentials from an http(s) remote. SSH remotes such as git@host:path stay as they are. */
export function stripRemoteCredentials(remote: string): string {
  const trimmed = remote.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (!url.username && !url.password) return trimmed;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return trimmed;
  }
}

export function remoteHasCredentials(remote: string): boolean {
  if (!remote) return false;
  try {
    const url = new URL(remote);
    return Boolean(url.username || url.password);
  } catch {
    return /^[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i.test(remote);
  }
}

function workspaceRelative(folder: string, repoRoot: string, file: string): string | null {
  const absolute = path.resolve(repoRoot, file);
  const relative = path.relative(folder, absolute).replace(/\\/g, "/");
  if (!relative || relative.startsWith("../") || relative === ".." || path.isAbsolute(relative)) return null;
  return relative;
}

export async function readGitSnapshot(folder: string): Promise<GitSnapshot | null> {
  const commit = await git(folder, ["rev-parse", "HEAD"]);
  if (!commit || !/^[0-9a-f]{7,64}$/i.test(commit)) return null;
  const branchRaw = await git(folder, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const remoteRaw = await git(folder, ["remote", "get-url", "origin"]);
  const status = await git(folder, ["status", "--porcelain"]);
  return {
    branch: (branchRaw || "HEAD").slice(0, 200),
    commit: commit.toLowerCase(),
    remote: stripRemoteCredentials(remoteRaw ?? "").slice(0, 500),
    dirty: Boolean(status && status.length > 0),
  };
}

export async function readHead(folder: string): Promise<string | null> {
  const commit = await git(folder, ["rev-parse", "HEAD"]);
  return commit && /^[0-9a-f]{7,64}$/i.test(commit) ? commit.toLowerCase() : null;
}

export async function commitExists(folder: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return false;
  const found = await git(folder, ["cat-file", "-e", sha + "^{commit}"]);
  return found !== null;
}

async function commitTime(folder: string, sha: string): Promise<number | null> {
  if (!sha) return null;
  const raw = await git(folder, ["log", "-1", "--format=%ct", sha]);
  if (!raw || !/^\d+$/.test(raw)) return null;
  return Number(raw) * 1000;
}

async function changedFiles(folder: string, sha: string): Promise<string[]> {
  const repoRoot = (await git(folder, ["rev-parse", "--show-toplevel"])) || folder;
  const raw = await git(folder, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha]);
  if (!raw) return [];
  const files: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const relative = workspaceRelative(folder, repoRoot, line.trim());
    if (relative && !files.includes(relative)) files.push(relative);
    if (files.length >= 200) break;
  }
  return files;
}

async function describeCommit(folder: string, sha: string, branch: string): Promise<GitCommit | null> {
  const raw = await git(folder, ["log", "-1", "--format=%H%x1f%P%x1f%ct%x1f%s", sha]);
  if (!raw) return null;
  const [commit, parents, seconds, subject] = raw.split("\x1f");
  if (!commit || !/^\d+$/.test(seconds ?? "")) return null;
  const parent = (parents ?? "").trim().split(/\s+/).find(Boolean) ?? "";
  return {
    commit: commit.toLowerCase(),
    parent: parent.toLowerCase(),
    parentAt: parent ? await commitTime(folder, parent) : null,
    branch: branch.slice(0, 200),
    subject: (subject ?? "").slice(0, 500),
    occurredAt: Number(seconds) * 1000,
    files: await changedFiles(folder, commit),
  };
}

/** Commits after `fromSha` up to and including `toSha`. Empty when the range cannot be read. */
export async function listCommitsSince(folder: string, fromSha: string, toSha: string): Promise<GitCommit[]> {
  const branch = ((await git(folder, ["rev-parse", "--abbrev-ref", "HEAD"])) || "HEAD").slice(0, 200);
  const raw = await git(folder, ["log", "--reverse", "--format=%H", fromSha + ".." + toSha]);
  if (raw === null) return [];
  const shas = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const commits: GitCommit[] = [];
  for (const sha of shas) {
    const described = await describeCommit(folder, sha, branch);
    if (described) commits.push(described);
  }
  return commits;
}

export async function readCommit(folder: string, sha: string): Promise<GitCommit | null> {
  const branch = ((await git(folder, ["rev-parse", "--abbrev-ref", "HEAD"])) || "HEAD").slice(0, 200);
  return describeCommit(folder, sha, branch);
}
