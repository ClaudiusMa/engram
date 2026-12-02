// Live Engram Graph: a service on this computer that serves the graph page and tells it, as the
// user types in an AI tool, which pages Engram will send with the prompt.
// It never decides that itself. For every draft it runs the context hook's own command, the file
// on disk, in its own process, exactly as Claude Code runs it
// (node "$CLAUDE_PROJECT_DIR/bin/engram-context.mjs" --hook), and reads the sent pages from that
// text; the marked words are all of the same command's matched terms (--hook --json).
// It answers a session in any project folder, always from the one Engram folder it serves. In that
// folder the folder's own hook sends the context. In an ordinary project nothing sends it, so while
// this service runs the add-on asks it for the same text (/context) and sends that with the
// prompt: what is lit is what is sent, in every project, for as long as the graph is open.
// There only pages are sent (--no-checks): the alias and new-term questions stay in Engram.
// A folder that has an Engram hook of its own (a task lane, a second Engram) is not served at
// all: its hook already sends from its own wiki, and a second context would contradict it.
// It listens on 127.0.0.1 only, and the page receives page ids and selections, never the draft.
// Opening Engram Graph (bin/engram-graph.mjs) starts it; it stops by itself once no graph page
// has been open for five minutes.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LIVE_API, buildGraph, renderGraphPage } from "./engram-graph.mjs";

export const DEFAULT_PORT = 47830;
export const IDLE_STOP_MS = 5 * 60 * 1000;
const MAX_BODY = 256 * 1024;
const COMMAND_TIMEOUT_MS = 10000;

// ---------- what the hook sends ----------

// The page ids a context text names: every `wiki/main/<id>.md` path, and the ids on its
// "Connects both:" line. Ids only mentioned inside a reason ("through concepts/x") are not
// pages the text asks the AI to read, so they are not counted.
export function sentPageIds(text) {
  const ids = [];
  const seen = new Set();
  const add = (id) => {
    const clean = id.trim();
    if (clean && !seen.has(clean)) { seen.add(clean); ids.push(clean); }
  };
  for (const match of String(text ?? "").matchAll(/wiki\/main\/(.+?)\.md/g)) add(match[1]);
  const connects = String(text ?? "").match(/^Connects both: (.+)$/m);
  if (connects) for (const id of connects[1].split(", ")) add(id);
  return ids;
}

// Runs the context command as the hook does: `node <folder>/bin/engram-context.mjs <args>`, the
// draft as the hook's input on stdin. A fresh process each time, so it is always the code on disk.
function runContextCommand(folder, args, draft, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(folder, "bin", "engram-context.mjs"), ...args], {
      cwd: folder,
      stdio: ["pipe", "pipe", "ignore"],
      signal,
      timeout: COMMAND_TIMEOUT_MS,
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", reject);
    child.on("close", () => (signal?.aborted ? reject(new Error("Superseded.")) : resolve(out)));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ prompt: String(draft ?? "") }));
  });
}

// The text the UserPromptSubmit hook adds for this draft.
export function hookText(folder, draft, { signal } = {}) {
  return runContextCommand(folder, ["--hook"], draft, signal);
}

// The command's arguments for a draft: as the hook runs it in the Engram folder; pages only for a
// session in another project.
const commandArgs = (checks) => (checks ? ["--hook"] : ["--hook", "--no-checks"]);

// Whether `folder` has an Engram hook of its own: the context command and Claude Code settings
// that run it on every prompt. Such a folder sends its own context.
export function hasOwnEngramHook(folder) {
  try {
    if (!fs.statSync(path.join(folder, "bin", "engram-context.mjs")).isFile()) return false;
    return fs.readFileSync(path.join(folder, ".claude", "settings.json"), "utf8").includes("engram-context.mjs");
  } catch { return false; }
}

// What a session in another project sends with its prompt while the graph is open: the hook's own
// text, told where the Engram folder is, since its paths and commands are relative to that folder.
export async function contextElsewhere(folder, draft, { signal } = {}) {
  const text = (await runContextCommand(folder, commandArgs(false), draft, signal)).trim();
  if (!text) return "";
  return [
    `Engram folder: ${folder}`,
    "The wiki paths and commands below are relative to that folder, not to this project.",
    text,
  ].join("\n");
}

