import type { Register } from 'claude-code'

// Engram context box: while the user types in the Claude Code prompt box,
// - underlines every word Engram's context command matched (each pulls pages into what is sent),
// - selects the page of the underlined word under the text cursor in Engram Graph,
// - and lets Engram Graph light the pages the context hook will send with this prompt.
// It never changes what the user typed.
// Everything it shows comes from the live graph service on this computer
// (bin/engram-graph-live.mjs), which runs the context hook's own command on the draft.
// Opening Engram Graph starts that service; this add-on starts nothing. It works in every project
// for as long as that service runs, and does nothing and sends nothing once it stops.
// In the Engram folder the folder's own hook sends the context. In any other project nothing
// would, so on send the add-on asks the service for that same text and attaches it beside the
// prompt: what is underlined and lit is what the AI gets.

const PORT = 47830
const BASE = `http://127.0.0.1:${PORT}`
const ASK_AFTER_MS = 150
const SELECT_AFTER_MS = 250
const RECHECK_MS = 5000
// Where the box draws underlines only in an edit's answer: the longest that answer waits for the graph.
const HOLD_MS = 1500
const PROBE_MS = 300
// The longest a send in another project waits for the context text; past it the prompt goes alone.
const CONTEXT_MS = 5000
// Claude Code folds a long paste into a placeholder; what is sent on Enter is the pasted text.
const PLACEHOLDER = /\[Pasted text #\d+(?: \+\d+ lines?)?\]/g

export type Mark = { start: number; end: number; page: string }
type Timer = { cancel(): void }

// One module's state; a reload starts it over.
const box = {
  marks: [] as Mark[],
  marksText: '',
  asked: '',
  latest: '',
  askTimer: null as Timer | null,
  selectTimer: null as Timer | null,
  retryTimer: null as Timer | null,
  watchTimer: null as Timer | null,
  selected: null as string | null,
  folder: '',
  session: '',
  here: false,
  // Whether this session's folder is the Engram folder, whose own hook sends the context.
  own: false,
  checkedAt: -Infinity,
  instance: '',
  pastes: new Map<string, string>(),
  paints: null as boolean | null,
}

// Moves marks computed for the text before one edit onto the text after it. The edit replaced
// before[start, end) with `inserted` characters. A mark the edit touched, or typed right against,
// is dropped until the next answer; the others keep their words.
export function shiftMarks(marks: Mark[], start: number, end: number, inserted: number): Mark[] {
  const delta = inserted - (end - start)
  const out: Mark[] = []
  for (const m of marks) {
    if (m.end < start) out.push(m)
    else if (m.start > end) out.push({ ...m, start: m.start + delta, end: m.end + delta })
  }
  return out
}

// The mark the cursor is on: inside it, or right after its last character.
export function markAt(marks: Mark[], cursor: number): Mark | undefined {
  return marks.find((m) => cursor > m.start && cursor <= m.end)
}

// A link color, readable on light and dark boxes, so an underlined word reads as one to click.
const LINK_COLOR = '#2f81f7'

export function decorationsFor(marks: Mark[]) {
  return marks.map((m) => ({ start: m.start, end: m.end, underline: true, color: LINK_COLOR }))
}

// Folded pastes in the draft whose text the add-on never saw: Claude Code reads them only on send.
export function unreadPastes(text: string, pastes: Map<string, string>): number {
  return placeholders(text).filter((p) => !pastes.has(p)).length
}

// The paste placeholders a box text holds.
export function placeholders(text: string): string[] {
  return text.match(PLACEHOLDER) ?? []
}

// The draft as it will be sent: each known paste placeholder replaced by the pasted text. Also
// returns where each placeholder sat, so marks found in the expanded text can be put back on the
// box text; a mark inside a paste has no word in the box to underline and is dropped.
export function expandPastes(text: string, pastes: Map<string, string>) {
  const spans: { boxStart: number; boxEnd: number; start: number; end: number }[] = []
  let expanded = ''
  let last = 0
  for (const m of text.matchAll(PLACEHOLDER)) {
    const full = pastes.get(m[0])
    if (full === undefined) continue
    expanded += text.slice(last, m.index)
    spans.push({ boxStart: m.index!, boxEnd: m.index! + m[0].length, start: expanded.length, end: expanded.length + full.length })
    expanded += full
    last = m.index! + m[0].length
  }
  expanded += text.slice(last)
  const toBox = (mark: Mark): Mark | null => {
    let shift = 0
    for (const s of spans) {
      if (mark.end <= s.start) break
      if (mark.start < s.end) return null
      shift += (s.boxEnd - s.boxStart) - (s.end - s.start)
    }
    return { ...mark, start: mark.start + shift, end: mark.end + shift }
  }
  return { expanded, toBox }
}

function reset() {
  box.here = false
  box.own = false
  box.checkedAt = -Infinity
}

async function post($: any, route: string, body: Record<string, unknown>): Promise<any | null> {
  try {
    const res = await $.http.fetch(`${BASE}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, folder: box.folder, session: box.session }),
    })
    if (!res.ok) {
      // It is not answering as it should.
      reset()
      return null
    }
    return JSON.parse(res.text)
  } catch {
    // No service: the graph is not open.
    reset()
    return null
  }
}

// The project folder the context hook runs in ($CLAUDE_PROJECT_DIR, as the hook expands it) and
// this session's id, so a send clears only this session's draft in the graph.
async function identify($: any) {
  if (box.folder) return
  try {
    const env = await $.process.hookEnv()
    box.folder = env.CLAUDE_PROJECT_DIR || ''
    box.session = env.CLAUDE_CODE_SESSION_ID || ''
  } catch {}
  if (!box.folder) {
    try { box.folder = await $.session.root() } catch {}
  }
  if (!box.session) box.session = `s${Math.random().toString(36).slice(2)}`
}

// Whether the graph service is running, in whatever project this session is. Asked again every few
// seconds, so opening or closing the graph mid-session is noticed. Nothing else is sent before it
// says yes. (A service from before it answered every project says only `same`.)
async function servesHere($: any): Promise<boolean> {
  const now = await $.clock.now()
  if (now - box.checkedAt < RECHECK_MS) return box.here
  box.checkedAt = now
  box.here = false
  box.own = false
  await identify($)
  if (!box.folder) return false
  try {
    const res = await $.http.fetch(`${BASE}/folder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folder: box.folder }),
    })
    const answer = res.ok ? JSON.parse(res.text) : null
    box.own = answer?.same === true
    box.here = box.own || answer?.on === true
    // A service started since the last look has none of this draft: send it again.
    if (box.here && answer.instance && answer.instance !== box.instance) {
      if (box.instance) box.asked = ''
      box.instance = answer.instance
    }
  } catch {
    box.here = false
    box.own = false
  }
  return box.here
}

