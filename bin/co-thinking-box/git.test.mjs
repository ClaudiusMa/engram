// A keep into an Engram folder that is a real git repository, as on any machine where
// the box runs in every session: keeps at the same moment, a folder busy with a merge or
// on another branch, other sessions' unsaved files, and a commit that fails.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { engine } from "./test-engine.mjs";

const { keepPiece, proofreadTake } = await import("./hooks/keep.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const git = (root, ...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });

// A small Engram that is a git repository on main, with one commit.
function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "keep-git-"));
  for (const folder of ["raw", "sources", "notes"]) fs.mkdirSync(path.join(root, "wiki", "main", folder), { recursive: true });
  fs.writeFileSync(path.join(root, "wiki", "main", "index.md"), "# Index\n");
  fs.writeFileSync(path.join(root, "wiki", "main", "notes", "Old note.md"), "# Old note\n");
  fs.writeFileSync(path.join(root, ".gitignore"), "transcript.jsonl\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
}

const commits = (root) => Number(git(root, "rev-list", "--count", "HEAD").stdout.trim());
const lastFiles = (root) => git(root, "show", "--name-only", "--format=", "HEAD").stdout.trim().split("\n").sort();
const status = (root) => git(root, "status", "--porcelain").stdout;
const kept = (root, folder) => fs.readdirSync(path.join(root, "wiki", "main", folder));

test("a keep commits exactly its two files", async () => {
  const root = repo();
  const done = await keepPiece(engine(root, []), root, "One passage worth keeping.", { id: "k1" });
  assert.equal(done.ok, true, done.message);
  assert.equal(commits(root), 2);
  assert.deepEqual(lastFiles(root), ["wiki/main/raw/One passage worth keeping.md", "wiki/main/sources/One passage worth keeping.md"]);
  assert.equal(status(root), "");
});

test("(a) a keep that meets another save's git lock waits for it, then commits", async () => {
  const root = repo();
  const lock = path.join(root, ".git", "index.lock");
  fs.writeFileSync(lock, "");
  setTimeout(() => fs.rmSync(lock), 700);
  const done = await keepPiece(engine(root, []), root, "Kept while another save held the lock.", { id: "k2" });
  assert.equal(done.ok, true, done.message);
  assert.equal(commits(root), 2);
  assert.equal(lastFiles(root).length, 2);
});

test("(a) four sessions keeping at the same moment: every keep lands, each in its own commit", async () => {
  const root = repo();
  const passages = ["First of four at once.", "Second of four at once.", "Third of four at once.", "Fourth of four at once."];
  const results = await Promise.all(
    passages.map(
      (passage, i) =>
        new Promise((resolve) => {
          const child = spawn("node", [path.join(here, "keep-runner.mjs"), root, passage, `s${i}`]);
          let out = "";
          child.stdout.on("data", (chunk) => (out += chunk));
          child.on("close", () => resolve(JSON.parse(out || "{}")));
        }),
    ),
  );
  for (const one of results) assert.equal(one.ok, true, one.message);
  assert.equal(commits(root), 1 + passages.length);
  for (let i = 0; i < passages.length; i++) {
    const files = git(root, "show", "--name-only", "--format=", `HEAD~${i}`).stdout.trim().split("\n");
    assert.equal(files.length, 2, `commit HEAD~${i} holds one keep's two files`);
  }
  assert.equal(kept(root, "sources").length, passages.length);
  assert.equal(status(root), "");
});

test("(a) a lock that never lets go: not saved, and nothing is left behind", async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, ".git", "index.lock"), "");
  const done = await keepPiece(engine(root, []), root, "Kept while git stayed locked.", { id: "k3" });
  assert.equal(done.ok, false);
  assert.equal(done.message, "Not saved: Engram is busy with another save; keep again in a moment.");
  assert.deepEqual([kept(root, "raw"), kept(root, "sources")], [[], []]);
  assert.equal(commits(root), 1);
});

