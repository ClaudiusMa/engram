import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCli } from "./engram-context.mjs";
import { addCase, checkCases, mapNames, readCases, readTurns, runEval, scoreTurns } from "./engram-context-eval.mjs";

// Every page, prompt and session record here is invented.

function write(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function wiki() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engram-eval-"));
  const w = "wiki/main";
  const fm = (type, title, extra = "") => `---\ntype: ${type}\ntitle: ${title}\n${extra}updated: 2026-01-01\n---\n# ${title}\n\n`;
  write(root, `${w}/positions/orchard-thesis.md`, fm("position", "Orchard thesis", "status: active\ncurrent_since: 2026-03-01\n") + "## Claim\n\nTrees first. [[Grafting craft]]\n");
  for (const name of ["Grafting craft", "Root stock", "Pollen drift", "Canopy light"]) write(root, `${w}/concepts/${name.toLowerCase().replace(/ /g, "-")}.md`, fm("concept", name) + `## Summary\n\nAbout ${name.toLowerCase()}.\n`);
  write(root, `${w}/notes/Graft Diary.md`, fm("note", "Graft Diary", "created: 2026-02-01\n") + "[[Grafting craft]] went well.\n");
  write(root, `${w}/notes/Frost Log.md`, fm("note", "Frost Log", "created: 2026-02-02\n") + "Cold nights.\n");
  for (let i = 0; i < 30; i++) write(root, `${w}/notes/Day ${i}.md`, fm("note", `Day ${i}`, "created: 2026-02-01\n") + `entry ${i}.\n`);
  return root;
}

const hookFor = (root, prompt) => runCli(["--hook"], root, () => JSON.stringify({ prompt }));

// Session records as Claude Code writes them, one JSON object per line.
function session(home, name, records) {
  write(home, `projects/-invented-project/${name}.jsonl`, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
}
const person = (text, at, extra = {}) => ({ type: "user", isSidechain: false, timestamp: at, origin: { kind: "human" }, turnOrigin: "human", cwd: "/invented", message: { role: "user", content: text }, ...extra });
const hook = (content, ms = 200) => ({ type: "attachment", attachment: { type: "hook_success", hookEvent: "UserPromptSubmit", content, stdout: content, durationMs: ms } });
const tool = (name, input) => ({ type: "assistant", isSidechain: false, message: { role: "assistant", content: [{ type: "tool_use", name, input }] } });
const toolResult = () => ({ type: "user", isSidechain: false, message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } });

test("eval: a turn is a prompt, the hook's output for it, and the pages opened before the next prompt", () => {
  const root = wiki();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "engram-eval-home-"));
  const p1 = "what about root stock";
  session(home, "s1", [
    person(p1, "2026-06-02T10:00:00.000Z"),
    hook(hookFor(root, p1), 310),
    tool("Read", { file_path: `${root}/wiki/main/concepts/root-stock.md` }),
    toolResult(),
    { type: "user", isSidechain: false, isMeta: true, origin: { kind: "peer" }, timestamp: "2026-06-02T10:01:00.000Z", message: { role: "user", content: "Another Claude session sent a message: hello" } },
    tool("Read", { file_path: `${root}/wiki/main/notes/Frost Log.md` }),
    person("<system-reminder>status</system-reminder>\nand pollen drift?", "2026-06-02T10:05:00.000Z"),
    tool("Read", { file_path: `${root}/wiki/main/concepts/pollen-drift.md` }),
    person("<task-notification>done</task-notification>", "2026-06-02T10:06:00.000Z", { origin: { kind: "task-notification" } }),
    tool("Read", { file_path: `${root}/wiki/main/concepts/canopy-light.md` }),
  ]);
  const { turns } = readTurns(home, root, {});
  assert.equal(turns.length, 2, "a note from another session and a task notice start no turn");
  assert.deepEqual([turns[0].by, turns[0].hookMs], ["person", 310]);
  assert.deepEqual(turns[0].opened, ["concepts/root-stock", "notes/Frost Log"], "a peer note does not end the turn");
  assert.equal(turns[1].prompt, "and pollen drift?", "reminders are not the prompt");
  assert.equal(turns[1].hook, "");
  assert.deepEqual(turns[1].opened, ["concepts/pollen-drift", "concepts/canopy-light"]);
  assert.equal(readTurns(home, root, { since: "2026-06-02T10:03:00.000Z" }).turns.length, 1, "the window is by prompt time");
  assert.equal(readTurns(home, root, { until: "2026-06-02T10:03:00.000Z" }).turns.length, 1);
});

