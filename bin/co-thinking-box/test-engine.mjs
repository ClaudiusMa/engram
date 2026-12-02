// Test helper: a fake engine `$` backed by real files and real processes (git, the
// context command), run asynchronously so a test can change things while a keep waits.
// Also lets Node import the add-on's extensionless .ts modules, as the engine does.

import { spawn } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";

registerHooks({
  resolve(specifier, context, next) {
    if (/^\.{1,2}\//.test(specifier) && !/\.[a-z]+$/i.test(specifier) && context.parentURL?.endsWith(".ts")) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

export function run(argv, init = {}) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: init.cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", () => resolve({ exitCode: 1, stdout, stderr }));
    child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });
}

export function engine(root, rows, { transcriptPath = path.join(root, "transcript.jsonl"), session = "test-session" } = {}) {
  fs.writeFileSync(transcriptPath, rows.map((one) => JSON.stringify(one)).join("\n"));
  const store = new Map();
  return {
    session: { id: async () => session, info: async () => ({ transcriptPath }) },
    store: { get: async (key) => store.get(key), set: async (key, value) => void store.set(key, value), delete: async (key) => void store.delete(key) },
    fs: {
      exists: async (p) => fs.existsSync(p),
      read: async (p) => fs.readFileSync(p, "utf8"),
      write: async (p, text) => fs.writeFileSync(p, text),
      stat: async (p) => ({ size: fs.statSync(p).size }),
    },
    model: { complete: async () => ({ isAnswered: false, reason: "api-error", status: 401, usage: {} }) },
    process: { run },
  };
}
