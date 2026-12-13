export type UsageSnap = {

  ctx?: number

  fiveHour?: number

  sevenDay?: number

  cacheExpiresAt?: number
  cacheWarm: boolean

  at?: number
}

declare module 'claude-code' {
  interface PluginState {
    'usage-bar': { snap: UsageSnap; busy: boolean }
  }
}