test("eval: who sent the prompt is recorded, and a repeated record is one turn", () => {
  const root = wiki();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "engram-eval-home-"));
  const started = "Background (from the session that started this one): x.\n\nTask: look at root stock\n";
  const records = [
    person(started, "2026-06-02T10:00:00.000Z", { origin: undefined, turnOrigin: "host_synthetic" }),
    person("the weekly job on root stock", "2026-06-02T11:00:00.000Z", { origin: { kind: "task-notification" }, turnOrigin: "scheduled" }),
    person("my own question on root stock", "2026-06-02T12:00:00.000Z"),
  ];
  session(home, "a", records);
  session(home, "a-fork", [...records, tool("Read", { file_path: `${root}/wiki/main/concepts/root-stock.md` })]);
  const { turns } = readTurns(home, root, {});
  assert.deepEqual(turns.map((t) => t.by), ["session", "scheduled", "person"]);
  assert.deepEqual(turns[2].opened, ["concepts/root-stock"], "the copy with more in it is kept");
});

test("eval: a page counts as opened when it was read, not when it was listed, staged, rewritten or invented", () => {
  const root = wiki();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "engram-eval-home-"));
  const lane = `/tmp/_worktrees/${path.basename(root)}/some-lane`;
  session(home, "s", [
    person("go", "2026-06-02T10:00:00.000Z"),
    tool("Bash", { command: `cat "${root}/wiki/main/notes/Graft Diary.md" | head -5` }),
    tool("Bash", { command: `cd x && sed -n 1,9p wiki/main/concepts/root-stock.md; grep -n frost wiki/main/notes/Frost\\ Log.md` }),
    tool("Bash", { command: `head -3 ${lane}/wiki/main/concepts/pollen-drift.md` }),
    tool("Grep", { pattern: "x", path: `${root}/wiki/main/concepts/canopy-light.md` }),
    tool("Bash", { command: `git add wiki/main/notes/Day\\ 1.md && ls wiki/main/notes/Day\\ 2.md; sed -i '' s/a/b/ wiki/main/notes/Day\\ 3.md` }),
    tool("Bash", { command: `grep -l frost wiki/main/notes/*.md; cat wiki/main/index.md wiki/main/log.md` }),
    tool("Grep", { pattern: "x", path: `${root}/wiki/main/notes` }),
    tool("Read", { file_path: `${root}/wiki/main/notes/Never Existed.md` }),
    tool("Read", { file_path: `/somewhere/else/wiki/main/notes/Day 4.md` }),
    tool("Read", { file_path: `${root}/wiki/main/notes/Day 5.md` }),
    tool("Edit", { file_path: `${root}/wiki/main/notes/Day 5.md`, old_string: "a", new_string: "b" }),
  ]);
  const { turns } = readTurns(home, root, {});
  assert.deepEqual(turns[0].opened.sort(), ["concepts/canopy-light", "concepts/pollen-drift", "concepts/root-stock", "notes/Frost Log", "notes/Graft Diary"]);
});

