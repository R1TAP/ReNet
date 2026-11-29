param(
  [Parameter(Mandatory)][int]$ParentId,
  [Parameter(Mandatory)][int]$RelayId,
  [Parameter(Mandatory)][string]$RelayPath,
  [Parameter(Mandatory)][long]$StartedAfter
)

$relay = Get-Process -Id $RelayId -ErrorAction SilentlyContinue
if (-not $relay -or $relay.Path -ne $RelayPath) { exit }
if (([DateTimeOffset]$relay.StartTime).ToUnixTimeMilliseconds() -lt $StartedAfter) { exit }

# Keep a handle to the original process, even if the PID is later reused.
$null = $relay.Handle
$parent = Get-Process -Id $ParentId -ErrorAction SilentlyContinue
if ($parent) {
  try { $parent.WaitForExit() } catch {}
}
try {
  if (-not $relay.HasExited) { $relay.Kill() }
} catch {}
