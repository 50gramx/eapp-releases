# Self-test for the helpers in epnd-autoupdate.ps1. Loads only the seven
# helper functions (the updater's main body runs on load, so it is not
# dot-sourced) and checks that a hang is cut at its limit and that a missing
# task returns instead of blocking. Read-only: it never touches a real task.
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\test_autoupdate_helpers.ps1
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$target = Join-Path $here 'epnd-autoupdate.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($target, [ref]$null, [ref]$null)
$fns = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in 'Invoke-Timed', 'Invoke-Schtasks', 'Get-InFlightBuild', 'Test-RepairsStalled', 'Get-GramProcess', 'Invoke-Guest', 'Add-GuestControllerRoom' }, $false)
if (@($fns).Count -ne 7) { throw 'helpers not found in epnd-autoupdate.ps1' }
foreach ($f in $fns) { Invoke-Expression $f.Extent.Text }

$fail = 0
$r = Invoke-Timed -Seconds 3 -Block { Start-Sleep -Seconds 30; 'late' }
if (-not $r.TimedOut) { Write-Host 'FAIL: a hung block was not cut at its limit'; $fail++ } else { Write-Host 'ok: hung block cut at limit' }
$r2 = Invoke-Timed -Seconds 20 -Arguments @('x') -Block { param($a) "got:$a" }
if ($r2.TimedOut -or ($r2.Output -join '') -ne 'got:x') { Write-Host 'FAIL: argument passing / normal return'; $fail++ } else { Write-Host 'ok: arguments and normal return' }
if (Invoke-Schtasks -Verb run -TaskName 'NoSuchTask-epnd-selftest' -Seconds 15) { Write-Host 'FAIL: missing task reported success'; $fail++ } else { Write-Host 'ok: missing task returns false' }
if (@(Get-Job).Count -ne 0) { Write-Host 'FAIL: stray background jobs left behind'; $fail++ } else { Write-Host 'ok: no stray jobs' }

# A running program is found with its path, and one that is not running gives nothing.
$me = Get-Process -Id $PID
$found = @(Get-GramProcess -Name $me.ProcessName | Where-Object { $_.ProcessId -eq $PID })
if ($found.Count -ne 1 -or $found[0].ExecutablePath -ne $me.Path) { Write-Host 'FAIL: a running program was not found'; $fail++ } else { Write-Host 'ok: a running program is found with its path' }
if (@(Get-GramProcess -Name 'no-such-epnd-selftest').Count -ne 0) { Write-Host 'FAIL: found a program that is not running'; $fail++ } else { Write-Host 'ok: a program that is not running gives nothing' }

# The guest script reaches the guest whole, and a limit that is not the shipped one is left alone.
$GuestRoomScript = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$GuestRoomScript' }, $false)[0].Right.Expression.Value
if ($GuestRoomScript -match '"') { Write-Host 'FAIL: a double quote ends the guest script early'; $fail++ } else { Write-Host 'ok: the guest script holds no double quote' }
$said = Add-GuestControllerRoom -Script ($GuestRoomScript -replace '134217728', 'no-such-limit')
if ($said -notin 'guest not running', 'no answer', 'looked') { Write-Host "FAIL: the guest script did not run as written: $said"; $fail++ } else { Write-Host "ok: guest script ($said)" }

# Which kept download is finished first: a half one, never a whole one (24 Dec 2026).
$pd = Join-Path ([System.IO.Path]::GetTempPath()) ("epnd-selftest-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $pd | Out-Null
try {
  $part = Join-Path $pd 'update-download-aaaa.part'
  Set-Content -Path $part -Value 'whole build' -Encoding ascii
  $sha = (Get-FileHash -Path $part -Algorithm SHA256).Hash.ToLower()
  Set-Content -Path "$part.want" -Value @($sha, 'https://example.invalid/epnd.exe') -Encoding ascii
  if (Get-InFlightBuild -PartHome $pd -Installed 'other') { Write-Host 'FAIL: a finished download held back the newest build'; $fail++ } else { Write-Host 'ok: a finished download does not hold back the newest build' }
  Set-Content -Path $part -Value 'half' -Encoding ascii
  $f = Get-InFlightBuild -PartHome $pd -Installed 'other'
  if (-not $f -or $f.Want -ne $sha) { Write-Host 'FAIL: a half download was not continued'; $fail++ } else { Write-Host 'ok: a half download is continued' }
  # A run that died in the repairs lets the next one update first; a finished one does not.
  foreach ($case in @(@('start', $true), @('repairs-last', $true), @('repairs-overran', $true), @('download', $false), @('done rc=0', $false))) {
    Set-Content -Path (Join-Path $pd 'updater-progress.json') -Value ('{"step":"' + $case[0] + '"}') -Encoding ascii
    if ((Test-RepairsStalled -EpnHome $pd) -ne $case[1]) { Write-Host "FAIL: after a run that ended at $($case[0])"; $fail++ } else { Write-Host "ok: after a run that ended at $($case[0])" }
  }
  Remove-Item (Join-Path $pd 'updater-progress.json')
  if (Test-RepairsStalled -EpnHome $pd) { Write-Host 'FAIL: a first run skipped its repairs'; $fail++ } else { Write-Host 'ok: a first run repairs first' }
} finally { Remove-Item -Recurse -Force $pd -ErrorAction SilentlyContinue }
if ($fail -gt 0) { exit 1 }
exit 0
