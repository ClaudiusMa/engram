# Keep box

A Claude Code add-on. When something in a conversation with an AI is worth keeping, keep it in Engram, as a source, with why you keep it if you want to say.

1. Select chat text, yours or the AI's, right-click, and choose **Keep in Engram…**
2. A row above the chat box shows the passage, who said it, and a field for why you keep it. The field is optional.
3. **Keep** (or Enter in the field) saves it. **Cancel** closes the row, and nothing is saved.

Nothing is written before Keep. Keep writes two files and commits only those, locally; nothing is pushed:

- `wiki/main/raw/<title>.md`: the slice of conversation, word for word: the kept text, who said it, the prompt it answered, what the AI looked at for that answer, and your why exactly as you typed it. It is never edited afterwards.
- `wiki/main/sources/<title>.md`: a source page for it. `## My take` holds your why under the day's heading (`### YYYY-MM-DD`), or `_None yet._` when you left the field empty. It links the pages Engram's own context command (`bin/engram-context.mjs`) names in the kept text, your why, and the prompt.

Right after Keep, the take is proofread beside the chat, never inside it: a model (Sonnet, through your own Claude Code session) edits your why under Engram's own take rule, read at each Keep from the Engram folder's `AGENTS.md` and `schema/workflows/ingest.md`. The box holds no wording of that rule. A check that runs without a model then turns down anything beyond spelling, grammar and punctuation. Until the proofread lands, and if it fails, your typed words stand as the take, with a `Take not yet proofread` note under `## Source notes`; the box tries those again at the next session start. A take can be added or changed later in the page itself, by you or an Engram agent, under its own day heading.

A keep is refused, with one line in the row and nothing written, when:
- the passage or your why seems to hold a secret, such as an API key, a token, a private key or a password in a link;
- the Engram folder is in the middle of a merge or rebase;
- the Engram folder is on a branch other than the one in the setting (`main` by default).

A secret in the context around the passage (the prompt, the AI's commands) is replaced with `[secret removed]` in the original. When another save holds git's lock, Keep waits for it, about five seconds at most. If the commit still can't be made, what the keep wrote is taken back.

Text found among your own chat messages is recorded as yours (`author: user`); the AI's words, or words another session sent, are not. The box never reads the chat box and never keeps a chat message.

## Install

In a terminal, from your Engram folder:

```sh
claude plugin marketplace add ./bin/co-thinking-box
claude plugin install co-thinking-box@engram
```

Set the Engram folder in `/config` if yours is not `~/Documents/Engram`, and the Engram branch if keeps should go somewhere other than `main`.

## Test

```sh
npm test
```

`keep.test.mjs` keeps passages into a small throwaway wiki and checks that Engram's context command reaches them; it skips when `bin/engram-context.mjs` is not in the checkout (set `ENGRAM_BIN` to another checkout's `bin/` to use its command). `proofread.test.mjs` checks the proofread check with no model. `git.test.mjs` keeps into a real git repository: keeps at the same moment, a merge in progress, another branch, other sessions' unsaved files, a refused commit. `sensitive.test.mjs` checks the secret guard. `band.test.tsx` runs the row through Claude Code's own test kit: `claude plugin test bin/co-thinking-box`.
