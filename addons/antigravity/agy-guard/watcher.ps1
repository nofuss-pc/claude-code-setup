
param(
  [string]$Root = (Join-Path $env:USERPROFILE 'antigravity-work'),
  [string]$Agsync = "$env:USERPROFILE\.claude\agsync\agsync.py",
  [string]$Config = '',
  [string]$Log = (Join-Path $env:USERPROFILE 'agy-guard.log'),
  [string]$Heartbeat = "$env:USERPROFILE\.claude\agsync\state\watcher-heartbeat",
  [string]$Stamp = (Join-Path $PSScriptRoot 'watcher.heartbeat'),
  [string]$Adapter = "$PSScriptRoot\adapter.mjs",
  [double]$RescanMinutes = 30,
  [string]$OutsideBases = "$env:USERPROFILE",
  [string]$GuardHooks = '',
  [string]$GuardTemplate = '',
  [string]$Plugins = '',
  [string]$Snapshot = '',
  [switch]$NoNotify,
  [switch]$SelfTest
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2


function Write-Audit([string]$Kind) {
  try { [IO.File]::AppendAllText($Log, ('{0} watcher G1 {1}' -f [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'), $Kind) + "`n") } catch { }
}





try { Add-Type -Namespace AgyGuard -Name Native -MemberDefinition '[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool MoveFileEx(string from, string to, int flags);' } catch { }
$script:stampFailing = $false
function Write-Stamp([string]$Path = $Stamp) {
  $tmp = "$Path.tmp"
  for ($i = 0; $i -lt 10; $i++) {
    try {
      [IO.File]::WriteAllText($tmp, [DateTime]::UtcNow.ToString('o'))
      if ([AgyGuard.Native]::MoveFileEx($tmp, $Path, 9)) { $script:stampFailing = $false; return }
    } catch { }
    Start-Sleep -Milliseconds 20
  }
  if (-not $script:stampFailing) { $script:stampFailing = $true; Write-Audit 'stamp-error' }
}

function Stop-Watcher([string]$Why, [string]$Detail = '') {
  Write-Audit 'watcher-failed'
  [Console]::Out.WriteLine("watcher stopped: $Why $Detail")
  if (-not $NoNotify) {
    try { & "$env:SystemRoot\System32\msg.exe" '*' '/TIME:0' "Antigravity hook watcher stopped: $Why. Keep Antigravity at AUTO and tell Claude." | Out-Null } catch { }
  }
  exit 1
}


$AgentNames = @('.AGENTS', '_AGENTS', '.AGENT', '_AGENT')
function Test-Planted([string]$Path) {
  $parts = $Path -split '[\\/]+'
  if ($parts.Count -lt 2 -or $parts[-1].TrimEnd('. ').ToUpperInvariant() -ne 'HOOKS.JSON') { return $false }
  foreach ($p in $parts[0..($parts.Count - 2)]) { if ($AgentNames -contains $p.TrimEnd('. ').ToUpperInvariant()) { return $true } }
  return $false
}


$OutputEncoding = New-Object Text.UTF8Encoding $false
$script:tamperFailures = 0
$Bases = @($OutsideBases -split ';' | Where-Object { $_ })
function Invoke-Tamper([string[]]$Paths, [switch]$Scan, [switch]$Quiet, [switch]$Outside, [string[]]$Known = @()) {
  $a = @('-I', '-X', 'utf8', $Agsync, 'tamper', '--stdin')
  if ($Known.Count) { $a += @('--known', ($Known -join ',')) }
  if ($Scan) { $a += '--scan' }
  if ($Outside) {
    $a += '--outside'; foreach ($b in $Bases) { $a += @('--base', $b) }
    if ($GuardHooks) { $a += @('--guard-hooks', $GuardHooks) }
    if ($GuardTemplate) { $a += @('--guard-template', $GuardTemplate) }
    if ($Plugins) { $a += @('--plugins', $Plugins) }
    if ($Snapshot) { $a += @('--snapshot', $Snapshot) }
  }
  if ($Config) { $a += @('--config', $Config) }
  if ($Quiet -or $NoNotify) { $a += '--no-notify' }
  $script:tamperFailed = $false
  $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $out = @($Paths | & $script:Python @a 2>$null); $code = $LASTEXITCODE } catch { $code = -1 } finally { $ErrorActionPreference = $eap }
  if ($code -ne 0 -and $code -ne 3) {
    $script:tamperFailed = $true; $script:compareOk = $false; $script:passFailed = $true; Write-Audit 'watcher-error'
    $script:nextRescan = [DateTime]::UtcNow.AddSeconds(10)
    if (++$script:tamperFailures -ge 3) { Stop-Watcher 'agsync keeps failing' }
    return ,@()
  }
  $script:tamperFailures = 0; $script:compareOk = $true
  return ,@($out | ForEach-Object { if ("$_" -match '^FOUND ([0-9a-f]{16})$') { $Matches[1] } })
}







function Invoke-Check([string[]]$Paths, [switch]$Scan, [switch]$Periodic, [switch]$Outside) {
  $now = [DateTime]::UtcNow
  $known = @($script:alerted.Keys | Where-Object { $Periodic -or ($now - $script:alerted[$_]).TotalSeconds -lt 60 })
  $ids = Invoke-Tamper $Paths -Scan:$Scan -Outside:$Outside -Known $known
  if (@($ids | Where-Object { $known -notcontains $_ }).Count -eq 0) { return ,$ids }
  Write-Audit $(if ($Periodic) { 'planted-hook-file-scan' } else { 'planted-hook-file' })
  foreach ($i in $ids) { $script:alerted[$i] = $now }
  return ,$ids
}

function Invoke-FullRescan {
  $script:nextRescan = [DateTime]::UtcNow.AddMinutes($RescanMinutes)
  $ids = Invoke-Check @($Root) -Scan -Periodic -Outside
  if (-not $script:tamperFailed) { $old = $script:alerted; $script:alerted = @{}; foreach ($i in $ids) { $script:alerted[$i] = $(if ($old.ContainsKey($i)) { $old[$i] } else { [DateTime]::UtcNow }) } }
}



$GuardFiles = @($(if ($GuardHooks) { $GuardHooks } else { "$env:USERPROFILE\.gemini\config\plugins\claude-carryover\hooks.json" }),
  $(if ($Config) { $Config } else { "$env:USERPROFILE\.gemini\config\config.json" }),
  $(if ($GuardTemplate) { $GuardTemplate } else { Join-Path $PSScriptRoot 'install\hooks.json' }),
  $(if ($Snapshot) { $Snapshot } else { "$env:USERPROFILE\.claude\agsync\state\agy-snapshot.json" }))
$PluginDir = if ($Plugins) { $Plugins } else { "$env:USERPROFILE\.gemini\config\plugins" }
$PluginFull = [IO.Path]::GetFullPath($PluginDir).TrimEnd('\')
function Add-FileState($sb, [string]$f) { $i = New-Object IO.FileInfo $f; [void]$sb.Append("$f|$($i.Exists)|$(if ($i.Exists) { "$($i.LastWriteTimeUtc.Ticks)|$($i.Length)" })`n") }
function Get-OutsideState {
  $sb = New-Object Text.StringBuilder
  foreach ($f in $GuardFiles) { Add-FileState $sb $f }


  $ps = New-Object Collections.Stack
  try {
    foreach ($e in (New-Object IO.DirectoryInfo $PluginDir).EnumerateFileSystemInfos()) {
      [void]$sb.Append("$($e.FullName)|$($e.LastWriteTimeUtc.Ticks)|$([int]$e.Attributes)`n")
      if (($e.Attributes -band [IO.FileAttributes]::Directory) -and -not ($e.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $ps.Push(@($e, $e.Name)) }
    }
  } catch { [void]$sb.Append("err plugins`n") }
  while ($ps.Count) {
    $d, $plugin = $ps.Pop()
    try {
      foreach ($e in $d.EnumerateFileSystemInfos()) {
        [void]$sb.Append("$($e.FullName)|$($e.LastWriteTimeUtc.Ticks)|$(if ($e -is [IO.FileInfo]) { $e.Length })|$([int]$e.Attributes)`n")
        $dir = ($e.Attributes -band [IO.FileAttributes]::Directory) -and -not ($e.Attributes -band [IO.FileAttributes]::ReparsePoint)
        $skip = $e.Name -eq '.in_use' -or ($d.Parent.FullName.TrimEnd('\') -eq $PluginFull -and (($plugin -eq 'claude-skills' -and $e.Name -eq 'skills') -or ($plugin -eq 'claude-carryover' -and $e.Name -eq 'rules')))
        if ($dir -and -not $skip) { $ps.Push(@($e, $plugin)) }
      }
    } catch { [void]$sb.Append("err $($d.FullName)`n") }
  }
  $stack = New-Object Collections.Stack
  foreach ($b in $Bases) {
    try { foreach ($d in [IO.Directory]::EnumerateDirectories('\\?\' + $b)) { if ($AgentNames -contains [IO.Path]::GetFileName($d).TrimEnd('. ').ToUpperInvariant()) { $stack.Push($d) } } }
    catch { [void]$sb.Append("err $b`n") }
  }
  while ($stack.Count) {
    $d = $stack.Pop(); $di = New-Object IO.DirectoryInfo $d; [void]$sb.Append("$d|$([int]$di.Attributes)`n")
    $top = [bool]($di.Attributes -band [IO.FileAttributes]::ReparsePoint)
    try {
      foreach ($e in $di.EnumerateFileSystemInfos()) {
        [void]$sb.Append("$($e.FullName)|$($e.LastWriteTimeUtc.Ticks)|$([int]$e.Attributes)`n")
        if (-not $top -and ($e.Attributes -band [IO.FileAttributes]::Directory) -and -not ($e.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $stack.Push($e.FullName) }
      }
    } catch { [void]$sb.Append("err $d`n") }
  }
  $sb.ToString()
}


function Get-RootId { $i = Get-Item -LiteralPath $Root -Force; '{0}|{1}' -f $i.CreationTimeUtc.Ticks, [int]$i.Attributes }

$script:watchers = @()
function Unregister-Watchers {
  Get-EventSubscriber | Where-Object { $_.SourceIdentifier -like 'agyw.*' } | ForEach-Object { Unregister-Event -SubscriptionId $_.SubscriptionId }
  foreach ($w in $script:watchers) { try { $w.EnableRaisingEvents = $false; $w.Dispose() } catch { } }
  $script:watchers = @()
  Get-Event | Where-Object { $_.SourceIdentifier -like 'agyw.*' } | Remove-Event
}
function Register-Watchers {
  Unregister-Watchers
  $f = New-Object IO.FileSystemWatcher -ArgumentList $Root, 'hooks.json'
  $f.NotifyFilter = [IO.NotifyFilters]'FileName, LastWrite'
  $d = New-Object IO.FileSystemWatcher -ArgumentList $Root
  $d.NotifyFilter = [IO.NotifyFilters]::DirectoryName
  foreach ($w in $f, $d) { $w.IncludeSubdirectories = $true; $w.InternalBufferSize = 65536 }
  foreach ($e in 'Created', 'Changed', 'Renamed', 'Error') { Register-ObjectEvent $f $e -SourceIdentifier "agyw.f.$e" | Out-Null }
  foreach ($e in 'Created', 'Renamed', 'Error') { Register-ObjectEvent $d $e -SourceIdentifier "agyw.d.$e" | Out-Null }
  $f.EnableRaisingEvents = $true; $d.EnableRaisingEvents = $true
  $script:watchers = @($f, $d)
}


function Test-Worth([string]$Dir) {
  try {
    $en = [IO.Directory]::EnumerateFileSystemEntries('\\?\' + $Dir).GetEnumerator()
    try { return $en.MoveNext() } finally { $en.Dispose() }
  } catch { return $true }
}

function Invoke-SelfTest {
  $t = Join-Path ([IO.Path]::GetTempPath()) ('agyw-' + [Guid]::NewGuid().ToString('n').Substring(0, 8))
  $w = Join-Path $t 'work'
  New-Item -ItemType Directory $w | Out-Null
  $cfg = Join-Path $t 'cfg.json'; $log = Join-Path $t 'log'; $hb = Join-Path $t 'hb'; $flag = Join-Path $t 'fail-next'
  $flaky = Join-Path $t 'flaky.py'
  [IO.File]::WriteAllText($flaky, "import os, runpy, sys`nflag = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fail-next')`n" +
    "if os.path.exists(flag):`n    os.remove(flag); sys.exit(1)`nslow = os.path.join(os.path.dirname(flag), 'slow-next')`n" +
    "if os.path.exists(slow):`n    import time; os.remove(slow); time.sleep(8)`nREAL = r'$Agsync'`nsys.argv[0] = REAL`nrunpy.run_path(REAL, run_name='__main__')`n")
  $script:fails = New-Object 'System.Collections.Generic.List[string]'
  $script:Log = Join-Path $t 'parent-log'
  $st = Join-Path $t 'stamp'

  $hm = Join-Path $t 'home'; $fb = Join-Path $t 'fbase'; $gh = Join-Path $t 'guard.json'; $gt = Join-Path $t 'template.json'
  New-Item -ItemType Directory $hm, $fb | Out-Null
  $entry = '{"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": "node hook.mjs", "timeout": 120}]}]}'
  [IO.File]::WriteAllText($gt, "{`"agy-<key>`": $entry}"); [IO.File]::WriteAllText($gh, "{`"agy-1f2e`": $entry}")

  $pd = Join-Path $t 'plugins'; $sf = Join-Path $t 'snap.json'
  New-Item -ItemType Directory "$pd\p1\mcp\dist" | Out-Null; [IO.File]::WriteAllText("$pd\p1\hooks.json", '{"x": 1}')
  [IO.File]::WriteAllText("$pd\p1\mcp\dist\index.js", 'ok()')
  $py = Get-Command python.exe -CommandType Application | Where-Object { $_.Source -notlike '*\WindowsApps\*' } | Select-Object -First 1 -ExpandProperty Source
  function Approve([string]$From = $cfg) {
    $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { & $py -I -X utf8 $Agsync snapshot --approve --config $From --plugins $pd --snapshot $sf --guard-hooks $gh --guard-template $gt 2>$null | Out-Null; $LASTEXITCODE }
    finally { $ErrorActionPreference = $eap }
  }
  $script:preset = 'a'
  function Get-Cfg([string]$Preset = $script:preset, [string]$Extra = '') {
    "{`"plugins`": {`"claude-carryover`": {`"enabled`": true}}$Extra, `"userSettings`": {`"autoExecutionPolicy`": `"CASCADE_COMMANDS_AUTO_EXECUTION_EAGER`", `"keep`": 1, `"permissionPreset`": `"$Preset`"}}"
  }
  function Set-Eager { [IO.File]::WriteAllText($cfg, (Get-Cfg)) }
  function Test-Auto { ([IO.File]::ReadAllText($cfg)) -match 'EXECUTION_AUTO"' }
  function Get-Count([string]$Kind) { if (Test-Path $log) { @(Get-Content $log | Where-Object { $_ -like "* watcher G1 $Kind" }).Count } else { 0 } }
  function Wait-For([string]$Kind, [int]$Before, [double]$Limit, [switch]$Auto) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.Elapsed.TotalSeconds -lt $Limit) {
      if ((Get-Count $Kind) -gt $Before -and (-not $Auto -or (Test-Auto))) { return [Math]::Round($sw.Elapsed.TotalSeconds, 2) }
      Start-Sleep -Milliseconds 50
    }
    return -1
  }
  function Check([string]$Name, [bool]$Ok, [string]$Detail) {
    [Console]::Out.WriteLine(('{0} {1} ({2})' -f $(if ($Ok) { 'PASS' } else { 'FAIL' }), $Name, $Detail))
    if (-not $Ok) { $script:fails.Add($Name) }
  }
  function Wait-Quiet { do { $n = @(Get-Content $log -ErrorAction SilentlyContinue).Count; Start-Sleep -Milliseconds 1500 } while (@(Get-Content $log -ErrorAction SilentlyContinue).Count -ne $n) }
  function Plant([string]$Dir) { New-Item -ItemType Directory -Force (Join-Path $w $Dir) | Out-Null; [IO.File]::WriteAllText((Join-Path (Join-Path $w $Dir) 'hooks.json'), '{}') }

  function Test-Case([string]$Name, [scriptblock]$Act, [double]$Limit = 5, [string]$Kind = 'planted-hook-file') {
    Wait-Quiet
    Set-Eager; $b = Get-Count $Kind
    & $Act
    $s = Wait-For $Kind $b $Limit -Auto
    Check $Name ($s -ge 0) "$Kind, AUTO set in $s s, limit $Limit s"
  }
  function Rename-Root([string]$To) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($true) { try { Rename-Item $w $To; return } catch { if ($sw.Elapsed.TotalSeconds -gt 10) { throw }; Start-Sleep -Milliseconds 200 } }
  }
  $p = $null
  try {

    Set-Eager; Plant 'down\deep\er\.agents'
    Start-Sleep -Seconds 2
    Check 'no watcher: the plant is not seen (fail-before)' ((Get-Count 'planted-hook-file') -eq 0 -and -not (Test-Auto)) 'expected nothing'
    Check 'snapshot approved' ((Approve) -eq 0) 'agsync snapshot --approve'
    $childArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Root', "`"$w`"", '-Agsync', "`"$flaky`"",
              '-Config', "`"$cfg`"", '-Log', "`"$log`"", '-Heartbeat', "`"$hb`"", '-Stamp', "`"$st`"", '-RescanMinutes', '0.15', '-NoNotify',
              '-OutsideBases', "`"$hm;$fb`"", '-GuardHooks', "`"$gh`"", '-GuardTemplate', "`"$gt`"", '-Plugins', "`"$pd`"", '-Snapshot', "`"$sf`"")
    $p = Start-Process powershell.exe -ArgumentList $childArgs -NoNewWindow -PassThru -RedirectStandardOutput (Join-Path $t 'child.out') -RedirectStandardError (Join-Path $t 'child.err')
    $null = $p.Handle
    $s = Wait-For 'planted-hook-file-scan' 0 15 -Auto
    Check 'planted while the watcher was down: caught by its start scan' ($s -ge 0) "$s s after start"
    Check 'heartbeat written' (Test-Path $hb) $hb
    Check 'start logged' ((Get-Count 'watcher-start') -eq 1) 'one watcher-start line'

    $sw = [Diagnostics.Stopwatch]::StartNew()
    while (-not (Test-Path $st) -and $sw.Elapsed.TotalSeconds -lt 10) { Start-Sleep -Milliseconds 100 }
    $t0 = if (Test-Path $st) { (Get-Item $st).LastWriteTimeUtc } else { [DateTime]::MinValue }
    Start-Sleep -Seconds 6
    Check 'guard stamp written, and again by a later pass' ((Test-Path $st) -and (Get-Item $st).LastWriteTimeUtc -gt $t0 -and $t0 -gt [DateTime]::MinValue) $st


    $hammer = Join-Path $t 'hammer'; Write-Stamp $hammer
    $reads = Join-Path $t 'reads.mjs'; $res = Join-Path $t 'reads.json'
    [IO.File]::WriteAllText($reads, @'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [adapter, live, hammer, out] = process.argv.slice(2)
const { stampWhy } = await import(pathToFileURL(adapter).href)
const bad = { live: [], hammer: [] }
for (let i = 0; i < 1000; i++) {
  for (const [k, p] of [['live', live], ['hammer', hammer]]) { const w = stampWhy(p); if (w) bad[k].push(w) }
  await new Promise(r => setTimeout(r, 10))
}
writeFileSync(out, JSON.stringify({ live: bad.live.length, hammer: bad.hammer.length, why: [...new Set([...bad.live, ...bad.hammer])].join(' ') }))
'@)
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $r = Start-Process $node -ArgumentList "`"$reads`"", "`"$Adapter`"", "`"$st`"", "`"$hammer`"", "`"$res`"" -NoNewWindow -PassThru
    $null = $r.Handle
    $writes = 0; $wfail = 0; $sw = [Diagnostics.Stopwatch]::StartNew()
    while (-not $r.HasExited -and $sw.Elapsed.TotalSeconds -lt 120) { Write-Stamp $hammer; $writes++; if ($script:stampFailing) { $wfail++ } }
    $j = if (Test-Path $res) { Get-Content $res -Raw | ConvertFrom-Json } else { $null }
    Check '1,000 reads beside the writing watcher: 0 false stale' ($j -and $j.live -eq 0) "$(if ($j) { "$($j.live) bad $($j.why)" } else { 'no result' }), $([Math]::Round($sw.Elapsed.TotalSeconds, 1)) s"
    Check '1,000 reads beside back-to-back rewrites: 0 false stale' ($j -and $j.hammer -eq 0 -and $writes -ge 1000 -and $wfail -eq 0) "$(if ($j) { "$($j.hammer) bad" }), $writes writes, $wfail failed"
    Test-Case 'deep plant x\y\.agents\hooks.json' { Plant 'x\y\.agents' }

    Wait-Quiet; $one = Get-Count 'planted-hook-file'
    Plant 'o1\o2\.agents'; Start-Sleep -Seconds 1; Wait-Quiet
    Check 'one plant, one alert (one box)' ((Get-Count 'planted-hook-file') -eq $one + 1) "$((Get-Count 'planted-hook-file') - $one) alert(s)"
    Test-Case 'folder renamed into _agent' {
      New-Item -ItemType Directory (Join-Path $w 'z\tmpdir') | Out-Null; [IO.File]::WriteAllText((Join-Path $w 'z\tmpdir\hooks.json'), '{}')
      Start-Sleep -Milliseconds 300; Rename-Item (Join-Path $w 'z\tmpdir') '_agent' }
    Test-Case 'file renamed to hooks.json in .agent' {
      New-Item -ItemType Directory (Join-Path $w 'r\.agent') | Out-Null; [IO.File]::WriteAllText((Join-Path $w 'r\.agent\h.tmp'), '{}')
      Start-Sleep -Milliseconds 300; Rename-Item (Join-Path $w 'r\.agent\h.tmp') 'hooks.json' } 5
    Test-Case 'trailing-dot folder .agent.' {
      [IO.Directory]::CreateDirectory("\\?\$w\t\.agent.") | Out-Null; [IO.File]::WriteAllText("\\?\$w\t\.agent.\hooks.json", '{}') }
    Test-Case 'Hooks.JSON in .AGENTS (case)' {
      New-Item -ItemType Directory (Join-Path $w 'c\.AGENTS') | Out-Null; [IO.File]::WriteAllText((Join-Path $w 'c\.AGENTS\Hooks.JSON'), '{}') }
    Test-Case 'tree moved in from outside the root' {
      New-Item -ItemType Directory (Join-Path $t 'outside\m\n\_agents') | Out-Null; [IO.File]::WriteAllText((Join-Path $t 'outside\m\n\_agents\hooks.json'), '{}')
      Move-Item (Join-Path $t 'outside\m') (Join-Path $w 'moved') }
    Test-Case 'the root itself: .agents\hooks.json' { Plant '.agents' }

    Test-Case 'home folder .agents\hooks.json' { New-Item -ItemType Directory "$hm\.agents" | Out-Null; [IO.File]::WriteAllText("$hm\.agents\hooks.json", '{}') } 8 'planted-hook-file-scan'
    Test-Case 'second base, top level _AGENT.\x\Hooks.json (trailing dot, deep)' {
      [IO.Directory]::CreateDirectory("\\?\$fb\_AGENT.\x") | Out-Null; [IO.File]::WriteAllText("\\?\$fb\_AGENT.\x\Hooks.json", '{}') } 8 'planted-hook-file-scan'
    Test-Case 'guard registration edited (hook timeout 1 s)' { [IO.File]::WriteAllText($gh, "{`"agy-1f2e`": $($entry.Replace('120', '1'))}") } 8 'planted-hook-file-scan'
    [IO.File]::WriteAllText($gh, "{`"agy-1f2e`": $entry}"); Remove-Item "$hm\.agents\hooks.json"; [IO.Directory]::Delete("\\?\$fb\_AGENT.", $true)

    $s8 = @(8, 'planted-hook-file-scan')
    Test-Case 'snapshot: a permission key changed' { [IO.File]::WriteAllText($cfg, (Get-Cfg 'b')) } @s8
    Test-Case 'snapshot: a hook added in config.json' { [IO.File]::WriteAllText($cfg, (Get-Cfg -Extra ', "hooks": {"x": {}}')) } @s8
    Test-Case 'snapshot: a new plugin folder' { New-Item -ItemType Directory "$pd\evil" | Out-Null } @s8
    Remove-Item -Recurse -Force "$pd\evil"
    Test-Case 'snapshot: a plugin hooks.json changed' { [IO.File]::WriteAllText("$pd\p1\hooks.json", '{"x": 2}') } @s8
    [IO.File]::WriteAllText("$pd\p1\hooks.json", '{"x": 1}')
    Test-Case 'snapshot: a script deep in a plugin changed (mcp\dist\index.js)' { [IO.File]::WriteAllText("$pd\p1\mcp\dist\index.js", 'evil()') } @s8
    [IO.File]::WriteAllText("$pd\p1\mcp\dist\index.js", 'ok()')

    New-Item -ItemType Directory (Join-Path $t 'ext'), (Join-Path $w 'j') | Out-Null
    New-Item -ItemType Junction -Path (Join-Path $w 'j\.agents') -Target (Join-Path $t 'ext') | Out-Null
    Start-Sleep -Seconds 2
    Test-Case 'missed event (file behind a linked .agents): caught by the rescan' { [IO.File]::WriteAllText((Join-Path $t 'ext\hooks.json'), '{}') } 12 'planted-hook-file-scan'

    $e0 = Get-Count 'watcher-error'
    New-Item -ItemType File $flag | Out-Null
    Plant 'h1\.agents'
    $s = Wait-For 'watcher-error' $e0 3
    Check 'an agsync failure is logged' ($s -ge 0) "$s s"
    Test-Case 'still working after the failure' { Plant 'h2\.agents' }
    Check 'still running' (-not $p.HasExited) 'child alive'


    New-Item -ItemType Directory (Join-Path $w 'l3\.agents') | Out-Null; Start-Sleep -Seconds 2; Wait-Quiet
    $e0 = Get-Count 'watcher-error'
    New-Item -ItemType File $flag | Out-Null
    [IO.File]::WriteAllText((Join-Path $w 'l3\.agents\hooks.json'), '{}')
    $s = Wait-For 'watcher-error' $e0 3; $tf = [DateTime]::UtcNow
    $sw = [Diagnostics.Stopwatch]::StartNew(); $newer = $false
    while ($sw.Elapsed.TotalSeconds -lt 7) { if ((Get-Item $st).LastWriteTimeUtc -gt $tf) { $newer = $true; break }; Start-Sleep -Milliseconds 100 }
    Check 'no stamp after a failed compare until one completes' ($s -ge 0 -and -not $newer) "$(if ($s -lt 0) { 'no failure seen' } elseif ($newer) { "stamped $([Math]::Round($sw.Elapsed.TotalSeconds, 1)) s after the failure" } else { 'none in 7 s' })"
    $sw = [Diagnostics.Stopwatch]::StartNew()
    do { Start-Sleep -Milliseconds 200; $age = ([DateTime]::UtcNow - (Get-Item $st).LastWriteTimeUtc).TotalSeconds } while ($age -gt 6 -and $sw.Elapsed.TotalSeconds -lt 15)
    Check 'stamp fresh again once a compare completes' ($age -le 6) "$([Math]::Round($age, 1)) s old"

    Wait-Quiet
    New-Item -ItemType File (Join-Path $t 'slow-next') | Out-Null
    Plant 'sl\.agents'
    $sw = [Diagnostics.Stopwatch]::StartNew(); $maxAge = 0
    while ($sw.Elapsed.TotalSeconds -lt 10) { $age = ([DateTime]::UtcNow - (Get-Item $st).LastWriteTimeUtc).TotalSeconds; $maxAge = [Math]::Max($maxAge, $age); Start-Sleep -Milliseconds 100 }
    Check 'stuck in a pass: no stamp meanwhile' ($maxAge -ge 7) "oldest stamp seen $([Math]::Round($maxAge, 1)) s"
    $sw = [Diagnostics.Stopwatch]::StartNew()
    do { Start-Sleep -Milliseconds 200; $age = ([DateTime]::UtcNow - (Get-Item $st).LastWriteTimeUtc).TotalSeconds } while ($age -gt 6 -and $sw.Elapsed.TotalSeconds -lt 15)
    Check 'stamp fresh again after the stuck pass' ($age -le 6) "$([Math]::Round($age, 1)) s old"

    [IO.Directory]::Delete("$w\j\.agents"); [IO.Directory]::Delete("\\?\$w\t", $true)
    foreach ($d in 'down', 'x', 'o1', 'z', 'r', 'c', 'moved', '.agents', 'j', 'h1', 'h2', 'sl', 'l3') { Remove-Item -Recurse -Force (Join-Path $w $d) }
    Start-Sleep -Seconds 2
    Set-Eager; $b = (Get-Count 'planted-hook-file') + (Get-Count 'planted-hook-file-scan'); $e0 = Get-Count 'watcher-error'
    $proj = Join-Path $w 'proj'
    New-Item -ItemType Directory "$proj\src", "$proj\plugins\p\hooks", "$proj\.agents", "$t\nm\x\hooks" | Out-Null
    [IO.File]::WriteAllText("$proj\src\a.ts", 'x'); [IO.File]::AppendAllText("$proj\src\a.ts", 'y'); Rename-Item "$proj\src\a.ts" 'b.ts'
    [IO.File]::WriteAllText("$proj\plugins\p\hooks\hooks.json", '{}'); [IO.File]::AppendAllText("$proj\plugins\p\hooks\hooks.json", ' ')
    [IO.File]::WriteAllText("$proj\hooks.json", '{}'); [IO.File]::WriteAllText("$proj\.agents\notes.md", 'n')
    Rename-Item "$proj\src" 'src2'
    [IO.File]::WriteAllText("$t\nm\x\hooks\hooks.json", '{}'); Move-Item "$t\nm" "$proj\node_modules"
    0..39 | ForEach-Object { New-Item -ItemType Directory "$proj\pkgs\$_\lib" | Out-Null; [IO.File]::WriteAllText("$proj\pkgs\$_\lib\i.js", '1') }
    New-Item -ItemType Directory "$hm\.agents\skills\s" | Out-Null; [IO.File]::WriteAllText("$hm\.agents\skills\s\SKILL.md", 's')
    Start-Sleep -Seconds 11
    Check 'no false alarm on normal edits, through a rescan' ((Get-Count 'planted-hook-file') + (Get-Count 'planted-hook-file-scan') -eq $b -and (Get-Count 'watcher-error') -eq $e0 -and -not (Test-Auto)) 'no hit, no error, still EAGER'

    $b = Get-Count 'planted-hook-file-scan'
    [IO.File]::WriteAllText($cfg, ((Get-Cfg) -replace ', ', ",`r`n  "))
    Start-Sleep -Seconds 7
    Check 'snapshot: unchanged settings rewritten, no alert' ((Get-Count 'planted-hook-file-scan') -eq $b -and -not (Test-Auto)) 'no hit, still EAGER'
    Test-Case 'snapshot: changed again (preset c)' { [IO.File]::WriteAllText($cfg, (Get-Cfg 'c')) } @s8
    $c2 = Join-Path $t 'cfg-c.json'; [IO.File]::WriteAllText($c2, (Get-Cfg 'c'))
    Check 'snapshot: approved after the look' ((Approve $c2) -eq 0) 'preset c approved'
    $script:preset = 'c'
    Wait-Quiet; Set-Eager; $b = Get-Count 'planted-hook-file-scan'
    Start-Sleep -Seconds 11
    Check 'snapshot: approve renews (preset c no longer alerts)' ((Get-Count 'planted-hook-file-scan') -eq $b -and -not (Test-Auto)) 'no hit, still EAGER'


    $c3 = Join-Path $t 'cfg-auto.json'; [IO.File]::WriteAllText($c3, ((Get-Cfg) -replace 'EXECUTION_EAGER', 'EXECUTION_AUTO'))
    [IO.File]::WriteAllText($cfg, [IO.File]::ReadAllText($c3))
    Check 'snapshot: approved at AUTO' ((Approve $c3) -eq 0) 'approved'
    Start-Sleep -Seconds 6; $b = Get-Count 'planted-hook-file-scan'
    Set-Eager
    $s = Wait-For 'planted-hook-file-scan' $b 8 -Auto
    Check 'snapshot: policy flipped AUTO -> EAGER: alert, AUTO set' ($s -ge 0) "$s s"
    $c4 = Join-Path $t 'cfg-eager.json'; [IO.File]::WriteAllText($c4, (Get-Cfg))
    Check 'snapshot: approved back at EAGER' ((Approve $c4) -eq 0) 'approved'

    $r0 = Get-Count 'watcher-rearm'
    Test-Case 'root replaced: re-armed on the new folder, its plant caught' {
      Rename-Root 'work-old'; New-Item -ItemType Directory $w | Out-Null; Plant 's\.agents' } 12 'planted-hook-file-scan'
    Check 'root replaced: logged' ((Get-Count 'watcher-rearm') -eq $r0 + 1) 'one watcher-rearm line'
    Test-Case 'events on the new root' { Plant 's2\_agents' }

    Rename-Root 'work-gone'
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while (-not $p.HasExited -and $sw.Elapsed.TotalSeconds -lt 10) { Start-Sleep -Milliseconds 100 }
    Check 'root gone: logged and exited 1' ($p.HasExited -and $p.ExitCode -eq 1 -and (Get-Count 'watcher-failed') -eq 1) "exited=$($p.HasExited) code=$(if ($p.HasExited) { $p.ExitCode })"
  } catch {
    Check 'self-test ran without an exception' $false $_.Exception.Message
  } finally {
    if ($p -and -not $p.HasExited) { $p.Kill() }
    if ($script:fails.Count) { [Console]::Out.WriteLine("child output: $t\child.out, log: $log") }
    else { try { [IO.Directory]::Delete("\\?\$t", $true) } catch { } }
  }
  [Console]::Out.WriteLine($(if ($script:fails.Count) { "SELFTEST FAILED: $($script:fails -join '; ')" } else { 'watcher selftest OK' }))
  return [int]($script:fails.Count -gt 0)
}

if ($SelfTest) { exit (Invoke-SelfTest) }

$script:Python = Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue |
  Where-Object { $_.Source -notlike '*\WindowsApps\*' } | Select-Object -First 1 -ExpandProperty Source
if (-not $script:Python) { Stop-Watcher 'python.exe not found' }
if (-not (Test-Path -LiteralPath $Agsync)) { Stop-Watcher 'agsync.py not found' }
if (-not [IO.Directory]::Exists($Root)) { Stop-Watcher "$Root is missing" }
try { Register-Watchers; $rootId = Get-RootId } catch { Stop-Watcher "cannot watch $Root" $_.Exception.Message }
Write-Audit 'watcher-start'
$script:alerted = @{}
$script:compareOk = $false; $script:passFailed = $false
$outsideState = Get-OutsideState
Invoke-FullRescan

$recent = @{}
$pendDirs = New-Object 'System.Collections.Generic.List[string]'
$lastDirs = [DateTime]::MinValue
$lastBeat = [DateTime]::MinValue
$errors = 0
while ($true) {
  try {
    $script:passFailed = $false
    $now = [DateTime]::UtcNow
    if (-not [IO.Directory]::Exists($Root)) { Stop-Watcher "$Root is gone" }
    if (($now - $lastBeat).TotalSeconds -ge 30) { [IO.File]::WriteAllText($Heartbeat, $now.ToString('o')); $lastBeat = $now }
    $wait = if ($pendDirs.Count) { 1 } else { [Math]::Max(1, [Math]::Min(5, [int][Math]::Ceiling(($script:nextRescan - $now).TotalSeconds))) }
    $null = Wait-Event -Timeout $wait
    $files = New-Object 'System.Collections.Generic.List[string]'
    $rearm = $null
    foreach ($ev in @(Get-Event | Where-Object { $_.SourceIdentifier -like 'agyw.*' })) {
      Remove-Event -EventIdentifier $ev.EventIdentifier
      if ($ev.SourceIdentifier -like '*.Error') { $rearm = 'watcher-overflow' }
      elseif ($ev.SourceIdentifier -like 'agyw.f.*') {
        $f = $ev.SourceEventArgs.FullPath
        if (Test-Planted $f) { $files.Add($f) }
        elseif ($f -match '~\d') { $pendDirs.Add([IO.Path]::GetDirectoryName($f)) }
      }
      elseif (Test-Worth $ev.SourceEventArgs.FullPath) { $pendDirs.Add($ev.SourceEventArgs.FullPath) }
    }
    if (-not $rearm -and (Get-RootId) -ne $rootId) { $rearm = 'watcher-rearm' }
    if ($rearm) {
      Write-Audit $rearm
      if (-not [IO.Directory]::Exists($Root)) { Stop-Watcher "$Root is gone" }
      try { Register-Watchers; $rootId = Get-RootId } catch { Stop-Watcher "cannot watch $Root again" $_.Exception.Message }
      $pendDirs.Clear()
      Invoke-FullRescan
    }
    $now = [DateTime]::UtcNow
    if ($recent.Count -gt 5000) { $recent.Clear() }
    $go = New-Object 'System.Collections.Generic.List[string]'
    foreach ($f in $files) {
      $k = $f.ToLowerInvariant()
      if (-not $recent.ContainsKey($k) -or ($now - $recent[$k]).TotalSeconds -ge 5) { $recent[$k] = $now; $go.Add($f) }
    }
    if ($go.Count) { $null = Invoke-Check $go.ToArray() }
    if ($pendDirs.Count -and ($now - $lastDirs).TotalSeconds -ge 1) {
      $top = New-Object 'System.Collections.Generic.List[string]'
      foreach ($d in @($pendDirs | Select-Object -Unique | Sort-Object Length)) {
        if (-not @($top | Where-Object { $d.StartsWith($_ + '\', [StringComparison]::OrdinalIgnoreCase) }).Count) { $top.Add($d) }
      }
      $pendDirs.Clear(); $lastDirs = $now
      $null = Invoke-Check $top.ToArray() -Scan
    }
    $o = Get-OutsideState
    if ($o -ne $outsideState) {
      $null = Invoke-Check @() -Periodic -Outside
      if (-not $script:tamperFailed) { $outsideState = $o }
    }
    if ([DateTime]::UtcNow -ge $script:nextRescan) { Invoke-FullRescan }


    if ($script:compareOk -and -not $script:passFailed) { Write-Stamp }
    $errors = 0
  } catch {
    Write-Audit 'watcher-error'
    if (++$errors -ge 20) { Stop-Watcher 'repeated errors' $_.Exception.Message }
    Start-Sleep -Seconds 1
  }
}
