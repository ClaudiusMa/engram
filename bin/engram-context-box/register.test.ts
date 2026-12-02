import { expect, mock, test } from 'claude-code/testing'
import { expandPastes, markAt, shiftMarks, unreadPastes } from './hooks/register.ts'

// The prompt hooks this add-on uses (prompt.edit, prompt.change, prompt.submit) run the same on
// every surface's prompt box, terminal and desktop alike; the kit tests hooks, not a surface's paint.

const marks = [
  { start: 6, end: 16, page: 'concepts/quiet-maps' },
  { start: 30, end: 43, page: 'concepts/signal-design' },
]

test('an edit before a word moves its mark; an edit on it drops the mark until the next answer', async () => {
  expect(shiftMarks(marks, 0, 0, 3)).toEqual([
    { start: 9, end: 19, page: 'concepts/quiet-maps' },
    { start: 33, end: 46, page: 'concepts/signal-design' },
  ])
  expect(shiftMarks(marks, 10, 10, 1)).toEqual([{ start: 31, end: 44, page: 'concepts/signal-design' }])
  expect(shiftMarks(marks, 50, 55, 0)).toEqual(marks)
  expect(shiftMarks(marks, 16, 16, 1)).toEqual([{ start: 31, end: 44, page: 'concepts/signal-design' }])
})

test('the cursor is on a word inside it or right after it, not before it', async () => {
  expect(markAt(marks, 6)).toBeUndefined()
  expect(markAt(marks, 7)?.page).toBe('concepts/quiet-maps')
  expect(markAt(marks, 16)?.page).toBe('concepts/quiet-maps')
  expect(markAt(marks, 20)).toBeUndefined()
})

test('a paste placeholder is expanded as Claude Code sends it; marks map back, those inside the paste drop', async () => {
  const pastes = new Map([['[Pasted text #1 +2 lines]', 'one\nquiet maps here\nthree']])
  const box = 'about [Pasted text #1 +2 lines] and signal design'
  const { expanded, toBox } = expandPastes(box, pastes)
  expect(expanded).toBe('about one\nquiet maps here\nthree and signal design')
  const inPaste = expanded.indexOf('quiet maps'), after = expanded.indexOf('signal design')
  expect(toBox({ start: inPaste, end: inPaste + 10, page: 'concepts/quiet-maps' })).toBeNull()
  const mapped = toBox({ start: after, end: after + 13, page: 'concepts/signal-design' })
  expect(box.slice(mapped!.start, mapped!.end)).toBe('signal design')
  expect(expandPastes('no pastes', pastes).expanded).toBe('no pastes')
  expect(expandPastes('[Pasted text #9 +4 lines]', pastes).expanded).toBe('[Pasted text #9 +4 lines]')
})

const DRAFT = 'sketch quiet maps for the launch'
const FOLDER = '/work/someone/Engram'
const SESSION = 'session-1'
const QUIET = { start: 7, end: 17, page: 'concepts/quiet-maps' }

