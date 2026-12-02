// The keep box through the engine itself: right-click "Keep in Engram…", the row above
// the chat box, Keep or Cancel, and the proofread after Keep.
// Run with `claude plugin test bin/co-thinking-box`.

import { expect, mock, test } from 'claude-code/testing'

const ROOT = '/engram'
const OPTIONS = { options: { engramPath: ROOT } }
const PASSAGE = 'Store each decision next to what produced it.'
const MINE = 'I keep decisions in the doc where they were made.'

const row = (value: unknown) => JSON.stringify(value)
const TRANSCRIPT = [
  row({ type: 'user', turnOrigin: 'human', message: { content: 'How do we keep decisions findable?' } }),
  row({ type: 'assistant', message: { content: [{ type: 'text', text: PASSAGE }] } }),
  row({ type: 'user', turnOrigin: 'human', message: { content: MINE } }),
].join('\n')

const BAND = (surface: 'terminal' | 'desktop', isCollapsed = false) =>
  ({
    plugin: 'co-thinking-box',
    surface,
    component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed, isWorking: false, maxRows: 20, bodyColumns: 80, scroll: { offset: 0, bodyRows: 19 }, view: {} },
  }) as const

type Reply = { isAnswered: true; text: string; usage: object } | { isAnswered: false; reason: string; status?: number; usage: object }

