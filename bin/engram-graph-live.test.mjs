import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildContext } from "./engram-context.mjs";
import { LIVE_API, buildGraph as promptGraph, renderGraphPage, writeGraphPage } from "./engram-graph.mjs";
import { contextElsewhere, hasOwnEngramHook, hookText, promptContext, sentPageIds, startLiveGraph } from "./engram-graph-live.mjs";
import net from "node:net";

const here = path.dirname(fileURLToPath(import.meta.url));

function write(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// An invented workspace. The context command and graph code are copied in, so the hook can be run
// exactly as Claude Code runs it, in its own process, against these pages.
function fixture() {
  // The real path: through a linked folder (macOS /var) the command would not see itself run directly.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "engram-live-")));
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  for (const file of ["engram-context.mjs", "engram-graph.mjs", "engram-graph-live.mjs"]) fs.copyFileSync(path.join(here, file), path.join(root, "bin", file));
  const w = "wiki/main";
  write(root, `${w}/positions/tide-thesis.md`, `---
type: position
title: Tide thesis
updated: 2026-10-05
current_since: 2026-10-01
status: active
aliases:
  - Tide
---

# Tide thesis

## Claim

Maps should stay quiet until asked.

## Current view

Quiet maps beat busy dashboards. See [[../concepts/quiet-maps]].

## Thread

- **2026-08-02:** Earlier, every signal belonged on the dashboard — changed after field tests.
`);
  write(root, `${w}/concepts/quiet-maps.md`, `---
type: concept
title: Quiet maps
updated: 2026-10-03
---

# Quiet maps

## Summary

A map that shows little until the reader points at something. Used by [[../positions/tide-thesis]].
`);
  write(root, `${w}/concepts/signal-design.md`, `---
type: concept
title: Signal design
updated: 2026-09-01
---

# Signal design

## Summary

How a product decides what deserves attention. Related to [[quiet-maps]].
`);
  write(root, `${w}/entities/acme-labs.md`, `---
type: entity
title: Acme Labs
updated: 2026-07-01
---

# Acme Labs

## Summary

A made-up company for tests.
`);
  write(root, `${w}/notes/Tide Field Notes.md`, `---
type: note
title: Tide Field Notes
created: 2026-10-02
---

# Tide Field Notes

Watching people use [[../concepts/quiet-maps]] in the field.
`);
  write(root, `${w}/sources/Harbor Report.md`, `---
type: source
title: Harbor Report
published: 2026-09
---

# Harbor Report

## My take

_None yet._

## What's in this source

A report on [[../concepts/signal-design]] at sea.

## Source

x
`);
  return root;
}

function runHook(root, prompt) {
  const out = spawnSync(process.execPath, [path.join(root, "bin", "engram-context.mjs"), "--hook"], { input: JSON.stringify({ prompt }), encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout;
}

const PROMPTS = [
  "sketch quiet maps for the Tide launch with Acme Labs",
  "compare signal design and quiet maps",
  "what changed in the Tide thesis",
  "fix the failing build",
];

test("sentPageIds reads page paths with spaces and the Connects both line, not reasons", () => {
  const text = [
    "Engram context for this prompt (from wiki/main).",
    "Current views:",
    "- wiki/main/positions/tide-thesis.md (since 2026-10-01): Maps stay quiet. (you named \"Tide\")",
    "Read first:",
    "- wiki/main/notes/Tide Field Notes.md (your note, 2026-10-02) (through concepts/quiet-maps)",
    "Connects both: concepts/quiet-maps, concepts/signal-design",
  ].join("\n");
  assert.deepEqual(sentPageIds(text), ["positions/tide-thesis", "notes/Tide Field Notes", "concepts/quiet-maps", "concepts/signal-design"]);
  assert.deepEqual(sentPageIds(""), []);
});

test("sentPageIds reads wiki pages only; a file outside the wiki is never lit", () => {
  const text = "Read first:\n- wiki/main/concepts/quiet-maps.md\n- artifact/Tide pass 3.md\n";
  assert.deepEqual(sentPageIds(text), ["concepts/quiet-maps"]);
});

test("lit pages equal the pages the hook itself sends, run as Claude Code runs it", async () => {
  const root = fixture();
  for (const prompt of PROMPTS) {
    const { sent } = await promptContext(root, prompt);
    const hookOut = runHook(root, prompt);
    // Pages the hook names: its list lines, and its "since this view" / "newer than this view" lines under a current view.
    const listed = hookOut.split("\n").map((line) => line.match(/^- wiki\/main\/(.+?)\.md/)?.[1] ?? line.match(/^\s+(?:since this view|newer than this view) \([^)]*\): wiki\/main\/(.+?)\.md \(/)?.[1]).filter(Boolean);
    for (const id of listed) assert.ok(sent.includes(id), `${prompt}: ${id} is sent but not lit`);
    const connects = (hookOut.match(/^Connects both: (.+)$/m)?.[1] ?? "").split(", ").filter(Boolean);
    for (const id of sent) assert.ok(hookOut.includes(`wiki/main/${id}.md`) || connects.includes(id), `${prompt}: ${id} is lit but not sent`);
    assert.ok(sent.length === new Set([...listed, ...connects]).size, `${prompt}: lit and sent have the same number of pages`);
    if (!hookOut.trim()) assert.deepEqual(sent, [], `${prompt}: nothing is sent, so nothing is lit`);
  }
});

test("marks are every word the command matched, each with a page it sends when it has one", async () => {
  const root = fixture();
  const prompt = "sketch quiet maps for the Tide launch with Acme Labs";
  const { marks, sent } = await promptContext(root, prompt);
  assert.deepEqual(marks.map((m) => prompt.slice(m.start, m.end)), ["quiet maps", "Tide", "Acme Labs"]);
  assert.deepEqual(marks.map((m) => m.page), ["concepts/quiet-maps", "positions/tide-thesis", "entities/acme-labs"]);
  for (const m of marks) assert.ok(sent.includes(m.page), `${m.page} is a page the hook sends`);
  // A word whose pages are all unsent still marks its own page.
  const terms = buildContext(root, prompt, {}).terms;
  for (const t of terms) {
    const mark = marks.find((m) => m.start === t.start);
    assert.ok(mark && t.pages.includes(mark.page), `${t.text} is marked with one of its own pages`);
  }
  const both = "compare signal design and quiet maps";
  assert.deepEqual((await promptContext(root, both)).marks.map((m) => both.slice(m.start, m.end)), ["signal design", "quiet maps"]);
  assert.deepEqual((await promptContext(root, "")).marks, []);
  assert.deepEqual((await promptContext(root, "fix the failing build")).marks, []);
});

test("the snapshot page stays a snapshot; the live page follows the service", async () => {
  const root = fixture();
  const file = await writeGraphPage(root);
  assert.match(fs.readFileSync(file, "utf8"), /const LIVE = false;/);
  const html = renderGraphPage({ generated: "x", nodes: [{ id: "a", type: "concepts", title: "Costs $& more", tags: [], summary: "$1", degree: 0 }], links: [] }, { live: true });
  assert.match(html, /const LIVE = true;/);
  assert.ok(html.includes("Costs $& more") && html.includes('"summary":"$1"'), "page text is inlined as written");
});

function request(port, method, route, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: route, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

function events(port) {
  const seen = [];
  const waiters = [];
  const req = http.get({ host: "127.0.0.1", port, path: "/events", headers: { host: `127.0.0.1:${port}` } }, (res) => {
    let buffer = "";
    res.on("data", (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const event = block.match(/^event: (.+)$/m)?.[1];
        const data = block.match(/^data: (.+)$/m)?.[1];
        if (!event) continue;
        seen.push({ event, raw: data, data: JSON.parse(data) });
        for (const w of [...waiters]) if (w.match(seen.at(-1))) { waiters.splice(waiters.indexOf(w), 1); w.resolve(seen.at(-1)); }
      }
    });
  });
  return {
    seen,
    next: (match) => new Promise((resolve) => {
      const found = seen.find(match);
      if (found) return resolve(found);
      waiters.push({ match, resolve });
    }),
    close: () => req.destroy(),
  };
}

const JSON_HEADERS = { "content-type": "application/json" };

test("the service answers only on this computer, for a session in any project, and never passes the draft to the page", async () => {
  const root = fixture();
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "not-engram-")));
  const live = await startLiveGraph(root, { port: 0, watch: false });
  try {
    const page = await request(live.port, "GET", "/");
    assert.equal(page.status, 200);
    assert.match(page.text, /const LIVE = true;/);

    const foreign = await request(live.port, "GET", "/graph.json", { headers: { host: "example.com" } });
    assert.equal(foreign.status, 403, "another site's name in Host is refused");
    const form = await request(live.port, "POST", "/draft", { body: "text=hi", headers: { "content-type": "text/plain" } });
    assert.equal(form.status, 415, "only JSON is accepted");

    const stream = events(live.port);
    await stream.next((e) => e.event === "state");
    const draft = "sketch quiet maps for the Tide launch with Acme Labs";

    // A session in another project: the graph is on for it too, read from this Engram folder.
    const there = JSON.parse((await request(live.port, "POST", "/folder", { body: { folder: elsewhere }, headers: JSON_HEADERS })).text);
    assert.deepEqual({ on: there.on, same: there.same }, { on: true, same: false });
    const far = JSON.parse((await request(live.port, "POST", "/draft", { body: { text: draft, folder: elsewhere }, headers: JSON_HEADERS })).text);
    assert.deepEqual(far.marks.map((m) => draft.slice(m.start, m.end)), ["quiet maps", "Tide", "Acme Labs"]);
    const farLit = await stream.next((e) => e.event === "lit" && e.data.ids.length > 0);
    assert.deepEqual(farLit.data.ids, (await promptContext(root, draft)).sent, "the same pages light as in the Engram folder");

    // There, nothing else sends the context, so the service hands out the hook's own text, told
    // where the Engram folder is. What is lit is what that text names.
    const handed = JSON.parse((await request(live.port, "POST", "/context", { body: { text: draft, folder: elsewhere }, headers: JSON_HEADERS })).text).text;
    const own = (await hookText(root, draft)).trim();
    assert.equal(handed, `Engram folder: ${root}\nThe wiki paths and commands below are relative to that folder, not to this project.\n${own}`);
    assert.deepEqual(sentPageIds(handed), farLit.data.ids);
    assert.equal(await contextElsewhere(root, "nothing here matches zzqx"), "", "no context, no text");
    // In the Engram folder the folder's own hook sends it: a second copy is never handed out.
    assert.deepEqual(JSON.parse((await request(live.port, "POST", "/context", { body: { text: draft, folder: root }, headers: JSON_HEADERS })).text), { text: "", own: true });
    await request(live.port, "POST", "/clear", { body: { folder: elsewhere }, headers: JSON_HEADERS });
    await stream.next((e) => e.event === "lit" && e.data.ids.length === 0);

    const here = JSON.parse((await request(live.port, "POST", "/folder", { body: { folder: root }, headers: JSON_HEADERS })).text);
    assert.equal(here.same, true);
    assert.equal(here.on, true);
    assert.ok(here.instance, "a restarted service can be told from the one before");
    const answer = await request(live.port, "POST", "/draft", { body: { text: draft, folder: root }, headers: JSON_HEADERS });
    assert.equal(answer.status, 200);
    const reply = JSON.parse(answer.text);
    assert.deepEqual(reply.marks.map((m) => draft.slice(m.start, m.end)), ["quiet maps", "Tide", "Acme Labs"]);
    const lit = await stream.next((e) => e.event === "lit" && e.data.ids.length > 0);
    assert.deepEqual(lit.data.ids, (await promptContext(root, draft)).sent);
    assert.equal(reply.sent, lit.data.ids.length);

    await request(live.port, "POST", "/select", { body: { id: "concepts/quiet-maps", folder: root }, headers: JSON_HEADERS });
    const selected = await stream.next((e) => e.event === "select");
    assert.equal(selected.data.id, "concepts/quiet-maps");

    await request(live.port, "POST", "/clear", { body: { folder: root }, headers: JSON_HEADERS });
    await stream.next((e) => e.event === "lit" && e.data.ids.length === 0);
    // The clear also ends the prompt's selection: open pages deselect, and a page opened later
    // (a refresh) starts with nothing selected.
    assert.equal((await stream.next((e) => e.event === "select" && e.data.id === null)).data.id, null);
    const reopened = events(live.port);
    const fresh = await reopened.next((e) => e.event === "state");
    assert.equal(fresh.data.selected, null);
    reopened.close();

    // A new draft that no longer marks the selected page drops the selection too.
    await request(live.port, "POST", "/draft", { body: { text: draft, folder: root }, headers: JSON_HEADERS });
    await request(live.port, "POST", "/select", { body: { id: "concepts/quiet-maps", folder: root }, headers: JSON_HEADERS });
    await stream.next((e) => e.event === "select" && e.data.id === "concepts/quiet-maps");
    await request(live.port, "POST", "/draft", { body: { text: "nothing here matches zzqx", folder: root }, headers: JSON_HEADERS });
    await stream.next((e) => e.event === "select" && e.data.id === null);
    assert.equal(live.state.selected, null);
    await request(live.port, "POST", "/clear", { body: { folder: root }, headers: JSON_HEADERS });

    for (const e of stream.seen) assert.ok(!String(e.raw).includes("sketch") && !String(e.raw).includes("launch"), `the page never receives the draft (${e.event})`);
    stream.close();
  } finally {
    await live.close();
  }
});

