# Close the playground GUI client (window close, then force fallback).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
& node (Join-Path $root 'scripts\client.mjs') stop
exit $LASTEXITCODE
