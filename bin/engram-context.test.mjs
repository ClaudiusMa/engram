import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { flat, buildContext as buildStrict, renderContext, renderLong, runCli as runStrict } from "./engram-context.mjs";

// The suite below was written for loose matching; the default is now strict, so these wrappers keep the old behavior under test.
const buildContext = (root, prompt, opts = {}) => buildStrict(root, prompt, { loose: true, ...opts });
const runCli = (argv, root, readStdin) => runStrict(["--loose", ...argv], root, readStdin);

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "engram-context.mjs");

function write(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engram-context-"));
  const w = "wiki/main";
  write(root, `${w}/positions/hai-thesis.md`, `---
type: position
title: HAI thesis
updated: 2026-11-20
current_since: 2026-11-01
status: active
aliases:
  - HAI
---

# HAI thesis

## Claim

Intention is flattened twice.

## Thread

- **2026-09-13:** Earlier the unit of design was the collaboration space.
- **2026-11-10:** Proposed stance (unconfirmed, 2026-11-10): the medium keeps judgment openable.
`);
  write(root, `${w}/concepts/provenance-tiers.md`, `---
type: concept
title: Provenance tiers
updated: 2026-06-01
---

# Provenance tiers

## Summary

A framework for grading sources.
`);
  write(root, `${w}/concepts/digital-provenance.md`, `---\ntype: concept\ntitle: Digital provenance\nupdated: 2026-05-01\n---\n# Digital provenance\n\n## Summary\n\nOrigin tracking.\n`);
  write(root, `${w}/sources/Paper Linking Concept.md`, `---
type: source
title: Paper Linking Concept
published: 2025-01
---

# Paper Linking Concept

## My take

_None yet._

## What's in this source

About [[provenance-tiers]] indirectly.

## Source

x

## Source notes

- **Proposed take (unconfirmed, 2026-11-02):** something.
`);
  write(root, `${w}/sources/Taken Paper.md`, `---
type: source
title: Taken Paper
published: 2025-02
---

# Taken Paper

## My take

### 2026-10

My words about [[provenance-tiers]].

## What's in this source

x

## Source
`);
  write(root, `${w}/sources/Mentions Text.md`, `---\ntype: source\ntitle: Mentions Text\npublished: 2025-03\n---\n# Mentions Text\n\n## My take\n\n_None yet._\n\n## What's in this source\n\nWe study latency. Latency again. Latency a third time.\n`);
  write(root, `${w}/notes/My Note.md`, `---\ntype: note\ntitle: My Note\ncreated: 2026-09-01\n---\n# My Note\n\nAbout [[Digital provenance]].\n`);
  for (let i = 0; i < 30; i++) write(root, `${w}/concepts/neutral-${i}.md`, `---\ntype: concept\ntitle: Neutral ${i}\nupdated: 2026-01-01\n---\n# Neutral ${i}\n\nalpha beta.\n`);
  write(root, `artifact/Provenance tiers draft 2026-11-15.md`, `# Draft\n\nProvenance tiers matter. [[provenance-tiers]]\n`);
  return root;
}

function snapshot(root) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else out.push(`${f}:${fs.statSync(f).size}:${fs.statSync(f).mtimeMs}`);
    }
  };
  walk(root);
  return out.sort().join("\n");
}

test("strong alias match surfaces the position as a current view", () => {
  const root = fixture();
  const r = buildContext(root, "how does this help my HAI");
  const hai = r.pages.find((p) => p.id === "positions/hai-thesis");
  assert.ok(hai);
  assert.equal(hai.role, "current");
  assert.equal(hai.since, "2026-11-01");
  assert.ok(r.terms.some((t) => t.text === "HAI" && t.start === 22 && t.end === 25));
});

test("word match finds pages whose names contain the word, with plural variants", () => {
  const root = fixture();
  const r = buildContext(root, "tell me about provenances");
  const ids = r.pages.map((p) => p.id);
  assert.ok(ids.includes("concepts/provenance-tiers"));
  assert.ok(ids.includes("concepts/digital-provenance"));
});

test("inbound link: a source linking a concept surfaces from the concept's term", () => {
  const root = fixture();
  const r = buildContext(root, "provenance tiers");
  const source = r.pages.find((p) => p.id === "sources/Paper Linking Concept");
  assert.ok(source, "inbound source reached");
  assert.match(source.via, /→/);
});

test("text-only candidate needs at least three mentions", () => {
  const root = fixture();
  const r = buildContext(root, "what about latency and provenance tiers");
  assert.ok(r.pages.some((p) => p.id === "sources/Mentions Text" && /text: latency ×3/.test(p.via)));
  write(root, "wiki/main/sources/Two Mentions.md", "---\ntype: source\ntitle: Two Mentions\n---\n# Two Mentions\n\nlatency and latency.\n");
  const r2 = buildContext(root, "what about latency and provenance tiers");
  assert.ok(!r2.pages.some((p) => p.id === "sources/Two Mentions"));
});

