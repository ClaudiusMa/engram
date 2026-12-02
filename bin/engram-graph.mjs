// Knowledge graph for an Engram workspace.
// Opening it starts the live graph service (bin/engram-graph-live.mjs) for this folder, or reuses
// the one already running, and opens its page. If the service cannot start, it writes a snapshot
// page to the system temp folder instead. Either way the view matches the Markdown on disk, and
// nothing is written to the workspace.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LIVE_PORT = 47830;
// What the live service answers. 2: a session in any project, and /context. 3: a folder with its
// own Engram hook is not served, other projects are sent pages only, and the page has no left
// panel. A running service that says anything else is from older code on disk and is replaced
// when the graph is opened.
export const LIVE_API = 3;
const LIVE_START_MS = 8000;

// Folders shown in the graph. raw/ holds originals and human-skills/ stays behind its own gate.
export const PAGE_TYPES = ["concepts", "entities", "positions", "questions", "projects", "sources", "notes"];
const SKIPPED_FILES = new Set(["index.md", "log.md"]);
const LINK_PATTERN = /\[\[([^\]\n]+?)\]\]/g;

export async function buildGraph(root) {
  const wikiRoot = path.join(root, "wiki", "main");
  const pages = [];

  for (const type of PAGE_TYPES) {
    for (const file of await listMarkdown(path.join(wikiRoot, type))) {
      const text = await fs.readFile(file, "utf8");
      pages.push(parsePage(wikiRoot, type, file, text));
    }
  }

  const byPath = new Map(pages.map((page) => [page.id, page]));
  const byName = new Map();
  for (const page of pages) {
    for (const key of [page.basename, page.title, ...page.aliases]) {
      const normalized = normalize(key);
      if (normalized && !byName.has(normalized)) byName.set(normalized, page);
    }
  }

  const edgeKeys = new Set();
  const links = [];
  for (const page of pages) {
    for (const target of page.rawLinks) {
      const resolved = resolveLink(page, target, byPath, byName);
      if (!resolved || resolved === page) continue;
      const key = [page.id, resolved.id].sort().join("\u0000");
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      links.push({ source: page.id, target: resolved.id });
    }
  }

  const degree = new Map();
  for (const link of links) {
    degree.set(link.source, (degree.get(link.source) ?? 0) + 1);
    degree.set(link.target, (degree.get(link.target) ?? 0) + 1);
  }

  return {
    generated: new Date().toISOString(),
    nodes: pages.map(({ rawLinks, basename, aliases, ...node }) => ({ ...node, degree: degree.get(node.id) ?? 0 })),
    links,
  };
}

export async function listMarkdown(directory) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listMarkdown(full)));
    else if (entry.isFile() && entry.name.endsWith(".md") && !SKIPPED_FILES.has(entry.name)) files.push(full);
  }
  return files;
}

function parsePage(wikiRoot, type, file, text) {
  const { data, body } = splitFrontmatter(text);
  const basename = path.basename(file, ".md");
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();

  return {
    id: path.relative(wikiRoot, file).split(path.sep).join("/").replace(/\.md$/, ""),
    type,
    title: scalar(data.title) || heading || basename,
    tags: list(data.tags),
    status: scalar(data.status),
    updated: scalar(data.updated) || scalar(data.created),
    summary: summarize(body),
    basename,
    aliases: list(data.aliases),
    rawLinks: [...text.matchAll(LINK_PATTERN)].map((match) => match[1]),
  };
}

export function splitFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { data: {}, body: text };

  const data = {};
  let currentKey = null;
  for (const line of match[1].split(/\r?\n/)) {
    const item = line.match(/^\s+-\s+(.*)$/);
    if (item && currentKey) {
      if (!Array.isArray(data[currentKey])) data[currentKey] = [];
      data[currentKey].push(item[1]);
      continue;
    }
    const pair = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (pair) {
      currentKey = pair[1];
      data[currentKey] = pair[2];
    }
  }
  return { data, body: text.slice(match[0].length) };
}

export function scalar(value) {
  if (typeof value !== "string") return "";
  return unquote(value.trim());
}

export function list(value) {
  if (Array.isArray(value)) return value.map(unquote).filter(Boolean);
  if (typeof value !== "string" || !value.trim()) return [];
  const inline = value.trim().replace(/^\[|\]$/g, "");
  return inline.split(",").map(unquote).filter(Boolean);
}

