#!/usr/bin/env node
// Context command: given a prompt, print the wiki pages an agent should read, labeled and ranked.
// Read-only. Root is the repository containing this script, never the cwd.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PAGE_TYPES,
  splitFrontmatter,
  scalar,
  list as listValue,
  summarize,
  resolveLink,
  normalize,
} from "./engram-graph.mjs";

const MAX_CHARS = 8000;
const CLAIM_CHARS = 180;
const DF_LIMIT = 25;
const LINK_PATTERN = /\[\[([^\]\n]+?)\]\]/g;

const STOPWORDS = new Set(
  `a about above after again all also am an and any are as at be because been before being below between both but by can
  did do does doing down during each few for from further get got had has have having he her here hers him his how i if in
  into is it its just like may me more most my need no nor not of off on once one only or other our out over own same she so
  some such than that the their them then there these they this those through to too two under until up very want was we
  were what when where which while who whom why will with you your yours
  draft part help use using make paper write project thing way might could would should`
    .split(/\s+/)
    .filter(Boolean),
);

const WORD_STOPWORDS = new Set([...STOPWORDS, "discussion", "section", "chapter", "meeting", "sync", "notes", "call", "come", "comes", "came", "coming", "go", "goes", "going", "know", "knows", "knowing", "known", "think", "thinking", "see", "look", "find", "give", "take", "tell", "say", "said", "want", "get", "got", "task"]);
const NODE_TYPES = new Set(["concepts", "entities", "projects", "positions", "questions"]);
const STRICT_TYPES = new Set(["concepts", "entities", "projects", "positions"]);
const SEED_TYPES = new Set(["concepts", "entities", "projects", "questions"]);

const GROUPS = [
  { key: "current", max: 5, title: "Current views (the user's confirmed stance; outranks everything below):" },
  { key: "terms", max: 8, title: "Term entries:" },
  { key: "words", max: 10, title: "Your words (notes and takes, newest first among equals):" },
  { key: "sources", max: 6, title: "Sources without a take:" },
];

// ---------- text helpers ----------

