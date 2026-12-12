# Self-test for the bounded helpers in epnd-autoupdate.ps1. Loads only the two
# helper functions (the updater's main body runs on load, so it is not
# dot-sourced) and checks that a hang is cut at its limit and that a missing
# task returns instead of blocking. Read-only: it never touches a real task.
# Run: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\test_autoupdate_helpers.ps1
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$target = Join-Path $here 'epnd-autoupdate.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($target, [ref]$null, [ref]$null)
$fns = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in 'Invoke-Timed', 'Invoke-Schtasks' }, $false)
if (@($fns).Count -ne 2) { throw 'helpers not found in epnd-autoupdate.ps1' }
foreach ($f in $fns) { Invoke-Expression $f.Extent.Text }

$fail = 0
$r = Invoke-Timed -Seconds 3 -Block { Start-Sleep -Seconds 30; 'late' }
if (-not $r.TimedOut) { Write-Host 'FAIL: a hung block was not cut at its limit'; $fail++ } else { Write-Host 'ok: hung block cut at limit' }
$r2 = Invoke-Timed -Seconds 20 -Arguments @('x') -Block { param($a) "got:$a" }
if ($r2.TimedOut -or ($r2.Output -join '') -ne 'got:x') { Write-Host 'FAIL: argument passing / normal return'; $fail++ } else { Write-Host 'ok: arguments and normal return' }
if (Invoke-Schtasks -Verb run -TaskName 'NoSuchTask-epnd-selftest' -Seconds 15) { Write-Host 'FAIL: missing task reported success'; $fail++ } else { Write-Host 'ok: missing task returns false' }
if (@(Get-Job).Count -ne 0) { Write-Host 'FAIL: stray background jobs left behind'; $fail++ } else { Write-Host 'ok: no stray jobs' }
if ($fail -gt 0) { exit 1 }
exit 0
