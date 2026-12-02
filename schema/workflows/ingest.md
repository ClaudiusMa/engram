# Ingest Workflow

> This routed procedure is extracted from the root contract. Load it only for this route; repository-relative paths are relative to the Engram root.

Read [shared page rules](page-rules.md) before writing. For an ASR source, follow [cleaning](clean-transcript.md) before ingesting.

- Source digesting preserves the original source-page design: a factual `## What's in this source` index, the original reference in `## Source`, and the user's confirmed reaction in `## My take`. Explain and discuss the source in conversation; do not substitute a separate digest file, add an AI-summary section, or put agent interpretation into the user's take. The source page is the filed result of digesting.

Digest requests use this workflow end-to-end. Create or update the source annotation rather than creating a note or an automatic companion artifact. For a website, retain an original capture or a clearly labeled live-source pointer in `raw/`; never present a URL pointer as a captured copy. If the source was already ingested, update its existing annotation instead of duplicating it.

A keep is a passage the user keeps from a conversation with the keep box (`bin/co-thinking-box/`). The box files it as a source at once: the passage word for word, with the user's why exactly as typed, in `raw/`, and a source page in `sources/` whose `## My take` is that why, proofread under the take-protection rule, under a day heading (`### YYYY-MM-DD`), or `_None yet._` when they gave none. That take is the user's own and confirmed; never hold it as a proposed take. Treat the page like any other source page.

When the user signals new material for ingestion, check `wiki/main/raw/` for pending files before ingesting. Any file there that is not referenced by an existing source page's `file:` frontmatter is pending. If the user has not identified a file, surface the pending list and ask which one to process; if only one is pending, begin with that file and confirm what you're doing.

At the same point, list source pages holding a proposed take awaiting confirmation (`grep -l "Proposed take (unconfirmed" wiki/main/sources/`), oldest first, at most five, one line each, and ask the user to confirm, correct, or drop each. Do not wait on the answer to begin the new source.

1. Read `wiki/main/index.md` first.
2. Read related pages suggested by the index.
3. Read the new source.
4. Identify likely related entities, concepts, positions, questions, past sources, and connected projects. Read the one-line meaning of every row in the index's Concepts and Positions tables for this; a name alone is not enough to judge.
5. Connect the source to what is already in the wiki. A connection is three things: a passage of the source, the existing page it touches, and why in one sentence (the passage supports, challenges, extends, or is an example of that page). Look across concepts, positions, questions, entities, projects, the user's notes, and other sources and their takes. A shared topic word is not a connection, and neither is membership or description: the series an episode belongs to, or the product or company a source is about, gets an ordinary link, not a connection. Record only connections that would change how the user reads the page touched; most sources have between none and four. None is a valid result; then write `- Connections: none found.` in `## Source notes`. When only a summary or show notes were read, record a connection only where those notes state the idea outright.
   - Record each connection on the source page in `## Related pages` as `- [[page]] — <the passage, in a few words>: <why>`, and link inline in `## What's in this source` where natural.
   - When the page is a concept, entity, question or another source, also add the source with the same reason to that page's related sources; if the page already lists the source, add the reason to that line instead of a second line.
   - When the page is a position or a note, record it on the source page only. Those pages are the user's own: raise the connection in step 7, and add it to a position only on the user's yes. Never backlink a note.
   - In a batch, sources may connect to each other.
   - Concepts the source names: for each term, framework or idea the source itself names and explains, check whether a concept page for the same idea exists under any name. If it does, connect to it. If it does not, and the source explains the idea and not only names it, create the concept page with a one-sentence meaning and the source as where it is defined. Most sources name no new concept. Create at most three per source, the ones most central to it; hold any further one, and any term the source names without explaining (a chapter title or a slogan is a name, not an explanation), in `## Source notes` as `- **Candidate concept (YYYY-MM-DD):** <name> — <one-sentence meaning>`. A held candidate is created when a later source or the user names it again. In a batch, check the pages created earlier in the batch before creating another. A topic the source only talks about, a product, a company, or a person is not a concept.
   - Saying that a passage supports, challenges or extends a page is part of connecting. A wiki-wide audit for contradictions stays in the Lint Workflow.
   - Link existing project annotations as recorded knowledge. Read an external project live only when the user explicitly requests that access; ProductLab access must pass the optional integration gate.
6. Keep the original file in `wiki/main/raw/`. Create the source page as an annotation layer:
   - Set the `file:` frontmatter to the path of the original.
   - Add a `## Source` section with `![[../raw/<filename>]]` so the original is embedded/linked from the source page.
   - Populate `## What's in this source` with factual bullets only (sections covered, entities mentioned, scope, format).
   - Do not embed the file's content. Do not delete the file.
7. **Discuss the source with the user before capturing `My take`.** After the source page is written, ask 1–3 specific, open questions drawn from the source — what stood out, what to push back on, what feels useful, where it overlaps with the user's existing thinking. Build at least one question on the strongest connection from step 5, naming the passage and the page it touches; the strongest is the one that bears on the user's own position, note or take. Don't ask for a monolithic "take" upfront. Let the conversation move; follow up where the user shows interest. When the user articulates a view, mirror it back as a proposed `My take` ("so your take is X — should I write that down?"). In the same turn, hold the proposal on the source page as one bullet in `## Source notes` (add the heading if missing):
   `- **Proposed take (unconfirmed, YYYY-MM-DD):** <proposed wording> — user's words: "<what the user said, quoted>"`
   `## My take` receives only confirmed wording. On confirmation, write it under a dated heading in `## My take` and delete the bullet. If the user corrects the wording, update the bullet. If they reject it or skip, delete the bullet and keep `_None yet._`. A proposed take is not the user's view: never cite, promote, or index it as one. Capture in the user's voice — a proofread only (spelling, grammar and punctuation), but never add ideas or change meaning (per the take-protection rule in Core Rules). If the user has no view or wants to skip, leave `_None yet._`. **The discussion is the point; the take is a byproduct.**
   When a take is confirmed, connect it. For each concept the user's words carry, add under that concept's related sources: `- [[source]] — user's take (YYYY-MM): "<the user's exact words>"`. The take itself is never edited, reworded or given links. Ground a position covers follows the proposed-stance rule in step 8.
8. Update relevant entity, concept, position, question, and project pages.
   If the user's take, or the user's own work being ingested, states a view on ground an existing position covers, hold a proposed stance on that position in the same turn (page rules, Position Pages) and ask the user to confirm it. When unsure whether it is the same ground, hold it anyway and ask; the user decides. Never change a position's current view without confirmation.
9. Promote a take only if it has grown beyond one source.
10. Update `index.md`.
11. Append `log.md`. Say how much of the source was read, how many connections were recorded, and which concepts were created or held.
12. Show changed files.
13. Run `git status` and verify private content remains untracked.

Apply the [page creation thresholds](page-rules.md#page-creation-thresholds) when deciding what to create during steps 4, 5 and 8.

A source page must contain these headings:

```md
## My take
## What's in this source
## Source
```

(`## Related pages` and `## Source notes` may also appear but are not required. **No other `##` section may appear on a source page** — content that doesn't fit these five headings doesn't belong on the page.)

`What's in this source` is a factual index of the source, not a synthesis. Bullet points naming sections, entities, scope, and format. No prose interpretation — that belongs in `## My take`.

`My take` is the user's reaction, dated by month when present:

```md
### 2026-05
```

If a take is skipped, keep the heading but write:

```md
_None yet._
```