function unquote(value) {
  return value.trim().replace(/^["']|["']$/g, "").trim();
}

// First prose paragraph, preferring a Summary section, with link syntax flattened.
export function summarize(body) {
  const section = body.match(/^##\s+(?:Summary|What's in this source)\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m)?.[1] ?? body;
  const paragraph = section
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .find((block) => block && !/^(#|!\[\[|---|\||```)/.test(block));
  if (!paragraph) return "";
  const flat = paragraph
    .replace(/\[\[([^\]|]+?)(?:#[^\]|]*)?\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[(?:[^\]]*\/)?([^\]#|]+)[^\]]*\]\]/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > 360 ? `${flat.slice(0, 357).trimEnd()}…` : flat;
}

export function resolveLink(page, rawTarget, byPath, byName) {
  const target = rawTarget.split("|")[0].split("#")[0].trim().replace(/\.md$/, "");
  if (!target) return null;

  const pageDir = path.posix.dirname(page.id);
  const relative = path.posix.normalize(path.posix.join(pageDir, target));
  if (byPath.has(relative)) return byPath.get(relative);
  if (byPath.has(target)) return byPath.get(target);

  return byName.get(normalize(path.posix.basename(target))) ?? null;
}

export function normalize(value) {
  return (value ?? "").toLowerCase().replace(/[\s_-]+/g, " ").trim();
}

// Writes a fresh, self-contained snapshot page and returns its path.
// The page lives in the system temp folder, never in the workspace.
export async function writeGraphPage(root) {
  const graph = await buildGraph(root);
  graph.workspace = path.basename(root);
  const html = renderGraphPage(graph);

  const directory = path.join(os.tmpdir(), "engram-graph");
  await fs.mkdir(directory, { recursive: true });
  const id = createHash("sha1").update(root).digest("hex").slice(0, 8);
  const file = path.join(directory, `engram-graph-${id}.html`);
  await fs.writeFile(file, html);
  return file;
}

// The page with its data inlined. Live pages also follow the live service (bin/engram-graph-live.mjs).
// Replacers are functions so `$` sequences in page text are never read as replacement patterns.
export function renderGraphPage(graph, { live = false } = {}) {
  const data = JSON.stringify(graph).replace(/</g, "\\u003c");
  return GRAPH_PAGE.replace("/*GRAPH_DATA*/null", () => data).replace("/*LIVE*/false", () => (live ? "true" : "false"));
}

// Opening Engram Graph: the live page when the service runs, otherwise today's snapshot.
export async function openGraph(root, { open = true, port = LIVE_PORT } = {}) {
  const url = await startLiveService(root, { port });
  const target = url ?? (await writeGraphPage(root));
  if (open) openInBrowser(target);
  return target;
}

// Starts the live service for this folder in the background, or reuses the one already running,
// and returns its address. One running for another Engram folder is replaced. Returns null when
// the port is held by something else or the service does not come up.
export async function startLiveService(root, { port = LIVE_PORT } = {}) {
  const real = realpathSync(root);
  const url = `http://127.0.0.1:${port}/`;
  let running = await liveHealth(port);
  if (running?.service === "engram-graph-live" && running.root === real && running.api === LIVE_API) return url;
  if (running?.service === "engram-graph-live") {
    await livePost(port, "/quit");
    if (!(await waitFor(async () => (await liveHealth(port)) === null))) return null;
  } else if (running) {
    return null;
  }
  const service = path.join(path.dirname(fileURLToPath(import.meta.url)), "engram-graph-live.mjs");
  const child = spawn(process.execPath, [service, real, "--port", String(port)], { cwd: real, detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
  const up = await waitFor(async () => {
    running = await liveHealth(port);
    return running?.service === "engram-graph-live" && running.root === real && running.api === LIVE_API;
  });
  return up ? url : null;
}

// What answers on the port: the service's health, `{}` for something else, null for nothing.
function liveHealth(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", headers: { host: `127.0.0.1:${port}` }, timeout: 1000 }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => {
        try { resolve(JSON.parse(text) ?? {}); } catch { resolve({}); }
      });
    });
    req.on("timeout", () => { req.destroy(); resolve({}); });
    req.on("error", (error) => resolve(error.code === "ECONNREFUSED" ? null : {}));
  });
}

function livePost(port, route, body = {}) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: route, headers: { host: `127.0.0.1:${port}`, "content-type": "application/json" }, timeout: 1000 }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
    req.end(data);
  });
}

async function waitFor(check, ms = LIVE_START_MS) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

export function openInBrowser(target) {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", target] : [target];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}

// Visual references (Visor): eagle:MSP0HIXKVFTMG and eagle:MSP0HM65ISMNY for the tight
// editorial sans, italic accent and hairline grid; eagle:MOHNBFTTVSQAL for the big-number
// index and single hot accent; eagle:MKC5Z877TOWXV for dark mode as light on black.
const GRAPH_PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Engram Graph</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 320 320'><style>rect{fill:%23111}%40media (prefers-color-scheme:dark){rect{fill:%23f2f2f0}}</style><rect x='126' y='126' width='68' height='68'/><rect x='126' y='252' width='68' height='68'/><rect x='252' y='60' width='68' height='260'/><rect y='60' width='68' height='260'/><rect width='320' height='64'/></svg>">
<style>
:root {
  --paper: #f1f0ec; --card: #fbfbf9; --ink: #111111; --ink-2: #4a4a47; --ink-3: #8c8b86;
  --rule: #1111111f; --grid: #11111109; --edge: #1111111c; --edge-hi: #111111b0; --halo: #f1f0ecee;
  --concepts: #f0167a; --entities: #2b54ff; --positions: #111111; --questions: #e39b00;
  --projects: #12985a; --sources: #a9a7a0; --notes: #8b5cf6;
  --glow: 0;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #050505; --card: #0e0e0e; --ink: #f2f2f0; --ink-2: #b4b3ae; --ink-3: #75746f;
    --rule: #ffffff1f; --grid: #ffffff08; --edge: #ffffff1a; --edge-hi: #ffffffb0; --halo: #050505ee;
    --concepts: #ff5aa6; --entities: #7d97ff; --positions: #f2f2f0; --questions: #ffc23d;
    --projects: #3fdc8c; --sources: #5f5e5a; --notes: #b493ff;
    --glow: 1;
    color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; overflow: hidden; background: var(--paper); color: var(--ink);
  font: 15px/1.45 "Inter Tight", "Helvetica Neue", -apple-system, system-ui, sans-serif;
  -webkit-font-smoothing: antialiased; }
body { background-image: linear-gradient(var(--grid) 1px, transparent 1px), linear-gradient(90deg, var(--grid) 1px, transparent 1px);
  background-size: 96px 96px; }
canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; cursor: grab; touch-action: none; }
canvas.dragging { cursor: grabbing; }
button { font: inherit; color: inherit; }
em { font-family: "Instrument Serif", "New York", ui-serif, Georgia, serif; font-style: italic; font-weight: 400; letter-spacing: -0.01em; }

