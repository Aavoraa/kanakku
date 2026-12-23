# Restarts the Kannaku AI server gracefully: asks it to close the database and stop (with the one-time key it wrote
# to the data folder), waits until it has, then starts the "Kannaku AI server" scheduled task again.
# It never force-kills the server: a hard kill can leave the database files half-written.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$dataDir = 'data'
$port = 4000
$envFile = Join-Path $root '.env'
if (Test-Path $envFile) {
  foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*DATA_DIR\s*=\s*(.+?)\s*$') { $dataDir = $Matches[1].Trim('"') }
    if ($line -match '^\s*PORT\s*=\s*(\d+)\s*$') { $port = [int]$Matches[1] }
  }
}
if (-not [IO.Path]::IsPathRooted($dataDir)) { $dataDir = Join-Path $root $dataDir }
$keyFile = Join-Path $dataDir 'shutdown.key'
$listening = { [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) }

if (& $listening) {
  if (-not (Test-Path $keyFile)) {
    Write-Error "No shutdown key at $keyFile. The running server is an older version: stop it once from Task Manager (node.exe), then run this again."
    exit 1
  }
  $key = (Get-Content $keyFile -Raw).Trim()
  Invoke-WebRequest -UseBasicParsing -Method Post -Uri "http://127.0.0.1:$port/api/v1/internal/shutdown" -Headers @{ 'x-kannaku-shutdown' = $key } -ContentType 'application/json' -Body '{}' | Out-Null
  Write-Output 'Asked the server to stop; waiting for it to close the database...'
  for ($i = 0; $i -lt 30 -and (& $listening); $i++) { Start-Sleep -Seconds 1 }
  if (& $listening) { Write-Error "The server did not stop within 30 seconds. Nothing was forced; check C:\KannakuData\logs\server.log."; exit 1 }
}

$up = {
  param([int]$seconds)
  for ($i = 0; $i -lt $seconds; $i++) {
    Start-Sleep -Seconds 1
    try { if ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://127.0.0.1:$port/api/v1/status").StatusCode -eq 200) { return $true } } catch { }
  }
  return $false
}
# The scheduled task normally starts it. If the task does not (it once failed silently and the site stayed down),
# start the same hidden launcher directly, so a restart never leaves the server off.
schtasks /run /tn "Kannaku AI server" 2>&1 | Out-Null
if (& $up 60) { Write-Output 'Kannaku AI is running again.'; exit 0 }
Write-Output 'The scheduled task did not start it; starting the server directly...'
Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$(Join-Path $PSScriptRoot 'start-server-hidden.vbs')`"" -WindowStyle Hidden
if (& $up 90) { Write-Output 'Kannaku AI is running again (started directly).'; exit 0 }
Write-Error 'The server did not come back. Double-click scripts\start-server-hidden.vbs, and see logs\server.log in the data folder.'
exit 1
