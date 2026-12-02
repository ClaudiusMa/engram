// Pure logic for the keep box: reading a Claude Code transcript to find who
// said the kept text and what surrounds it. No engine calls here, so Node can test it.

export type Speaker = 'Me' | 'AI' | 'Pasted'

export type Entry = {
  kind: 'prompt' | 'answer' | 'ai' | 'other'
  text: string
  reads: string[]
}

export type Located = {
  speaker: Speaker
  prompt?: string
  // The prompt was the user's answer to a question the AI asked.
  promptIsAnswer?: boolean
  inReplyTo?: string
  reads: string[]
  next?: string
}

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function stripReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function resultText(block: any): string {
  if (typeof block.content === 'string') return block.content
  return textOf(block.content)
}

function summarizeTool(name: string, input: any): string | undefined {
  const one = (value: unknown) => (String(value ?? '').split('\n')[0] ?? '').slice(0, 120)
  if (name === 'Read' || name === 'NotebookRead') return one(input?.file_path)
  if (name === 'Grep') return `grep ${one(input?.pattern)}${input?.path ? ` in ${one(input.path)}` : ''}`
  if (name === 'Glob') return `glob ${one(input?.pattern)}`
  if (name === 'Bash') return `$ ${one(input?.command)}`
  if (name === 'WebFetch') return `fetch ${one(input?.url)}`
  if (name === 'WebSearch') return `search ${one(input?.query)}`
  if (name === 'Agent' || name === 'Task') return `agent: ${one(input?.description)}`
  return undefined
}

// One entry per transcript row that carries words: the user's typed prompts,
// the user's answers to AskUserQuestion, and the AI's text and reads.
export function parseTranscript(jsonl: string): { entries: Entry[]; title?: string } {
  const entries: Entry[] = []
  const toolNames = new Map<string, string>()
  let title: string | undefined
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    let row: any
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row.type === 'custom-title' && typeof row.customTitle === 'string') {
      title = row.customTitle
      continue
    }
    const content = row.message?.content
    if (row.type === 'assistant') {
      const reads: string[] = []
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'tool_use') {
            toolNames.set(block.id, block.name)
            const summary = summarizeTool(block.name, block.input)
            if (summary) reads.push(summary)
          }
        }
      }
      entries.push({ kind: 'ai', text: textOf(content), reads })
      continue
    }
    if (row.type !== 'user') continue
    if (Array.isArray(content) && content.some((block) => block?.type === 'tool_result')) {
      const answers = content
        .filter((block) => block?.type === 'tool_result' && toolNames.get(block.tool_use_id) === 'AskUserQuestion')
        .map(resultText)
        .filter(Boolean)
      entries.push(answers.length ? { kind: 'answer', text: answers.join('\n'), reads: [] } : { kind: 'other', text: '', reads: [] })
      continue
    }
    if (row.isMeta || (row.turnOrigin && row.turnOrigin !== 'human')) {
      entries.push({ kind: 'other', text: '', reads: [] })
      continue
    }
    const text = stripReminders(textOf(content))
    entries.push(text ? { kind: 'prompt', text, reads: [] } : { kind: 'other', text: '', reads: [] })
  }
  return { entries, title }
}

function needles(selection: string): string[] {
  const all = normalize(selection)
  const out: string[] = []
  for (const size of [160, 60]) {
    if (all.length <= size) {
      out.push(all)
      break
    }
    const cut = all.slice(0, size)
    out.push(cut.slice(0, Math.max(cut.lastIndexOf(' '), 20)))
  }
  return [...new Set(out)].filter((needle) => needle.length > 0)
}

const isUser = (entry: Entry) => entry.kind === 'prompt' || entry.kind === 'answer'

// Finds who said the kept text and what surrounds it. Newest match wins. `only` limits
// the search to the AI's words or the user's, when the app says which row was clicked.
export function locate(entries: Entry[], selection: string, only?: 'ai' | 'user'): Located {
  const normalized = entries.map((entry) => normalize(entry.text))
  for (const needle of needles(selection)) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!
      if (entry.kind === 'other' || !normalized[i]!.includes(needle)) continue
      if ((only === 'ai' && entry.kind !== 'ai') || (only === 'user' && entry.kind === 'ai')) continue
      if (entry.kind === 'ai') {
        let start = i
        while (start > 0 && !isUser(entries[start - 1]!)) start--
        const before = start > 0 ? entries[start - 1] : undefined
        const reads = [...new Set(entries.slice(start, i + 1).flatMap((one) => one.reads))]
        const after = entries.slice(i + 1).find(isUser)
        return { speaker: 'AI', prompt: before?.text, promptIsAnswer: before?.kind === 'answer', reads, next: after?.text }
      }
      return { speaker: 'Me', inReplyTo: latestAiExcerpt(entries.slice(0, i)), reads: [] }
    }
  }
  // The app said the row is the AI's: it is, even where its words can't be found in the log.
  return { speaker: only === 'ai' ? 'AI' : 'Pasted', reads: [] }
}

// The end of the AI's newest words, for a piece the user wrote in reply.
export function latestAiExcerpt(entries: Entry[]): string | undefined {
  const previous = [...entries].reverse().find((one) => one.kind === 'ai' && one.text.trim())
  const excerpt = previous ? previous.text.trim() : undefined
  return excerpt && excerpt.length > 600 ? `…${excerpt.slice(-600)}` : excerpt
}