.status { position: fixed; top: 0; left: 0; max-width: min(560px, 100vw); padding: 16px 20px 10px 24px;
  display: flex; flex-direction: column; gap: 6px; background: var(--halo); border-radius: 0 0 4px 0; pointer-events: none; }
.eyebrow { font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink-3); display: flex; gap: 8px; align-items: center; }
.eyebrow .live { width: 6px; height: 6px; border-radius: 50%; background: var(--projects); }
.eyebrow .live.stale { background: var(--questions); }
.pasted { margin: 0; font-size: 12px; line-height: 1.45; color: var(--ink-2); display: none; }
.pasted.show { display: block; }
.stale-note { font-size: 13px; color: var(--ink-2); border-left: 2px solid var(--questions); padding-left: 10px; display: none; }
.stale-note.show { display: block; }

.list { list-style: none; margin: 0; padding: 0; }
.list button { all: unset; box-sizing: border-box; width: 100%; display: flex; gap: 12px; align-items: baseline; padding: 5px 0; cursor: pointer; }
.list .rank { font-size: 11px; color: var(--ink-3); font-variant-numeric: tabular-nums; width: 18px; flex: none; }
.list .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--c); flex: none; align-self: center; }
.list .t { flex: 1; min-width: 0; }
.list .n { font-size: 12px; color: var(--ink-3); font-variant-numeric: tabular-nums; }
.list button:hover .t { text-decoration: underline; text-underline-offset: 3px; }

.panel { position: fixed; top: 16px; right: 16px; bottom: 16px; width: 380px; max-width: calc(100vw - 32px); overflow-y: auto;
  background: var(--card); border: 1px solid var(--rule); border-radius: 4px; padding: 26px 26px 30px;
  transform: translateX(calc(100% + 24px)); transition: transform 280ms cubic-bezier(.2,.8,.2,1); }
.panel.show { transform: none; }
.panel .close { all: unset; position: absolute; top: 14px; right: 16px; cursor: pointer; color: var(--ink-3); font-size: 13px; letter-spacing: 0.06em; text-transform: uppercase; }
.panel .close:hover { color: var(--ink); }
.panel .kind { font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase; color: var(--c); font-weight: 600; display: flex; gap: 8px; align-items: center; }
.panel .kind i { width: 8px; height: 8px; border-radius: 50%; background: var(--c); }
.panel h2 { font-size: 32px; line-height: 1.02; letter-spacing: -0.035em; font-weight: 600; margin: 14px 0 16px; }
.panel .summary { font-size: 16px; line-height: 1.5; color: var(--ink-2); margin: 0 0 18px; }
.panel .tags { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 18px; }
.panel .tags span { font-size: 12px; padding: 2px 9px; border: 1px solid var(--rule); border-radius: 99px; color: var(--ink-2); }
.panel .meta { font: 12px/1.5 ui-monospace, "SF Mono", Menlo, monospace; color: var(--ink-3); padding: 12px 0; border-top: 1px solid var(--rule); border-bottom: 1px solid var(--rule); overflow-wrap: anywhere; }
.panel .meta a { color: var(--ink); }
.panel h3 { font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink-3); font-weight: 500; margin: 22px 0 6px; display: flex; justify-content: space-between; }

.hint { position: fixed; right: 20px; bottom: 16px; font-size: 12px; color: var(--ink-3); pointer-events: none; transition: opacity 200ms; }
.zoom { position: fixed; right: 16px; bottom: 40px; display: flex; flex-direction: column; border: 1px solid var(--rule); background: var(--card); border-radius: 4px; }
.zoom button { all: unset; width: 34px; height: 34px; display: grid; place-items: center; cursor: pointer; color: var(--ink-2); font-size: 18px; }
.zoom button + button { border-top: 1px solid var(--rule); }
.zoom button:hover { color: var(--ink); }
@media (min-width: 1100px) { body.panel-open .zoom, body.panel-open .hint { opacity: 0; pointer-events: none; } }

.empty { position: fixed; inset: 0; display: none; place-items: center; padding: 24px; }
.empty.show { display: grid; }
.empty div { max-width: 34ch; }
.empty p { font-size: 28px; line-height: 1.1; letter-spacing: -0.03em; font-weight: 600; margin: 0 0 10px; }
.empty span { color: var(--ink-2); }
.sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

/* The map fills the window. A page that is opened sits where it hides the least: over the right
   edge when wide, in a column beside the map when compact (the app's side panel, about 800 wide),
   and in a sheet under the map when narrow. */
@media (max-width: 1099px) {
  .hint { display: none; }
  .panel { transform: none; transition: none; display: none; background: var(--paper); border-radius: 0; border: 0; max-width: none; }
  .panel.show { display: block; }
  .panel h2 { font-size: 26px; margin: 12px 0 12px; padding-right: 56px; }
}
@media (min-width: 600px) and (max-width: 1099px) {
  .panel { top: 0; right: 0; bottom: 0; width: 340px; border-left: 1px solid var(--rule); padding: 20px 20px 24px; }
  body.panel-open .zoom { right: 356px; }
}
@media (max-width: 599px) {
  .panel { top: max(38vh, 180px); left: 0; right: 0; bottom: 0; width: auto; border-top: 1px solid var(--rule); padding: 16px 16px 24px; }
  body.lit .panel { top: max(58vh, 260px); }
  .zoom { right: 12px; }
  body.panel-open .zoom { bottom: auto; top: calc(max(38vh, 180px) - 118px); }
  body.panel-open.lit .zoom { top: calc(max(58vh, 260px) - 118px); }
}
/* While a prompt lights the pages it will send (compact only): the map keeps the full width and
   the selected page becomes a short card along the bottom. */
