# claude-code-setup installer. Windows PowerShell 5.1 or PowerShell 7.
#
#   powershell -ExecutionPolicy Bypass -File setup.ps1                                   # audit only: what this PC has, what each component would change
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Components shell-guards -DryRun  # print every change, change nothing
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Components shell-guards,session-relay   # install those (backs up first)
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Components core                  # every Core component
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Rollback claude-code-setup-20260101-120000   # undo one run
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -SelfTest                         # check this script in a temp folder
#
# -Dest <folder> works on another folder instead of ~/.claude (for testing).
#
# What it changes, and only for the components you name: the marked block in <Dest>\CLAUDE.md (claude-md) and the
# folder <Dest>\mods\<name> (every other component). It never writes settings.json, never edits a permissions or
# autoMode block, never sets an environment variable, and registers no scheduled task, service or MCP server. Where a
# setting is needed (CLAUDE_CODE_PLUGIN_DIRS, so Claude Code loads the mods folder), it prints a paste guide for you.
# Nothing is downloaded and nothing is sent anywhere.
param(
    [string[]]$Components = @(),
    [string[]]$AddOns = @(),
    [switch]$DryRun,
    [switch]$SelfTest,
    [string]$Rollback = '',
    [switch]$ReplaceEditedBlock,
    [string]$Dest = (Join-Path $HOME '.claude')
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$Root = $PSScriptRoot
$BEGIN = '<!-- claude-code-setup:begin -->'
$END = '<!-- claude-code-setup:end -->'
$ENV_NAME = 'CLAUDE_CODE_PLUGIN_DIRS'
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$BackupPrefix = 'claude-code-setup-'

# Core components: name -> source folder (relative to this script). claude-md is the CLAUDE.md block.
$Core = [ordered]@{
    'claude-md'     = 'core\claude-md'
    'shell-guards'  = 'core\mods\shell-guards'
    'session-relay' = 'core\mods\session-relay'
    'usage-bar'     = 'core\mods\usage-bar'
    'full-auto'     = 'core\plugins\full-auto'
    'fleet-win'     = 'core\plugins\fleet-win'
}
# Add-ons ship separately in addons\ and install only when named; none is in this version yet.
$AddOnNames = @()

function Write-Item([string]$state, [string]$item, [string]$detail = '') {
    $color = 'Gray'
    if ($state -eq 'changed' -or $state -eq 'would change' -or $state -eq 'restored') { $color = 'Yellow' }
    if ($state -eq 'ERROR') { $color = 'Red' }
    $line = '{0,-13} {1}' -f $state, $item
    if ($detail) { $line += "  ($detail)" }
    Write-Host $line -ForegroundColor $color
}
function Read-Text([string]$path) {
    if (Test-Path -LiteralPath $path) { return [IO.File]::ReadAllText($path) }
    return $null
}
function Write-Text([string]$path, [string]$text) {
    $dir = Split-Path -Parent $path
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    [IO.File]::WriteAllText($path, $text, $Utf8)
}
function Same-Path([string]$a, [string]$b) {
    return [string]::Equals([IO.Path]::GetFullPath($a).TrimEnd('\', '/'), [IO.Path]::GetFullPath($b).TrimEnd('\', '/'), [StringComparison]::OrdinalIgnoreCase)
}

# ---------------------------------------------------------------- choosing components

function Resolve-Components([string[]]$names) {
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($raw in $names) {
        foreach ($n in ($raw -split ',')) {
            $n = $n.Trim().ToLowerInvariant()
            if (-not $n) { continue }
            if ($n -eq 'core') { foreach ($k in $Core.Keys) { if (-not $out.Contains($k)) { $out.Add($k) } }; continue }
            if (-not $Core.Contains($n)) { throw "Unknown component '$n'. Choose from: core, $($Core.Keys -join ', '). Nothing was changed." }
            if (-not $out.Contains($n)) { $out.Add($n) }
        }
    }
    return , $out.ToArray()
}

# ---------------------------------------------------------------- CLAUDE.md marker block

function Merge-ClaudeMd([string]$existing, [string]$block) {
    $block = $block.TrimEnd("`r", "`n")
    if ($null -eq $existing) { $existing = '' }
    $nl = "`n"
    if ($existing.Contains("`r`n")) { $nl = "`r`n"; $block = $block.Replace("`r`n", "`n").Replace("`n", "`r`n") }
    $b = $existing.IndexOf($BEGIN)
    $e = -1
    if ($b -ge 0) { $e = $existing.IndexOf($END, $b) }
    if ($b -ge 0 -and $e -ge 0) { return $existing.Substring(0, $b) + $block + $existing.Substring($e + $END.Length) }
    if ($b -ge 0) { throw "CLAUDE.md has '$BEGIN' but no '$END' after it; fix the file by hand first. Nothing was changed." }
    if ($existing.Trim().Length -eq 0) { return $block + $nl }
    return $existing.TrimEnd() + $nl + $nl + $block + $nl
}
function Get-Hash([string]$text) {
    $t = $text.Replace("`r`n", "`n").TrimEnd("`r", "`n")
    $sha = [Security.Cryptography.SHA256]::Create()
    return -join ($sha.ComputeHash($Utf8.GetBytes($t)) | ForEach-Object { $_.ToString('x2') })
}
# 'none', 'this version' or 'edited' (a block that matches no shipped text was changed by hand).
function Get-BlockState([string]$existing, [string]$newBlock) {
    if ($null -eq $existing) { return 'none' }
    $b = $existing.IndexOf($BEGIN)
    if ($b -lt 0) { return 'none' }
    $e = $existing.IndexOf($END, $b)
    if ($e -lt 0) { return 'edited' }
    if ((Get-Hash $existing.Substring($b, $e + $END.Length - $b)) -eq (Get-Hash $newBlock)) { return 'this version' }
    return 'edited'
}

# ---------------------------------------------------------------- mod folders

# Files of a component that are missing or different at <Dest>\mods\<name>. Files only at the destination are kept.
function Get-FolderChanges([string]$src, [string]$dst) {
    $out = @()
    foreach ($f in Get-ChildItem -LiteralPath $src -Recurse -File -Force) {
        $rel = $f.FullName.Substring($src.Length).TrimStart('\', '/')
        $target = Join-Path $dst $rel
        $differs = -not (Test-Path -LiteralPath $target)
        if (-not $differs) { $differs = (Get-FileHash -LiteralPath $f.FullName).Hash -ne (Get-FileHash -LiteralPath $target).Hash }
        if ($differs) { $out += , @($f.FullName, $target, $rel) }
    }
    return , $out
}

# ---------------------------------------------------------------- the plugin-dirs paste guide

function Get-PluginDirs([string]$dest) {
    $vals = @([Environment]::GetEnvironmentVariable($ENV_NAME, 'User'), [Environment]::GetEnvironmentVariable($ENV_NAME, 'Process'))
    $sp = Join-Path $dest 'settings.json'
    if (Test-Path -LiteralPath $sp) {
        try {
            $s = Get-Content -Raw -LiteralPath $sp | ConvertFrom-Json
            if ($s -and $s.PSObject.Properties['env'] -and $s.env -and $s.env.PSObject.Properties[$ENV_NAME]) { $vals += [string]$s.env.$ENV_NAME }
        } catch { }
    }
    return @($vals | Where-Object { $_ } | ForEach-Object { $_.Split(';') } | ForEach-Object { $_.Trim().TrimEnd('\', '/') } | Where-Object { $_ })
}
function Write-PasteGuide([string]$dest) {
    $mods = (Join-Path $dest 'mods').TrimEnd('\')
    if (@(Get-PluginDirs $dest | Where-Object { Same-Path $_ $mods }).Count -gt 0) { Write-Item 'unchanged' $ENV_NAME "already names $mods"; return }
    Write-Host ''
    Write-Host "Paste guide: Claude Code loads the mods only from a folder named in $ENV_NAME. setup.ps1 does not set it; pick one:" -ForegroundColor Cyan
    Write-Host "  a) In $dest\settings.json, inside the top-level object, add (or extend with ';' if you already have one):"
    Write-Host ('       "env": { "' + $ENV_NAME + '": "' + $mods.Replace('\', '\\') + '" }')
    Write-Host '  b) Or set it for your Windows user in a PowerShell window (append if you already have one):'
    Write-Host ("       [Environment]::SetEnvironmentVariable('$ENV_NAME', '$mods', 'User')")
    Write-Host '  Then restart Claude Code (quit and reopen Claude Desktop).'
}

# ---------------------------------------------------------------- install

function Invoke-Install([string]$dest, [string[]]$names, [bool]$dry, [bool]$replaceEdited = $false) {
    $changes = 0
    $verb = 'changed'
    if ($dry) { $verb = 'would change' }
    $mdPath = Join-Path $dest 'CLAUDE.md'

    # 1. Work out every change, writing nothing yet.
    $md = $null
    if ($names -contains 'claude-md') {
        $old = Read-Text $mdPath
        $block = Read-Text (Join-Path $Root "$($Core['claude-md'])\CLAUDE.md")
        $new = Merge-ClaudeMd $old $block
        $state = Get-BlockState $old $block
        if ($new -cne $old -and $state -eq 'edited' -and -not $replaceEdited) {
            throw "The claude-code-setup block in $mdPath was edited by hand. Nothing was changed. Carry your edits into core\claude-md\CLAUDE.md (or outside the markers), then run again with -ReplaceEditedBlock."
        }
        $md = @{ Old = $old; New = $new; State = $state; Changed = ($new -cne $old) }
    }
    $folders = [ordered]@{}
    foreach ($n in $names) {
        if ($n -eq 'claude-md') { continue }
        $dst = Join-Path $dest "mods\$n"
        $folders[$n] = @{ Dst = $dst; Existed = (Test-Path -LiteralPath $dst); Files = (Get-FolderChanges (Join-Path $Root $Core[$n]) $dst) }
    }

    # 2. Back up what will change; abort before any write if that fails.
    $anyWrite = ($md -and $md.Changed) -or @($folders.Values | Where-Object { $_.Files.Count -gt 0 }).Count -gt 0
    if ($anyWrite -and -not $dry) {
        $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss')
        $backup = Join-Path $dest "backups\$BackupPrefix$stamp"
        $i = 2
        while (Test-Path -LiteralPath $backup) { $backup = Join-Path $dest "backups\$BackupPrefix$stamp-$i"; $i++ }
        $record = [ordered]@{ created = $stamp; claudeMd = $null; folders = [ordered]@{} }
        try {
            New-Item -ItemType Directory -Force -Path $backup | Out-Null
            if ($md -and $md.Changed) {
                $record.claudeMd = [bool]($null -ne $md.Old)
                if ($null -ne $md.Old) { Copy-Item -LiteralPath $mdPath -Destination (Join-Path $backup 'CLAUDE.md') }
            }
            foreach ($n in $folders.Keys) {
                $f = $folders[$n]
                if ($f.Files.Count -eq 0) { continue }
                $record.folders[$n] = $f.Existed
                if ($f.Existed) { Copy-Item -LiteralPath $f.Dst -Destination (Join-Path $backup "mods\$n") -Recurse }
            }
            Write-Text (Join-Path $backup 'restore.json') (($record | ConvertTo-Json -Depth 4) + "`n")
        } catch { throw "Backup to $backup failed, so nothing was changed: $_" }
        Write-Item 'backup' $backup "undo with -Rollback $(Split-Path -Leaf $backup)"
    }

    # 3. Apply, one line per item.
    if ($md) {
        if ($md.Changed) {
            if (-not $dry) { Write-Text $mdPath $md.New }
            $how = 'block added'
            if ($md.State -ne 'none') { $how = "block replaced (was: $($md.State))" }
            if ($null -eq $md.Old) { $how = 'file created' }
            Write-Item $verb $mdPath $how; $changes++
        } else { Write-Item 'unchanged' $mdPath }
    }
    foreach ($n in $folders.Keys) {
        $f = $folders[$n]
        if ($f.Files.Count -eq 0) { Write-Item 'unchanged' $f.Dst; continue }
        if (-not $dry) {
            foreach ($x in $f.Files) {
                $dir = Split-Path -Parent $x[1]
                if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
                Copy-Item -LiteralPath $x[0] -Destination $x[1] -Force
            }
        }
        Write-Item $verb $f.Dst "$($f.Files.Count) file(s)"; $changes++
    }
    if (@($names | Where-Object { $_ -ne 'claude-md' }).Count -gt 0) { Write-PasteGuide $dest }
    return $changes
}

# ---------------------------------------------------------------- rollback

function Invoke-Rollback([string]$dest, [string]$name) {
    if ($name -notmatch "^$BackupPrefix[\d-]+$") { throw "-Rollback takes a backup folder name like ${BackupPrefix}20260101-120000 (see $dest\backups). Nothing was changed." }
    $backup = Join-Path $dest "backups\$name"
    $recPath = Join-Path $backup 'restore.json'
    if (-not (Test-Path -LiteralPath $recPath)) { throw "No restore.json in $backup. Nothing was changed." }
    $rec = Get-Content -Raw -LiteralPath $recPath | ConvertFrom-Json
    $mdPath = Join-Path $dest 'CLAUDE.md'
    if ($null -ne $rec.claudeMd) {
        if ($rec.claudeMd) { Copy-Item -LiteralPath (Join-Path $backup 'CLAUDE.md') -Destination $mdPath -Force; Write-Item 'restored' $mdPath }
        else {
            $now = Read-Text $mdPath
            $b = $now.IndexOf($BEGIN); $e = $now.IndexOf($END)
            if ($b -ge 0 -and $e -gt $b) { Write-Text $mdPath (($now.Substring(0, $b) + $now.Substring($e + $END.Length)).TrimStart()); Write-Item 'restored' $mdPath 'block taken out' }
        }
    }
    foreach ($p in $rec.folders.PSObject.Properties) {
        if ($p.Name -notmatch '^[a-z-]+$' -or -not $Core.Contains($p.Name)) { throw "restore.json names an unknown component '$($p.Name)'; stopped." }
        $dst = Join-Path $dest "mods\$($p.Name)"
        if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Recurse -Force }
        if ($p.Value) { Copy-Item -LiteralPath (Join-Path $backup "mods\$($p.Name)") -Destination $dst -Recurse; Write-Item 'restored' $dst }
        else { Write-Item 'restored' $dst 'removed: it was not there before' }
    }
}

# ---------------------------------------------------------------- audit

function Invoke-Audit([string]$dest) {
    Write-Host '== Audit (read-only; name components with -Components to install)' -ForegroundColor Cyan
    Write-Host ("PowerShell        {0} ({1})" -f $PSVersionTable.PSVersion, $PSVersionTable.PSEdition)
    foreach ($tool in @('claude', 'git', 'node', 'python')) {
        $c = Get-Command $tool -ErrorAction SilentlyContinue
        if (-not $c) { Write-Host ("{0,-17} not found" -f $tool); continue }
        Write-Host ("{0,-17} {1}" -f $tool, $c.Source)
    }
    $bash = @("$env:ProgramFiles\Git\bin\bash.exe", "$env:LOCALAPPDATA\Programs\Git\bin\bash.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($bash) { Write-Host "Git Bash          $bash" } else { Write-Host 'Git Bash          not found (Claude Code on Windows needs Git for Windows)' }
    Write-Host ("{0,-17} {1}" -f $ENV_NAME, ((Get-PluginDirs $dest) -join '; '))
    if (-not (Test-Path -LiteralPath $dest)) { Write-Host "$dest does not exist yet (run Claude Code once first)." }
    else {
        $st = Get-BlockState (Read-Text (Join-Path $dest 'CLAUDE.md')) (Read-Text (Join-Path $Root "$($Core['claude-md'])\CLAUDE.md"))
        Write-Host "CLAUDE.md block   $st"
    }
    Write-Host ''
    Write-Host 'Components (Core):' -ForegroundColor Cyan
    foreach ($n in $Core.Keys) {
        if ($n -eq 'claude-md') { continue }
        $dst = Join-Path $dest "mods\$n"
        $n2 = (Get-FolderChanges (Join-Path $Root $Core[$n]) $dst).Count
        $state = 'not installed'
        if (Test-Path -LiteralPath $dst) { $state = "installed; $n2 file(s) differ from this version" }
        Write-Host ("  {0,-15} {1}" -f $n, $state)
    }
    Write-Host '  claude-md       the CLAUDE.md block (state above)'
    Write-Host ''
    Write-Host 'See COMPONENTS.md for what each one does. Install with: setup.ps1 -Components <names> -DryRun, then without -DryRun.'
}

# ---------------------------------------------------------------- self-test

function Assert([bool]$ok, [string]$what) {
    if (-not $ok) { throw "SELF-TEST FAILED: $what" }
    Write-Host "ok   $what" -ForegroundColor Green
}
function Get-TreeHash([string]$dir) {
    if (-not (Test-Path -LiteralPath $dir)) { return '' }
    return -join (Get-ChildItem -LiteralPath $dir -Recurse -File -Force | Sort-Object FullName | ForEach-Object { $_.FullName.Substring($dir.Length) + ':' + (Get-FileHash -LiteralPath $_.FullName).Hash + ';' })
}

function Invoke-SelfTest {
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('claude-code-setup-selftest-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    try {
        $blk = "$BEGIN`nnew `$env:X`n$END`n"
        Assert ((Merge-ClaudeMd $null $blk) -ceq "$BEGIN`nnew `$env:X`n$END`n") 'CLAUDE.md: created from nothing'
        $once = Merge-ClaudeMd "# Mine`nkeep me`n" $blk
        Assert ($once.StartsWith("# Mine`nkeep me`n`n$BEGIN")) 'CLAUDE.md: block appended after your text'
        Assert ((Merge-ClaudeMd $once $blk) -ceq $once) 'CLAUDE.md: second merge changes nothing'
        Assert ((Merge-ClaudeMd "top`n$BEGIN`nold`n$END`nbottom`n" $blk) -ceq "top`n$BEGIN`nnew `$env:X`n$END`nbottom`n") 'CLAUDE.md: old block replaced, text around it kept, $ kept literally'
        Assert ((Merge-ClaudeMd "a`r`nb`r`n" $blk) -ceq "a`r`nb`r`n`r`n$BEGIN`r`nnew `$env:X`r`n$END`r`n") 'CLAUDE.md: CRLF file stays CRLF'

        $threw = $false
        try { [void](Resolve-Components @('shell-guards', 'nope')) } catch { $threw = $_.ToString().Contains('Unknown component') }
        Assert $threw 'components: an unknown name stops the run'
        Assert (((Resolve-Components @('core')) -join ',') -ceq ($Core.Keys -join ',')) 'components: core is every Core component'
        Assert (((Resolve-Components @('fleet-win,shell-guards', 'shell-guards')) -join ',') -ceq 'fleet-win,shell-guards') 'components: a list, commas and repeats'

        $d = Join-Path $tmp 'dot-claude'
        New-Item -ItemType Directory -Force -Path $d | Out-Null
        Write-Text (Join-Path $d 'CLAUDE.md') "# My rules`nkeep`n"
        $settings = '{"model":"opus","permissions":{"deny":["Bash(rm -rf /)"]},"autoMode":{"x":1}}'
        Write-Text (Join-Path $d 'settings.json') $settings
        $c0 = Invoke-Install $d @('shell-guards') $true
        Assert ($c0 -eq 1 -and -not (Test-Path (Join-Path $d 'mods')) -and -not (Test-Path (Join-Path $d 'backups'))) 'dry run: reports one change, writes nothing'
        $c1 = Invoke-Install $d @('claude-md', 'shell-guards') $false
        Assert ($c1 -eq 2) "install: first run changes CLAUDE.md and the shell-guards folder (got $c1)"
        Assert (Test-Path (Join-Path $d 'mods\shell-guards\hooks\register.ts')) 'install: shell-guards copied'
        Assert (-not (Test-Path (Join-Path $d 'mods\session-relay'))) 'install: a component not named is not installed'
        Assert ((Read-Text (Join-Path $d 'settings.json')) -ceq $settings) 'install: settings.json untouched (permissions and autoMode included)'
        $md = Read-Text (Join-Path $d 'CLAUDE.md')
        Assert ($md.StartsWith("# My rules`nkeep`n") -and ([regex]::Matches($md, [regex]::Escape($BEGIN)).Count -eq 1)) 'install: CLAUDE.md kept yours plus one block'
        $b1 = @(Get-ChildItem (Join-Path $d 'backups') -Directory)
        Assert ($b1.Count -eq 1 -and (Test-Path (Join-Path $b1[0].FullName 'restore.json'))) 'install: one backup folder with restore.json'
        $c2 = Invoke-Install $d @('claude-md', 'shell-guards') $false
        Assert ($c2 -eq 0 -and @(Get-ChildItem (Join-Path $d 'backups') -Directory).Count -eq 1) "install: second run changes nothing and makes no backup (got $c2)"

        # an update over an older copy, then rollback to it
        $reg = Join-Path $d 'mods\shell-guards\hooks\register.ts'
        Write-Text $reg 'old'
        $before = Get-TreeHash (Join-Path $d 'mods')
        Start-Sleep -Milliseconds 1100
        $c3 = Invoke-Install $d @('shell-guards', 'session-relay') $false
        Assert ($c3 -eq 2 -and (Read-Text $reg) -cne 'old') 'update: a changed file and a new component are written'
        $b2 = @(Get-ChildItem (Join-Path $d 'backups') -Directory | Sort-Object Name)[-1]
        Invoke-Rollback $d $b2.Name
        Assert ((Get-TreeHash (Join-Path $d 'mods')) -ceq $before -and -not (Test-Path (Join-Path $d 'mods\session-relay'))) 'rollback: the older copy is back and the new component is gone'
        Invoke-Rollback $d $b1[0].Name
        Assert ((Read-Text (Join-Path $d 'CLAUDE.md')) -ceq "# My rules`nkeep`n" -and -not (Test-Path (Join-Path $d 'mods\shell-guards'))) 'rollback: the first run is undone (CLAUDE.md as it was, mod gone)'
        $threw = $false
        try { Invoke-Rollback $d '..\x' } catch { $threw = $true }
        Assert $threw 'rollback: a name that is not a backup folder is refused'

        # an edited block stops the run
        [void](Invoke-Install $d @('claude-md') $false)
        $mdp = Join-Path $d 'CLAUDE.md'
        $edited = (Read-Text $mdp).Replace('# Artifacts (all projects)', "# Artifacts (all projects)`n- my own line")
        Write-Text $mdp $edited
        $threw = $false
        try { [void](Invoke-Install $d @('claude-md') $false) } catch { $threw = $_.ToString().Contains('-ReplaceEditedBlock') }
        Assert ($threw -and (Read-Text $mdp) -ceq $edited) 'upgrade: an edited block stops the run and nothing is written'
        Assert ((Read-Text (Join-Path $d 'settings.json')) -ceq $settings) 'settings.json still untouched at the end'
        Write-Host 'SELF-TEST PASSED' -ForegroundColor Green
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# ---------------------------------------------------------------- main

if ($SelfTest) { Invoke-SelfTest; exit 0 }
if ($AddOns.Count -gt 0) {
    $known = @($AddOns | ForEach-Object { $_ -split ',' } | Where-Object { $AddOnNames -contains $_.Trim() })
    if ($known.Count -eq 0) { throw "No add-on '$($AddOns -join ', ')' in this version. Nothing was changed." }
}
if ($Rollback) { Invoke-Rollback $Dest $Rollback; exit 0 }
$names = Resolve-Components $Components
if ($names.Count -eq 0) { Invoke-Audit $Dest; exit 0 }
if (-not (Same-Path $Dest (Join-Path $HOME '.claude'))) { Write-Host "Destination $Dest (not your ~/.claude)." -ForegroundColor Cyan }
if ($DryRun) { Write-Host '== Dry run: nothing will be changed' -ForegroundColor Cyan } else { Write-Host '== Installing' -ForegroundColor Cyan }
Write-Host "Components: $($names -join ', ')"
$count = Invoke-Install $Dest $names ([bool]$DryRun) ([bool]$ReplaceEditedBlock)
if ($DryRun) { Write-Host "`nDry run: $count item(s) would change; nothing was changed." -ForegroundColor Green }
elseif ($count -eq 0) { Write-Host "`nEverything was already up to date." -ForegroundColor Green }
else { Write-Host "`nDone: $count item(s) changed. Restart Claude Code to load them." -ForegroundColor Green }