// Marks and lit pages for one draft. `folder` is the Engram folder, the one the hook runs from.
// `checks: false` reads it as a session in another project sends it. Offsets are UTF-16 code
// units into the draft.
export async function promptContext(folder, draft, { signal, checks = true } = {}) {
  const text = String(draft ?? "");
  if (!text.trim()) return { marks: [], sent: [] };
  const [sentText, json] = await Promise.all([
    runContextCommand(folder, commandArgs(checks), text, signal),
    runContextCommand(folder, [...commandArgs(checks), "--json"], text, signal),
  ]);
  const sent = sentPageIds(sentText);
  let result = {};
  try { result = json.trim() ? JSON.parse(json) : {}; } catch {}
  const provisional = result.aliasCheck?.word ? String(result.aliasCheck.word).toLowerCase() : null;
  const marks = [];
  for (const term of result.terms ?? []) {
    if (provisional && String(term.text).toLowerCase() === provisional) continue;
    // Only spans that are that word in the draft: the command may read a trimmed prompt.
    if (text.slice(term.start, term.end).toLowerCase() !== String(term.text).toLowerCase()) continue;
    // Every matched word pulls pages into what is sent. Its page: the first one sent, else its own.
    const pages = (term.pages ?? []).filter((id) => typeof id === "string" && id);
    const page = pages.find((id) => sent.includes(id)) ?? pages[0];
    if (page) marks.push({ start: term.start, end: term.end, page });
  }
  marks.sort((a, b) => a.start - b.start);
  return { marks, sent };
}

function realFolder(folder) {
  try { return fs.realpathSync(String(folder)); } catch { return null; }
}

// ---------- the service ----------

