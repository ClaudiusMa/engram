// The proofread check, with no model: a fix of spelling, grammar and punctuation
// passes; a reply that changes tone, words or meaning is refused, so the typed words stay.

import assert from "node:assert/strict";
import test from "node:test";

import { cleanReply, onlyProofread, proofread, TASK } from "./hooks/proofread.ts";

// The user's own style, as typed in chat, and a fix a careful proofreader would make.
const fixes = [
  ["i agre,  this part is good. theres should be a reasoning behind a selection", "I agree, this part is good. There should be a reasoning behind a selection."],
  ["chat reply shouldnt be my take, it should be why i keep it, thats uslay my take", "Chat reply shouldn't be my take, it should be why I keep it, that's usually my take."],
  ["it makes no sense to give me a bug and let me approcve fixing, i need to know why it was in that way", "It makes no sense to give me a bug and let me approve fixing. I need to know why it was that way."],
  ["im with option 2, when I type and repond that sould be my take. also the UI sucks, need to rework", "I'm with option 2: when I type and respond, that should be my take. Also, the UI sucks, need to rework."],
  ["you are overwheloming me, you need to have a clear goal that is get to the best solution to the need", "You are overwhelming me. You need to have a clear goal, that is, get to the best solution to the need."],
  ["type would be a new lane thatt we need to handoff to a new agent", "Type would be a new lane that we need to hand off to a new agent."],
  ["line one\nline two", "Line one.\nLine two."],
];

test("a fix of spelling, grammar and punctuation passes", () => {
  for (const [typed, fixed] of fixes) assert.deepEqual(onlyProofread(typed, fixed), { ok: true }, `${typed} → ${fixed}`);
  assert.deepEqual(onlyProofread("same words", "same words"), { ok: true });
});

test("a reply that changes words, tone, meaning or shape is refused", () => {
  const typed = "i agre,  this part is good. theres should be a reasoning behind a selection";
  const refused = (fixed) => onlyProofread(typed, fixed);
  assert.equal(refused("I agree, this part is great. There should be a reason behind a selection.").ok, false, "word choice: good → great");
  assert.equal(refused("I concur that this section is good; a selection ought to have a rationale.").ok, false, "rephrased, more formal");
  assert.equal(refused("I agree, this part is not good. There should be a reasoning behind a selection.").ok, false, "negation added");
  assert.equal(refused("I agree, this part is good.").ok, false, "a sentence dropped");
  assert.equal(refused("Here is the proofread note: I agree, this part is good. There should be a reasoning behind a selection.").ok, false, "comment added");
  assert.equal(refused("I agree, this part is good. There should be a reasoning behind every selection, so the user knows why.").ok, false, "idea added");
  assert.equal(refused("").ok, false, "empty");
  assert.equal(onlyProofread("i cant do it", "I can do it.").ok, false, "negation dropped");
  assert.equal(onlyProofread("we need 2 lanes", "We need two lanes.").ok, false, "a number changed");
  assert.equal(onlyProofread("one\ntwo", "One, two.").ok, false, "line breaks changed");
  assert.equal(onlyProofread("should we ship it?", "Yes, ship it once the tests pass.").ok, false, "answered instead of proofread");
});

test("a reply wrapped in the note tags or quotes is unwrapped", () => {
  assert.equal(cleanReply("<note>\nI agree.\n</note>", "i agre"), "I agree.");
  assert.equal(cleanReply("i agre\n\nWait, unsure about one word.\n\n<note>\nI agree.\n</note>", "i agre"), "I agree.", "talk around the note is dropped");
  assert.equal(cleanReply("<fixed>I agre.</fixed>\n\nWait, let me reconsider.\n\n<fixed>\nI agree.\n</fixed>", "i agre"), "I agree.", "the last fixed block is the reply");
  assert.equal(cleanReply("“I agree.”", "i agre"), "I agree.");
  assert.equal(cleanReply("\"kept\"", "\"kept\""), "\"kept\"", "quotes the person typed stay");
});

const modelSays = (answer) => ({ model: { complete: async (request) => (typeof answer === "function" ? answer(request) : answer) } });
const RULES = [{ path: "AGENTS.md", text: "Engram's root instructions, with its rule for the user's takes." }, { path: "schema/workflows/ingest.md", text: "How a source is filed." }];

test("the proofread reads the rule from Engram's own files and carries none of its own", () => {
  assert.doesNotMatch(TASK, /spelling|grammar|punctuation|tone|meaning|readab|typo/i, "the box holds the task, not the rule");
  assert.match(TASK, /Engram's own instructions are above/);
});

test("the proofread asks the model beside the chat and checks its reply", async () => {
  let asked;
  const ok = await proofread(modelSays((request) => ((asked = request), { isAnswered: true, text: "<fixed>I agree, this part is good.</fixed>", usage: {} })), "  i agre,  this part is good. ", RULES);
  assert.deepEqual(ok, { ok: true, text: "I agree, this part is good.", changed: true });
  assert.equal(asked.model, "sonnet");
  assert.equal(asked.system[0].text, '<file path="AGENTS.md">\nEngram\'s root instructions, with its rule for the user\'s takes.\n</file>\n\n<file path="schema/workflows/ingest.md">\nHow a source is filed.\n</file>');
  assert.equal(asked.system[0].cache, true);
  assert.equal(asked.system[1].text, TASK);
  assert.equal(asked.prompt, "<note>\ni agre,  this part is good.\n</note>");
  assert.ok(asked.timeoutMs > 0 && asked.maxTokens > 0);
  assert.deepEqual(await proofread(modelSays({ isAnswered: true, text: "fine as is", usage: {} }), "fine as is", RULES), { ok: true, text: "fine as is", changed: false });
  assert.deepEqual(await proofread(modelSays({ isAnswered: false, reason: "api-error", status: 401, usage: {} }), "x", RULES), { ok: false, reason: "api-error 401" });
  assert.deepEqual(await proofread(modelSays({ isAnswered: false, reason: "aborted", usage: {} }), "x", RULES), { ok: false, reason: "aborted" });
  assert.deepEqual(await proofread({ model: { complete: async () => { throw new Error("blocked model"); } } }, "x", RULES), { ok: false, reason: "blocked model" });
  assert.deepEqual(await proofread(modelSays({ isAnswered: true, text: "never asked", usage: {} }), "x", []), { ok: false, reason: "no Engram rules found" });
  const refused = await proofread(modelSays({ isAnswered: true, text: "I strongly disagree.", usage: {} }), "i agre", RULES);
  assert.equal(refused.ok, false);
  assert.equal(refused.refused, true);
  assert.equal(refused.reply, "I strongly disagree.");
});
