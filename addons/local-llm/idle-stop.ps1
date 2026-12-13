
param([Parameter(Mandatory = $true)][int]$LlamaPid, [int]$Port = 8080, [int]$IdleMinutes = 30, [string]$LlamaDir = (Join-Path $env:USERPROFILE 'llama.cpp'))
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http
$h = New-Object System.Net.Http.HttpClient; $h.Timeout = [TimeSpan]::FromSeconds(5)
$log = Join-Path $PSScriptRoot 'llama-logs\idle-stop.log'
function Log($m) { Add-Content $log "$(Get-Date -Format s) llama-server pid ${LlamaPid}: $m" }
Log "watching; stops it after $IdleMinutes idle minutes"
$last = Get-Date; $sig = ''
while ($true) {
    Start-Sleep -Seconds 30
    $p = Get-Process -Id $LlamaPid -ErrorAction SilentlyContinue
    if (-not $p -or $p.Path -notlike "$LlamaDir\*") { Log 'gone; watchdog exits'; exit 0 }
    try {
        $m = $h.GetStringAsync("http://127.0.0.1:$Port/metrics").GetAwaiter().GetResult()
        $now = @($m -split "`n" | Where-Object { $_ -match '^llamacpp:(n_decode_total|prompt_tokens_total|tokens_predicted_total|requests_processing|requests_deferred) ' }) -join ' '
        $busy = $m -match '(?m)^llamacpp:requests_processing [1-9]'
    } catch { $now = "no answer $(Get-Date)"; $busy = $true }
    if ($busy -or $now -ne $sig) { $sig = $now; $last = Get-Date; continue }

    if (((Get-Date) - $last).TotalMinutes -ge $IdleMinutes) { $p.Kill(); $p.WaitForExit(15000) | Out-Null; Log "idle $IdleMinutes min; stopped it"; exit 0 }
}
