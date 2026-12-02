// Turns Engram's Claude Code add-ons on, so setting Engram up is all a person does:
// - the keep box (bin/co-thinking-box), for this Engram folder;
// - the prompt-box highlights (bin/engram-context-box), for every project on this computer. They
//   show, and Engram's pages go with a prompt, only while Engram Graph is open;
// - the /graph command, in every project's prompt box, so the graph can be opened from anywhere.
// It asks Claude Code's own command to install the add-ons and skips one that is already on.
// Running it again changes nothing. `engram init` and `engram update` run it; `engram addons`
// runs it alone.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// scope "local" is this folder only (.claude/settings.local.json); "user" is every session.
export const ADDONS = [
  { id: "co-thinking-box@engram", dir: "bin/co-thinking-box", name: "Keep in Engram", scope: "local" },
  { id: "engram-context-box@engram-context", dir: "bin/engram-context-box", name: "prompt-box highlights", scope: "user" },
];

const isFile = (file) => {
  try { return fs.statSync(file).isFile(); } catch { return false; }
};

// Where Claude Code's command is: ENGRAM_CLAUDE_CLI when set ("off" means none), then PATH, then
// the copy inside the Claude desktop app on a Mac. Under `node --test` it is never looked for,
// so a test run cannot change this computer's Claude Code unless it names a command itself.
export function findClaude(env = process.env) {
  if (env.ENGRAM_CLAUDE_CLI === "off") return null;
  if (env.ENGRAM_CLAUDE_CLI) return env.ENGRAM_CLAUDE_CLI;
  if (env.NODE_TEST_CONTEXT) return null;
  const names = process.platform === "win32" ? ["claude.exe"] : ["claude"];
  for (const dir of String(env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) if (isFile(path.join(dir, name))) return path.join(dir, name);
  }
  if (process.platform !== "darwin") return null;
  const base = path.join(env.HOME ?? os.homedir(), "Library", "Application Support", "Claude", "claude-code");
  const found = [];
  for (const version of readDirs(base)) {
    for (const build of readDirs(path.join(base, version))) {
      const candidate = path.join(base, version, build, "claude.app", "Contents", "MacOS", "claude");
      if (isFile(candidate)) found.push({ candidate, time: fs.statSync(candidate).mtimeMs });
    }
  }
  found.sort((a, b) => b.time - a.time);
  return found[0]?.candidate ?? null;
}

function readDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch { return []; }
}

const realpath = (target) => {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
};

// The last JSON line a `claude plugin … --json` call printed, or null.
function lastJson(text) {
  for (const line of String(text ?? "").trim().split("\n").reverse()) {
    try { return JSON.parse(line); } catch { /* not the result line */ }
  }
  try { return JSON.parse(String(text ?? "")); } catch { return null; }
}

// Claude Code's folder of commands for every project.
export function userCommandsDir(env = process.env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME ?? os.homedir(), ".claude"), "commands");
}

// One shell word, whatever the folder is called: inside single quotes the shell reads nothing,
// so a space, $, a backtick or a double quote in a path stays part of the path.
export const shellQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;

// The /graph command for every project. It names this Engram folder in full, since it is run
// from other projects.
export function graphCommand(folder) {
  const cli = path.join(folder, "bin", "personal-knowledge-base.mjs");
  return [
    "---",
    "description: Open the Engram Graph, a live map of your wiki",
    "allowed-tools: Bash(node:*)",
    "---",
    "",
    "Run this, and nothing else:",
    "",
    `!\`node ${shellQuote(cli)} graph ${shellQuote(folder)}\``,
    "",
    "The output above is the address the graph opened at. Reply in one short line saying the Engram Graph is open at that address. If it printed an error instead, say what went wrong in plain words. Do not read, search or change any other file.",
    "",
  ].join("\n");
}

