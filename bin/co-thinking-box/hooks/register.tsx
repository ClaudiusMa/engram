// The keep box: select chat text, right-click "Keep in Engram…", and a row above the
// chat box shows the passage, an optional "why I keep it" field, Keep and Cancel.
// Nothing touches Engram until Keep; Cancel closes the row and nothing is saved.
// After Keep, the why is proofread beside the chat under Engram's own take rule; a
// proofread that got no answer is tried again at the next session start.
// The look follows the approved keep design: one column, one left edge,
// gaps set once on each parent, one padding under the buttons, no colours but the
// app's error colour for a failed write.

import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { KeepRow } from '../types'
import { engramThere, keepPiece, keptBefore, proofreadTake, retryPending, say, whoSaid } from './keep'

const rowState = atom({ plugin: 'co-thinking-box', key: 'row' } as const, null as KeepRow | null, { shape: 'row-2' })

let engramPathOption = ''
// The branch keeps are committed to; a keep into a folder on another branch is refused.
let engramBranchOption = 'main'
// What the person has typed in the field. Kept outside the state so a keystroke does
// not redraw the band; one row at a time, so one draft.
let draft = ''
// The row id whose Keep is running: a second Enter or click meanwhile does nothing.
let keeping: string | undefined
let bandCollapsed = false
let counter = 0
let home = ''

const PLACEHOLDER = 'Click here to write why you keep this'
// A write slower than this shows "Keeping…" in place of the buttons.
const SLOW_MS = 300

async function engramRoot($: any): Promise<string> {
  let root = String(engramPathOption || '~/Documents/Engram').trim()
  home = String((await $.env.get('HOME')) ?? '')
  if (root.startsWith('~')) root = `${home}${root.slice(1)}`
  return root.replace(/\/+$/, '')
}

// The folder as the person would write it: the home folder as ~.
const shown = (root: string) => (home && root.startsWith(`${home}/`) ? `~${root.slice(home.length)}` : root)

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const dayName = (day: string) => `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1] ?? ''}`

function caption(speaker: string, passage: string, before: string[]): string {
  const count = passage.trim().split(/\s+/).filter(Boolean).length
  const parts = [speaker, `${count} word${count === 1 ? '' : 's'}`]
  if (before.length) parts.push(`kept before on ${dayName(before[before.length - 1]!)}`)
  return parts.join(' · ')
}

const setRow = ($: any, row: KeepRow | null) => update($, rowState, () => row)
const patch = ($: any, id: string, change: Partial<KeepRow>) => update($, rowState, (row: KeepRow | null) => (row && row.id === id ? { ...row, ...change } : row))
const closeIf = ($: any, id: string) => update($, rowState, (row: KeepRow | null) => (row && row.id === id ? null : row))

// Opens the row on a passage. A row already open takes the new passage and keeps what
// was typed; while a Keep is being written, a new keep does nothing (one at a time).
async function openRow($: any, passage: string, messageId?: string, rowKind?: string) {
  const current = await read($, rowState)
  if (keeping || (current && current.status === 'keeping')) return
  const id = `${await $.clock.now()}-${counter++}`
  const root = await engramRoot($)
  if (!(await engramThere($, root))) {
    await setRow($, { id, passage, messageId, caption: '', status: 'missing', error: say.folder(shown(root)) })
  } else {
    const { found } = await whoSaid($, passage, rowKind)
    const speaker = found.speaker === 'AI' ? 'Claude' : found.speaker === 'Me' ? 'You' : messageId ? 'Conversation' : 'Several messages'
    await setRow($, { id, passage, messageId, rowKind, caption: caption(speaker, passage, await keptBefore($, passage)), status: 'open' })
  }
  if (bandCollapsed) $.ui.toast('Your keep is waiting in the row above the chat box. Show the row to finish it.')
}