// The world beneath the add-on: a session in FOLDER, a prompt box that folds long pastes into a
// placeholder as Claude Code does, and a service that answers as `service` says (it can change).
// `paints: false` is the desktop app's Code tab: it answers every repaint "not drawn" at once.
function world(on: any, service: { answer: (route: string, body: any) => any }, { foldInEdit = true, paints = true } = {}) {
  const clock = mock.clock(on)
  const sent: { route: string; body: any }[] = []
  const painted: any[] = []
  // What reached the session on each send: the text, and the context beside it.
  const entered: { text: string; context?: readonly string[] }[] = []
  let box = { text: '', cursor: 0 }
  let pasteNo = 0
  on('process.hookEnv', () => ({ value: { CLAUDE_PROJECT_DIR: FOLDER, CLAUDE_CODE_SESSION_ID: SESSION } }))
  on('http.fetch', async (_: any, e: any) => {
    const route = new URL(e.url).pathname
    const body = e.init?.body ? JSON.parse(e.init.body) : null
    sent.push({ route, body })
    const answer = await service.answer(route, body)
    if (answer === 'down') throw new Error('connection refused')
    return { value: { status: answer.status ?? 200, ok: (answer.status ?? 200) < 400, headers: {}, text: JSON.stringify(answer.json ?? {}) } }
  })
  on('prompt.edit', (_: any, e: any) => {
    const folded = foldInEdit && e.inputText.length > 200 ?`[Pasted text #${++pasteNo} +${e.inputText.split('\n').length - 1} lines]` : e.inputText
    const text = e.text.slice(0, e.start) + folded + e.text.slice(e.end)
    box = { text, cursor: e.start + folded.length }
    return { ...box }
  })
  on('prompt.change', (_: any, e: any) => { box = { text: e.text, cursor: e.cursor }; return { text: e.text } })
  on('prompt.read', () => ({ value: { ...box } }))
  on('prompt.paint', (_: any, e: any) => {
    if (paints) painted.push(e)
    return { value: { isPainted: paints, ...box } }
  })
  on('prompt.submit', (_: any, e: any) => {
    entered.push({ text: e.text, ...(e.context ? { context: e.context } : {}) })
    return { text: e.text, ...(e.context ? { context: e.context } : {}) }
  })
  const toasts: string[] = []
  on('ui.toast', (_: any, e: any) => { toasts.push(typeof e === 'string' ? e : e.text); return { value: undefined } })
  return { clock, sent, painted, entered, toasts, box: () => box }
}

const graphOpen = (marksFor: (text: string) => any[] = () => [QUIET]) => ({
  answer: (route: string, body: any) => {
    if (route === '/folder') return { json: { on: true, same: body.folder === FOLDER } }
    if (route === '/draft') return { json: { marks: marksFor(body.text), sent: 3, rev: 1 } }
    return { json: { ok: true } }
  },
})

// Types `text` at the end of what the box holds, as one edit, then lets the add-on's wait pass.
async function typeText($: any, w: any, text: string) {
  const b = w.box()
  await $.prompt.edit({ origin: { kind: 'composer' }, text: b.text, cursor: b.text.length, start: b.text.length, end: b.text.length, inputText: text })
  await w.clock.advance(200)
}
// Moves the cursor; with no `key`, as a mouse click in the box does.
async function moveTo($: any, w: any, cursor: number, key?: any) {
  const b = w.box()
  await $.prompt.edit({ origin: { kind: 'composer' }, ...(key ? { key } : {}), text: b.text, cursor: b.cursor, start: cursor, end: cursor, inputText: '' })
  await w.clock.advance(300)
}
async function send($: any, w: any) {
  await $.prompt.submit({ text: w.box().text })
  await w.clock.advance(0)
}

test('in the Engram folder the graph shows: it asks with folder and session, underlines, selects, and clears after send', async ($, on) => {
  const w = world(on, graphOpen())
  await typeText($, w, DRAFT)
  expect(w.sent.find((s) => s.route === '/draft')?.body).toEqual({ text: DRAFT, pastes: 0, folder: FOLDER, session: SESSION })
  expect(w.painted.at(-1)?.decorations).toEqual([{ start: 7, end: 17, underline: true, color: '#2f81f7' }])
  await moveTo($, w, 12, { name: 'left' })
  expect(w.sent.filter((s) => s.route === '/select').map((s) => s.body)).toEqual([{ id: 'concepts/quiet-maps', folder: FOLDER, session: SESSION }])
  await send($, w)
  expect(w.sent.at(-1)).toEqual({ route: '/clear', body: { folder: FOLDER, session: SESSION } })
  // Here the folder's own hook sends the context: the add-on asks for none and attaches none.
  expect(w.sent.some((s) => s.route === '/context')).toBe(false)
  expect(w.entered).toEqual([{ text: DRAFT }])
})

test('a mouse click that puts the cursor on a word selects it, as the arrow keys do', async ($, on) => {
  const w = world(on, graphOpen())
  await typeText($, w, DRAFT)
  await moveTo($, w, 10)
  expect(w.sent.filter((s) => s.route === '/select').length).toBe(1)
  await send($, w)
})