test("position output carries earlier and proposed views", () => {
  const root = fixture();
  const text = renderContext(buildContext(root, "HAI"));
  assert.match(text, /hai-thesis\.md \(since 2026-11-01\): Intention is flattened twice/);
  assert.match(text, /earlier view \(2026-09-13\)/);
  assert.match(text, /proposed, unconfirmed \(2026-11-10\) — not the user's view/);
});

test("takes group above sources without a take; pending proposed take is flagged", () => {
  const root = fixture();
  const text = renderLong(buildContext(root, "provenance tiers"));
  const take = text.indexOf("Taken Paper.md");
  const heading = text.indexOf("Sources without a take:");
  assert.ok(take > -1 && heading > -1 && take < heading);
  assert.match(text, /take 2026-10/);
  assert.match(text, /Paper Linking Concept\.md.*proposed take pending, not the user's view/);
});

test("artifact files are never sent, even when the prompt names one", () => {
  const root = fixture();
  for (const prompt of ["provenance tiers", "Provenance tiers draft 2026-11-15"]) {
    const result = buildContext(root, prompt);
    assert.ok(result.pages.length > 0, "wiki pages are still sent");
    assert.ok(result.pages.every((p) => p.path.startsWith("wiki/main/")), "only wiki pages");
    for (const text of [renderLong(result), renderContext(result)]) assert.ok(!/artifact\/|Agent drafts/.test(text));
  }
});

test("no match and missing wiki give nothing", () => {
  const root = fixture();
  assert.equal(runCli(["zzzqqq xylophone"], root), "");
  assert.equal(runCli(["HAI"], fs.mkdtempSync(path.join(os.tmpdir(), "engram-empty-"))), "");
});

test("--hook reads the prompt from stdin JSON; --json shape", () => {
  const root = fixture();
  const text = runCli(["--hook"], root, () => JSON.stringify({ prompt: "my HAI" }));
  assert.match(text, /hai-thesis/);
  assert.equal(runCli(["--hook"], root, () => JSON.stringify({})), "");
  const json = JSON.parse(runCli(["--hook", "--json"], root, () => JSON.stringify({ prompt: "my HAI" })));
  assert.ok(Array.isArray(json.terms) && Array.isArray(json.pages) && Array.isArray(json.topics));
  assert.deepEqual(Object.keys(json.topics[0]).sort(), ["name", "terms", "weight"]);
  assert.deepEqual(Object.keys(json.pages[0]).sort(), ["id", "path", "role", "since", "score", "title", "type", "via", "topics", "reason"].sort());
});

test("--session lists active positions; --cursor wraps JSON", () => {
  const root = fixture();
  assert.match(runCli(["--session"], root), /hai-thesis\.md — since 2026-11-01/);
  assert.match(JSON.parse(runCli(["--session", "--cursor"], root)).additional_context, /Current views/);
});

test("CLI process exits 0, writes nothing to disk, and never errors on bad stdin", () => {
  const root = fixture();
  const before = snapshot(root);
  runCli(["provenance tiers"], root);
  assert.equal(snapshot(root), before);
  const res = spawnSync(process.execPath, [script, "--hook"], { input: "not json", encoding: "utf8" });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /engram context/);
});

// ---------- ranking rules ----------

function rankFixture() {
  const root = fixture();
  const w = "wiki/main";
  // a common word in many bodies (>20% of pages), and a position reached only by that text
  for (let i = 0; i < 45; i++) write(root, `${w}/sources/Filler ${i}.md`, `---\ntype: source\ntitle: Filler ${i}\npublished: 2025-01\n---\n# Filler ${i}\n\n## My take\n\n_None yet._\n\nresearch research research.\n`);
  write(root, `${w}/positions/text-only-position.md`, `---\ntype: position\ntitle: Text only position\nstatus: active\ncurrent_since: 2026-01-01\n---\n# Text only position\n\n## Claim\n\nresearch research research matters.\n`);
  write(root, `${w}/notes/HAI Villages.md`, `---\ntype: note\ntitle: HAI Villages\ncreated: 2026-08-01\n---\n# HAI Villages\n\nx\n`);
  write(root, `${w}/concepts/rare-widget.md`, `---\ntype: concept\ntitle: Rare widget\nupdated: 2026-01-01\n---\n# Rare widget\n\n## Summary\n\nA widget.\n`);
  write(root, `artifact/Widget notes.md`, `# Widget notes\n\nnothing\n`);
  write(root, `artifact/Many 2026-10-01.md`, `# Other\n\nwidget widget widget widget widget\n`);
  write(root, `artifact/Few.md`, `# Other\n\nwidget widget\n`);
  return root;
}

test("text-only positions never become current views", () => {
  const root = rankFixture();
  const r = buildContext(root, "research widget");
    assert.ok(!r.pages.some((p) => p.id === "positions/text-only-position"));
  assert.ok(r.pages.some((p) => p.id === "concepts/rare-widget"));
});

test("a strong match keeps word matches of the same token", () => {
  const root = rankFixture();
  const r = buildContext(root, "my HAI");
  const ids = r.pages.map((p) => p.id);
  assert.ok(ids.includes("positions/hai-thesis"));
  assert.ok(ids.includes("notes/HAI Villages"));
  assert.equal(r.terms[0].pages[0], "positions/hai-thesis");
});

test("pages reached by more distinct terms come first within a group", () => {
  const root = rankFixture();
  write(root, "wiki/main/notes/Both.md", "---\ntype: note\ntitle: Both\ncreated: 2020-01-01\n---\n# Both\n\n[[Rare widget]] and [[Digital provenance]].\n");
  const r = buildContext(root, "rare widget digital provenance");
  const notes = r.pages.filter((p) => p.group === "words" && p.type === "notes");
  assert.equal(notes[0].id, "notes/Both");
});

test("relative cut drops pages below 30% of the group's top relevance", () => {
  const root = rankFixture();
  const r = buildContext(root, "rare widget digital provenance");
  const scores = r.pages.filter((p) => p.group === "terms").map((p) => p.score);
  assert.ok(Math.min(...scores) >= Math.max(...scores) * 0.3);
});

test("artifact files stay out by name and by mentions", () => {
  const root = rankFixture();
  for (const prompt of ["widget", "Widget notes"]) {
    const pages = buildContext(root, prompt).pages;
    assert.deepEqual(pages.filter((p) => !p.path.startsWith("wiki/main/")), []);
  }
});

test("missing or unknown dates show undated", () => {
  const root = rankFixture();
  write(root, "wiki/main/notes/Odd.md", "---\ntype: note\ntitle: Odd\ncreated: unknown\n---\n# Odd\n\n[[Rare widget]]\n");
  const r = buildContext(root, "rare widget");
  assert.equal(r.pages.find((p) => p.id === "notes/Odd").since, "undated");
});

test("no term is dropped for frequency", () => {
  const root = rankFixture();
  const r = buildContext(root, "research widget");
  assert.ok(r.terms.some((t) => t.text === "research"));
  const hai = buildContext(root, "my HAI");
  assert.ok(hai.pages.length > 0);
});

test("word match in a node page name outranks one in a source name", () => {
  const root = rankFixture();
  write(root, "wiki/main/sources/Gadget Meeting.md", "---\ntype: source\ntitle: Gadget Meeting\npublished: 2026-01-01\n---\n# Gadget Meeting\n\n## My take\n\n_None yet._\n");
  write(root, "wiki/main/concepts/gadget-theory.md", "---\ntype: concept\ntitle: Gadget theory\nupdated: 2026-01-01\n---\n# Gadget theory\n\n## Summary\n\nx\n");
  const r = buildContext(root, "gadget");
  const node = r.pages.find((p) => p.id === "concepts/gadget-theory");
  const src = r.pages.find((p) => p.id === "sources/Gadget Meeting");
  assert.ok(node && (!src || node.score > src.score));
});

test("phrase containment matches a 2-4 word run inside a longer name", () => {
  const root = rankFixture();
  write(root, "wiki/main/projects/pseudo.md", "---\ntype: project\ntitle: Pseudo\naliases: [Model Gizmo Research]\nupdated: 2026-01-01\n---\n# Pseudo\n\n## Summary\n\nx\n");
  const r = buildContext(root, "my gizmo research plans");
  assert.ok(r.terms.some((t) => t.text === "gizmo research" && t.pages.includes("projects/pseudo")));
});

test("new word-only stopwords are ignored as word terms", () => {
  const root = rankFixture();
  write(root, "wiki/main/sources/Weekly Sync.md", "---\ntype: source\ntitle: Weekly Sync\npublished: 2026-01-01\n---\n# Weekly Sync\n\n## My take\n\n_None yet._\n");
  assert.equal(runCli(["sync"], root), "");
});

test("a position linked only from a source seed is not a current view", () => {
  const root = rankFixture();
  write(root, "wiki/main/sources/Zorp Walkthrough.md", "---\ntype: source\ntitle: Zorp Walkthrough\npublished: 2026-01-01\n---\n# Zorp Walkthrough\n\n## My take\n\n_None yet._\n\n[[Linked Position]]\n");
  write(root, "wiki/main/positions/linked-position.md", "---\ntype: position\ntitle: Linked Position\nstatus: active\ncurrent_since: 2026-01-01\n---\n# Linked Position\n\n## Claim\n\nx\n");
  const r = buildContext(root, "zorp");
  assert.ok(!r.pages.some((p) => p.id === "positions/linked-position"));
});

test("overlap line appears with two terms", () => {
  const root = rankFixture();
  const joined = renderLong(buildContext(root, "provenance tiers HAI"));
  assert.match(joined, /\nOverlap: /);
  const none = renderLong(buildContext(root, "rare widget digital provenance"));
  assert.match(none, /Overlap: /);
});

function topicFixture() {
  const root = rankFixture();
  const w = "wiki/main";
  write(root, `${w}/projects/pseudo-gizmo.md`, "---\ntype: project\ntitle: Pseudo gizmo\naliases: [Model Gizmo Research]\nupdated: 2026-01-01\n---\n# Pseudo gizmo\n\n## Summary\n\nx\n");
  for (let i = 0; i < 9; i++) write(root, `${w}/concepts/gizmo-idea-${i}.md`, `---\ntype: concept\ntitle: Gizmo idea ${i}\nupdated: 2026-01-01\n---\n# Gizmo idea ${i}\n\n## Summary\n\nx\n\n[[Pseudo gizmo]]\n`);
  for (let i = 0; i < 9; i++) write(root, `${w}/concepts/hai-idea-${i}.md`, `---\ntype: concept\ntitle: HAI idea ${i}\nupdated: 2026-01-01\n---\n# HAI idea ${i}\n\n## Summary\n\nx\n`);
  return root;
}

test("a phrase and the words inside it form one topic named by the phrase", () => {
  const root = topicFixture();
  const r = buildContext(root, "my gizmo research and HAI");
  const names = r.topics.map((t) => t.name);
  assert.deepEqual(names.sort(), ["HAI", "gizmo research"]);
  const phrase = r.topics.find((t) => t.name === "gizmo research");
  assert.ok(phrase.terms.includes("gizmo") && phrase.terms.includes("research"));
});

test("overlap counts topics, not terms, and ignores pages reached only by a weak word", () => {
  const root = topicFixture();
  const text = renderLong(buildContext(root, "my gizmo research and HAI"));
  assert.match(text, /Overlap: no page connects "(gizmo research|HAI)" and "(gizmo research|HAI)" yet\./);
  assert.ok(!/Filler \d/.test(text), "weak 'research' text hits fall below the cut");
  assert.match(text, /\nTopic: /);
});

test("pages connecting two topics are listed first with both topics", () => {
  const root = topicFixture();
  write(root, "wiki/main/notes/Bridge.md", "---\ntype: note\ntitle: Bridge\ncreated: 2026-02-02\n---\n# Bridge\n\n[[Pseudo gizmo]] and [[HAI thesis]].\n");
  const r = buildContext(root, "my gizmo research and HAI");
  assert.equal(r.layout.connecting[0], "notes/Bridge");
  const text = renderLong(r);
  assert.ok(text.indexOf("Pages connecting topics:") < text.indexOf("Current views"));
  assert.match(text, /Overlap: \d+ page\(s\) connect/);
});

test("per-topic caps: one topic 8, two topics 5 each, and a page appears once", () => {
  const root = topicFixture();
  const one = buildContext(root, "gizmo");
  assert.ok(one.layout.blocks[0].terms.length <= 8 && one.layout.blocks[0].terms.length > 5);
  const two = buildContext(root, "gizmo and HAI");
  for (const b of two.layout.blocks) assert.ok(b.terms.length <= 5);
  const all = two.layout.blocks.flatMap((b) => [...b.terms, ...b.words, ...b.sources]);
  assert.equal(new Set(all).size, all.length);
});

test("a page whose own name matches outranks a one-hop neighbor of the same term", () => {
  const root = rankFixture();
  write(root, "wiki/main/notes/Zonk Layers.md", "---\ntype: note\ntitle: Zonk Layers\ncreated: 2026-01-01\n---\n# Zonk Layers\n\nx\n");
  write(root, "wiki/main/notes/Neighbor Note.md", "---\ntype: note\ntitle: Neighbor Note\ncreated: 2026-01-02\n---\n# Neighbor Note\n\n[[Zonk Layers]]\n");
  const r = buildContext(root, "zonk");
  const own = r.pages.find((p) => p.id === "notes/Zonk Layers");
  const hop = r.pages.find((p) => p.id === "notes/Neighbor Note");
  assert.ok(own && (!hop || own.score > hop.score));
});

test("common verbs are ignored as word terms", () => {
  const root = rankFixture();
  write(root, "wiki/main/notes/Knowing Things.md", "---\ntype: note\ntitle: Knowing Things\ncreated: 2026-01-01\n---\n# Knowing Things\n");
  assert.equal(runCli(["knowing comes going"], root), "");
});

test("inside a topic, a page passes the cut via any qualifying term's own top score", () => {
  const root = topicFixture();
  write(root, "wiki/main/concepts/gizmo-only.md", "---\ntype: concept\ntitle: Gizmo only\nupdated: 2026-01-01\n---\n# Gizmo only\n\n## Summary\n\nx\n");
  const r = buildContext(root, "my gizmo research");
  assert.equal(r.topics.length, 1);
  assert.ok(r.layout.members.some((m) => m.id === "concepts/gizmo-only"), "member via the word 'gizmo' (listing may be capped)");
  assert.ok(!r.layout.members.some((m) => /^sources\/Filler/.test(m.id)), "weak word 'research' gets no own cut");
});

test("a page reached only through a weak word of a topic is not a member, nor an overlap page", () => {
  const root = topicFixture();
  write(root, "wiki/main/notes/HAI Research Note.md", "---\ntype: note\ntitle: HAI Research Note\ncreated: 2026-03-03\n---\n# HAI Research Note\n\nx\n");
  const r = buildContext(root, "my gizmo research and HAI");
  const member = r.layout.members.find((m) => m.id === "notes/HAI Research Note");
  assert.ok(member);
  assert.deepEqual(member.topics, ["HAI"]);
  assert.ok(!r.layout.connecting.includes("notes/HAI Research Note"));
  assert.match(renderLong(r), /Overlap: no page connects/);
});

test("drill-down: a +n more line points at --topic, which lists the topic's members with larger caps", () => {
  const root = topicFixture();
  const prompt = "gizmo and HAI";
  const text = renderLong(buildContext(root, prompt));
  assert.match(text, /\+\d+ more on "gizmo": node bin\/engram-context\.mjs --topic "gizmo" "gizmo and HAI"/);
  const drill = runCli(["--topic", "gizmo", prompt], root);
  assert.equal((drill.match(/^- wiki\/main\/concepts\/gizmo-idea-/gm) ?? []).length, 9);
  assert.ok(!/HAI idea/.test(drill));
  assert.ok(!/Agent drafts/.test(drill));
  assert.ok(!/more on/.test(drill));
  assert.equal(runCli(["--topic", "nonexistent", prompt], root), "");
});

test("with no name-matched term, nothing is printed even if text matches exist", () => {
  const root = rankFixture();
  // "latency" appears 3 times in Mentions Text but names nothing.
  assert.equal(runCli(["latency"], root), "");
  assert.equal(runCli(["--json", "latency"], root), "");
  assert.equal(runCli(["--hook"], root, () => JSON.stringify({ prompt: "who made this model and what was it trained on" })), "");
  // once a name-matched term exists, text-only terms may still add pages
  const r = buildContext(root, "latency and provenance tiers");
  assert.ok(r.pages.some((p) => p.id === "sources/Mentions Text"));
});

test("n-grams never cross line or sentence boundaries", () => {
  const root = topicFixture();
  const r = buildContext(root, "help with the HAI project.\n\nTask: provenance tiers");
  assert.deepEqual(r.topics.map((t) => t.name).sort(), ["HAI", "provenance tiers"]);
  assert.ok(!r.terms.some((t) => /\n/.test(t.text) || /\./.test(t.text)));
});

test("path, ID and code-like chunks add no terms", () => {
  const root = topicFixture();
  const plain = buildContext(root, "my HAI");
  const noisy = buildContext(root, "my HAI /work/x/Library/notes local_abc123 deadbeef12 a=b foo@bar.com");
  assert.deepEqual(noisy.terms.map((t) => t.text), plain.terms.map((t) => t.text));
});

test("at most 3 topics are kept, highest weight first", () => {
  const root = topicFixture();
  write(root, "wiki/main/concepts/alpha-thing.md", "---\ntype: concept\ntitle: Alpha thing\nupdated: 2026-01-01\n---\n# Alpha thing\n\n## Summary\n\nx\n");
  write(root, "wiki/main/concepts/beta-thing.md", "---\ntype: concept\ntitle: Beta thing\nupdated: 2026-01-01\n---\n# Beta thing\n\n## Summary\n\nx\n");
  const r = buildContext(root, "alpha beta gizmo HAI");
  assert.ok(r.topics.length <= 3);
});

test("short block: layout, caps and 3,000 character limit", () => {
  const root = topicFixture();
  for (let i = 9; i < 24; i++) write(root, `wiki/main/concepts/gizmo-idea-${i}.md`, `---\ntype: concept\ntitle: Gizmo idea ${i}\nupdated: 2026-01-01\n---\n# Gizmo idea ${i}\n\n## Summary\n\nx\n\n[[Pseudo gizmo]]\n`);
  const text = renderContext(buildContext(root, "gizmo and HAI"));
  const lines = text.split("\n");
  assert.match(lines[0], /^Engram context for this prompt \(from wiki\/main\)\. Read these before answering/);
  assert.match(lines[1], /^Matched: /);
  assert.ok(text.length <= 3000);
  const read = lines.slice(lines.indexOf("Read first:") + 1).filter((l) => l.startsWith("- wiki/"));
  assert.ok(read.length <= 10 && read.length > 0);
  assert.match(text, /More: .*--topic "gizmo" \(\+\d+\)/);
  assert.match(text, /node bin\/engram-context\.mjs --topic "<topic>" "<prompt>"/);
  assert.match(text, /No page connects "(gizmo|HAI)" and "(gizmo|HAI)" yet\.|Connects both:/);
  assert.ok(!/Topic:|Term entries/.test(text));
});

test("short block: current views max 3, one earlier view, proposed kept, no agent drafts line", () => {
  const root = topicFixture();
  const text = renderContext(buildContext(root, "provenance tiers HAI"));
  assert.ok((text.match(/^    earlier view/gm) ?? []).length <= 1 * 3);
  assert.ok(!/Agent drafts|artifact\//.test(text));
});

// ---------- strict mode ----------

function strictFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engram-strict-"));
  const w = "wiki/main";
  const fm = (type, title, extra = "") => `---\ntype: ${type}\ntitle: ${title}\n${extra}updated: 2026-01-01\n---\n# ${title}\n\n`;
  write(root, `${w}/concepts/widget-engine.md`, fm("concept", "Widget engine", "aliases: [WEN]\n") + "## Summary\n\nAn engine. sprocket sprocket sprocket.\n\n[[Sprocket gears]]\n");
  write(root, `${w}/concepts/sprocket-gears.md`, fm("concept", "Sprocket gears") + "## Summary\n\nsprocket sprocket sprocket sprocket.\n");
  write(root, `${w}/concepts/sprocket-oil.md`, fm("concept", "Sprocket oil") + "## Summary\n\nsprocket oil.\n");
  write(root, `${w}/concepts/gadget-lore.md`, fm("concept", "Gadget lore") + "## Summary\n\nx\n");
  write(root, `${w}/sources/Zing Memo.md`, fm("source", "Zing Memo", "published: 2026-01-01\n") + "## My take\n\n_None yet._\n");
  write(root, `${w}/sources/Gadget Talk.md`, fm("source", "Gadget Talk", "published: 2026-01-02\n") + "## My take\n\n_None yet._\n\n" + "gadget gadget gadget gadget gadget gadget.\n");
  for (let i = 0; i < 12; i++) write(root, `${w}/notes/Misc ${i}.md`, fm("note", `Misc ${i}`, "created: 2026-02-01\n") + "gadget gadget. nothing here.\n");
  return root;
}

test("strict: terms come only from whole names; a note or source counts when its whole name is distinctive", () => {
  const root = strictFixture();
  const r = buildStrict(root, "my widget engines");
  assert.ok(r.terms.some((t) => t.text === "widget engines" && t.pages.includes("concepts/widget-engine")), "plural variant of the last word");
  assert.ok(buildStrict(root, "WEN").terms.some((t) => t.pages.includes("concepts/widget-engine")), "alias");
  assert.deepEqual(buildStrict(root, "zing").terms, [], "one word of a source name is not its name");
  assert.deepEqual(buildStrict(root, "zing memo").terms.map((t) => t.pages), [["sources/Zing Memo"]], "a source named in full is a term");
  const word = buildStrict(root, "engine");
  assert.ok(word.pages.every((p) => p.provisional), "a bare word in a name is never a strict match; it can only be a provisional alias candidate");
});

test("strict is the default; --loose keeps the old matching", () => {
  const root = strictFixture();
  assert.ok(buildStrict(root, "zing", { loose: true }).pages.some((p) => p.id === "sources/Zing Memo"));
  assert.equal(buildStrict(root, "zing").pages.length, 0);
});

test("strict alias check: picks one concentrated word, with candidates ordered by mentions", () => {
  const root = strictFixture();
  const r = buildStrict(root, "tell me about the sprocket in the widget engine");
  assert.equal(r.aliasCheck.word, "sprocket");
  assert.ok(r.aliasCheck.concentration >= 0.5);
  assert.deepEqual(r.aliasCheck.candidates, ["concepts/sprocket-gears", "concepts/sprocket-oil"]);
  const text = renderContext(r);
  assert.match(text, /Alias check: "sprocket" is not a concept name or alias yet\. Ask the user: add "sprocket" to the aliases of concepts\/sprocket-gears \(or concepts\/sprocket-oil\)\?/);
  assert.ok(text.indexOf("Matched:") < text.indexOf("Alias check:"));
});

test("strict alias check: provisional reach is marked and weak words are not offered", () => {
  const root = strictFixture();
  const r = buildStrict(root, "sprocket");
  const row = r.pages.find((p) => p.id === "concepts/sprocket-gears");
  assert.ok(row && row.provisional === true);
  assert.match(renderContext(r), /sprocket-gears\.md.*\(provisional: "sprocket" is not an alias yet\)/);
  // "gadget" is spread across notes and sources, so concentration stays below 0.5
  const g = buildStrict(root, "my gadget lore and gadget");
  assert.equal(g.aliasCheck, null);
});

test("strict --json adds aliasCheck; non-strict does not", () => {
  const root = strictFixture();
  const strict = JSON.parse(runStrict(["--json", "sprocket"], root));
  assert.equal(strict.aliasCheck.word, "sprocket");
  assert.ok(Array.isArray(strict.aliasCheck.candidates));
  const plain = JSON.parse(runStrict(["--loose", "--json", "gadget lore"], root));
  assert.ok(!("aliasCheck" in plain));
});

test("declined_aliases: a declined word is not offered; the next eligible word may be", () => {
  const root = strictFixture();
  const decline = (name, title, line) => {
    const file = path.join(root, `wiki/main/concepts/${name}.md`);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(`title: ${title}\n`, `title: ${title}\n${line}`));
  };
  decline("sprocket-oil", "Sprocket oil", "declined_aliases:\n  - Sprocket\n");
  assert.deepEqual(buildStrict(root, "sprocket").aliasCheck?.candidates, ["concepts/sprocket-gears"]);
  decline("sprocket-gears", "Sprocket gears", "declined_aliases: [sprocket]\n");
  assert.ok(!buildStrict(root, "sprocket").aliasCheck);
  assert.equal(buildStrict(root, "sprocket").pages.length, 0);
  write(root, "wiki/main/concepts/cog-wheel.md", "---\ntype: concept\ntitle: Cog wheel\nupdated: 2026-01-01\n---\n# Cog wheel\n\ncog cog cog.\n");
  assert.equal(buildStrict(root, "sprocket cog").aliasCheck.word, "cog");
});