@media (min-width: 600px) and (max-width: 1099px) {
  body.prompting .panel { top: auto; left: 0; right: 0; bottom: 0; width: auto; max-height: 132px; overflow: hidden;
    border-left: 0; border-top: 1px solid var(--rule); padding: 14px 24px 16px; }
  body.prompting .panel .close { top: 14px; right: 24px; }
  body.prompting .panel h2 { font-size: 20px; margin: 6px 0 4px; padding-right: 72px; }
  body.prompting .panel .summary { font-size: 14px; line-height: 1.45; margin: 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  body.prompting .panel .tags, body.prompting .panel .meta, body.prompting .panel h3, body.prompting .panel .list { display: none; }
  body.prompting .zoom { right: 16px; bottom: calc(var(--card-h, 0px) + 16px); }
}
@media (prefers-reduced-motion: reduce) {
  .panel { transition: none; }
}
</style>
</head>
<body>
<canvas id="graph" aria-label="Map of pages and the links between them"></canvas>

<h1 class="sr-only">Engram Graph</h1>
<div class="status" id="status">
  <div class="eyebrow"><span class="live" id="live"></span><span id="freshness"></span></div>
  <p class="pasted" id="pasted" aria-live="polite">Pages from your pasted text aren’t shown until you send it.</p>
  <p class="stale-note" id="stale">This map is a snapshot. Open <b>Engram Graph</b> again to see your latest pages.</p>
</div>

<aside class="panel" id="panel" aria-live="polite"></aside>
<div class="zoom"><button id="zin" aria-label="Zoom in">+</button><button id="zout" aria-label="Zoom out">−</button><button id="zfit" aria-label="Show everything" style="font-size:13px">⤢</button></div>
<div class="hint">Click a dot to read about it · drag to move · pinch or scroll to zoom</div>
<div class="empty" id="empty"><div><p>Nothing here <em>yet</em>.</p><span>As you add sources and notes, they appear here as a map. Open Engram Graph again afterwards to see them.</span></div></div>
<div class="sr-only" role="status" aria-live="polite" id="sr-status"></div>

<script>
const GRAPH = /*GRAPH_DATA*/null;
// Live pages are served by bin/engram-graph-live.mjs and follow what the user is typing.
const LIVE = /*LIVE*/false;
const TYPES = {
  concepts:  { one: "Idea",           many: "Ideas" },
  entities:  { one: "Person or thing", many: "People & things" },
  positions: { one: "Stance",         many: "Stances" },
  questions: { one: "Open question",  many: "Open questions" },
  projects:  { one: "Project",        many: "Projects" },
  sources:   { one: "Source",         many: "Sources" },
  notes:     { one: "My note",        many: "My notes" },
};
const ORDER = Object.keys(TYPES);
const canvas = document.getElementById("graph");
const ctx = canvas.getContext("2d");
const panel = document.getElementById("panel");
const statusEl = document.getElementById("status");
const rootStyle = getComputedStyle(document.documentElement);
const css = (name) => rootStyle.getPropertyValue(name).trim();
const color = Object.fromEntries(ORDER.map((t) => [t, css("--" + t)]));
const glow = css("--glow") === "1";
const fmt = new Intl.NumberFormat();

let nodes = [], byId = new Map(), links = [], neighbors = new Map();
let view = { x: 0, y: 0, k: 1 }, hover = null, selected = null, alpha = 1, dpr = 1;
let dragNode = null, panning = null, moved = false, userMoved = false;
// Pages Engram will send the AI with the prompt being typed (live mode). Empty when nothing is typed.
let lit = new Set();
// The concepts the user typed (their ids): labelled first, so their names are never the ones left out.
let litTerms = new Set();
// While lit, the view keeps every lit page in frame until the user moves the map.
let litFit = false;
const lighting = () => lit.size > 0;
// Every page is on the map: there are no type switches.
const visible = () => true;

// Builds the map from graph data, keeping where existing dots already sit.
function loadData(data) {
  const previous = byId;
  nodes = data.nodes.map((n, i) => {
    const before = previous.get(n.id);
    const a = i * 2.399963, r = 14 * Math.sqrt(i + 1);
    const at = before ? { x: before.x, y: before.y } : { x: Math.cos(a) * r, y: Math.sin(a) * r };
    return { ...n, ...at, vx: 0, vy: 0, r: 3 + Math.sqrt(n.degree) * 1.7 };
  });
  byId = new Map(nodes.map((n) => [n.id, n]));
  links = data.links.map((l) => ({ source: byId.get(l.source), target: byId.get(l.target) })).filter((l) => l.source && l.target);
  neighbors = new Map(nodes.map((n) => [n, new Set()]));
  for (const l of links) { neighbors.get(l.source).add(l.target); neighbors.get(l.target).add(l.source); }
  hover = null;
  selected = selected ? byId.get(selected.id) ?? null : null;
}
loadData(GRAPH);

// ---------- status ----------
let connected = false;
function renderFreshness() {
  if (LIVE) {
    document.getElementById("freshness").textContent = connected ? "Live" : "Not connected";
    document.getElementById("live").classList.toggle("stale", !connected);
    const note = document.getElementById("stale");
    note.textContent = "Engram Graph lost its connection. Open it again to reconnect.";
    note.classList.toggle("show", !connected);
    return;
  }
  const made = new Date(GRAPH.generated), mins = Math.round((Date.now() - made) / 60000);
  const time = made.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const label = mins < 1 ? "Updated just now" : mins < 60 ? "Updated " + mins + " min ago" : "Updated " + made.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + time;
  document.getElementById("freshness").textContent = label;
  const stale = mins >= 30;
  document.getElementById("live").classList.toggle("stale", stale);
  document.getElementById("stale").classList.toggle("show", stale);
}

function itemButton(n, extra) {
  return '<li><button data-id="' + esc(n.id) + '" style="--c:' + color[n.type] + '">' + (extra ?? "") +
    '<i class="dot"></i><span class="t">' + esc(n.title) + '</span><span class="n">' + n.degree + "</span></button></li>";
}
function wireList(el) {
  el.querySelectorAll("button[data-id]").forEach((b) => b.onclick = () => {
    const n = byId.get(b.dataset.id);
    select(n); flyTo(n);
  });
}

// ---------- physics ----------
function tick() {
  const shown = nodes.filter(visible), set = new Set(shown);
  for (let i = 0; i < shown.length; i++) {
    const a = shown[i];
    for (let j = i + 1; j < shown.length; j++) {
      const b = shown[j];
      const dx = b.x - a.x, dy = b.y - a.y, d2 = Math.max(dx * dx + dy * dy, 16);
      if (d2 > 250000) continue;
      const f = (90 * alpha) / d2;
      a.vx -= dx * f; a.vy -= dy * f; b.vx += dx * f; b.vy += dy * f;
    }
  }
  for (const l of links) {
    if (!set.has(l.source) || !set.has(l.target)) continue;
    const dx = l.target.x - l.source.x, dy = l.target.y - l.source.y;
    const s = 0.5 / Math.min(l.source.degree || 1, l.target.degree || 1);
    const d = Math.sqrt(dx * dx + dy * dy) || 1, f = ((d - 64) / d) * s * alpha;
    l.source.vx += dx * f; l.source.vy += dy * f; l.target.vx -= dx * f; l.target.vy -= dy * f;
  }
  for (const n of shown) {
    if (n === dragNode) { n.vx = n.vy = 0; continue; }
    n.vx -= n.x * 0.005 * alpha; n.vy -= n.y * 0.005 * alpha;
    n.vx *= 0.6; n.vy *= 0.6;
    const sp = Math.hypot(n.vx, n.vy);
    if (sp > 12) { n.vx *= 12 / sp; n.vy *= 12 / sp; }
    n.x += n.vx; n.y += n.vy;
  }
  alpha = Math.max(alpha * 0.985, dragNode ? 0.25 : 0);
}

// ---------- drawing ----------
// Layouts: wide (1100 and up) floats an opened page over the right edge; compact (600–1099, the
// app's side panel) puts it in a 340 px column beside the map; stacked (under 600) puts it in a
// sheet under a map band. With no page open the map has the whole window.
function layout() { return innerWidth >= 1100 ? "wide" : innerWidth >= 600 ? "compact" : "stacked"; }
function bandHeight() { return lighting() ? Math.max(innerHeight * 0.58, 260) : Math.max(innerHeight * 0.38, 180); }
// While prompting in compact layout, the bottom card takes this much room.
let chrome = { bottom: 0 };
function prompting() { return layout() === "compact" && lighting(); }
function measureChrome() {
  if (!prompting()) { chrome = { bottom: 0 }; document.body.style.removeProperty("--card-h"); return; }
  const bottom = panel.classList.contains("show") ? panel.offsetHeight : 0;
  chrome = { bottom };
  document.body.style.setProperty("--card-h", bottom + "px");
}
function mapRect() {
  const mode = layout(), open = panel.classList.contains("show");
  if (mode === "compact" && lighting()) return { x: 0, y: 0, w: innerWidth, h: innerHeight - chrome.bottom };
  if (mode === "compact" && open) return { x: 0, y: 0, w: innerWidth - 340, h: innerHeight };
  if (mode === "stacked" && open) return { x: 0, y: 0, w: innerWidth, h: bandHeight() };
  return { x: 0, y: 0, w: innerWidth, h: innerHeight };
}
// The part of the map free for names and for framing pages: below the status lines at the top
// left, and clear of a page floating over the right edge.
function openArea() {
  const r = mapRect();
  const top = Math.min(statusEl.offsetHeight, r.h / 3);
  const right = layout() === "wide" && panel.classList.contains("show") ? 412 : 0;
  return { x: r.x, y: r.y + top, w: r.w - right, h: r.h - top };
}
function originX() { const r = mapRect(); return r.x + r.w / 2; }
function originY() { const r = mapRect(); return r.y + r.h / 2; }
function screen(n) { return { x: originX() + view.x + n.x * view.k, y: originY() + view.y + n.y * view.k }; }

function draw() {
  const w = innerWidth, h = innerHeight;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.save();
  ctx.translate(originX() + view.x, originY() + view.y);
  ctx.scale(view.k, view.k);

  const anchor = hover || selected;
  const shining = lighting();
  // While a prompt lights its sent pages, selection and search never change what is lit.
  const focus = anchor && !shining ? new Set([anchor, ...neighbors.get(anchor)]) : null;

  ctx.lineWidth = 1 / view.k;
  ctx.strokeStyle = css("--edge");
  ctx.beginPath();
  for (const l of links) {
    if (!visible(l.source) || !visible(l.target)) continue;
    if (anchor && (l.source === anchor || l.target === anchor)) continue;
    ctx.moveTo(l.source.x, l.source.y); ctx.lineTo(l.target.x, l.target.y);
  }
  ctx.globalAlpha = focus || shining ? 0.35 : 1;
  ctx.stroke();
  if (anchor) {
    ctx.globalAlpha = 1;
    ctx.strokeStyle = css("--edge-hi");
    ctx.lineWidth = 1.2 / view.k;
    ctx.beginPath();
    // While a prompt lights its pages, only the links to lit pages: the rest are not sent.
    for (const m of neighbors.get(anchor)) if (visible(m) && (!shining || lit.has(m.id))) { ctx.moveTo(anchor.x, anchor.y); ctx.lineTo(m.x, m.y); }
    ctx.stroke();
  }

  for (const n of nodes) {
    if (!visible(n)) continue;
    const dim = shining ? !lit.has(n.id) : focus && !focus.has(n);
    ctx.globalAlpha = dim ? 0.14 : 1;
    ctx.fillStyle = color[n.type];
    if (glow && !dim && n.type !== "sources") { ctx.shadowColor = color[n.type]; ctx.shadowBlur = (n === anchor ? 22 : 8) * Math.min(view.k, 1.5); }
    ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2); ctx.fill();
    ctx.shadowBlur = 0;
    if (n === selected) {
      ctx.globalAlpha = 1; ctx.lineWidth = 1.5 / view.k; ctx.strokeStyle = css("--ink");
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 4 / view.k, 0, Math.PI * 2); ctx.stroke();
    }
  }
  ctx.restore();
  drawLabels(anchor, focus, shining);
}

