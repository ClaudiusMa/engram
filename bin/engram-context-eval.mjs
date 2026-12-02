#!/usr/bin/env node
// Context eval: scores, from Claude Code's own session records, how well the context command served real prompts.
// For each prompt it compares what the hook sent with the wiki pages the agent then opened, replays the prompt
// through today's command, and replays a saved set of prompts that must keep working. No model is called.
//
//   node bin/engram-context-eval.mjs run [--days N | --since ISO] [--until ISO] [--dry]
//   node bin/engram-context-eval.mjs check
//   node bin/engram-context-eval.mjs add-case --prompt "<text>" --page <page id> [--page <page id>] [--note "<why>"]
//
// Everything it writes is private operational state under .local/context-eval/ (gitignored): prompts never enter
// the repository. Root is the repository containing this script.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildContext, runCli } from "./engram-context.mjs";
import { sentPageIds } from "./engram-graph-live.mjs";

const PAGE_DIRS = "concepts|entities|positions|projects|questions|notes|sources";
const MAP_MARK = "\nOther concepts in Engram";
const HOOK_MARK = "Engram context for this prompt";
// Messages the app or another session wrote into the user's turn: never the person's own prompt.
const NOT_TYPED = /^\s*(?:<(?:task-notification|command-name|command-message|local-command|system-reminder|cross-session-message|agent-message|side-sessions-event|ci-monitor-event)\b|Another Claude session sent a message|Background \(from the session that started this one\)|This session is being continued|Your response above was cut off|Caveat:|\[Request interrupted)/;

// ---------- reading session records ----------

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  if (content.some((part) => part?.type === "tool_result")) return "";
  return content.filter((part) => part?.type === "text").map((part) => part.text).join("\n");
}

// The app can prefix a prompt with reminders; they are not the prompt.
const withoutReminders = (text) => String(text ?? "").replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/g, "").trim();

// Who wrote a message in the user's place: the person, a session that started this one, a schedule, or something
// else (another session's note, a task notice), which is never a prompt.
function promptKind(record) {
  if (record.type !== "user" || record.isSidechain || !record.message) return null;
  const text = withoutReminders(textOf(record.message.content));
  if (!text.trim()) return null;
  if (/^[ \t]*Background \(from the session that started this one\)/m.test(text)) return "session";
  if (record.turnOrigin === "scheduled" || record.origin?.kind === "scheduled") return "scheduled";
  if (record.isMeta || NOT_TYPED.test(text)) return "other";
  if (record.origin?.kind && record.origin.kind !== "human") return "other";
  return "person";
}

const READERS = new Set(["cat", "head", "tail", "sed", "awk", "grep", "rg", "less", "bat", "wc", "nl"]);

// The wiki pages a tool call opened, as page ids. A Read names one file. A search or a shell command counts only
// for the page files it names outright; a folder or a wildcard is not a page being opened.
function openedPages(part, root) {
  const name = path.basename(root).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const home = `(?:${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}|[^\\s"']*/_worktrees/${name}/[^/\\s"']+|\\.|\\$CLAUDE_PROJECT_DIR)`;
  const input = part.input ?? {};
  const found = [];
  if (part.name === "Read" || part.name === "Grep" || part.name === "Edit" || part.name === "Write") {
    const m = String(input.file_path ?? input.path ?? "").match(new RegExp(`^${home}/wiki/main/((?:${PAGE_DIRS})/[^*?]+)\\.md$`));
    if (m) found.push(m[1]);
  } else if (part.name === "Bash") {
    // Only the parts of a command that read a file: listing, moving, staging or rewriting a page is not opening it.
    const command = String(input.command ?? "").split(/\n|&&|\|\||;|\|/).filter((piece) => {
      const words = piece.trim().split(/\s+/);
      return READERS.has(words[0]) && !(words[0] === "sed" && words.some((w) => /^-[a-zA-Z]*i/.test(w)));
    }).join("\n");
    // Paths as a shell writes them: quoted (may hold spaces) or bare (spaces escaped or absent).
    const patterns = [
      new RegExp(`["'](?:${home}/)?wiki/main/((?:${PAGE_DIRS})/[^"'*?\\n]+)\\.md["']`, "g"),
      new RegExp(`(?:^|[\\s=(])(?:${home}/)?wiki/main/((?:${PAGE_DIRS})/(?:\\\\ |[^\\s"'*?;|&)])+)\\.md(?=$|[\\s;|&)])`, "g"),
    ];
    for (const pattern of patterns) for (const m of command.matchAll(pattern)) found.push(m[1].replace(/\\ /g, " "));
  }
  return [...new Set(found)];
}