// The settings Engram ships: the hook that sends the context on every prompt.
const HOOK_SETTINGS = JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/bin/engram-context.mjs" --hook' }] }] } });
const tempFolder = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
const post = async (port, route, body) => {
  const answer = await request(port, "POST", route, { body, headers: JSON_HEADERS });
  return { status: answer.status, json: JSON.parse(answer.text) };
};

test("which sessions are served: ordinary projects yes, a folder with its own Engram hook never, so no prompt gets two contexts", async () => {
  const root = fixture();
  const draft = "sketch quiet maps for the Tide launch with Acme Labs";

  const project = tempFolder("plain-project-");
  // A second Engram, as a task lane or another person's Engram is: its own hook sends its own context.
  const lane = tempFolder("engram-lane-");
  fs.mkdirSync(path.join(lane, "bin"));
  fs.mkdirSync(path.join(lane, ".claude"));
  fs.writeFileSync(path.join(lane, "bin", "engram-context.mjs"), "// its own command\n");
  fs.writeFileSync(path.join(lane, ".claude", "settings.json"), HOOK_SETTINGS);
  // Look-alikes that have no hook of their own, so nothing else sends context there.
  const commandOnly = tempFolder("command-only-");
  fs.mkdirSync(path.join(commandOnly, "bin"));
  fs.writeFileSync(path.join(commandOnly, "bin", "engram-context.mjs"), "// copied, never hooked\n");
  const otherSettings = tempFolder("other-settings-");
  fs.mkdirSync(path.join(otherSettings, "bin"));
  fs.mkdirSync(path.join(otherSettings, ".claude"));
  fs.writeFileSync(path.join(otherSettings, "bin", "engram-context.mjs"), "// copied\n");
  fs.writeFileSync(path.join(otherSettings, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: [] } }));
  const brokenSettings = tempFolder("broken-settings-");
  fs.mkdirSync(path.join(brokenSettings, ".claude"));
  fs.writeFileSync(path.join(brokenSettings, ".claude", "settings.json"), "{ not json");
  // The same folders reached through a link, as a synced or renamed path is.
  const links = tempFolder("links-");
  fs.symlinkSync(root, path.join(links, "engram"));
  fs.symlinkSync(lane, path.join(links, "lane"));
  fs.symlinkSync(project, path.join(links, "project"));
  const gone = path.join(links, "deleted-project");

  assert.equal(hasOwnEngramHook(lane), true);
  for (const folder of [project, commandOnly, otherSettings, brokenSettings, gone]) assert.equal(hasOwnEngramHook(folder), false, folder);

  const live = await startLiveGraph(root, { port: 0, watch: false });
  try {
    const stream = events(live.port);
    await stream.next((e) => e.event === "state");

    // Never served: the lane, by its path or a link to it, and a request that names no folder.
    for (const folder of [lane, path.join(links, "lane"), undefined, "", 42, null]) {
      const label = JSON.stringify(folder);
      const asked = await post(live.port, "/folder", { folder });
      assert.deepEqual({ on: asked.json.on, same: asked.json.same }, { on: false, same: false }, `/folder ${label}`);
      for (const route of ["/draft", "/select", "/clear", "/context"]) {
        const refused = await post(live.port, route, { text: draft, id: "concepts/quiet-maps", folder });
        assert.equal(refused.status, 409, `${route} ${label} is refused`);
        assert.equal(refused.json.text, undefined, `${route} ${label} hands out no context`);
      }
    }
    assert.equal(stream.seen.filter((e) => e.event !== "state").length, 0, "nothing from an unserved folder reached the page");

    // The Engram folder, by its path or a link: served, and never handed a second context.
    for (const folder of [root, path.join(links, "engram")]) {
      assert.deepEqual((await post(live.port, "/folder", { folder })).json.same, true, folder);
      assert.deepEqual((await post(live.port, "/context", { text: draft, folder })).json, { text: "", own: true }, folder);
    }

    // Ordinary projects, look-alikes, a link and a folder that no longer exists: served alike.
    const expected = await contextElsewhere(root, draft);
    assert.match(expected, /^Engram folder: /);
    for (const folder of [project, commandOnly, otherSettings, brokenSettings, path.join(links, "project"), gone]) {
      const asked = (await post(live.port, "/folder", { folder })).json;
      assert.deepEqual({ on: asked.on, same: asked.same }, { on: true, same: false }, folder);
      const drafted = await post(live.port, "/draft", { text: draft, folder, session: "s" });
      assert.equal(drafted.status, 200, folder);
      const lit = await stream.next((e) => e.event === "lit" && e.data.ids.length > 0);
      const handed = (await post(live.port, "/context", { text: draft, folder })).json.text;
      assert.equal(handed, expected, `${folder}: every project is handed the same text`);
      assert.deepEqual(sentPageIds(handed), lit.data.ids, `${folder}: what is lit is what is sent`);
      await post(live.port, "/clear", { folder, session: "s" });
      await stream.next((e) => e.event === "lit" && e.data.ids.length === 0);
    }
    stream.close();
  } finally {
    await live.close();
  }
});