test("hook mode prints nothing for non-user messages", () => {
  const root = strictFixture();
  for (const tag of ["cross-session-message", "agent-message", "task-notification", "side-sessions-event", "ci-monitor-event"]) {
    assert.equal(runStrict(["--hook"], root, () => JSON.stringify({ prompt: `  <${tag} from="x">widget engine</${tag}>` })), "", tag);
  }
  assert.match(runStrict(["--hook"], root, () => JSON.stringify({ prompt: "my widget engine" })), /widget-engine/);
});

test("reasons end every listed line in the short block and the long layout", () => {
  const root = strictFixture();
  write(root, "wiki/main/notes/Linked Note.md", "---\ntype: note\ntitle: Linked Note\ncreated: 2026-03-03\n---\n# Linked Note\n\n[[Widget engine]]\n");
  write(root, "wiki/main/sources/Mentions.md", "---\ntype: source\ntitle: Mentions\npublished: 2026-01-01\n---\n# Mentions\n\n## My take\n\n_None yet._\n\nwidget engine, widget engine, widget engine.\n");
  const r = buildStrict(root, "my widget engine");
  for (const text of [renderContext(r), renderLong(r)]) {
    assert.match(text, /widget-engine\.md.*\(you named "widget engine"\)/);
    assert.match(text, /Linked Note\.md.*\(through concepts\/widget-engine\)/);
  }
  assert.ok(r.pages.every((p) => typeof p.reason === "string"));
  assert.match(buildStrict(root, "my widget engine").pages.map((p) => p.reason).join("|"), /mentions "widget engine" \d+×|through/);
  assert.ok(renderContext(r).length <= 3000);
});

