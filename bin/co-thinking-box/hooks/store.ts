// Pure logic for storing a keep as an existing Engram type: the kept slice of
// conversation is an original in raw/, and a source page annotates it, with the
// user's optional "why I keep it" as its take. No engine calls here, so Node can test it.

import type { Located } from './page'

export type Keep = {
  kept: string
  found: Located
  conversation: string // the conversation's title
  session: string
  app: string
  when: string // 'YYYY-MM-DD HH:MM', local time
  why?: string // as typed; the raw slice keeps it word for word, the take is proofread later
  messageId?: string // the transcript row the selection lies in, when it lies in one
}

// A page the context command named in some text, and where that text came from.
export type Link = { id: string; from: 'kept text' | 'why' | 'prompt' }

// A blockquote of the text, line for line (only trailing line breaks dropped).
function quote(text: string): string {
  return text
    .replace(/\n+$/, '')
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n')
}

// A fenced block that holds the text byte for byte, whatever backticks it contains.
function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))
  const mark = '`'.repeat(longest + 1)
  return `${mark}text\n${text}\n${mark}`
}

export const hasWhy = (why?: string) => Boolean(why && why.trim())

// Who said the kept words, as the slice and the source page name it.
function speakerLabel(k: Keep): string {
  if (k.found.speaker !== 'Pasted') return k.found.speaker
  return k.messageId ? 'conversation' : 'several messages'
}

// A short title from the kept words themselves: the first sentence, at most ten words.
export function titleOf(kept: string): string {
  const flat = kept.replace(/[*_`>#[\]“”"]/g, '').replace(/\s+/g, ' ').trim()
  const sentence = flat.split(/(?<=[.!?])\s/)[0] ?? flat
  let title = sentence.split(' ').slice(0, 10).join(' ')
  if (title.length > 70) title = title.slice(0, 70).replace(/\s+\S*$/, '')
  return title.replace(/[.,;:!?]+$/, '') || 'Kept passage'
}

export function fileBase(title: string): string {
  const safe = title
    .replace(/[\\/:*?"<>|#^[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/[\s.]+$/, '')
  return safe || 'Kept passage'
}

// The original: the slice of conversation, word for word. Never edited after it is written.
export function sliceText(k: Keep): string {
  const where = k.messageId ? `, message ${k.messageId}` : ''
  const parts = [`# Kept from "${k.conversation}"`, '', `${k.app}, session ${k.session}${where}, kept ${k.when}.`, '', `## Kept (${speakerLabel(k)})`, '', quote(k.kept)]
  if (k.found.speaker === 'AI') {
    parts.push('', k.found.promptIsAnswer ? "## My answer to the AI's question" : '## The prompt it answered', '', k.found.prompt ? quote(k.found.prompt) : '_Not recorded._')
    const reads = k.found.reads.map((read) => `- \`${read.replace(/`/g, "'")}\``).join('\n')
    parts.push('', '## What the AI looked at', '', reads || '_None recorded._')
  } else if (k.found.speaker === 'Me') {
    parts.push('', '## In reply to (AI)', '', k.found.inReplyTo ? quote(k.found.inReplyTo) : '_Not recorded._')
  }
  if (hasWhy(k.why)) parts.push('', '## Why I keep it, as typed', '', fence(k.why!))
  return `${parts.join('\n')}\n`
}

// The text whose named concepts also link the keep, besides the kept words and the why:
// the prompt an AI passage answered, or the AI words the user's own words replied to.
export function contextText(found: Located): string {
  return (found.speaker === 'AI' ? found.prompt : found.inReplyTo) ?? ''
}

// Page ids the context command named in a text (its own strict matching), from its --json
// output. A provisional alias (the word its Alias check asks about) is not a name yet.
export function namedPages(json: string): string[] {
  try {
    const result = JSON.parse(json)
    const terms = result?.terms
    if (!Array.isArray(terms)) return []
    const provisional = typeof result?.aliasCheck?.word === 'string' ? result.aliasCheck.word : undefined
    return [...new Set(terms.filter((term: any) => term?.text !== provisional).flatMap((term: any) => (Array.isArray(term?.pages) ? term.pages : [])).filter((id: unknown) => typeof id === 'string'))] as string[]
  } catch {
    return []
  }
}

export function mergeLinks(...groups: Link[][]): Link[] {
  const seen = new Map<string, Link>()
  for (const link of groups.flat()) if (!seen.has(link.id)) seen.set(link.id, link)
  return [...seen.values()]
}

