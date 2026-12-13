try {
  $in = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $cmd = [string]$in.tool_input.command
  $Tool = [string]$in.tool_name

  # Portable ERE only (no lookarounds, no \s \b) so destructive-guard.sh can use the same list.
  # @@ = start of line or a char that cannot continue a word (keeps "--rm", "format", "perform" out).
  # Input is lower/upper-insensitive, whitespace collapsed to single spaces, quoted strings removed.
  $B = '(^|[^a-z0-9_.-])'
  $shared = @(
    'git (.* )?push (.* )?(-[a-z]*f[a-z]*|--force|--mirror|--delete|:[^ ]+|\+[^ ]+)( |$)'
    'git (.* )?reset (.* )?--hard'
    'git (.* )?clean (.* )?(-[a-z]*f[a-z]*|--force)( |$)'
    'git (.* )?checkout (.* )?-- \.( |$)'
    'git (.* )?stash (drop|clear)'
    '(set|clear)-content'
    'remove-item.*-recurse'
    'remove-item.* -(fo|r)[a-z]*( |$)'
    '@@(rm|ri) (.* )?(-[a-z]*r[a-z]*|-fo[a-z]*|--recursive)( |$)'
    '@@(rd|rmdir) (.* )?/s( |$)'
    '@@del (.* )?/q( |$)'
    '@@pct (destroy|restore|rollback|delsnapshot)'
    '@@qm (destroy|rollback|delsnapshot|unlink)'
    '@@qmrestore'
    '@@qm create .*--archive'
    '@@vzdump .*--prune-backups'
    '@@pvesm (prune-backups|free)'
    '@@lv(remove|reduce)'
    '@@lvresize .*-l ?-'
    '@@vg(remove|reduce)'
    '@@pvremove'
    '@@zfs (destroy|rollback)'
    '@@zpool (destroy|labelclear)'
    '@@mkfs'
    '@@wipefs'
    '@@dd .*of=/dev/'
    '@@sgdisk .*--zap-all'
    '@@blkdiscard'
    'remove-netfirewallrule'
    'netsh advfirewall (reset|set [^ ]+ state off)'
    'set-netfirewallprofile .*-enabled[: ]+\$?(false|0)'
    'schtasks .*/delete'
    'unregister-scheduledtask'
    '(stop|restart)-computer'
    'vssadmin delete shadows'
    'wbadmin delete'
    '@@reg delete'
    'remove-vm(switch)?'
    '@@rclone (sync|purge|delete|deletefile)'
    '@@restic .*(forget|prune)'
    '-(enc|encodedcommand|ec)( |$)'
    'format-(volume|disk)|clear-disk|diskpart|diskutil (erase|partition)'
  )
  # Kept from 0.1.0: any rm/del/rd/rmdir/ri on Windows.
  $win = '@@(rm|del|rd|rmdir|ri) '
  $P = (($shared + $win) -join '|') -replace '@@', $B
  $PC = 'git (.* )?branch (.* )?-[a-zA-Z]*D'   # case-sensitive: -D force-deletes, -d does not
  $Shell = '(^| )(ssh|pwsh|powershell(\.exe)?|(ba|z)?sh|cmd(\.exe)?)( |$)'

  # Split on ; | & newline outside quotes. Each segment: Plain (quoted strings blanked) + Quoted payloads
  # + Raw (the segment as written, quotes kept, for the temp-folder exemption below).
  function Get-Segments([string]$s) {
    $segs = New-Object System.Collections.ArrayList
    $plain = New-Object System.Text.StringBuilder
    $raw = New-Object System.Text.StringBuilder
    $cur = New-Object System.Text.StringBuilder
    $quoted = New-Object System.Collections.ArrayList
    $q = ''
    for ($i = 0; $i -lt $s.Length; $i++) {
      $c = [string]$s[$i]
      if ($q) {
        if ($q -eq '"' -and ($c -eq '\' -or $c -eq '`') -and $i + 1 -lt $s.Length) { [void]$raw.Append($c).Append($s[$i + 1]); [void]$cur.Append($c).Append($s[++$i]); continue }
        [void]$raw.Append($c)
        if ($c -ceq $q) { [void]$quoted.Add($cur.ToString()); [void]$cur.Clear(); $q = ''; [void]$plain.Append(' ') }
        else { [void]$cur.Append($c) }
      }
      elseif ($c -ceq '"' -or $c -ceq "'") { $q = $c; [void]$raw.Append($c) }
      elseif ($c -match '[;|&\r\n]') {
        [void]$segs.Add(@{ Plain = $plain.ToString(); Quoted = @($quoted); Raw = $raw.ToString() }); [void]$plain.Clear(); [void]$quoted.Clear(); [void]$raw.Clear()
      }
      else { [void]$plain.Append($c); [void]$raw.Append($c) }
    }
    if ($q) { [void]$plain.Append($cur.ToString()); [void]$raw.Append("'") }   # unterminated quote: scan it, do not hide it; the stray quote keeps it from the exemption
    [void]$segs.Add(@{ Plain = $plain.ToString(); Quoted = @($quoted); Raw = $raw.ToString() })
    , $segs
  }

  # --- 0.3.0: no ask for a delete or file write whose every target is inside %TEMP% (a session's scratchpad is
  # under it). %TEMP% only, never another work folder. Only a top-level
  # Bash or PowerShell call (never inside ssh / bash -c / powershell -c: another shell, maybe another host),
  # only a command word and flags known below, every target an absolute path under %TEMP% (D9 spelling rules,
  # no '.' or '..' part, no wildcard right under %TEMP%), and no link (junction or symlink) on the way to a target
  # or, for a recursive or wildcard delete, anywhere under it. Anything else, or any error, asks as before.

  # D9's spelling rules (shell-guards isTopLevel): drop the FileSystem:: provider prefix, \ -> /, and in Bash /c/x -> c:/x.
  function ConvertTo-D9Path([string]$p, [bool]$bash) {
    $p = $p -replace '^(Microsoft\.PowerShell\.Core\\)?FileSystem::', ''
    $p = $p.Replace('\', '/')
    if ($bash -and $p -match '^/([a-zA-Z])(/|$)') { $p = $Matches[1] + ':' + $p.Substring(2) }
    ($p -replace '/{2,}', '/').TrimEnd('/').ToLowerInvariant()
  }
  $TempRoot = $null
  $TempValue = [string]$env:TEMP
  if ($TempValue -and $TempValue -notmatch '[~%$\s]') {
    $n = ConvertTo-D9Path $TempValue $false
    if ($n -match '^[a-z]:/[^/]+/[^/]+') { $TempRoot = $n }   # never a drive root or a top-level folder
  }

  # Words outside quotes; each keeps its quote characters so the caller can tell how it was quoted.
  function Split-Words([string]$s) {
    $w = New-Object System.Collections.ArrayList; $cur = ''; $q = ''; $has = $false
    for ($i = 0; $i -lt $s.Length; $i++) {
      $c = [string]$s[$i]
      if ($q) { $cur += $c; if ($c -ceq $q) { $q = '' } }
      elseif ($c -ceq '"' -or $c -ceq "'") { $q = $c; $cur += $c; $has = $true }
      elseif ($c -match '\s') { if ($has) { [void]$w.Add($cur); $cur = ''; $has = $false } }
      else { $cur += $c; $has = $true }
    }
    if ($q) { return $null }
    if ($has) { [void]$w.Add($cur) }
    , $w
  }

  # A target word -> its D9 path if it is inside %TEMP%, else $null.
  function Get-TempTarget([string]$word, [bool]$bash) {
    if ($word.Contains("'") -and $word.Contains('$')) { return $null }   # single quotes: no expansion
    $p = $word.Replace('"', '').Replace("'", '')
    if ($bash -and $p.Contains('\')) { return $null }   # a bare \ in Bash is an escape; Bash paths use /
    # Only $TEMP (Bash, case-sensitive like Bash) or $env:TEMP (PowerShell, case-insensitive like PowerShell).
    if ($bash) { $p = $p -creplace '\$TEMP(?![A-Za-z0-9_])', $TempValue.Replace('$', '$$') }
    else { $p = $p -replace '\$env:TEMP(?![A-Za-z0-9_])', $TempValue.Replace('$', '$$') }
    if ($p -match '[$%~{}`]') { return $null }
    $n = ConvertTo-D9Path $p $bash
    if (-not $n.StartsWith($TempRoot + '/')) { return $null }
    if ($n -notmatch '^[a-z]:[a-z0-9 _./*?-]+$') { return $null }   # plain names only: no stream (:), bracket, comma
    $parts = $n.Substring($TempRoot.Length + 1).Split('/')
    if ($parts | Where-Object { $_ -eq '' -or $_ -match '[. ]$' }) { return $null }   # '.', '..', '...', 'x. ': Windows drops trailing dots and spaces
    if ($parts[0] -match '[*?]') { return $null }   # a wildcard right under %TEMP% could match all of it
    $n
  }

  # No link on the way from %TEMP% to the target; with $deep, none under it either (capped); for a write, no hard link.
  function Test-NoLinks([string]$target, [bool]$deep, [bool]$write) {
    $parts = $target.Substring($TempRoot.Length + 1).Split('/')
    $p = $TempRoot.Replace('/', '\'); $chain = @($p); $wild = $false
    foreach ($s in $parts) { if ($s -match '[*?]') { $wild = $true; break }; $p = "$p\$s"; $chain += $p }
    $last = $null; $lastDir = $false
    foreach ($x in $chain) {
      try { $a = [IO.File]::GetAttributes($x) } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return $true }
      if ($a -band [IO.FileAttributes]::ReparsePoint) { return $false }
      $last = $x; $lastDir = [bool]($a -band [IO.FileAttributes]::Directory)
    }
    if ($write -and -not $wild -and -not $lastDir -and $last -eq $chain[-1] -and
        (Get-Item -LiteralPath $last -Force).LinkType -eq 'HardLink') { return $false }   # a write through it lands elsewhere too
    if (($deep -or $wild) -and $lastDir) {
      $stack = New-Object System.Collections.Stack; $stack.Push($last); $count = 0
      while ($stack.Count) {
        foreach ($e in [IO.Directory]::EnumerateFileSystemEntries($stack.Pop())) {
          if (++$count -gt 20000) { return $false }
          $a = [IO.File]::GetAttributes($e)
          if ($a -band [IO.FileAttributes]::ReparsePoint) { return $false }
          if ($a -band [IO.FileAttributes]::Directory) { $stack.Push($e) }
        }
      }
    }
    $true
  }

  function Test-TempOnly([string]$raw) {
    try {
      if (-not $TempRoot) { return $false }
      $bash = $Tool -eq 'Bash'
      if (-not $bash -and $Tool -ne 'PowerShell') { return $false }
      if ($raw -match '[^\x20-\x7E]|\\"|`|\$\(|@\(|[(){}<]') { return $false }   # non-ASCII: PowerShell's curly quotes
      $words = Split-Words $raw
      if (-not $words -or $words.Count -lt 2) { return $false }
      foreach ($w in $words) { if ($w.Contains('>') -and $w -notmatch '^(1|2|&|\*)?>>?(/dev/null|&[12]|\$null)$') { return $false } }
      $verb = $words[0].ToLowerInvariant()
      $paths = New-Object System.Collections.ArrayList; $deep = $false; $endOpts = $false; $pos = 0
      if ($bash) {
        if ($verb -ne 'rm' -and $verb -ne 'rmdir') { return $false }
        foreach ($w in $words[1..($words.Count - 1)]) {
          if (-not $endOpts -and $w -eq '--') { $endOpts = $true; continue }
          if ($w -match '^(1|2|&)?>>?(/dev/null|&[12])$') { continue }
          if (-not $endOpts -and $w.StartsWith('-')) {
            if ($verb -eq 'rm' -and $w -cmatch '^-[rRfvdI]+$') { if ($w -cmatch '[rR]') { $deep = $true }; continue }
            if ($verb -eq 'rm' -and $w -match '^--(recursive|force|verbose|dir)$') { if ($w -eq '--recursive') { $deep = $true }; continue }
            if ($verb -eq 'rmdir' -and $w -match '^(-v|--verbose|--ignore-fail-on-non-empty)$') { continue }
            return $false
          }
          [void]$paths.Add($w)
        }
      }
      else {
        $del = $verb -match '^(remove-item|ri|rm|del|erase|rd|rmdir)$'
        $write = $verb -match '^(set-content|clear-content|out-file)$'
        if (-not ($del -or $write)) { return $false }
        if ($write -and $raw.Contains(',')) { return $false }   # Set-Content a, b: the second path would look like the value
        $ws = @($words[1..($words.Count - 1)])
        for ($i = 0; $i -lt $ws.Count; $i++) {
          $w = $ws[$i]; $l = $w.ToLowerInvariant()
          if ($l -match '^[\d*]?>>?\$null$') { continue }
          if ($l.StartsWith('-')) {
            if ($l -match '^-(path|literalpath|lp|pspath|filepath)$') { if (++$i -ge $ws.Count) { return $false }; [void]$paths.Add($ws[$i]); continue }
            if ($l -match '^-(force|fo|for|forc|confirm:\$false|whatif|nonewline|noclobber)$') { continue }
            if ($del -and $l -match '^-(r|re|rec|recu|recur|recurs|recurse)$') { $deep = $true; continue }
            if ($l -match '^-(erroraction|ea)$') { if (++$i -ge $ws.Count -or $ws[$i] -notmatch '^(silentlycontinue|ignore|stop|continue)$') { return $false }; continue }
            if ($write -and $l -match '^-(value|encoding|width)$') { if (++$i -ge $ws.Count -or $ws[$i].StartsWith('-')) { return $false }; continue }
            return $false
          }
          $pos++
          if ($del) { [void]$paths.Add($w); continue }
          if ($pos -eq 1 -and $paths.Count -eq 0) { [void]$paths.Add($w); continue }
          if ($pos -le 2 -and $verb -ne 'clear-content') { continue }   # Set-Content's value, Out-File's encoding
          return $false
        }
        $paths = @($paths | ForEach-Object { $_ -split ',' } | Where-Object { $_ })
        if ($write -and ($paths -match '[*?]')) { return $false }   # a wildcard write could go through a hard link
        if ($del) { $deep = $true }   # PowerShell 5.1 may follow a junction inside a folder even without -Recurse
      }
      if (@($paths).Count -eq 0) { return $false }
      foreach ($w in $paths) {
        $t = Get-TempTarget $w $bash
        if (-not $t) { return $false }
        if (-not (Test-NoLinks $t $deep (-not $bash -and $write))) { return $false }
      }
      $true
    } catch { $false }
  }

  function Find-Destructive([string]$text, [int]$depth) {
    foreach ($seg in (Get-Segments $text)) {
      $t = ($seg.Plain -replace '\s+', ' ').Trim()
      $hit = $null
      if ($t -match $P) { $hit = $Matches[0].Trim() }
      elseif ($t -cmatch $PC) { $hit = $Matches[0].Trim() }
      elseif ($t -match 'out-file' -and $t -notmatch '-append') { $hit = 'Out-File' }
      if ($hit) {
        if ($depth -eq 0 -and $Alone -and (Test-TempOnly $seg.Raw)) { continue }
        return $hit
      }
      # ssh / powershell -c / bash -c: the quoted payload is the real command
      if ($depth -lt 4 -and $t -match $Shell) {
        foreach ($qs in $seg.Quoted) { $r = Find-Destructive $qs ($depth + 1); if ($r) { return $r } }
      }
    }
  }

  # The exemption holds only for a command that is the delete or write alone: an earlier part could redefine
  # TEMP, create a link, cd or remap a drive (review 2026-12-03), and a pipe could feed it anything.
  $Alone = @((Get-Segments $cmd) | Where-Object { $_.Raw.Trim() }).Count -eq 1
  $hit = Find-Destructive $cmd 0
  if ($hit) {
    @{hookSpecificOutput=@{hookEventName='PreToolUse';permissionDecision='ask';permissionDecisionReason="Destructive pattern: $hit"}} | ConvertTo-Json -Compress
  }
  exit 0
} catch { [Console]::Error.WriteLine("guard failed: $_"); exit 2 }