// Labels are drawn in screen space, the selected page first, then most-connected. Each stays inside
// the map, never over another label: it goes below its dot, or above, right or left, and is left
// out only when none of those fit.
function drawLabels(anchor, focus, shining) {
  const r = openArea(), inset = 10;
  const x0 = r.x + inset, y0 = r.y + inset, x1 = r.x + r.w - inset, y1 = r.y + r.h - inset;
  const placed = [];
  const candidates = nodes.filter((n) => {
    if (!visible(n)) return false;
    if (shining) return lit.has(n.id) || n === anchor;
    if (focus) return focus.has(n);
    if (n.type === "sources" || n.type === "notes") return view.k > 2.2 && n.r * view.k > 6;
    return n.r * view.k > 5.5 || view.k > 1.4;
  }).sort((a, b) => (b === anchor) - (a === anchor) || litTerms.has(b.id) - litTerms.has(a.id) || b.degree - a.degree);

  const max = { wide: 42, compact: 32, stacked: 26 }[layout()];
  // The zoom buttons sit over the map: no label goes under them.
  const zoomBox = document.querySelector(".zoom").getBoundingClientRect();
  placed.push({ x: zoomBox.left - 6, y: zoomBox.top - 6, w: zoomBox.width + 12, h: zoomBox.height + 12 });
  ctx.textAlign = "left"; ctx.textBaseline = "top";
  ctx.lineJoin = "round";
  const halo = css("--halo"), ink = css("--ink"), ink2 = css("--ink-2");
  // Other labelled dots are obstacles too, so a name never sits on someone else's dot.
  const dots = candidates.map((n) => { const p = screen(n), rr = n.r * view.k + 1; return { id: n.id, x: p.x - rr, y: p.y - rr, w: 2 * rr, h: 2 * rr }; });
  const clear = (b, id) => !placed.some((o) => b.x < o.x + o.w + 4 && o.x < b.x + b.w + 4 && b.y < o.y + o.h + 2 && o.y < b.y + b.h + 2) &&
    !dots.some((d) => d.id !== id && b.x < d.x + d.w && d.x < b.x + b.w && b.y < d.y + d.h && d.y < b.y + b.h);
  for (const n of candidates) {
    const p = screen(n);
    if (p.x < x0 || p.x > x1 || p.y < y0 || p.y > y1) continue;
    const big = n === anchor || n.degree >= 12;
    ctx.font = (big ? "600 13px " : "500 12px ") + '"Inter Tight","Helvetica Neue",-apple-system,system-ui,sans-serif';
    const text = n.title.length > max ? n.title.slice(0, max - 2) + "…" : n.title;
    const w = ctx.measureText(text).width, h = 15, rr = n.r * view.k;
    // Eight places around the dot, then the same a step further out each time; a label set apart
    // from its dot gets a hairline back to it.
    const dirs = [[0, 1], [0, -1], [1, 0], [-1, 0], [1, 1], [-1, 1], [1, -1], [-1, -1]];
    let box = null, far = false;
    for (let step = 0; step <= 6 && !box; step++) {
      const gap = step * 14;
      for (const [dx, dy] of dirs) {
        const ox = dx * (rr + 4 + gap), oy = dy * (rr + 4 + gap);
        const x = dx > 0 ? p.x + ox : dx < 0 ? p.x + ox - w : p.x - w / 2;
        const y = dy > 0 ? p.y + oy : dy < 0 ? p.y + oy - h : p.y - h / 2;
        const b = { x: Math.min(Math.max(x, x0), x1 - w), y, w, h };
        if (b.y < y0 || b.y + h > y1 || b.x < x0 || b.x + w > x1) continue;
        if (clear(b, n.id)) { box = b; far = step > 0; break; }
      }
    }
    if (!box) continue;
    placed.push(box);
    if (far) {
      const tx = Math.min(Math.max(p.x, box.x), box.x + w), ty = Math.min(Math.max(p.y, box.y), box.y + h);
      ctx.globalAlpha = 0.6; ctx.lineWidth = 1; ctx.strokeStyle = css("--edge-hi");
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(tx, ty); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.lineWidth = 4; ctx.strokeStyle = halo; ctx.strokeText(text, box.x, box.y);
    ctx.fillStyle = n === anchor || big ? ink : ink2; ctx.fillText(text, box.x, box.y);
  }
  ctx.globalAlpha = 1;
}

function frame() {
  if (alpha > 0.003) tick();
  const settling = alpha > 0.003 && performance.now() > animUntil;
  if (lighting() && litFit) { if (settling) fitLit(false); }
  else if (!userMoved && settling) fit(false);
  draw();
  requestAnimationFrame(frame);
}

function resize() {
  dpr = window.devicePixelRatio || 1;
  canvas.width = innerWidth * dpr; canvas.height = innerHeight * dpr;
}

function fit(animate) {
  const shown = nodes.filter(visible);
  if (!shown.length) return;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const n of shown) { minX = Math.min(minX, n.x); maxX = Math.max(maxX, n.x); minY = Math.min(minY, n.y); maxY = Math.max(maxY, n.y); }
  const area = mapRect(), left = 0;
  const availW = area.w - left - 48, availH = area.h - 64;
  const k = Math.min(2.2, Math.max(0.12, Math.min(availW / (maxX - minX + 80), availH / (maxY - minY + 80))));
  const cx = left + availW / 2 + 24 - area.w / 2, cy = availH / 2 + 24 - area.h / 2;
  const target = { k, x: cx - ((minX + maxX) / 2) * k, y: cy - ((minY + maxY) / 2) * k };
  animate ? animateView(target) : (view = target);
}

