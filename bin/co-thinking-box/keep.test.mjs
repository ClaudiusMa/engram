// A keep, end to end and without a model: the box's own keep path writes the kept
// slice to raw/ and a source page with the user's take, linked by Engram's own
// context command, which then reaches the kept piece for a prompt naming its topic.
// Runs on a small neutral wiki built here, with this repo's bin/engram-context.mjs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { engine } from "./test-engine.mjs";
const { keepPiece, keptBefore, proofreadTake, reasonOf, retryPending } = await import("./hooks/keep.ts");

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// ENGRAM_BIN runs these against another checkout's context command (main's, before a merge).
const bin = process.env.ENGRAM_BIN || path.join(repo, "bin");
const command = path.join(bin, "engram-context.mjs");
const skip = fs.existsSync(command) ? false : "bin/engram-context.mjs is not in this checkout";

function page(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

// A tiny Engram: one concept, one note, and this repo's context command.
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keep-test-"));
  for (const file of ["engram-context.mjs", "engram-graph.mjs"]) page(dir, `bin/${file}`, fs.readFileSync(path.join(bin, file), "utf8"));
  for (const folder of ["raw", "sources", "notes", "concepts", "entities", "positions", "questions", "projects"]) fs.mkdirSync(path.join(dir, "wiki", "main", folder), { recursive: true });
  // Engram's own rule files, which the proofread reads.
  for (const file of ["AGENTS.md", "schema/workflows/ingest.md"]) page(dir, file, fs.readFileSync(path.join(repo, file), "utf8"));
  page(dir, "wiki/main/index.md", "# Index\n");
  page(dir, "wiki/main/log.md", "# Log\n");
  page(dir, "wiki/main/concepts/evidence-trail.md", [
    "---", "type: concept", "title: Evidence trail", "created: 2026-01-05", "updated: 2026-01-05", "status: active", "tags: []",
    "aliases: [evidence trail, evidence trails]", "related: []", "source_count: 0", "---", "", "# Evidence trail", "", "## Summary", "",
    "Keeping a decision next to the evidence that produced it.", "",
  ].join("\n"));
  page(dir, "wiki/main/notes/Meeting habits.md", [
    "---", "type: note", "title: Meeting habits", "created: 2026-01-06", "updated: 2026-01-06", "related: []", "---", "", "# Meeting habits", "",
    "Short meetings, written agendas.", "",
  ].join("\n"));
  page(dir, "wiki/main/positions/Decisions keep their evidence.md", [
    "---", "type: position", "title: Decisions keep their evidence", "created: 2026-02-01", "updated: 2026-02-01", "current_since: 2026-02-01",
    "status: active", "tags: []", "aliases: []", "related: []", "source_count: 0", "---", "", "# Decisions keep their evidence", "",
    "## Claim", "", "A decision should travel with its [[../concepts/evidence-trail]].", "", "## Current view", "",
    "Keep the evidence next to the decision.", "", "## Supported by", "", "_None yet._", "",
  ].join("\n"));
  return dir;
}

function printed(root, prompt) {
  return spawnSync("node", ["bin/engram-context.mjs", prompt], { cwd: root, encoding: "utf8" }).stdout;
}

const files =(root, folder) => fs.readdirSync(path.join(root, "wiki", "main", folder));

function reached(root, prompt) {
  const out = spawnSync("node", ["bin/engram-context.mjs", "--json", prompt], { cwd: root, encoding: "utf8" }).stdout;
  return out.trim() ? JSON.parse(out).pages.map((item) => item.id) : [];
}

const idOf = (root, file) => path.relative(path.join(root, "wiki", "main"), file).replace(/\.md$/, "");

const chat = [
  { type: "custom-title", customTitle: "Team habits" },
  { type: "user", turnOrigin: "human", message: { content: "How do we keep an evidence trail for design decisions?" } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "r1", name: "Read", input: { file_path: "wiki/main/concepts/evidence-trail.md" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "r1", content: "…" }] } },
  { type: "assistant", message: { content: [{ type: "text", text: "Store each decision next to what produced it, so the next reader sees both." }] } },
];
const passage = "Store each decision next to what produced it, so the next reader sees both.";

