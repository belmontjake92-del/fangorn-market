# Fangorn Market autopilot: one batch of signed-price trading on both testnets.
#
# Runs the Heartwood agent on Robinhood Chain and Arbitrum Sepolia side by side
# (29 ticks, 2 minutes apart, so just under an hour), then exits. Windows Task
# Scheduler starts it every hour (see install-autopilot.ps1). Signed prices are
# recorded every tick and committed to the Grove in batches of 90.
#
# Each chain appends straight to its own daily log as it runs:
#   .data\logs\autopilot-<network>-YYYY-MM-DD.log

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root "services\agent-runtime"
$logDir = Join-Path $root ".data\logs"
New-Item -ItemType Directory -Force $logDir | Out-Null
$day = Get-Date -Format "yyyy-MM-dd"

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = "C:\Program Files\nodejs\node.exe" }

$env:TICKS = "29"
$env:INTERVAL_MS = "120000"
$env:PUBLISH_EVERY = "90"
$env:NODE_NO_WARNINGS = "1"

$runs = foreach ($network in @("robinhood", "arbitrumSepolia")) {
  $log = Join-Path $logDir "autopilot-$network-$day.log"
  Add-Content $log ("`n==== run started {0} ====" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"))
  $env:NETWORK = $network
  # cmd's >> appends as the agent prints, so the log is useful even mid-run.
  $p = Start-Process -FilePath "cmd.exe" -WorkingDirectory $runtime -WindowStyle Hidden -PassThru `
    -ArgumentList "/c", "`"`"$node`" --env-file=../../.env --import tsx src/scripts/run-signed-agent.ts >> `"$log`" 2>&1`""
  [pscustomobject]@{ Network = $network; Log = $log; Process = $p }
}

foreach ($r in $runs) {
  try {
    $r.Process.WaitForExit()
    $code = $r.Process.ExitCode
  } catch {
    $code = "unknown ($($_.Exception.Message))"
  }
  Add-Content $r.Log ("==== run finished {0}, exit code {1} ====" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $code)
}