// The context a send from another project carries: the hook's own text, from the service. Empty in
// the Engram folder (its hook sends it), with the graph closed, and when the answer is too slow.
async function contextForSend($: any, text: string): Promise<string> {
  box.checkedAt = -Infinity
  if (!(await servesHere($)) || box.own || !text.trim()) return ''
  const answer: any = await within($, CONTEXT_MS, post($, '/context', { text }))
  if (answer === undefined) {
    void Promise.resolve($.ui.toast('Engram did not answer in time, so its pages were not sent with this prompt.')).catch(() => {})
    return ''
  }
  return typeof answer?.text === 'string' ? answer.text : ''
}

function scheduleAsk($: any, text: string) {
  box.latest = text
  box.askTimer?.cancel()
  box.askTimer = $.clock.after(ASK_AFTER_MS, () => { void ask($) })
}

// While a draft waits and the graph is not open, look again every few seconds, so its words are
// underlined as soon as the graph opens, without waiting for a key.
function scheduleRetry($: any) {
  box.retryTimer?.cancel()
  if (!box.latest.trim()) return
  box.retryTimer = $.clock.after(RECHECK_MS, () => { box.asked = ''; void ask($) })
}

// While underlines are shown, check every few seconds that the graph is still open, so they go
// when it closes even if no key is pressed.
function scheduleWatch($: any) {
  box.watchTimer?.cancel()
  if (!box.marks.length) return
  box.watchTimer = $.clock.after(RECHECK_MS, async () => {
    box.checkedAt = -Infinity
    if (await servesHere($)) {
      if (!box.asked) { scheduleAsk($, box.latest); return }
      scheduleWatch($)
      return
    }
    await unpaint($, box.marksText)
    box.asked = ''
    scheduleRetry($)
  })
}

// Takes this module's underlines off the box.
async function unpaint($: any, text: string) {
  if (!box.marks.length) return
  box.marks = []
  box.marksText = text
  void Promise.resolve($.prompt.paint({ text, decorations: [] })).catch(() => {})
}

// Asks the service for the context command's answer on the draft, then paints its marks.
async function ask($: any) {
  const text = box.latest
  if (text === box.asked) return
  box.asked = text
  box.retryTimer?.cancel()
  if (!(await servesHere($))) {
    // The graph is not open: nothing is underlined, nothing is sent.
    box.asked = ''
    await unpaint($, text)
    scheduleRetry($)
    return
  }
  if (!text.trim()) {
    box.marks = []
    box.marksText = text
    box.selected = null
    await post($, '/clear', {})
    return
  }
  const { expanded, toBox } = expandPastes(text, box.pastes)
  const answer = await post($, '/draft', { text: expanded, pastes: unreadPastes(text, box.pastes) })
  if (!answer) {
    // The service stopped answering: take the underlines off now and look again later.
    box.asked = ''
    await unpaint($, text)
    scheduleRetry($)
    return
  }
  if (answer.superseded || box.latest !== text) return
  const found: Mark[] = Array.isArray(answer.marks) ? answer.marks : []
  box.marks = found.map(toBox).filter((m): m is Mark => m !== null)
  box.marksText = text
  // Not awaited: a surface that draws its own prompt box may never answer a paint (the desktop app
  // paints only an edit's answer), and the selection must not wait on it.
  void Promise.resolve($.prompt.paint({ text, decorations: decorationsFor(box.marks) })).catch(() => {})
  scheduleWatch($)
  // Not awaited: an edit answer waiting on this ask needs only the marks.
  void Promise.resolve($.prompt.read()).then((now: any) => { if (now?.text === text) scheduleSelect($, now.cursor) }).catch(() => {})
}