test("a kept AI passage with no why: _None yet._, linked through its prompt, and reached", { skip }, async () => {
  const root = fixture();
  const $ = engine(root, chat);
  const kept = await keepPiece($, root, passage, { id: "r1", when: "2026-03-02 10:00", messageId: "m1" });
  assert.equal(kept.ok, true, kept.message);
  assert.equal(kept.pending, false);
  assert.deepEqual(kept.links, [{ id: "concepts/evidence-trail", from: "prompt" }]);

  const source = fs.readFileSync(kept.source, "utf8");
  assert.match(source, /^type: source$/m);
  assert.match(source, /^source_type: kept-conversation$/m);
  assert.match(source, /^author:$/m, "AI words are not the user's own work");
  assert.match(source, /^related:\n {2}- "\[\[\.\.\/concepts\/evidence-trail\]\]"$/m);
  assert.match(source, /^## My take\n\n_None yet\._$/m);
  assert.deepEqual([...source.matchAll(/^## (.+)$/gm)].map((m) => m[1]), ["My take", "What's in this source", "Source", "Related pages"]);
  const raw = fs.readFileSync(kept.raw, "utf8");
  assert.equal(path.basename(kept.raw), path.basename(kept.source));
  assert.match(source, new RegExp(`^file: \\.\\./raw/${path.basename(kept.source).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.match(raw, /session test-session, message m1, kept 2026-03-02 10:00/);
  assert.match(raw, /## Kept \(AI\)\n\n> Store each decision next to what produced it/);
  assert.match(raw, /## The prompt it answered\n\n> How do we keep an evidence trail for design decisions\?/);
  assert.doesNotMatch(raw, /Why I keep it/);
  assert.ok(reached(root, "what do I think about evidence trails").includes(idOf(root, kept.source)));
});

test("a why: the typed words are the take at once, kept byte for byte in the original, and marked until proofread", { skip }, async () => {
  const root = fixture();
  const $ = engine(root, chat);
  const typed = "i agre,  this part is good. theres should be a reasoning behind a selection\n";
  const kept = await keepPiece($, root, passage, { id: "r2", why: typed, when: "2026-03-02 10:00" });
  assert.equal(kept.ok, true, kept.message);
  assert.equal(kept.pending, true);
  const source = fs.readFileSync(kept.source, "utf8");
  assert.match(source, /## My take\n\n### 2026-03-02\n\ni agre, {2}this part is good\. theres should be a reasoning behind a selection\n\n## What's in this source/);
  assert.match(source, /## Source notes\n\n- \*\*Take not yet proofread \(2026-03-02\):\*\*/);
  const raw = fs.readFileSync(kept.raw, "utf8");
  assert.equal(/## Why I keep it, as typed\n\n(`{3,})text\n([\s\S]*)\n\1\n$/.exec(raw)?.[2], typed);

  // The model answers with a fix: the take is the proofread words, the mark goes, the original stays.
  $.model.complete = async () => ({ isAnswered: true, text: "<fixed>I agree, this part is good. There should be a reasoning behind a selection.</fixed>", usage: {} });
  assert.deepEqual(await proofreadTake($, root, kept.source, typed), { status: "proofread" });
  const after = fs.readFileSync(kept.source, "utf8");
  assert.match(after, /## My take\n\n### 2026-03-02\n\nI agree, this part is good\. There should be a reasoning behind a selection\.\n\n## What's in this source/);
  assert.doesNotMatch(after, /not yet proofread|## Source notes/);
  assert.equal(fs.readFileSync(kept.raw, "utf8"), raw, "the original is never edited");
});

test("no answer from the model leaves the typed take, marked; a refused fix leaves it, unmarked", { skip }, async () => {
  const root = fixture();
  const $ = engine(root, chat);
  const typed = "this part is good";
  const kept = await keepPiece($, root, passage, { id: "r3", why: typed, when: "2026-03-02 10:00" });
  const before = fs.readFileSync(kept.source, "utf8");
  assert.deepEqual(await proofreadTake($, root, kept.source, typed), { status: "pending", reason: "api-error 401" });
  assert.equal(fs.readFileSync(kept.source, "utf8"), before, "nothing changed: typed take, mark still there");
  $.model.complete = async () => ({ isAnswered: true, text: "This part is excellent and should ship.", usage: {} });
  const refused = await proofreadTake($, root, kept.source, typed);
  assert.equal(refused.status, "left as typed");
  const after = fs.readFileSync(kept.source, "utf8");
  assert.match(after, /### 2026-03-02\n\nthis part is good\n/);
  assert.doesNotMatch(after, /not yet proofread/);
});

test("a take still marked is proofread at the next session start; one without Engram's rules stays marked", { skip }, async () => {
  const root = fixture();
  const $ = engine(root, chat);
  const typed = "this part is good";
  const kept = await keepPiece($, root, passage, { id: "r4", why: typed, when: "2026-03-02 10:00" });
  assert.equal((await proofreadTake($, root, kept.source, typed)).status, "pending", "no answer at Keep");

  let asked;
  $.model.complete = async (request) => ((asked = request), { isAnswered: true, text: "<fixed>This part is good.</fixed>", usage: {} });
  assert.deepEqual(await retryPending($, root), [{ source: kept.source, status: "proofread" }]);
  assert.match(asked.system[0].text, /<file path="AGENTS\.md">[\s\S]*A user's take and note body keep the user's words, tone/, "the rule came from Engram's own AGENTS.md");
  assert.match(fs.readFileSync(kept.source, "utf8"), /### 2026-03-02\n\nThis part is good\.\n\n## What's/);
  assert.deepEqual(await retryPending($, root), [], "nothing left to retry");

  fs.rmSync(path.join(root, "AGENTS.md"));
  const bare = await keepPiece($, root, "Short answers read faster.", { id: "r5", why: "short is good", when: "2026-03-02 10:00" });
  assert.deepEqual(await proofreadTake($, root, bare.source, "short is good"), { status: "pending", reason: "no Engram rules found" });
  assert.match(fs.readFileSync(bare.source, "utf8"), /Take not yet proofread/);
});

test("the same row id never makes a second page: a second Enter while writing, or a retry after it", { skip }, async () => {
  const root = fixture();
  const $ = engine(root, chat);
  const [one, two] = await Promise.all([keepPiece($, root, passage, { id: "same" }), keepPiece($, root, passage, { id: "same" })]);
  assert.equal(one.source, two.source);
  const again = await keepPiece($, root, passage, { id: "same" });
  assert.equal(again.source, one.source);
  assert.equal(files(root, "sources").length, 1);
  assert.equal(files(root, "raw").length, 1);
});

test("the same passage kept twice is two pages, and the second knows the first's day", { skip }, async () => {
  const root = fixture();
  const $ = engine(root, chat);
  assert.deepEqual(await keptBefore($, passage), []);
  const first = await keepPiece($, root, passage, { id: "a", when: "2026-03-02 10:00" });
  const firstPage = fs.readFileSync(first.source, "utf8");
  assert.deepEqual(await keptBefore($, `${passage}\n`), ["2026-03-02"]);
  const second = await keepPiece($, root, passage, { id: "b", when: "2026-03-05 10:00" });
  assert.notEqual(first.source, second.source);
  assert.match(second.source, / 2\.md$/);
  assert.equal(fs.readFileSync(first.source, "utf8"), firstPage, "the first keep is never changed");
  assert.deepEqual(await keptBefore($, passage), ["2026-03-02", "2026-03-05"]);
});

test("the user's own chat words link the concept they name and count as the user's", { skip }, async () => {
  const root = fixture();
  const mine = "An evidence trail is only useful if someone reads it.";
  const $ = engine(root, [...chat, { type: "user", turnOrigin: "human", message: { content: mine } }]);
  const kept = await keepPiece($, root, mine, { id: "m", when: "2026-03-02 11:00" });
  assert.equal(kept.ok, true, kept.message);
  assert.deepEqual(kept.links.map((link) => [link.id, link.from]), [["concepts/evidence-trail", "kept text"]]);
  assert.match(fs.readFileSync(kept.source, "utf8"), /^author: user$/m);
  assert.ok(reached(root, "what do I think about evidence trails").includes(idOf(root, kept.source)));
});

test("words another session sent are not the user's", { skip }, async () => {
  const root = fixture();
  const relayed = "Build the function now, plainly, and test every edge case.";
  const $ = engine(root, [...chat, { type: "user", turnOrigin: "cross_session", message: { content: relayed } }]);
  const kept = await keepPiece($, root, relayed, { id: "x", messageId: "u9" });
  assert.match(fs.readFileSync(kept.source, "utf8"), /^author:$/m);
  assert.match(fs.readFileSync(kept.raw, "utf8"), /## Kept \(conversation\)/);
});

test("a keep that names nothing Engram knows gets no link", { skip }, async () => {
  const root = fixture();
  const $ = engine(root, [{ type: "user", turnOrigin: "human", message: { content: "Any thoughts?" } }, { type: "assistant", message: { content: [{ type: "text", text: "Short answers read faster." }] } }]);
  const kept = await keepPiece($, root, "Short answers read faster.", { id: "n", when: "2026-03-02 12:00" });
  assert.equal(kept.ok, true, kept.message);
  assert.deepEqual(kept.links, []);
  assert.match(fs.readFileSync(kept.source, "utf8"), /^related: \[\]$/m);
});

test("an Engram folder reached through a symlink still gets its links", { skip }, async () => {
  const root = fixture();
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "keep-link-")), "engram");
  fs.symlinkSync(root, link);
  const kept = await keepPiece(engine(root, chat), link, passage, { id: "s", when: "2026-03-02 10:00" });
  assert.deepEqual(kept.links, [{ id: "concepts/evidence-trail", from: "prompt" }]);
});

test("a missing folder or a failed write saves nothing and says why; a half-done keep is taken back, and a retry writes once", { skip }, async () => {
  const root = fixture();
  const missing = await keepPiece(engine(root, chat), path.join(root, "nowhere"), passage, { id: "f0" });
  assert.equal(missing.ok, false);
  assert.equal(missing.message, `Can’t keep: there is no Engram folder at ${path.join(root, "nowhere")}. Nothing was saved.`);

  const $ = engine(root, chat);
  const write = $.fs.write;
  $.fs.write = async () => {
    throw Object.assign(new Error("EACCES: permission denied, open 'x'"), { code: "EACCES" });
  };
  const failed = await keepPiece($, root, passage, { id: "f1" });
  assert.equal(failed.ok, false);
  assert.equal(failed.message, "Not saved: permission denied.");
  assert.deepEqual([files(root, "sources"), files(root, "raw")], [[], []]);

  // The page is written, its original is not: the page is taken back.
  $.fs.write = async (p, text) => {
    if (p.includes("/raw/")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    return write(p, text);
  };
  const half = await keepPiece($, root, passage, { id: "f2", why: "a why" });
  assert.equal(half.message, "Not saved: disk full.");
  assert.deepEqual([files(root, "sources"), files(root, "raw")], [[], []]);

  $.fs.write = write;
  const retried = await keepPiece($, root, passage, { id: "f2", why: "a why" });
  assert.equal(retried.ok, true, retried.message);
  assert.deepEqual([files(root, "sources").length, files(root, "raw").length], [1, 1]);
});

test("a keep with no readable conversation log still keeps, the speaker not known", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "keep-nolog-"));
  for (const folder of ["raw", "sources"]) fs.mkdirSync(path.join(root, "wiki", "main", folder), { recursive: true });
  const $ = engine(root, []);
  $.session.info = async () => ({ transcriptPath: path.join(root, "never-written.jsonl") });
  const kept = await keepPiece($, root, "A first thought, kept before anything was said.", { id: "first", when: "2026-03-02 09:00", messageId: "u1" });
  assert.equal(kept.ok, true, kept.message);
  assert.match(fs.readFileSync(kept.raw, "utf8"), /## Kept \(conversation\)/);
  assert.deepEqual(kept.links, []);
});

const sinceView = fs.existsSync(command) && fs.readFileSync(command, "utf8").includes("since this view") ? false : "this context command has no since-this-view lines";

test("a take added later under its own day heading is picked up as the user's newest words", { skip: skip || sinceView }, async () => {
  const root = fixture();
  const $ = engine(root, chat);
  const kept = await keepPiece($, root, passage, { id: "later", when: "2026-03-02 10:00" });
  const prompt = "what do I think about evidence trails";
  assert.doesNotMatch(printed(root, prompt), new RegExp(`this view \\(.*${path.basename(kept.source)}`), "no take yet: not among the user's words");

  // Later, an Engram agent or the user adds a take, dated, as the ingest rule writes takes.
  const page = fs.readFileSync(kept.source, "utf8").replace("## My take\n\n_None yet._", "## My take\n\n### 2026-04-01\n\nThe trail only matters if someone reads it.");
  fs.writeFileSync(kept.source, page);
  assert.match(printed(root, prompt), new RegExp(`newer than this view \\(2026-04-01\\): wiki/main/sources/${path.basename(kept.source)} \\(your take\\)`));

  // A second take, later still: the newest day is the one shown.
  fs.writeFileSync(kept.source, page.replace("reads it.", "reads it.\n\n### 2026-05-10\n\nNow I think who reads it matters more."));
  assert.match(printed(root, prompt), /newer than this view \(2026-05-10\)/);

  // A take typed in with no day heading counts as a take, but has no day to show.
  fs.writeFileSync(kept.source, fs.readFileSync(kept.source, "utf8").replace(/## My take\n\n[\s\S]*?\n\n## What's/, "## My take\n\nNo heading here.\n\n## What's"));
  const out = printed(root, prompt);
  assert.doesNotMatch(out, new RegExp(`this view \\(.*${path.basename(kept.source)}`));
  assert.ok(reached(root, prompt).includes(idOf(root, kept.source)));
});

test("error lines give a short reason, never a path", () => {
  assert.equal(reasonOf(Object.assign(new Error("x"), { code: "EACCES" })), "permission denied");
  assert.equal(reasonOf(new Error("co-thinking-box: $.fs.write(/Users/a/b.md) failed: ENOENT")), "a folder is missing");
  assert.equal(reasonOf(new Error("co-thinking-box: $.fs.write(/x/y) failed: something odd")), "something odd");
  assert.equal(reasonOf(new Error("failed at /a/b/c")), "unknown error");
});