test("a page strongly about the term beats a page that is merely linked", () => {
  const root = strictFixture();
  write(root, "wiki/main/notes/Heavy.md", "---\ntype: note\ntitle: Heavy\ncreated: 2026-01-01\n---\n# Heavy\n\nwidget engine ".repeat(1) + "widget engine ".repeat(20) + "\n[[Widget engine]]\n");
  write(root, "wiki/main/notes/Light.md", "---\ntype: note\ntitle: Light\ncreated: 2026-01-01\n---\n# Light\n\n[[Widget engine]]\n");
  const r = buildStrict(root, "widget engine");
  const heavy = r.pages.find((p) => p.id === "notes/Heavy");
  const light = r.pages.find((p) => p.id === "notes/Light");
  assert.ok(heavy && (!light || heavy.score > light.score));
});

test("alias check needs concentration of 0.6 and a body document frequency of at most 30%", () => {
  const root = strictFixture();
  // 'sprocket' stays concentrated in a few pages, so it passes
  assert.equal(buildStrict(root, "sprocket").aliasCheck.word, "sprocket");
  // spread 'sprocket' over many unrelated pages: bdf rises above 30%
  for (let i = 0; i < 30; i++) write(root, `wiki/main/notes/Spread ${i}.md`, `---\ntype: note\ntitle: Spread ${i}\ncreated: 2026-01-01\n---\n# Spread ${i}\n\nsprocket here.\n`);
  assert.ok(!buildStrict(root, "sprocket").aliasCheck);
});

// ---------- new-term check ----------

test("new-term check: defined, quoted and compound candidates", () => {
  const root = strictFixture();
  assert.deepEqual(buildStrict(root, "what I call fizzle drift when it happens").newTermCheck, { term: "fizzle drift", kind: "defined" });
  assert.deepEqual(buildStrict(root, "let's call it Zork").newTermCheck, { term: "Zork", kind: "defined" });
  assert.deepEqual(buildStrict(root, "I keep thinking about 'judgment residue' in my work").newTermCheck, { term: "judgment residue", kind: "quoted" });
  assert.deepEqual(buildStrict(root, 'see “fizzle drift” here').newTermCheck, { term: "fizzle drift", kind: "quoted" });
  assert.deepEqual(buildStrict(root, "my cross-fade idea").newTermCheck, { term: "cross-fade", kind: "compound" });
  assert.ok(!buildStrict(root, "this isn't a quote, don't worry").newTermCheck);
});

test("new-term check: a compound used in more than 2 pages is not new", () => {
  const root = strictFixture();
  for (let i = 0; i < 3; i++) write(root, `wiki/main/notes/Fade ${i}.md`, `---\ntype: note\ntitle: Fade ${i}\ncreated: 2026-01-01\n---\n# Fade ${i}\n\ncross-fade used here.\n`);
  assert.ok(!buildStrict(root, "my cross-fade idea").newTermCheck);
});

test("new-term check: known names, aliases and declined terms are skipped", () => {
  const root = strictFixture();
  assert.ok(!buildStrict(root, 'the "widget engine" and "WEN"').newTermCheck);
  assert.ok(!buildStrict(root, 'the "widget engines"').newTermCheck);
  fs.appendFileSync(path.join(root, "wiki/main/log.md"), '\n## [2026-11-21] decline | new term "Fizzle Drift"\n');
  assert.ok(!buildStrict(root, 'the "fizzle drift"').newTermCheck);
  assert.deepEqual(buildStrict(root, 'the "other idea"').newTermCheck, { term: "other idea", kind: "quoted" });
});

test("new-term check: priority defined > quoted > compound, one per prompt", () => {
  const root = strictFixture();
  const both = buildStrict(root, 'a "quoted bit", my cross-fade, what I call fizzle drift');
  assert.equal(both.newTermCheck.kind, "defined");
  assert.equal(buildStrict(root, 'a "quoted bit" and my cross-fade').newTermCheck.kind, "quoted");
});

test("new-term check: a prompt with only a new term prints the intro and the question; --json carries it", () => {
  const root = strictFixture();
  const text = runStrict(["what I call fizzle drift"], root);
  const lines = text.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^Engram context for this prompt/);
  assert.equal(lines[1], 'New term check: "fizzle drift" is not in Engram yet. Ask the user: is "fizzle drift" a new idea of yours, worth a concept page?');
  const json = JSON.parse(runStrict(["--json", "what I call fizzle drift"], root));
  assert.deepEqual(json.newTermCheck, { term: "fizzle drift", kind: "defined" });
  assert.equal(runStrict(["--loose", "what I call fizzle drift"], root), "");
});

test("new-term check line follows Matched and the alias check", () => {
  const root = strictFixture();
  const text = renderContext(buildStrict(root, 'the sprocket in the widget engine and "fizzle drift"'));
  const lines = text.split("\n");
  assert.match(lines[1], /^Matched:/);
  assert.match(lines[2], /^Alias check:/);
  assert.match(lines[3], /^New term check:/);
});

test("mentions next to a hyphen do not count; cited pages beat pages that merely link", () => {
  const root = strictFixture();
  write(root, "wiki/main/notes/Hyphen Only.md", "---\ntype: note\ntitle: Hyphen Only\ncreated: 2026-01-01\n---\n# Hyphen Only\n\nWidget-engine-based. widget engine-x. x-widget engine.\n");
  write(root, "wiki/main/notes/Real Mentions.md", "---\ntype: note\ntitle: Real Mentions\ncreated: 2026-01-01\n---\n# Real Mentions\n\nWidget engine, widget engine, widget engine.\n");
  const r = buildStrict(root, "widget engine");
  assert.ok(!r.pages.some((p) => p.id === "notes/Hyphen Only"), "hyphen-adjacent mentions are not text reach");
  assert.ok(r.pages.some((p) => p.id === "notes/Real Mentions"));

  const dir = path.join(root, "wiki/main/concepts/widget-engine.md");
  fs.appendFileSync(dir, "\nCites [[Cited Note]].\n");
  write(root, "wiki/main/notes/Cited Note.md", "---\ntype: note\ntitle: Cited Note\ncreated: 2026-01-01\n---\n# Cited Note\n\nx\n");
  write(root, "wiki/main/notes/Linker Note.md", "---\ntype: note\ntitle: Linker Note\ncreated: 2026-01-01\n---\n# Linker Note\n\n[[Widget engine]]\n");
  const r2 = buildStrict(root, "widget engine");
  const cited = r2.pages.find((p) => p.id === "notes/Cited Note");
  const linker = r2.pages.find((p) => p.id === "notes/Linker Note");
  assert.ok(cited && linker && cited.score > linker.score);
});

test("system-reminder blocks are removed before matching; other non-user tags still print nothing", () => {
  const root = strictFixture();
  const hook = (prompt) => runStrict(["--hook"], root, () => JSON.stringify({ prompt }));
  const prefixed = hook("<system-reminder>widget engine sprocket</system-reminder>\nmy gizmo lore");
  assert.equal(prefixed, hook("my gizmo lore"));
  assert.ok(!/widget-engine/.test(hook("<system-reminder>widget engine</system-reminder>\nhello there")));
  assert.match(hook("<system-reminder>x</system-reminder>\nmy widget engine"), /Matched: widget engine/);
  assert.equal(hook("my widget engine <system-reminder>sprocket</system-reminder> ok"), hook("my widget engine  ok"));
  assert.ok(!/Alias check/.test(hook("my widget engine <system-reminder>sprocket</system-reminder> ok")));
  assert.equal(hook("<cross-session-message>widget engine</cross-session-message>"), "");
  assert.equal(hook("<system-reminder>a</system-reminder>\n<agent-message>widget engine</agent-message>"), "");
});