// Frames the lit pages (and the selected one) inside the map, leaving room for their labels.
function fitLit(animate) {
  const set = nodes.filter((n) => lit.has(n.id) || n === selected);
  if (!set.length) return;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const n of set) { minX = Math.min(minX, n.x - n.r); maxX = Math.max(maxX, n.x + n.r); minY = Math.min(minY, n.y - n.r); maxY = Math.max(maxY, n.y + n.r); }
  const area = mapRect(), open = openArea();
  const padX = 96, padTop = 36, padBottom = 48;
  const availW = Math.max(80, open.w - 2 * padX), availH = Math.max(60, open.h - padTop - padBottom);
  const k = Math.min(2.4, Math.max(0.1, Math.min(availW / Math.max(maxX - minX, 1), availH / Math.max(maxY - minY, 1))));
  const cx = open.x + open.w / 2 - (area.x + area.w / 2), cy = open.y + open.h / 2 - (area.y + area.h / 2) + (padTop - padBottom) / 2;
  const target = { k, x: cx - ((minX + maxX) / 2) * k, y: cy - ((minY + maxY) / 2) * k };
  animate ? animateView(target) : (view = target);
}

let anim = null, animUntil = 0;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
function animateView(target) {
  cancelAnimationFrame(anim);
  if (reducedMotion.matches) { view = { ...target }; return; }
  animUntil = performance.now() + 460;
  const from = { ...view }, start = performance.now();
  const step = (t) => {
    const p = Math.min(1, (t - start) / 450), e = 1 - Math.pow(1 - p, 3);
    view = { x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e, k: from.k + (target.k - from.k) * e };
    if (p < 1) anim = requestAnimationFrame(step);
  };
  anim = requestAnimationFrame(step);
}
function flyTo(n) {
  userMoved = true;
  const k = Math.max(view.k, 1.3);
  const panelW = panel.classList.contains("show") && layout() === "wide" ? 400 : 0;
  const cx = -panelW / 2, cy = 0;
  animateView({ k, x: cx - n.x * k, y: cy - n.y * k });
}
function zoomBy(f) {
  userMoved = true; litFit = false;
  animateView({ k: Math.min(6, Math.max(0.08, view.k * f)), x: view.x * f, y: view.y * f });
}