test("another project is sent pages only: Engram's new-term question stays in the Engram folder", async () => {
  const root = fixture();
  const project = tempFolder("plain-project-");
  const asking = 'sketch quiet maps and "zorblax drift" for the Tide launch';
  const onlyNew = 'what is "zorblax drift" exactly';

  // In the Engram folder the hook asks about the new term, and asks even when nothing matched.
  assert.match(await hookText(root, asking), /New term check: "zorblax drift"/);
  assert.match(await hookText(root, onlyNew), /New term check: "zorblax drift"/);

  // Elsewhere: the same pages, no question; and no text at all when the question was all there was.
  const elsewhere = await contextElsewhere(root, asking);
  assert.doesNotMatch(elsewhere, /New term check|Alias check|Ask the user/);
  assert.deepEqual(sentPageIds(elsewhere), sentPageIds(await hookText(root, "sketch quiet maps for the Tide launch")));
  assert.equal(await contextElsewhere(root, onlyNew), "");
  assert.equal(await contextElsewhere(root, ""), "");
  assert.equal(await contextElsewhere(root, "   \n  "), "");

  const live = await startLiveGraph(root, { port: 0, watch: false });
  try {
    const stream = events(live.port);
    await stream.next((e) => e.event === "state");
    assert.equal((await post(live.port, "/context", { text: onlyNew, folder: project })).json.text, "");
    const handed = (await post(live.port, "/context", { text: asking, folder: project })).json.text;
    assert.equal(handed, elsewhere);
    // The lit pages for that project are read the same way, so they match what it sends.
    await post(live.port, "/draft", { text: asking, folder: project, session: "p" });
    const lit = await stream.next((e) => e.event === "lit" && e.data.ids.length > 0);
    assert.deepEqual(lit.data.ids, sentPageIds(handed));
    assert.deepEqual((await promptContext(root, asking, { checks: false })).sent, lit.data.ids);
    stream.close();
  } finally {
    await live.close();
  }
});

