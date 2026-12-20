import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { listCommitsSince, readGitSnapshot, stripRemoteCredentials } from "../src/dashboard/git";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

test("remote credentials are stripped and a dirty tree is reported", async () => {
  assert.equal(stripRemoteCredentials("https://user:secret@github.com/example/app.git"), "https://github.com/example/app.git");
  assert.equal(stripRemoteCredentials("git@github.com:example/app.git"), "git@github.com:example/app.git");

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "drawbridge-git-"));
  await git(directory, ["init"]);
  await git(directory, ["config", "user.email", "test@example.com"]);
  await git(directory, ["config", "user.name", "Test"]);
  await fs.writeFile(path.join(directory, "app.ts"), "export const n = 1;\n");
  await git(directory, ["add", "app.ts"]);
  await git(directory, ["commit", "-m", "first"]);
  await git(directory, ["remote", "add", "origin", "https://user:secret@github.com/example/app.git"]);

  const clean = await readGitSnapshot(directory);
  assert.ok(clean);
  assert.equal(clean.dirty, false);
  assert.equal(clean.remote, "https://github.com/example/app.git");
  assert.match(clean.commit, /^[0-9a-f]{40}$/);
  assert.ok(clean.branch.length > 0);

  await fs.writeFile(path.join(directory, "app.ts"), "export const n = 2;\n");
  const dirty = await readGitSnapshot(directory);
  assert.equal(dirty?.dirty, true);
});

test("a new commit after the remembered head is listed with its files", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "drawbridge-git-"));
  await git(directory, ["init"]);
  await git(directory, ["config", "user.email", "test@example.com"]);
  await git(directory, ["config", "user.name", "Test"]);
  await fs.writeFile(path.join(directory, "app.ts"), "export const n = 1;\n");
  await git(directory, ["add", "app.ts"]);
  await git(directory, ["commit", "-m", "first"]);
  const first = await git(directory, ["rev-parse", "HEAD"]);

  await fs.writeFile(path.join(directory, "app.ts"), "export const n = 2;\n");
  await git(directory, ["add", "app.ts"]);
  await git(directory, ["commit", "-m", "second"]);
  const second = await git(directory, ["rev-parse", "HEAD"]);

  const commits = await listCommitsSince(directory, first, second);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].commit, second);
  assert.equal(commits[0].parent, first);
  assert.equal(commits[0].subject, "second");
  assert.deepEqual(commits[0].files, ["app.ts"]);
  assert.equal(typeof commits[0].parentAt, "number");
});