test('leaving a word and coming back selects it again', async ($, on) => {
  const w = world(on, graphOpen())
  await typeText($, w, DRAFT)
  await moveTo($, w, 12)
  await moveTo($, w, 25)
  await moveTo($, w, 12)
  expect(w.sent.filter((s) => s.route === '/select').length).toBe(2)
  await send($, w)
})

test('a long paste is asked about as it will be sent, not as its placeholder', async ($, on) => {
  const pasted = Array.from({ length: 12 }, (_, i) => `line ${i} about the launch plan for this week`).join('\n')
  const w = world(on, graphOpen((text) => [{ start: text.indexOf('launch'), end: text.indexOf('launch') + 6, page: 'concepts/launch' }]))
  await typeText($, w, 'see ')
  await typeText($, w, pasted)
  expect(w.box().text).toBe('see [Pasted text #1 +11 lines]')
  const asked = w.sent.filter((s) => s.route === '/draft').at(-1)?.body.text
  expect(asked).toBe('see ' + pasted)
  expect(w.painted.at(-1)?.decorations).toEqual([])
  await send($, w)
})

test('when the service stops mid-draft the underline goes within seconds, key or not; it comes back when the graph opens, without a key', async ($, on) => {
  const service = { up: true, answer: (route: string, body: any) => (service.up ? graphOpen().answer(route, body) : 'down') }
  const w = world(on, service)
  await typeText($, w, DRAFT)
  expect(w.painted.at(-1)?.decorations.length).toBe(1)
  service.up = false
  await w.clock.advance(5200)
  expect(w.painted.at(-1)?.decorations).toEqual([])
  await typeText($, w, ' x')
  expect(w.painted.at(-1)?.decorations).toEqual([])
  service.up = true
  await w.clock.advance(5200)
  expect(w.painted.at(-1)?.decorations).toEqual([{ start: 7, end: 17, underline: true, color: '#2f81f7' }])
  await send($, w)
})

test('a folded paste no edit carried is counted, so the graph can say its pages are not shown', async ($, on) => {
  const known = new Map([['[Pasted text #1 +2 lines]', 'a\nb\nc']])
  expect(unreadPastes('x [Pasted text #1 +2 lines] y [Pasted text #2 +40 lines]', known)).toBe(1)
  expect(unreadPastes('nothing pasted', known)).toBe(0)
  const w = world(on, graphOpen())
  await typeText($, w, 'see ')
  // As the terminal does it: the paste arrives only as a change holding the placeholder.
  await $.prompt.change({ text: 'see [Pasted text #3 +29 lines]', cursor: 30, origin: { kind: 'engine' } })
  await w.clock.advance(200)
  const asked = w.sent.filter((x) => x.route === '/draft').at(-1)?.body
  expect(asked.text).toBe('see [Pasted text #3 +29 lines]')
  expect(asked.pastes).toBe(1)
  await send($, w)
})

test('where the box draws only edit answers (the desktop app), the answer to the last key carries the underline, no extra key needed', async ($, on) => {
  const w = world(on, graphOpen(), { paints: false })
  const b = w.box()
  const answered = await $.prompt.edit({ origin: { kind: 'composer' }, text: b.text, cursor: 0, start: 0, end: 0, inputText: DRAFT })
  expect(answered.decorations).toEqual([{ start: 7, end: 17, underline: true, color: '#2f81f7' }])
  expect(w.sent.filter((s) => s.route === '/draft').map((s) => s.body.text)).toEqual([DRAFT])
  // A cursor move on the same text asks nothing new and keeps the underline.
  const moved = await $.prompt.edit({ origin: { kind: 'composer' }, key: { name: 'left' }, text: DRAFT, cursor: DRAFT.length, start: 12, end: 12, inputText: '' })
  expect(moved.decorations).toEqual([{ start: 7, end: 17, underline: true, color: '#2f81f7' }])
  expect(w.sent.filter((s) => s.route === '/draft').length).toBe(1)
  await w.clock.advance(300)
  expect(w.sent.filter((s) => s.route === '/select').map((s) => s.body.id)).toEqual(['concepts/quiet-maps'])
  await send($, w)
})

