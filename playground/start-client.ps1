# Start the visible NeoForge 1.21.1 GUI client (offline account Boss) and auto-join 127.0.0.1:25565.
# Usage: .\start-client.ps1 [-Heap 1536M] [-Port 25565] [-Username Boss] [-Width 1280] [-Height 720] [-NoQuickPlay]
param(
  [string]$Heap = '1536M',
  [int]$Port = 25565,
  [string]$Username = 'Boss',
  [int]$Width = 1280,
  [int]$Height = 720,
  [switch]$NoQuickPlay
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$nodeArgs = @((Join-Path $root 'scripts\client.mjs'), 'start', '--heap', $Heap, '--port', "$Port", '--username', $Username, '--width', "$Width", '--height', "$Height")
if ($NoQuickPlay) { $nodeArgs += '--no-quickplay' }
& node @nodeArgs
exit $LASTEXITCODE
