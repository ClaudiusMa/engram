// The one row above the chat box while a keep is open.
// open: the field and Keep/Cancel; keeping: the write is running (`slow` once it has
// taken 300 ms, when "Keeping…" replaces the buttons); failed: the write failed, the
// typed text stays and Keep retries; kept: one line for 2 s; missing: no Engram
// folder, only a message and Close.
export type KeepRow = {
  id: string
  passage: string
  messageId?: string
  rowKind?: string // the transcript row the app says the selection lies in: AssistantMessage, UserMessage, …
  caption: string
  status: 'open' | 'keeping' | 'failed' | 'kept' | 'missing'
  error?: string
  slow?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'co-thinking-box': { row: Shaped<KeepRow | null> }
  }
}