test('where the box draws only edit answers, a graph that is slow lets the answer go after a bound, and the text is untouched', async ($, on) => {
  let release: () => void = () => {}
  const slow = {
    answer: async (route: string, body: any) => {
      if (route === '/draft') await new Promise<void>((r) => { release = r })
      return graphOpen().answer(route, body)
    },
  }
  const w = world(on, slow, { paints: false })
  const pending = $.prompt.edit({ origin: { kind: 'composer' }, text: '', cursor: 0, start: 0, end: 0, inputText: DRAFT })
  await w.clock.advance(1600)
  const answered = await pending
  expect(answered.text).toBe(DRAFT)
  expect(answered.decorations ?? []).toEqual([])
  release()
  await w.clock.advance(0)
  await send($, w)
})

// Any other project: the service says the graph is on, and that this is not the Engram folder.
const CONTEXT = 'Engram folder: /work/someone/Engram\nMatched: quiet maps'
const elsewhere = (context: any = { json: { text: CONTEXT } }) => ({
  answer: (route: string) => {
    if (route === '/folder') return { json: { on: true, same: false } }
    if (route === '/draft') return { json: { marks: [QUIET], sent: 3, rev: 1 } }
    if (route === '/context') return typeof context === 'function' ? context() : context
    return { json: { ok: true } }
  },
})

test('in another project, with the graph open, it underlines the same way and sends the context the service gives, beside the untouched prompt', async ($, on) => {
  const w = world(on, elsewhere())
  await typeText($, w, DRAFT)
  expect(w.painted.at(-1)?.decorations).toEqual([{ start: 7, end: 17, underline: true, color: '#2f81f7' }])
  const result = await $.prompt.submit({ text: DRAFT })
  expect(result.text).toBe(DRAFT)
  expect(w.sent.find((s) => s.route === '/context')?.body).toEqual({ text: DRAFT, folder: FOLDER, session: SESSION })
  expect(w.entered).toEqual([{ text: DRAFT, context: [CONTEXT] }])
  await w.clock.advance(0)
  expect(w.sent.at(-1)?.route).toBe('/clear')
})

test('in another project nothing is attached when Engram has nothing for the prompt', async ($, on) => {
  const w = world(on, elsewhere({ json: { text: '' } }))
  await $.prompt.submit({ text: 'hello' })
  expect(w.entered).toEqual([{ text: 'hello' }])
})

test('in another project a slash command gets nothing, and context already beside a prompt is kept', async ($, on) => {
  const w = world(on, elsewhere())
  await $.prompt.submit({ text: '/compact', command: { name: 'compact' } } as any)
  expect(w.sent.some((s) => s.route === '/context')).toBe(false)
  await $.prompt.submit({ text: DRAFT, context: ['from another add-on'] })
  expect(w.entered.at(-1)).toEqual({ text: DRAFT, context: ['from another add-on', CONTEXT] })
})

test('in another project a service that is too slow lets the prompt go alone after a bound, and says so', async ($, on) => {
  const w = world(on, elsewhere(() => new Promise(() => {})))
  const sending = $.prompt.submit({ text: DRAFT })
  await w.clock.advance(5000)
  expect((await sending).text).toBe(DRAFT)
  expect(w.entered).toEqual([{ text: DRAFT }])
  expect(w.toasts).toEqual(['Engram did not answer in time, so its pages were not sent with this prompt.'])
})

test('in another project a service that fails changes nothing about the send', async ($, on) => {
  const w = world(on, elsewhere({ status: 500, json: {} }))
  expect((await $.prompt.submit({ text: DRAFT })).text).toBe(DRAFT)
  expect(w.entered).toEqual([{ text: DRAFT }])
  expect(w.toasts).toEqual([])
})

test('a folder with its own Engram hook (a lane, a second Engram) gets nothing from the add-on: no draft, no underline, no second context', async ($, on) => {
  const w = world(on, { answer: (route: string) => (route === '/folder' ? { json: { on: false, same: false } } : { status: 409, json: {} }) })
  await typeText($, w, DRAFT)
  const result = await $.prompt.submit({ text: DRAFT })
  await w.clock.advance(0)
  expect(result.text).toBe(DRAFT)
  expect(w.sent.every((s) => s.route === '/folder')).toBe(true)
  expect(w.painted).toEqual([])
  expect(w.entered).toEqual([{ text: DRAFT }])
})

