
param(

    [ValidateSet('inkling', 'qwen')][string]$Profile = 'inkling',
    [int]$Ctx = 0,
    [int]$Batch = 0,
    [ValidateSet('q8_0', 'f16')][string]$KV = 'q8_0',
    [string]$TS = '',
    [ValidateSet('cuda12', 'cuda13')][string]$Cuda = 'cuda12',
    [string]$Reasoning = 'medium',
    [int]$Port = 8080,
    [string]$MmprojDevice = 'CUDA1',
    [string]$Build = '',
    [int]$IdleMinutes = 30,
    [switch]$NoMtp,
    [switch]$NoEvict,
    [switch]$Stop,


    [string]$ModelFile = '',
    [string]$Mmproj = '',
    [string]$Draft = '',
    [string]$Extra = '',
    [switch]$DryRun,
    [string]$ModelsDir = (Join-Path $env:USERPROFILE 'models'),
    [string]$LlamaDir = (Join-Path $env:USERPROFILE 'llama.cpp')
)
$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$Ink = Join-Path $ModelsDir 'Inkling-2-Mini-GGUF'; $QwenDir = Join-Path $ModelsDir 'Qwen3.8-27B-GGUF'
$P = @{


    inkling = @{ Build = 'tp75d8ca1'; Ctx = 49152; Batch = 512; TS = '50,50'; SM = 'tensor'; Mtp = $false
        Model = "$Ink\Inkling-2-Mini-IQ4_NL.gguf"; Mmproj = "$Ink\mmproj-F16.gguf"; Extra = @('--no-mmproj-offload')
        Sampling = @('--temp', '1.0', '--top-k', '0', '--top-p', '1.0') }

    qwen = @{ Build = 'b12121'; Ctx = 32768; Batch = 1024; TS = '52,48'; SM = 'layer'; Mtp = $true
        Model = "$QwenDir\Qwen3.8-27B-Q4_K_M.gguf"; Mmproj = "$QwenDir\mmproj-Qwen3.8-27B-BF16.gguf"; Extra = @()
        Sampling = @('--temp', '1.0', '--top-k', '20', '--top-p', '0.95') }
}[$Profile]
if (-not $Ctx) { $Ctx = $P.Ctx }; if (-not $Batch) { $Batch = $P.Batch }; if (-not $TS) { $TS = $P.TS }; if (-not $Build) { $Build = $P.Build }
$Exe = Join-Path $LlamaDir "$Build-$Cuda\bin\llama-server.exe"

