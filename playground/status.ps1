# Show playground server status (pid, port, RCON, online players, memory).
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
& node (Join-Path $root 'scripts\server.mjs') status
exit $LASTEXITCODE
