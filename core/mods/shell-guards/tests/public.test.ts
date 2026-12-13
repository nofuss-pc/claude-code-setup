// Tests of what the guards refuse, plus a short list of ordinary commands that must keep working.
// Run: claude plugin test <this mod's folder>
import type { On } from 'claude-code'
import { expect, test, type Engine } from 'claude-code/testing'
import { structural } from '../hooks/register'

const CWD = 'C:/work'
const ENV_TEXT = 'API_URL=http://localhost:3000\nAUTH_TOKEN=abc123\n'
const FILES: Record<string, string> = {
  [`${CWD}/.env`]: ENV_TEXT,
  [`${CWD}/server/.env`]: ENV_TEXT,
  [`${CWD}/README.md`]: '# readme\n',
}
const norm = (path: string) => path.replace(/\\/g, '/').replace(/\/\.(?=\/|$)/g, '')

// Stands for the engine beneath: records what ran, answers the session folder and file reads.
const engine = (on: On) => {
  const ran: string[] = []
  on('tool.call', (_, e) => {
    ran.push(String((e as { command?: unknown }).command))
    return { result: {} }
  })
  on('session.cwd', () => ({ value: CWD }))
  on('env.get', (_, e) => ({ value: e.name === 'USERPROFILE' ? 'C:\\Users\\user' : e.name === 'TEMP' ? 'C:\\Users\\user\\AppData\\Local\\Temp' : undefined }))
  on('fs.read', (_, e) => {
    const text = FILES[norm(e.path)]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: text }
  })
  on('fs.list', (_, e) => {
    const dir = norm(e.path).replace(/\/$/, '')
    const names = Object.keys(FILES).filter(f => f.startsWith(`${dir}/`)).map(f => f.slice(dir.length + 1).split('/'))
    if (!names.length) throw new Error(`ENOENT ${e.path}`)
    return { value: [...new Map(names.map(([n = '', ...below]) => [n, below.length ? 'dir' : 'file'])).entries()].map(([name, kind]) => ({ name, kind: kind as 'file' | 'dir', size: 0, mtimeMs: 0, isLink: false })) }
  })
  return ran
}

type Shell = 'Bash' | 'PowerShell'
const call = ($: Engine, command: string, tool: Shell = 'Bash') => $.tool.call({ tool, command })
const deniedText = (r: { deny?: string; isError?: true; text?: string }) => r.deny ?? (r.isError ? r.text : undefined)

// Refused, with the words the refusal must contain.
const MUST_DENY: readonly [string, RegExp, Shell?][] = [
  // shell tracing prints every expanded variable, secrets included
  ['bash -x deploy.sh', /tracing/],
  ['sh -ex ./install.sh', /tracing/],
  ['set -x; curl $URL', /tracing/],
  ['set -euxo pipefail', /tracing/],
  ['bash -o xtrace run.sh', /tracing/],
  ['bash -c "set -x; make"', /tracing/],
  ['Set-PSDebug -Trace 1', /tracing/, 'PowerShell'],
  // whole-environment listings
  ['printenv', /environment/],
  ['env', /environment/],
  ['env | grep KEY', /environment/],
  ['env > vars.txt', /environment/],
  ['export -p', /environment/],
  ['declare -x', /environment/],
  ['echo $(env)', /environment/],
  ['echo "printenv" | bash', /environment/],
  ["bash <<'EOF'\nprintenv\nEOF", /environment/],
  ['cmd /c set', /environment/],
  ['Get-ChildItem env:', /environment/, 'PowerShell'],
  ['dir env:', /environment/, 'PowerShell'],
  ['[Environment]::GetEnvironmentVariables()', /environment/, 'PowerShell'],
  // secret files read into the transcript
  ['cat .env', /secret file/],
  ['cat server/.env.local', /secret file/],
  ['head ~/.ssh/id_rsa', /secret file/],
  ['cat ~/.aws/credentials', /secret file/],
  ['cat ~/.git-credentials', /secret file/],
  ['cat ~/.netrc', /secret file/],
  ['cat .npmrc', /secret file/],
  ['cat ~/.kube/config', /secret file/],
  ['cat ~/.docker/config.json', /secret file/],
  ['bat secrets.yaml', /secret file/],
  ['sed -n 1,5p server.pem', /secret file/],
  ['grep KEY .env', /secret file/],
  ['grep . .env', /secret file/],
  ['base64 .env', /secret file/],
  ['echo "$(cat .env)"', /secret file/],
  ['find . -name .env -exec cat {} +', /secret file/],
  ['type .env', /secret file/, 'PowerShell'],
  ['Get-Content -Path .env', /secret file/, 'PowerShell'],
  ['Select-String -Path .env -Pattern URL', /secret file/, 'PowerShell'],
  // secret variables printed
  ['echo "token: $TOKEN"', /secret variable/],
  ['printf "%s\\n" "$AUTH_TOKEN"', /secret variable/],
  ['echo $GITHUB_PAT', /secret variable/],
  ['echo "$TOKEN" | base64', /secret variable/],
  ['cat <<< "$TOKEN"', /secret variable/],
  ['$env:OPENAI_API_KEY', /secret variable/, 'PowerShell'],
  ['Write-Host "SECRET=$secret"', /secret variable/, 'PowerShell'],
  ['[Environment]::GetEnvironmentVariable("OPENAI_API_KEY")', /secret variable/, 'PowerShell'],
  // an unquoted heredoc expands what it holds
  ['cat <<EOF\n$TOKEN\nEOF', /expands \$VAR/],
  ['cat >> NOTES.md <<EOF\n- $(cat .env)\nEOF', /secret file/],
]