test('in another project the typed text reaches the session byte for byte, whatever it holds', async ($, on) => {
  const w = world(on, elsewhere())
  const odd = '  quiet maps\n\tline two — “quotes” 你好 🙂 $HOME `tick` \\n  '
  const result = await $.prompt.submit({ text: odd })
  expect(result.text).toBe(odd)
  expect(w.entered).toEqual([{ text: odd, context: [CONTEXT] }])
  expect(w.sent.find((s) => s.route === '/context')?.body.text).toBe(odd)
})

test('in another project each send carries the context once, and an empty prompt asks for none', async ($, on) => {
  const w = world(on, elsewhere())
  await $.prompt.submit({ text: DRAFT })
  await $.prompt.submit({ text: DRAFT })
  expect(w.entered).toEqual([{ text: DRAFT, context: [CONTEXT] }, { text: DRAFT, context: [CONTEXT] }])
  expect(w.sent.filter((s) => s.route === '/context').length).toBe(2)
  await $.prompt.submit({ text: '   \n ' })
  expect(w.sent.filter((s) => s.route === '/context').length).toBe(2)
  expect(w.entered.at(-1)).toEqual({ text: '   \n ' })
})

test('the graph closing between typing and sending means nothing is sent with the prompt', async ($, on) => {
  let open = true
  const service = elsewhere()
  const w = world(on, { answer: (route: string) => (open ? service.answer(route) : 'down') })
  await typeText($, w, DRAFT)
  expect(w.painted.at(-1)?.decorations.length).toBe(1)
  open = false
  const result = await $.prompt.submit({ text: DRAFT })
  expect(result.text).toBe(DRAFT)
  expect(w.entered).toEqual([{ text: DRAFT }])
  expect(w.toasts).toEqual([])
})

test('the graph opening just before a send is noticed: that send carries the context', async ($, on) => {
  let open = false
  const service = elsewhere()
  const w = world(on, { answer: (route: string) => (open ? service.answer(route) : 'down') })
  await typeText($, w, DRAFT)
  expect(w.painted).toEqual([])
  open = true
  await $.prompt.submit({ text: DRAFT })
  expect(w.entered).toEqual([{ text: DRAFT, context: [CONTEXT] }])
})

test('an answer that is not text, or a refusal, attaches nothing', async ($, on) => {
  let answer: any = { json: { text: 42 } }
  const w = world(on, elsewhere(() => answer))
  await $.prompt.submit({ text: DRAFT })
  answer = { json: {} }
  await $.prompt.submit({ text: DRAFT })
  answer = { status: 409, json: { error: 'no' } }
  await $.prompt.submit({ text: DRAFT })
  answer = 'down'
  await $.prompt.submit({ text: DRAFT })
  expect(w.entered).toEqual([{ text: DRAFT }, { text: DRAFT }, { text: DRAFT }, { text: DRAFT }])
  expect(w.toasts).toEqual([])
})

test('a service from before it answered every project is left alone outside its folder', async ($, on) => {
  const w = world(on, { answer: (route: string) => (route === '/folder' ? { json: { same: false } } : { status: 409, json: {} }) })
  await typeText($, w, DRAFT)
  await send($, w)
  expect(w.sent.every((s) => s.route === '/folder')).toBe(true)
  expect(w.painted).toEqual([])
  expect(w.entered).toEqual([{ text: DRAFT }])
})

test('with the graph closed nothing is sent and the prompt passes on unchanged', async ($, on) => {
  const w = world(on, { answer: () => 'down' })
  await typeText($, w, DRAFT)
  const result = await $.prompt.submit({ text: DRAFT })
  expect(result.text).toBe(DRAFT)
  expect(w.sent.every((s) => s.route === '/folder')).toBe(true)
  expect(w.painted).toEqual([])
})