function wordsOf(value) {
  return (String(value ?? "").toLowerCase().replace(/['’]/g, "").match(/[\p{L}\p{N}]+/gu)) ?? [];
}

function variants(word) {
  const out = new Set([word]);
  if (word.length > 3 && word.endsWith("ies")) out.add(`${word.slice(0, -3)}y`);
  if (word.length > 4 && word.endsWith("es")) out.add(word.slice(0, -2));
  if (word.length > 3 && word.endsWith("s")) out.add(word.slice(0, -1));
  out.add(`${word}s`);
  out.add(`${word}es`);
  if (word.endsWith("y")) out.add(`${word.slice(0, -1)}ies`);
  return [...out];
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function flat(text, limit = CLAIM_CHARS) {
  const clean = String(text ?? "")
    .replace(/\[\[([^\]|]+?)(?:#[^\]|]*)?\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[(?:[^\]]*\/)?([^\]#|]+)[^\]]*\]\]/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= limit) return clean;
  const window = clean.slice(0, limit - 1);
  // End at a sentence end when one falls in the last third of the limit.
  let sentence = -1;
  for (const m of window.matchAll(/[.!?](?=\s|$)/g)) sentence = m.index;
  if (sentence >= Math.floor((limit * 2) / 3)) return window.slice(0, sentence + 1);
  // Otherwise cut at the last word boundary: never mid-word.
  const next = clean[limit - 1];
  let cut = window;
  if (next !== " ") {
    const space = window.lastIndexOf(" ");
    if (space > 0) cut = window.slice(0, space);
  }
  return `${cut.trimEnd().replace(/[,;:\-–—(]+$/, "").trimEnd()}…`;
}

function section(body, heading, level = 2) {
  const marks = "#".repeat(level);
  const pattern = new RegExp(`^${marks}\\s+${escapeRegex(heading)}\\s*$([\\s\\S]*?)(?=^#{1,${level}}\\s|(?![\\s\\S]))`, "mi");
  return body.match(pattern)?.[1] ?? null;
}

const dateOf = (value) => scalar(typeof value === "string" ? value : "").replace(/T.*$/, "");

// ---------- loading ----------

function loadPages(root) {
  const wikiRoot = path.join(root, "wiki", "main");
  const pages = [];

  for (const type of PAGE_TYPES) {
    for (const file of listMarkdownSync(path.join(wikiRoot, type))) {
      const text = fs.readFileSync(file, "utf8");
      const id = path.relative(wikiRoot, file).split(path.sep).join("/").replace(/\.md$/, "");
      pages.push(buildPage({ id, type, file, text, pagePath: `wiki/main/${id}.md` }));
    }
  }
  return pages;
}

// Synchronous twin of graph's listMarkdown (same skip rules, plus node_modules/dotfolders).
function listMarkdownSync(directory) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listMarkdownSync(full));
    else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "index.md" && entry.name !== "log.md") files.push(full);
  }
  return files;
}

function buildPage({ id, type, file, text, pagePath }) {
  const { data, body } = splitFrontmatter(text);
  const basename = path.basename(file, ".md");
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const page = {
    id,
    path: pagePath,
    type,
    title: scalar(data.title) || heading || basename,
    basename,
    aliases: listValue(data.aliases),
    author: scalar(data.author).toLowerCase(),
    declined: listValue(data.declined_aliases).map((value) => value.toLowerCase()),
    tags: listValue(data.tags),
    status: scalar(data.status),
    data,
    body,
    lower: body.toLowerCase(),
    rawLinks: [...text.matchAll(LINK_PATTERN)].map((match) => match[1]),
    role: "",
    since: "",
    extra: {},
  };
  assignRole(page);
  if (!page.since || /^unknown$/i.test(page.since)) page.since = "undated";
  return page;
}

// ---------- roles and dates ----------

function assignRole(page) {
  const { data, body, type } = page;
  const updated = dateOf(data.updated) || dateOf(data.created);

  if (type === "positions") {
    const active = !page.status || page.status === "active";
    page.role = active ? "current" : "position";
    page.group = active ? "current" : "terms";
    page.since = dateOf(data.current_since) || updated;
    page.extra = { claim: positionClaim(body, page), thread: parseThread(body) };
    return;
  }

  if (type === "notes") {
    page.role = "your-words";
    page.group = "words";
    page.since = dateOf(data.created) || updated;
    return;
  }

  if (type === "sources") {
    const take = section(body, "My take");
    const hasTake = take !== null && take.replace(/_None yet\._/g, "").trim().length > 0;
    const notes = section(body, "Source notes") ?? "";
    page.extra.proposedTake = /Proposed take \(unconfirmed/.test(notes);
    if (hasTake) {
      const stamps = [...take.matchAll(/^###\s+(\d{4}-\d{2}(?:-\d{2})?)/gm)].map((m) => m[1]).sort();
      page.role = "your-take";
      page.group = "words";
      page.extra.takeStamp = stamps.at(-1) ?? "";
      page.since = stamps.at(-1) || dateOf(data.created) || updated;
    } else {
      page.role = "source";
      page.group = "sources";
      page.since = dateOf(data.published) || dateOf(data.date) || dateOf(data.created) || updated;
    }
    return;
  }

  page.role = { concepts: "concept", entities: "entity", projects: "project", questions: "question" }[type] ?? type;
  page.group = "terms";
  page.since = updated;
}

function positionClaim(body, page) {
  const claim = section(body, "Claim");
  if (claim && claim.trim()) {
    const paragraph = claim.split(/\n\s*\n/).map((block) => block.trim()).find(Boolean);
    if (paragraph) return flat(paragraph);
  }
  return flat(summarize(body) || page.title);
}

function parseThread(body) {
  const thread = section(body, "Thread");
  const earlier = [];
  const proposed = [];
  if (!thread) return { earlier, proposed };

  const bullets = [];
  for (const line of thread.split(/\r?\n/)) {
    if (/^-\s/.test(line)) bullets.push(line);
    else if (bullets.length && line.trim()) bullets[bullets.length - 1] += ` ${line.trim()}`;
  }
  for (const bullet of bullets) {
    const prop = bullet.match(/Proposed stance \(unconfirmed, (\d{4}-\d{2}-\d{2})\)/);
    if (prop) {
      proposed.push({ date: prop[1], text: flat(bullet.replace(/^-\s*/, "").replace(/\*{0,2}Proposed stance \(unconfirmed, [^)]*\):?\*{0,2}:?/, ""), 160) });
      continue;
    }
    const dated = bullet.match(/^-\s+\*\*(\d{4}-\d{2}-\d{2}):?\*\*:?\s*(?:[—–-]\s*)?(.*)$/);
    if (dated) earlier.push({ date: dated[1], text: flat(dated[2], 160) });
  }
  return { earlier, proposed };
}

// ---------- matching ----------

function buildIndexes(pages) {
  const strong = new Map(); // full normalized name -> Set(page index)
  const wordIndex = new Map(); // word within a name -> Set(page index)
  const strictStrong = new Map(); // whole names of concepts, entities, projects, positions only
  const ownStrong = new Map(); // whole names of every other wiki page (notes, sources, questions)
  const phrase = new Map(); // contiguous 2-4 word run within a name -> Set(page index)
  const names = new Map(); // normalized (graph style) -> page, for link resolution
  const byPath = new Map(pages.map((page) => [page.id, page]));

  pages.forEach((page, index) => {
    const keys = [page.title, page.basename, ...page.aliases];
    for (const key of keys) {
      const normalized = normalize(key);
      if (normalized && !names.has(normalized)) names.set(normalized, page);
    }
    for (const key of keys) {
      const ws = wordsOf(key);
      if (!ws.length) continue;
      const full = ws.join(" ");
      if (!strong.has(full)) strong.set(full, new Set());
      strong.get(full).add(index);
      if (STRICT_TYPES.has(page.type)) {
        if (!strictStrong.has(full)) strictStrong.set(full, new Set());
        strictStrong.get(full).add(index);
      } else {
        // Also without a leading article, so "double-flattened human intention" names "The Double-Flattened Human Intention".
        for (const name of new Set([full, ws.length > 1 && ["the", "a", "an"].includes(ws[0]) ? ws.slice(1).join(" ") : full])) {
          if (!ownStrong.has(name)) ownStrong.set(name, new Set());
          ownStrong.get(name).add(index);
        }
      }
      for (let len = 2; len <= 4; len++) {
        for (let k = 0; k + len <= ws.length; k++) {
          const key = ws.slice(k, k + len).join(" ");
          if (!phrase.has(key)) phrase.set(key, new Set());
          phrase.get(key).add(index);
        }
      }
      for (const word of ws) {
        if (!wordIndex.has(word)) wordIndex.set(word, new Set());
        wordIndex.get(word).add(index);
      }
    }
  });
  return { strong, strictStrong, ownStrong, wordIndex, phrase, names, byPath };
}

const BOUNDARY = /[\n\r.!?;:,()\[\]"“”]/g;

function looksLikeJunk(chunk) {
  const bare = chunk.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (/[\/\\_@=]/.test(bare) || /^local_/i.test(bare) || bare.length > 30) return true;
  if (bare.length >= 6 && /^[0-9a-f]+$/i.test(bare) && /\d/.test(bare)) return true;
  if (bare.length >= 6 && (bare.match(/\d/g)?.length ?? 0) / bare.length > 0.5) return true;
  return false;
}

// Tokens carry a segment number: n-grams never cross newlines, sentence punctuation, brackets, quotes,
// or a path/ID/code-like chunk, which is skipped entirely.
function tokenize(prompt) {
  const breaks = [];
  for (const m of prompt.matchAll(BOUNDARY)) breaks.push(m.index);
  const junk = [];
  for (const m of prompt.matchAll(/\S+/g)) {
    if (looksLikeJunk(m[0])) {
      junk.push([m.index, m.index + m[0].length]);
      breaks.push(m.index, m.index + m[0].length);
    }
  }
  const tokens = [];
  for (const match of prompt.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)) {
    if (junk.some(([a, b]) => match.index >= a && match.index < b)) continue;
    tokens.push({
      raw: match[0],
      word: match[0].toLowerCase().replace(/['’]/g, ""),
      start: match.index,
      end: match.index + match[0].length,
      seg: breaks.filter((at) => at <= match.index).length,
      caps: match[0].length >= 2 && match[0] === match[0].toUpperCase() && /\p{L}/u.test(match[0]),
    });
  }
  return tokens;
}

function lookupStrong(strong, words) {
  return lookupKeyed(strong, words);
}

function lookupKeyed(map, words) {
  const found = new Set();
  const last = words.length - 1;
  for (const form of variants(words[last])) {
    const key = [...words.slice(0, last), form].join(" ");
    for (const index of map.get(key) ?? []) found.add(index);
  }
  return found;
}

function lookupWord(wordIndex, word) {
  const found = new Set();
  for (const form of variants(word)) for (const index of wordIndex.get(form) ?? []) found.add(index);
  return found;
}

// A note, source or question is named only by its whole title, file name or alias, and only when that name is
// distinctive: at most 3% of wiki pages (never fewer than 3) use the phrase. A one-word name must have 5+ letters and
// belong to a page that holds the user's own words (a note, their own article, a source with their take): an outside
// source titled with an ordinary word ("Untangle", "Dispatch") is not named by that word turning up in a prompt.
const OWN_NAME_SHARE = 0.03;
const OWN_NAME_WORDS = 8;
const holdsUserWords = (page) => page.type === "notes" || (page.type === "sources" && (page.author === "user" || page.role === "your-take"));

function findTermsStrict(prompt, indexes, pages = []) {
  const tokens = tokenize(prompt);
  const used = new Array(tokens.length).fill(false);
  const terms = [];
  for (let n = 5; n >= 1; n--) {
    for (let i = 0; i + n <= tokens.length; i++) {
      if (used.slice(i, i + n).some(Boolean)) continue;
      const slice = tokens.slice(i, i + n);
      if (slice[0].seg !== slice.at(-1).seg) continue;
      const words = slice.map((t) => t.word);
      if (n === 1) {
        if (STOPWORDS.has(words[0])) continue;
        if (words[0].length < 3 && !slice[0].caps) continue;
      } else if (words.every((w) => STOPWORDS.has(w))) continue;
      const pages = lookupKeyed(indexes.strictStrong, words);
      if (!pages.size) continue;
      for (let k = i; k < i + n; k++) used[k] = true;
      terms.push({ kind: "strong", text: prompt.slice(slice[0].start, slice.at(-1).end), words, start: slice[0].start, end: slice.at(-1).end, seeds: pages, wordSeeds: new Set() });
    }
  }
  const limit = Math.max(3, Math.floor(pages.length * OWN_NAME_SHARE));
  const share = new Map();
  const distinctive = (words) => {
    const key = words.join(" ");
    if (!share.has(key)) {
      const regex = textRegex(words);
      let n = 0;
      for (const page of pages) if (page.lower.match(regex) && ++n > limit) break;
      share.set(key, n <= limit);
    }
    return share.get(key);
  };
  for (let n = OWN_NAME_WORDS; n >= 1 && pages.length; n--) {
    for (let i = 0; i + n <= tokens.length; i++) {
      if (used.slice(i, i + n).some(Boolean)) continue;
      const slice = tokens.slice(i, i + n);
      if (slice[0].seg !== slice.at(-1).seg) continue;
      const words = slice.map((t) => t.word);
      if (n === 1 && (WORD_STOPWORDS.has(words[0]) || words[0].length < 5)) continue;
      if (words.every((w) => STOPWORDS.has(w))) continue;
      let found = lookupKeyed(indexes.ownStrong, words);
      if (n === 1) found = new Set([...found].filter((index) => holdsUserWords(pages[index])));
      if (!found.size || !distinctive(words)) continue;
      for (let k = i; k < i + n; k++) used[k] = true;
      terms.push({ kind: "strong", own: true, text: prompt.slice(slice[0].start, slice.at(-1).end), words, start: slice[0].start, end: slice.at(-1).end, seeds: found, wordSeeds: new Set() });
    }
  }
  return { terms: terms.sort((a, b) => a.start - b.start), tokens, used };
}

// Candidate concepts for an alias word: concept pages whose name contains it, minus those that declined it.
function candidatesOf(words, ctx) {
  const { pages, indexes } = ctx;
  const found = words.length === 1 ? lookupWord(indexes.wordIndex, words[0]) : lookupKeyed(indexes.phrase, words);
  const key = words.join(" ");
  return [...found].filter((i) => pages[i].type === "concepts" && !pages[i].declined.some((d) => wordsOf(d).join(" ") === key));
}

// Concentration of a word among concept pages: mentions in the candidate concepts and their linked pages,
// over mentions across all wiki pages.
function concentrationFor(words, ctx) {
  const { pages, indexes, outbound, inbound } = ctx;
  const candidates = candidatesOf(words, ctx);
  const regex = textRegex(words);
  const mentions = (i) => pages[i].lower.match(regex)?.length ?? 0;
  const local = new Set(candidates);
  for (const c of candidates) for (const n of [...outbound[c], ...inbound[c]]) local.add(n);
  let total = 0;
  let docs = 0;
  let wiki = 0;
  pages.forEach((page, i) => {
    wiki++;
    const m = mentions(i);
    total += m;
    if (m) docs++;
  });
  let inside = 0;
  for (const i of local) inside += mentions(i);
  const ordered = candidates.map((i) => ({ i, m: mentions(i) })).sort((a, b) => b.m - a.m || pages[a.i].id.localeCompare(pages[b.i].id)).map((x) => x.i);
  return { candidates: ordered, concentration: total ? inside / total : 0, bdf: wiki ? docs / wiki : 0 };
}

function aliasCheck(tokens, used, ctx) {
  let best = null;
  const seen = new Set();
  for (let n = 1; n <= 3; n++) {
    for (let i = 0; i + n <= tokens.length; i++) {
      const slice = tokens.slice(i, i + n);
      if (slice[0].seg !== slice.at(-1).seg || used.slice(i, i + n).some(Boolean)) continue;
      const words = slice.map((t) => t.word);
      if (WORD_STOPWORDS.has(words[0]) || WORD_STOPWORDS.has(words.at(-1)) || words.some((w) => w.length < 3 && n === 1)) continue;
      if (n === 1 && words[0].length < 3) continue;
      const key = words.join(" ");
      if (seen.has(key)) continue;
      seen.add(key);
      const count = candidatesOf(words, ctx).length;
      if (count < 1 || count > 4) continue;
      const { candidates, concentration, bdf } = concentrationFor(words, ctx);
      if (concentration >= 0.6 && bdf <= 0.3 && (!best || concentration > best.concentration)) {
        best = { word: slice.map((t) => t.raw).join(" "), words, start: slice[0].start, end: slice.at(-1).end, concentration, candidates };
      }
    }
  }
  return best;
}

export function aliasStats(root, word) {
  const pages = loadPages(root);
  const indexes = buildIndexes(pages);
  const indexOf = new Map(pages.map((page, i) => [page, i]));
  const outbound = pages.map(() => new Set());
  const inbound = pages.map(() => new Set());
  pages.forEach((page, i) => {
    for (const target of page.rawLinks) {
      const resolved = resolveLink(page, target, indexes.byPath, indexes.names);
      const j = resolved ? indexOf.get(resolved) : undefined;
      if (j === undefined || j === i) continue;
      outbound[i].add(j);
      inbound[j].add(i);
    }
  });
  const { candidates, concentration, bdf } = concentrationFor(wordsOf(word), { pages, indexes, outbound, inbound });
  return { word, concentration, bdfPct: bdf * 100, candidates: candidates.map((i) => pages[i].id) };
}

function findTerms(prompt, indexes) {
  const tokens = tokenize(prompt);
  const used = new Array(tokens.length).fill(false);
  const terms = [];

  for (let n = 5; n >= 1; n--) {
    for (let i = 0; i + n <= tokens.length; i++) {
      if (used.slice(i, i + n).some(Boolean)) continue;
      const slice = tokens.slice(i, i + n);
      if (slice[0].seg !== slice.at(-1).seg) continue;
      const words = slice.map((t) => t.word);
      if (n === 1) {
        const [t] = slice;
        if (STOPWORDS.has(t.word)) continue;
        if (t.word.length < 3 && !t.caps) continue;
      } else if (words.every((w) => STOPWORDS.has(w))) continue;
      const pages = lookupStrong(indexes.strong, words);
      if (!pages.size) continue;
      for (let k = i; k < i + n; k++) used[k] = true;
      const wordSeeds = new Set();
      if (n === 1) {
        const more = lookupWord(indexes.wordIndex, words[0]);
        if (more.size <= DF_LIMIT) for (const index of more) if (!pages.has(index)) wordSeeds.add(index);
      }
      terms.push({ kind: "strong", text: prompt.slice(slice[0].start, slice.at(-1).end), words, start: slice[0].start, end: slice.at(-1).end, seeds: pages, wordSeeds });
    }
  }

  const phraseSpans = [];
  for (let n = 4; n >= 2; n--) {
    for (let i = 0; i + n <= tokens.length; i++) {
      if (used.slice(i, i + n).some(Boolean)) continue;
      if (phraseSpans.some(([a, b]) => i >= a && i + n <= b)) continue;
      const slice = tokens.slice(i, i + n);
      if (slice[0].seg !== slice.at(-1).seg) continue;
      const words = slice.map((t) => t.word);
      if (words.every((w) => STOPWORDS.has(w))) continue;
      const pages = lookupKeyed(indexes.phrase, words);
      if (!pages.size) continue;
      phraseSpans.push([i, i + n]);
      terms.push({ kind: "phrase", text: prompt.slice(slice[0].start, slice.at(-1).end), words, start: slice[0].start, end: slice.at(-1).end, seeds: pages, wordSeeds: new Set() });
    }
  }

  tokens.forEach((token, i) => {
    if (used[i] || WORD_STOPWORDS.has(token.word) || token.word.length < 3) return;
    const seeds = lookupWord(indexes.wordIndex, token.word);
    if (seeds.size > DF_LIMIT) return;
    terms.push({ kind: seeds.size ? "word" : "text", text: token.raw, words: [token.word], start: token.start, end: token.end, seeds, wordSeeds: new Set() });
  });

  return terms.sort((a, b) => a.start - b.start);
}

function textRegexAny(wordLists) {
  const part = (words) => {
    const last = words.length - 1;
    return words.map((word, i) => (i === last ? `(?:${variants(word).map(escapeRegex).join("|")})` : escapeRegex(word))).join("[\\s\\-_]+");
  };
  const unique = [...new Map(wordLists.map((w) => [w.join(" "), w])).values()].sort((a, b) => b.length - a.length);
  return new RegExp(`(?<![\\p{L}\\p{N}-])(?:${unique.map(part).join("|")})(?![\\p{L}\\p{N}-])`, "gu");
}

function textRegex(words) {
  const last = words.length - 1;
  const parts = words.map((word, i) => (i === last ? `(?:${variants(word).map(escapeRegex).join("|")})` : escapeRegex(word)));
  return new RegExp(`(?<![\\p{L}\\p{N}-])${parts.join("[\\s\\-_]+")}(?![\\p{L}\\p{N}-])`, "gu");
}

function tagHit(page, words) {
  const needle = words.join(" ");
  const forms = new Set(variants(words.at(-1)).map((form) => [...words.slice(0, -1), form].join(" ")));
  return page.tags.some((tag) => {
    const key = wordsOf(tag).join(" ");
    return key === needle || forms.has(key);
  });
}

// ---------- main ----------

// ---------- new-term check ----------

const DEFINE_PATTERN = /(?:what i call|i call it|i call this|let['’]?s call it|let['’]?s call this|i['’]?m calling it)\s+/gi;
const QUOTE_PATTERNS = [/"([^"\n]{1,60})"/g, /“([^”\n]{1,60})”/g, /‘([^’\n]{1,60})’/g, /(?<![\p{L}\p{N}])'([^'\n]{1,60})'(?![\p{L}\p{N}])/gu];

function declinedTerms(root) {
  let text = "";
  try { text = fs.readFileSync(path.join(root, "wiki", "main", "log.md"), "utf8"); } catch { return new Set(); }
  const out = new Set();
  for (const m of text.matchAll(/^##\s*\[\d{4}-\d{2}-\d{2}\]\s*decline\s*\|\s*new term\s*["“](.+?)["”]\s*$/gim)) out.add(wordsOf(m[1]).join(" "));
  return out;
}

function findNewTerm(root, prompt, indexes, pages) {
  const declined = declinedTerms(root);
  const known = (words) => {
    if (!words.length || words.length > 4 || words.every((w) => STOPWORDS.has(w))) return true;
    if (lookupKeyed(indexes.strictStrong, words).size) return true;
    return [...variants(words.at(-1))].some((form) => declined.has([...words.slice(0, -1), form].join(" ")));
  };
  const tryCandidate = (raw, kind) => {
    const words = wordsOf(raw);
    return known(words) ? null : { term: raw.trim(), kind };
  };

  // (ii) defined term
  for (const m of prompt.matchAll(DEFINE_PATTERN)) {
    let rest = prompt.slice(m.index + m[0].length).replace(/^["“‘']/, "");
    const cut = rest.search(BOUNDARY_ONE);
    if (cut >= 0) rest = rest.slice(0, cut);
    const raw = [...rest.matchAll(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)].map((x) => x[0]);
    while (raw.length && ["the", "a", "an", "this", "that"].includes(raw[0].toLowerCase())) raw.shift();
    const picked = [];
    for (const word of raw) {
      if (picked.length && STOPWORDS.has(word.toLowerCase())) break;
      picked.push(word);
      if (picked.length === 4) break;
    }
    const hit = picked.length ? tryCandidate(picked.join(" "), "defined") : null;
    if (hit) return hit;
  }
  // (i) quoted term
  for (const pattern of QUOTE_PATTERNS) {
    for (const m of prompt.matchAll(pattern)) {
      const n = wordsOf(m[1]).length;
      if (n < 1 || n > 4) continue;
      const hit = tryCandidate(m[1], "quoted");
      if (hit) return hit;
    }
  }
  // (iii) hyphenated compound used in at most 2 wiki pages
  for (const m of prompt.matchAll(/(?<![\p{L}\p{N}\/\\_@=-])\p{L}+(?:-\p{L}+)+(?![\p{L}\p{N}\/\\_@=-])/gu)) {
    const words = wordsOf(m[0]);
    if (known(words)) continue;
    const regex = textRegex(words);
    let pagesWith = 0;
    for (const page of pages) if (page.lower.match(regex)) pagesWith++;
    if (pagesWith <= 2) return { term: m[0], kind: "compound" };
  }
  return null;
}

const BOUNDARY_ONE = /[\n\r.!?;:,()\[\]"“”]/;

export function buildContext(root, prompt, opts = {}) {
  const empty = { terms: [], pages: [] };
  const wikiRoot = path.join(root, "wiki", "main");
  if (!prompt || !String(prompt).trim() || !fs.existsSync(wikiRoot)) return empty;

  const pages = loadPages(root);
  const N = pages.length;
  if (!N) return empty;
  const indexes = buildIndexes(pages);
  const indexOf = new Map(pages.map((page, i) => [page, i]));

  // Link graph in both directions.
  const outbound = pages.map(() => new Set());
  const inbound = pages.map(() => new Set());
  pages.forEach((page, i) => {
    for (const target of page.rawLinks) {
      const resolved = resolveLink(page, target, indexes.byPath, indexes.names);
      const j = resolved ? indexOf.get(resolved) : undefined;
      if (j === undefined || j === i) continue;
      outbound[i].add(j);
      inbound[j].add(i);
    }
  });

  const newTerm = !opts.loose && !opts.topic && !opts.noChecks ? findNewTerm(root, String(prompt), indexes, pages) : null;
  let terms;
  let aliasInfo = null;
  let wordCount = 0;
  if (!opts.loose) {
    const found = findTermsStrict(String(prompt), indexes, pages);
    wordCount = new Set(found.tokens.map((t) => t.word).filter((w) => w.length >= 3 && !WORD_STOPWORDS.has(w))).size;
    terms = found.terms;
    aliasInfo = opts.noChecks ? null : aliasCheck(found.tokens, found.used, { pages, indexes, outbound, inbound });
    if (aliasInfo) {
      terms.push({ kind: "provisional", text: aliasInfo.word, words: aliasInfo.words, start: aliasInfo.start, end: aliasInfo.end, seeds: new Set(aliasInfo.candidates), wordSeeds: new Set() });
    }
  } else {
    terms = findTerms(String(prompt), indexes);
  }
  if (!terms.length || !terms.some((term) => term.seeds.size > 0)) {
    // Nothing name-matched: no pages. A new-term question still goes out, and a prompt with 10 or more different
    // content words gets the concept map, because a long prompt can be about a concept without naming one.
    const mapNames = opts.loose || opts.topic || opts.noMap || wordCount < MAP_ALONE_WORDS ? [] : pages.filter((page) => page.type === "concepts").map((page) => page.basename).sort((a, b) => a.localeCompare(b));
    return newTerm || mapNames.length ? { ...empty, prompt: String(prompt), topics: [], aliasCheck: null, newTermCheck: newTerm, otherConcepts: mapNames, layout: {} } : empty;
  }

  // reach[pageIndex] = Map(termIndex -> { strength, via, count? })
  const reach = new Map();
  const note = (pageIndex, termIndex, strength, via, detail) => {
    if (!reach.has(pageIndex)) reach.set(pageIndex, new Map());
    const current = reach.get(pageIndex).get(termIndex);
    if (!current || strength > current.strength) reach.get(pageIndex).set(termIndex, { strength, via, detail });
  };

  const wikiCount = pages.length || 1;
  const mentionCounts = [];
  const scanned = new Map();
  const counted = terms.map((term) => {
    const scanKey = `${term.kind}|${term.words.join(" ")}|${[...term.seeds].join(",")}`;
    const seen = scanned.get(scanKey);
    if (seen) {
      Object.assign(term, { anyRegex: seen.anyRegex, bdf: seen.bdf, weight: seen.weight });
      mentionCounts.push(seen.mentions);
      return seen.counts;
    }
    const regex = textRegex(term.words);
    // Mention bonus counts the term plus every matched name or alias of its seed pages.
    const names = [term.words];
    if (term.kind !== "provisional") {
      for (const seed of term.seeds) for (const key of [pages[seed].title, pages[seed].basename, ...pages[seed].aliases]) {
        const ws = wordsOf(key);
        if (ws.length && ws.length <= 6) names.push(ws);
      }
    }
    const anyRegex = textRegexAny(names);
    term.anyRegex = anyRegex;
    mentionCounts.push(pages.map((page) => page.lower.match(anyRegex)?.length ?? 0));
    const counts = new Array(N).fill(0);
    let bdf = 0;
    pages.forEach((page, i) => {
      const count = page.lower.match(regex)?.length ?? 0;
      counts[i] = count;
      if (count) bdf++;
    });
    term.bdf = bdf;
    term.weight = Math.max(0.3, Math.log(wikiCount / Math.max(1, bdf)));
    scanned.set(scanKey, { anyRegex, bdf, weight: term.weight, mentions: mentionCounts.at(-1), counts });
    return counts;
  });
  // ---- topics: a phrase plus the terms inside its span form one topic; other terms stand alone ----
  const topics = [];
  terms.forEach((term, ti) => { if (term.kind === "phrase") topics.push({ name: term.text, terms: [ti] }); });
  const topicOf = new Array(terms.length).fill(-1);
  topics.forEach((topic, k) => { topicOf[topic.terms[0]] = k; });
  terms.forEach((term, ti) => {
    if (term.kind === "phrase") return;
    const host = topics.findIndex((topic) => {
      const head = terms[topic.terms[0]];
      return topic.terms[0] !== ti && terms[topic.terms[0]].kind === "phrase" && head.start <= term.start && term.end <= head.end;
    });
    // The same page set named again ("HAI" five times, or "HAI" and "HAI thesis") is one topic, not several.
    const seedKey = (t) => (t.kind === "phrase" || t.kind === "text" ? null : `${t.kind === "provisional" ? "p" : "n"}:${[...t.seeds].sort((a, b) => a - b).join(",")}`);
    const twin = host >= 0 || seedKey(term) === null ? -1 : topics.findIndex((topic) => seedKey(terms[topic.terms[0]]) === seedKey(term));
    if (twin >= 0) {
      topics[twin].terms.push(ti);
      topicOf[ti] = twin;
    } else if (host >= 0) {
      topics[host].terms.push(ti);
      topicOf[ti] = host;
    } else {
      topicOf[ti] = topics.length;
      topics.push({ name: term.text, terms: [ti] });
    }
  });
  topics.forEach((topic) => { topic.weight = Math.max(...topic.terms.map((ti) => terms[ti].weight)); });
  // Keep the heaviest topics: 3 for a short prompt, up to 6 for a long one. A topic past the third must weigh at
  // least half the heaviest, so a common word that happens to be a page name does not ride in on a long prompt.
  topics.sort((x, y) => y.weight - x.weight);
  // --topic names the topic to open, so it is never the one cut.
  const wanted = opts.topic ? topics.findIndex((topic) => topic.name.toLowerCase() === String(opts.topic).trim().toLowerCase()) : -1;
  if (wanted > 0) topics.unshift(...topics.splice(wanted, 1));
  const promptChars = String(prompt).trim().length;
  const topicMax = promptChars < 600 ? 3 : promptChars < 2000 ? 4 : 6;
  const heaviest = topics[0]?.weight ?? 0;
  const keptTopics = topics.filter((topic, k) => k < 3 || (k < topicMax && topic.weight >= heaviest / 2));
  const droppedTopics = opts.loose ? [] : [...new Set(topics.filter((topic) => !keptTopics.includes(topic) && topic.terms.some((ti) => terms[ti].seeds.size)).map((topic) => topic.name))];
  topics.splice(0, topics.length, ...keptTopics);
  topicOf.fill(-1);
  topics.forEach((topic, k) => topic.terms.forEach((ti) => { topicOf[ti] = k; }));

  const topWeight = Math.max(0, ...terms.filter((_, ti) => topicOf[ti] >= 0).map((t) => t.weight));

  // For a position, only links in its current sections count as current. Links held only in the frontmatter,
  // ## Thread or ## Related concepts do not lead.
  const threadOnly = pages.map(() => new Set());
  pages.forEach((page, i) => {
    if (page.type !== "positions") return;
    const resolve = (t) => { const r = resolveLink(page, t, indexes.byPath, indexes.names); return r ? indexOf.get(r) : undefined; };
    const current = new Set();
    for (const heading of ["Claim", "Current view", "Supported by", "Open questions"]) {
      for (const m of (section(page.body, heading) ?? "").matchAll(LINK_PATTERN)) { const j = resolve(m[1]); if (j !== undefined) current.add(j); }
    }
    for (const j of outbound[i]) if (!current.has(j)) threadOnly[i].add(j);
  });
  const threadEdge = new Set();
  const solidLink = new Set();
  const cited = new Set(); // pages that a matched concept, position, project or entity links to in its own body
  const gate = new Set(); // positions linked from a qualifying node-type seed
  terms.forEach((term, ti) => {
    if (topicOf[ti] < 0) return;
    const counts = counted[ti];
    if (term.kind === "provisional") {
      for (const seed of term.seeds) note(seed, ti, 1.0, "provisional", null);
      return;
    }
    const allSeeds = new Set([...term.seeds, ...term.wordSeeds]);
    const seedStrength = (seed) => {
      if (term.seeds.has(seed) && term.kind === "strong") return 3;
      if (term.kind === "phrase") return 2.5;
      return NODE_TYPES.has(pages[seed].type) ? 2 : 1.75;
    };
    for (const seed of allSeeds) {
      note(seed, ti, seedStrength(seed), "name", null);
      for (const neighbor of new Set([...outbound[seed], ...inbound[seed]])) {
        if (allSeeds.has(neighbor)) continue;
        // A page the seed cites in its own body is stronger (2.0) than a page that merely links to the seed (1.5).
        note(neighbor, ti, outbound[seed].has(neighbor) ? 2.0 : 1.5, "link", pages[seed].id);
        if (threadOnly[seed].has(neighbor) && !inbound[seed].has(neighbor)) threadEdge.add(neighbor);
        else solidLink.add(neighbor);
        if (outbound[seed].has(neighbor) && STRICT_TYPES.has(pages[seed].type) && !threadOnly[seed].has(neighbor)) cited.add(neighbor);
        if (SEED_TYPES.has(pages[seed].type) && term.weight >= topWeight / 2) gate.add(neighbor);
      }
    }
    pages.forEach((page, i) => {
      if (counts[i] >= 3) note(i, ti, 1, "text", counts[i]);
      else if (tagHit(page, term.words)) note(i, ti, 1, "tag", null);
      // Title reach: the page's own title holds the term (or a matched name or alias of it) as a whole word.
      if (!allSeeds.has(i) && page.title.toLowerCase().match(term.anyRegex)) note(i, ti, 1.75, "title", null);
    });
  });

  // ---- per-page, per-topic scores ----
  const named = new Set(terms.filter((t) => t.kind !== "provisional").flatMap((t) => [...t.seeds]));
  // Concepts linked from the current-view sections of a named, active position count as named too.
  const tier2 = new Set([...named].filter((i) => pages[i].type === "concepts"));
  pages.forEach((page, i) => {
    if (!named.has(i) || page.type !== "positions" || page.role !== "current") return;
    for (const heading of ["Claim", "Current view", "Supported by"]) {
      const text = section(page.body, heading) ?? "";
      for (const m of text.matchAll(LINK_PATTERN)) {
        const target = resolveLink(page, m[1], indexes.byPath, indexes.names);
        const j = target ? indexOf.get(target) : undefined;
        if (j !== undefined && pages[j].type === "concepts") tier2.add(j);
      }
    }
  });
  const linkedToNamedConcept = (i) => [...outbound[i], ...inbound[i]].some((j) => tier2.has(j));
  // Fixed order: 1 current views, 2 the concept named, 3 its project, 4 the user's notes, own articles and questions,
  // 5 takes on sources, 6 outside sources, 7 every other kind (after the sources).
  const ownNamed = new Set(terms.filter((t) => t.own).flatMap((t) => [...t.seeds]));
  const rankOf = (page, i, late) => {
    if (late) return 7;
    if (page.group === "current") return 1;
    if (ownNamed.has(i)) return 2;
    if (page.type === "concepts") return tier2.has(i) ? 2 : 7;
    if (page.type === "projects") return named.has(i) || linkedToNamedConcept(i) ? 3 : 7;
    if (page.type === "questions" || page.type === "notes") return 4;
    if (page.type === "sources") return page.author === "user" || page.role === "your-take" ? 4 : 6;
    return 7;
  };
  // The user's own chain: one extra hop from a cited user page to a note or author:user source.
  const chain = new Set();
  const userPage = (i) => pages[i].type === "notes" || pages[i].type === "questions" || (pages[i].type === "sources" && pages[i].author === "user");
  for (const c of cited) {
    if (!userPage(c) || !reach.has(c)) continue;
    for (const ti of reach.get(c).keys()) {
      for (const n of outbound[c]) {
        if (cited.has(n) || named.has(n) || !(pages[n].type === "notes" || (pages[n].type === "sources" && pages[n].author === "user"))) continue;
        if (reach.get(n)?.has(ti)) continue;
        note(n, ti, 1.25, "chain", pages[c].id);
        chain.add(n);
      }
    }
  }
  const items = [];
  for (const [pageIndex, perTerm] of reach) {
    const page = pages[pageIndex];
    if (page.group === "current") {
      const eligible = gate.has(pageIndex) || [...perTerm.values()].some((hit) => hit.via === "name");
      if (!eligible) continue;
    }
    const topicScores = new Map();
    const termScores = new Map();
    let total = 0;
    let best = null;
    for (const [ti, hit] of perTerm) {
      const value = (hit.strength + 0.5 * Math.log(1 + Math.min(mentionCounts[ti][pageIndex], 5))) * terms[ti].weight;
      total += value;
      termScores.set(ti, value);
      topicScores.set(topicOf[ti], (topicScores.get(topicOf[ti]) ?? 0) + value);
      if (!best || value > best.value) best = { value, ti, hit };
    }
    if (total <= 0) continue;
    const term = terms[best.ti];
    let via;
    if (best.hit.via === "name") via = term.text;
    else if (best.hit.via === "link" || best.hit.via === "chain") via = `${term.text} → ${best.hit.detail}`;
    else if (best.hit.via === "provisional") via = `${term.text} (provisional)`;
    else if (best.hit.via === "tag") via = `tag: ${term.text}`;
    else if (best.hit.via === "title") via = `title: ${term.text}`;
    else via = `text: ${term.text} ×${best.hit.detail}`;
    let reason;
    if (best.hit.via === "name") reason = `you named "${term.text}"`;
    else if (best.hit.via === "link" || best.hit.via === "chain") reason = `through ${best.hit.detail}`;
    else if (best.hit.via === "provisional") reason = `provisional: "${term.text}" is not an alias yet`;
    else if (best.hit.via === "tag") reason = `tagged "${term.text}"`;
    else if (best.hit.via === "title") reason = `title has "${term.text}"`;
    else reason = `mentions "${term.text}" ${best.hit.detail}×`;
    items.push({ page, score: total, via, reason, rank: rankOf(page, pageIndex, threadEdge.has(pageIndex) && !solidLink.has(pageIndex) && [...perTerm.values()].every((h) => h.via === "link")), cited: cited.has(pageIndex), chain: chain.has(pageIndex) && !cited.has(pageIndex), topicScores, termScores, topics: [], provisional: best.hit.via === "provisional" });
  }

  // Topic membership: a page joins a topic when it reaches at least 30% of that topic's top page score.
  // Tier 4 is the user's own words. Cited-first applies only to notes and own articles; then chain pages; then the rest.
  const ownArticle = (x) => x.page.type === "notes" || (x.page.type === "sources" && x.page.author === "user");
  const t4 = (x) => (x.cited && ownArticle(x) ? 0 : x.chain ? 1 : 2);
  const citedFirst = (a, b) => (a.rank === 4 && b.rank === 4 ? t4(a) - t4(b) : 0);
  const orderCmp = (k) => (a, b) => a.rank - b.rank || citedFirst(a, b) || b.topicScores.get(k) - a.topicScores.get(k) || sinceKey(b.page).localeCompare(sinceKey(a.page)) || a.page.path.localeCompare(b.page.path);
  const sinceKey = (page) => (page.since === "undated" ? "" : page.since);
  const byTopicDesc = (a, b) => b.topics.length - a.topics.length || b.score - a.score || sinceKey(b.page).localeCompare(sinceKey(a.page)) || a.page.path.localeCompare(b.page.path);
  topics.forEach((topic, k) => {
    // A page passes if, for some qualifying term of the topic, it reaches 30% of that term's own top page score.
    // Word terms lighter than half the topic's top term weight get no cut of their own (weak-word protection).
    const wordTop = Math.max(0, ...topic.terms.filter((ti) => terms[ti].kind !== "phrase").map((ti) => terms[ti].weight));
    const qualifying = topic.terms.filter((ti) => terms[ti].kind === "phrase" || terms[ti].weight >= wordTop * 0.7);
    const tops = new Map(qualifying.map((ti) => [ti, Math.max(0, ...items.map((item) => item.termScores.get(ti) ?? 0))]));
    for (const item of items) {
      if (qualifying.some((ti) => (item.termScores.get(ti) ?? 0) > 0 && item.termScores.get(ti) >= tops.get(ti) * 0.3)) item.topics.push(k);
    }
  });
  const members = items.filter((item) => item.topics.length);
  const activeTopics = topics.map((_, k) => k).filter((k) => members.some((item) => item.topics.includes(k))).sort((x, y) => topics[y].weight - topics[x].weight);

  // --topic: restrict to one topic's members.
  let focus = null;
  if (opts.topic) {
    focus = activeTopics.find((k) => topics[k].name.toLowerCase() === String(opts.topic).trim().toLowerCase());
    if (focus === undefined) return empty;
  }
  const scoped = focus === null ? members : members.filter((item) => item.topics.includes(focus));
  if (focus !== null) activeTopics.splice(0, activeTopics.length, focus);

  const listed = new Set();
  const connectingAll = focus === null ? members.filter((item) => item.topics.length >= 2).sort(byTopicDesc) : [];
  const connecting = connectingAll.filter((item) => item.page.group !== "current").slice(0, 4);
  connecting.forEach((item) => listed.add(item));
  const current = scoped.filter((item) => item.page.group === "current").sort(byTopicDesc).slice(0, GROUPS[0].max);
  current.forEach((item) => listed.add(item));

  const caps = focus !== null ? [10, 20, 20] : activeTopics.length <= 1 ? [8, 10, 6] : activeTopics.length === 2 ? [5, 6, 3] : [4, 4, 2];
  const blocks = [];
  for (const k of activeTopics) {
    const block = { topic: k, rows: { terms: [], words: [], sources: [] } };
    ["terms", "words", "sources"].forEach((groupKey, gi) => {
      const rows = scoped
        .filter((item) => item.page.group === groupKey && item.topics.includes(k) && !listed.has(item))
        .sort(orderCmp(k))
        .slice(0, caps[gi]);
      rows.forEach((item) => listed.add(item));
      block.rows[groupKey] = rows;
    });
    blocks.push(block);
  }
  for (const block of blocks) block.more = members.filter((item) => item.topics.includes(block.topic) && !listed.has(item)).length;

  // Short-block selection: round-robin over topics (weight order); per topic, in turn, best term entry, best words page, best source.
  const shortCurrent = current.slice(0, 3);
  const shown = new Set(shortCurrent);

  // "Since this view": the user's own words on the same ground, dated on or after the view.
  const monthOf = (d) => d.slice(0, 7);
  const sinceLines = new Map(); // position id -> [{ date, path, label, newer }]
  const sinceIds = new Set();
  let sinceBudget = 6;
  for (const view of shortCurrent) {
    if (sinceBudget <= 0) break;
    const vi = indexOf.get(view.page);
    const viewDate = view.page.since;
    if (!viewDate || viewDate === "undated") continue;
    const targets = new Set([vi]);
    for (const heading of ["Claim", "Current view", "Supported by"]) {
      for (const m of (section(view.page.body, heading) ?? "").matchAll(LINK_PATTERN)) {
        const r = resolveLink(view.page, m[1], indexes.byPath, indexes.names);
        const j = r ? indexOf.get(r) : undefined;
        if (j !== undefined && pages[j].type === "concepts") targets.add(j);
      }
    }
    const found = [];
    pages.forEach((page, i) => {
      if (i === vi) return;
      const isTake = page.type === "sources" && page.role === "your-take";
      const isArticle = page.type === "sources" && page.author === "user";
      if (!(page.type === "notes" || isTake || isArticle)) return;
      if (![...outbound[i], ...inbound[i]].some((j) => targets.has(j))) return;
      const date = isTake ? page.extra.takeStamp : page.type === "notes" ? dateOf(page.data.created) : dateOf(page.data.published);
      if (!date || !/^\d{4}-\d{2}(-\d{2})?$/.test(date)) return;
      const onOrAfter = date.length === 7 ? date >= monthOf(viewDate) : date >= viewDate;
      if (!onOrAfter) return;
      const newer = date.length === 7 ? date > monthOf(viewDate) : date > viewDate;
      found.push({ date, path: page.path, id: page.id, newer, label: isTake ? "your take" : page.type === "notes" ? "your note" : "your article" });
    });
    found.sort((a, b) => monthOf(b.date).localeCompare(monthOf(a.date)) || (b.date.length - a.date.length) || b.date.localeCompare(a.date) || a.path.localeCompare(b.path));
    const mine = [];
    for (const f of found) {
      if (mine.length >= 4 || sinceBudget <= 0) break;
      if (sinceIds.has(f.id)) continue;
      mine.push(f);
      sinceIds.add(f.id);
      sinceBudget--;
    }
    if (mine.length) sinceLines.set(view.page.id, mine);
  }
  // Fill Read first tier by tier (2 to 6); inside a tier, topics alternate one page at a time.
  // 10 pages for up to 3 topics, 2 more for each further topic.
  const readMax = 10 + 2 * Math.max(0, activeTopics.length - 3);
  const readFirst = [];
  for (const tier of [2, 3, 4, 5, 6, 7]) {
    const queues = activeTopics.map((k) => scoped
      // A page listed under a view as "since this view" is not repeated here, unless the user named it.
      .filter((item) => item.page.group !== "current" && (!sinceIds.has(item.page.id) || ownNamed.has(indexOf.get(item.page))) && Math.floor(item.rank) === tier && item.topics.includes(k))
      .sort(orderCmp(k)));
    let progress = true;
    while (readFirst.length < readMax && progress) {
      progress = false;
      for (const queue of queues) {
        if (readFirst.length >= readMax) break;
        const pick = queue.find((item) => !shown.has(item));
        if (pick) {
          shown.add(pick);
          readFirst.push(pick);
          progress = true;
        }
      }
    }
  }
  const moreShort = activeTopics.map((k) => ({ topic: topics[k].name, n: members.filter((item) => item.topics.includes(k) && !shown.has(item)).length }));

  const chosenSet = new Set([...listed, ...shown]);
  const chosen = [...chosenSet];

  const reachedTerms = new Set(chosen.flatMap((item) => [...reach.get(indexOf.get(item.page)).keys()]));
  const keptTerms = terms
    .map((term, ti) => ({ ti, text: term.text, start: term.start, end: term.end, pages: [...term.seeds, ...term.wordSeeds].map((i) => pages[i].id) }))
    .filter((t) => reachedTerms.has(t.ti));

  const pair = (connectingAll[0]?.topics ?? activeTopics).slice(0, 2).map((k) => topics[k].name);
  const overlap = { count: connectingAll.length, pages: connectingAll.slice(0, 3).map((item) => item.page.id), topics: pair, reaching: activeTopics.length };

  // Every concept; the renderer leaves out the ones its page block prints.
  const otherConcepts = focus !== null || opts.noMap || opts.loose ? [] : pages
    .filter((page) => page.type === "concepts")
    .map((page) => page.basename)
    .sort((a, b) => a.localeCompare(b));

  const toRow = (item) => ({
    id: item.page.id,
    path: item.page.path,
    title: item.page.title,
    type: item.page.type,
    role: item.page.role,
    since: item.page.since,
    via: item.via,
    reason: item.reason,
    provisional: item.provisional || undefined,
    score: Math.round(item.score * 100) / 100,
    topics: item.topics.map((k) => topics[k].name),
    group: item.page.group,
    detail: detailFor(item.page),
  });
  const ids = (list) => list.map((item) => item.page.id);

  return {
    prompt: String(prompt),
    aliasCheck: aliasInfo ? { word: aliasInfo.word, concentration: Math.round(aliasInfo.concentration * 1000) / 1000, candidates: aliasInfo.candidates.map((i) => pages[i].id) } : null,
    strict: !opts.loose,
    newTermCheck: newTerm,
    dropped: droppedTopics,
    readMax,
    otherConcepts,
    overlap,
    topics: activeTopics.map((k) => ({ name: topics[k].name, weight: Math.round(topics[k].weight * 100) / 100, terms: topics[k].terms.map((ti) => terms[ti].text) })),
    terms: keptTerms.map(({ ti, ...rest }) => rest),
    pages: chosen.map(toRow),
    layout: {
      connecting: ids(connecting),
      current: ids(current),
      blocks: blocks.map((block) => ({ topic: topics[block.topic].name, more: focus !== null ? 0 : block.more, terms: ids(block.rows.terms), words: ids(block.rows.words), sources: ids(block.rows.sources) })),
      shortCurrent: ids(shortCurrent),
      since: Object.fromEntries(sinceLines),
      readFirst: ids(readFirst),
      moreShort,
      members: members.map((item) => ({ id: item.page.id, group: item.page.group, topicScores: Object.fromEntries(item.topics.map((k) => [topics[k].name, Math.round(item.topicScores.get(k) * 100) / 100])), topics: item.topics.map((k) => topics[k].name), score: Math.round(item.score * 100) / 100 })),
    },
  };
}

function detailFor(page) {
  if (page.role === "current") return { claim: page.extra.claim, ...page.extra.thread };
  if (page.role === "your-take") return { take: page.extra.takeStamp, proposedTake: page.extra.proposedTake };
  if (page.type === "sources") return { proposedTake: page.extra.proposedTake };
  if (page.group === "terms") return { summary: flat(summarize(page.body) || "") };
  return {};
}

// ---------- output ----------


function newTermLine(info) {
  return `New term check: "${info.term}" is not in Engram yet. Ask the user: is "${info.term}" a new idea of yours, worth a concept page?`;
}

function aliasLine(info) {
  const [first, ...rest] = info.candidates;
  return `Alias check: "${info.word}" is not a concept name or alias yet. Ask the user: add "${info.word}" to the aliases of ${first}${rest.length ? ` (or ${rest.join(", ")})` : ""}?`;
}

function describe(item) {
  return describeBase(item);
}

function describeBase(item) {
  const pending = item.detail?.proposedTake ? " (proposed take pending, not the user's view)" : "";
  if (item.group === "current") return `since ${item.since}: ${item.detail.claim}`;
  if (item.group === "terms") {
    const label = item.role === "position" ? "position, not active: " : "";
    return `${label}${item.detail.summary || item.since}`;
  }
  if (item.group === "words") return `${item.role === "your-take" ? `take ${item.detail.take || item.since}` : `note ${item.since}`}${pending}`;
  if (item.group === "sources") return `${item.since}${pending}`;
  return item.since;
}

export function renderLong(result) {
  if (!result.pages.length) return "";
  const byId = new Map(result.pages.map((p) => [p.id, p]));
  const get = (list) => list.map((id) => byId.get(id)).filter(Boolean);
  const lines = ["Engram context for this prompt — computed from wiki/main; open the pages you need before answering."];

  const termParts = result.terms.map((term) => {
    if (!term.pages.length) return `${term.text} (text only)`;
    const shown = term.pages.slice(0, 3).join(", ");
    return `${term.text} → ${shown}${term.pages.length > 3 ? " …" : ""}`;
  });
  lines.push(`Terms: ${termParts.join("; ")}`);
  if (result.aliasCheck) lines.push(aliasLine(result.aliasCheck));
  if (result.newTermCheck) lines.push(newTermLine(result.newTermCheck));

  const ov = result.overlap;
  if (ov && ov.reaching >= 2 && !result.focus) {
    lines.push(ov.count
      ? `Overlap: ${ov.count} page(s) connect "${ov.topics[0]}" and "${ov.topics[1]}" — ${ov.pages.join(", ")}`
      : `Overlap: no page connects "${ov.topics[0]}" and "${ov.topics[1]}" yet.`);
  }

  const layout = result.layout;
  const connecting = get(layout.connecting);
  if (connecting.length) {
    lines.push("Pages connecting topics:");
    for (const item of connecting) lines.push(`- ${item.path} (${item.role}) — ${describe(item)} [topics: ${item.topics.join(" + ")}] (${item.reason})`);
  }

  const current = get(layout.current);
  if (current.length) {
    lines.push(GROUPS[0].title);
    for (const item of current) {
      lines.push(`- ${item.path} — ${describe(item)} [topic: ${item.topics.join(", ")}] (${item.reason})`);
      for (const e of (item.detail.earlier ?? []).filter((e) => e.date < item.since).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 2)) {
        lines.push(`    earlier view (${e.date}): ${e.text}`);
      }
      for (const p of (item.detail.proposed ?? []).slice(0, 2)) {
        lines.push(`    proposed, unconfirmed (${p.date}) — not the user's view: ${p.text}`);
      }
    }
  }

  const multi = layout.blocks.length > 1;
  for (const block of layout.blocks) {
    const sections = [[GROUPS[1].title, get(block.terms)], [GROUPS[2].title, get(block.words)], [GROUPS[3].title, get(block.sources)]];
    if (!sections.some(([, rows]) => rows.length) && !block.more) continue;
    if (multi) lines.push(`Topic: ${block.topic}`);
    for (const [title, rows] of sections) {
      if (!rows.length) continue;
      lines.push(title);
      for (const item of rows) lines.push(`- ${item.path} — ${describe(item)} (${item.reason})`);
    }
    if (block.more) lines.push(`+${block.more} more on "${block.topic}": node bin/engram-context.mjs --topic "${block.topic}" "${String(result.prompt).replace(/"/g, '\\"')}"`);
  }

  let text = lines.join("\n");
  while (text.length > MAX_CHARS && lines.length > 3) {
    lines.pop();
    text = lines.join("\n");
  }
  return text;
}

const clip = (text, n) => flat(text, n);

// The meaning layer: names cannot catch a prompt that is about a concept without naming it, so the agent, which can
// judge meaning, gets the names of the concepts no word in the prompt reached. Names only, one line, capped.
const CONCEPT_MAP_CHARS = 1800;
const MAP_ALONE_WORDS = 10;

function conceptMapLine(result, above = "") {
  // A concept printed above is already sent; one that was reached but not printed still belongs in the map.
  const printed = new Set([...above.matchAll(/concepts\/([^\s,]+?)(?:\.md\b|,|$)/gm)].map((m) => m[1]));
  const names = (result.otherConcepts ?? []).filter((name) => !printed.has(name));
  if (!names.length) return "";
  // No wiki path is written here: Engram Graph lights every wiki path the hook prints, and these names are not sent pages.
  const head = "\nOther concepts in Engram that no word in this prompt named. If the prompt is about one of them by meaning, open its page in the wiki's concepts folder too: ";
  const shown = [];
  let size = head.length;
  for (const name of names) {
    if (size + name.length + 2 > CONCEPT_MAP_CHARS - 40) break;
    shown.push(name);
    size += name.length + 2;
  }
  const rest = names.length - shown.length;
  return `${head}${shown.join(", ")}${rest ? ` (+${rest} more in the concepts folder)` : ""}`;
}

export function renderContext(result) {
  if (result.focus) return renderLong(result);
  if (!result.pages.length) {
    if (result.newTermCheck) return ["Engram context for this prompt (from wiki/main). Read these before answering; the user's current views outrank everything else.", newTermLine(result.newTermCheck)].join("\n") + conceptMapLine(result);
    return result.otherConcepts?.length ? `Engram context for this prompt (from wiki/main): no page name matched.${conceptMapLine(result)}` : "";
  }
  const byId = new Map(result.pages.map((p) => [p.id, p]));
  const get = (list) => list.map((id) => byId.get(id)).filter(Boolean);
  const layout = result.layout;
  const topicNames = result.topics.map((t) => t.name);

  const build = (readCount, sumLen = 90, claimLen = 140) => {
    const lines = [
      "Engram context for this prompt (from wiki/main). Read these before answering; the user's current views outrank everything else.",
      `Matched: ${topicNames.join(", ")}`,
    ];
    if (result.aliasCheck) lines.push(aliasLine(result.aliasCheck));
    if (result.newTermCheck) lines.push(newTermLine(result.newTermCheck));
    const current = get(layout.shortCurrent);
    if (current.length) {
      lines.push("Current views:");
      for (const item of current) {
        lines.push(`- ${item.path} (since ${item.since}): ${clip(item.detail.claim, claimLen)} (${item.reason})`);
        const earlier = (item.detail.earlier ?? []).filter((e) => e.date < item.since).sort((a, b) => b.date.localeCompare(a.date))[0];
        if (earlier) lines.push(`    earlier view (${earlier.date}): ${clip(earlier.text, 90)}`);
        for (const p of (item.detail.proposed ?? []).slice(0, 2)) lines.push(`    proposed, unconfirmed (${p.date}) — not the user's view: ${clip(p.text, 90)}`);
        const since = (layout.since ?? {})[item.id] ?? [];
        for (const f of since) lines.push(`    ${f.newer ? "newer than this view" : "since this view"} (${f.date}): ${f.path} (${f.label})`);
        if (since.some((f) => f.newer)) lines.push("    Newer words exist: check whether this view still holds; if they differ, tell the user.");
      }
    }
    const read = get(layout.readFirst).slice(0, readCount);
    if (read.length) {
      lines.push("Read first:");
      for (const item of read) {
        const pending = item.detail?.proposedTake ? " — proposed take pending, not the user's view" : "";
        const why = ` (${item.reason})`;
        if (item.group === "terms") lines.push(`- ${item.path} (${item.role === "position" ? "position, not active" : item.role}): ${clip(item.detail.summary || "", sumLen)}${why}`);
        else if (item.group === "words") lines.push(`- ${item.path} (${item.role === "your-take" ? `your take, ${item.detail.take || item.since}` : `your note, ${item.since}`})${pending}${why}`);
        else lines.push(`- ${item.path} (source, ${item.since})${pending}${why}`);
      }
    }
    if (result.overlap && result.overlap.reaching >= 2) {
      const ov = result.overlap;
      lines.push(ov.count ? `Connects both: ${ov.pages.slice(0, 2).join(", ")}` : `No page connects "${ov.topics[0]}" and "${ov.topics[1]}" yet.`);
    }
    const more = (layout.moreShort ?? []).filter((m) => m.n > 0);
    if (result.dropped?.length) {
      const names = result.dropped.slice(0, 5).map((name) => `--topic "${clip(name, 40)}"`).join(", ");
      lines.push(`Also named, not opened: ${names}${result.dropped.length > 5 ? ` (+${result.dropped.length - 5} more)` : ""}`);
    }
    if (more.length) lines.push(`More: ${more.map((m) => `--topic "${m.topic}" (+${m.n})`).join(", ")} — node bin/engram-context.mjs --topic "<topic>" "<prompt>"`);
    return lines.join("\n");
  };

  let count = result.readMax ?? 10;
  const room = 3000 + 250 * Math.max(0, count - 10);
  let text = build(count);
  for (const [sum, claim] of [[60, 120], [40, 100], [20, 80]]) {
    if (text.length <= room) break;
    text = build(count, sum, claim);
  }
  while (text.length > room && count > 0) text = build(--count, 20, 80);
  if (text.length > room) text = text.slice(0, room - 1);
  return text + conceptMapLine(result, text);
}

export function sessionView(root) {
  const wikiRoot = path.join(root, "wiki", "main");
  if (!fs.existsSync(wikiRoot)) return "";
  const rows = [];
  for (const file of listMarkdownSync(path.join(wikiRoot, "positions"))) {
    const id = path.relative(wikiRoot, file).split(path.sep).join("/").replace(/\.md$/, "");
    const page = buildPage({ id, type: "positions", file, text: fs.readFileSync(file, "utf8"), pagePath: `wiki/main/${id}.md` });
    if (page.role === "current") rows.push(page);
  }
  if (!rows.length) return "";
  rows.sort((a, b) => b.since.localeCompare(a.since) || a.path.localeCompare(b.path));
  const lines = ["Current views (the user's confirmed stance; outranks everything below):"];
  for (const page of rows) lines.push(`- ${page.path} — since ${page.since}: ${page.extra.claim}`);
  return lines.join("\n");
}

// ---------- CLI ----------

export function runCli(argv, root, readStdin = () => fs.readFileSync(0, "utf8")) {
  const rest = [...argv];
  let topic = null;
  const topicAt = rest.indexOf("--topic");
  if (topicAt !== -1) topic = rest.splice(topicAt, 2)[1] ?? null;
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  const positional = rest.filter((a) => !a.startsWith("--"));

  if (flags.has("--session")) {
    const text = sessionView(root);
    if (!text) return "";
    return flags.has("--cursor") ? JSON.stringify({ additional_context: text }) : text;
  }

  let prompt = positional.join(" ");
  if (flags.has("--hook")) {
    let raw = "";
    try {
      raw = readStdin();
    } catch {
      return "";
    }
    if (!raw.trim()) return "";
    prompt = String(JSON.parse(raw)?.prompt ?? "");
  }
  // The app can prefix real prompts with reminders: drop every <system-reminder> block, wherever it appears.
  prompt = prompt.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/g, "");
  // The app wraps pasted text in <pasted_content id="…"> tags. The tags are not the user's words: blank them, keeping
  // every other character where it was so term positions still fit the prompt.
  // The first character becomes a line break, so words on either side of a tag are never read as one phrase.
  prompt = prompt.replace(/<\/?pasted_content(?:\s+id="[^"\n]{0,40}")?\s*>/g, (tag) => `\n${" ".repeat(tag.length - 1)}`);
  if (flags.has("--hook") && /^\s*<(?:cross-session-message|agent-message|task-notification|side-sessions-event|ci-monitor-event)/.test(prompt)) return "";
  // A message written by a session that started this one: use only its Task text, and ask no alias or new-term question.
  let started = false;
  if (/^[ \t]*Background \(from the session that started this one\)/m.test(prompt)) {
    started = true;
    const lines = prompt.split(/\r?\n/);
    const at = lines.findIndex((line) => /^Task:/.test(line));
    if (at >= 0) {
      const taken = [lines[at].replace(/^Task:\s*/, "")];
      for (const line of lines.slice(at + 1)) {
        if (/^Shared notes folder/.test(line)) break;
        taken.push(line);
      }
      prompt = taken.join("\n");
    }
  }
  if (!prompt.trim()) return "";

  // --no-checks: pages only, no alias or new-term question. A session in another project sends
  // this while Engram Graph is open; those questions belong to sessions in the Engram folder.
  const result = buildContext(root, prompt, { topic, loose: flags.has("--loose"), noChecks: started || flags.has("--no-checks"), noMap: flags.has("--no-checks") });
  result.focus = topic !== null;
  if (!result.pages.length && !result.newTermCheck && !result.otherConcepts?.length) return "";
  if (flags.has("--json")) {
    return JSON.stringify({ ...(flags.has("--loose") ? {} : { aliasCheck: result.aliasCheck ?? null, newTermCheck: result.newTermCheck ?? null }), terms: result.terms, topics: result.topics, pages: result.pages.map(({ group, detail, ...rest }) => rest) });
  }
  return renderContext(result);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const out = runCli(process.argv.slice(2), root);
    if (out) process.stdout.write(`${out}\n`);
  } catch (error) {
    process.stderr.write(`engram context: ${String(error?.message ?? error).split("\n")[0]}\n`);
  }
  process.exitCode = 0;
}
