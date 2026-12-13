export type FullAutoVariant = 'unset' | 'off' | 'chief' | 'orchestrator' | 'worker'

export type FullAutoStatus = {
  session: string
  project: string

  firstPrompt: string

  title?: string
  local?: string

  titleAt?: string

  permissionMode?: string

  role?: 'checkin' | 'guide'
  updated: string

  inFlight: { tool: string; since: string } | null
  last: { tool: string; at: string } | null

  plan: unknown

  planUpdates: unknown[]

  answer?: string

  guide?: 'needs-you' | 'done'

  asks?: string

  pause?: { id: string; reason: string; asked?: string; saved?: string; confirmed?: string }
}

export type FullAutoJobs = Record<string, string>

declare module 'claude-code' {
  interface PluginState {
    'full-auto': { tools: boolean; seen: string; status: FullAutoStatus; moved: string; jobs: FullAutoJobs; notes: string[]; paused: string; pushed: number; closed: string[] }
  }
}