function listRecords(claudeHome) {
  const base = path.join(claudeHome, "projects");
  const files = [];
  let dirs = [];
  try { dirs = fs.readdirSync(base, { withFileTypes: true }); } catch { return files; }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    let names = [];
    try { names = fs.readdirSync(path.join(base, dir.name)); } catch { continue; }
    for (const name of names) if (name.endsWith(".jsonl")) files.push(path.join(base, dir.name, name));
  }
  return files.sort();
}

// One turn per typed prompt: its text, the Engram hook's output for it, and the wiki pages opened before the next prompt.
export function readTurns(claudeHome, root, { since = "", until = "" } = {}) {
  const turns = [];
  let unreadable = 0;
  for (const file of listRecords(claudeHome)) {
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (since && stat.mtime.toISOString() < since) continue;
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { unreadable++; continue; }
    let turn = null;
    for (const line of text.split("\n")) {
      if (!line) continue;
      let record;
      try { record = JSON.parse(line); } catch { unreadable++; continue; }
      const kind = promptKind(record);
      if (kind) {
        // A note from another session or a task notice does not end the turn in progress and starts none.
        if (kind === "other") continue;
        turn = { session: path.basename(file, ".jsonl"), at: String(record.timestamp ?? ""), by: kind, cwd: String(record.cwd ?? ""), prompt: withoutReminders(textOf(record.message.content)), hook: "", hookMs: null, opened: [], wrote: [] };
        turns.push(turn);
        continue;
      }
      if (!turn) continue;
      const hook = record.type === "attachment" && record.attachment?.type === "hook_success" ? String(record.attachment.content ?? record.attachment.stdout ?? "") : "";
      if (hook.includes(HOOK_MARK) && !turn.hook) {
        turn.hook = hook;
        turn.hookMs = Number.isFinite(record.attachment.durationMs) ? record.attachment.durationMs : null;
        continue;
      }
      if (record.type !== "assistant") continue;
      for (const part of record.message?.content ?? []) {
        if (part?.type !== "tool_use") continue;
        const list = part.name === "Edit" || part.name === "Write" ? turn.wrote : turn.opened;
        for (const id of openedPages(part, root)) if (!list.includes(id)) list.push(id);
      }
    }
  }
  // A page the turn wrote is its work, not its context; a page that is not in this wiki (a test's invented page,
  // a page since removed) cannot be sent, so it is not a miss.
  const exists = new Map();
  const real = (id) => {
    if (!exists.has(id)) exists.set(id, fs.existsSync(path.join(root, "wiki", "main", `${id}.md`)));
    return exists.get(id);
  };
  for (const turn of turns) turn.opened = turn.opened.filter((id) => !turn.wrote.includes(id) && real(id));
  // A forked or moved session repeats its earlier prompts in a second file: keep the copy with the most to say.
  const unique = new Map();
  for (const turn of turns) {
    const key = `${turn.at}|${turn.prompt}`;
    const kept = unique.get(key);
    if (!kept || (turn.hook ? 1 : 0) + turn.opened.length > (kept.hook ? 1 : 0) + kept.opened.length) unique.set(key, turn);
  }
  const inWindow = [...unique.values()].filter((turn) => turn.at && (!since || turn.at >= since) && (!until || turn.at < until));
  return { turns: inWindow.sort((a, b) => a.at.localeCompare(b.at)), unreadable };
}

// ---------- scoring ----------

const pageBlock = (text) => String(text ?? "").split(MAP_MARK)[0];

export function mapNames(text) {
  const at = String(text ?? "").indexOf(MAP_MARK);
  if (at < 0) return [];
  const line = text.slice(at + 1).split("\n")[0];
  const list = line.slice(line.indexOf(": ") + 2).replace(/\s*\(\+\d+ more[^)]*\)\s*$/, "");
  return list.split(", ").map((name) => name.trim()).filter(Boolean);
}

function questionsIn(text) {
  const out = [];
  const alias = String(text ?? "").match(/^Alias check: "(.+?)" is not a concept name or alias yet\. Ask the user: add ".+?" to the aliases of (\S+?)(?: \(or .*\))?\?$/m);
  if (alias) out.push({ kind: "alias", term: alias[1], page: alias[2] });
  const fresh = String(text ?? "").match(/^New term check: "(.+?)" is not in Engram yet\./m);
  if (fresh) out.push({ kind: "new-term", term: fresh[1] });
  return out;
}