test("read first: term entries and your words come before sources; topics alternate one page at a time", () => {
  const root = strictFixture();
  write(root, "wiki/main/notes/Widget Note.md", "---\ntype: note\ntitle: Widget Note\ncreated: 2026-01-01\n---\n# Widget Note\n\n[[Widget engine]]\n");
  write(root, "wiki/main/sources/Widget Source.md", "---\ntype: source\ntitle: Widget Source\npublished: 2026-01-01\n---\n# Widget Source\n\n## My take\n\n_None yet._\n\n## What is in this source\n\n" + "widget engine ".repeat(30) + "\n");
  const r = buildStrict(root, "widget engine and gadget lore");
  const order = r.layout.readFirst;
  assert.ok(order.indexOf("sources/Widget Source") > order.indexOf("notes/Widget Note"));
  assert.ok(order.indexOf("sources/Widget Source") > order.indexOf("concepts/widget-engine"));
  const topicOf = (id) => r.pages.find((p) => p.id === id).topics[0];
  assert.notEqual(topicOf(order[0]), topicOf(order[1]), "first two slots go to different topics");
});

test("cited pages come before uncited ones, and the mention bonus is capped at 5", () => {
  const root = strictFixture();
  fs.appendFileSync(path.join(root, "wiki/main/concepts/widget-engine.md"), "\nCites [[Cited Note]].\n");
  write(root, "wiki/main/notes/Cited Note.md", "---\ntype: note\ntitle: Cited Note\ncreated: 2026-01-01\n---\n# Cited Note\n\nx\n");
  write(root, "wiki/main/notes/Linker Note.md", "---\ntype: note\ntitle: Linker Note\ncreated: 2026-01-01\n---\n# Linker Note\n\n[[Widget engine]] " + "widget engine ".repeat(5) + "\n");
  const r = buildStrict(root, "widget engine");
  const order = r.layout.readFirst;
  assert.ok(order.indexOf("notes/Cited Note") < order.indexOf("notes/Linker Note"), "cited first although the linker scores higher");
  const block = r.layout.blocks[0];
  assert.ok(block.words.indexOf("notes/Cited Note") < block.words.indexOf("notes/Linker Note"));
  write(root, "wiki/main/notes/Linker Five.md", "---\ntype: note\ntitle: Linker Five\ncreated: 2026-01-01\n---\n# Linker Five\n\n[[Widget engine]] " + "widget engine ".repeat(5) + "\n");
  write(root, "wiki/main/notes/Linker Fifty.md", "---\ntype: note\ntitle: Linker Fifty\ncreated: 2026-01-01\n---\n# Linker Fifty\n\n[[Widget engine]] " + "widget engine ".repeat(50) + "\n");
  const r2 = buildStrict(root, "widget engine");
  const five = r2.pages.find((p) => p.id === "notes/Linker Five");
  const fifty = r2.pages.find((p) => p.id === "notes/Linker Fifty");
  assert.equal(five.score, fifty.score);
});

test("read first follows the fixed tier order: concept, project, notes, takes, outside sources", () => {
  const root = strictFixture();
  const fmx = (type, title, extra = "") => `---\ntype: ${type}\ntitle: ${title}\n${extra}updated: 2026-01-01\n---\n# ${title}\n\n`;
  write(root, "wiki/main/projects/widget-project.md", fmx("project", "Widget project") + "[[Widget engine]]\n");
  write(root, "wiki/main/notes/Widget Thoughts.md", fmx("note", "Widget Thoughts", "created: 2026-01-01\n") + "[[Widget engine]]\n");
  write(root, "wiki/main/sources/Taken Widget.md", fmx("source", "Taken Widget", "published: 2026-01-01\n") + "## My take\n\n### 2026-01\n\nMine.\n\n## What is in this source\n\n" + "widget engine ".repeat(4) + "\n");
  write(root, "wiki/main/sources/Outside Widget.md", fmx("source", "Outside Widget", "published: 2026-01-01\n") + "## My take\n\n_None yet._\n\n## What is in this source\n\n" + "widget engine ".repeat(4) + "\n");
  const r = buildStrict(root, "widget engine");
  const order = r.layout.readFirst;
  const at = (id) => order.indexOf(id);
  assert.ok(at("concepts/widget-engine") >= 0 && at("concepts/widget-engine") < at("projects/widget-project"));
  assert.ok(at("projects/widget-project") < at("notes/Widget Thoughts"));
  assert.ok(at("notes/Widget Thoughts") < at("sources/Taken Widget"));
  assert.ok(at("sources/Taken Widget") < at("sources/Outside Widget"));
});

test("title reach: a title holding the term as a whole word is reached, hyphen-adjacent is not", () => {
  const root = strictFixture();
  write(root, "wiki/main/notes/On the widget engine.md", "---\ntype: note\ntitle: On the widget engine\ncreated: 2026-01-01\n---\n# On the widget engine\n\nnothing\n");
  write(root, "wiki/main/notes/Widget-engine-based.md", "---\ntype: note\ntitle: Widget-engine-based\ncreated: 2026-01-01\n---\n# Widget-engine-based\n\nnothing\n");
  write(root, "wiki/main/notes/Unrelated Title.md", "---\ntype: note\ntitle: Unrelated Title\ncreated: 2026-01-01\n---\n# Unrelated Title\n\nnothing\n");
  const r = buildStrict(root, "widget engine");
  const hit = r.pages.find((p) => p.id === "notes/On the widget engine");
  assert.ok(hit);
  assert.match(hit.reason, /^title has "widget engine"$/);
  assert.ok(!r.pages.some((p) => p.id === "notes/Widget-engine-based" || p.id === "notes/Unrelated Title"));
  assert.equal(buildStrict(root, "the widget").terms.length, 0, "title reach never creates a term");
});

test("summaries cut at a word boundary, ending at a sentence end in the last third", () => {
  const long = "Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega.";
  const cut = flat(long, 60);
  assert.ok(cut.endsWith("…"));
  for (const word of cut.replace(/…$/, "").split(" ")) assert.ok(long.split(/\s+/).map((w) => w.replace(/\.$/, "")).includes(word), `whole word: ${word}`);
  assert.ok(cut.length <= 60);
  const sentence = "First sentence ends here. Second sentence goes on and on and on forever and ever without stopping.";
  assert.equal(flat(sentence, 36), "First sentence ends here.");
  assert.equal(flat("Short.", 36), "Short.");
});

test("tier 2 includes concepts linked from a named position's current-view sections, not its Thread", () => {
  const root = strictFixture();
  const fmx = (type, title, extra = "") => `---\ntype: ${type}\ntitle: ${title}\n${extra}updated: 2026-01-01\n---\n# ${title}\n\n`;
  write(root, "wiki/main/positions/gear-thesis.md", fmx("position", "Gear thesis", "status: active\ncurrent_since: 2026-01-01\naliases: [GT]\n") + "## Claim\n\nGears matter. See [[Claim Concept]].\n\n## Supported by\n\n- [[Supported Concept]]\n\n## Thread\n\n- **2026-01-01:** created, see [[Thread Concept]].\n\n## Related concepts\n\n- [[Related Concept]]\n");
  for (const name of ["Claim Concept", "Supported Concept", "Thread Concept", "Related Concept"]) write(root, `wiki/main/concepts/${name.toLowerCase().replace(" ", "-")}.md`, fmx("concept", name) + "## Summary\n\nx\n\n[[Gear thesis]]\n");
  write(root, "wiki/main/projects/gear-project.md", fmx("project", "Gear project") + "[[Claim Concept]] [[Gear thesis]]\n");
  write(root, "wiki/main/projects/loose-project.md", fmx("project", "Loose project") + "[[Gear thesis]]\n");
  write(root, "wiki/main/notes/Gear Note.md", "---\ntype: note\ntitle: Gear Note\ncreated: 2025-01-01\n---\n# Gear Note\n\n[[Gear thesis]]\n");
  write(root, "wiki/main/questions/gear-question.md", fmx("question", "Gear question") + "[[Gear thesis]]\n");
  write(root, "wiki/main/sources/Outside Gear.md", fmx("source", "Outside Gear", "published: 2026-01-01\n") + "## My take\n\n_None yet._\n\n## What is in this source\n\n" + "GT ".repeat(4) + "\n");
  const r = buildStrict(root, "my GT");
  const order = r.layout.readFirst;
  const at = (id) => order.indexOf(id);
  assert.ok(at("concepts/claim-concept") >= 0 && at("concepts/supported-concept") >= 0, "claim and supported concepts are tier 2");
  assert.ok(at("concepts/claim-concept") < at("projects/gear-project"));
  assert.ok(at("projects/gear-project") < at("notes/Gear Note"));
  assert.ok(at("notes/Gear Note") >= 0 && at("questions/gear-question") >= 0, "questions share tier 4");
  const rank = (id) => (at(id) < 0 ? 99 : at(id));
  assert.ok(rank("concepts/thread-concept") > rank("sources/Outside Gear") && rank("concepts/related-concept") > rank("sources/Outside Gear"), "thread and related concepts go after the sources");
  assert.ok(rank("projects/loose-project") > rank("sources/Outside Gear"), "a project not tied to a tier-2 concept goes after the sources");
});

