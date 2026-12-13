# claude-code-setup installer. Windows PowerShell 5.1 or PowerShell 7.
#
#   powershell -ExecutionPolicy Bypass -File setup.ps1                                   # audit only: what this PC has, what each component would change
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Components shell-guards -DryRun  # print every change, change nothing
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Components shell-guards,session-relay   # install those (backs up first)
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Components core                  # every Core component
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -AddOns antigravity -DryRun       # an add-on (antigravity, local-llm)
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Rollback claude-code-setup-20260101-120000   # undo one run
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -SelfTest                         # check this script in a temp folder
#
# -Dest <folder> works on another folder instead of ~/.claude (for testing).
#
# What it changes, and only for the components you name: the marked block in <Dest>\CLAUDE.md (claude-md), the
# folder <Dest>\mods\<name> (every other component), and for an add-on its folders (addons\, agsync\, skills\)
# and its own marked CLAUDE.md block. It never writes settings.json, never edits a permissions or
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
# Add-ons (addons\) install only when named with -AddOns: folders (source -> place under <Dest>), a CLAUDE.md section in
# its own markers, and text to fill in at copy time. They register nothing: the paste guide says what to add by hand.
$AddOnDefs = [ordered]@{
    'antigravity' = @{
        Folders = @(@('addons\antigravity\ai-bridge', 'addons\antigravity\ai-bridge'), @('addons\antigravity\agy-guard', 'addons\antigravity\agy-guard'),
            @('addons\antigravity\agsync', 'agsync'), @('addons\antigravity\skills\antigravity-delegation', 'skills\antigravity-delegation'),
            @('addons\antigravity\skills\gemini-review', 'skills\gemini-review'), @('addons\antigravity\skills\setup-improvement-research', 'skills\setup-improvement-research'))
        Section = 'addons\antigravity\CLAUDE-section.md'
        Fill = @{ 'addons\antigravity\agy-guard' = @{ 'install\hooks.json' = '<AGY_GUARD_DIR>' } }
    }
    'local-llm'   = @{ Folders = @(, @('addons\local-llm', 'addons\local-llm')); Section = 'addons\local-llm\CLAUDE-section.md'; Fill = @{} }
}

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

function Resolve-AddOns([string[]]$names) {
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($raw in $names) {
        foreach ($n in ($raw -split ',')) {
            $n = $n.Trim().ToLowerInvariant()
            if (-not $n) { continue }
            if (-not $AddOnDefs.Contains($n)) { throw "Unknown add-on '$n'. Choose from: $($AddOnDefs.Keys -join ', '). Nothing was changed." }
            if (-not $out.Contains($n)) { $out.Add($n) }
        }
    }
    return , $out.ToArray()
}

# A unit is one folder this script owns: Key (as restore.json names it), Src (in this package), Rel (under <Dest>), Fill.
function Get-Units([string[]]$names, [string[]]$addons) {
    $u = @()
    foreach ($n in $names) { if ($n -ne 'claude-md') { $u += , @{ Key = $n; Src = $Core[$n]; Rel = "mods\$n"; Fill = @{} } } }
    foreach ($a in $addons) {
        foreach ($f in $AddOnDefs[$a].Folders) {
            $fill = @{}
            if ($AddOnDefs[$a].Fill.Contains($f[0])) { $fill = $AddOnDefs[$a].Fill[$f[0]] }
            $u += , @{ Key = "${a}:$($f[1])"; Src = $f[0]; Rel = $f[1]; Fill = $fill }
        }
    }
    return , $u
}
function Get-AllUnits { return Get-Units @($Core.Keys) @($AddOnDefs.Keys) }
function Get-Markers([string]$addon) {
    if (-not $addon) { return @($BEGIN, $END) }
    return @("<!-- claude-code-setup:${addon}:begin -->", "<!-- claude-code-setup:${addon}:end -->")
}

# ---------------------------------------------------------------- CLAUDE.md marker block

