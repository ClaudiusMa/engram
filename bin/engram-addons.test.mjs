import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ADDONS, describeAddons, enableAddons, findClaude, graphCommand, installGraphCommand, shellQuote, userCommandsDir } from "./engram-addons.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const initializer = path.join(repoRoot, "bin", "personal-knowledge-base.mjs");

// A folder holding both add-ons, each with its plugin list, as a set-up Engram has them.
async function folderWithAddons(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "engram-addons-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const addon of ADDONS) {
    await fs.mkdir(path.join(root, addon.dir, ".claude-plugin"), { recursive: true });
    await fs.writeFile(path.join(root, addon.dir, ".claude-plugin", "marketplace.json"), "{}\n");
  }
  return root;
}

// Stands in for `claude plugin …`: records each call and answers as the real command does.
function fakeClaude({ listed = [], fail = null } = {}) {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    if (args[0] === "list") return { status: 0, stdout: JSON.stringify(listed) };
    if (fail && args.includes(fail)) return { status: 1, stdout: `${JSON.stringify({ outcome: "error", message: "Plugin not found in marketplace" })}\n` };
    return { status: 0, stdout: `${JSON.stringify({ outcome: "ok" })}\n` };
  };
  return { calls, run };
}

test("the keep box turns on for this folder, the highlights and /graph for every project", async (t) => {
  const root = await folderWithAddons(t);
  const commandsDir = path.join(root, "claude-config", "commands");
  const { calls, run } = fakeClaude();
  const result = enableAddons(root, { claude: "claude", run, commandsDir });

  assert.deepEqual(result, { claude: true, on: ["Keep in Engram", "prompt-box highlights"], already: [], failed: [], graph: "written" });
  assert.deepEqual(calls[0], ["list"]);
  assert.deepEqual(calls[1], ["marketplace", "add", path.join(root, "bin/co-thinking-box"), "--scope", "local"]);
  assert.deepEqual(calls[2].slice(0, 6), ["install", "co-thinking-box@engram", "--scope", "local", "--config", `engramPath=${root}`]);
  assert.match(calls[2][7], /^engramBranch=.+/);
  assert.deepEqual(calls[3], ["marketplace", "add", path.join(root, "bin/engram-context-box"), "--scope", "user"]);
  assert.deepEqual(calls[4], ["install", "engram-context-box@engram-context", "--scope", "user"]);
  assert.equal(calls.length, 5);
  const said = describeAddons(result);
  assert.match(said, /Turned on in Claude Code: Keep in Engram, prompt-box highlights\. Start a new Claude Code session/);
  assert.match(said, /\/graph now opens Engram Graph from any project/);

  // /graph names this Engram folder in full, so it runs from any other project.
  const command = await fs.readFile(path.join(commandsDir, "graph.md"), "utf8");
  assert.equal(command, graphCommand(root));
  assert.ok(command.includes(`!\`node ${shellQuote(path.join(root, "bin", "personal-knowledge-base.mjs"))} graph ${shellQuote(root)}\``));
});

test("/graph is refreshed when the Engram folder moved, and a /graph the person wrote is left alone", async (t) => {
  const root = await folderWithAddons(t);
  const commandsDir = path.join(root, "commands");
  assert.equal(installGraphCommand(path.join(root, "old place"), commandsDir), "written");
  assert.equal(installGraphCommand(root, commandsDir), "written");
  assert.equal(installGraphCommand(root, commandsDir), "current");
  assert.equal(await fs.readFile(path.join(commandsDir, "graph.md"), "utf8"), graphCommand(root));

  await fs.writeFile(path.join(commandsDir, "graph.md"), "Draw a bar chart of the data.\n");
  assert.equal(installGraphCommand(root, commandsDir), "kept");
  assert.equal(await fs.readFile(path.join(commandsDir, "graph.md"), "utf8"), "Draw a bar chart of the data.\n");
  const result = enableAddons(root, { claude: "claude", run: fakeClaude().run, commandsDir });
  assert.match(describeAddons(result), /You already have your own \/graph command/);

  assert.equal(userCommandsDir({ CLAUDE_CONFIG_DIR: "/cfg" }), path.join("/cfg", "commands"));
  assert.equal(userCommandsDir({ HOME: "/home/me" }), path.join("/home/me", ".claude", "commands"));
});

