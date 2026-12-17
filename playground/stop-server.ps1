# Stop the playground server (graceful RCON stop, then force fallback).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
& node (Join-Path $root 'scripts\server.mjs') stop
exit $LASTEXITCODE
