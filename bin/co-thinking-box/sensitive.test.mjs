// (e) A passage that holds a secret is refused; a secret in the context around it is removed.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { engine } from "./test-engine.mjs";

const { secretIn, withoutSecrets } = await import("./hooks/sensitive.ts");
const { keepPiece } = await import("./hooks/keep.ts");

// Made-up values in each shape, assembled so this file holds none whole.
const fake = {
  anthropic: "sk-ant-" + "api03-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6",
  openai: "sk-" + "proj-" + "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8",
  github: "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8",
  aws: "AKIA" + "IOSFODNN7EXAMPLE",
  slack: "xoxb-" + "1234567890-abcdefghij",
  google: "AIza" + "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q",
  stripe: "sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc",
  jwt: "eyJ" + "hbGciOiJIUzI1NiJ9.eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
}

test("secrets with a known shape or a label are found", () => {
  for (const [name, value] of Object.entries(fake)) assert.ok(secretIn(`config: ${value}`), name);
  assert.equal(secretIn("-----BEGIN OPENSSH PRIVATE " + "KEY-----\nabc"), "a private key");
  assert.equal(secretIn('curl -H "Authorization: Bearer ' + "abcdefghijklmnopqrstuvwx12" + '"'), "a token");
  assert.equal(secretIn("postgres://admin:" + "hunter2pass" + "@db.example.com/app"), "a password in a link");
  assert.equal(secretIn("API_KEY=" + "a8f3k2m9q7x1z5c4"), "a secret");
  assert.equal(secretIn('password: "' + "Tr0ub4dor3xyz" + '"'), "a secret");
});

test("ordinary words are not secrets", () => {
  for (const text of [
    "The secret to good notes is writing why you kept them.",
    "A token of thanks: the password is patience.",
    "Use the API key from your settings page, never paste it here.",
    "sk-learn and ghp are just letters here",
    "Bearer bonds are a finance idea.",
  ]) assert.equal(secretIn(text), undefined, text);
});

test("a secret in the context is replaced, the rest kept", () => {
  assert.equal(withoutSecrets(`$ curl -H "x-api-key: ${fake.anthropic}" https://api.example.com`), '$ curl -H "x-api-key: [secret removed]" https://api.example.com');
});

function engram() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "keep-secret-"));
  for (const folder of ["raw", "sources"]) fs.mkdirSync(path.join(root, "wiki", "main", folder), { recursive: true });
  return root;
}
const written = (root) => [...fs.readdirSync(path.join(root, "wiki", "main", "raw")), ...fs.readdirSync(path.join(root, "wiki", "main", "sources"))];

test("a passage or a why that holds a secret is not saved, and says so in one line", async () => {
  const root = engram();
  const passage = await keepPiece(engine(root, []), root, `Set ANTHROPIC_API_KEY=${fake.anthropic} and run it.`, { id: "s1" });
  assert.equal(passage.message, "Not saved: the passage seems to hold an Anthropic key; keep the part without it.");
  const why = await keepPiece(engine(root, []), root, "Run it with your own key.", { id: "s2", why: `mine is ${fake.github}` });
  assert.equal(why.message, "Not saved: your why seems to hold a GitHub token; take it out and keep again.");
  assert.deepEqual(written(root), []);
});

test("a secret in the prompt or the AI's reads is removed from the original; the passage is kept", async () => {
  const root = engram();
  const chat = [
    { type: "user", turnOrigin: "human", message: { content: `Why does this fail? curl -H "Authorization: Bearer ${fake.jwt}"` } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: `curl -H "x-api-key: ${fake.anthropic}" https://api.example.com` } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", content: "401" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "The key was sent to the wrong host." }] } },
  ];
  const done = await keepPiece(engine(root, chat), root, "The key was sent to the wrong host.", { id: "s3" });
  assert.equal(done.ok, true, done.message);
  const raw = fs.readFileSync(done.raw, "utf8");
  assert.doesNotMatch(raw, /eyJhbGci|sk-ant-/);
  assert.match(raw, /Bearer \[secret removed\]/);
  assert.match(raw, /x-api-key: \[secret removed\]/);
});
