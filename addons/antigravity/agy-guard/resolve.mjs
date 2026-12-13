export async function resolve(spec, ctx, next) {
  if (spec === 'claude-code') return { url: 'data:text/javascript,export default {}', shortCircuit: true }
  try {
    return await next(spec, ctx)
  } catch (e) {
    if (spec.startsWith('.') && !spec.endsWith('.ts')) return next(`${spec}.ts`, ctx)
    throw e
  }
}