// Whether this prompt box draws the add-on's own repaints. The terminal's does. The desktop app's
// Code tab answers "not drawn" at once and shows underlines only in its answer to an edit. Learned
// once per load, from a paint that clears this add-on's underlines and nothing else.
async function learnPaints($: any, text: string) {
  const answer: any = await within($, PROBE_MS, Promise.resolve($.prompt.paint({ text, decorations: [] })))
  if (typeof answer?.isPainted === 'boolean') box.paints = answer.isPainted
}

// `work`'s result, or undefined once `ms` pass first; never throws.
function within<T>($: any, ms: number, work: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = $.clock.after(ms, () => resolve(undefined))
    work.then((value) => { timer.cancel(); resolve(value) }, () => { timer.cancel(); resolve(undefined) })
  })
}

function scheduleSelect($: any, cursor: number) {
  box.selectTimer?.cancel()
  const mark = markAt(box.marks, cursor)
  // Off a marked word, the last selection is forgotten, so coming back to it selects it again.
  if (!mark) { box.selected = null; return }
  if (mark.page === box.selected) return
  box.selectTimer = $.clock.after(SELECT_AFTER_MS, () => { void selectNow($) })
}

// After the cursor has settled on a marked word, select its page in Engram Graph.
async function selectNow($: any) {
  if (!box.here) return
  const now = await $.prompt.read()
  if (now.text !== box.marksText) return
  const mark = markAt(box.marks, now.cursor)
  if (!mark || mark.page === box.selected) return
  box.selected = mark.page
  await post($, '/select', { id: mark.page })
}

// Remembers the full text behind a placeholder when the same edit carried both. (The terminal folds
// a long paste outside any edit, so its text is never seen: unreadPastes counts those.)
function notePastes(before: string, after: string, pasted: string) {
  if (!pasted || placeholders(pasted).length) return false
  const had = new Set(placeholders(before))
  const added = placeholders(after).filter((p) => !had.has(p) && !box.pastes.has(p))
  if (added.length !== 1) return false
  box.pastes.set(added[0], pasted)
  return true
}

export const register: Register = (on) => {
  // Every key, paste and cursor move in the prompt box. The edit itself is passed on untouched.
  on('prompt.edit', async ($, e, next) => {
    const result = await next(e)
    notePastes(e.text, result.text, e.inputText)
    if (box.marksText === e.text && result.text !== e.text) {
      const inserted = result.text.length - (e.text.length - (e.end - e.start))
      box.marks = shiftMarks(box.marks, e.start, e.end, inserted)
      box.marksText = result.text
    }
    if (box.paints === null && (await servesHere($))) await learnPaints($, result.text)
    if (box.paints === false) {
      // This box shows underlines only in the answer to an edit, so the answer waits for the graph.
      // The person's text is never held or rewritten: the box keeps taking keys meanwhile.
      if (result.text !== box.asked) {
        box.latest = result.text
        box.askTimer?.cancel()
        await within($, HOLD_MS, ask($))
      }
    } else if (result.text !== box.latest) scheduleAsk($, result.text)
    if (box.marksText !== result.text) return result
    scheduleSelect($, result.cursor)
    return { ...result, decorations: [...(result.decorations ?? []), ...decorationsFor(box.marks)] }
  })

  // The box changed without a key: a recalled prompt, a clear, another plugin's fill.
  on('prompt.change', async ($, e, next) => {
    const result = await next(e)
    if (e.text !== box.marksText) { box.marks = []; box.marksText = e.text; box.selected = null }
    scheduleAsk($, e.text)
    return result
  })

  // What the person typed is never changed. In another project, with the graph open, Engram's
  // context goes beside it, as the Engram folder's hook does there. Afterwards the graph returns
  // to its normal map, unless another session's draft is showing there now.
  on('prompt.submit', async ($, e, next) => {
    // A slash command's line is not a prompt for the AI, so nothing is attached to it.
    const added = e.command ? '' : await contextForSend($, e.text).catch(() => '')
    const result = await next(added ? { ...e, context: [...(e.context ?? []), added] } : e)
    const wasHere = box.here
    box.latest = ''
    box.asked = ''
    box.marks = []
    box.marksText = ''
    box.selected = null
    box.pastes.clear()
    box.askTimer?.cancel()
    box.selectTimer?.cancel()
    box.retryTimer?.cancel()
    box.watchTimer?.cancel()
    if (wasHere) void post($, '/clear', {})
    box.checkedAt = -Infinity
    return result
  })
}