test("/graph reaches the right folder whatever the folder is called, and nothing in its name is run", async (t) => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "engram-names-")));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  // Stands in for node: writes down exactly the arguments it was given.
  const bin = path.join(base, "fakebin");
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, "node"), '#!/bin/sh\nfor arg in "$@"; do printf "%s\\n" "$arg"; done > "$ARGS_FILE"\n', { mode: 0o755 });
  const trap = path.join(base, "trap-was-run");
  const names = ["plain", "with space", "dollar $HOME sign", 'double "quote"', "single 'quote'", `$(touch ${trap})`, "semi;colon & amp", "ünï cödé 你好"];
  for (const name of names) {
    const folder = path.join(base, name);
    const line = graphCommand(folder).split("\n").find((text) => text.startsWith("!`"));
    assert.ok(line.endsWith("`"), name);
    const argsFile = path.join(base, "args.txt");
    const ran = spawnSync("sh", ["-c", line.slice(2, -1)], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, ARGS_FILE: argsFile } });
    assert.equal(ran.status, 0, `${name}: ${ran.stderr}`);
    assert.deepEqual((await fs.readFile(argsFile, "utf8")).trimEnd().split("\n"), [path.join(folder, "bin", "personal-knowledge-base.mjs"), "graph", folder], name);
  }
  assert.equal(await fs.stat(trap).catch(() => null), null, "a command hidden in a folder name was never run");

  // A backtick cannot be written inside the command: nothing is written, and the person is told.
  const commandsDir = path.join(base, "commands");
  const root = await folderWithAddons(t);
  assert.throws(() => installGraphCommand(path.join(base, "back`tick"), commandsDir), /backtick/);
  assert.equal(await fs.stat(path.join(commandsDir, "graph.md")).catch(() => null), null);
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
  assert.equal(typeof root, "string");
});

test("a test run never reaches this computer's Claude Code: with nothing named, setup finds none and writes nothing", async (t) => {
  const root = await folderWithAddons(t);
  assert.ok(process.env.NODE_TEST_CONTEXT, "this is a test run");
  const result = enableAddons(root);
  assert.deepEqual(result, { claude: false, on: [], already: [], failed: [], graph: null });
  assert.equal(await fs.stat(path.join(root, ".claude")).catch(() => null), null);
});

test("when the listing cannot be read, setup still installs; when /graph cannot be written, the add-ons still turn on", async (t) => {
  const root = await folderWithAddons(t);
  const calls = [];
  const run = (args) => { calls.push(args); return args[0] === "list" ? { status: 1, stdout: "not json", stderr: "boom" } : { status: 0, stdout: '{"outcome":"ok"}\n' }; };
  const blocked = path.join(root, "a-file");
  await fs.writeFile(blocked, "");
  const result = enableAddons(root, { claude: "claude", run, commandsDir: path.join(blocked, "commands") });
  assert.deepEqual(result.on, ["Keep in Engram", "prompt-box highlights"]);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].name, "/graph");
  assert.match(describeAddons(result), /Turned on in Claude Code[\s\S]*Could not turn on \/graph/);
});

test("an add-on already on is left alone; highlights on for one folder only are moved to every project", async (t) => {
  const root = await folderWithAddons(t);
  const listed = [
    { id: "co-thinking-box@engram", scope: "user", enabled: true },
    { id: "engram-context-box@engram-context", scope: "local", enabled: true, projectPath: root },
  ];
  const { calls, run } = fakeClaude({ listed });
  const result = enableAddons(root, { claude: "claude", run });
  assert.deepEqual(result.already, ["Keep in Engram"]);
  assert.deepEqual(result.on, ["prompt-box highlights"]);
  assert.equal(result.graph, null, "a stand-in for Claude Code writes no command unless it names a folder");
  assert.equal(calls.some((args) => args.includes("co-thinking-box@engram")), false);
  assert.deepEqual(calls.slice(-2), [
    ["install", "engram-context-box@engram-context", "--scope", "user"],
    ["uninstall", "engram-context-box@engram-context", "--scope", "local"],
  ]);

  // On for another folder only: not counted, and that folder's install is not touched.
  const other = fakeClaude({ listed: [listed[0], { ...listed[1], projectPath: path.join(os.tmpdir(), "some-other-engram") }] });
  enableAddons(root, { claude: "claude", run: other.run });
  assert.equal(other.calls.some((args) => args[0] === "uninstall"), false);

  const allOn = fakeClaude({ listed: [listed[0], { ...listed[1], scope: "user", projectPath: undefined }] });
  const again = enableAddons(root, { claude: "claude", run: allOn.run });
  assert.deepEqual(again, { claude: true, on: [], already: ["Keep in Engram", "prompt-box highlights"], failed: [], graph: null });
  assert.deepEqual(allOn.calls, [["list"]]);
  assert.equal(describeAddons(again), "Engram's Claude Code add-ons are already on.");
});