function Merge-ClaudeMd([string]$existing, [string]$block, [string[]]$m = @($BEGIN, $END)) {
    $block = $block.TrimEnd("`r", "`n")
    if ($null -eq $existing) { $existing = '' }
    $nl = "`n"
    if ($existing.Contains("`r`n")) { $nl = "`r`n"; $block = $block.Replace("`r`n", "`n").Replace("`n", "`r`n") }
    $b = $existing.IndexOf($m[0])
    $e = -1
    if ($b -ge 0) { $e = $existing.IndexOf($m[1], $b) }
    if ($b -ge 0 -and $e -ge 0) { return $existing.Substring(0, $b) + $block + $existing.Substring($e + $m[1].Length) }
    if ($b -ge 0) { throw "CLAUDE.md has '$($m[0])' but no '$($m[1])' after it; fix the file by hand first. Nothing was changed." }
    if ($existing.Trim().Length -eq 0) { return $block + $nl }
    return $existing.TrimEnd() + $nl + $nl + $block + $nl
}
function Get-Hash([string]$text) {
    $t = $text.Replace("`r`n", "`n").TrimEnd("`r", "`n")
    $sha = [Security.Cryptography.SHA256]::Create()
    return -join ($sha.ComputeHash($Utf8.GetBytes($t)) | ForEach-Object { $_.ToString('x2') })
}
# 'none', 'this version' or 'edited' (a block that matches no shipped text was changed by hand).
function Get-BlockState([string]$existing, [string]$newBlock, [string[]]$m = @($BEGIN, $END)) {
    if ($null -eq $existing) { return 'none' }
    $b = $existing.IndexOf($m[0])
    if ($b -lt 0) { return 'none' }
    $e = $existing.IndexOf($m[1], $b)
    if ($e -lt 0) { return 'edited' }
    if ((Get-Hash $existing.Substring($b, $e + $m[1].Length - $b)) -eq (Get-Hash $newBlock)) { return 'this version' }
    return 'edited'
}

# ---------------------------------------------------------------- mod folders