test("a page reached from a position only through its Thread links goes to the late tier", () => {
  const root = strictFixture();
  const fmx = (type, title, extra = "") => `---\ntype: ${type}\ntitle: ${title}\n${extra}updated: 2026-01-01\n---\n# ${title}\n\n`;
  write(root, "wiki/main/positions/thread-thesis.md", fmx("position", "Thread thesis", "status: active\ncurrent_since: 2026-01-01\naliases: [TT]\n") + "## Claim\n\nClaim text. [[Body Note]]\n\n## Thread\n\n- **2026-01-01:** created, see [[Thread Only Note]] and [[Body Note]].\n");
  write(root, "wiki/main/notes/Body Note.md", fmx("note", "Body Note", "created: 2025-01-01\n") + "x\n");
  write(root, "wiki/main/notes/Thread Only Note.md", fmx("note", "Thread Only Note", "created: 2025-01-01\n") + "x\n");
  write(root, "wiki/main/sources/Outside TT.md", fmx("source", "Outside TT", "published: 2026-01-01\n") + "## My take\n\n_None yet._\n\n## What is in this source\n\n" + "TT ".repeat(4) + "\n");
  const r = buildStrict(root, "my TT");
  const order = r.layout.readFirst;
  const at = (id) => (order.indexOf(id) < 0 ? 99 : order.indexOf(id));
  assert.ok(at("notes/Body Note") < at("sources/Outside TT"), "linked from the Claim section: normal tier 4");
  assert.ok(at("notes/Thread Only Note") > at("sources/Outside TT"), "linked only from the Thread: late tier");
});

test("the user's own chain: a note linked from a cited note joins tier 4 after cited and before uncited pages", () => {
  const root = strictFixture();
  const fm = (title) => `---\ntype: note\ntitle: ${title}\ncreated: 2026-01-01\n---\n# ${title}\n\n`;
  fs.appendFileSync(path.join(root, "wiki/main/concepts/widget-engine.md"), "\nCites [[Cited Note]].\n");
  write(root, "wiki/main/notes/Cited Note.md", fm("Cited Note") + "[[Chain Note]]\n");
  write(root, "wiki/main/notes/Chain Note.md", fm("Chain Note") + "plain\n");
  write(root, "wiki/main/notes/Plain Note.md", fm("Plain Note") + "[[Widget engine]] [[Far Note]]\n");
  write(root, "wiki/main/notes/Far Note.md", fm("Far Note") + "plain\n");
  const r = buildStrict(root, "widget engine");
  const order = r.layout.readFirst;
  const at = (id) => (order.indexOf(id) < 0 ? 99 : order.indexOf(id));
  assert.ok(at("notes/Cited Note") < at("notes/Chain Note"));
  assert.ok(at("notes/Chain Note") < at("notes/Plain Note"));
  assert.match(r.pages.find((p) => p.id === "notes/Chain Note").reason, /^through notes\/Cited Note$/);
  assert.ok(!r.pages.some((p) => p.id === "notes/Far Note"), "only one extra hop, only from cited user pages");
});

test("for a position, only Claim, Current view, Supported by and Open questions links are current", () => {
  const root = strictFixture();
  const fmx = (type, title, extra = "") => `---\ntype: ${type}\ntitle: ${title}\n${extra}updated: 2026-01-01\n---\n# ${title}\n\n`;
  write(root, "wiki/main/positions/frame-thesis.md", fmx("position", "Frame thesis", "status: active\ncurrent_since: 2026-01-01\naliases: [FT]\nrelated:\n  - \"[[Front Note]]\"\n") + "## Claim\n\nx\n\n## Open questions\n\n- [[Open Note]]\n\n## Related concepts\n\n- [[Related Note]]\n");
  for (const n of ["Front Note", "Open Note", "Related Note"]) write(root, `wiki/main/notes/${n}.md`, fmx("note", n, "created: 2025-01-01\n") + "x\n");
  write(root, "wiki/main/sources/Outside FT.md", fmx("source", "Outside FT", "published: 2026-01-01\n") + "## My take\n\n_None yet._\n\n## What is in this source\n\n" + "FT ".repeat(4) + "\n");
  const r = buildStrict(root, "my FT");
  const order = r.layout.readFirst;
  const at = (id) => (order.indexOf(id) < 0 ? 99 : order.indexOf(id));
  assert.ok(at("notes/Open Note") < at("sources/Outside FT"), "Open questions link is current");
  assert.ok(at("notes/Front Note") > at("sources/Outside FT"), "frontmatter-only link goes late");
  assert.ok(at("notes/Related Note") > at("sources/Outside FT"), "Related concepts link goes late");
});

test("session-started messages: only the Task text is used, with no alias or new-term check", () => {
  const root = strictFixture();
  const wrapper = (task) => `Background (from the session that started this one): testing.\n\nTask:\n${task}\n\nShared notes folder for this group of sessions: /x/y. Leave hand-over notes there.`;
  const hook = (prompt) => runStrict(["--hook"], root, () => JSON.stringify({ prompt }));
  const text = hook(wrapper("my widget engine and the sprocket"));
  assert.match(text, /Matched: widget engine/);
  assert.ok(!/Alias check|New term check/.test(text));
  assert.ok(!/sprocket-gears/.test(text.split("\n").filter((l) => /\(provisional/.test(l)).join("\n")), "no provisional reach");
  assert.equal(hook(wrapper("my widget engine")), hook("my widget engine").replace(/\nNew term check:.*/, ""));
  assert.ok(!/hand-over|Shared notes/.test(hook(wrapper("my widget engine"))));
  const plain = hook('my widget engine and "hand-over"');
  assert.match(plain, /New term check: "hand-over"/);
  // text before the Task line and after "Shared notes folder" never reaches matching
  const started = hook(`Background (from the session that started this one): gadget lore.\n\nTask: my widget engine\nShared notes folder: gadget lore`);
  assert.ok(!/gadget-lore/.test(started.split("\nOther concepts in Engram")[0]));
  assert.ok(!/Matched:.*gadget/.test(started));
});

// ---------- since this view / user's own words ----------

function sinceFixture() {
  const root = strictFixture();
  const fmx = (type, title, extra = "") => `---\ntype: ${type}\ntitle: ${title}\n${extra}updated: 2026-01-01\n---\n# ${title}\n\n`;
  write(root, "wiki/main/positions/since-thesis.md", fmx("position", "Since thesis", "status: active\ncurrent_since: 2026-11-10\naliases: [ST]\n") + "## Claim\n\nA claim about [[Since Concept]].\n");
  write(root, "wiki/main/concepts/since-concept.md", fmx("concept", "Since Concept") + "## Summary\n\nx\n");
  const take = (title, stamp, extra = "") => write(root, `wiki/main/sources/${title}.md`, fmx("source", title, "published: 2025-01-01\n" + extra) + `## My take\n\n### ${stamp}\n\nWords.\n\n## What's in this source\n\n[[Since Concept]]\n`);
  take("Take Day Later", "2026-11-22");
  take("Take Same Month", "2026-11");
  take("Take Too Old", "2026-10");
  write(root, "wiki/main/notes/Note Same Day.md", fmx("note", "Note Same Day", "created: 2026-11-10\n") + "[[Since thesis]]\n");
  write(root, "wiki/main/notes/Note Next Month.md", fmx("note", "Note Next Month", "created: 2026-12-03\n") + "[[Since Concept]]\n");
  write(root, "wiki/main/sources/Own Article.md", fmx("source", "Own Article", "author: user\npublished: 2026-11-15\n") + "## My take\n\n_None yet._\n\n## What's in this source\n\n[[Since thesis]]\n");
  return root;
}

test("since this view: dated lines, newest first, newer marker and warning, month precision, cap of 4", () => {
  const root = sinceFixture();
  const text = renderContext(buildStrict(root, "my ST"));
  const lines = text.split("\n").filter((l) => /^    (newer than|since) this view/.test(l));
  assert.equal(lines.length, 4, "at most 4 per view");
  assert.match(lines[0], /^    newer than this view \(2026-12-03\): wiki\/main\/notes\/Note Next Month\.md \(your note\)$/);
  assert.match(lines[1], /^    newer than this view \(2026-11-22\): wiki\/main\/sources\/Take Day Later\.md \(your take\)$/);
  assert.match(lines[2], /^    newer than this view \(2026-11-15\): wiki\/main\/sources\/Own Article\.md \(your article\)$/);
  assert.match(lines[3], /^    since this view \((2026-11-10|2026-11)\): /);
  assert.match(text, /    Newer words exist: check whether this view still holds; if they differ, tell the user\./);
  assert.ok(!/Take Too Old/.test(text.split("Read first:")[0]), "before the view: not listed");
});

test("since this view: month-precision takes count by month; no warning without newer words; pages are not repeated in Read first", () => {
  const root = sinceFixture();
  for (const f of ["Take Day Later", "Own Article"]) fs.rmSync(path.join(root, `wiki/main/sources/${f}.md`));
  fs.rmSync(path.join(root, "wiki/main/notes/Note Next Month.md"));
  const text = renderContext(buildStrict(root, "my ST"));
  assert.match(text, /^    since this view \(2026-11\): wiki\/main\/sources\/Take Same Month\.md \(your take\)$/m);
  assert.match(text, /^    since this view \(2026-11-10\): wiki\/main\/notes\/Note Same Day\.md \(your note\)$/m);
  assert.ok(!/Newer words exist/.test(text));
  const read = text.split("Read first:")[1] ?? "";
  assert.ok(!/Take Same Month|Note Same Day/.test(read));
});

test("since this view: at most 6 lines across all views", () => {
  const root = sinceFixture();
  const fmx = (type, title, extra = "") => `---\ntype: ${type}\ntitle: ${title}\n${extra}updated: 2026-01-01\n---\n# ${title}\n\n`;
  write(root, "wiki/main/positions/second-thesis.md", fmx("position", "Second thesis", "status: active\ncurrent_since: 2026-11-01\naliases: [SX]\n") + "## Claim\n\nx [[Since Concept]]\n");
  for (let i = 0; i < 5; i++) write(root, `wiki/main/notes/Extra ${i}.md`, fmx("note", `Extra ${i}`, "created: 2026-11-2" + i + "\n") + "[[Since Concept]]\n");
  const text = renderContext(buildStrict(root, "ST and SX"));
  assert.ok((text.match(/^    (newer than|since) this view/gm) ?? []).length <= 6);
});

test("tier 4 is the user's own words: takes sit with notes; cited-first applies to notes only", () => {
  const root = strictFixture();
  const fm = (type, title, extra) => `---\ntype: ${type}\ntitle: ${title}\n${extra}updated: 2026-01-01\n---\n# ${title}\n\n`;
  fs.appendFileSync(path.join(root, "wiki/main/concepts/widget-engine.md"), "\nCites [[Cited Take]] and [[Cited Note]].\n");
  write(root, "wiki/main/sources/Cited Take.md", fm("source", "Cited Take", "published: 2020-01-01\n") + "## My take\n\n### 2026-01\n\nMine.\n\n## What's in this source\n\nx\n");
  write(root, "wiki/main/notes/Cited Note.md", fm("note", "Cited Note", "created: 2025-01-01\n") + "x\n");
  write(root, "wiki/main/notes/Busy Note.md", fm("note", "Busy Note", "created: 2025-01-01\n") + "[[Widget engine]] " + "widget engine ".repeat(5) + "\n");
  write(root, "wiki/main/sources/Outside Widget.md", fm("source", "Outside Widget", "published: 2020-01-01\n") + "## My take\n\n_None yet._\n\n## What's in this source\n\n" + "widget engine ".repeat(4) + "\n");
  const order = buildStrict(root, "widget engine").layout.readFirst;
  const at = (id) => (order.indexOf(id) < 0 ? 99 : order.indexOf(id));
  assert.ok(at("notes/Cited Note") < at("notes/Busy Note"), "cited note first");
  assert.ok(at("notes/Busy Note") < at("sources/Cited Take"), "a cited take gets no cited-first lift over a higher-scoring note");
  assert.ok(at("sources/Cited Take") < at("sources/Outside Widget"), "takes are tier 4, before outside sources");
});

// ---------- layers: names of the user's own pages, topic budget, paste wrappers, concept map ----------

function layersFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engram-layers-"));
  const w = "wiki/main";
  const fm = (type, title, extra = "") => `---\ntype: ${type}\ntitle: ${title}\n${extra}updated: 2026-01-01\n---\n# ${title}\n\n`;
  write(root, `${w}/positions/orchard-thesis.md`, fm("position", "Orchard thesis", "aliases: [ORC]\nstatus: active\ncurrent_since: 2026-03-01\n") + "## Claim\n\nTrees first. [[Grafting craft]]\n");
  for (const name of ["Grafting craft", "Root stock", "Pollen drift", "Canopy light", "Frost pocket", "Windbreak row", "Soil crumb"]) {
    write(root, `${w}/concepts/${name.toLowerCase().replace(/ /g, "-")}.md`, fm("concept", name) + `## Summary\n\nAbout ${name.toLowerCase()}.\n`);
  }
  write(root, `${w}/projects/world.md`, fm("project", "World") + "## Summary\n\nA project.\n");
  write(root, `${w}/notes/Technopoly.md`, fm("note", "Technopoly", "created: 2026-05-26\n") + "A reading note on the book.\n");
  write(root, `${w}/notes/Habit.md`, fm("note", "Habit", "created: 2026-05-01\n") + "habit.\n");
  write(root, `${w}/notes/Weekly Review.md`, fm("note", "Weekly Review", "created: 2026-05-02\n") + "x\n");
  write(root, `${w}/sources/Pruning Field Guide.md`, fm("source", "Pruning Field Guide", "published: 2026-01-05\n") + "## My take\n\n_None yet._\n");
  // filler: makes "world", "habit" and "weekly review" common words in this wiki, and "technopoly" rare
  for (let i = 0; i < 40; i++) write(root, `${w}/notes/Log ${i}.md`, fm("note", `Log ${i}`, "created: 2026-02-01\n") + `the world today. a habit. weekly review done. entry ${i}.\n`);
  return root;
}