// A term that can never be an idea of the person's: digits, an id, a path, one or two characters.
const junkTerm = (term) => !/\p{L}{3}/u.test(term) || /^[0-9a-f-]{6,}$/i.test(term) || /[\/\\_@=<>]/.test(term);

function replay(root, prompt) {
  const stdin = () => JSON.stringify({ prompt });
  let text = "";
  let json = {};
  try {
    text = runCli(["--hook"], root, stdin);
    const raw = runCli(["--hook", "--json"], root, stdin);
    json = raw ? JSON.parse(raw) : {};
  } catch (error) {
    return { error: String(error?.message ?? error).split("\n")[0], text: "", sent: [], topics: [], dropped: [] };
  }
  const dropped = [...(pageBlock(text).match(/^Also named, not opened: (.*)$/m)?.[1] ?? "").matchAll(/--topic "(.+?)"/g)].map((m) => m[1]);
  return { text, sent: sentPageIds(pageBlock(text)), topics: (json.topics ?? []).map((t) => t.name), dropped, mapOnly: !sentPageIds(pageBlock(text)).length && text.includes(MAP_MARK.trim()) };
}

// Where a question stands today: still asked, answered with a page or alias, or no longer raised.
function questionState(root, question) {
  let result;
  try { result = buildContext(root, question.kind === "alias" ? question.term : `"${question.term}"`, {}); } catch { return "unknown"; }
  const same = (a) => String(a ?? "").toLowerCase() === question.term.toLowerCase();
  if (question.kind === "alias" && same(result.aliasCheck?.word)) return "open";
  if (question.kind === "new-term" && same(result.newTermCheck?.term)) return "open";
  if ((result.terms ?? []).some((term) => same(term.text) && term.pages.length)) return "added";
  return "closed";
}

function whyMissed(root, turn, id, now) {
  if (now.sent.includes(id)) return "fixed since: today's command sends it";
  let members = [];
  try { members = (buildContext(root, turn.prompt, {}).layout?.members ?? []).map((m) => m.id); } catch {}
  if (members.includes(id)) return "reached, but cut by the page budget";
  const titleWords = id.split("/").pop().toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 5);
  const prompt = turn.prompt.toLowerCase();
  const shared = titleWords.filter((w) => prompt.includes(w));
  if (shared.length) return `the prompt says "${shared.slice(0, 2).join('", "')}" but not the page's whole name`;
  return "no path from the names in the prompt";
}

