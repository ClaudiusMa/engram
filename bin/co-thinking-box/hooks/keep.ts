// The keep path: from kept text to a source page with the user's optional take, written
// in one go at Keep and never before. Takes the engine's `$` (fs, process, store,
// session, model) but no UI, so a Node test can run it against a scratch Engram with a fake `$`.

import { locate, parseTranscript } from './page'
import type { Located } from './page'
import { proofread, RULE_FILES } from './proofread'
import { secretIn, withoutSecrets } from './sensitive'
import type { RuleFile } from './proofread'
import { contextText, fileBase, hasWhy, isPending, mergeLinks, namedPages, PENDING, rawNameOf, sliceText, sourceText, titleOf, typedWhy, withProofread } from './store'
import type { Keep, Link } from './store'

const MAX_READ = 4 * 1024 * 1024
const pad = (n: number) => String(n).padStart(2, '0')
export const clock = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`

// The conversation so far, or nothing when it can't be read (a new session has no log
// yet). A keep never fails on this: who said the text is then recorded as not known.
export async function readTranscript($: any): Promise<string> {
  try {
    const { transcriptPath } = await $.session.info()
    if (!transcriptPath || !(await $.fs.exists(transcriptPath))) return ''
    const { size } = await $.fs.stat(transcriptPath)
    if (size <= MAX_READ) return String(await $.fs.read(transcriptPath))
    const tail = String(await $.fs.read(transcriptPath, { offset: size - MAX_READ, length: MAX_READ }))
    return tail.slice(tail.indexOf('\n') + 1)
  } catch {
    return ''
  }
}

// Pages Engram's own context command names in a text; nothing when the command is missing.
async function named($: any, root: string, text: string, from: Link['from']): Promise<Link[]> {
  const command = `${root}/bin/engram-context.mjs`
  if (!text.trim()) return []
  try {
    if (!(await $.fs.exists(command))) return []
    // A relative path from the root: the command runs only when its own resolved path equals
    // the path it was started with, which an absolute path through a symlink breaks.
    const done = await $.process.run(['node', 'bin/engram-context.mjs', '--json', text], { cwd: root, timeoutMs: 20000 })
    return done.exitCode === 0 ? namedPages(String(done.stdout ?? '')).map((id) => ({ id, from })) : []
  } catch {
    return []
  }
}

async function freeBase($: any, wiki: string, base: string): Promise<string> {
  let name = base
  for (let i = 2; (await $.fs.exists(`${wiki}/raw/${name}.md`)) || (await $.fs.exists(`${wiki}/sources/${name}.md`)); i++) name = `${base} ${i}`
  return name
}

async function inRepo($: any, root: string): Promise<boolean> {
  return (await $.process.run(['git', '-C', root, 'rev-parse', '--is-inside-work-tree'])).exitCode === 0
}

// Why Engram can't take a commit now, or undefined: a merge or rebase half done, no
// branch, or a branch other than the one keeps go to. Asked before anything is written.
export async function gitProblem($: any, root: string, branch: string): Promise<string | undefined> {
  if (!(await inRepo($, root))) return undefined
  for (const [file, what] of [['MERGE_HEAD', 'a merge'], ['CHERRY_PICK_HEAD', 'a cherry-pick'], ['REVERT_HEAD', 'a revert'], ['rebase-merge', 'a rebase'], ['rebase-apply', 'a rebase']] as const) {
    const where = String((await $.process.run(['git', '-C', root, 'rev-parse', '--git-path', file])).stdout ?? '').trim()
    if (where && (await $.fs.exists(where.startsWith('/') ? where : `${root}/${where}`))) return `Engram is in the middle of ${what}`
  }
  const head = await $.process.run(['git', '-C', root, 'symbolic-ref', '--quiet', '--short', 'HEAD'])
  const on = String(head.stdout ?? '').trim()
  if (head.exitCode !== 0 || !on) return 'Engram is not on a branch'
  if (branch && on !== branch) return `Engram is on branch ${on}, not ${branch}`
  return undefined
}

const LOCK_TRIES = 25

// Commits exactly these paths, nothing else staged or changed. Another session's save
// holding git's lock is waited out (about five seconds); "busy" if it never lets go.
async function commit($: any, root: string, paths: string[], message: string): Promise<'committed' | 'no repo' | 'busy' | 'failed'> {
  if (!(await inRepo($, root))) return 'no repo'
  const rels = paths.map((path) => path.slice(root.length + 1))
  for (let attempt = 0; attempt < LOCK_TRIES; attempt++) {
    const add = await $.process.run(['git', '-C', root, 'add', '--', ...rels])
    const done = add.exitCode === 0 ? await $.process.run(['git', '-C', root, 'commit', '-q', '-m', message, '--', ...rels]) : add
    if (done.exitCode === 0) return 'committed'
    if (!/index\.lock/.test(`${done.stderr ?? ''}${done.stdout ?? ''}`)) return 'failed'
    await $.process.run(['sleep', '0.2'])
  }
  return 'busy'
}

// Takes back what a keep wrote when it could not be committed: unstaged, then removed.
async function takeBack($: any, root: string, paths: string[]) {
  if (!paths.length) return
  const rels = paths.map((path) => path.slice(root.length + 1))
  if (await inRepo($, root)) await Promise.resolve($.process.run(['git', '-C', root, 'restore', '--staged', '--', ...rels])).catch(() => undefined)
  await Promise.resolve($.process.run(['rm', '-f', '--', ...paths])).catch(() => undefined)
}

const COMMIT_FAILED: Record<string, string> = {
  busy: 'Engram is busy with another save; keep again in a moment',
  failed: 'git could not record the keep',
}

export type Kept = { ok: boolean; message: string; source?: string; raw?: string; links?: Link[]; pending?: boolean }

const REASONS: Record<string, string> = {
  ENOENT: 'a folder is missing',
  EACCES: 'permission denied',
  EPERM: 'permission denied',
  ENOSPC: 'disk full',
  EROFS: 'read-only disk',
  EISDIR: 'a folder is in the way',
  ENOTDIR: 'a file is in the way',
}

// A short reason for an error line, such as "permission denied"; never a path.
export function reasonOf(error: unknown): string {
  const message = String((error as any)?.message ?? error ?? '')
  const code = String((error as any)?.code ?? '') || (/\b(E[A-Z]{2,})\b/.exec(message)?.[1] ?? '')
  if (REASONS[code]) return REASONS[code]!
  const last = message.split(/:\s+/).pop()?.split(',')[0]?.trim() ?? ''
  return last && !last.includes('/') && last.length <= 60 ? last : 'unknown error'
}

export const say = {
  folder: (path: string) => `Can’t keep: there is no Engram folder at ${path}. Nothing was saved.`,
  kept: 'Kept in Engram',
  notSaved: (reason: string) => `Not saved: ${reason}.`,
}

// The answer, before the row opens, to "is Engram there".
export async function engramThere($: any, root: string): Promise<boolean> {
  return Boolean(await $.fs.exists(`${root}/wiki/main`))
}

// A short fingerprint of a passage, to tell a passage kept before.
export function fingerprint(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  let h = 0x811c9dc5
  for (const ch of flat) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0
  return `${h.toString(16)}:${flat.length}`
}

// The days this exact passage was kept before, oldest first.
export async function keptBefore($: any, text: string): Promise<string[]> {
  const days = await $.store.get(`seen:${fingerprint(text)}`)
  return Array.isArray(days) ? days.filter((day) => typeof day === 'string') : []
}

// Who said a passage, from the conversation so far, for the row and the page. `row` is
// the kind of transcript row the app says the selection lies in, when it says.
export async function whoSaid($: any, text: string, row?: string): Promise<{ found: Located; title?: string }> {
  const { entries, title } = parseTranscript(await readTranscript($))
  const only = row === 'AssistantMessage' ? 'ai' : row === 'UserMessage' ? 'user' : undefined
  return { found: locate(entries, text, only), title }
}

// Keeps in flight, by row id: a second Enter while the first write runs gets the same answer.
const running = new Map<string, Promise<Kept>>()

// Keeps a passage, once per row id: the slice word for word in raw/ (with the why as
// typed), and a source page whose take is the why, or _None yet._ without one. Both
// files or neither: a half-done keep is taken back. The same id again never makes a
// second page. `messageId` is the transcript row the selection lies in, when it lies in one.
export type KeepOptions = { id: string; why?: string; when?: string; messageId?: string; row?: string; branch?: string }

export function keepPiece($: any, root: string, kept: string, opts: KeepOptions): Promise<Kept> {
  const already = running.get(opts.id)
  if (already) return already
  const work = keepOnce($, root, kept, opts).finally(() => running.delete(opts.id))
  running.set(opts.id, work)
  return work
}

async function keepOnce($: any, root: string, kept: string, opts: KeepOptions): Promise<Kept> {
  const text = kept.replace(/\n+$/, '')
  if (!text.trim()) return { ok: false, message: say.notSaved('nothing selected') }
  const wiki = `${root}/wiki/main`
  if (!(await engramThere($, root))) return { ok: false, message: say.folder(root) }
  const done = (await $.store.get(`keep:${opts.id}`)) as { source: string; raw: string } | undefined
  if (done && (await $.fs.exists(done.source))) return { ok: true, message: say.kept, ...done }
  const secret = secretIn(text)
  if (secret) return { ok: false, message: say.notSaved(`the passage seems to hold ${secret}; keep the part without it`) }
  if (hasWhy(opts.why) && secretIn(opts.why!)) return { ok: false, message: say.notSaved(`your why seems to hold ${secretIn(opts.why!)}; take it out and keep again`) }
  const wrote: string[] = []
  try {
    const problem = await gitProblem($, root, opts.branch ?? 'main')
    if (problem) return { ok: false, message: say.notSaved(problem) }
    const session = await $.session.id()
    const { found: seen, title: conversationTitle } = await whoSaid($, text, opts.row)
    // The context around the passage was not selected: any secret in it is removed, not kept.
    const found: Located = { ...seen, prompt: seen.prompt && withoutSecrets(seen.prompt), inReplyTo: seen.inReplyTo && withoutSecrets(seen.inReplyTo), next: undefined, reads: seen.reads.map(withoutSecrets) }
    const when = opts.when ?? clock()
    const why = hasWhy(opts.why) ? opts.why : undefined
    const keep: Keep = { kept: text, found, conversation: conversationTitle || `Conversation ${String(session).slice(0, 8)}`, session, app: 'Claude Code', when, why, messageId: opts.messageId }
    const links = mergeLinks(await named($, root, text, 'kept text'), await named($, root, why ?? '', 'why'), await named($, root, contextText(found), 'prompt'))
    const title = titleOf(text)
    // A retry of a keep that failed half way writes over its own files, under the same name.
    const base = ((await $.store.get(`base:${opts.id}`)) as string | undefined) ?? (await freeBase($, wiki, fileBase(title)))
    await $.store.set(`base:${opts.id}`, base)
    const raw = `${wiki}/raw/${base}.md`
    const source = `${wiki}/sources/${base}.md`
    wrote.push(source)
    await $.fs.write(source, sourceText(keep, `${base}.md`, title, links))
    wrote.push(raw)
    await $.fs.write(raw, sliceText(keep))
    const committed = await commit($, root, [raw, source], `Keep: ${title}`)
    if (committed === 'busy' || committed === 'failed') {
      await takeBack($, root, wrote)
      return { ok: false, message: say.notSaved(COMMIT_FAILED[committed]!) }
    }
    wrote.length = 0
    await $.store.set(`keep:${opts.id}`, { source, raw })
    await $.store.delete(`base:${opts.id}`)
    const day = `seen:${fingerprint(text)}`
    await $.store.set(day, [...(await keptBefore($, text)), when.slice(0, 10)])
    return { ok: true, message: say.kept, source, raw, links, pending: Boolean(why) }
  } catch (error) {
    // All or nothing: what this keep began writing is taken back, so no half keep stays.
    await takeBack($, root, wrote)
    return { ok: false, message: say.notSaved(reasonOf(error)) }
  }
}

export type Proofreading = { status: 'proofread' | 'unchanged' | 'left as typed' | 'pending'; reason?: string }

// Engram's own rule for takes, from Engram's files; none when its root instructions are missing.
export async function engramRules($: any, root: string): Promise<RuleFile[]> {
  const rules: RuleFile[] = []
  for (const path of RULE_FILES) {
    try {
      if (await $.fs.exists(`${root}/${path}`)) rules.push({ path, text: String(await $.fs.read(`${root}/${path}`)) })
    } catch {
      // an unreadable file is left out
    }
  }
  return rules.some((rule) => rule.path === 'AGENTS.md') ? rules : []
}

// Pages being proofread now, so a retry and a fresh Keep never work on the same page.
const proofreading = new Set<string>()

// Proofreads a keep's take, beside the chat. Edited: the take is the edited words and
// the mark goes. An edit the check refuses: the typed words stay and the mark goes.
// No answer: the typed words stay, marked, and the next session start tries again.
export async function proofreadTake($: any, root: string, source: string, typed: string, branch = 'main'): Promise<Proofreading> {
  if (proofreading.has(source)) return { status: 'pending', reason: 'already being proofread' }
  proofreading.add(source)
  try {
    const result = await proofread($, typed, await engramRules($, root))
    if (!result.ok && !result.refused) return { status: 'pending', reason: result.reason }
    const problem = await gitProblem($, root, branch)
    if (problem) return { status: 'pending', reason: problem }
    const page = String(await $.fs.read(source))
    if (!isPending(page)) return { status: 'pending', reason: 'the mark is gone' }
    const next = withProofread(page, typed, result.ok ? result.text : undefined)
    await $.fs.write(source, next)
    const committed = await commit($, root, [source], result.ok && result.changed ? 'Keep: proofread take' : 'Keep: take checked')
    if (committed === 'busy' || committed === 'failed') {
      // Put the page back as it was, still marked, so the next session start tries again.
      const rel = source.slice(root.length + 1)
      await Promise.resolve($.process.run(['git', '-C', root, 'restore', '--staged', '--', rel])).catch(() => undefined)
      await $.fs.write(source, page)
      return { status: 'pending', reason: COMMIT_FAILED[committed] }
    }
    if (!result.ok) return { status: 'left as typed', reason: result.reason }
    return { status: result.changed ? 'proofread' : 'unchanged' }
  } catch (error) {
    return { status: 'pending', reason: reasonOf(error) }
  } finally {
    proofreading.delete(source)
  }
}

// At a session start: the takes still marked "not yet proofread", proofread again, at
// most `limit` of them. A marked take is found by its mark in the page; its typed words
// are read back from the original, which keeps them word for word.
export async function retryPending($: any, root: string, limit = 10, branch = 'main'): Promise<{ source: string; status: Proofreading['status'] }[]> {
  const wiki = `${root}/wiki/main`
  if (await gitProblem($, root, branch)) return []
  const found = await $.process.run(['grep', '-rlF', '--include=*.md', `**${PENDING} (`, 'wiki/main/sources'], { cwd: root, timeoutMs: 20000 })
  if (found.exitCode !== 0) return []
  const done: { source: string; status: Proofreading['status'] }[] = []
  for (const rel of String(found.stdout ?? '').split('\n').filter(Boolean).slice(0, limit)) {
    const source = `${root}/${rel}`
    try {
      const page = String(await $.fs.read(source))
      const name = rawNameOf(page)
      const typed = name ? typedWhy(String(await $.fs.read(`${wiki}/raw/${name}`))) : undefined
      if (!typed || !isPending(page)) continue
      done.push({ source, status: (await proofreadTake($, root, source, typed, branch)).status })
    } catch {
      // a page that can't be read waits for the next start
    }
  }
  return done
}
