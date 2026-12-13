$q = 'index,name,memory.used,memory.free,memory.total,utilization.gpu,temperature.gpu,pcie.link.gen.current,pcie.link.width.current,pcie.link.width.max'
try { $out = & nvidia-smi "--query-gpu=$q" --format=csv,noheader,nounits; if ($LASTEXITCODE -ne 0) { throw "exit code $LASTEXITCODE" } }
catch { Write-Host "ERROR: nvidia-smi failed: $_" -ForegroundColor Red; exit 1 }
$warn = @()
$rows = foreach ($line in @($out)) {
    $f = $line -split ',\s*'
    $free = [double]$f[3] / 1024
    if ($free -lt 0.5) { $warn += "GPU $($f[0]) $($f[1]) has only $([math]::Round($free,2)) GB free" }
    [pscustomobject]@{ Index = $f[0]; Name = $f[1]
        'Used GB' = [math]::Round([double]$f[2]/1024,2); 'Free GB' = [math]::Round($free,2); 'Total GB' = [math]::Round([double]$f[4]/1024,2)
        'Util %' = $f[5]; 'Temp C' = $f[6]; 'PCIe gen' = $f[7]; 'Width' = "$($f[8])/$($f[9])" }
}
$rows | Format-Table -AutoSize | Out-String -Width 200 | Write-Host
Write-Host 'Note: nvidia-smi index order is PCI bus order and may differ from LM Studio''s GPU numbering.'
$os = Get-CimInstance Win32_OperatingSystem
$tot = $os.TotalVisibleMemorySize / 1MB; $used = $tot - $os.FreePhysicalMemory / 1MB
Write-Host ("RAM: {0:N2} GB used / {1:N2} GB total" -f $used, $tot)
if ($used -gt 20) { $warn += "RAM used $([math]::Round($used,1)) GB > 20 GB" }
if ($warn) { "WARN: " + ($warn -join '; ') } else { 'PASS' }