# Files of a unit that are missing or different at its place. Files only at the destination are kept.
# $fill: file (relative) -> placeholder that becomes the destination folder (forward slashes) in the copy.
function Get-FolderChanges([string]$src, [string]$dst, [hashtable]$fill = @{}) {
    $out = @()
    foreach ($f in Get-ChildItem -LiteralPath $src -Recurse -File -Force) {
        $rel = $f.FullName.Substring($src.Length).TrimStart('\', '/')
        $target = Join-Path $dst $rel
        $text = $null
        if ($fill.Contains($rel)) { $text = (Read-Text $f.FullName).Replace($fill[$rel], ([IO.Path]::GetFullPath($dst)).Replace('\', '/')) }
        $differs = -not (Test-Path -LiteralPath $target)
        if (-not $differs -and $null -ne $text) { $differs = (Read-Text $target) -cne $text }
        elseif (-not $differs) { $differs = (Get-FileHash -LiteralPath $f.FullName).Hash -ne (Get-FileHash -LiteralPath $target).Hash }
        if ($differs) { $out += , @($f.FullName, $target, $rel, $text) }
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

function Write-AddOnGuide([string]$dest, [string]$addon) {
    $d = $dest.TrimEnd('\')
    Write-Host ''
    Write-Host "Paste guide for the $addon add-on (setup.ps1 registers nothing; do these by hand, after reading addons\$addon\README.md):" -ForegroundColor Cyan
    if ($addon -eq 'antigravity') {
        Write-Host "  1. Read $d\addons\antigravity\ai-bridge, then record its hash: node tools\code-hash.mjs (in that folder) into config\reviewed-code.json."
        Write-Host "  2. Register the bridge as an MCP server in Claude Desktop or Claude Code: config\claude-desktop.agy-bridge.json shows the entry; fill in node, agy, your folders and a results folder."
        Write-Host "  3. agsync: copy $d\agsync\agsync.config.example.json to agsync.config.json and list your projects and mirror root."
        Write-Host "  4. agy-guard: copy agy-guard.config.example.json to agy-guard.config.json in $d\addons\antigravity\agy-guard, then follow its install steps in the add-on README (hook file, AGENTS.md section, watcher task)."
    } elseif ($addon -eq 'local-llm') {
        Write-Host "  1. Install llama.cpp's llama-server and a GGUF model; start-llama.ps1 -ModelsDir/-LlamaDir point at them (see the README for the profiles)."
        Write-Host "  2. Register $d\addons\local-llm\local-qwen\server.py as an MCP server (python, with httpx and mcp installed)."
    }
}

# ---------------------------------------------------------------- install

function Get-AddOnBlock([string]$addon) {
    $m = Get-Markers $addon
    return "$($m[0])`n" + (Read-Text (Join-Path $Root $AddOnDefs[$addon].Section)).Replace("`r`n", "`n").TrimEnd("`n") + "`n$($m[1])`n"
}

function Invoke-Install([string]$dest, [string[]]$names, [bool]$dry, [bool]$replaceEdited = $false, [string[]]$addons = @()) {
    $changes = 0
    $verb = 'changed'
    if ($dry) { $verb = 'would change' }
    $mdPath = Join-Path $dest 'CLAUDE.md'

    # 1. Work out every change, writing nothing yet.
    $blocks = @()
    if ($names -contains 'claude-md') { $blocks += , @('', (Read-Text (Join-Path $Root "$($Core['claude-md'])\CLAUDE.md"))) }
    foreach ($a in $addons) { if ($AddOnDefs[$a].Section) { $blocks += , @($a, (Get-AddOnBlock $a)) } }
    $md = $null
    if ($blocks.Count -gt 0) {
        $old = Read-Text $mdPath
        $new = $old
        $states = @()
        foreach ($bl in $blocks) {
            $m = Get-Markers $bl[0]
            $state = Get-BlockState $new $bl[1] $m
            $next = Merge-ClaudeMd $new $bl[1] $m
            $label = 'claude-code-setup'
            if ($bl[0]) { $label = "claude-code-setup:$($bl[0])" }
            if ($next -cne $new -and $state -eq 'edited' -and -not $replaceEdited) {
                throw "The $label block in $mdPath was edited by hand. Nothing was changed. Carry your edits into this package's copy (or outside the markers), then run again with -ReplaceEditedBlock."
            }
            if ($next -cne $new) { $states += "$label $state" }
            $new = $next
        }
        $md = @{ Old = $old; New = $new; States = $states; Changed = ($new -cne $old) }
    }
    $folders = [ordered]@{}
    foreach ($u in (Get-Units $names $addons)) {
        $dst = Join-Path $dest $u.Rel
        $folders[$u.Key] = @{ Dst = $dst; Rel = $u.Rel; Existed = (Test-Path -LiteralPath $dst); Files = (Get-FolderChanges (Join-Path $Root $u.Src) $dst $u.Fill) }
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
            foreach ($k in $folders.Keys) {
                $f = $folders[$k]
                if ($f.Files.Count -eq 0) { continue }
                $record.folders[$k] = $f.Existed
                if ($f.Existed) {
                    $to = Join-Path $backup $f.Rel
                    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $to) | Out-Null
                    Copy-Item -LiteralPath $f.Dst -Destination $to -Recurse
                }
            }
            Write-Text (Join-Path $backup 'restore.json') (($record | ConvertTo-Json -Depth 4) + "`n")
        } catch { throw "Backup to $backup failed, so nothing was changed: $_" }
        Write-Item 'backup' $backup "undo with -Rollback $(Split-Path -Leaf $backup)"
    }

    # 3. Apply, one line per item.
    if ($md) {
        if ($md.Changed) {
            if (-not $dry) { Write-Text $mdPath $md.New }
            $how = 'file created'
            if ($null -ne $md.Old) { $how = $md.States -join '; ' }
            Write-Item $verb $mdPath $how; $changes++
        } else { Write-Item 'unchanged' $mdPath }
    }
    foreach ($k in $folders.Keys) {
        $f = $folders[$k]
        if ($f.Files.Count -eq 0) { Write-Item 'unchanged' $f.Dst; continue }
        if (-not $dry) {
            foreach ($x in $f.Files) {
                $dir = Split-Path -Parent $x[1]
                if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
                if ($null -ne $x[3]) { Write-Text $x[1] $x[3] } else { Copy-Item -LiteralPath $x[0] -Destination $x[1] -Force }
            }
        }
        Write-Item $verb $f.Dst "$($f.Files.Count) file(s)"; $changes++
    }
    if (@($names | Where-Object { $_ -ne 'claude-md' }).Count -gt 0) { Write-PasteGuide $dest }
    foreach ($a in $addons) { Write-AddOnGuide $dest $a }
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
            $cut = [regex]::Replace($now, '(?s)<!-- claude-code-setup(?::[a-z-]+)?:begin -->.*?<!-- claude-code-setup(?::[a-z-]+)?:end -->\r?\n?', '')
            if ($cut -cne $now) { Write-Text $mdPath $cut.Trim(); Write-Item 'restored' $mdPath 'blocks taken out' }
        }
    }
    $units = @{}
    foreach ($u in (Get-AllUnits)) { $units[$u.Key] = $u }
    foreach ($p in $rec.folders.PSObject.Properties) {
        if (-not $units.Contains($p.Name)) { throw "restore.json names an unknown component '$($p.Name)'; stopped." }
        $rel = $units[$p.Name].Rel
        $dst = Join-Path $dest $rel
        if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Recurse -Force }
        if ($p.Value) { Copy-Item -LiteralPath (Join-Path $backup $rel) -Destination $dst -Recurse; Write-Item 'restored' $dst }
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
    Write-Host 'Add-ons (install only with -AddOns <name>):' -ForegroundColor Cyan
    foreach ($a in $AddOnDefs.Keys) {
        $us = Get-Units @() @($a)
        $there = @($us | Where-Object { Test-Path -LiteralPath (Join-Path $dest $_.Rel) }).Count
        $n2 = 0
        foreach ($u in $us) { $n2 += (Get-FolderChanges (Join-Path $Root $u.Src) (Join-Path $dest $u.Rel) $u.Fill).Count }
        $state = 'not installed'
        if ($there -gt 0) { $state = "$there of $($us.Count) folder(s) present; $n2 file(s) differ from this version" }
        Write-Host ("  {0,-15} {1}" -f $a, $state)
    }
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

        # add-ons: named only, filled hook path, own CLAUDE.md blocks, second run quiet, rollback removes them
        Assert (((Resolve-AddOns @('antigravity', 'local-llm')) -join ',') -ceq 'antigravity,local-llm') 'add-ons: a list'
        $threw = $false
        try { [void](Resolve-AddOns @('nope')) } catch { $threw = $_.ToString().Contains('Unknown add-on') }
        Assert $threw 'add-ons: an unknown name stops the run'
        $d2 = Join-Path $tmp 'dot-claude-2'
        New-Item -ItemType Directory -Force -Path $d2 | Out-Null
        Write-Text (Join-Path $d2 'settings.json') $settings
        $a0 = Invoke-Install $d2 @() $true $false @('antigravity')
        Assert ($a0 -gt 0 -and -not (Test-Path (Join-Path $d2 'addons'))) 'add-ons: dry run writes nothing'
        [void](Invoke-Install $d2 @() $false $false @('antigravity', 'local-llm'))
        $hk = Read-Text (Join-Path $d2 'addons\antigravity\agy-guard\install\hooks.json')
        $gd = ([IO.Path]::GetFullPath((Join-Path $d2 'addons\antigravity\agy-guard'))).Replace('\', '/')
        Assert ($hk.Contains("node $gd/hook.mjs") -and -not $hk.Contains('<AGY_GUARD_DIR>')) 'add-ons: the hook template names the installed guard folder'
        foreach ($rel in @('addons\antigravity\ai-bridge\agy-bridge\server.mjs', 'agsync\agsync.py', 'skills\gemini-review\SKILL.md', 'addons\local-llm\start-llama.ps1')) {
            Assert (Test-Path (Join-Path $d2 $rel)) "add-ons: $rel copied"
        }
        $md2 = Read-Text (Join-Path $d2 'CLAUDE.md')
        Assert ($md2.Contains('<!-- claude-code-setup:antigravity:begin -->') -and $md2.Contains('<!-- claude-code-setup:local-llm:end -->') -and -not $md2.Contains($BEGIN)) 'add-ons: their own CLAUDE.md blocks, not the Core one'
        Assert ((Invoke-Install $d2 @() $false $false @('antigravity', 'local-llm')) -eq 0) 'add-ons: second run changes nothing'
        Assert ((Read-Text (Join-Path $d2 'settings.json')) -ceq $settings) 'add-ons: settings.json untouched'
        $b3 = @(Get-ChildItem (Join-Path $d2 'backups') -Directory)
        Invoke-Rollback $d2 $b3[0].Name
        Assert (-not (Test-Path (Join-Path $d2 'addons\antigravity\ai-bridge')) -and -not (Test-Path (Join-Path $d2 'addons\antigravity\agy-guard')) -and -not (Test-Path (Join-Path $d2 'skills\gemini-review')) -and -not (Read-Text (Join-Path $d2 'CLAUDE.md')).Contains('claude-code-setup')) 'add-ons: rollback removes their folders and blocks'
        Write-Host 'SELF-TEST PASSED' -ForegroundColor Green
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# ---------------------------------------------------------------- main

if ($SelfTest) { Invoke-SelfTest; exit 0 }
$addons = Resolve-AddOns $AddOns
if ($Rollback) { Invoke-Rollback $Dest $Rollback; exit 0 }
$names = Resolve-Components $Components
if ($names.Count -eq 0 -and $addons.Count -eq 0) { Invoke-Audit $Dest; exit 0 }
if (-not (Same-Path $Dest (Join-Path $HOME '.claude'))) { Write-Host "Destination $Dest (not your ~/.claude)." -ForegroundColor Cyan }
if ($DryRun) { Write-Host '== Dry run: nothing will be changed' -ForegroundColor Cyan } else { Write-Host '== Installing' -ForegroundColor Cyan }
Write-Host "Components: $($names -join ', ')$(if ($addons.Count) { "; add-ons: $($addons -join ', ')" })"
$count = Invoke-Install $Dest $names ([bool]$DryRun) ([bool]$ReplaceEditedBlock) $addons
if ($DryRun) { Write-Host "`nDry run: $count item(s) would change; nothing was changed." -ForegroundColor Green }
elseif ($count -eq 0) { Write-Host "`nEverything was already up to date." -ForegroundColor Green }
else { Write-Host "`nDone: $count item(s) changed. Restart Claude Code to load them." -ForegroundColor Green }