test("(b) a merge half done: not saved, nothing written, nothing committed", async () => {
  const root = repo();
  git(root, "switch", "-q", "-c", "side");
  fs.writeFileSync(path.join(root, "wiki", "main", "index.md"), "# Index on side\n");
  git(root, "commit", "-q", "-am", "side");
  git(root, "switch", "-q", "main");
  fs.writeFileSync(path.join(root, "wiki", "main", "index.md"), "# Index on main\n");
  git(root, "commit", "-q", "-am", "main");
  git(root, "merge", "side");
  assert.ok(fs.existsSync(path.join(root, ".git", "MERGE_HEAD")), "the merge stopped on a conflict");
  const before = commits(root);
  const done = await keepPiece(engine(root, []), root, "Kept during a merge.", { id: "k4" });
  assert.equal(done.message, "Not saved: Engram is in the middle of a merge.");
  assert.deepEqual([kept(root, "raw"), kept(root, "sources")], [[], []]);
  assert.equal(commits(root), before);
});

test("(b) a folder on another branch, or on no branch: not saved, nothing written", async () => {
  const root = repo();
  git(root, "switch", "-q", "-c", "task/other");
  const other = await keepPiece(engine(root, []), root, "Kept on the wrong branch.", { id: "k5" });
  assert.equal(other.message, "Not saved: Engram is on branch task/other, not main.");
  git(root, "switch", "-q", "--detach", "HEAD");
  const detached = await keepPiece(engine(root, []), root, "Kept with no branch.", { id: "k6" });
  assert.equal(detached.message, "Not saved: Engram is not on a branch.");
  assert.deepEqual([kept(root, "raw"), kept(root, "sources")], [[], []]);
  git(root, "switch", "-q", "task/other");
  const set = await keepPiece(engine(root, []), root, "Kept where the setting says.", { id: "k7", branch: "task/other" });
  assert.equal(set.ok, true, "the branch setting names where keeps go");
});

test("(c) other sessions' unsaved files are left as they are; the keep commits only its own", async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, "wiki", "main", "notes", "Old note.md"), "# Old note, edited by another session\n");
  fs.writeFileSync(path.join(root, "wiki", "main", "notes", "New note.md"), "# A new note, not yet saved\n");
  fs.writeFileSync(path.join(root, "wiki", "main", "notes", "Staged note.md"), "# Staged by another session\n");
  git(root, "add", "wiki/main/notes/Staged note.md");
  const before = status(root);
  const done = await keepPiece(engine(root, []), root, "Kept beside other work.", { id: "k8" });
  assert.equal(done.ok, true, done.message);
  assert.deepEqual(lastFiles(root), ["wiki/main/raw/Kept beside other work.md", "wiki/main/sources/Kept beside other work.md"]);
  assert.equal(status(root), before, "the other session's edits, new file and staged file are untouched");
});

test("a commit git refuses: not saved, the files taken back and unstaged", async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const done = await keepPiece(engine(root, []), root, "Kept into a repository that refuses.", { id: "k9" });
  assert.equal(done.message, "Not saved: git could not record the keep.");
  assert.deepEqual([kept(root, "raw"), kept(root, "sources")], [[], []]);
  assert.equal(status(root), "");
});

test("a proofread that can't be committed puts the page back, still marked for the next start", async () => {
  const root = repo();
  fs.writeFileSync(path.join(root, "AGENTS.md"), "Engram's rule for takes.\n");
  git(root, "add", "AGENTS.md");
  git(root, "commit", "-q", "-m", "rules");
  const $ = engine(root, []);
  const done = await keepPiece($, root, "A passage with a why.", { id: "k10", why: "this part is good" });
  const page = fs.readFileSync(done.source, "utf8");
  $.model.complete = async () => ({ isAnswered: true, text: "<fixed>This part is good.</fixed>", usage: {} });
  fs.writeFileSync(path.join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.deepEqual(await proofreadTake($, root, done.source, "this part is good"), { status: "pending", reason: "git could not record the keep" });
  assert.equal(fs.readFileSync(done.source, "utf8"), page);
  assert.equal(status(root), "");
});
