<#
Check for a newer epnd build; if found, stop the service, replace the binary,
and restart it. Runs periodically (every 15 min) via Task Scheduler.
Safe for in-flight work: atomic binary swap + graceful service restart.
#>
$ErrorActionPreference = 'Continue'

# -- A RUN THAT NEVER ENDS IS A TIMER THAT NEVER FIRES AGAIN ------------------
#
# Invoke-WebRequest in Windows PowerShell 5.1 has NO default timeout. A stalled
# socket blocks the run forever, and Task Scheduler will not start a second copy
# of a task whose first copy is still running (MultipleInstances defaults to
# IgnoreNew). So one hung fetch does not delay one update -- it ends the update
# cadence on that gram until somebody reboots it.
#
# Invisible from the fleet, too: a hung run writes no heartbeat, so
# updater-state.json keeps whatever the last SUCCESSFUL run left. A wedged gram
# and an idle one look identical. Same defect and same fix as the .sh sibling;
# neither platform gets to be the one that quietly stops updating.
$SmallTimeout = 120
$BigTimeout   = 600

# -- EVERY WAIT HAS A DEADLINE, AND THE RUN HAS ONE TOO ------------------------
#
# The task is registered with a twenty-minute execution limit (PT20M) and
# MultipleInstances IgnoreNew. A run that outlives its window blocks every later
# run, so the run's own work must finish inside that limit by construction.
#
# Invoke-WebRequest's TimeoutSec bounds the response START, not a body that
# trickles, so a slow 90 MB fetch could run as long as it liked and each of its
# retries multiplied that. curl.exe's --max-time is a hard total for the whole
# transfer. Every fetch is capped by the deadline of the phase it belongs to.
# The main body must finish by RunDeadline; the self-update tail always runs
# under SelfDeadline, which leaves it room inside the task's limit.
$RunDeadline  = (Get-Date).AddSeconds(480)
$SelfDeadline = (Get-Date).AddSeconds(570)

function Invoke-Bounded {
  param([string]$Uri, [string]$OutFile, [int]$MaxSeconds, [int]$Attempts, [datetime]$Deadline, [switch]$Resume)
  $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
  if (-not (Test-Path $curl)) { throw 'curl.exe is not available; refusing an unbounded download' }
  for ($i = 1; $i -le $Attempts; $i++) {
    $left = [int][math]::Floor(($Deadline - (Get-Date)).TotalSeconds)
    $cap = [math]::Min($MaxSeconds, $left)
    if ($cap -lt 10) { throw "no time left in this run for $Uri" }
    if ($Resume) {
      # Continue a part kept from an earlier run: a slow link finishes over several runs.
      & $curl --fail --silent --show-error --location --connect-timeout 20 --max-time $cap --continue-at - --output $OutFile $Uri
    } else {
      & $curl --fail --silent --show-error --location --connect-timeout 20 --max-time $cap --output $OutFile $Uri
    }
    if ($LASTEXITCODE -eq 0) { return }
    if ($i -lt $Attempts) { Start-Sleep -Seconds 5 }
  }
  throw "download failed after $Attempts attempt(s): $Uri"
}

# -- EVERY SCHEDULER CALL IS BOUNDED TOO ----------------------------------------
#
# Get/Set/Start/Stop-ScheduledTask are COM calls into the Task Scheduler service
# and have no timeout. A call that never returns wedges the run just as a hung
# download does, and nothing above it would notice. Two bounds cover them:
#   - schtasks.exe (end/run) is a native process, waited on with a hard limit.
#   - The COM work that cannot be done with schtasks (reading and changing the
#     task settings) runs in a child job that is stopped at the limit.
function Invoke-Schtasks {
  param([string]$Verb, [string]$TaskName, [int]$Seconds = 30)
  $sys = Join-Path $env:SystemRoot 'System32\schtasks.exe'
  if (-not (Test-Path $sys)) { return $false }
  try {
    $p = Start-Process -FilePath $sys -ArgumentList @("/$Verb", '/tn', $TaskName) -WindowStyle Hidden -PassThru
    if (-not $p.WaitForExit($Seconds * 1000)) { try { $p.Kill() } catch { }; return $false }
    return ($p.ExitCode -eq 0)
  } catch { return $false }
}

function Invoke-Timed {
  param([scriptblock]$Block, [object[]]$Arguments = @(), [int]$Seconds = 60)
  $job = Start-Job -ScriptBlock $Block -ArgumentList $Arguments
  try {
    if (-not (Wait-Job -Job $job -Timeout $Seconds)) {
      return [pscustomobject]@{ TimedOut = $true; Output = @() }
    }
    return [pscustomobject]@{ TimedOut = $false; Output = @(Receive-Job -Job $job -ErrorAction SilentlyContinue) }
  } finally {
    if ($job.State -eq 'Running') { Stop-Job -Job $job -ErrorAction SilentlyContinue }
    Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
  }
}