test("two sessions in different projects: a send in one never clears the other's lit pages", async () => {
  const root = fixture();
  const one = tempFolder("project-one-");
  const two = tempFolder("project-two-");
  const live = await startLiveGraph(root, { port: 0, watch: false });
  try {
    const stream = events(live.port);
    await stream.next((e) => e.event === "state");
    await post(live.port, "/draft", { text: "sketch quiet maps", folder: one, session: "one" });
    await stream.next((e) => e.event === "lit" && e.data.ids.length > 0);
    assert.deepEqual((await post(live.port, "/clear", { folder: two, session: "two" })).json, { ok: true, kept: true });
    assert.ok(live.state.lit.length > 0, "project one's draft is still lit");
    assert.equal((await post(live.port, "/clear", { folder: one, session: "one" })).json.kept, undefined);
    assert.equal(live.state.lit.length, 0);
    stream.close();
  } finally {
    await live.close();
  }
});

test("each draft is read by the context command on disk, so a changed command shows at once", async () => {
  const root = fixture();
  const live = await startLiveGraph(root, { port: 0, watch: false });
  try {
    const draft = "sketch quiet maps for the Tide launch with Acme Labs";
    const before = JSON.parse((await request(live.port, "POST", "/draft", { body: { text: draft, folder: root }, headers: JSON_HEADERS })).text);
    assert.ok(before.sent > 1);
    // Need 2 changes the ranking while the service runs: here the command now sends one page.
    fs.writeFileSync(path.join(root, "bin", "engram-context.mjs"), [
      'if (process.argv.includes("--json")) process.stdout.write(JSON.stringify({ terms: [] }));',
      'else process.stdout.write("Engram context for this prompt (from wiki/main).\\nRead first:\\n- wiki/main/entities/acme-labs.md (entity)\\n");',
    ].join("\n"));
    const stream = events(live.port);
    await stream.next((e) => e.event === "state");
    const after = JSON.parse((await request(live.port, "POST", "/draft", { body: { text: draft, folder: root }, headers: JSON_HEADERS })).text);
    assert.equal(after.sent, 1);
    assert.deepEqual(after.marks, []);
    const lit = await stream.next((e) => e.event === "lit");
    assert.deepEqual(lit.data.ids, ["entities/acme-labs"]);
    assert.equal(runHook(root, draft).includes("wiki/main/entities/acme-labs.md"), true, "the hook itself sends the same");
    stream.close();
  } finally {
    await live.close();
  }
});