// ---------- input ----------
function toWorld(ev) { return { x: (ev.clientX - originX() - view.x) / view.k, y: (ev.clientY - originY() - view.y) / view.k }; }
function hit(ev) {
  const p = toWorld(ev);
  let best = null, bestD = Infinity;
  for (const n of nodes) {
    if (!visible(n)) continue;
    const d = Math.hypot(n.x - p.x, n.y - p.y);
    if (d < Math.max(n.r + 2, 8 / view.k) && d < bestD) { best = n; bestD = d; }
  }
  return best;
}

canvas.addEventListener("pointerdown", (ev) => {
  canvas.setPointerCapture(ev.pointerId); moved = false;
  const n = hit(ev);
  if (n) dragNode = n; else panning = { x: ev.clientX - view.x, y: ev.clientY - view.y, sx: ev.clientX, sy: ev.clientY };
  canvas.classList.add("dragging");
});
canvas.addEventListener("pointermove", (ev) => {
  if (dragNode) { const p = toWorld(ev); if (Math.hypot(p.x - dragNode.x, p.y - dragNode.y) > 2 / view.k) { moved = true; alpha = Math.max(alpha, 0.25); } if (moved) { dragNode.x = p.x; dragNode.y = p.y; } return; }
  if (panning) { if (Math.hypot(ev.clientX - panning.sx, ev.clientY - panning.sy) > 3) { moved = true; userMoved = true; litFit = false; } view.x = ev.clientX - panning.x; view.y = ev.clientY - panning.y; return; }
  hover = hit(ev);
  canvas.style.cursor = hover ? "pointer" : "grab";
});
canvas.addEventListener("pointerup", (ev) => {
  canvas.classList.remove("dragging");
  if (!moved) select(hit(ev));
  dragNode = null; panning = null;
});
canvas.addEventListener("pointerleave", () => { hover = null; });
canvas.addEventListener("wheel", (ev) => {
  ev.preventDefault(); userMoved = true; litFit = false; cancelAnimationFrame(anim);
  const before = toWorld(ev);
  view.k = Math.min(6, Math.max(0.08, view.k * Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015))));
  view.x = ev.clientX - originX() - before.x * view.k;
  view.y = ev.clientY - originY() - before.y * view.k;
}, { passive: false });
document.getElementById("zin").onclick = () => zoomBy(1.4);
document.getElementById("zout").onclick = () => zoomBy(1 / 1.4);
document.getElementById("zfit").onclick = () => (lighting() ? (litFit = true, fitLit(true)) : fit(true));
addEventListener("keydown", (ev) => { if (ev.key === "Escape") select(null); });
addEventListener("resize", () => { resize(); placePanel(); measureChrome(); if (lighting() && litFit) fitLit(false); else if (!userMoved) fit(false); });

// The layout classes the styles place the opened page by.
function placePanel() {
  document.body.classList.toggle("prompting", prompting());
  document.body.classList.toggle("lit", lighting());
}