const excerpt = (text, n = 160) => {
  const flat = String(text ?? "").replace(/<\/?pasted_content\b[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};
const median = (values) => {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  return xs.length ? xs[Math.floor(xs.length / 2)] : null;
};
const share = (part, whole) => (whole ? Math.round((part / whole) * 100) : null);

export function scoreTurns(root, turns) {
  const rows = turns.map((turn) => {
    const sent = sentPageIds(pageBlock(turn.hook));
    const map = mapNames(turn.hook);
    const missed = turn.opened.filter((id) => !sent.includes(id));
    const now = replay(root, turn.prompt);
    return {
      session: turn.session,
      at: turn.at,
      by: turn.by,
      prompt: excerpt(turn.prompt),
      full: turn.prompt,
      chars: turn.prompt.length,
      hookMs: turn.hookMs,
      sent,
      opened: turn.opened,
      used: sent.filter((id) => turn.opened.includes(id)),
      missed: missed.map((id) => ({ id, fromMap: id.startsWith("concepts/") && map.includes(id.slice("concepts/".length)), why: whyMissed(root, turn, id, now), stillMissed: !now.sent.includes(id) })),
      mapSent: map.length > 0,
      questions: questionsIn(turn.hook),
      now: { sent: now.sent.length, topics: now.topics, dropped: now.dropped, mapOnly: Boolean(now.mapOnly), error: now.error ?? null },
    };
  });

  const withContext = rows.filter((row) => row.sent.length);
  // A prompt where the agent opened a wiki page is one where the wiki mattered; the rest are mostly other work.
  const wikiTurns = rows.filter((row) => row.opened.length);
  const misses = rows.flatMap((row) => row.missed.map((miss) => ({ ...miss, prompt: row.prompt, at: row.at, session: row.session })));
  const questions = new Map();
  for (const row of rows) {
    for (const q of row.questions) {
      const key = `${q.kind}|${q.term.toLowerCase()}`;
      const entry = questions.get(key) ?? { ...q, asked: 0, junk: junkTerm(q.term), state: null };
      entry.asked++;
      questions.set(key, entry);
    }
  }
  for (const entry of questions.values()) entry.state = entry.junk ? "junk" : questionState(root, entry);
  const mapTurns = rows.filter((row) => row.mapSent);

  const summary = {
    prompts: rows.length,
    promptsByPerson: rows.filter((row) => row.by === "person").length,
    promptsWithContext: withContext.length,
    promptsWhereWikiOpened: wikiTurns.length,
    pagesSent: withContext.reduce((n, row) => n + row.sent.length, 0),
    pagesSentAndOpened: rows.reduce((n, row) => n + row.used.length, 0),
    // Of the pages the agent opened, how many the hook had already handed it.
    openedCoveredPct: share(wikiTurns.reduce((n, row) => n + row.used.length, 0), wikiTurns.reduce((n, row) => n + row.opened.length, 0)),
    misses: misses.length,
    missesStillOpen: misses.filter((miss) => miss.stillMissed).length,
    promptsWithMiss: rows.filter((row) => row.missed.length).length,
    mapPrompts: mapTurns.length,
    mapConceptsOpened: mapTurns.reduce((n, row) => n + row.missed.filter((miss) => miss.fromMap).length, 0),
    questionsAsked: [...questions.values()].reduce((n, q) => n + q.asked, 0),
    questionsJunk: [...questions.values()].filter((q) => q.state === "junk").reduce((n, q) => n + q.asked, 0),
    questionsAdded: [...questions.values()].filter((q) => q.state === "added").length,
    questionsOpen: [...questions.values()].filter((q) => q.state === "open").length,
    cutTopicPrompts: rows.filter((row) => row.now.dropped.length).length,
    mapOnlyPrompts: rows.filter((row) => row.now.mapOnly).length,
    replayErrors: rows.filter((row) => row.now.error).length,
    hookMsMedian: median(rows.map((row) => row.hookMs)),
    hookMsMax: rows.reduce((max, row) => (Number.isFinite(row.hookMs) && row.hookMs > max ? row.hookMs : max), 0) || null,
  };
  return { summary, rows, misses, questions: [...questions.values()].sort((a, b) => b.asked - a.asked || a.term.localeCompare(b.term)) };
}

// ---------- saved prompts that must keep working ----------

const casesFile = (out) => path.join(out, "regression.json");

export function readCases(out) {
  try {
    const data = JSON.parse(fs.readFileSync(casesFile(out), "utf8"));
    return Array.isArray(data.cases) ? data.cases : [];
  } catch {
    return [];
  }
}

export function checkCases(root, cases) {
  return cases.map((item) => {
    const now = replay(root, String(item.prompt ?? ""));
    const missing = (item.mustHave ?? []).filter((id) => !now.sent.includes(id));
    const first = item.first ? now.sent[0] === item.first : true;
    return { prompt: excerpt(item.prompt, 100), note: item.note ?? "", pass: !missing.length && first && !now.error, missing, first: item.first && !first ? `expected ${item.first} first, got ${now.sent[0] ?? "nothing"}` : "", error: now.error ?? "" };
  });
}

export function addCase(out, { prompt, pages, first = "", note = "", today }) {
  if (!String(prompt ?? "").trim()) throw new Error("add-case needs --prompt");
  if (!pages.length && !first) throw new Error("add-case needs at least one --page or --first");
  const cases = readCases(out);
  const at = cases.findIndex((item) => item.prompt === prompt);
  const entry = at >= 0 ? cases[at] : { prompt, mustHave: [], added: today };
  entry.mustHave = [...new Set([...(entry.mustHave ?? []), ...pages])];
  if (first) entry.first = first;
  if (note) entry.note = note;
  if (at < 0) cases.push(entry);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(casesFile(out), `${JSON.stringify({ cases }, null, 2)}\n`);
  return entry;
}

// ---------- report ----------

function pastRuns(out, before) {
  const dir = path.join(out, "runs");
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name) && name.slice(0, 10) < before).sort().slice(-4).map((name) => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      return { date: name.slice(0, 10), summary: data.summary, cases: data.cases };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

export function renderReport({ date, window, scored, cases, previous, unreadable }) {
  const s = scored.summary;
  const pct = (value) => (value === null ? "n/a" : `${value}%`);
  const lines = [`# Context eval, ${date}`, "", `${s.prompts} prompts from ${window.since.slice(0, 10)} to ${window.until.slice(0, 10)} (${s.promptsByPerson} typed by you, the rest from sessions and schedules), read from Claude Code's session records on this computer. No model was used.`, ""];

  const failed = cases.filter((item) => !item.pass);
  lines.push("## Numbers", "", "| Step | Measure | This run |", "| --- | --- | --- |");
  lines.push(`| Coverage | Wiki pages the agent opened that the hook had already sent | ${pct(s.openedCoveredPct)} (${s.promptsWhereWikiOpened} prompts where it opened one) |`);
  lines.push(`| Misses | Pages the agent opened that were not sent | ${s.misses} on ${s.promptsWithMiss} prompts; ${s.missesStillOpen} still missed by today's command |`);
  lines.push(`| Noise | Pages sent and never opened | ${s.pagesSent - s.pagesSentAndOpened} of ${s.pagesSent} sent, across ${s.promptsWithContext} prompts |`);
  lines.push(`| Meaning | Concepts the agent opened from the concept map | ${s.mapConceptsOpened} across ${s.mapPrompts} prompts that carried the map |`);
  lines.push(`| Questions | Alias and new-term questions asked | ${s.questionsAsked} asked; ${s.questionsJunk} were junk; ${s.questionsAdded} terms since added; ${s.questionsOpen} still open |`);
  lines.push(`| Names | Prompts where today's command cuts a named topic | ${s.cutTopicPrompts} of ${s.prompts}; ${s.mapOnlyPrompts} get the concept map alone |`);
  lines.push(`| Speed | Hook time | median ${s.hookMsMedian ?? "n/a"} ms, slowest ${s.hookMsMax ?? "n/a"} ms |`);
  lines.push(`| Regression | Saved prompts that must keep working | ${cases.length - failed.length} of ${cases.length} pass |`);
  if (s.replayErrors) lines.push(`| Errors | Prompts today's command failed on | ${s.replayErrors} |`);
  lines.push("");

  if (previous.length) {
    lines.push("## Trend", "", "| Run | Coverage | Misses still open | Junk questions | Regression |", "| --- | --- | --- | --- | --- |");
    for (const run of previous) lines.push(`| ${run.date} | ${pct(run.summary?.openedCoveredPct ?? null)} | ${run.summary?.missesStillOpen ?? "n/a"} | ${run.summary?.questionsJunk ?? "n/a"} | ${run.cases ? `${run.cases.pass} of ${run.cases.total}` : "n/a"} |`);
    lines.push(`| ${date} | ${pct(s.openedCoveredPct)} | ${s.missesStillOpen} | ${s.questionsJunk} | ${cases.length - failed.length} of ${cases.length} |`, "");
  }

  if (failed.length) {
    lines.push("## Saved prompts that now fail", "");
    for (const item of failed) lines.push(`- "${item.prompt}": ${[item.missing.length ? `missing ${item.missing.join(", ")}` : "", item.first, item.error].filter(Boolean).join("; ")}`);
    lines.push("");
  }

  const open = scored.rows
    .map((row) => ({ row, pages: row.missed.filter((miss) => miss.stillMissed) }))
    .filter((entry) => entry.pages.length)
    .sort((a, b) => Number(b.row.by === "person") - Number(a.row.by === "person") || b.row.at.localeCompare(a.row.at));
  if (open.length) {
    lines.push("## Misses still open", "", "Pages the agent went and found by itself, newest first, your own prompts before those from sessions and schedules.", "");
    open.slice(0, 8).forEach((entry, i) => {
      lines.push(`${i + 1}. ${entry.row.at.slice(0, 10)}, ${entry.row.by === "person" ? "you" : `a ${entry.row.by}`}: "${entry.row.prompt}"`);
      for (const miss of entry.pages.slice(0, 4)) lines.push(`   - \`${miss.id}\`: ${miss.why}`);
      if (entry.pages.length > 4) lines.push(`   - and ${entry.pages.length - 4} more`);
    });
    if (open.length > 8) lines.push(`…and ${open.length - 8} more prompts in the run file.`);
    lines.push("");
  }
  const fixed = scored.misses.filter((miss) => !miss.stillMissed);
  if (fixed.length) lines.push(`Misses today's command already fixes: ${fixed.length}.`, "");

  const asked = scored.questions.filter((q) => q.state !== "added");
  if (asked.length) {
    lines.push("## Questions the hook asked", "");
    for (const q of asked.slice(0, 15)) lines.push(`- ${q.kind === "alias" ? `alias "${q.term}" for ${q.page}` : `new term "${q.term}"`}: asked ${q.asked}×, ${q.state === "junk" ? "junk (not an idea)" : q.state === "open" ? "still open" : "no longer asked"}`);
    lines.push("");
  }

  lines.push("## Limits", "", "- A page counts as opened when the agent read the file or named it in a command; a wildcard search that showed its text does not count, and neither do pages a helper agent opened.", "- A page sent and never opened is not proof of noise: the line the hook prints may have been enough.", `- Session records are not a stable format${unreadable ? `; ${unreadable} lines or files could not be read this run` : ""}.`, "");
  return lines.join("\n");
}

// ---------- CLI ----------

function takeOption(args, name) {
  const values = [];
  for (let i = args.indexOf(name); i !== -1; i = args.indexOf(name)) values.push(args.splice(i, 2)[1] ?? "");
  return values;
}

export function runEval(argv, root, { now = new Date(), claudeHome = path.join(os.homedir(), ".claude") } = {}) {
  const args = [...argv];
  const command = args.shift() ?? "run";
  const out = takeOption(args, "--out")[0] || path.join(root, ".local", "context-eval");
  const home = takeOption(args, "--claude-home")[0] || claudeHome;
  const today = now.toISOString().slice(0, 10);

  if (command === "add-case") {
    const entry = addCase(out, { prompt: takeOption(args, "--prompt")[0], pages: takeOption(args, "--page"), first: takeOption(args, "--first")[0] ?? "", note: takeOption(args, "--note")[0] ?? "", today });
    return { text: `Saved: "${excerpt(entry.prompt, 80)}" must send ${[...entry.mustHave, entry.first ? `${entry.first} first` : ""].filter(Boolean).join(", ")}.`, failed: false };
  }

  const cases = checkCases(root, readCases(out));
  if (command === "check") {
    const failed = cases.filter((item) => !item.pass);
    const lines = [`Saved prompts: ${cases.length - failed.length} of ${cases.length} pass.`];
    for (const item of failed) lines.push(`- "${item.prompt}": ${[item.missing.length ? `missing ${item.missing.join(", ")}` : "", item.first, item.error].filter(Boolean).join("; ")}`);
    return { text: lines.join("\n"), failed: failed.length > 0 };
  }
  if (command !== "run") throw new Error(`unknown command "${command}": use run, check or add-case`);

  const stateFile = path.join(out, "state.json");
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
  const days = Number(takeOption(args, "--days")[0]);
  const until = takeOption(args, "--until")[0] || now.toISOString();
  const since = takeOption(args, "--since")[0]
    || (Number.isFinite(days) && days > 0 ? new Date(new Date(until).getTime() - days * 86400000).toISOString() : "")
    || state.lastRun
    || new Date(new Date(until).getTime() - 7 * 86400000).toISOString();
  const dry = args.includes("--dry");

  const { turns, unreadable } = readTurns(home, root, { since, until });
  const scored = scoreTurns(root, turns);
  const report = renderReport({ date: today, window: { since, until }, scored, cases, previous: pastRuns(out, today), unreadable });
  if (!dry) {
    fs.mkdirSync(path.join(out, "runs"), { recursive: true });
    const run = { date: today, window: { since, until }, summary: scored.summary, cases: { total: cases.length, pass: cases.filter((item) => item.pass).length, failed: cases.filter((item) => !item.pass) }, misses: scored.misses, questions: scored.questions, rows: scored.rows.map(({ full, ...row }) => row) };
    fs.writeFileSync(path.join(out, "runs", `${today}.json`), `${JSON.stringify(run, null, 2)}\n`);
    fs.writeFileSync(path.join(out, "runs", `${today}.md`), `${report}\n`);
    fs.writeFileSync(stateFile, `${JSON.stringify({ ...state, lastRun: until }, null, 2)}\n`);
  }
  return { text: report, failed: cases.some((item) => !item.pass), out: dry ? null : path.join(out, "runs", `${today}.md`) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const result = runEval(process.argv.slice(2), root);
    process.stdout.write(`${result.text}\n`);
    if (result.out) process.stdout.write(`\nSaved to ${result.out}\n`);
    process.exitCode = result.failed && process.argv.includes("--strict") ? 1 : 0;
  } catch (error) {
    process.stderr.write(`engram context eval: ${String(error?.message ?? error).split("\n")[0]}\n`);
    process.exitCode = 1;
  }
}
