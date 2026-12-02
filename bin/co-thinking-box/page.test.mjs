import assert from "node:assert/strict";
import test from "node:test";

import { latestAiExcerpt, locate, parseTranscript } from "./hooks/page.ts";

const row = (value) => JSON.stringify(value);
const transcript = [
  row({ type: "custom-title", customTitle: "Paper: discussion section" }),
  row({ type: "user", turnOrigin: "host_synthetic", message: { content: "A host message the user never typed" } }),
  row({
    type: "user",
    turnOrigin: "human",
    message: { content: [{ type: "text", text: "<system-reminder>noise</system-reminder>" }, { type: "text", text: "What did the article argue?" }] },
  }),
  row({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "wiki/main/sources/Example Article.md" } }] } }),
  row({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "file text" }] } }),
  row({ type: "assistant", message: { content: [{ type: "text", text: "**A plan changes twice:** once when it is written, and again when it is shared." }] } }),
  row({ type: "assistant", message: { content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: {} }] } }),
  row({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q1", content: 'User answered: "Keep?"="Yes, and the draft should say when it changed."' }] } }),
  row({ type: "assistant", message: { content: [{ type: "text", text: "Noted. Shall I draft it?" }] } }),
  row({ type: "user", turnOrigin: "human", message: { content: "The second change is the one nobody sees." } }),
].join("\n");

test("an AI passage carries the prompt it answered and what the AI looked at", () => {
  const { entries, title } = parseTranscript(transcript);
  assert.equal(title, "Paper: discussion section");
  const found = locate(entries, "A plan changes twice: once when it is written");
  assert.equal(found.speaker, "AI");
  assert.equal(found.prompt, "What did the article argue?");
  assert.equal(found.promptIsAnswer, false);
  assert.deepEqual(found.reads, ["wiki/main/sources/Example Article.md"]);
});

test("an AI passage after the user answered the AI's question says so", () => {
  const found = locate(parseTranscript(transcript).entries, "Noted. Shall I draft it?");
  assert.equal(found.speaker, "AI");
  assert.equal(found.promptIsAnswer, true);
  assert.match(found.prompt, /draft should say when it changed/);
});

test("the user's own words are Me, with the AI text they replied to", () => {
  const { entries } = parseTranscript(transcript);
  const found = locate(entries, "the second change is the one nobody sees");
  assert.equal(found.speaker, "Me");
  assert.equal(found.inReplyTo, "Noted. Shall I draft it?");
  assert.equal(latestAiExcerpt(entries), "Noted. Shall I draft it?");
});

test("a word in both the AI's and the user's messages goes by the row the app names", () => {
  const { entries } = parseTranscript(transcript);
  assert.equal(locate(entries, "when").speaker, "Me", "newest match without a row");
  assert.equal(locate(entries, "when", "ai").speaker, "AI");
  assert.equal(locate(entries, "plan", "user").speaker, "Pasted", "not in any message the user typed");
  assert.equal(locate(entries, "not in the log", "ai").speaker, "AI", "the app said it is the AI's row");
});

test("text not in the conversation came from elsewhere, and host messages are never the user", () => {
  const { entries } = parseTranscript(transcript);
  assert.equal(locate(entries, "Something from another chat entirely").speaker, "Pasted");
  assert.equal(locate(entries, "A host message the user never typed").speaker, "Pasted");
  assert.equal(locate(entries, "noise").speaker, "Pasted", "app reminders are never part of the user's words");
});