// ---------- detail panel ----------
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

function select(n) {
  selected = n;
  document.body.classList.toggle("panel-open", !!n);
  if (!n) { panel.classList.remove("show"); measureChrome(); return; }
  const linked = [...neighbors.get(n)].sort((a, b) => b.degree - a.degree);
  const groups = ORDER.map((t) => [t, linked.filter((m) => m.type === t)]).filter(([, l]) => l.length);
  panel.style.setProperty("--c", color[n.type]);
  panel.innerHTML =
    '<button class="close">Close</button>' +
    '<div class="kind"><i></i>' + TYPES[n.type].one + (n.status && n.status !== "active" ? " · " + esc(n.status) : "") + "</div>" +
    "<h2>" + esc(n.title) + "</h2>" +
    (n.summary ? '<p class="summary">' + esc(n.summary) + "</p>" : "") +
    (n.tags.length ? '<div class="tags">' + n.tags.map((t) => "<span>" + esc(t) + "</span>").join("") + "</div>" : "") +
    '<div class="meta">' + esc("wiki/main/" + n.id + ".md") + (n.updated ? "<br>Last updated " + esc(n.updated) : "") + "</div>" +
    (groups.length ? groups.map(([t, l]) => "<h3><span>" + TYPES[t].many + "</span><span>" + l.length + '</span></h3><ul class="list">' + l.map((m) => itemButton(m)).join("") + "</ul>").join("")
      : '<h3>Connections</h3><p class="summary">Not linked to anything yet.</p>');
  panel.querySelector(".close").onclick = () => select(null);
  wireList(panel);
  panel.classList.add("show");
  panel.scrollTop = 0;
  measureChrome();
}

// ---------- live: follow the prompt ----------
// The service sends the ids of the pages the context hook would add for the draft ("lit"), and
// the concept under the text cursor ("select"). It never sends the draft itself.
function setLit(ids, terms, pastes) {
  litTerms = new Set(terms ?? []);
  // A folded paste is read only on send: say so, since its pages cannot be lit.
  document.getElementById("pasted").classList.toggle("show", (pastes ?? 0) > 0);
  const next = new Set((ids ?? []).filter((id) => byId.has(id)));
  const changed = next.size !== lit.size || [...next].some((id) => !lit.has(id));
  lit = next;
  placePanel();
  measureChrome();
  if (changed) {
    if (lit.size) { litFit = true; fitLit(true); }
    else { const following = litFit; litFit = false; if (following || !userMoved) fit(true); }
  }
  alpha = Math.max(alpha, 0.05);
}

let lastAnnounced = 0;
// The page the prompt selected, so the prompt's deselect never closes one the person opened here.
let promptPicked = null;
function promptSelect(id) {
  if (!id) {
    if (promptPicked && selected === promptPicked) select(null);
    promptPicked = null;
    return;
  }
  const n = byId.get(id);
  if (!n) return;
  promptPicked = n;
  // Do not let the panel's live region re-read the whole page for a selection made from the prompt.
  panel.setAttribute("aria-live", "off");
  select(n);
  if (lighting()) { litFit = true; fitLit(true); } else flyTo(n);
  setTimeout(() => panel.setAttribute("aria-live", "polite"), 50);
  const now = Date.now();
  if (now - lastAnnounced >= 2000) {
    lastAnnounced = now;
    document.getElementById("sr-status").textContent = "Showing " + n.title;
  }
}

async function reloadGraph() {
  try {
    const response = await fetch("/graph.json", { cache: "no-store" });
    if (!response.ok) return;
    loadData(await response.json());
    document.getElementById("empty").classList.toggle("show", nodes.length === 0);
    if (selected) select(selected); else select(null);
    alpha = Math.max(alpha, 0.3);
  } catch {}
}

function connectLive() {
  const events = new EventSource("/events");
  events.addEventListener("open", () => { connected = true; renderFreshness(); });
  // Not connected: nothing here reflects the prompt any more, so the lit pages go.
  events.addEventListener("error", () => { connected = false; renderFreshness(); setLit([], [], 0); });
  events.addEventListener("state", (ev) => {
    const data = JSON.parse(ev.data);
    setLit(data.lit, data.terms, data.pastes);
    if (data.selected) promptSelect(data.selected);
  });
  events.addEventListener("lit", (ev) => { const data = JSON.parse(ev.data); setLit(data.ids, data.terms, data.pastes); });
  events.addEventListener("select", (ev) => promptSelect(JSON.parse(ev.data).id));
  events.addEventListener("graph", () => reloadGraph());
}

// ---------- start ----------
resize();
placePanel();
renderFreshness(); setInterval(renderFreshness, 30000);
if (LIVE) connectLive();
document.getElementById("empty").classList.toggle("show", nodes.length === 0);
for (let i = 0; i < 250; i++) tick();
fit(false);
const linked = byId.get(decodeURIComponent(location.hash.replace(/^#page=/, "")));
if (linked) { select(linked); flyTo(linked); }
requestAnimationFrame(frame);
</script>
</body>
</html>`;

// Run directly by the Engram Graph launcher: node engram-graph.mjs <workspace> [--port N] [--no-open]
// It returns once the page is open; the live service keeps running on its own.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const portAt = args.indexOf("--port");
  const port = portAt >= 0 ? Number(args[portAt + 1]) : LIVE_PORT;
  const root = path.resolve(args.find((value, i) => !value.startsWith("--") && (portAt < 0 || i !== portAt + 1)) ?? ".");
  openGraph(root, { open: !args.includes("--no-open"), port }).then(
    (target) => console.log(target),
    (error) => {
      console.error(`engram graph: ${String(error?.message ?? error).split("\n")[0]}`);
      process.exitCode = 1;
    },
  );
}