test("eval: sent and opened pages are scored as used, missed with a reason, or opened from the concept map", () => {
  const root = wiki();
  const prompt = "what about root stock and that diary";
  const sentText = hookFor(root, prompt);
  assert.ok(mapNames(sentText).includes("pollen-drift"));
  const turn = { session: "s", at: "2026-06-02T10:00:00.000Z", by: "person", prompt, hook: sentText, hookMs: 250, opened: ["concepts/root-stock", "concepts/pollen-drift", "notes/Graft Diary", "notes/Frost Log"] };
  const { summary, rows, misses } = scoreTurns(root, [turn]);
  assert.deepEqual(rows[0].used, ["concepts/root-stock"]);
  const by = Object.fromEntries(misses.map((m) => [m.id, m]));
  assert.equal(by["concepts/pollen-drift"].fromMap, true);
  assert.match(by["notes/Graft Diary"].why, /the prompt says "diary" but not the page's whole name/);
  assert.equal(by["notes/Frost Log"].why, "no path from the names in the prompt");
  assert.ok(misses.every((m) => m.stillMissed));
  assert.deepEqual([summary.prompts, summary.promptsWithContext, summary.promptsWhereWikiOpened, summary.misses, summary.missesStillOpen, summary.mapConceptsOpened, summary.openedCoveredPct], [1, 1, 1, 3, 3, 1, 25]);
  assert.equal(summary.hookMsMedian, 250);
  // A page the old output lacked but today's command sends is a miss already fixed.
  const old = { ...turn, hook: sentText.replace(/^- wiki\/main\/concepts\/root-stock\.md.*\n/m, ""), opened: ["concepts/root-stock"] };
  const fixed = scoreTurns(root, [old]).misses[0];
  assert.deepEqual([fixed.id, fixed.stillMissed, fixed.why], ["concepts/root-stock", false, "fixed since: today's command sends it"]);
  // A prompt with no hook output and nothing opened scores nothing and breaks nothing.
  const quiet = scoreTurns(root, [{ session: "s", at: "2026-06-02T11:00:00.000Z", by: "person", prompt: "ok go", hook: "", hookMs: null, opened: [] }]).summary;
  assert.deepEqual([quiet.pagesSent, quiet.misses, quiet.openedCoveredPct, quiet.hookMsMedian], [0, 0, null, null]);
});

test("eval: the hook's questions are counted, with junk told apart and answered ones marked", () => {
  const root = wiki();
  const base = { session: "s", by: "person", hookMs: null, opened: [] };
  const line = (extra) => `Engram context for this prompt (from wiki/main).\nMatched: x\n${extra}\n- wiki/main/concepts/root-stock.md (concept)`;
  const turns = [
    { ...base, at: "1", prompt: "a", hook: line('New term check: "4789" is not in Engram yet. Ask the user: is "4789" a new idea of yours, worth a concept page?') },
    { ...base, at: "2", prompt: "b", hook: line('New term check: "4789" is not in Engram yet. Ask the user: is "4789" a new idea of yours, worth a concept page?') },
    { ...base, at: "3", prompt: "c", hook: line('New term check: "pollen drift" is not in Engram yet. Ask the user: is "pollen drift" a new idea of yours, worth a concept page?') },
    { ...base, at: "4", prompt: "d", hook: line('New term check: "hedge-laying" is not in Engram yet. Ask the user: is "hedge-laying" a new idea of yours, worth a concept page?') },
    { ...base, at: "5", prompt: "e", hook: line('Alias check: "stock" is not a concept name or alias yet. Ask the user: add "stock" to the aliases of concepts/root-stock?') },
  ];
  const { summary, questions } = scoreTurns(root, turns);
  const state = Object.fromEntries(questions.map((q) => [q.term, [q.kind, q.asked, q.state]]));
  assert.deepEqual(state["4789"], ["new-term", 2, "junk"]);
  assert.deepEqual(state["pollen drift"], ["new-term", 1, "added"], "a page now has this name");
  assert.deepEqual(state["hedge-laying"], ["new-term", 1, "open"]);
  assert.equal(state.stock[0], "alias");
  assert.deepEqual([summary.questionsAsked, summary.questionsJunk, summary.questionsAdded], [5, 2, 1]);
});

test("eval: saved prompts must keep sending their pages, in order when that is asked", () => {
  const root = wiki();
  const out = path.join(root, ".local", "context-eval");
  assert.deepEqual(readCases(out), []);
  addCase(out, { prompt: "what about root stock", pages: ["concepts/root-stock"], note: "invented", today: "2026-06-02" });
  addCase(out, { prompt: "what about root stock", pages: ["concepts/root-stock"], today: "2026-06-03" });
  addCase(out, { prompt: "the orchard thesis and grafting craft", pages: ["concepts/grafting-craft"], first: "positions/orchard-thesis", today: "2026-06-02" });
  addCase(out, { prompt: "what about root stock again", pages: ["notes/Frost Log"], today: "2026-06-02" });
  assert.equal(readCases(out).length, 3, "the same prompt is one case");
  const results = checkCases(root, readCases(out));
  assert.deepEqual(results.map((r) => r.pass), [true, true, false]);
  assert.deepEqual(results[2].missing, ["notes/Frost Log"]);
  addCase(out, { prompt: "grafting craft", pages: [], first: "notes/Graft Diary", today: "2026-06-02" });
  assert.match(checkCases(root, readCases(out))[3].first, /^expected notes\/Graft Diary first, got /);
  assert.throws(() => addCase(out, { prompt: "", pages: ["x"], today: "x" }), /--prompt/);
  assert.throws(() => addCase(out, { prompt: "p", pages: [], today: "x" }), /--page/);
  const text = runEval(["check"], root).text;
  assert.match(text, /^Saved prompts: 2 of 4 pass\.$/m);
  assert.equal(runEval(["check"], root).failed, true);
});

test("eval: a run writes its report and numbers only under .local/context-eval, and the next run starts where it ended", () => {
  const root = wiki();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "engram-eval-home-"));
  const prompt = "what about root stock";
  session(home, "s", [
    person(prompt, "2026-06-02T10:00:00.000Z"),
    hook(hookFor(root, prompt)),
    tool("Read", { file_path: `${root}/wiki/main/notes/Frost Log.md` }),
    person("later, about grafting craft", "2026-06-09T10:00:00.000Z"),
  ]);
  const before = fs.readdirSync(root).sort();
  const dry = runEval(["run", "--days", "7", "--dry"], root, { now: new Date("2026-06-03T00:00:00.000Z"), claudeHome: home });
  assert.equal(dry.out, null);
  assert.deepEqual(fs.readdirSync(root).sort(), before, "a dry run writes nothing");

  const first = runEval(["run", "--days", "7"], root, { now: new Date("2026-06-03T00:00:00.000Z"), claudeHome: home });
  assert.equal(first.out, path.join(root, ".local", "context-eval", "runs", "2026-06-03.md"));
  assert.deepEqual(fs.readdirSync(root).sort(), [".local", ...before].sort(), "nothing is written outside .local");
  assert.match(first.text, /^1 prompts from 2026-05-27 to 2026-06-03 \(1 typed by you/m);
  assert.match(first.text, /\| Misses \| Pages the agent opened that were not sent \| 1 on 1 prompts; 1 still missed by today's command \|/);
  assert.match(first.text, /1\. 2026-06-02, you: "what about root stock"\n   - `notes\/Frost Log`: no path from the names in the prompt/);
  assert.ok(!first.text.includes("## Trend"), "no trend on a first run");
  const run = JSON.parse(fs.readFileSync(path.join(root, ".local/context-eval/runs/2026-06-03.json"), "utf8"));
  assert.equal(run.summary.misses, 1);
  assert.ok(!JSON.stringify(run).includes('"full"'), "the run file keeps an excerpt of each prompt, not the whole text");

  const second = runEval(["run"], root, { now: new Date("2026-06-10T00:00:00.000Z"), claudeHome: home });
  assert.match(second.text, /^1 prompts from 2026-06-03 to 2026-06-10/m, "the window starts where the last run ended");
  assert.match(second.text, /## Trend\n\n\| Run \|[^\n]*\n\|[^\n]*\n\| 2026-06-03 \|/);
  assert.throws(() => runEval(["nope"], root, { claudeHome: home }), /unknown command/);
});

test("eval: records it cannot read are counted, never fatal", () => {
  const root = wiki();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "engram-eval-home-"));
  write(home, "projects/-invented-project/bad.jsonl", `not json\n${JSON.stringify(person("what about root stock", "2026-06-02T10:00:00.000Z"))}\n{"type":"assistant"}\n{"type":"attachment"}\n`);
  const { turns, unreadable } = readTurns(home, root, {});
  assert.deepEqual([turns.length, unreadable], [1, 1]);
  assert.deepEqual(readTurns(path.join(home, "missing"), root, {}), { turns: [], unreadable: 0 });
  assert.match(runEval(["run", "--dry", "--days", "3650"], root, { now: new Date("2026-06-03T00:00:00.000Z"), claudeHome: home }).text, /1 lines or files could not be read this run/);
});