test("the page is the map alone: no left panel, and the lines that say what is sent are still there", async () => {
  const root = fixture();
  for (const live of [true, false]) {
    const html = renderGraphPage({ ...(await promptGraph(root)), workspace: "fixture" }, { live });
    for (const gone of ["in</em> your Engram", "Show on the map", "Most connected ideas", "Find a page or topic", 'class="rail"', 'id="search"', 'id="index"', 'id="lede"']) {
      assert.ok(!html.includes(gone), `${gone} is gone (live ${live})`);
    }
    assert.ok(!/id="drafts"|agent draft/i.test(html), `no agent drafts line (live ${live})`);
    for (const id of ["status", "live", "freshness", "pasted", "stale", "panel", "empty", "graph"]) {
      assert.ok(html.includes(`id="${id}"`), `#${id} is on the page (live ${live})`);
    }
    // The page script still parses: a leftover name from the removed panel would break the whole map.
    const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
    assert.doesNotThrow(() => new Function(script), `the page script parses (live ${live})`);
    for (const name of ["searchBox", "renderLede", "renderIndex", "renderTop", "renderResults", "railWidth", "enabled."]) {
      assert.ok(!script.includes(name), `${name} is not left in the script`);
    }
  }
});

test("the service stops by itself once no graph page has been open for a while", async () => {
  const root = fixture();
  let stopped = false;
  const live = await startLiveGraph(root, { port: 0, watch: false, idleStopMs: 300, onStop: () => { stopped = true; } });
  const stream = events(live.port);
  await stream.next((e) => e.event === "state");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(stopped, false, "it keeps running while a page is open");
  stream.close();
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(stopped, true, "it stops after the last page closed");
  const gone = await request(live.port, "GET", "/health").catch((error) => error);
  assert.equal(gone.code, "ECONNREFUSED");
});

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// What the Engram Graph app runs: node <folder>/bin/engram-graph.mjs <folder>. --no-open keeps the
// test from opening a browser, and --port from touching the user's own graph.
function openFromApp(root, port) {
  return spawnSync(process.execPath, [path.join(root, "bin", "engram-graph.mjs"), root, "--no-open", "--port", String(port)], { encoding: "utf8", timeout: 20000 });
}