// The take as it first lands: the typed why under its day, or _None yet._ when none.
// Only its ends are trimmed; the raw slice keeps it word for word.
export const landed = (why: string) => why.replace(/^\s+/, '').replace(/\s+$/, '')
function takeSection(when: string, why?: string): string {
  return hasWhy(why) ? `### ${when.slice(0, 10)}\n\n${landed(why!)}` : '_None yet._'
}

// The mark a take carries until it is proofread; one bullet in ## Source notes.
export const PENDING = 'Take not yet proofread'
const pendingNote = (day: string) => `- **${PENDING} (${day}):** the typed words stand as the take; they are kept word for word in the original.`

export function sourceText(k: Keep, rawName: string, title: string, links: Link[]): string {
  const day = k.when.slice(0, 10)
  const related = links.length ? `\n${links.map((link) => `  - "[[../${link.id}]]"`).join('\n')}` : ' []'
  const prompt = contextText(k.found).replace(/\s+/g, ' ').trim()
  const index = [
    `- A passage kept from the ${k.app} conversation “${k.conversation}” on ${day}.`,
    `- Who said it: ${k.found.speaker === 'Me' ? 'me' : k.found.speaker === 'AI' ? 'the AI' : k.messageId ? 'not known' : 'several messages'}.`,
  ]
  if (k.found.speaker === 'AI') index.push(`- ${k.found.promptIsAnswer ? "My answer to the AI's question" : 'The prompt it answered'}: ${prompt ? `“${prompt.slice(0, 160)}${prompt.length > 160 ? '…' : ''}”` : 'not recorded'}.`)
  if (k.found.speaker === 'AI') index.push(`- What the AI looked at: ${k.found.reads.length ? `${k.found.reads.length} item${k.found.reads.length === 1 ? '' : 's'}, listed in the original` : 'none recorded'}.`)
  return [
    '---',
    'type: source',
    `title: ${JSON.stringify(title)}`,
    `created: ${day}`,
    `updated: ${day}`,
    'status: active',
    'tags: []',
    'aliases: []',
    'source_type: kept-conversation',
    `author:${k.found.speaker === 'Me' ? ' user' : ''}`,
    'published:',
    `captured: ${day}`,
    'url:',
    `file: ../raw/${rawName}`,
    `related:${related}`,
    'promoted_to: []',
    '---',
    '',
    `# ${title}`,
    '',
    '## My take',
    '',
    takeSection(k.when, k.why),
    '',
    "## What's in this source",
    '',
    ...index,
    '',
    '## Source',
    '',
    `![[../raw/${rawName}]]`,
    '',
    '## Related pages',
    '',
    links.length ? links.map((link) => `- [[../${link.id}]] — named in the ${link.from}`).join('\n') : '_None yet._',
    '',
    ...(hasWhy(k.why) ? ['## Source notes', '', pendingNote(day), ''] : []),
  ].join('\n')
}

const TAKE = /(## My take\n\n)([\s\S]*?)(\n\n## What's in this source)/

// The take's words under its newest day heading, or undefined when there are none.
export function takeWords(source: string): string | undefined {
  const take = TAKE.exec(source)?.[2]
  if (!take || /^_None yet\._$/.test(take.trim())) return undefined
  const parts = take.split(/^### .*$/m)
  return parts[parts.length - 1]!.trim()
}

export const isPending = (source: string) => source.includes(`**${PENDING} (`)

function dropPending(source: string): string {
  const next = source.replace(new RegExp(`^- \\*\\*${PENDING} \\([^)]*\\):\\*\\*.*\\n?`, 'm'), '')
  return next.replace(/\n## Source notes\n\n(?=## |$)/, '')
}

// The proofread take in place of the typed one, and the mark gone. The take is replaced
// only while it still holds the typed words: a take someone changed since stays theirs.
export function withProofread(source: string, typed: string, fixed: string | undefined): string {
  let text = dropPending(source)
  const now = takeWords(text)
  if (fixed === undefined || now === undefined || now !== landed(typed)) return text
  text = text.replace(TAKE, (_m, a, take: string, b) => {
    const at = take.lastIndexOf(now)
    return `${a}${take.slice(0, at)}${fixed.replace(/\s+$/, '')}${take.slice(at + now.length)}${b}`
  })
  return text
}

// The why as typed, read back from the original's fenced block; undefined when it has none.
export function typedWhy(raw: string): string | undefined {
  return /## Why I keep it, as typed\n\n(`{3,})text\n([\s\S]*)\n\1\n?$/.exec(raw)?.[2]
}

// The original a source page annotates, from its `file:` line, as a name in raw/.
export const rawNameOf = (source: string) => /^file: \.\.\/raw\/(.+)$/m.exec(source)?.[1]
