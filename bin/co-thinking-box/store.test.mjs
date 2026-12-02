import assert from "node:assert/strict";
import test from "node:test";

import { contextText, fileBase, isPending, mergeLinks, namedPages, sliceText, sourceText, takeWords, titleOf, withProofread } from "./hooks/store.ts";

const base = { conversation: "Team habits", session: "s1", app: "Claude Code", when: "2026-03-02 10:00" };
const ai = { speaker: "AI", prompt: "How do we keep decisions findable?", promptIsAnswer: false, reads: ["wiki/main/concepts/evidence-trail.md"] };

test("the slice is the conversation word for word, with who said it", () => {
  const slice = sliceText({ ...base, kept: "Store each decision next to what produced it.", found: ai });
  assert.match(slice, /^# Kept from "Team habits"\n\nClaude Code, session s1, kept 2026-03-02 10:00\.\n\n## Kept \(AI\)\n\n> Store each decision next to what produced it\.\n/);
  assert.match(slice, /## The prompt it answered\n\n> How do we keep decisions findable\?/);
  assert.match(slice, /## What the AI looked at\n\n- `wiki\/main\/concepts\/evidence-trail\.md`/);
  assert.match(sliceText({ ...base, kept: "x", found: { ...ai, promptIsAnswer: true } }), /## My answer to the AI's question/);
  assert.match(sliceText({ ...base, kept: "mine", found: { speaker: "Me", inReplyTo: "the AI said this", reads: [] } }), /## Kept \(Me\)\n\n> mine\n\n## In reply to \(AI\)\n\n> the AI said this/);
  assert.doesNotMatch(sliceText({ ...base, kept: "from a book", found: { speaker: "Pasted", reads: [] } }), /prompt|In reply/);
  assert.match(sliceText({ ...base, kept: "a\nb", found: { speaker: "Pasted", reads: [] } }), /## Kept \(several messages\)\n\n> a\n> b\n/);
  assert.match(sliceText({ ...base, kept: "x", messageId: "m7", found: { speaker: "Pasted", reads: [] } }), /session s1, message m7, kept .*\n\n## Kept \(conversation\)/);
});

test("the slice keeps the passage line for line and the why byte for byte", () => {
  const code = "| a | b |\n|---|---|\n\n    indented ```x```  ";
  const why = "  i agre,  this part is good.\n\ntheres more ``` here\t";
  const slice = sliceText({ ...base, kept: code, found: ai, why });
  assert.match(slice, /## Kept \(AI\)\n\n> \| a \| b \|\n> \|---\|---\|\n>\n>     indented ```x```  \n/);
  const fenced = /## Why I keep it, as typed\n\n(`{4,})text\n([\s\S]*)\n\1\n$/.exec(slice);
  assert.ok(fenced, "the why is in a fenced block");
  assert.equal(fenced[2], why, "the typed why comes back exactly");
  assert.doesNotMatch(sliceText({ ...base, kept: "x", found: ai, why: "   " }), /Why I keep it/);
  const longest = "a reason, ".repeat(1638) + "end.";
  assert.equal(longest.length, 16384);
  assert.equal(/## Why I keep it, as typed\n\n(`{3,})text\n([\s\S]*)\n\1\n$/.exec(sliceText({ ...base, kept: "x", found: ai, why: longest }))?.[2], longest, "a reason as long as the field takes is kept whole");
});

test("the source page follows the source contract and only the user's own words are authored by the user", () => {
  const links = [{ id: "concepts/evidence-trail", from: "prompt" }];
  const page = sourceText({ ...base, kept: "Store each decision.", found: ai }, "Store each decision.md", "Store each decision", links);
  assert.match(page, /^---\ntype: source\ntitle: "Store each decision"\ncreated: 2026-03-02\n/);
  assert.match(page, /^author:$/m);
  assert.match(page, /^file: \.\.\/raw\/Store each decision\.md$/m);
  assert.match(page, /^related:\n {2}- "\[\[\.\.\/concepts\/evidence-trail\]\]"\npromoted_to: \[\]$/m);
  assert.deepEqual([...page.matchAll(/^## (.+)$/gm)].map((m) => m[1]), ["My take", "What's in this source", "Source", "Related pages"]);
  assert.match(page, /## My take\n\n_None yet\._\n/);
  assert.match(page, /## Source\n\n!\[\[\.\.\/raw\/Store each decision\.md\]\]/);
  assert.match(page, /- \[\[\.\.\/concepts\/evidence-trail\]\] — named in the prompt/);
  const mine = sourceText({ ...base, kept: "mine", found: { speaker: "Me", reads: [] }, why: "because" }, "m.md", "mine", []);
  assert.match(mine, /^author: user$/m);
  assert.match(mine, /^related: \[\]$/m);
  assert.match(mine, /## My take\n\n### 2026-03-02\n\nbecause\n/);
  assert.deepEqual([...mine.matchAll(/^## (.+)$/gm)].map((m) => m[1]), ["My take", "What's in this source", "Source", "Related pages", "Source notes"]);
  assert.match(mine, /## Source notes\n\n- \*\*Take not yet proofread \(2026-03-02\):\*\* the typed words stand as the take/);
  assert.equal(isPending(mine), true);
  assert.equal(isPending(page), false, "no why, no mark");
});

test("a proofread replaces the typed take and drops the mark; a take changed since stays", () => {
  const typed = "i agre,  this part is good.";
  const page = sourceText({ ...base, kept: "Store each decision.", found: ai, why: typed }, "s.md", "Store each decision", []);
  assert.equal(takeWords(page), typed);
  const fixed = withProofread(page, typed, "I agree, this part is good.");
  assert.match(fixed, /## My take\n\n### 2026-03-02\n\nI agree, this part is good\.\n\n## What's in this source/);
  assert.equal(isPending(fixed), false);
  assert.doesNotMatch(fixed, /Source notes/, "an empty Source notes heading goes with the mark");
  assert.equal(fixed, sourceText({ ...base, kept: "Store each decision.", found: ai }, "s.md", "Store each decision", []).replace("_None yet._", "### 2026-03-02\n\nI agree, this part is good."));
  const refused = withProofread(page, typed, undefined);
  assert.equal(takeWords(refused), typed, "a refused fix leaves the typed words");
  assert.equal(isPending(refused), false);
  const edited = page.replace(typed, "my own new words");
  const kept = withProofread(edited, typed, "I agree, this part is good.");
  assert.equal(takeWords(kept), "my own new words");
  const later = page.replace(`### 2026-03-02\n\n${typed}`, `### 2026-03-02\n\n${typed}\n\n### 2026-04-01\n\na later take`);
  assert.equal(takeWords(later), "a later take", "the newest day's words");
});

test("titles come from the kept words, and file names drop what breaks links", () => {
  assert.equal(titleOf("“Store each decision” next to what produced it. Then more."), "Store each decision next to what produced it");
  assert.equal(titleOf("  "), "Kept passage");
  assert.equal(fileBase("a/b: c [d] #e"), "a b c d e");
  assert.equal(contextText(ai), "How do we keep decisions findable?");
  assert.equal(contextText({ speaker: "Me", inReplyTo: "AI words", reads: [] }), "AI words");
  assert.equal(contextText({ speaker: "Pasted", reads: [] }), "");
  assert.deepEqual(mergeLinks([{ id: "a", from: "kept text" }], [{ id: "a", from: "why" }, { id: "b", from: "why" }]).map((link) => link.id), ["a", "b"]);
  assert.deepEqual(namedPages(JSON.stringify({ aliasCheck: { word: "trail" }, terms: [{ text: "trail", pages: ["concepts/x"] }, { text: "Habits", pages: ["notes/Habits"] }] })), ["notes/Habits"]);
});
