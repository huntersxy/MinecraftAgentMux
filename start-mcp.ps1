# Start the unified minecraft-agent-mux MCP Streamable HTTP server in the background.
# Usage: .\start-mcp.ps1 [-Port 8767] [-Toolsets all|compact|assistant]
param([int]$Port = 8767, [string]$HostAddress = '127.0.0.1', [string]$Toolsets = 'all')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
$env:MC_AGENT_TOOLSETS = $Toolsets
& node scripts/start-mcp.mjs --port $Port --host $HostAddress
exit $LASTEXITCODE