// Keep: the one write. With text in the field, it becomes the take; empty, the take is
// _None yet._. A failed write leaves the row and the typed text; Keep again retries under
// the same id, so it never makes a second page.
async function keepNow($: any, value: string) {
  const row = await read($, rowState)
  if (!row || keeping === row.id || (row.status !== 'open' && row.status !== 'failed')) return
  const id = row.id
  keeping = id
  try {
    await patch($, id, { status: 'keeping', error: undefined, slow: undefined })
    $.clock.after(SLOW_MS, () => void update($, rowState, (one: KeepRow | null) => (one && one.id === id && one.status === 'keeping' ? { ...one, slow: true } : one)))
    const root = await engramRoot($)
    const kept = await keepPiece($, root, row.passage, { id, why: value, messageId: row.messageId, row: row.rowKind, branch: engramBranchOption })
    if (!kept.ok) {
      await patch($, id, { status: 'failed', error: kept.message })
      return
    }
    draft = ''
    if (kept.pending && kept.source) {
      const source = kept.source
      $.clock.after(1, () => void proofreadTake($, root, source, value, engramBranchOption))
    }
    await patch($, id, { status: 'kept' })
    $.clock.after(2000, () => void closeIf($, id))
  } finally {
    keeping = undefined
  }
}

async function cancel($: any) {
  const row = await read($, rowState)
  if (!row || row.status === 'keeping') return
  draft = ''
  await closeIf($, row.id)
}

export const register: Register = (on, options) => {
  engramPathOption = String((options as any)?.engramPath ?? '')
  engramBranchOption = String((options as any)?.engramBranch ?? '').trim() || 'main'

  // Takes still marked "not yet proofread" are tried again once the session is ready,
  // in the background, so the start never waits on them.
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    $.clock.after(1, async () => {
      const root = await engramRoot($)
      if (await engramThere($, root)) await retryPending($, root, 10, engramBranchOption)
    })
    return started
  })

  on('ui.render', { component: 'ContextMenu' }, ($, e, next) => {
    const selection = e.props.selection
    if (!selection?.text?.trim()) return next(e)
    const { Button } = $.ui.resolve(e)
    // The kind of row the selection lies in (Claude's message or a user-role one), when the app names it.
    const rowKind = selection.requestId && e.props.row?.requestId === selection.requestId ? e.props.row.component : undefined
    return (
      <Button key="keep" onPress={() => void openRow($, selection.text, selection.requestId, rowKind)}>
        Keep in Engram…
      </Button>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    bandCollapsed = e.props.isCollapsed
    const row = await read($, rowState)
    if (!row || e.props.hasSurvey) return next(e)
    const { Box, Text, Input, Button } = $.ui.resolve(e)
    // The row's last state: one line for 2 s, then it leaves.
    if (row.status === 'kept') {
      return (
        <Box flexDirection="column">
          <Text>{say.kept}</Text>
        </Box>
      )
    }
    if (row.status === 'missing') {
      return (
        <Box flexDirection="column" gap="sm">
          <Text wrap="wrap">{row.error ?? ''}</Text>
          <Box flexDirection="row" gap="xs">
            <Button key="close" onPress={() => void cancel($)}>
              Close
            </Button>
          </Box>
        </Box>
      )
    }
    const busy = row.status === 'keeping' && row.slow
    const status = busy ? 'Keeping…' : row.status === 'failed' ? row.error : undefined
    return (
      <Box flexDirection="column" gap="sm" paddingBottom="xs">
        <Box flexDirection="column">
          <Text wrap="wrap" maxLines={3}>
            “{row.passage}”
          </Text>
          <Text size="caption" dimColor>
            {row.caption}
          </Text>
        </Box>
        <Box flexDirection="column" gap="md">
          {/* No submitLabel: on desktop it draws a second submit button beside the field and
              turns plain Enter into a new line. Without it, Enter keeps and Shift+Enter is a new line. */}
          <Input
            key="why"
            rows={3}
            placeholder={PLACEHOLDER}
            value={draft}
            autoFocus
            onInput={(value: string) => void (draft = value)}
            onSubmit={(value: string) => void keepNow($, value)}
          />
          <Box flexDirection="row" flexWrap="wrap" alignItems="center" gap="sm">
            {busy ? null : (
              <Box flexDirection="row" gap="xs">
                <Button key="keep" variant="primary" onPress={() => void keepNow($, draft)}>
                  Keep
                </Button>
                <Button key="cancel" onPress={() => void cancel($)}>
                  Cancel
                </Button>
              </Box>
            )}
            {status ? (
              row.status === 'failed' ? (
                <Text size="caption" color="error" wrap="wrap">
                  {status}
                </Text>
              ) : (
                <Text size="caption" dimColor>
                  {status}
                </Text>
              )
            ) : null}
          </Box>
        </Box>
      </Box>
    )
  })
}