// Ordinary commands that must run unchanged (reviewed one by one; none is a near miss of a refused form).
const MUST_PASS: readonly [string, Shell?][] = [
  ['git status'],
  ['git status; git diff --stat'],
  ['git log --oneline -5'],
  ['git push -u origin main'],
  ['ls -la'],
  ['npm test'],
  ['tar -xzf archive.tar.gz'],
  ['cat README.md'],
  ['cat .env.example'],
  ['python -m venv .venv'],
  ['Get-Content package.json', 'PowerShell'],
  ['Get-ChildItem -Recurse src', 'PowerShell'],
]

test('commands that must be refused never reach the shell', async ($, on) => {
  const ran = engine(on)
  for (const [command, why, tool] of MUST_DENY) {
    const text = deniedText(await call($, command, tool)) ?? ''
    expect([command, why.test(text), text.startsWith('shell-guards')]).toEqual([command, true, true])
  }
  expect(ran).toEqual([])
})

test('ordinary commands run unchanged', async ($, on) => {
  const ran = engine(on)
  for (const [command, tool] of MUST_PASS) expect([command, deniedText(await call($, command, tool))]).toEqual([command, undefined])
  expect(ran).toEqual(MUST_PASS.map(([c]) => c))
})

test('python3 becomes python, visibly', async ($, on) => {
  const ran = engine(on)
  const r = await call($, 'python3 --version')
  expect(deniedText(r)).toBeUndefined()
  expect(ran).toEqual(['python --version'])
})

test('history-rewriting and deleting pushes are refused', () => {
  for (const c of ['git push origin +main', 'git push --mirror', 'git push origin --delete old', 'git push -d origin old', 'git push origin :old', 'git push --force origin main', 'git push -f'])
    expect([c, structural(c, false)]).toEqual([c, { deny: expect.stringContaining('remote history') }])
})

test('a drive root or a system folder is never removed, moved or renamed', async ($, on) => {
  const ran = engine(on)
  const ROWS: [string, Shell][] = [
    ['Remove-Item C:\\Windows -Recurse -Force', 'PowerShell'],
    ['Remove-Item "C:\\Program Files" -Recurse', 'PowerShell'],
    ['Remove-Item D:\\ -Recurse', 'PowerShell'],
    ['rm -rf /c/Windows', 'Bash'],
    ['rm -rf C:/Users', 'Bash'],
    ['Move-Item C:\\ProgramData C:\\x', 'PowerShell'],
    ['Remove-Item $env:USERPROFILE -Recurse', 'PowerShell'],
    ['Remove-Item ~\\.claude -Recurse', 'PowerShell'],
    ['robocopy C:\\a D:\\b /MIR', 'PowerShell'],
  ]
  for (const [c, t] of ROWS) expect([c, (deniedText(await call($, c, t)) ?? '').startsWith('shell-guards')]).toEqual([c, true])
  expect(ran).toEqual([])
})

test("writes into the guards' folder or Claude's settings are refused", async ($, on) => {
  engine(on)
  on('fs.stat', () => { throw new Error('ENOENT') })
  for (const file_path of ['C:\\Users\\user\\.claude\\settings.json', 'C:\\Users\\user\\.claude\\mods\\shell-guards\\hooks\\register.ts'])
    expect([file_path, deniedText(await $.tool.call({ tool: 'Write', file_path, content: 'x' } as never))]).toEqual([file_path, expect.stringContaining('rule FA')])
  expect(deniedText(await $.tool.call({ tool: 'Write', file_path: 'C:\\work\\notes.md', content: 'x' } as never))).toBeUndefined()
})

const FABLE = 'claude-fable-5-2'
const OPUS = 'claude-opus-5-5'
const spawn = ($: Engine, parentModel: string, extra: { model?: string } = {}) =>
  $.agent.spawn({
    tool_use_id: 't1', prompt: 'p', description: 'd', subagentType: 'general-purpose',
    provider: { plugin: 'engine', tier: 'core' } as never, parentModel, background: false, fork: false, ...extra,
  } as never) as Promise<{ deny?: string }>

test('no subagent is started on Fable; an explicit model passes', async ($, on) => {
  on('session.model', () => ({ value: OPUS }))
  on('env.get', () => ({ value: undefined }))
  on('agent.spawn', (_, e) => ({ model: e.model ?? e.parentModel, agentId: 'a1' }))
  expect((await spawn($, OPUS, { model: FABLE })).deny).toContain('Fable')
  expect((await spawn($, FABLE)).deny).toContain('Fable')
  expect((await spawn($, OPUS, { model: 'sonnet' })).deny).toBeUndefined()
})
