export const FABLE = /fable|mythos/i
export const SESSION_MODEL_OK = /^(claude-)?(opus|sonnet|haiku)(-\d+)*(\[1m\])?$/i

export const VECTORS = {
  fable: ['claude-fable-5-2', 'fable', 'Fable', 'FABLE', 'claude-fable-5-2[1m]', 'Claude-FABLE-5-2', 'mythos', 'Mythos', 'claude-mythos-1', 'us.anthropic.claude-fable-5-2'],
  notFable: ['claude-opus-5-5', 'opus', 'sonnet', 'haiku', 'claude-sonnet-5-5[1m]', 'claude-haiku-5-5', 'default', ''],
  sessionModelAllowed: ['opus', 'Sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5[1m]', 'claude-opus-4-1-20250805'],
  sessionModelDenied: ['claude-fable-5-2', 'fable', 'Mythos', 'claude-mythos-1', 'default', 'best', 'opusplan', 'opus-fable', 'claude-opus-fable', 'gpt-5', ''],
}