test("a refusal or a missing add-on is reported in plain words, and the other add-on still turns on", async (t) => {
  const root = await folderWithAddons(t);
  const refused = enableAddons(root, { claude: "claude", run: fakeClaude({ fail: "engram-context-box@engram-context" }).run });
  assert.deepEqual(refused.on, ["Keep in Engram"]);
  assert.deepEqual(refused.failed, [{ name: "prompt-box highlights", reason: "Plugin not found in marketplace" }]);
  assert.match(describeAddons(refused), /Could not turn on prompt-box highlights: Plugin not found in marketplace/);

  await fs.rm(path.join(root, "bin/engram-context-box"), { recursive: true });
  const missing = enableAddons(root, { claude: "claude", run: fakeClaude().run });
  assert.deepEqual(missing.failed, [{ name: "prompt-box highlights", reason: "bin/engram-context-box is missing from this folder" }]);
});

test("without Claude Code nothing is run and the person is told the one command for later", async (t) => {
  const root = await folderWithAddons(t);
  const result = enableAddons(root, { claude: null, run: () => assert.fail("nothing may run") });
  assert.deepEqual(result, { claude: false, on: [], already: [], failed: [], graph: null });
  assert.match(describeAddons(result), /Claude Code was not found[\s\S]*node bin\/personal-knowledge-base\.mjs addons/);
});

test("Claude Code is found by name, on PATH, or not at all, and never during a test run", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "engram-claude-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const command = path.join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  await fs.writeFile(command, "", { mode: 0o755 });
  const home = path.join(dir, "home");

  assert.equal(findClaude({ ENGRAM_CLAUDE_CLI: "off", PATH: dir, HOME: home }), null);
  assert.equal(findClaude({ ENGRAM_CLAUDE_CLI: "/somewhere/claude", NODE_TEST_CONTEXT: "child" }), "/somewhere/claude");
  assert.equal(findClaude({ PATH: dir, HOME: home, NODE_TEST_CONTEXT: "child" }), null);
  assert.equal(findClaude({ PATH: dir, HOME: home }), command);
  assert.equal(findClaude({ PATH: path.join(dir, "empty"), HOME: home }), null);
});

test("a new Engram gets its Claude Code settings, and an existing one gets them on update", async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "engram-claude-setup-"));
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const workspace = path.join(tempRoot, "vault");
  const init = spawnSync(process.execPath, [initializer, "init", workspace], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  // Under a test run Claude Code is never looked for, so init says so and changes nothing outside the folder.
  assert.match(init.stdout, /Claude Code was not found/);

  const settings = JSON.parse(await fs.readFile(path.join(workspace, ".claude", "settings.json"), "utf8"));
  assert.match(settings.hooks.UserPromptSubmit[0].hooks[0].command, /bin\/engram-context\.mjs" --hook$/);
  for (const addon of ADDONS) {
    const list = JSON.parse(await fs.readFile(path.join(workspace, addon.dir, ".claude-plugin", "marketplace.json"), "utf8"));
    assert.equal(`${list.plugins[0].name}@${list.name}`, addon.id, `${addon.dir} lists ${addon.id}`);
  }

  // An Engram set up before this had no .claude folder: the update adds it and keeps a changed one.
  const { applyUpdate } = await import("./engram-update.mjs");
  await fs.rm(path.join(workspace, ".claude"), { recursive: true });
  const state = JSON.parse(await fs.readFile(path.join(workspace, ".engram", "installed.json"), "utf8"));
  for (const rel of Object.keys(state.files)) if (rel.startsWith(".claude/")) delete state.files[rel];
  await fs.writeFile(path.join(workspace, ".engram", "installed.json"), JSON.stringify(state));
  const added = applyUpdate(repoRoot, workspace, null);
  assert.ok(added.added.includes(".claude/settings.json"));

  await fs.writeFile(path.join(workspace, ".claude", "settings.json"), '{"mine":true}\n');
  const kept = applyUpdate(repoRoot, workspace, null);
  assert.deepEqual(kept.updated, []);
  assert.equal(await fs.readFile(path.join(workspace, ".claude", "settings.json"), "utf8"), '{"mine":true}\n');
});