export async function startLiveGraph(root, { port = DEFAULT_PORT, host = "127.0.0.1", watch = true, idleStopMs = 0, onStop } = {}) {
  root = fs.realpathSync(root);
  const wikiRoot = path.join(root, "wiki", "main");
  const clients = new Set();
  // `owner` is the session whose draft is lit, so another session's send does not clear it.
  // `terms` are the page ids of the underlined words (ids only), so the page labels them first.
  // `pastes`: folded pastes in the draft that nothing can read before send (their pages are unknown).
  const state = { lit: [], terms: [], pastes: 0, selected: null, rev: 0, owner: null };
  let graph = await buildGraph(root);
  let graphRev = 0;
  let pending = null;
  let stopping = null;
  // Tells a restarted service from the one before it, so the add-on sends its draft again.
  const instance = `${process.pid}-${Date.now()}`;

  const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const broadcast = (event, data) => { for (const res of clients) send(res, event, data); };
  // The prompt's selection ends with the draft it came from; open pages deselect it (id: null).
  const dropSelection = () => {
    if (!state.selected) return;
    state.selected = null;
    broadcast("select", { id: null });
  };

  // With no graph page open for idleStopMs, the service stops: nobody is looking.
  let idleTimer = null;
  const armIdle = () => {
    clearTimeout(idleTimer);
    if (idleStopMs > 0 && clients.size === 0) idleTimer = setTimeout(() => void stop(), idleStopMs);
  };

  // Whether a session's project folder is this Engram folder, where the folder's own hook sends
  // the context. A session in an ordinary project is answered too, and sends it through /context.
  const isEngramFolder = (folder) => typeof folder === "string" && realFolder(folder) === root;
  // A session is served when it names its folder and that folder is this Engram folder or has no
  // Engram hook of its own.
  const served = (folder) => {
    if (typeof folder !== "string" || !folder) return false;
    if (isEngramFolder(folder)) return true;
    return !hasOwnEngramHook(realFolder(folder) ?? folder);
  };

  let watcher = null;
  let rebuildTimer = null;
  if (watch && fs.existsSync(wikiRoot)) {
    try {
      watcher = fs.watch(wikiRoot, { recursive: true }, () => {
        clearTimeout(rebuildTimer);
        rebuildTimer = setTimeout(async () => {
          try {
            graph = await buildGraph(root);
            graphRev += 1;
            broadcast("graph", { rev: graphRev });
          } catch {}
        }, 400);
      });
      watcher.on("error", () => {});
    } catch {}
  }

  const server = http.createServer(async (req, res) => {
    const actualPort = server.address()?.port;
    const allowed = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
    if (!allowed.has(req.headers.host ?? "")) return reply(res, 403, { error: "This service answers only on this computer." });
    const url = new URL(req.url, `http://${req.headers.host}`);

    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(renderGraphPage({ ...graph, workspace: path.basename(root) }, { live: true }));
      }
      if (req.method === "GET" && url.pathname === "/graph.json") {
        return reply(res, 200, { ...graph, workspace: path.basename(root) });
      }
      if (req.method === "GET" && url.pathname === "/health") {
        return reply(res, 200, { ok: true, service: "engram-graph-live", api: LIVE_API, root, pid: process.pid });
      }
      if (req.method === "GET" && url.pathname === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(": connected\n\n");
        clients.add(res);
        armIdle();
        send(res, "state", { lit: state.lit, terms: state.terms, pastes: state.pastes, selected: state.selected, rev: state.rev });
        req.on("close", () => { clients.delete(res); armIdle(); });
        return;
      }
      if (req.method === "POST") {
        if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) return reply(res, 415, { error: "JSON only." });
        const body = await readJson(req);
        if (url.pathname === "/folder") return reply(res, 200, { on: served(body.folder), same: isEngramFolder(body.folder), instance });
        if (url.pathname === "/quit") {
          reply(res, 200, { ok: true });
          setImmediate(() => void stop());
          return;
        }
        if (["/draft", "/select", "/clear", "/context"].includes(url.pathname) && !served(body.folder)) {
          return reply(res, 409, { error: "This folder sends its own Engram context, or named no folder." });
        }
        if (url.pathname === "/context") {
          // The Engram folder's own hook sends its context; a second copy is never handed out.
          if (isEngramFolder(body.folder)) return reply(res, 200, { text: "", own: true });
          return reply(res, 200, { text: await contextElsewhere(root, body.text) });
        }
        if (url.pathname === "/draft") {
          // A newer draft replaces one still being read: only the latest is lit.
          pending?.abort();
          const controller = new AbortController();
          pending = controller;
          let found;
          try {
            found = await promptContext(root, body.text, { signal: controller.signal, checks: isEngramFolder(body.folder) });
          } catch (error) {
            if (controller.signal.aborted) return reply(res, 200, { marks: [], sent: 0, superseded: true });
            throw error;
          } finally {
            if (pending === controller) pending = null;
          }
          state.lit = found.sent;
          state.terms = [...new Set(found.marks.map((m) => m.page))];
          state.pastes = Number.isInteger(body.pastes) && body.pastes > 0 ? Math.min(body.pastes, 99) : 0;
          state.owner = typeof body.session === "string" ? body.session : null;
          state.rev += 1;
          broadcast("lit", { ids: state.lit, terms: state.terms, pastes: state.pastes, rev: state.rev });
          // A draft that no longer marks the selected page drops the selection.
          if (state.selected && !found.marks.some((m) => m.page === state.selected)) dropSelection();
          return reply(res, 200, { marks: found.marks, sent: found.sent.length, rev: state.rev });
        }
        if (url.pathname === "/select") {
          const id = typeof body.id === "string" ? body.id : null;
          if (!id) return reply(res, 400, { error: "No page id." });
          state.selected = id;
          broadcast("select", { id });
          return reply(res, 200, { ok: true });
        }
        if (url.pathname === "/clear") {
          // Only the session whose draft is lit clears it.
          if (state.owner && typeof body.session === "string" && body.session !== state.owner) return reply(res, 200, { ok: true, kept: true });
          pending?.abort();
          state.lit = [];
          state.terms = [];
          state.pastes = 0;
          state.owner = null;
          state.rev += 1;
          broadcast("lit", { ids: [], terms: [], pastes: 0, rev: state.rev });
          // A sent or emptied prompt leaves nothing selected, so a page opened later starts clean.
          dropSelection();
          return reply(res, 200, { ok: true });
        }
      }
      return reply(res, 404, { error: "Not found." });
    } catch (error) {
      return reply(res, 500, { error: String(error?.message ?? error).split("\n")[0] });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const heartbeat = setInterval(() => { for (const res of clients) res.write(": keep-alive\n\n"); }, 15000);
  heartbeat.unref();
  armIdle();

  function stop() {
    if (stopping) return stopping;
    stopping = new Promise((resolve) => {
      clearInterval(heartbeat);
      clearTimeout(rebuildTimer);
      clearTimeout(idleTimer);
      pending?.abort();
      watcher?.close();
      for (const res of clients) res.end();
      server.close(() => resolve());
      server.closeAllConnections?.();
    }).then(() => onStop?.());
    return stopping;
  }

  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/`,
    port: address.port,
    root,
    state,
    stopped: () => stopping,
    close: stop,
  };
}

function reply(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error("Body too large.")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
      catch { reject(new Error("Body is not JSON.")); }
    });
    req.on("error", reject);
  });
}

// Started by opening Engram Graph: node engram-graph-live.mjs <workspace> [--port N]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const portAt = args.indexOf("--port");
  const port = portAt >= 0 ? Number(args[portAt + 1]) : DEFAULT_PORT;
  const root = path.resolve(args.find((value, i) => !value.startsWith("--") && (portAt < 0 || i !== portAt + 1)) ?? ".");
  startLiveGraph(root, { port, idleStopMs: IDLE_STOP_MS, onStop: () => process.exit(0) }).then(
    (live) => console.log(live.url),
    (error) => {
      console.error(`engram graph: ${String(error?.message ?? error).split("\n")[0]}`);
      process.exit(1);
    },
  );
}