# Keep THIS updater script current too. The updater replaces epnd.exe but never
# itself, so a bug in the updater -- like the em dash on line 79 that Windows
# PowerShell decoded as a smart quote, ending the string early and derailing the
# parse of everything after it -- could never be fixed remotely. Every node would
# need a manual reinstall.
#
# ALWAYS CALLED LAST. Replacing the file the engine is currently reading can
# derail the rest of the run; deferring costs one cycle and removes the hazard.
# The new logic takes effect on the next run.
function Update-Self {
  param([string]$Base, [string]$SumsPath, [string]$Tmp)

  if (-not $PSCommandPath) { return }
  $selfLine = Select-String -Path $SumsPath -Pattern "[ *]epnd-autoupdate.ps1$" | Select-Object -First 1
  if (-not $selfLine) { return }

  $selfWant = (($selfLine.Line -split '\s+')[0]).ToLower()
  $selfHave = (Get-FileHash -Path $PSCommandPath -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash.ToLower()
  if ($selfHave -eq $selfWant) { return }

  try {
    Invoke-Bounded -Uri "$Base/epnd-autoupdate.ps1" -OutFile (Join-Path $Tmp 'self.ps1') -MaxSeconds 60 -Attempts 2 -Deadline $SelfDeadline
    $selfGot = (Get-FileHash -Path (Join-Path $Tmp 'self.ps1') -Algorithm SHA256).Hash.ToLower()
    if ($selfGot -ne $selfWant) { return }

    # A published script must be pure ASCII (the build enforces it). Refusing a
    # non-ASCII one here too means a bad publish cannot brick the updater on the
    # machines that already have a working copy.
    $bytes = [System.IO.File]::ReadAllBytes((Join-Path $Tmp 'self.ps1'))
    if ($bytes | Where-Object { $_ -gt 127 }) {
      Write-Host "refusing a non-ASCII updater script -- keeping the working copy" -ForegroundColor Yellow
      return
    }

    Copy-Item (Join-Path $Tmp 'self.ps1') $PSCommandPath -Force -ErrorAction Stop
    Write-Host "updated the auto-update script itself; it takes effect next run" -ForegroundColor Green
  } catch {
    Write-Host "note: could not self-update the updater script" -ForegroundColor Gray
  }
}

# Repair the Task Scheduler entries THIS node already has.
#
# WHY THIS RUNS ON EVERY PASS, BEFORE ANYTHING ELSE
#
# New-ScheduledTaskSettingsSet defaults DisallowStartIfOnBatteries and
# StopIfGoingOnBatteries to true, and install.ps1 never overrode them. On a
# laptop that means: install on AC and it runs; unplug and Windows STOPS the
# daemon; and it will not start again while on battery. The only trigger was
# -AtStartup, so even a reboot on battery did not bring it back. That is the
# "connected for exactly one day, never seen again" pattern across most of the
# fleet -- not users uninstalling, which they have no way to do.
#
# Fixing install.ps1 only helps machines that install AGAIN. This function is
# how the fix reaches the machines already out there: the updater self-updates,
# so a node that gets one updater pass repairs its own tasks permanently and
# revives its daemon. It needs no network and no new binary, so it runs before
# the checksum fetch and before the up-to-date exit.
function Repair-GramTasks {
  $script:NeedsElevation = $false
  $repaired = @()
  foreach ($name in @('GramNode', 'GramNodeAutoUpdate')) {
    # ONE DESIRED VALUE PER TASK, SET HERE AND NOWHERE ELSE. The updater must
    # end at twenty minutes (a run that never returns is killed by the OS); the
    # daemon must be unlimited (it is long-running by design).
    $wantLimit = if ($name -eq 'GramNodeAutoUpdate') { 'PT20M' } else { 'PT0S' }
    $isUpdater = ($name -eq 'GramNodeAutoUpdate')
    $r = Invoke-Timed -Seconds 60 -Arguments @($name, $wantLimit, $isUpdater) -Block {
      param($name, $wantLimit, $isUpdater)
      try {
        $t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        if (-not $t) { return 'absent' }

        $why = @()
        if ($t.Settings.DisallowStartIfOnBatteries) { $why += 'battery-start' }
        if ($t.Settings.StopIfGoingOnBatteries)     { $why += 'battery-stop' }
        $curLimit = if ($t.Settings.ExecutionTimeLimit) { [string]$t.Settings.ExecutionTimeLimit } else { 'PT0S' }
        if ($curLimit -ne $wantLimit) { $why += 'exec-limit' }
        # THE DEFAULT PRIORITY (7) ALSO PUTS EVERY DISK READ BEHIND ALL OTHERS. On a PC
        # whose disk was busy, a gram took an hour to start and this updater never got
        # to its download (25 Dec 2026). 6 is the lowest with ordinary disk reads.
        if ($t.Settings.Priority -gt 6) { $why += 'low-disk-priority' }
        # IgnoreNew on the updater: a stuck run may not queue a second one.
        if ($isUpdater -and ([string]$t.Settings.MultipleInstances -ne 'IgnoreNew')) { $why += 'instances' }

        $triggers = @($t.Triggers)
        $needLogon = $false
        if (-not $isUpdater) {
          $hasLogon = $false
          foreach ($tr in $triggers) {
            if ($tr.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger') { $hasLogon = $true }
          }
          if (-not $hasLogon) { $needLogon = $true; $why += 'no-logon-trigger' }
        }
        if ($why.Count -eq 0) { return 'ok' }

        $t.Settings.DisallowStartIfOnBatteries = $false
        $t.Settings.StopIfGoingOnBatteries = $false
        $t.Settings.ExecutionTimeLimit = $wantLimit
        if ($t.Settings.Priority -gt 6) { $t.Settings.Priority = 6 }
        if ($isUpdater) { $t.Settings.MultipleInstances = 'IgnoreNew' }
        if ($needLogon) { $triggers += (New-ScheduledTaskTrigger -AtLogOn) }

        Set-ScheduledTask -TaskName $name -Settings $t.Settings -Trigger $triggers -ErrorAction Stop | Out-Null
        return "repaired|$name[$($why -join '+')]"
      } catch {
        return "error|$name|$($_.Exception.Message)"
      }
    }

    if ($r.TimedOut) {
      Write-Host "note: the scheduler did not answer for task $name in time - skipped" -ForegroundColor Gray
      continue
    }
    $line = [string](@($r.Output) | Select-Object -Last 1)
    if ($line -like 'repaired|*') {
      $repaired += ($line -split '\|', 3)[1]
      Write-Host "repaired scheduled task $name" -ForegroundColor Green
    } elseif ($line -like 'error|*') {
      $msg = ($line -split '\|', 3)[2]
      # ACCESS DENIED IS THE EXPECTED FAILURE, NOT AN ANOMALY. Tasks in the root
      # folder can only be modified with elevation, and this updater runs
      # Limited on purpose. On an existing node the settings cannot be repaired
      # from here; the daemon's stale-run reaper and the Run-key entry still
      # cover it, and the fleet counts it separately.
      if ($msg -match 'Access is denied') {
        $script:NeedsElevation = $true
        Write-Host "task ${name} needs elevation to repair -- using the logon-startup entry instead" -ForegroundColor Yellow
      } else {
        Write-Host "note: could not repair task ${name}: $msg" -ForegroundColor Gray
      }
    }
  }
  return $repaired
}

# Persistence that needs NO elevation and no Task Scheduler at all.
#
# THIS IS THE PART THAT ACTUALLY REACHES EXISTING NODES.
#
# Repairing the registered task requires elevation, and this updater runs
# Limited on purpose (a background updater must never raise a UAC prompt). So on
# a node that is already installed the task settings CANNOT be fixed from here,
# and telling the user to re-install is not a fix -- it is the same dead end
# they are already in.
#
# HKCU\...\CurrentVersion\Run is writable by any user, unelevated, on every
# supported Windows version. An entry here starts the node at every logon
# regardless of what Task Scheduler thinks about battery policy, which is the
# single condition that kept these machines down: DisallowStartIfOnBatteries
# does not merely stop a running node, it REFUSES TO START ONE, so a laptop that
# reboots on battery never comes back.
#
# install.ps1 has always had this as its non-elevated fallback; it was simply
# never applied to nodes that took the Task Scheduler path. Belt and braces: the
# task starts it on AC, the Run key starts it everywhere else. Both point at the
# same command, and epnd's own serve.lock keeps a second copy from running.
function Set-LogonEntry {
  param([string]$Bin, [string]$Dest)
  try {
    $log = Join-Path $Dest 'logs\epnd.log'
    $val = 'cmd.exe /c "' + '"' + $Bin + '" serve --bootstrap >> "' + $log + '" 2>&1' + '"'
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $existing = (Get-ItemProperty -Path $runKey -Name 'GramNode' -ErrorAction SilentlyContinue).GramNode
    if ($existing -eq $val) { return $false }
    Set-ItemProperty -Path $runKey -Name 'GramNode' -Value $val -Force -ErrorAction Stop
    Write-Host "installed logon-startup entry (HKCU Run) -- node now starts on battery too" -ForegroundColor Green
    return $true
  } catch {
    Write-Host "note: could not set the logon-startup entry: $($_.Exception.Message)" -ForegroundColor Gray
    return $false
  }
}

# Every running epnd.exe, with its path when this token may read it.
#
# Read from the process list, not from WMI (25 Dec 2026). On a machine whose disk
# was saturated the WMI query ran past its 20 seconds and returned nothing, and
# nothing reads as "no node is running": the swap then killed no process, stood
# in front of a locked binary, and the fix waiting in the new build never landed.
# Resume-GramNode would have started a second node for the same reason.
function Get-GramProcess {
  param([string]$Name = 'epnd')
  foreach ($p in @(Get-Process -Name $Name -ErrorAction SilentlyContinue)) {
    $path = $null
    try { $path = $p.Path } catch { }
    [pscustomobject]@{ ProcessId = $p.Id; ExecutablePath = $path }
  }
}

# Start the node now if it is not running.
#
# Started DIRECTLY, not via Start-ScheduledTask: an on-demand task run is
# refused under DisallowStartIfOnBatteries just as a triggered one is, so on the
# machines that need this most the task route does nothing. Start-Process is
# subject to no such policy.
function Resume-GramNode {
  param([string]$Bin, [string]$Dest)
  try {
    $procs = @(Get-GramProcess)
    $mine = @($procs | Where-Object { $_.ExecutablePath -eq $Bin })
    if ($mine.Count -gt 0) { return $false }
    # AN UNREADABLE PATH IS NOT AN ABSENT NODE.
    #
    # Win32_Process.ExecutablePath comes back EMPTY for a process this token
    # cannot open -- which is the normal case here, because the node was started
    # by the scheduled task and this updater runs Limited. Path-matching alone
    # therefore concluded "not running" on every single pass and launched
    # another copy every 15 minutes. Only serve.lock stopped that from becoming
    # a pile of half-started nodes. If an epnd.exe exists at all and we cannot
    # prove it is not ours, leave it alone: a missed restart costs one cycle, a
    # spurious one costs a process every quarter hour, forever.
    if ($procs.Count -gt 0) { return $false }
    if (-not (Test-Path $Bin)) { return $false }
    $logDir = Join-Path $Dest 'logs'
    if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Force -Path $logDir | Out-Null }
    # --bootstrap, matching every other launch path. A bare `serve` would give a
    # node that never provisions a cluster, and two launch paths for one install
    # must not disagree about what the node is.
    Start-Process -FilePath $Bin -ArgumentList 'serve','--bootstrap' -WindowStyle Hidden `
      -RedirectStandardOutput (Join-Path $logDir 'epnd.log') `
      -RedirectStandardError  (Join-Path $logDir 'epnd.err') -ErrorAction Stop
    Write-Host "node was not running -- started it" -ForegroundColor Green
    return $true
  } catch {
    Write-Host "note: could not start the node: $($_.Exception.Message)" -ForegroundColor Gray
    return $false
  }
}

# Leave a durable, machine-readable trace so a revival is visible as a FACT and
# not as an inference from a node reappearing. Written next to the binary and,
# when it exists, into EPN_HOME where the daemon's own state lives.
function Write-UpdateFailure {
  # THE FLEET MUST LEARN THAT A NODE WAS BROKEN BY ITS OWN UPDATE.
  # Write-FleetEvent only speaks windows_task_repair. An update that could not
  # be completed is a different fact with a different remedy, and it is the one
  # the fleet had no way to hear: the node simply stopped reporting, which reads
  # identically to a machine that was switched off.
  param([string]$Dest, [string]$Reason, [bool]$RolledBack)
  try {
    $evt = [ordered]@{
      at       = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
      source   = 'epnd-autoupdate.ps1'
      event    = 'updater_swap_failed'
      repaired = @($Reason)
      started  = $RolledBack
      needs_attention = (-not $RolledBack)
      os       = 'windows'
    }
    $line = ($evt | ConvertTo-Json -Compress -Depth 4)
    foreach ($dir in @($Dest, $env:EPN_HOME)) {
      if ($dir -and (Test-Path $dir)) {
        Add-Content -Path (Join-Path $dir 'fleet-events.jsonl') -Value $line -Encoding utf8 -ErrorAction SilentlyContinue
      }
    }
  } catch {
    Write-Host "note: could not record the update-failure event" -ForegroundColor Gray
  }
}

# -- THE HEARTBEAT: "IS THIS NODE'S UPDATER RUNNING AT ALL?" -------------------
#
# Write-FleetEvent reports what was REPAIRED, which is the right channel for a
# repair and the wrong one for the question the fleet keeps asking. An updater
# that runs every fifteen minutes and finds nothing to do writes NOTHING, so a
# node whose updater died six weeks ago and a node whose updater ran ninety
# seconds ago ship byte-identical telemetry: silence.
#
# Two grams in this fleet sat behind by six weeks and one working day and
# neither could be told apart from a healthy one without reading a scheduled
# task on the machine itself - the manual step this system exists to remove.
#
# So stamp what was seen on EVERY run, satisfied or not. Unlike fleet-events
# this file is READ by the daemon, never drained: the current value is the fact.
function Get-EpnHome {
  if ($env:EPN_HOME) { return $env:EPN_HOME }
  return (Join-Path $env:USERPROFILE '.epn')
}

# Get-AdoptionDue returns when the daemon will adopt the build it has staged: the
# "due" field (unix seconds) it writes into update-adoptions.json
# (internal/selfupdate/adopt.go). $null when there is none (no wait in progress,
# or a daemon without the field), and the grace then runs from the first stage.
function Get-AdoptionDue {
  param([string]$EpnHome)
  if (-not $EpnHome) { return $null }
  $p = Join-Path $EpnHome 'update-adoptions.json'
  if (-not (Test-Path $p)) { return $null }
  try {
    $secs = [long]((Get-Content $p -Raw | ConvertFrom-Json).due)
    if ($secs -gt 0) { return [DateTimeOffset]::FromUnixTimeSeconds($secs).LocalDateTime }
  } catch {}
  return $null
}

# Write-Step leaves a breadcrumb: the step this run is on, and when it got there.
# A run the scheduler kills at its 20-minute limit writes no state and runs no
# finally, so without this nobody can tell where it stalled (14 Dec 2026: three
# runs in a row on one PC ended 267014 with nothing written).
function Write-Step {
  param([string]$Step)
  try {
    $h = Get-EpnHome
    if (-not (Test-Path $h)) { return }
    $line = ('{{"step":"{0}","at":"{1}","pid":{2}}}' -f $Step, (Get-Date).ToUniversalTime().ToString('o'), $PID)
    [System.IO.File]::WriteAllText((Join-Path $h 'updater-progress.json'), $line)
  } catch { }
}

# Test-RepairsStalled says whether the run before this one died in the repairs: its last
# breadcrumb is still theirs. On a starved disk they alone outlast the scheduler's limit, so
# a PC never reached the download that carried its cure (24 Dec 2026). Repairs that did end,
# but after the run's own deadline, count too: that run had no time left to fetch anything and
# still said it was done, so every run after it repaired first again (25 Dec 2026).
function Test-RepairsStalled {
  param([string]$EpnHome)
  try {
    $s = (Get-Content -Path (Join-Path $EpnHome 'updater-progress.json') -Raw -ErrorAction Stop | ConvertFrom-Json).step
    return ($s -in 'start', 'repairs-last', 'repairs-overran')
  } catch { return $false }
}

# Invoke-Guest runs a program in the gram's Linux guest and returns what it printed, or
# $null when it did not end in time. The arguments are one string: Start-Process joins an
# array without quoting it.
function Invoke-Guest {
  param([string]$Arguments, [int]$Seconds = 60)
  $exe = Join-Path $env:SystemRoot 'System32\wsl.exe'
  if (-not (Test-Path $exe)) { return $null }
  $out = [System.IO.Path]::GetTempFileName()
  try {
    $p = Start-Process -FilePath $exe -ArgumentList $Arguments -WindowStyle Hidden -PassThru -RedirectStandardOutput $out
    if (-not $p.WaitForExit($Seconds * 1000)) { try { $p.Kill() } catch { }; return $null }
    return ([System.IO.File]::ReadAllText($out) -replace "`0", '')
  } catch { return $null } finally { Remove-Item $out -Force -ErrorAction SilentlyContinue }
}

# A STARVED DISK IS CURED BEFORE THE DOWNLOAD THAT CARRIES THE CURE (25 Dec 2026).
#
# The cluster's policy controllers ship with a 128 MiB limit, less than their own program
# needs. On one PC a controller sat at that limit and read its program from disk at 540 MB/s
# without pause: 75 TB in all. The gram could not start and this updater could not fetch even
# its checksums, so the build that raises the limit never arrived. This raises it on the
# running controllers, in the kernel, because the cluster's own API was too slow to answer.
# The gram makes it lasting when it starts (guest_controllers_room.go).
#
# No double quote may stand in this script: it travels inside a pair of them.
$GuestRoomScript = 'for p in $(pgrep -f ko-app/); do d=/sys/fs/cgroup$(sed -n s/^0:://p /proc/$p/cgroup); for x in $(dirname $d) $d; do case $(cat $x/memory.max 2>/dev/null) in 134217728) echo 402653184 > $x/memory.max && echo raised $p;; esac; done; done; echo looked'
function Add-GuestControllerRoom {
  param([string]$Script = $GuestRoomScript)
  # Never start a guest that is stopped.
  $running = Invoke-Guest -Arguments '--list --running --quiet'
  if (-not $running -or $running -notmatch '(?m)^\s*epn-ubuntu\s*$') { return 'guest not running' }
  $said = Invoke-Guest -Arguments ('-d epn-ubuntu -u root --exec sh -c "' + $Script + '"')
  if ($null -eq $said) { return 'no answer' }
  return $said.Trim()
}

# Get-BinVersion asks the binary on disk what it is. "epnd version" prints
# "epnd <sha>"; anything else - an older build, a binary that will not run on
# this machine - yields the empty string, reported as unknown rather than
# guessed at.
function Get-BinVersion {
  param([string]$Bin)
  if (-not (Test-Path $Bin)) { return "" }
  # A child process with a hard wait. An unbounded "& epnd version" here wedged a
  # run before its state was written, and this runs on every pass.
  $o = Join-Path ([System.IO.Path]::GetTempPath()) ("epnd-ver-" + [guid]::NewGuid() + ".out")
  $e = "$o.err"
  try {
    $p = Start-Process -FilePath $Bin -ArgumentList 'version' -NoNewWindow -PassThru -RedirectStandardOutput $o -RedirectStandardError $e
    if (-not $p.WaitForExit(15000)) { try { $p.Kill() } catch { } ; return "" }
    $first = Get-Content -Path $o -TotalCount 1 -ErrorAction SilentlyContinue
    if ($first -match '^epnd\s+(\S+)') { return $Matches[1] }
  } catch { } finally {
    Remove-Item -Path $o, $e -Force -ErrorAction SilentlyContinue
  }
  return ""
}

# Get-RunningVersion asks the DAEMON what it is running, which no script can
# work out by itself - a process does not carry the commit it was built from.
# The daemon stamps it at startup (telemetry.WriteRunningState).
#
# The PID is checked because the stamp OUTLIVES the process that wrote it: a
# daemon killed by the OOM reaper leaves behind a stamp claiming a version
# nothing is serving, and restarting a node on the strength of a dead process's
# paperwork is exactly the confident wrong action this script must not take.
function Get-RunningVersion {
  try {
    $f = Join-Path (Get-EpnHome) 'running.json'
    if (-not (Test-Path $f)) { return "" }
    $st = Get-Content $f -Raw -ErrorAction Stop | ConvertFrom-Json
    if (-not $st.pid) { return "" }
    if (-not (Get-Process -Id $st.pid -ErrorAction SilentlyContinue)) { return "" }
    if ($st.version) { return [string]$st.version }
  } catch { }
  return ""
}

# Test-DaemonAnswering asks the daemon's own local REST API whether it is up,
# the same endpoint the gram page polls. A short timeout: this is a liveness
# check, not a diagnostic, and a slow/hung daemon must be treated as "not
# safely handed-over-able" rather than blocking the updater on it.
function Test-DaemonAnswering {
  try {
    $r = Invoke-RestMethod -Uri 'http://127.0.0.1:53581/v1/identity' -TimeoutSec 3 -ErrorAction Stop
    return [bool]$r
  } catch {
    return $false
  }
}

# Write-StagedUpdate is the handover half of backlog item 15: AN UPDATE MUST
# DRAIN, NOT INTERRUPT. Instead of killing the running epnd, this stages the
# verified binary beside it and describes it in a JSON sidecar
# (internal/selfupdate/handover.go's StagedUpdate); the daemon itself notices,
# drains its own work, swaps the binary, and exits on purpose for the task
# scheduler to restart. No process here is ever stopped.
function Write-StagedUpdate {
  param([string]$Verified, [string]$Bin, [string]$Version, [string]$Sha256)
  $home2 = Get-EpnHome
  if (-not (Test-Path $home2)) { return $false }
  try {
    $staged = "$Bin.staged"
    Copy-Item -Path $Verified -Destination $staged -Force -ErrorAction Stop
    $st = [ordered]@{
      version = $Version
      path    = $staged
      sha256  = $Sha256
      at      = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    }
    $tmpf = Join-Path $home2 'update-staged.json.tmp'
    $json = ($st | ConvertTo-Json -Compress -Depth 4)
    # No BOM, same reasoning as Write-UpdaterState: Go's Unmarshal rejects one.
    [System.IO.File]::WriteAllText($tmpf, $json, (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -Path $tmpf -Destination (Join-Path $home2 'update-staged.json') -Force -ErrorAction Stop
    return $true
  } catch {
    return $false
  }
}

# Write-UpdaterState records this run. Best-effort and silent: a node that
# cannot write a heartbeat is still a node, and failing an update over
# diagnostics would turn an observability gap into an outage.
function Write-UpdaterState {
  param([string]$Bin, [string]$Asset, [string]$Action, [bool]$Behind)
  try {
    $home2 = Get-EpnHome
    if (-not (Test-Path $home2)) { return }
    $st = [ordered]@{
      at              = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
      asset           = $Asset
      on_disk         = (Get-BinVersion -Bin $Bin)
      running         = (Get-RunningVersion)
      behind_upstream = $Behind
      action          = $Action
    }
    $tmpf = Join-Path $home2 'updater-state.json.tmp'
    # WRITTEN WITHOUT A BOM, DELIBERATELY. Windows PowerShell 5.1's
    # "Out-File -Encoding utf8" emits EF BB BF unconditionally, and a BOM is not
    # JSON - Go's Unmarshal rejects it outright. The very first heartbeat this
    # fleet produced was unreadable for exactly this reason, which would have
    # left every Windows gram reporting "no heartbeat" forever while faithfully
    # writing one every fifteen minutes: the failure the file exists to detect,
    # produced by the file itself.
    $json = ($st | ConvertTo-Json -Compress -Depth 4)
    [System.IO.File]::WriteAllText($tmpf, $json, (New-Object System.Text.UTF8Encoding($false)))
    # Moved into place so the daemon never reads a half-written stamp and
    # concludes this node is running a build it is not.
    Move-Item -Path $tmpf -Destination (Join-Path $home2 'updater-state.json') -Force -ErrorAction Stop
  } catch { }
}

function Write-FleetEvent {
  param([string]$Dest, [string[]]$Repaired, [bool]$Started, [bool]$NeedsElevation, [bool]$LogonEntry)
  if ($Repaired.Count -eq 0 -and -not $Started -and -not $NeedsElevation -and -not $LogonEntry) { return }
  try {
    $evt = [ordered]@{
      at       = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
      source   = 'epnd-autoupdate.ps1'
      event    = 'windows_task_repair'
      repaired = $Repaired
      started  = $Started
      # True means: this node is still carrying the power settings that stop it
      # on battery, and only a re-install can clear them.
      needs_elevation = $NeedsElevation
      # The elevation-free repair: node now starts at logon regardless of the
      # task's battery policy.
      logon_entry = $LogonEntry
      os       = 'windows'
    }
    $line = ($evt | ConvertTo-Json -Compress -Depth 4)
    foreach ($dir in @($Dest, $env:EPN_HOME)) {
      if ($dir -and (Test-Path $dir)) {
        Add-Content -Path (Join-Path $dir 'fleet-events.jsonl') -Value $line -Encoding utf8 -ErrorAction SilentlyContinue
      }
    }
    Write-Host "fleet event recorded: windows_task_repair" -ForegroundColor Green
  } catch {
    Write-Host "note: could not record the fleet event" -ForegroundColor Gray
  }
}

$repo = if ($env:EPND_REPO) { $env:EPND_REPO } else { '50gramx/eapp-releases' }
$tag  = if ($env:EPND_TAG)  { $env:EPND_TAG }  else { 'epnd-latest' }
$base = "https://github.com/$repo/releases/download/$tag"

$arch = if ([System.Environment]::Is64BitOperatingSystem) {
  if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
} else {
  Write-Error "unsupported arch: 32-bit Windows is not supported"
  exit 1
}

$asset = "epnd-windows-$arch.exe"
$dest = if ($env:EPND_INSTALL) { $env:EPND_INSTALL } else { Join-Path $env:LOCALAPPDATA 'epnd' }
$bin = Join-Path $dest 'epnd.exe'
$taskName = 'GramNode'

$sums = "$base/checksums.txt"
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("epnd-update-" + [System.Guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$RepairsLast = Test-RepairsStalled -EpnHome (Get-EpnHome)
Write-Step $(if ($RepairsLast) { 'update-first' } else { 'start' })

# BEFORE the network, and before any early exit: a node whose tasks are broken
# needs repairing whether or not a new binary exists, and whether or not GitHub
# is reachable at this moment. The one exception: when the last run died in here, the
# update goes first and the repairs follow it.
function Invoke-GramRepairs {
  $repaired = Repair-GramTasks
  $logonEntry = Set-LogonEntry -Bin $bin -Dest $dest
  $started = Resume-GramNode -Bin $bin -Dest $dest
  Write-FleetEvent -Dest $dest -Repaired $repaired -Started $started -NeedsElevation $script:NeedsElevation -LogonEntry $logonEntry
}
# Only for a gram that does not answer: a healthy one has done this itself.
if (-not (Test-DaemonAnswering)) {
  $room = Add-GuestControllerRoom
  Write-Step "controllers: $($room -replace '[^A-Za-z0-9 ]', ' ')"
  # The breadcrumb the next run reads must still be this phase's.
  Write-Step $(if ($RepairsLast) { 'update-first' } else { 'start' })
}
if (-not $RepairsLast) { Invoke-GramRepairs }
$RepairsOverran = (-not $RepairsLast) -and ((Get-Date) -gt $RunDeadline)

# Get-StagedBuild returns the path of a build an earlier run already downloaded,
# verified and staged for handover, when it is the build this run wants. Without
# it every fifteen-minute run downloaded the whole binary again before it could
# decide anything, and a slow run ended at its deadline before it reached the
# grace check that hard-swaps a handover nobody took up (2026-12-13: the staged
# build sat for hours).
# Get-InFlightBuild returns the build a partial download was started for, when it is not
# the one installed: its checksum and the address it was downloaded from (kept beside the
# part). $null when there is none.
function Get-InFlightBuild {
  param([string]$PartHome, [string]$Installed)
  if (-not $PartHome -or -not (Test-Path $PartHome)) { return $null }
  $parts = Get-ChildItem -Path $PartHome -Filter 'update-download-*.part' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending
  foreach ($p in $parts) {
    $side = "$($p.FullName).want"
    if (-not (Test-Path $side)) { continue }
    $lines = @(Get-Content -Path $side)
    if ($lines.Count -lt 2) { continue }
    $w = $lines[0].Trim().ToLower()
    if (-not $w -or $w -eq $Installed.ToLower()) { continue }
    # A FINISHED PART IS NOT IN FLIGHT (24 Dec 2026). A build that was downloaded whole,
    # adopted, and rolled back by the daemon because it never got ready is neither installed
    # nor unfinished. Finishing it "first" staged the same build again on every run, and the
    # newest one, which carried the fix, was never fetched.
    $h = (Get-FileHash -Path $p.FullName -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash
    if ($h -and $h.ToLower() -eq $w) { continue }
    return @{ Want = $w; Url = $lines[1].Trim(); Part = $p.FullName }
  }
  return $null
}

function Get-StagedBuild {
  param([string]$Want, [string]$Bin)
  try {
    $home2 = Get-EpnHome
    if (-not $home2) { return $null }
    $sj = Join-Path $home2 'update-staged.json'
    if (-not (Test-Path $sj)) { return $null }
    $s = Get-Content -Path $sj -Raw | ConvertFrom-Json
    if (-not $s.sha256 -or ($s.sha256.ToLower() -ne $Want.ToLower())) { return $null }
    $path = "$Bin.staged"
    if (-not (Test-Path $path)) { return $null }
    $h = (Get-FileHash -Path $path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLower()
    if ($h -ne $Want.ToLower()) { return $null }
    return $path
  } catch {
    return $null
  }
}

function Invoke-EpndUpdate {
  Write-Step 'checksums'
  # Fetch the latest checksum
  try {
    Invoke-Bounded -Uri $sums -OutFile (Join-Path $tmp 'checksums.txt') -MaxSeconds $SmallTimeout -Attempts 2 -Deadline $RunDeadline
  } catch {
    Write-Host "could not fetch checksums.txt" -ForegroundColor Gray
    return 0
  }

  # THE SELF-UPDATE RUNS LAST, NOT HERE. See Update-Self at the end of this file.
  #
  # It used to run at this point, and rewriting the file PowerShell is CURRENTLY
  # EXECUTING is a real hazard: the engine reads a script incrementally, so
  # replacing the bytes underneath it can derail the rest of the run. Deferring it
  # to the very end costs one update cycle and removes the hazard entirely.

  $line = Select-String -Path (Join-Path $tmp 'checksums.txt') -Pattern "[ *]$asset$" | Select-Object -First 1
  if (-not $line) {
    Write-UpdaterState -Bin $bin -Asset $asset -Action 'no_checksum_entry' -Behind $false
    Write-Host "no checksum entry for $asset" -ForegroundColor Gray
    return 0
  }

  $want = ($line.Line -split '\s+')[0]
  Write-Step 'compare'

  # Compare against installed binary
  if (Test-Path $bin) {
    $have = (Get-FileHash -Path $bin -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash.ToLower()
  } else {
    $have = ""
  }

  # FINISH THE BUILD ALREADY IN FLIGHT (23 Dec 2026). A slow link needs several runs for one
  # 90 MB download. The part is keyed to the checksum it is being built towards, and a newer
  # release used to delete it, so a PC one release behind never finished any build and
  # chased releases forever. When a part for another build is in flight, that build is
  # finished first, from the address it was started from; the newest is taken on a later run.
  $dlUrl = "$base/$asset"
  $inflight = Get-InFlightBuild -PartHome (Get-EpnHome) -Installed $have
  if ($inflight -and ($want.ToLower() -ne $have)) {
    $want = $inflight.Want
    $dlUrl = $inflight.Url
    Write-Host "finishing the build already in flight ($($want.Substring(0, 12))) before the newest" -ForegroundColor Gray
  }

  # UP TO DATE IS NOT DONE. This used to `exit 0` here, which meant Update-Self
  # -- the only thing that can ever fix the updater itself -- ran ONLY when a
  # binary update happened. A fleet that is current on the binary could never
  # receive a fix to this script, which is precisely the fleet we have. Fall
  # through to the self-update at the end instead of leaving.
  $binaryCurrent = ($have -eq $want.ToLower())
  if ($binaryCurrent) {
    # UP TO DATE ON DISK IS NOT THE SAME AS RUNNING THE UP-TO-DATE BUILD, and
    # this is the failure with a live victim. Once a swap lands but the restart
    # does not take - a scheduled task that never fired, a lingering process
    # holding the single-instance lock - every LATER run arrives here, finds the
    # checksum current, and reports "up to date". The node then serves the old
    # build forever while looking perfectly healthy, and nothing downstream of
    # it looks wrong.
    #
    # Only the version can tell, and only the daemon knows it.
    $onDisk  = Get-BinVersion -Bin $bin
    $running = Get-RunningVersion

    # -- A DAEMON THAT IS NOT THERE IS NOT "UP TO DATE" ----------------------
    #
    # This branch only ever compared two versions, so it could see a gram
    # running the WRONG build and never a gram running NO build: with the
    # binary current and the daemon absent, $running is empty, the comparison
    # below is false, and the updater reports "current" every fifteen minutes
    # while the machine contributes nothing. The fleet's GPU gram went silent
    # at 11:14 with a current binary and stayed silent, which is exactly the
    # shape this misses.
    #
    # It matters more now that the daemon exits ON PURPOSE to adopt a staged
    # update (selfupdate.ExitCodeHandover): whether a scheduled task treats a
    # deliberate non-zero exit as a failure worth restarting is not something
    # to rely on. The updater already runs every fifteen minutes; asking it to
    # start a task that is not running costs nothing and closes the hole.
    if (-not (Get-Process epnd -ErrorAction SilentlyContinue)) {
      Write-Host "epnd is not running and the binary is current - starting it" -ForegroundColor Yellow
      Invoke-Schtasks -Verb run -TaskName $taskName | Out-Null
      Start-Sleep -Seconds 5
      if (Get-Process epnd -ErrorAction SilentlyContinue) {
        Write-UpdaterState -Bin $bin -Asset $asset -Action 'restarted_absent_daemon' -Behind $false
        Write-Host "epnd restarted" -ForegroundColor Green
      } else {
        Write-UpdaterState -Bin $bin -Asset $asset -Action 'absent_and_would_not_start' -Behind $false
        Write-UpdateFailure -Dest $dest -Reason 'the daemon was not running and the scheduled task did not start it' -RolledBack $false
        Write-Host "ERROR: epnd is not running and would not start" -ForegroundColor Red
      }
    }
    elseif ($onDisk -and $running -and ($onDisk -ne $running)) {
      Write-Host "epnd on disk is $onDisk but the running daemon is $running - restarting onto the installed build" -ForegroundColor Yellow
      Get-Process epnd -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 2
      Invoke-Schtasks -Verb run -TaskName $taskName | Out-Null
      Start-Sleep -Seconds 3
      if (Get-Process epnd -ErrorAction SilentlyContinue) {
        Write-UpdaterState -Bin $bin -Asset $asset -Action 'restarted_onto_installed_build' -Behind $false
        Write-Host "epnd restarted on the installed build" -ForegroundColor Green
      } else {
        Write-UpdaterState -Bin $bin -Asset $asset -Action 'restart_failed' -Behind $false
        Write-UpdateFailure -Dest $dest -Reason 'killed to adopt the installed build and did not restart' -RolledBack $false
        Write-Host "ERROR: epnd was stopped to adopt the installed build and did NOT come back" -ForegroundColor Red
      }
    } else {
      Write-UpdaterState -Bin $bin -Asset $asset -Action 'current' -Behind $false
      Write-Host "epnd up to date" -ForegroundColor Gray
    }
  } else {

  Write-Host "new epnd available (have=$($have.Substring(0,8))... want=$($want.Substring(0,8))...) -- updating..." -ForegroundColor Yellow

  # Download and verify.
  #
  # RETRIED, because the sibling script's own note applies here and was applied
  # everywhere else first: a machine seconds out of sleep refuses connections
  # before its network is up, and failing this fetch costs a whole window. The
  # kilobyte fetches above got retries and the seventy-megabyte one did not.
  #
  # PowerShell 5.1's Invoke-WebRequest has no -MaximumRetryCount (that arrives
  # in 6.0), so the loop is written out. Three attempts, five seconds apart,
  # matching the .sh exactly -- two updaters that disagree about how hard to try
  # are two different products.
  Write-Step 'staged-check'
  $stagedPath = Get-StagedBuild -Want $want -Bin $bin
  if ($stagedPath) {
    # Downloaded, verified and staged by an earlier run: a local copy, no network.
    Copy-Item -Path $stagedPath -Destination (Join-Path $tmp 'epnd.exe') -Force -ErrorAction Stop
    Write-Host "this build is already staged - reusing it, no download" -ForegroundColor Gray
  } else {
  # THE DOWNLOAD RESUMES ACROSS RUNS (14 Dec 2026). On a slow link a 90 MB binary did
  # not finish inside one run's deadline, the temp folder went with the run, and every
  # run started again from zero: the PC stayed on an old build for hours. The part is
  # kept in EPN home, named by the build it is for, and each run continues it.
  $partHome = Get-EpnHome
  $part = if ($partHome -and (Test-Path $partHome)) { Join-Path $partHome ("update-download-" + $want.Substring(0, 16) + ".part") } else { $null }
  if ($part) {
    Get-ChildItem -Path $partHome -Filter 'update-download-*.part' -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -ne $part } | Remove-Item -Force -ErrorAction SilentlyContinue
  }
  try {
    Write-Step 'download'
    if ($part) {
      $done = (Test-Path $part) -and ((Get-FileHash -Path $part -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash.ToLower() -eq $want.ToLower())
      if (-not $done) {
        Set-Content -Path "$part.want" -Value @($want, $dlUrl) -Encoding ascii
        Invoke-Bounded -Uri $dlUrl -OutFile $part -MaxSeconds $BigTimeout -Attempts 3 -Deadline $RunDeadline -Resume
      }
      Copy-Item -Path $part -Destination (Join-Path $tmp 'epnd.exe') -Force -ErrorAction Stop
    } else {
      Invoke-Bounded -Uri "$base/$asset" -OutFile (Join-Path $tmp 'epnd.exe') -MaxSeconds $BigTimeout -Attempts 3 -Deadline $RunDeadline
    }
  } catch {
    # A build whose address is gone (404/410) can never finish: drop its part so the next
    # run takes the newest. Any other failure keeps the progress.
    if ($part -and $_.Exception.Message -match '404|410|Not Found|Gone') {
      Remove-Item -Path $part, "$part.want" -Force -ErrorAction SilentlyContinue
    }
    Write-Error "download failed (kept for the next run): $_"
    return 1
  }
  }

  $got = (Get-FileHash -Path (Join-Path $tmp 'epnd.exe') -Algorithm SHA256 -ErrorAction Stop).Hash.ToLower()
  if ($got -ne $want.ToLower()) {
    if ($part) { Remove-Item -Path $part -Force -ErrorAction SilentlyContinue } # a bad part starts again
    Write-Error "checksum mismatch (want $want got $got)"
    return 1
  }

  # -- HAND OVER IF THE DAEMON IS ALIVE; SWAP ONLY IF IT IS NOT ------------
  #
  # Backlog item 15. Killing epnd mid-probe threw away whatever it was doing
  # (a 4 GB pull, a 40-minute probe, a call it was serving for a peer) and
  # bounced the k3s pods on the way back up. A live daemon is asked instead:
  # the verified binary is staged beside it with a JSON sidecar, and the
  # daemon drains its own work and swaps itself.
  #
  # THE FALLBACK IS WHAT MAKES THIS SAFE. A daemon too old to know about
  # handover would ignore the sidecar forever, so a stage that has not been
  # taken up within the grace window is abandoned and this run does the old
  # hard swap. A fleet can never be stranded by a feature it does not have.
  $epnHome = Get-EpnHome
  $stagedJson = if ($epnHome) { Join-Path $epnHome 'update-staged.json' } else { $null }
  # The daemon drains for at most 15 minutes (internal/selfupdate handoverDrainBudget), so
  # a grace of 20 leaves five minutes of margin; a hard swap before that kills a draining daemon.
  $handoverGraceMinutes = 20
  $stagedStale = $false
  # THE GRACE IS MEASURED FROM THE FIRST PENDING STAGE, NOT THE LATEST FILE.
  # A stream of releases re-staged the sidecar every fifteen minutes, so its
  # LastWriteTime never aged past the grace and a daemon whose own swap kept
  # failing (2026-09-19: "Access is denied" on the moved-aside binary) was
  # never hard-swapped. A marker records when a handover first became
  # pending; it is cleared once the running build catches up.
  $pendingSince = if ($epnHome) { Join-Path $epnHome 'update-pending-since.txt' } else { $null }
  if ($stagedJson -and (Test-Path $stagedJson)) {
    $firstAt = (Get-Item $stagedJson).LastWriteTime
    if ($pendingSince -and (Test-Path $pendingSince)) {
      try { $firstAt = [DateTime]::Parse((Get-Content $pendingSince -Raw).Trim()) } catch {}
    } elseif ($pendingSince) {
      $firstAt.ToString('o') | Set-Content -Path $pendingSince -Encoding ASCII
    }
    # THE DAEMON'S ADOPTION WAIT COMES FIRST (see Get-AdoptionDue): a daemon that
    # is holding a staged build for its settle window is not hung. The grace starts
    # when that wait ends, the later of the first ask and the daemon's deadline.
    $graceFrom = $firstAt
    $due = Get-AdoptionDue $epnHome
    if ($null -ne $due -and $due -gt $graceFrom) { $graceFrom = $due }
    $age = (Get-Date) - $graceFrom
    if ($age.TotalMinutes -ge $handoverGraceMinutes) { $stagedStale = $true }
  } elseif ($pendingSince -and (Test-Path $pendingSince)) {
    Remove-Item -Path $pendingSince -Force -ErrorAction SilentlyContinue
  }
  Write-Step 'handover-or-swap'
  if ((Test-DaemonAnswering) -and -not $stagedStale) {
    if (Write-StagedUpdate -Verified (Join-Path $tmp 'epnd.exe') -Bin $bin -Version $want -Sha256 $got) {
      Write-UpdaterState -Bin $bin -Asset $asset -Action 'handover_pending' -Behind $false
      Write-Host "staged for handover - the daemon will finish its work and swap itself" -ForegroundColor Green
      return 0
    }
    Write-Host "could not stage for handover - falling back to the hard swap" -ForegroundColor Yellow
  } elseif ($stagedStale) {
    Write-Host "a staged update was not taken up within $handoverGraceMinutes minutes - this build does not hand over, swapping" -ForegroundColor Yellow
    Write-UpdaterState -Bin $bin -Asset $asset -Action 'handover_timeout' -Behind $true
    Remove-Item -Path $stagedJson -Force -ErrorAction SilentlyContinue
    if ($pendingSince) { Remove-Item -Path $pendingSince -Force -ErrorAction SilentlyContinue }
  }

  # Stop the service, replace binary, restart. The task name must match what
  # install.ps1 registers ('GramNode'); it used to be 'EPNDaemon' here, so this
  # standalone script stopped the WRONG task entirely on a real install.
  $taskName = "GramNode"
  Write-Step 'hard-swap'
  Invoke-Schtasks -Verb end -TaskName $taskName | Out-Null

  # Stop-ScheduledTask does NOT reliably kill epnd.exe: the task launches it via a
  # cmd.exe wrapper, so epnd.exe is a GRANDCHILD that gets orphaned and keeps the
  # binary file-locked -- which made the in-place swap fail and the node silently
  # stay on the old build. Kill the actual running binary at $bin (path-matched;
  # fall back to any epnd.exe if the path can't be read).
  $procs = @(Get-GramProcess)
  $targets = $procs | Where-Object { $_.ExecutablePath -eq $bin }
  if (-not $targets) { $targets = $procs }
  $targets | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 700

  # Rename-then-replace: Windows can MOVE a running/locked exe aside even when it
  # cannot be overwritten in place, so the swap succeeds even if a handle lingers.
  $old = "$bin.old"

  # -- DO NOT START A SWAP THERE IS NO ROOM TO FINISH ------------------------
  #
  # This block used to move the working binary aside and then Copy-Item with
  # -ErrorAction Stop. On a full disk that copy throws, the throw escapes to the
  # outer finally, Start-ScheduledTask below is NEVER REACHED, and the node is
  # left with epnd.exe.old, no epnd.exe, and a killed process. The updater
  # destroyed the install it was updating.
  #
  # That is not hypothetical: it happened on a founder node at 100% disk, which
  # then sat dead and silent while the fleet read it as merely switched off.
  #
  # So: ask first. The check is deliberately generous - the new binary plus the
  # one being kept as .old, plus a little - because refusing an update we cannot
  # complete costs one cycle, and half-completing one costs the node.
  $needBytes = 0
  try { $needBytes = (Get-Item (Join-Path $tmp 'epnd.exe') -ErrorAction Stop).Length } catch { $needBytes = 0 }
  if ($needBytes -gt 0) {
    $freeBytes = -1
    try {
      $root = [System.IO.Path]::GetPathRoot($bin)
      $freeBytes = (Get-PSDrive -Name $root.TrimEnd(':\') -ErrorAction Stop).Free
    } catch { $freeBytes = -1 }
    if ($freeBytes -ge 0 -and $freeBytes -lt ($needBytes * 2 + 64MB)) {
      $reason = "not enough disk to swap the binary safely: need $([math]::Round(($needBytes*2+64MB)/1MB)) MB, have $([math]::Round($freeBytes/1MB)) MB"
      Write-Host "refusing the update: $reason" -ForegroundColor Yellow
      # The node is UNTOUCHED and still running its current build, so this is a
      # deferral, not a fault - but the fleet still needs to know the machine is
      # stuck on an old version for a reason a person can act on.
      Write-UpdateFailure -Dest $dest -Reason $reason -RolledBack $true
      Invoke-Schtasks -Verb run -TaskName $taskName | Out-Null
      return 0
    }
  }

  Remove-Item $old -Force -ErrorAction SilentlyContinue
  if (Test-Path $bin) { Move-Item -Path $bin -Destination $old -Force -ErrorAction SilentlyContinue }
  # ROLL BACK RATHER THAN LEAVE A HOLE. From here the machine has no binary at
  # $bin, and every failure path must put one back before it returns.
  try {
    Copy-Item (Join-Path $tmp 'epnd.exe') $bin -Force -ErrorAction Stop
    if (-not (Test-Path $bin) -or (Get-Item $bin).Length -lt 1MB) {
      throw "the copied binary is missing or truncated"
    }
  } catch {
    $reason = "$_"
    Write-Host "update failed while replacing the binary: $reason" -ForegroundColor Red
    $restored = $false
    try {
      if (Test-Path $old) {
        Move-Item -Path $old -Destination $bin -Force -ErrorAction Stop
        $restored = (Test-Path $bin)
      }
    } catch { $restored = $false }
    if ($restored) {
      Write-Host "rolled back to the previous build - this node keeps running" -ForegroundColor Yellow
    } else {
      Write-Host "COULD NOT ROLL BACK: there is no epnd.exe at $bin" -ForegroundColor Red
    }
    Write-UpdateFailure -Dest $dest -Reason $reason -RolledBack $restored
    # Restart either way. A rolled-back node runs the old build; a node with no
    # binary fails to start and says so, which is still better than a task that
    # was never asked to run.
    Invoke-Schtasks -Verb run -TaskName $taskName | Out-Null
    return 1
  }
  Remove-Item $old -Force -ErrorAction SilentlyContinue
  Write-Host "updated epnd from $tag" -ForegroundColor Green

  Invoke-Schtasks -Verb run -TaskName $taskName | Out-Null
  Write-UpdaterState -Bin $bin -Asset $asset -Action 'updated' -Behind $false
  }

  return 0
}

# THE SELF-UPDATE RUNS ON EVERY EXIT. It used to run only where the body reached
# its last line, so a run that exited early (no checksum entry, handover staged,
# download refused) never refreshed this script, and a fix to the updater could
# not reach the machines that needed it. It now runs in finally, under its own
# deadline, whatever the body returned.
$rc = 1
try {
  $rc = Invoke-EpndUpdate
} finally {
  $sumsFile = Join-Path $tmp 'checksums.txt'
  if (Test-Path $sumsFile) {
    Write-Step 'self-update'
    Update-Self -Base $base -SumsPath $sumsFile -Tmp $tmp
  }
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
if ($RepairsLast) {
  Write-Step 'repairs-last'
  Invoke-GramRepairs
}
Write-Step $(if ($RepairsOverran) { 'repairs-overran' } else { "done rc=$rc" })
exit $rc