test("layers: a note the user names in full is matched, ranked with the named concept, and says why", () => {
  const root = layersFixture();
  const r = buildStrict(root, "connect this to the book technopoly");
  assert.deepEqual(r.terms.map((t) => [t.text, t.pages]), [["technopoly", ["notes/Technopoly"]]]);
  const text = renderContext(r);
  assert.match(text, /Matched: technopoly/);
  assert.match(text, /- wiki\/main\/notes\/Technopoly\.md \(your note, 2026-05-26\) \(you named "technopoly"\)/);
  assert.match(buildStrict(root, "the pruning field guide says otherwise").terms[0].pages[0], /Pruning Field Guide/);
});

test("layers: a note name that is a common word or phrase in the wiki is not a term", () => {
  const root = layersFixture();
  assert.deepEqual(buildStrict(root, "I have a habit of doing this").terms, [], "one common word");
  assert.deepEqual(buildStrict(root, "after my weekly review").terms, [], "a common phrase");
  assert.deepEqual(buildStrict(root, "the log").terms, [], "short words never name a note");
});

test("layers: a concept or position name still wins the words a note name would share", () => {
  const root = layersFixture();
  write(root, "wiki/main/notes/Orchard Thesis Storyline.md", "---\ntype: note\ntitle: Orchard Thesis Storyline\ncreated: 2026-06-01\n---\n# Orchard Thesis Storyline\n\nx\n");
  const r = buildStrict(root, "my orchard thesis storyline");
  assert.ok(r.terms.some((t) => t.text === "orchard thesis" && t.pages.includes("positions/orchard-thesis")));
  assert.equal(renderContext(r).split("\n")[2], "Current views:");
});

