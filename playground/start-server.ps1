# Start the playground NeoForge 1.21.1 modded server (background process).
# Usage: .\start-server.ps1 [-TimeoutSeconds 420]
param([int]$TimeoutSeconds = 420)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
& node (Join-Path $root 'scripts\server.mjs') start --timeout $TimeoutSeconds
exit $LASTEXITCODE
