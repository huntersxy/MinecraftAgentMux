# Stop the background minecraft-agent-mux MCP server and verify the port is released.
# Usage: .\stop-mcp.ps1 [-Port 8767]
param([int]$Port = 0)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
if ($Port -gt 0) { & node scripts/stop-mcp.mjs --port $Port } else { & node scripts/stop-mcp.mjs }
exit $LASTEXITCODE
