# Table-driven test for destructive-guard.ps1 (Windows PowerShell 5.1, no Pester).
# Run: powershell.exe -NoProfile -ExecutionPolicy Bypass -File plugins\fleet-win\hooks\guard.test.ps1
# Each line: "+ command" must prompt (JSON "ask" + "Destructive pattern"), "- command" must stay silent.
# <NL> stands for a newline.
# Second table: "+B"/"-B" run as tool Bash, "+P"/"-P" as tool PowerShell. Placeholders: <FX> a fixture folder
# under %TEMP% (Windows spelling), <FXB> the same in Bash spelling (/c/...), <TEMP> %TEMP%, <PARENT> its parent,
# <RSQ> a right single curly quote (PowerShell reads it as a quote). The fixture holds a\file.txt, f.txt, lnk
# (a junction to another folder under %TEMP%) and hl.txt (a hard link to a file in that folder).
$guard = Join-Path $PSScriptRoot 'destructive-guard.ps1'
$table = @'
+ git push -f origin main
+ git push origin main --force
+ git push -fu origin feature
+ git push --mirror backup
+ git push origin --delete old-branch
+ git push origin :old-branch
+ git push origin +main
+ git reset --hard HEAD~1
+ git clean -fd
+ git branch -D stale
+ git checkout -- .
+ git stash drop
+ git stash clear
+ Set-Content notes.txt hello
+ Clear-Content app.log
+ Get-Date | Out-File stamp.txt
+ Remove-Item C:\tmp\x.txt -Force
+ ri x.txt -fo
+ rm -rf ./build
+ rm -r olddir
+ rd /s /q C:\tmp\x
+ del /q C:\tmp\*.log
+ ssh root@host.example 'pct destroy 105'
+ ssh root@host.example "qm destroy 100 --purge"
+ ssh root@host.example 'ls /tmp; zfs destroy tank/data'
+ ssh root@host.example "pct exec 210 -- bash -c 'rm -rf /srv/data'"
+ pct rollback 100 snap1
+ qmrestore backup.vma 100
+ qm create 120 --archive backup.vma
+ vzdump 100 --prune-backups keep-last=1
+ pvesm free local:backup/x
+ lvremove -y vg0/data
+ lvresize -L -5G vg0/data
+ vgremove vg0
+ pvremove /dev/sdb
+ zpool destroy tank
+ mkfs.ext4 /dev/sdb1
+ wipefs -a /dev/sdb
+ dd if=/dev/zero of=/dev/sdb bs=1M
+ sgdisk --zap-all /dev/sdb
+ blkdiscard /dev/sdb
+ Remove-NetFirewallRule -Name AllowSSH
+ netsh advfirewall set allprofiles state off
+ Set-NetFirewallProfile -Profile Domain -Enabled False
+ schtasks /delete /tn Backup /f
+ Unregister-ScheduledTask -TaskName Backup -Confirm:$false
+ Restart-Computer -Force
+ vssadmin delete shadows /all
+ reg delete HKCU\Software\Foo /f
+ Remove-VM -Name test -Force
+ rclone sync /data remote:backup
+ restic forget --keep-last 3 --prune
+ powershell -EncodedCommand SQBFAFgA
+ powershell -c "Remove-Item x -Force"
+ git status<NL>git push -f origin main
+ ls && git reset --hard
- git log --format=%H
- date +%format
- git push origin main
- git push -u origin feature
- git branch -d merged-branch
- git status
- git stash pop
- git checkout main
- Get-ChildItem
- Get-Content a.txt | Select-Object -First 5
- Get-Date | Out-File -Append stamp.txt
- ssh root@host.example 'pct list'
- ssh root@host.example "zfs list"
- pct list
- restic snapshots
- reg query HKLM\Software\Foo
- Get-NetFirewallRule -Name AllowSSH
'@
$tempTable = @'
-B rm -rf "$TEMP/fleetwin-none"
-B rm -rf $TEMP/fleetwin-none 2>/dev/null
-B rm -f "$TEMP"/fleetwin-none/file.txt
-B rm -rf <FXB>/a
-B rm <FXB>/a/file.txt
-B rm -rf <FXB>/a/*
-B rm -rf -- <FXB>/a <FXB>/f.txt
-P Remove-Item -Recurse -Force <FX>\a
-P Remove-Item "$env:TEMP\fleetwin-none" -Recurse -Force -ErrorAction SilentlyContinue
-P Remove-Item -LiteralPath <FX>\a,<FX>\f.txt -Recurse
-P Remove-Item <FX>\a, <FX>\f.txt -Recurse 2>$null
-P ri <FX>\a -r -fo
-P Set-Content <FX>\f.txt hello
-P Set-Content -Path <FX>\f.txt -Value hello -Encoding utf8
-P Out-File <FX>\stamp.txt
-P Clear-Content -Path <FX>\f.txt
+B rm -rf "$TEMP/fleetwin-none" && git status
+P Get-Date | Out-File <FX>\stamp.txt
+B rm -rf ${TEMP}/fleetwin-none
+P Remove-Item -Recurse -Force '<FX>\x<RSQ>; Remove-Item -Recurse -Force \work\projects; <RSQ>'
+P Set-Content -Path <FX>\f.txt, C:\Users\x\.bashrc -Value evil
+P Set-Content <FX>\f.txt, C:\Users\x\.bashrc
+P Set-Content <FX>\f.txt -Value hi >D:\work\x.txt
+P Set-Content <FX>\f.txt hi>D:\work\x.txt
+P Out-File <FX>\f.txt 2>D:\work\x.txt
+P $env:TEMP += '\..\..\..'; Remove-Item $env:TEMP\Documents -Recurse -Force
+P si env:TEMP C:\Users\someone; Remove-Item $env:TEMP\Documents -Recurse -Force
+B TEMP+=/../../../..; rm -rf $TEMP/x
+B read TEMP <<< /c/Windows; rm -rf $TEMP/x
+B for TEMP in /c/Users/someone; do<NL>rm -rf $TEMP/Documents; done
+B TEMP=/c/Users rm -rf $TEMP/x
+P New-Item -ItemType Junction -Path <FX>\j -Target C:\Users\x\Documents; Remove-Item <FX>\j\* -Recurse -Force
+B rm -rf $temp/c/Users/x/Documents
+B rm -rf $TMP/x
+P Remove-Item "$env:TEMP\. " -Force
+P Remove-Item "$env:TEMP\..." -Recurse
+P Remove-Item "<FX>\x. \..\.." -Recurse
+P Remove-Item <FX>\a:stream -Force
+P Set-Content <FX>\hl.txt hi
+P Set-Content <FX>\*.txt evil
+P Clear-Content <FX>\h*
+P Remove-Item <FX> -Force
+P Set-Content <FX>\x.txt -Value -LiteralPath C:\Users\x\.bashrc
+B rm -rf "$TEMP"
+B rm -rf "$TEMP/"
+B rm -rf "$TEMP/."
+B rm -rf "$TEMP/.."
+B rm -rf "$TEMP/x/../.."
+B rm -rf "$TEMP/../x"
+P Remove-Item $env:TEMP -Recurse -Force
+P Remove-Item -Recurse -Force <PARENT>
+P Remove-Item -Recurse -Force <PARENT>\x
+P Remove-Item -Recurse -Force <TEMP>2\x
+B rm -rf "${TEMP}2/x"
+B rm -rf "$TEMPX/y"
+B rm -rf "$TEMP"/*
+B rm -rf "$TEMP"/{x,../y}
+P Remove-Item $env:TEMP\* -Recurse
+B rm -rf <FXB>/lnk
+B rm -rf <FXB>/lnk/inner
+B rm -rf <FXB>
+P Remove-Item -Recurse -Force <FX>
+P Set-Content <FX>\lnk\x.txt hi
+B rm -rf "$TEMP/x" D:/work/projects
+B rm -rf "$TEMP/x"; rm -rf ./build
+B cd "$TEMP" && rm -rf x
+B bash -c "rm -rf $TEMP/x"
+B ssh host 'rm -rf /tmp/x'
+ rm -rf "$TEMP/x"
+B rm -rf /tmp/x
+B rm -rf D:/work/x
+B rm -rf <FX>\a
+B TEMP=/c/Windows; rm -rf "$TEMP/System32"
+B export TEMP=/c; rm -rf $TEMP/x
+B rm -rf --no-preserve-root "$TEMP/x"
+B rmdir -p "$TEMP/a/b"
+B rm -rf "$TEMP/x" > F:/out.txt
+B rm -rf $(echo $TEMP)/x
+B rm -rf %TEMP%/x
+B rm -rf ~/x
+P Remove-Item '$env:TEMP\x' -Recurse
+P Remove-Item -Recurse <FXB>/a
+P Remove-Item $TEMP\x -Recurse
+P Remove-Item -Recurse -Force <FX>\a -Filter *.log
+P Remove-Item (Join-Path $env:TEMP x) -Recurse
+P Set-Content D:\work\x.txt hi
+P Set-Content <FX>\f.txt hi extra
+P Clear-Content <FX>\f.txt extra
+P Get-Date | Out-File D:\work\stamp.txt
+P git reset --hard; Remove-Item <FX>\a -Recurse
'@
# The fixture: a\file.txt, f.txt, and lnk, a junction to a second folder (with inner\) under %TEMP%.
$id = [guid]::NewGuid().ToString('N').Substring(0, 8)
$fx = Join-Path $env:TEMP "fleetwin-test-$id"; $away = Join-Path $env:TEMP "fleetwin-away-$id"
New-Item -ItemType Directory -Force "$fx\a", "$away\inner" | Out-Null
Set-Content "$fx\a\file.txt" x; Set-Content "$fx\f.txt" x
New-Item -ItemType Junction -Path "$fx\lnk" -Target $away | Out-Null
Set-Content "$away\real.txt" x; New-Item -ItemType HardLink -Path "$fx\hl.txt" -Target "$away\real.txt" | Out-Null
$fxb = '/' + $fx.Substring(0, 1).ToLower() + $fx.Substring(2).Replace('\', '/')
$temp = $env:TEMP.TrimEnd('\'); $parent = Split-Path $temp
$lines = @(($table -split "`r?`n") | Where-Object { $_.Trim() }) + @(($tempTable -split "`r?`n") | Where-Object { $_.Trim() } |
  ForEach-Object { $_.Replace('<FXB>', $fxb).Replace('<FX>', $fx).Replace('<PARENT>', $parent).Replace('<TEMP>', $temp).Replace('<RSQ>', [string][char]0x2019) })
$nok = 0; $nbad = 0
foreach ($line in $lines) {
  $want = $line.Substring(0, 1)
  $tool = @{ 'B' = 'Bash'; 'P' = 'PowerShell' }[[string]$line[1]]
  $cmd = $line.Substring($(if ($tool) { 3 } else { 2 })).Replace('<NL>', "`n")
  $in = @{ tool_input = @{ command = $cmd } }; if ($tool) { $in.tool_name = $tool }
  $json = $in | ConvertTo-Json -Compress
  $out = ($json | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $guard) -join ''
  $code = $LASTEXITCODE
  $hit = $code -eq 0 -and $out -match '"permissionDecision":"ask"' -and $out -match 'Destructive pattern: \S'
  $ok = ($code -eq 0) -and $(if ($want -eq '+') { $hit } else { -not $out })
  if ($ok) { $nok++ } else { $nbad++; Write-Host "FAIL (want $want, exit $code): $cmd`n     got: $out" }
}
[IO.Directory]::Delete("$fx\lnk")   # the junction itself, never what it points to
Remove-Item -LiteralPath $fx, $away -Recurse -Force
# Bad input must fail closed (hook config has onFailure: block).
'not json' | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $guard 2>$null
if ($LASTEXITCODE -eq 2) { $nok++ } else { $nbad++; Write-Host "FAIL: malformed JSON exited $LASTEXITCODE, want 2" }
Write-Host "$nok passed, $nbad failed"
exit ([int]($nbad -gt 0))