// Writes /graph where Claude Code reads commands for every project. A /graph the person wrote
// themselves is left as it is. Returns "written", "current" or "kept".
export function installGraphCommand(folder, commandsDir) {
  // The command sits between backticks in the file, so a folder name with one cannot be written.
  if (/[`\n\r]/.test(folder)) throw new Error("the Engram folder's path has a backtick or a line break in it; rename the folder and run this again");
  const file = path.join(commandsDir, "graph.md");
  const wanted = graphCommand(folder);
  let current = null;
  try { current = fs.readFileSync(file, "utf8"); } catch { /* none yet */ }
  if (current === wanted) return "current";
  if (current !== null && !current.includes("personal-knowledge-base.mjs")) return "kept";
  fs.mkdirSync(commandsDir, { recursive: true });
  fs.writeFileSync(file, wanted);
  return "written";
}

// Returns { claude, on, already, failed, graph }: whether Claude Code was found, the add-ons this
// call turned on, the ones that were on already, the ones it could not turn on with the reason,
// and what became of /graph. A caller that stands in for Claude Code (`run`) names its own
// `commandsDir`, so only a real run writes into this computer's Claude Code.
export function enableAddons(root, { claude = findClaude(), run, commandsDir = run ? null : userCommandsDir() } = {}) {
  const result = { claude: Boolean(claude), on: [], already: [], failed: [], graph: null };
  if (!claude) return result;
  const folder = realpath(root);
  const call = run ?? ((args) => spawnSync(claude, ["plugin", ...args, "--json"], { cwd: folder, encoding: "utf8", timeout: 60000 }));

  const listed = lastJson(call(["list"]).stdout);
  const mine = (Array.isArray(listed) ? listed : [])
    .filter((entry) => entry?.enabled && (entry.scope === "user" || !entry.projectPath || realpath(entry.projectPath) === folder));

  for (const addon of ADDONS) {
    const entries = mine.filter((entry) => entry.id === addon.id);
    // An every-session add-on counts as on only when it is on for every session.
    if (entries.some((entry) => addon.scope !== "user" || entry.scope === "user")) { result.already.push(addon.name); continue; }
    const source = path.join(folder, addon.dir);
    if (!isFile(path.join(source, ".claude-plugin", "marketplace.json"))) {
      result.failed.push({ name: addon.name, reason: `${addon.dir} is missing from this folder` });
      continue;
    }
    const steps = [
      ["marketplace", "add", source, "--scope", addon.scope],
      ["install", addon.id, "--scope", addon.scope, ...configFor(addon, folder)],
    ];
    const problem = steps.map((args) => failure(call(args))).find(Boolean);
    if (problem) { result.failed.push({ name: addon.name, reason: problem }); continue; }
    result.on.push(addon.name);
    // It was on for this folder only before: that narrower install is no longer needed.
    for (const entry of entries) call(["uninstall", addon.id, "--scope", entry.scope]);
  }

  if (commandsDir) {
    try { result.graph = installGraphCommand(folder, commandsDir); } catch (error) {
      result.failed.push({ name: "/graph", reason: String(error?.message ?? error).split("\n")[0] });
    }
  }
  return result;
}

// The keep box writes into an Engram folder; it is told this one, on the branch it is on.
function configFor(addon, folder) {
  if (addon.id !== "co-thinking-box@engram") return [];
  const branch = spawnSync("git", ["-C", folder, "branch", "--show-current"], { encoding: "utf8" }).stdout?.trim() || "main";
  return ["--config", `engramPath=${folder}`, "--config", `engramBranch=${branch}`];
}

function failure(outcome) {
  const parsed = lastJson(outcome.stdout);
  if (outcome.status === 0 && (!parsed || parsed.outcome === "ok")) return null;
  const text = parsed?.message || String(outcome.stderr || outcome.stdout || outcome.error?.message || "Claude Code refused").trim();
  return text.split("\n")[0];
}

export function describeAddons(result) {
  if (!result.claude) {
    return [
      "Claude Code was not found on this computer, so Engram's add-ons are not on yet.",
      "After you install Claude Code, turn them on with: node bin/personal-knowledge-base.mjs addons",
    ].join("\n");
  }
  const lines = [];
  if (result.on.length) lines.push(`Turned on in Claude Code: ${result.on.join(", ")}. Start a new Claude Code session to use them.`);
  if (result.graph === "written") lines.push("/graph now opens Engram Graph from any project. While it is open, Engram underlines the words it knows and sends its pages with your prompts, in every project.");
  if (result.graph === "kept") lines.push("You already have your own /graph command, so it was left as it is.");
  if (!lines.length && !result.failed.length) lines.push("Engram's Claude Code add-ons are already on.");
  for (const item of result.failed) lines.push(`Could not turn on ${item.name}: ${item.reason}`);
  return lines.join("\n");
}