test("layers: naming the same page many times is one topic and leaves room for the others", () => {
  const root = layersFixture();
  const r = buildStrict(root, "ORC and ORC and the orchard thesis again, ORC. Then grafting craft, root stock and pollen drift.");
  assert.equal(r.topics.length, 3, "a short prompt keeps three topics");
  assert.equal(r.topics.filter((t) => /orc/i.test(t.name)).length, 1, "the position is one topic however often it is named");
  assert.equal(r.terms.filter((t) => t.pages.includes("positions/orchard-thesis")).length, 4, "every mention keeps its own span");
  assert.equal(r.dropped.length, 1);
  assert.match(renderContext(r), new RegExp(`Also named, not opened: --topic "${r.dropped[0]}"$`, "m"));
  const opened = runStrict(["--topic", r.dropped[0], r.prompt], root);
  assert.match(opened, /concepts\//, "a topic that was cut can still be opened by name");
});

test("layers: a long prompt opens up to six topics, and a common word that is a page name stays out", () => {
  const root = layersFixture();
  const pad = " and then I kept thinking about how all of this fits together over the seasons,".repeat(30);
  const prompt = `Thinking out loud about the orchard thesis.${pad} grafting craft.${pad} root stock.${pad} pollen drift.${pad} canopy light.${pad} frost pocket.${pad} windbreak row. It is a different world now.`;
  const r = buildStrict(root, prompt);
  assert.equal(r.topics.length, 6);
  assert.ok(!r.topics.some((t) => t.name === "world"));
  assert.ok(r.dropped.includes("world"));
  assert.equal(r.readMax, 16);
  const text = renderContext(r);
  assert.ok(text.split("\nOther concepts in Engram")[0].length <= 4500);
  const short = buildStrict(root, "orchard thesis, grafting craft, root stock, pollen drift, canopy light");
  assert.equal(short.topics.length, 3);
  assert.equal(short.readMax, 10);
});

test("layers: paste wrappers are not the user's words, and term positions still fit the prompt", () => {
  const root = layersFixture();
  const prompt = `<pasted_content id="4789">\nmy thoughts on root stock\n</pasted_content id="4789">`;
  const out = runStrict(["--hook"], root, () => JSON.stringify({ prompt }));
  assert.match(out, /Matched: root stock/);
  assert.ok(!/New term check/.test(out), "the paste id is never offered as a new idea");
  const json = JSON.parse(runStrict(["--hook", "--json"], root, () => JSON.stringify({ prompt })));
  assert.equal(json.newTermCheck, null);
  for (const t of json.terms) assert.equal(prompt.slice(t.start, t.end), t.text);
  assert.equal(runStrict(["--hook"], root, () => JSON.stringify({ prompt: `<pasted_content id="12">\nnothing here\n</pasted_content id="12">` })), "");
});

test("layers: the concept map lists every concept no word named, once, and only beside real matches", () => {
  const root = layersFixture();
  const text = runStrict(["--hook"], root, () => JSON.stringify({ prompt: "what about root stock" }));
  const map = text.split("\n").filter((line) => line.startsWith("Other concepts in Engram"));
  assert.equal(map.length, 1);
  assert.equal(text.split("\n").at(-1), map[0], "the map is the last line");
  for (const name of ["grafting-craft", "pollen-drift", "canopy-light", "frost-pocket", "windbreak-row", "soil-crumb"]) assert.ok(map[0].includes(name), name);
  assert.ok(!map[0].includes("root-stock"), "a concept already sent is not repeated");
  assert.ok(!/orchard-thesis|Technopoly|world/.test(map[0]), "concepts only");
  assert.equal(runStrict(["--hook"], root, () => JSON.stringify({ prompt: "ok sounds good, go ahead and merge it" })), "", "no match, no map");
  assert.ok(!/Other concepts/.test(runStrict(["--no-checks", "what about root stock"], root)), "other projects get pages only");
  assert.ok(!/Other concepts/.test(runStrict(["--topic", "root stock", "what about root stock"], root)), "a drill-down has no map");
  const json = JSON.parse(runStrict(["--json", "what about root stock"], root));
  assert.ok(!JSON.stringify(json.pages).includes("pollen-drift"), "map names are not sent pages");
});

test("layers: the concept map stays one bounded line in a large wiki", () => {
  const root = layersFixture();
  for (let i = 0; i < 300; i++) write(root, `wiki/main/concepts/extra-concept-number-${i}.md`, `---\ntype: concept\ntitle: Extra concept number ${i}\nupdated: 2026-01-01\n---\n# Extra concept number ${i}\n\n## Summary\n\nx\n`);
  const text = runStrict(["what about root stock"], root);
  const map = text.split("\n").at(-1);
  assert.ok(map.length <= 1900, String(map.length));
  assert.match(map, /\(\+\d+ more in the concepts folder\)$/);
  assert.ok(!/wiki\/main\//.test(map), "the map names no wiki path, so Engram Graph lights none of it");
});

test("layers: a long prompt that names nothing still gets the concept map, a short one gets nothing", () => {
  const root = layersFixture();
  const long = "today the tools we use are built on an old idea of how people and machines meet, and I keep wondering what a better shape would be for all of us";
  const text = runStrict(["--hook"], root, () => JSON.stringify({ prompt: long }));
  const lines = text.split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "Engram context for this prompt (from wiki/main): no page name matched.");
  assert.match(lines[1], /^Other concepts in Engram .*canopy-light, frost-pocket, grafting-craft/);
  assert.ok(!/wiki\/main\/(notes|sources|positions)\//.test(text), "no page is sent without a name match");
  assert.deepEqual(JSON.parse(runStrict(["--json", long], root)).pages, []);
  assert.equal(runStrict(["--hook"], root, () => JSON.stringify({ prompt: "fix the failing test in the bin folder and run it again please" })), "");
  assert.equal(runStrict(["--no-checks", long], root), "", "other projects get nothing without a match");
  const paths = "see /a/b/c.md and /d/e/f.md ".repeat(12);
  assert.equal(runStrict(["--hook"], root, () => JSON.stringify({ prompt: paths })), "", "paths and ids are not words");
  assert.equal(runStrict(["--hook"], root, () => JSON.stringify({ prompt: "ok ok ok yes yes do it do it go go go ".repeat(5) })), "", "repeats and filler are not content");
});

test("layers: a one-word name counts only for a page holding the user's own words", () => {
  const root = layersFixture();
  write(root, "wiki/main/sources/Untangle.md", "---\ntype: source\ntitle: Untangle\npublished: 2026-01-05\n---\n# Untangle\n\n## My take\n\n_None yet._\n");
  assert.deepEqual(buildStrict(root, "can you untangle this function").terms, [], "an outside source titled with an ordinary word");
  write(root, "wiki/main/sources/Sidewinder.md", "---\ntype: source\ntitle: Sidewinder\npublished: 2026-01-05\n---\n# Sidewinder\n\n## My take\n\n### 2026-02\n\nI liked it.\n");
  assert.deepEqual(buildStrict(root, "what did sidewinder argue").terms.map((t) => t.pages), [["sources/Sidewinder"]], "a source with the user's take");
});

test("layers: a long title, or one that starts with an article, is still named in full", () => {
  const root = layersFixture();
  write(root, "wiki/main/sources/The Slow Orchard Almanac.md", "---\ntype: source\ntitle: The Slow Orchard Almanac\npublished: 2026-01-05\n---\n# The Slow Orchard Almanac\n\n## My take\n\n_None yet._\n");
  write(root, "wiki/main/questions/when-does-a-windbreak-row-start-to-pay-for-itself.md", "---\ntype: question\ntitle: When does a windbreak start to pay off\nupdated: 2026-01-01\n---\n# When does a windbreak start to pay off\n\nx\n");
  assert.ok(buildStrict(root, "in my slow orchard almanac reading").terms.some((t) => t.pages.includes("sources/The Slow Orchard Almanac")), "without the article");
  assert.ok(buildStrict(root, "reread the slow orchard almanac").terms.some((t) => t.pages.includes("sources/The Slow Orchard Almanac")), "with the article");
  assert.ok(buildStrict(root, "so when does a windbreak start to pay off").terms.some((t) => t.pages[0].startsWith("questions/")), "an eight-word title");
});

test("layers: a named note ranks with the named concept, ahead of pages only reached", () => {
  const root = layersFixture();
  write(root, "wiki/main/notes/Graft Diary.md", "---\ntype: note\ntitle: Graft Diary\ncreated: 2026-02-01\n---\n# Graft Diary\n\n[[Grafting craft]] went well.\n");
  write(root, "wiki/main/notes/Technopoly.md", "---\ntype: note\ntitle: Technopoly\ncreated: 2026-05-26\n---\n# Technopoly\n\nA reading note. See [[Grafting craft]].\n");
  const text = renderContext(buildStrict(root, "grafting craft and technopoly"));
  const order = text.split("\n").filter((line) => line.startsWith("- wiki/main/")).map((line) => line.match(/wiki\/main\/(.+?)\.md/)[1]);
  assert.ok(order.indexOf("notes/Technopoly") >= 0 && order.indexOf("notes/Graft Diary") >= 0, order.join(" | "));
  assert.ok(order.indexOf("notes/Technopoly") < order.indexOf("notes/Graft Diary"), "the note named comes before the note reached");
  // It is newer than the position's view, so it is also listed under that view; being named, it still gets its own line.
  assert.match(text, /newer than this view \(2026-05-26\): wiki\/main\/notes\/Technopoly\.md/);
  assert.match(text, /^- wiki\/main\/notes\/Technopoly\.md \(your note, 2026-05-26\) \(you named "technopoly"\)$/m);
});

test("layers: the topic budget by prompt length, and the half-weight rule for a topic past the third", () => {
  const root = layersFixture();
  const names = "orchard thesis, grafting craft, root stock, pollen drift, canopy light, frost pocket, windbreak row";
  const pad = (n) => " " + "and so on it goes ".repeat(Math.ceil(n / 18)).slice(0, n);
  assert.equal(buildStrict(root, names).topics.length, 3, "under 600 characters");
  assert.equal(buildStrict(root, names + "." + pad(700)).topics.length, 4, "600 to 2000 characters");
  assert.equal(buildStrict(root, names + "." + pad(2200)).topics.length, 6, "2000 characters and over");
  // "world" is a project name and a common word here: light, so it never takes a slot past the third.
  const four = buildStrict(root, "orchard thesis, grafting craft, root stock and the world." + pad(700));
  assert.deepEqual(four.topics.map((t) => t.name).includes("world"), false);
  assert.deepEqual(four.dropped, ["world"]);
  assert.equal(four.topics.length, 3, "the fourth slot stays empty rather than take a light topic");
  // …but inside the first three it is kept, as before.
  assert.ok(buildStrict(root, "root stock and the world").topics.some((t) => t.name === "world"));
});

test("layers: read-first room grows only with topics, and a long list of cut topics stays short", () => {
  const root = layersFixture();
  for (let i = 0; i < 30; i++) write(root, `wiki/main/concepts/zebra-finch-${i}.md`, `---\ntype: concept\ntitle: Zebra finch ${i}\nupdated: 2026-01-01\n---\n# Zebra finch ${i}\n\n## Summary\n\nBird ${i}. [[Root stock]] [[Grafting craft]]\n`);
  const many = Array.from({ length: 30 }, (_, i) => `zebra finch ${i}`).join(", ");
  const r = buildStrict(root, `root stock, grafting craft, ${many}`);
  assert.equal(r.readMax, 10);
  const text = renderContext(r);
  const cut = text.split("\n").find((line) => line.startsWith("Also named, not opened:"));
  assert.ok(cut.length < 400, String(cut.length));
  assert.match(cut, /\(\+\d+ more\)$/);
  assert.ok(text.split("\nOther concepts in Engram")[0].length <= 3000, "a short prompt keeps the 3,000-character page block");
  assert.ok(!/Also named/.test(runStrict(["--loose", `root stock, grafting craft, ${many}`], root)), "loose matching prints no cut list");
});

test("layers: a concept reached but not printed is still in the concept map", () => {
  const root = layersFixture();
  for (let i = 0; i < 30; i++) write(root, `wiki/main/concepts/zebra-finch-${i}.md`, `---\ntype: concept\ntitle: Zebra finch ${i}\nupdated: 2026-01-01\n---\n# Zebra finch ${i}\n\n## Summary\n\nBird ${i}. [[Root stock]]\n`);
  const r = buildStrict(root, "what about root stock");
  const text = renderContext(r);
  const [above, map] = text.split("\nOther concepts in Engram");
  const all = fs.readdirSync(path.join(root, "wiki/main/concepts")).map((f) => f.replace(/\.md$/, ""));
  for (const name of all) {
    const printed = above.includes(`concepts/${name}.md`);
    const mapped = new RegExp(`[ ,]${name}(,|$| \\()`).test(map);
    assert.ok(printed !== mapped, `${name}: printed ${printed}, in the map ${mapped}`);
  }
});

test("layers: a paste wrapper never glues the words on either side into one name", () => {
  const root = layersFixture();
  const prompt = `root <pasted_content id="7">stock is here</pasted_content> and grafting <pasted_content id="8">\ncraft`;
  const json = JSON.parse(runStrict(["--hook", "--json"], root, () => JSON.stringify({ prompt })) || '{"terms":[]}');
  for (const t of json.terms) {
    assert.ok(!/\s/.test(t.text), `"${t.text}" spans a tag`);
    assert.equal(prompt.slice(t.start, t.end), t.text);
  }
  assert.ok(!json.terms.some((t) => /stock|craft/i.test(t.text)), "neither name is whole across a tag");
  const open = `<pasted_content id="9" and then root stock > more`;
  assert.match(runStrict(["--hook"], root, () => JSON.stringify({ prompt: open })), /Matched: root stock/, "an unclosed tag swallows nothing");
});

test("layers: a name repeated many times is scanned once and stays fast", () => {
  const root = layersFixture();
  const prompt = Array.from({ length: 300 }, (_, i) => `ORC point ${i}.`).join(" ");
  const started = Date.now();
  const r = buildStrict(root, prompt);
  assert.equal(r.topics.length, 1);
  assert.equal(r.terms.length, 300);
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
});
