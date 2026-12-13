export type SessionRelayEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type SessionRelayLeg = {
  model?: string
  effort?: SessionRelayEffort

  viaHandoff?: true
  base?: { model: string; effort?: SessionRelayEffort | number }
}

declare module 'claude-code' {
  interface PluginState {
    'session-relay': { leg: SessionRelayLeg; mode: string }
  }
}