test("opening Engram Graph starts the service and returns; opening again reuses it; another folder replaces it", async () => {
  const root = fixture();
  const other = fixture();
  const port = await freePort();
  try {
    const first = openFromApp(root, port);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), `http://127.0.0.1:${port}/`, "it opens the live page, not a snapshot");
    const health = JSON.parse((await request(port, "GET", "/health")).text);
    assert.equal(health.service, "engram-graph-live");
    assert.equal(health.root, root);

    assert.equal(health.api, LIVE_API, "it says what it answers");
    const again = openFromApp(root, port);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse((await request(port, "GET", "/health")).text).pid, health.pid, "the running service is reused");

    const switched = openFromApp(other, port);
    assert.equal(switched.status, 0, switched.stderr);
    const now = JSON.parse((await request(port, "GET", "/health")).text);
    assert.equal(now.root, other);
    assert.notEqual(now.pid, health.pid);
  } finally {
    await request(port, "POST", "/quit", { body: {}, headers: JSON_HEADERS }).catch(() => {});
  }
});

test("a service left running from older code is replaced when the graph is opened", async () => {
  const root = fixture();
  // What the service from before it answered every project says: no `api`. It runs in its own
  // process, as the real one does, and prints its port.
  const script = `
    const http = require("node:http");
    const old = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/quit") { res.end("{}"); setImmediate(() => process.exit(0)); return; }
      res.end(JSON.stringify({ ok: true, service: "engram-graph-live", root: ${JSON.stringify(root)}, pid: 1 }));
    });
    old.listen(0, "127.0.0.1", () => console.log(old.address().port));`;
  const old = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  const port = Number(await new Promise((resolve) => old.stdout.once("data", (chunk) => resolve(String(chunk).trim()))));
  try {
    const opened = openFromApp(root, port);
    assert.equal(opened.status, 0, opened.stderr);
    assert.equal(opened.stdout.trim(), `http://127.0.0.1:${port}/`);
    const health = JSON.parse((await request(port, "GET", "/health")).text);
    assert.deepEqual({ api: health.api, root: health.root }, { api: LIVE_API, root });
    assert.notEqual(health.pid, 1);
  } finally {
    await request(port, "POST", "/quit", { body: {}, headers: JSON_HEADERS }).catch(() => {});
    old.kill();
  }
});