$args2 = @(
    '-m', "`"$($P.Model)`"", '--mmproj', "`"$($P.Mmproj)`"", '-mmdev', $MmprojDevice,
    '--host', '127.0.0.1', '--port', $Port, '-c', $Ctx, '-b', $Batch, '-ub', $Batch,
    '-fa', 'on', '-ctk', $KV, '-ctv', $KV, '-lm', 'none', '-ngl', 'all', '-sm', $P.SM, '-ts', $TS, '-fit', 'off',
    '--metrics',
    '--parallel', '1', '--jinja', '--reasoning-format', 'deepseek', '--reasoning-effort', $Reasoning
) + $P.Sampling + @('--min-p', '0', '--repeat-penalty', '1.0', '--presence-penalty', '0') + $P.Extra
if ($P.Mtp -and -not $NoMtp) { $args2 += @('--spec-type', 'draft-mtp', '--spec-draft-n-max', '3') }
if ($ModelFile) {
    $args2 = @('-m', "`"$ModelFile`"") + $(if ($Mmproj) { @('--mmproj', "`"$Mmproj`"", '-mmdev', $MmprojDevice) }) + $args2[6..($args2.Count - 1)]
    if ($Draft) { $args2 += @('-md', "`"$Draft`"") }
}
$args2 += @($Extra -split '\s+' | Where-Object { $_ })
if ($DryRun) { Write-Host "Starting: $Exe $($args2 -join ' ')"; exit 0 }

function Stop-Llama {
    $p = @(Get-Process llama-server -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$LlamaDir\*" })
    if ($ModelFile) {
        $mine = @(Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'" | Where-Object { $_.CommandLine -match "--port $Port(\s|$)" }).ProcessId
        if (@($p | Where-Object { $mine -notcontains $_.Id }).Count) { Write-Host "Another llama-server is running; not stopping it (-ModelFile)." -ForegroundColor Red; exit 1 }
    }
    foreach ($x in $p) { $x.Kill(); $x.WaitForExit(15000) | Out-Null }
    return $p.Count
}
if ($Stop) { Write-Host "Stopped $(Stop-Llama) llama-server process(es)."; exit 0 }

if (Stop-Llama) { Write-Host 'Stopped the previous llama-server.' }



if (Get-Process 'LM Studio' -ErrorAction SilentlyContinue) {
    if ($NoEvict) {

        $ps = (cmd /c "`"$env:USERPROFILE\.lmstudio\bin\lms.exe`" ps 2>&1") -join ' '
        if ($ps -notmatch 'No models are currently loaded') { Write-Host 'LM Studio has a model loaded; not unloading it (-NoEvict).' -ForegroundColor Red; exit 1 }
    } else {
        & "$env:USERPROFILE\.lmstudio\bin\lms.exe" unload --all | Out-Null
        Write-Host 'Unloaded LM Studio models (VRAM).'
        Start-Sleep -Seconds 3
    }
}
$gpu = @(& nvidia-smi --query-gpu=index,memory.used --format=csv,noheader,nounits)

if ($LASTEXITCODE -ne 0 -or $gpu.Count -eq 0 -or @($gpu | Where-Object { $_ -notmatch '^\d+,\s*\d+$' }).Count) { Write-Host "nvidia-smi failed (exit $LASTEXITCODE): $($gpu -join ' '). Can't check that VRAM is free." -ForegroundColor Red; exit 1 }
$busy = @($gpu | Where-Object { [int](($_ -split ',\s*')[1]) -gt 2048 })
if ($busy) { Write-Host "A GPU still has more than 2 GB in use (index,MiB: $($busy -join '; ')). Close the other model first." -ForegroundColor Red; exit 1 }
Add-Type -AssemblyName System.Net.Http
$h = New-Object System.Net.Http.HttpClient

$logDir = Join-Path $Root 'llama-logs'; New-Item -ItemType Directory -Force $logDir | Out-Null
$stamp = Get-Date -Format yyyyMMdd-HHmmss
$out = Join-Path $logDir "llama-server-$stamp.log"; $err = Join-Path $logDir "llama-server-$stamp.err.log"
Write-Host "Starting: $Exe $($args2 -join ' ')"


$cl = "cmd /d /s /c `"set `"LLAMA_API_KEY=`" & `"$Exe`" $($args2 -join ' ') >`"$out`" 2>`"$err`"`""
$si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly
$w = Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{ CommandLine = $cl; CurrentDirectory = (Split-Path $Exe); ProcessStartupInformation = $si }
if ($w.ReturnValue -ne 0) { Write-Host "Win32_Process.Create failed (code $($w.ReturnValue))." -ForegroundColor Red; exit 1 }
try { $p = Get-Process -Id $w.ProcessId; $null = $p.Handle } catch { $p = $null }
$h.Timeout = [TimeSpan]::FromSeconds(3)
$deadline = (Get-Date).AddSeconds(300)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 1000
    if (-not $p -or $p.HasExited) { Write-Host "llama-server exited (code $(if ($p) { $p.ExitCode })). Last log lines:" -ForegroundColor Red; Get-Content $err -Tail 25; exit 1 }
    try { $r = $h.GetAsync("http://127.0.0.1:$Port/health").GetAwaiter().GetResult(); if ($r.IsSuccessStatusCode) {
            $lp = (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($w.ProcessId) AND Name='llama-server.exe'").ProcessId
            Write-Host "Ready: http://127.0.0.1:$Port (pid $lp), log $err" -ForegroundColor Green
            if ($IdleMinutes -gt 0) {
                $wd = "powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Root\idle-stop.ps1`" -LlamaPid $lp -Port $Port -IdleMinutes $IdleMinutes -LlamaDir `"$LlamaDir`""
                $ww = if ($lp) { Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{ CommandLine = $wd; CurrentDirectory = $Root; ProcessStartupInformation = $si } }
                if ($ww.ReturnValue -eq 0) { Write-Host "Idle stop after $IdleMinutes min (idle-stop.ps1 pid $($ww.ProcessId))." }
                else { Write-Host "Could not start idle-stop.ps1; llama-server runs until stopped." -ForegroundColor Yellow }
            }
            & nvidia-smi --query-gpu=index,name,memory.used,memory.free --format=csv,noheader
            exit 0 } } catch {}
}
Write-Host 'Timed out after 300 s waiting for /health.' -ForegroundColor Red; Get-Content $err -Tail 25; exit 1
