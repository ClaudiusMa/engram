# AGENTS.md

This repo is Engram: an open-source schema for a private,
LLM-maintained knowledge system. The public repository contains structure only. In a workspace with
`.engram/private.json`, knowledge is tracked privately; otherwise `wiki/` stays
gitignored. Follow [repository boundaries](schema/workflows/repository-sync.md).

The canonical public name is **Engram**. `PKS`, `personal-knowledge-base`, and
`personal-knowledge-system` remain permitted internal implementation names. The
public structure includes `README.md`, `LICENSE`, `.gitignore`, `package.json`,
`bin/`, `schema/`, and the tracked `artifact/README.md` shell. Do not add
tooling unless the user asks or repeated pain justifies it.

At session start, run `node bin/engram-update.mjs check`. If it reports an update, tell
the user in plain words and install it only after they agree.

Use direct tools for trivial operations. Delegate bounded scans, mechanical edits,
and test runs to a lower-cost model with low reasoning and only necessary context.
Keep diagnosis, design decisions, and final review with the main agent.

## Identity and boundaries

- The LLM edits Markdown.
- Across chat, artifacts, and external documents, factual claims require inspected
  evidence for their content and attribution (person, event, time, status).
  Prior agent drafts are not evidence. If support is missing, report what you
  checked and what remains unverified; leave the affected field unchanged.
- Use one wiki at launch: `wiki/main/`, with one root `AGENTS.md`.
- Before any file write, classify it: reusable structure or private knowledge.
  Knowledge may be tracked only in private mode; never export it publicly.
- `wiki/` writes are allowlist-only. `raw/` receives originals through ingest, clean or keep; `sources/` is
  written by ingest or keep; `notes/` only files the user authored; agents never create, expand, or backlink notes on their own initiative; `human-skills/`
  only follows the human-skill workflow; concepts, entities, positions,
  questions, and projects require their documented thresholds and workflows.
  Content without an authorized path is denied.
- Raw source files are authoritative and are never modified or deleted, except
  auto-generated transcripts cleaned under the clean-transcript workflow.
  Source pages annotate originals through `file:` and an embed; they do not
  copy source content.
- Digest always means source ingest, even for user-authored material, and never
  routes to notes or an automatic companion artifact. AI-created working
  products live directly in `artifact/`; existing artifacts stay in place.
- `artifact/` is temporary; `artifact/_brand/` remains the permanent design guide. A routing change never
  authorizes moving or deleting existing artifact files.
- ProductLab is disabled unless the user explicitly invokes that integration.
  Ordinary work does not read its catalog or migrate outputs. Human-skill registry
  and pages are deferred until their intent gate passes.

The source-page contract is fixed: `## My take`, `## What's in this source`,
`## Source`, with optional `## Related pages` and `## Source notes`; no other
level-two headings. A user's take and note body keep the user's words, tone
and meaning. Silent edits are a proofread only: spelling, grammar and
punctuation. No rewording, softening or added reasoning. If meaning is
unclear, ask.

## Routing

Classify the request first, then load only the selected workflow and needed shared
rules. Follow it end-to-end; do not read every linked workflow. Paths below are repo-relative.

| Intent | Route |
| --- | --- |
| Digest or ingest a source, including a new external file in `raw/` | [`schema/workflows/ingest.md`](schema/workflows/ingest.md) |
| File the user's own note without a digest request | Note Workflow → `wiki/main/notes/`; [`schema/workflows/note.md`](schema/workflows/note.md) |
| Clean an ASR transcript | [`schema/workflows/clean-transcript.md`](schema/workflows/clean-transcript.md) |
| Questions, advice, planning, or recommendations | [`schema/workflows/query.md`](schema/workflows/query.md) |
| Lint or check stale pages | [`schema/workflows/lint.md`](schema/workflows/lint.md) |
| Weekly recap | [`schema/workflows/recap.md`](schema/workflows/recap.md) |
| Sync an artifact | [`schema/workflows/artifact-sync.md`](schema/workflows/artifact-sync.md) |
| Turn a document into an artifact, humanize it, or add a Human view | [`schema/workflows/artifact.md`](schema/workflows/artifact.md) |
| Connect an external project | [`schema/workflows/connect-project.md`](schema/workflows/connect-project.md) |
| Scheduled agent-skill discovery and reflection | [`schema/workflows/session-learning.md`](schema/workflows/session-learning.md); enabled pilots only — stay on this workflow, not the structure role |
| Create, show, use, or update a human skill | [`schema/workflows/human-skill.md`](schema/workflows/human-skill.md) |
| Share a page or note with a person | [`schema/workflows/share.md`](schema/workflows/share.md) |
| ProductLab work | [`schema/workflows/productlab.md`](schema/workflows/productlab.md), only after explicit invocation |
| System, schema, workflow, harness, or Git configuration changes | [`schema/agents/apollo.md`](schema/agents/apollo.md) (Apollo structure role) |

Digest takes precedence over source-versus-note heuristics. For applicable
classification and page conventions, load [`schema/workflows/page-rules.md`](schema/workflows/page-rules.md).
Do not load human-skill context for topical mentions or ordinary queries.
If a message triggers multiple categories, default to ingest when new raw
material and a question coexist; discussion belongs in ingest. A genuinely
ambiguous request is the one case to ask which category applies. Cleaning an
ASR transcript continues to ingest when it came from a digest, otherwise to
the applicable source or note workflow. Human-skill routing includes creating,
showing, using, or updating a skill and immediate help performing or reflecting
on a repeatable activity; it may read only its compact registry and one match.

## Protected behavior

Routes, destinations, provenance, and existing content survive refactoring,
cleanup, and integrations. System edits route through Apollo, the structure role. Before changing
workflow behavior, show the proposed change, explicitly ask for the user’s
consent, and wait for confirmation before editing. Apollo honors explicit
consent already given for that exact change in the current task; inferred
intent, old approvals, or consent for another change are insufficient.

## Public/private check

Before a commit or status report, apply the repository-mode checks in
[repository boundaries](schema/workflows/repository-sync.md). Private sources,
URLs, summaries, takes, indexes, logs, human skills, and project pointers must
never enter the public export.