test("when the port is held by something else, opening falls back to the snapshot page", async () => {
  const root = fixture();
  const holder = http.createServer((req, res) => res.end("not engram"));
  await new Promise((resolve) => holder.listen(0, "127.0.0.1", resolve));
  try {
    const opened = openFromApp(root, holder.address().port);
    assert.equal(opened.status, 0, opened.stderr);
    const file = opened.stdout.trim();
    assert.match(file, /engram-graph-.+\.html$/);
    assert.match(fs.readFileSync(file, "utf8"), /const LIVE = false;/);
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
});

test("a send clears only the session whose draft is lit; no agent drafts travel with the lit pages", async () => {
  const root = fixture();
  const live = await startLiveGraph(root, { port: 0, watch: false });
  try {
    const stream = events(live.port);
    await stream.next((e) => e.event === "state");
    const post = (route, body) => request(live.port, "POST", route, { body: { folder: root, ...body }, headers: JSON_HEADERS });
    await post("/draft", { text: "sketch quiet maps for the Tide launch", session: "A" });
    await post("/draft", { text: "compare signal design and quiet maps", session: "C" });
    const cLit = await stream.next((e) => e.event === "lit" && e.data.rev === 2);
    assert.ok(cLit.data.ids.length > 0);
    assert.ok(!("drafts" in cLit.data));
    await post("/draft", { text: "compare signal design and quiet maps [Pasted text #1 +29 lines]", session: "C", pastes: 1 });
    const withPaste = await stream.next((e) => e.event === "lit" && e.data.rev === 3);
    assert.equal(withPaste.data.pastes, 1, "the page is told a folded paste is not read");
    const kept = JSON.parse((await post("/clear", { session: "A" })).text);
    assert.equal(kept.kept, true, "A's send leaves C's draft lit");
    assert.equal(stream.seen.filter((e) => e.event === "lit").length, 3, "nothing was broadcast");
    await post("/clear", { session: "C" });
    const cleared = await stream.next((e) => e.event === "lit" && e.data.ids.length === 0);
    assert.ok(!("drafts" in cleared.data));
    assert.equal(cleared.data.pastes, 0);
    stream.close();
  } finally {
    await live.close();
  }
});
