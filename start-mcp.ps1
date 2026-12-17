# Start the unified minecraft-agent-mux MCP Streamable HTTP server in the background.
# Usage: .\start-mcp.ps1 [-Port 8767]
param([int]$Port = 8767, [string]$HostAddress = '127.0.0.1')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
& node scripts/start-mcp.mjs --port $Port --host $HostAddress
exit $LASTEXITCODE