// The world beneath the box: an Engram folder, a transcript, a model, all in memory.
function world(on: any, { root = ROOT, reply, branch }: { root?: string; reply?: (prompt: string) => Reply; branch?: string } = {}) {
  const files = new Map<string, string>([
    ['/t.jsonl', TRANSCRIPT],
    [`${root}/AGENTS.md`, 'Engram root instructions, with the rule for the user’s takes.'],
  ])
  let marked: string[] = []
  const writes: string[] = []
  const toasts: string[] = []
  const asked: any[] = []
  const commands: string[] = []
  const runs: { argv: string[]; cwd?: string }[] = []
  let failWrites: string | undefined
  let gate: Promise<void> | undefined
  on('fs.exists', (_: unknown, e: any) => ({ value: files.has(e.path) || e.path === `${root}/wiki/main` }))
  on('fs.read', (_: unknown, e: any) => ({ value: files.get(e.path) ?? '' }))
  on('fs.stat', (_: unknown, e: any) => ({ value: { kind: 'file', size: (files.get(e.path) ?? '').length } }))
  on('fs.write', async ($: any, e: any) => {
    if (failWrites) return { deny: `${failWrites}: permission denied, open '${e.path}'` }
    if (gate) await gate
    files.set(e.path, e.text)
    writes.push(e.path)
    return { value: undefined }
  })
  // A git repository on `branch` when one is given; otherwise no repository at all.
  on('process.run', (_: unknown, e: any) => {
    const argv: string[] = e.argv ?? []
    runs.push({ argv, cwd: e.init?.cwd })
    const ok = (stdout = '') => ({ value: { exitCode: 0, stdout, stderr: '' } })
    if (argv[0] === 'grep' && marked.length) return ok(marked.join('\n'))
    if (argv[0] === 'git' && branch !== undefined) {
      if (argv.includes('--git-path')) return ok('.git/none')
      if (argv.includes('symbolic-ref')) return ok(`${branch}\n`)
      return ok()
    }
    return { value: { exitCode: 1, stdout: '', stderr: '' } }
  })
  on('model.complete', (_: unknown, e: any) => {
    asked.push(e)
    return { value: reply ? reply(e.prompt) : { isAnswered: false, reason: 'api-error', status: 401, usage: {} } }
  })
  on('session.id', () => ({ value: 'sess' }))
  on('session.info', () => ({ value: { transcriptPath: '/t.jsonl', sysname: 'Darwin' } }))
  on('ui.toast', (_: unknown, e: any) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('command.register', (_: unknown, e: any) => {
    commands.push(e.name)
    return { value: { command: e.name } }
  })
  mock.store(on)
  mock.env(on, { HOME: '/home' })
  const clock = mock.clock(on, { now: 1000 })
  return { files, writes, toasts, asked, commands, runs, clock, fail: (code?: string) => void (failWrites = code), hold: () => {
      let open = () => {}
      gate = new Promise<void>((resolve) => (open = () => ((gate = undefined), resolve())))
      return () => open()
    }, mark: (paths: string[]) => void (marked = paths) }
}

const sources = (files: Map<string, string>) => [...files].filter(([path]) => path.startsWith(`${ROOT}/wiki/main/sources/`))
const raws = (files: Map<string, string>) => [...files].filter(([path]) => path.startsWith(`${ROOT}/wiki/main/raw/`))

async function rightClick($: any, text: string, requestId?: string, component?: 'AssistantMessage' | 'UserMessage') {
  const row = requestId && component ? { row: { component, requestId } } : {}
  const menu = await $.ui.mount({ plugin: 'co-thinking-box', surface: 'desktop', component: 'ContextMenu', props: { selection: { text, requestId }, ...row } })
  const item = await menu.find({ type: 'Button', key: 'keep' })
  expect(item?.text).toBe('Keep in Engram…')
  await menu.press({ key: 'keep' })
  await menu.unmount()
}

const texts = async (band: any) => (await band.findAll({ type: 'Text' })).map((one: any) => one.text)

test('the menu row shows only when text is selected, and the box adds no command', OPTIONS, async ($, on) => {
  const { commands } = world(on)
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(commands).toEqual([])
  for (const props of [{}, { selection: { text: '   ' } }, { link: { href: 'https://example.com' } }]) {
    const menu = await $.ui.mount({ plugin: 'co-thinking-box', surface: 'desktop', component: 'ContextMenu', props })
    expect(await menu.find({ type: 'Button', key: 'keep' })).toBeUndefined()
    await menu.unmount()
  }
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`the menu opens the row and writes nothing; Cancel closes it and nothing is saved (${surface})`, OPTIONS, async ($, on) => {
    const { writes } = world(on)
    await rightClick($, PASSAGE, 'a1')
    expect(writes).toEqual([])
    let band = await $.ui.mount(BAND(surface))
    expect(await texts(band)).toEqual([`“${PASSAGE}”`, 'Claude · 8 words'])
    const field = await band.find({ type: 'Input', key: 'why' })
    expect(field?.text ?? '').toBe('')
    expect(field?.props?.placeholder ?? 'Click here to write why you keep this').toBe('Click here to write why you keep this')
    expect((await band.find({ type: 'Button', key: 'keep' }))?.text).toBe('Keep')
    expect((await band.find({ type: 'Button', key: 'cancel' }))?.text).toBe('Cancel')
    await band.input({ key: 'why', text: 'half typed', kind: 'change' })
    expect(writes).toEqual([])
    await band.press({ key: 'cancel' })
    expect(await band.find({ type: 'Text' })).toBeUndefined()
    expect(writes).toEqual([])
    await band.unmount()

    await rightClick($, PASSAGE, 'a1')
    band = await $.ui.mount(BAND(surface))
    expect((await band.find({ type: 'Input', key: 'why' }))?.text ?? '').toBe('')
    await band.unmount()
  })

  test(`Keep with the field empty keeps with no take and no proofread (${surface})`, OPTIONS, async ($, on) => {
    const { files, asked, clock } = world(on)
    await rightClick($, PASSAGE, 'a1')
    const band = await $.ui.mount(BAND(surface))
    await band.press({ key: 'keep' })
    expect(sources(files).length).toBe(1)
    expect(raws(files).length).toBe(1)
    expect(sources(files)[0]![1]).toMatch(/## My take\n\n_None yet\._\n/)
    expect(await texts(band)).toEqual(['Kept in Engram'])
    await clock.advance(2000)
    expect(await band.find({ type: 'Text' })).toBeUndefined()
    expect(asked).toEqual([])
    await band.unmount()
  })
}

test('Enter with a why keeps it as the take, then the model proofreads it', OPTIONS, async ($, on) => {
  const typed = 'i agre,  this part is good. theres should be a reasoning behind a selection'
  const { files, asked, clock } = world(on, { reply: () => ({ isAnswered: true, text: '<fixed>I agree, this part is good. There should be a reasoning behind a selection.</fixed>', usage: {} }) })
  await rightClick($, PASSAGE, 'a1')
  const band = await $.ui.mount(BAND('desktop'))
  await band.input({ key: 'why', text: typed, kind: 'change' })
  await band.input({ key: 'why', text: typed })
  const [path, page] = sources(files)[0]!
  expect(page).toMatch(/### \d{4}-\d{2}-\d{2}\n\ni agre, {2}this part is good\. theres should be/)
  expect(page).toMatch(/Take not yet proofread/)
  expect(raws(files)[0]![1]).toContain(`\`\`\`text\n${typed}\n\`\`\``)
  await clock.advance(1)
  expect(asked.length).toBe(1)
  expect(asked[0].model).toBe('sonnet')
  expect(files.get(path)).toMatch(/### \d{4}-\d{2}-\d{2}\n\nI agree, this part is good\. There should be a reasoning behind a selection\.\n\n## What's in this source/)
  expect(files.get(path)).not.toMatch(/not yet proofread/)
  expect(raws(files)[0]![1]).toContain(typed)
  await band.unmount()
})

test('a proofread with no answer leaves the typed take, marked for later', OPTIONS, async ($, on) => {
  const { files, clock } = world(on)
  await rightClick($, PASSAGE, 'a1')
  const band = await $.ui.mount(BAND('desktop'))
  await band.input({ key: 'why', text: 'this part is good', kind: 'change' })
  await band.press({ key: 'keep' })
  await clock.advance(1)
  const page = sources(files)[0]![1]
  expect(page).toMatch(/\n\nthis part is good\n\n## What's in this source/)
  expect(page).toMatch(/Take not yet proofread/)
  await band.unmount()
})

test('a second Enter after Keep makes no second page', OPTIONS, async ($, on) => {
  const { files } = world(on)
  await rightClick($, PASSAGE, 'a1')
  const band = await $.ui.mount(BAND('desktop'))
  await band.input({ key: 'why', text: 'why' })
  expect(await band.find({ type: 'Input' })).toBeUndefined()
  expect(sources(files).length).toBe(1)
  await band.unmount()
})

test('a failed write keeps the row and the typed why; Keep again writes once', OPTIONS, async ($, on) => {
  const { files, writes, fail } = world(on)
  await rightClick($, PASSAGE, 'a1')
  const band = await $.ui.mount(BAND('desktop'))
  await band.input({ key: 'why', text: 'keep this', kind: 'change' })
  fail('EACCES')
  await band.press({ key: 'keep' })
  expect(writes).toEqual([])
  expect(await texts(band)).toEqual([`“${PASSAGE}”`, 'Claude · 8 words', 'Not saved: permission denied.'])
  expect((await band.find({ type: 'Input', key: 'why' }))?.text).toBe('keep this')
  fail(undefined)
  await band.press({ key: 'keep' })
  expect(sources(files).length).toBe(1)
  expect(raws(files).length).toBe(1)
  expect(sources(files)[0]![1]).toMatch(/\n\nkeep this\n\n## What's/)
  await band.unmount()
})

test('a slow write shows Keeping… in place of the buttons after 300 ms; Enter again and a new keep do nothing', OPTIONS, async ($, on) => {
  const { files, clock, hold } = world(on)
  await rightClick($, PASSAGE, 'a1')
  const band = await $.ui.mount(BAND('desktop'))
  const release = hold()
  const pressing = band.press({ key: 'keep' })
  await clock.advance(299)
  expect(await band.find({ type: 'Button', key: 'keep' })).toBeDefined()
  await clock.advance(1)
  expect(await texts(band)).toEqual([`“${PASSAGE}”`, 'Claude · 8 words', 'Keeping…'])
  expect(await band.find({ type: 'Button', key: 'keep' })).toBeUndefined()
  expect(await band.find({ type: 'Button', key: 'cancel' })).toBeUndefined()
  const again = band.input({ key: 'why', text: '' })
  await rightClick($, MINE, 'u2')
  release()
  await pressing
  await again
  await clock.advance(5000)
  expect(sources(files).length).toBe(1)
  expect(raws(files)[0]![1]).toContain(`> ${PASSAGE}`)
  await band.unmount()
})

test('a missing Engram folder says so in the row, with Close, and writes nothing', { options: { engramPath: '~/Documents/Engram' } }, async ($, on) => {
  const { writes } = world(on, { root: '/elsewhere' })
  await rightClick($, PASSAGE, 'a1')
  const band = await $.ui.mount(BAND('desktop'))
  expect(await texts(band)).toEqual(['Can’t keep: there is no Engram folder at ~/Documents/Engram. Nothing was saved.'])
  expect(await band.find({ type: 'Input' })).toBeUndefined()
  await band.press({ key: 'close' })
  expect(await band.find({ type: 'Text' })).toBeUndefined()
  expect(writes).toEqual([])
  await band.unmount()
})

test('a second passage while the row is open takes its place and keeps the typed why', OPTIONS, async ($, on) => {
  const { files } = world(on)
  await rightClick($, PASSAGE, 'a1')
  let band = await $.ui.mount(BAND('desktop'))
  await band.input({ key: 'why', text: 'typed for the first', kind: 'change' })
  await band.unmount()
  await rightClick($, MINE, 'u2')
  band = await $.ui.mount(BAND('desktop'))
  expect(await texts(band)).toEqual([`“${MINE}”`, 'You · 10 words'])
  expect((await band.find({ type: 'Input', key: 'why' }))?.text).toBe('typed for the first')
  await band.press({ key: 'keep' })
  expect(sources(files).length).toBe(1)
  expect(sources(files)[0]![1]).toMatch(/^author: user$/m)
  expect(raws(files)[0]![1]).toContain(`> ${MINE}`)
  await band.unmount()
})

test('a chat message while the row is open changes nothing: row and typed why stay', OPTIONS, async ($, on) => {
  const { writes } = world(on)
  on('prompt.submit', (_: unknown, e: any) => ({ text: e.text }))
  await rightClick($, PASSAGE, 'a1')
  let band = await $.ui.mount(BAND('desktop'))
  await band.input({ key: 'why', text: 'half typed', kind: 'change' })
  await band.unmount()
  await $.prompt.submit({ text: 'ok, go on with the draft' })
  band = await $.ui.mount(BAND('desktop'))
  expect((await band.find({ type: 'Input', key: 'why' }))?.text).toBe('half typed')
  expect(writes).toEqual([])
  await band.unmount()
})

test('the caption names a selection across messages and a passage kept before', OPTIONS, async ($, on) => {
  const { clock } = world(on)
  const across = `${PASSAGE}\n${MINE}`
  await rightClick($, across)
  let band = await $.ui.mount(BAND('desktop'))
  expect(await texts(band)).toEqual([`“${across}”`, 'Several messages · 18 words'])
  await band.press({ key: 'keep' })
  await clock.advance(2000)
  await band.unmount()
  await rightClick($, across)
  band = await $.ui.mount(BAND('desktop'))
  expect((await texts(band))[1]).toMatch(/^Several messages · 18 words · kept before on \d{1,2} [A-Z][a-z]{2}$/)
  await band.unmount()
})

test('one word says 1 word; a very long passage is counted and stored whole', OPTIONS, async ($, on) => {
  const { files } = world(on)
  await rightClick($, 'decision', 'a1', 'AssistantMessage')
  let band = await $.ui.mount(BAND('desktop'))
  expect((await texts(band))[1]).toBe('Claude · 1 word')
  await band.press({ key: 'keep' })
  expect(sources(files)[0]![1]).toMatch(/^author:$/m)
  await band.unmount()
  await rightClick($, 'decision', 'u3', 'UserMessage')
  band = await $.ui.mount(BAND('desktop'))
  expect((await texts(band))[1]).toMatch(/^You · 1 word · kept before on \d{1,2} [A-Z][a-z]{2}$/)
  await band.press({ key: 'cancel' })
  await band.unmount()
  const long = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ')
  await rightClick($, long)
  band = await $.ui.mount(BAND('desktop'))
  expect((await texts(band))[1]).toBe('Several messages · 400 words')
  await band.press({ key: 'keep' })
  expect(raws(files).find(([, text]) => text.includes(long))?.[1]).toContain(`> ${long}\n`)
  await band.unmount()
})

test('a row the app names as Claude’s is Claude’s even when its words are not in the log', OPTIONS, async ($, on) => {
  world(on)
  await rightClick($, 'words the log never had', 'a9', 'AssistantMessage')
  const band = await $.ui.mount(BAND('desktop'))
  expect((await texts(band))[1]).toBe('Claude · 5 words')
  await band.unmount()
})

test('at a session start, a take still marked is proofread in the background', OPTIONS, async ($, on) => {
  const typed = 'this part is good'
  let answer: Reply = { isAnswered: false, reason: 'api-error', status: 529, usage: {} }
  const { files, asked, clock, mark } = world(on, { reply: () => answer })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  await rightClick($, PASSAGE, 'a1')
  const band = await $.ui.mount(BAND('desktop'))
  await band.input({ key: 'why', text: typed })
  await clock.advance(1)
  const [path] = sources(files)[0]!
  expect(files.get(path)).toMatch(/Take not yet proofread/)
  expect(asked[0].system).toContain('<file path="AGENTS.md">')
  expect(asked[0].systemBlocks?.[0]?.cache).toBe(true)
  await band.unmount()

  answer = { isAnswered: true, text: '<fixed>This part is good.</fixed>', usage: {} }
  mark([path.slice(ROOT.length + 1)])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1)
  expect(files.get(path)).toMatch(/\n\nThis part is good\.\n\n## What's in this source/)
  expect(files.get(path)).not.toMatch(/not yet proofread/)
})

// Every element of a drawn tree, depth first.
const nodes = (tree: any): any[] => (tree && typeof tree === 'object' ? [tree, ...(tree.children ?? []).flatMap(nodes)] : [])
const shown = (node: any): string => (typeof node === 'string' ? node : (node?.children ?? []).map(shown).join(''))

for (const surface of ['terminal', 'desktop'] as const) {
  test(`the open row has exactly one Keep: the field draws no submit control of its own (${surface})`, OPTIONS, async ($, on) => {
    world(on)
    await rightClick($, PASSAGE, 'a1')
    const band = await $.ui.mount(BAND(surface))
    const all = nodes(await band.drawn())
    expect(all.filter((node) => node.type === 'Input').map((node) => node.props?.submitLabel)).toEqual([undefined])
    expect(all.filter((node) => /^keep$/i.test(shown(node).trim()) || /^keep$/i.test(String(node.props?.label ?? '')))).toHaveLength(1)
    expect(all.filter((node) => node.type === 'Button').map((node) => node.props?.label ?? shown(node))).toEqual(['Keep', 'Cancel'])
    expect(all.filter((node) => node.props?.autoFocus).map((node) => node.type)).toEqual(['Input'])
    await band.unmount()
  })
}

test('(d) a session in another project or inside an Engram lane writes to the Engram folder from the setting', OPTIONS, async ($, on) => {
  const { files, runs, asked, clock } = world(on, { reply: () => ({ isAnswered: true, text: '<fixed>Fine.</fixed>', usage: {} }) })
  files.set(`${ROOT}/bin/engram-context.mjs`, '// the context command')
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  for (const cwd of ['/work/someone/projects/app', '/work/someone/Documents/Engram-worktrees/lane']) {
    await $.session.start({ cwd, surface: 'desktop', isInteractive: true })
    await rightClick($, PASSAGE, 'a1')
    const band = await $.ui.mount(BAND('desktop'))
    await band.input({ key: 'why', text: 'fine' })
    await clock.advance(2000)
    await band.unmount()
  }
  expect([...files.keys()].filter((path) => /\/(raw|sources)\//.test(path)).filter((path) => !path.startsWith(`${ROOT}/wiki/main/`))).toEqual([])
  expect(sources(files).length).toBe(2)
  const context = runs.filter((one) => one.argv[1] === 'bin/engram-context.mjs')
  expect(context.length).toBeGreaterThan(0)
  expect([...new Set(context.map((one) => one.cwd))]).toEqual([ROOT])
  expect(asked.length).toBe(2)
  expect(asked.map((one) => String(one.system).slice(0, 60))).toEqual(Array(2).fill('<file path="AGENTS.md">\nEngram root instructions, with the r'))
})

test('(f) the installed copy keeps into ~/Documents/Engram on main by default', async ($, on) => {
  const home = '/work/Documents/Engram'
  const { files } = world(on, { root: home, branch: 'main' })
  await rightClick($, PASSAGE, 'a1')
  const band = await $.ui.mount(BAND('desktop'))
  await band.press({ key: 'keep' })
  expect(sources(new Map([...files].map(([path, text]) => [path.replace(home, ROOT), text]))).length).toBe(1)
  expect([...files.keys()].some((path) => path.startsWith(`${home}/wiki/main/sources/`))).toBe(true)
  await band.unmount()
})

test('(f) a folder on another branch is refused by default, and the branch setting changes it', async ($, on) => {
  const home = '/work/Documents/Engram'
  const { files } = world(on, { root: home, branch: 'task/lane' })
  await rightClick($, PASSAGE, 'a1')
  const band = await $.ui.mount(BAND('desktop'))
  await band.press({ key: 'keep' })
  expect((await texts(band)).at(-1)).toBe('Not saved: Engram is on branch task/lane, not main.')
  expect([...files.keys()].some((path) => path.includes('/sources/'))).toBe(false)
  await band.unmount()
})

test('(f) with the branch setting, a keep into that branch goes through', { options: { engramPath: ROOT, engramBranch: 'task/lane' } }, async ($, on) => {
  const { files } = world(on, { branch: 'task/lane' })
  await rightClick($, PASSAGE, 'a1')
  const band = await $.ui.mount(BAND('desktop'))
  await band.press({ key: 'keep' })
  expect(sources(files).length).toBe(1)
  await band.unmount()
})

test('(e) a passage with a secret: the row says so in one line and nothing is written', OPTIONS, async ($, on) => {
  const { writes } = world(on)
  const secret = 'export ANTHROPIC_API_KEY=' + 'sk-ant-' + 'api03-a1B2c3D4e5F6g7H8i9J0k1L2'
  await rightClick($, secret)
  const band = await $.ui.mount(BAND('desktop'))
  await band.press({ key: 'keep' })
  expect((await texts(band)).at(-1)).toBe('Not saved: the passage seems to hold an Anthropic key; keep the part without it.')
  expect(writes).toEqual([])
  await band.unmount()
})

test('a collapsed band gets a one-line toast', OPTIONS, async ($, on) => {
  const { toasts } = world(on)
  const band = await $.ui.mount(BAND('desktop', true))
  await band.unmount()
  await rightClick($, PASSAGE, 'a1')
  expect(toasts).toEqual(['Your keep is waiting in the row above the chat box. Show the row to finish it.'])
})
