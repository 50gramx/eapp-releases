<#
Gram (EP&N) node installer for Windows. One-command install:

  irm https://raw.githubusercontent.com/50gramx/eapp-releases/main/scripts/install.ps1 | iex

Downloads the matching `epnd` release asset from the rolling `epnd-latest`
tag on the public eapp-releases repo, verifies its SHA-256, and installs it
as a background service (auto-start on boot, auto-restart on crash, no
visible window). Override via env vars before piping to iex:
  $env:EPND_TAG = 'epnd-latest'       # release tag (default: rolling build)
  $env:EPND_INSTALL = 'C:\epnd'       # install dir (default: %LOCALAPPDATA%\epnd)
  $env:EPND_REPO = '50gramx/eapp-releases'
#>
$ErrorActionPreference = 'Stop'

$repo = if ($env:EPND_REPO) { $env:EPND_REPO } else { '50gramx/eapp-releases' }
$tag  = if ($env:EPND_TAG)  { $env:EPND_TAG }  else { 'epnd-latest' }
$base = "https://github.com/$repo/releases/download/$tag"

$arch = if ([System.Environment]::Is64BitOperatingSystem) {
  if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
} else {
  throw "unsupported arch: 32-bit Windows is not supported"
}

$asset = "epnd-windows-$arch.exe"
$url   = "$base/$asset"
$sums  = "$base/checksums.txt"

$dest = if ($env:EPND_INSTALL) { $env:EPND_INSTALL } else { Join-Path $env:LOCALAPPDATA 'epnd' }
New-Item -ItemType Directory -Force -Path $dest | Out-Null

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("gram-install-" + [System.Guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
  Write-Host "downloading Gram node ($tag)..."
  Invoke-WebRequest -Uri $url -OutFile (Join-Path $tmp 'epnd.exe') -UseBasicParsing

  $sumsPath = Join-Path $tmp 'checksums.txt'
  try { Invoke-WebRequest -Uri $sums -OutFile $sumsPath -UseBasicParsing } catch { }

  if (Test-Path $sumsPath) {
    $line = Select-String -Path $sumsPath -Pattern "[ *]$asset$" | Select-Object -First 1
    if ($line) {
      $want = ($line.Line -split '\s+')[0]
      $got  = (Get-FileHash -Path (Join-Path $tmp 'epnd.exe') -Algorithm SHA256).Hash.ToLower()
      if ($want.ToLower() -ne $got) { throw "checksum mismatch for $asset (want $want got $got)" }
      Write-Host "checksum verified"
    }
  } else {
    Write-Warning "no checksums.txt found -- skipping verification"
  }

  # Re-running this installer (upgrade, or just retrying) is common, and a
  # previously-installed node is very likely still running in the background
  # (that is the whole point of registering it as a service) -- the binary is
  # locked while its process is alive, so Copy-Item fails with "being used by
  # another process" unless the running instance is stopped first.
  Stop-ScheduledTask -TaskName 'GramNode' -ErrorAction SilentlyContinue
  Stop-ScheduledTask -TaskName 'EPNDaemon' -ErrorAction SilentlyContinue
  Get-Process -Name 'epnd' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500

  Copy-Item (Join-Path $tmp 'epnd.exe') (Join-Path $dest 'epnd.exe') -Force
  Write-Host "installed Gram node -> $dest\epnd.exe"

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (($userPath -split ';') -notcontains $dest) {
    [Environment]::SetEnvironmentVariable('Path', "$userPath;$dest", 'User')
    Write-Host "added $dest to your User PATH (open a new terminal to pick it up)"
  }

  & (Join-Path $dest 'epnd.exe') version 2>$null

  # -- WSL2 preflight -----------------------------------------------------------
  # THE ONE PRIVILEGED STEP, DONE WHILE A HUMAN IS STILL HERE.
  #
  # The node hosts its cluster in a WSL2 VM, and enabling WSL needs
  # administrator rights once. The service registered below deliberately runs
  # -RunLevel Limited under -LogonType S4U: it is a background daemon and should
  # not hold admin, and an S4U session has no desktop, so it cannot raise a UAC
  # prompt even if it tried. That is the right shape for the daemon and it means
  # the daemon can NEVER install WSL for itself -- it can only detect the gap and
  # report it, which is what it does, into a log nobody is reading.
  #
  # An installer is the opposite situation: someone is at the keyboard, right
  # now, having just chosen to install this. So the prerequisite is handled here,
  # once, with a UAC prompt they are expecting, and the daemon then runs
  # unprivileged forever after with everything it needs already in place.
  #
  # TWO QUESTIONS, NOT ONE. "Is WSL there" and "can this WSL run systemd" are
  # different facts about different WSL builds, and a machine can pass the first
  # and fail the second -- which is exactly what happened on a real node:
  #
  #   wsl --status   -> succeeds  (the in-box WSL that ships with Windows)
  #   wsl --version  -> fails     (that WSL predates systemd support)
  #
  # k3s installs a service and needs a process supervisor, so without systemd the
  # cluster never comes up. That node reported a healthy VM and a passing k3s
  # install, then stopped dead at "cluster not reachable" -- with every upstream
  # signal saying WSL was fine, because by the only question being asked, it was.
  #
  # wsl.exe EXISTING proves neither thing: it ships in System32 on every Windows
  # 10 and 11 machine, installed or not, and is a stub whose job is to tell you
  # WSL is missing. Ask it to do things and see what it can do.
  $wslOK = $false
  try { & wsl.exe --status *> $null; $wslOK = ($LASTEXITCODE -eq 0) } catch { $wslOK = $false }
  if (-not $wslOK) {
    # Older Windows has no `wsl --status`; fall back to a plain list before
    # concluding anything. Only if BOTH fail is WSL genuinely unusable.
    try { & wsl.exe --list --quiet *> $null; $wslOK = ($LASTEXITCODE -eq 0) } catch { $wslOK = $false }
  }
  # `wsl --version` exists only on the Store-distributed WSL (0.67.6+), which is
  # precisely the build where systemd support landed. Its presence is the check:
  # no version string to parse, nothing to keep in step with a changing format.
  $wslSystemd = $false
  try { & wsl.exe --version *> $null; $wslSystemd = ($LASTEXITCODE -eq 0) } catch { $wslSystemd = $false }

  $wslNeedsRestart = $false
  if ($wslOK -and -not $wslSystemd) {
    # WSL is here and too old. One command fixes it, it needs no reboot, and the
    # daemon cannot run it later (S4U, no desktop, no UAC) -- so run it now,
    # while someone is at the keyboard to approve it.
    Write-Host ""
    Write-Host "WSL2 is installed but too old to run systemd, which your node's cluster needs."
    Write-Host "Updating it now - this needs no restart. Windows may ask you to approve."
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    try {
      if ($isAdmin) {
        & wsl.exe --update *> $null
      } else {
        $p = Start-Process -FilePath 'wsl.exe' -ArgumentList '--update' -Verb RunAs -Wait -PassThru
        if ($p.ExitCode -ne 0) { throw "wsl --update exited $($p.ExitCode)" }
      }
      # THE UPDATE IS NOT LIVE UNTIL THE WSL VM RESTARTS. `wsl --update` writes the
      # new runtime to disk; the running utility VM and LxssManager keep serving
      # the old one. Asking `wsl --version` the instant the installer returns is
      # how this script came to warn "wsl --update ran but WSL still reports no
      # systemd support" on a machine whose WSL supported systemd fine a minute
      # later -- and, worse, left the old runtime live, so the daemon's distro
      # rebooted into it and systemd never became PID 1.
      #
      # `--shutdown` terminates distros, it does not delete anything, and any
      # distro the user is working in restarts on next use. Doing it here, once,
      # right after we changed WSL ourselves, is the cheapest possible moment.
      try { & wsl.exe --shutdown *> $null } catch { }
      $deadline = (Get-Date).AddSeconds(60)
      while (-not $wslSystemd -and (Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 3
        try { & wsl.exe --version *> $null; $wslSystemd = ($LASTEXITCODE -eq 0) } catch { $wslSystemd = $false }
      }
      if ($wslSystemd) {
        Write-Host "WSL2 updated - systemd is available"
      } else {
        Write-Warning "wsl --update ran but WSL still reports no systemd support"
        Write-Host "your node will run without a local cluster until that is resolved."
        Write-Host "a Windows restart usually completes it - nothing else is needed."
      }
    } catch {
      # Declining is an answer. The node still installs and still works on the
      # network; it just cannot host its own inference yet.
      Write-Warning "WSL2 was not updated: $($_.Exception.Message)"
      Write-Host "your node will run without a local cluster (it can still use the network)."
      Write-Host "to enable it later: open PowerShell as Administrator and run 'wsl --update'."
    }
  } elseif ($wslOK) {
    Write-Host "WSL2 is available (systemd supported)"
  } else {
    Write-Host ""
    Write-Host "WSL2 is not installed. Your node needs it to run its own cluster."
    Write-Host "Windows will ask you to approve this - it is a one-time step."
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    try {
      if ($isAdmin) {
        # --no-distribution: the daemon imports its OWN dedicated distro so a
        # node never touches your Ubuntu. Older builds reject the flag, so a
        # plain install is the fallback - a distro you did not ask for is a much
        # smaller problem than no WSL at all.
        & wsl.exe --install --no-distribution *> $null
        if ($LASTEXITCODE -ne 0) { & wsl.exe --install *> $null }
      } else {
        $p = Start-Process -FilePath 'wsl.exe' -ArgumentList '--install','--no-distribution' -Verb RunAs -Wait -PassThru
        if ($p.ExitCode -ne 0) {
          $p = Start-Process -FilePath 'wsl.exe' -ArgumentList '--install' -Verb RunAs -Wait -PassThru
        }
      }
      try { & wsl.exe --status *> $null; $wslOK = ($LASTEXITCODE -eq 0) } catch { $wslOK = $false }
      if ($wslOK) {
        # A fresh `wsl --install` brings the Store build, which has systemd. Ask
        # anyway rather than assume: this is the check that was missing before,
        # and asserting the property is cheaper than shipping a node that fails
        # four steps later with every earlier signal saying it was fine.
        try { & wsl.exe --version *> $null; $wslSystemd = ($LASTEXITCODE -eq 0) } catch { $wslSystemd = $false }
        if (-not $wslSystemd) {
          try {
            if ($isAdmin) { & wsl.exe --update *> $null }
            else { Start-Process -FilePath 'wsl.exe' -ArgumentList '--update' -Verb RunAs -Wait | Out-Null }
            try { & wsl.exe --version *> $null; $wslSystemd = ($LASTEXITCODE -eq 0) } catch { $wslSystemd = $false }
          } catch { }
        }
        Write-Host "WSL2 installed and active"
      } else {
        # Enabling the Windows features needs a reboot. Not a failure of this
        # install, and the node runs fine without a cluster until then.
        $wslNeedsRestart = $true
        Write-Host "WSL2 installed - RESTART REQUIRED to activate it"
      }
    } catch {
      # A declined UAC prompt is an answer, not an error. The node still
      # installs and still works; it just cannot host its own inference yet.
      Write-Warning "WSL2 was not installed: $($_.Exception.Message)"
      Write-Host "your node will run without a local cluster (it can still use the network)."
      Write-Host "to enable it later: open PowerShell as Administrator, run 'wsl --install', then restart."
    }
  }

  # -- WSL2 preflight, third question -------------------------------------------
  # CAN IT ACTUALLY START A VIRTUAL MACHINE?
  #
  # The two checks above ask "is WSL there" and "can this WSL run systemd", and
  # the comment on the first explains at length why one was not enough. It was
  # right and it stopped one question short.
  #
  # A real node passed BOTH. `wsl --status` succeeded, `wsl --version`
  # succeeded, this script printed "WSL2 is available (systemd supported)", and
  # every `wsl --import` the daemon attempted failed for five hours with:
  #
  #   The operation could not be started because a required feature is not
  #   installed.
  #
  # WSL2 runs its distros in a lightweight Hyper-V VM, and that needs the
  # VirtualMachinePlatform Windows optional feature -- separate from WSL, and
  # able to be absent while every wsl.exe subcommand that does not need a VM
  # works perfectly. So the machine reported healthy at every layer and could
  # not create a virtual machine.
  #
  # THE PATTERN, NAMED, BECAUSE IT HAS NOW COST FOUR DIAGNOSES: every one of
  # these tested a PROXY for a capability rather than the capability.
  #
  #   wsl.exe is on PATH        -> WSL is installed     (it ships as a stub)
  #   wsl --status succeeds     -> WSL2 works           (no VM was attempted)
  #   a VM backend was CHOSEN   -> a backend is USABLE
  #   an Nvidia card is present -> CUDA work can run
  #
  # Ask about the exact resource the thing needs, never about something that
  # correlates with it.
  #
  # HERE, AND ONLY HERE. The daemon runs -RunLevel Limited under S4U: no
  # desktop, so it cannot raise a UAC prompt even if it wanted to, so it can
  # NEVER enable a Windows feature for itself. This is the one moment in the
  # life of a gram when elevation exists and a person is present, which is why
  # every privileged step belongs in this file and none belongs in the daemon.
  if ($wslOK) {
    $vmpState = ''
    try {
      # dism.exe over Get-WindowsOptionalFeature: it is in System32 on every
      # Windows, needs no execution policy, and /english pins the output so a
      # localised machine does not silently fail to match.
      $dism = & dism.exe /online /get-featureinfo /featurename:VirtualMachinePlatform /english 2>&1
      foreach ($line in $dism) {
        if ("$line" -match '^\s*State\s*:\s*(.+?)\s*$') { $vmpState = $Matches[1]; break }
      }
    } catch { $vmpState = '' }

    if ($vmpState -eq 'Disabled') {
      Write-Host ""
      Write-Host "WSL2 is present but the Windows feature it needs to start a VM is not enabled."
      Write-Host "Enabling it now - this is the last thing that needs your approval."
      $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      try {
        # `wsl --install --no-distribution` enables BOTH features WSL2 needs in
        # one call, using Microsoft's own definition of what those are. Doing it
        # by name with dism would mean maintaining that list ourselves and being
        # wrong on whichever Windows build changes it.
        #
        # It is safe on a machine that already has WSL: --no-distribution means
        # it touches features only, and never installs an Ubuntu the owner did
        # not ask for.
        if ($isAdmin) {
          & wsl.exe --install --no-distribution *> $null
        } else {
          $p = Start-Process -FilePath 'wsl.exe' -ArgumentList '--install','--no-distribution' -Verb RunAs -Wait -PassThru
          if ($p.ExitCode -ne 0) { throw "wsl --install exited $($p.ExitCode)" }
        }
        # A feature enable does not take effect until a restart. Saying so is
        # the whole value of having checked: without it the daemon retries into
        # a window it cannot succeed in and reports itself broken.
        $wslNeedsRestart = $true
        Write-Host "Windows feature enabled - RESTART REQUIRED before your node can host a cluster"
      } catch {
        Write-Warning "the Windows feature was not enabled: $($_.Exception.Message)"
        Write-Host "your node will run without a local cluster (it can still use the network)."
        Write-Host "to enable it later: open PowerShell as Administrator, run"
        Write-Host "  wsl --install --no-distribution"
        Write-Host "then restart Windows."
      }
    } elseif ($vmpState -eq 'Enable Pending') {
      # Already done, already staged, already needs the same restart. Not a
      # second problem and not worth a second prompt.
      $wslNeedsRestart = $true
      Write-Host "WSL2 virtual machine platform is enabled - RESTART REQUIRED to activate it"
    } elseif ($vmpState -eq 'Enabled') {
      Write-Host "WSL2 can start a virtual machine"
    } else {
      # Not elevated, no dism, or a Windows that answered something new. UNKNOWN
      # IS NOT MISSING: enabling a feature and demanding a restart on a machine
      # that never said it needed one is worse than saying nothing, and the
      # daemon reports the real failure with Windows' own words if it comes to
      # that.
      Write-Host "could not check the WSL2 virtual machine platform (needs Administrator) - continuing"
    }
  }

  # -- register as a background service (Task Scheduler) ------------------------
  # Two separate concerns, both best-effort so a failure in either never aborts
  # an otherwise-successful install:
  #
  # 1. Access Denied -- Register-ScheduledTask can throw this in a plain
  #    (non-elevated) PowerShell. Elevation is NOT required to run the node at
  #    all, only to make it auto-start via Task Scheduler.
  #
  # 2. Visible console window -- a scheduled task launching a console .exe runs
  #    it under an INTERACTIVE logon token by default, which pops a real
  #    console window in the user's session. Closing that window sends
  #    CTRL_CLOSE and kills the process -- not what "background service" means.
  #    -LogonType S4U runs the task in a non-interactive session: no window,
  #    and nothing to accidentally close.
  Write-Host ""
  Write-Host "registering Gram node as a background service..."

  $exePath = Join-Path $dest 'epnd.exe'
  $taskName = "GramNode"
  $serviceRegistered = $false

  # A hidden (S4U) task has no console to show output in -- without redirecting
  # somewhere, `serve`'s logs (engine spin-up, k3s provisioning failures, probe
  # results) are simply gone, and there is no way to tell a running-but-silent
  # node from one whose engine never came up.
  $logDir = Join-Path $dest 'logs'
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $logPath = Join-Path $logDir 'epnd.log'
  # --bootstrap so the daemon PROVISIONS the cluster (WSL VM + k3s + inference
  # pods) on first start, not just checks for one. Idempotent (no-op once k3s is
  # up) and non-fatal. Without it a fresh node never gets a cluster.
  # EPN_LAUNCH TELLS THE DAEMON WHAT STARTED IT.
  #
  # It infers this from whether stdin is a character device, which is right for
  # systemd and launchd and wrong for us: `cmd.exe /c` hands the child a
  # console, so a task-launched node reported itself as "interactive". Every
  # gram in the fleet did, which made the one field that separates "somebody ran
  # this in a terminal" from "the machine starts it at boot" useless exactly
  # when a node went quiet and we needed to know which it was.
  $wrappedArg = "/c `"set EPN_LAUNCH=service && `"$exePath`" serve --bootstrap >> `"$logPath`" 2>&1`""

  # Clean up the old pre-rebrand task name if present, so upgrading doesn't
  # leave two overlapping schedules.
  Get-ScheduledTask -TaskName 'EPNDaemon' -ErrorAction SilentlyContinue |
    Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue

  try {
    $existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($existingTask) {
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
    }

    # TWO TRIGGERS, NOT ONE. -AtStartup alone means a task that stops for any
    # reason -- the 72h limit below, a power event, a manual stop -- has no route
    # back until the machine is physically rebooted. -AtLogOn gives it a second
    # chance every time the user signs in, which on a laptop is most days.
    $startupTrigger = New-ScheduledTaskTrigger -AtStartup
    $logonTrigger = New-ScheduledTaskTrigger -AtLogOn
    # A THIRD TRIGGER, SO A SLEEPING MACHINE IS STILL A NODE.
    #
    # A laptop that sleeps stops being reachable and stops reporting, and in the
    # fleet view that is indistinguishable from a crash -- two Macs went quiet
    # within minutes of each other mid-campaign and looked exactly like
    # failures. An hourly trigger with WakeToRun set brings the machine up long
    # enough to say it is alive and take any work that is waiting.
    #
    # It fires against a task that is ALREADY RUNNING most of the time, which is
    # why MultipleInstances IgnoreNew matters: the wake is the point, the
    # duplicate start is discarded.
    $hourlyTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Hours 1)
    $taskAction = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument $wrappedArg
    # THE THREE DEFAULTS THAT KILLED THE FLEET.
    #
    # New-ScheduledTaskSettingsSet defaults DisallowStartIfOnBatteries and
    # StopIfGoingOnBatteries to TRUE. On a laptop that means: install while
    # plugged in, it runs; unplug, Windows STOPS the daemon; and it then refuses
    # to start it again for as long as the machine is on battery. The node
    # connects for exactly one day and is never seen again -- which is the
    # signature 16 of 28 grams in the fleet actually show.
    #
    # ExecutionTimeLimit defaults to PT72H. This is a long-running daemon, not a
    # batch job: after three days Task Scheduler force-kills it. Zero means no
    # limit, which is the only correct value for a service.
    #
    # Priority defaults to 7, which also puts every disk read behind all others; 6 is
    # the lowest with ordinary ones (epnd-autoupdate.ps1, Repair-GramTasks).
    $taskSettings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -WakeToRun -Priority 6
    $taskPrincipal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType S4U -RunLevel Limited
    $task = New-ScheduledTask -Action $taskAction -Trigger @($startupTrigger, $logonTrigger, $hourlyTrigger) -Settings $taskSettings -Principal $taskPrincipal -Description "Gram node -- auto-starts on boot and auto-restarts on failure, runs hidden"
    Register-ScheduledTask -TaskName $taskName -InputObject $task -Force -ErrorAction Stop | Out-Null
    Start-ScheduledTask -TaskName $taskName -ErrorAction Stop

    # REGISTERING A TASK IS NOT RUNNING ONE, and this script used to announce
    # "installed and running in the background" purely on the strength of two
    # cmdlets returning. They return successfully in cases where nothing starts:
    # Start-ScheduledTask only QUEUES the task, so an S4U principal that lacks the
    # "Log on as a batch job" right -- a normal state on a locked-down or
    # domain-joined machine -- fails afterwards, inside Task Scheduler, where the
    # only trace is the task's LastTaskResult. That is exactly what a user saw:
    # the installer said the node was running, and it was not.
    #
    # There is a fact available here that settles it, so check the fact: is there
    # an epnd.exe running out of the directory we just installed into. If not,
    # treat it as a failed registration and take the fallback path below, which
    # starts the node directly and does work.
    $running = $false
    $deadline = (Get-Date).AddSeconds(25)
    while (-not $running -and (Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 2
      $running = [bool](Get-CimInstance Win32_Process -Filter "Name='epnd.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -eq $exePath })
    }
    if (-not $running) {
      $lastResult = (Get-ScheduledTaskInfo -TaskName $taskName -ErrorAction SilentlyContinue).LastTaskResult
      throw "the GramNode task was registered but no node process started (task result: $lastResult)"
    }

    # ONE LAUNCHER, NOT TWO.
    #
    # The HKCU Run entry below is a FALLBACK for when task registration is
    # denied. Nothing ever removed it once the task started working, so a
    # machine that failed once and succeeded later ended up with both -- two
    # launch paths at different privilege levels, racing for the same ports and
    # resolving different homes. That is how one machine grows two identities,
    # and this fleet has at least two stale identities with the live machine's
    # exact hardware profile to show for it.
    try {
      Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' `
        -Name 'GramNode' -ErrorAction SilentlyContinue
      Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' `
        -Name 'GramNode.disabled-by-claude' -ErrorAction SilentlyContinue
    } catch {}

    Write-Host "Gram node registered in Task Scheduler and running (hidden, no console window)"
    Write-Host "logs: $logPath"
    $serviceRegistered = $true
  } catch {
    Write-Warning "Task Scheduler setup did not produce a running node (Access Denied is common without elevation): $($_.Exception.Message)"
    Write-Host "falling back to a per-user startup entry (starts at login, no elevation needed)..."

    try {
      $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
      Set-ItemProperty -Path $runKey -Name 'GramNode' -Value "cmd.exe $wrappedArg" -Force -ErrorAction Stop
      Write-Host "added login-startup entry (HKCU Run key)"
      $serviceRegistered = $true
    } catch {
      Write-Warning "could not add login-startup entry either: $($_.Exception.Message)"
      Write-Host "you can still run the node manually: $exePath serve --bootstrap"
    }

    # Start it now regardless, so this session has a running node -- hidden,
    # same as the Task Scheduler path, logs to the same file.
    #
    # --bootstrap, matching every other launch path in this script. This branch
    # used to start a bare `serve`, so the ONE case that lands here -- a
    # non-elevated install where Task Scheduler registration was denied -- got a
    # node that never provisioned a cluster. The registered task and the HKCU Run
    # key both carry the flag ($wrappedArg); only the immediate start did not, so
    # the node ran clusterless until the next reboot picked up the Run key and
    # silently behaved differently. Two launch paths for one install must not
    # disagree about what the node is.
    try {
      Start-Process -FilePath $exePath -ArgumentList 'serve','--bootstrap' -WindowStyle Hidden -RedirectStandardOutput $logPath -RedirectStandardError "$logPath.err"
      Write-Host "started Gram node for this session -- logs: $logPath"
    } catch {
      Write-Warning "could not start Gram node: $($_.Exception.Message)"
    }

    Write-Host ""
    Write-Host "note: for full auto-start on boot (not just login) and auto-restart on"
    Write-Host "crash, re-run this installer from an Administrator PowerShell:"
    Write-Host "  irm https://raw.githubusercontent.com/50gramx/eapp-releases/main/scripts/install.ps1 | iex"
  }

  # -- install and register auto-update script --------------------------------
  Write-Host "installing auto-update script..."

  $scriptPath = Join-Path $dest 'epnd-autoupdate.ps1'
  try {
    $updateScript = @"
`$ErrorActionPreference = 'Continue'
`$repo = '50gramx/eapp-releases'
`$tag = 'epnd-latest'
`$base = "https://github.com/`$repo/releases/download/`$tag"
`$arch = if ([System.Environment]::Is64BitOperatingSystem) {
  if (`$env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
} else { throw 'unsupported arch' }
`$asset = "epnd-windows-`$arch.exe"
`$dest = Join-Path `$env:LOCALAPPDATA 'epnd'
`$bin = Join-Path `$dest 'epnd.exe'
`$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("gram-update-" + [System.Guid]::NewGuid())
New-Item -ItemType Directory -Force -Path `$tmp | Out-Null
try {
  try {
    Invoke-WebRequest -Uri "`$base/checksums.txt" -OutFile (Join-Path `$tmp 'checksums.txt') -UseBasicParsing -ErrorAction Stop
  } catch {
    exit 0
  }
  # Self-update THIS updater script: it replaces epnd.exe but never itself, so a
  # bug in it would strand every node on an old build with no remote fix. Pull the
  # published, checksum-verified copy over ourselves (effective next run) -- this is
  # what lets the binary-lock fix reach nodes without a manual reinstall.
  if (`$PSCommandPath) {
    `$selfLine = Select-String -Path (Join-Path `$tmp 'checksums.txt') -Pattern "[ *]epnd-autoupdate.ps1`$" | Select-Object -First 1
    if (`$selfLine) {
      `$selfWant = ((`$selfLine.Line -split '\s+')[0]).ToLower()
      `$selfHave = (Get-FileHash -Path `$PSCommandPath -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash.ToLower()
      if (`$selfHave -ne `$selfWant) {
        try {
          Invoke-WebRequest -Uri "`$base/epnd-autoupdate.ps1" -OutFile (Join-Path `$tmp 'self.ps1') -UseBasicParsing -ErrorAction Stop
          `$selfGot = (Get-FileHash -Path (Join-Path `$tmp 'self.ps1') -Algorithm SHA256).Hash.ToLower()
          if (`$selfGot -eq `$selfWant) { Copy-Item (Join-Path `$tmp 'self.ps1') `$PSCommandPath -Force -ErrorAction Stop }
        } catch { }
      }
    }
  }
  `$line = Select-String -Path (Join-Path `$tmp 'checksums.txt') -Pattern "[ *]`$asset`$" | Select-Object -First 1
  if (-not `$line) { exit 0 }
  `$want = (`$line.Line -split '\s+')[0]
  if (Test-Path `$bin) {
    `$have = (Get-FileHash -Path `$bin -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash.ToLower()
  } else {
    `$have = ""
  }
  if (`$have -eq `$want.ToLower()) { exit 0 }
  Invoke-WebRequest -Uri "`$base/`$asset" -OutFile (Join-Path `$tmp 'epnd.exe') -UseBasicParsing -ErrorAction Stop
  `$got = (Get-FileHash -Path (Join-Path `$tmp 'epnd.exe') -Algorithm SHA256 -ErrorAction Stop).Hash.ToLower()
  if (`$got -ne `$want.ToLower()) { exit 1 }
  Stop-ScheduledTask -TaskName 'GramNode' -ErrorAction SilentlyContinue
  # Stop-ScheduledTask does NOT reliably kill epnd.exe: the GramNode task launches
  # it via a cmd.exe wrapper, so epnd.exe is a GRANDCHILD that gets orphaned and
  # keeps the binary file-locked. That made Copy-Item fail every cycle, so the node
  # silently stayed on the old build. Kill the actual running binary at `$bin
  # (path-matched; fall back to any epnd.exe if the path can't be read).
  `$procs = Get-CimInstance Win32_Process -Filter "Name='epnd.exe'" -ErrorAction SilentlyContinue
  `$targets = `$procs | Where-Object { `$_.ExecutablePath -eq `$bin }
  if (-not `$targets) { `$targets = `$procs }
  `$targets | ForEach-Object { Stop-Process -Id `$_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 700
  # Rename-then-replace: Windows can MOVE a running/locked exe aside even when it
  # cannot be overwritten in place, so the swap succeeds even if a handle lingers
  # (AV scan, slow exit). The old copy is removed after.
  `$old = "`$bin.old"
  Remove-Item `$old -Force -ErrorAction SilentlyContinue
  if (Test-Path `$bin) { Move-Item -Path `$bin -Destination `$old -Force -ErrorAction SilentlyContinue }
  Copy-Item (Join-Path `$tmp 'epnd.exe') `$bin -Force -ErrorAction Stop
  Remove-Item `$old -Force -ErrorAction SilentlyContinue
  Start-ScheduledTask -TaskName 'GramNode' -ErrorAction SilentlyContinue
} finally {
  Remove-Item -Recurse -Force `$tmp -ErrorAction SilentlyContinue
}
"@
    Set-Content -Path $scriptPath -Value $updateScript -Encoding utf8 -Force
  } catch {
    Write-Warning "could not install auto-update script: $_"
  }

  # Register auto-update task (runs every 15 minutes) -- same elevation and
  # hidden-window handling as the main service task, independently best-effort.
  #
  # No -RepetitionDuration: Task Scheduler's XML serializer rejects the
  # ~100-year duration `New-TimeSpan -Days 36500` produces ("value ...
  # incorrectly formatted or out of range", P36500D). Omitting it entirely
  # means "repeat forever" -- exactly what's wanted, and it's valid XML.
  $updateTaskName = "GramNodeAutoUpdate"
  $autoUpdateRegistered = $false

  Get-ScheduledTask -TaskName 'EPNDaemonAutoUpdate' -ErrorAction SilentlyContinue |
    Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue

  try {
    $existingUpdateTask = Get-ScheduledTask -TaskName $updateTaskName -ErrorAction SilentlyContinue
    if ($existingUpdateTask) {
      Unregister-ScheduledTask -TaskName $updateTaskName -Confirm:$false -ErrorAction Stop
    }

    $updateTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(30) -RepetitionInterval (New-TimeSpan -Minutes 15)
    $updateAction = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$scriptPath`""
    # Same power defaults, same consequence, and worse: an updater stopped on
    # battery cannot deliver the fix that repairs the node. The updater must be
    # the one thing that always gets to run.
    # -- A BOUNDED RUN, BECAUSE IgnoreNew MAKES A WEDGED ONE PERMANENT ------
    #
    # ExecutionTimeLimit was Zero, which means UNLIMITED, and MultipleInstances
    # is IgnoreNew, which means no new run starts while one is alive. Together
    # those say: one run that never returns ends the update cadence on this
    # machine forever, and Task Scheduler will never intervene.
    #
    # That is not hypothetical. This fleet's roomy Windows gram last wrote
    # "updated" at 13:47 and had produced nothing 86 minutes later, five windows
    # missed, while a peer had already taken the next build. The script gets as
    # far as writing its state and then enters the restart path -- which does
    # Stop-ScheduledTask, Stop-Process and Start-ScheduledTask, and this very
    # file records that "Stop-ScheduledTask does NOT reliably kill epnd.exe".
    #
    # Ten minutes. The download is capped at 600s by the script's own
    # Invoke-WebRequest timeouts, so a run that has not finished by then is not
    # slow, it is stuck. The SCHEDULER enforces it rather than the script,
    # deliberately: a script wedged in a way it cannot observe cannot time
    # itself out, which is the whole failure being closed.
    #
    # The node task above keeps Zero and should: it supervises a long-running
    # daemon, where a time limit would kill the thing it exists to keep alive.
    $updateSettings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -WakeToRun -Priority 6 -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
    # RunLevel Highest, unlike the node task. Modifying a task in the root
    # folder requires elevation, so a Limited updater can never repair the
    # settings on a node that already exists -- which is exactly the trap the
    # current fleet is in. S4U raises no UAC prompt, so this costs the user
    # nothing and buys the updater the ability to fix the next mistake.
    $updatePrincipal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType S4U -RunLevel Highest
    $updateTask = New-ScheduledTask -Action $updateAction -Trigger $updateTrigger -Settings $updateSettings -Principal $updatePrincipal -Description "Gram node auto-update -- checks for updates every 15 minutes"
    Register-ScheduledTask -TaskName $updateTaskName -InputObject $updateTask -Force -ErrorAction Stop | Out-Null
    Start-ScheduledTask -TaskName $updateTaskName -ErrorAction SilentlyContinue

    Write-Host "auto-update task registered in Task Scheduler"
    $autoUpdateRegistered = $true
  } catch {
    Write-Warning "auto-update task registration failed (needs the same elevation as the service task): $($_.Exception.Message)"
  }

  Write-Host ""
  if ($serviceRegistered -and $autoUpdateRegistered) {
    Write-Host "[ok] Gram node is installed and running in the background"
    Write-Host "  * auto-starts on boot"
    Write-Host "  * auto-restarts on crash"
    Write-Host "  * auto-updates every 15 minutes"
    Write-Host "  * no visible window -- it runs hidden, closing a terminal does not stop it"
    Write-Host "  * logs: $logPath"
  } else {
    Write-Host "[ok] Gram node is installed and running for this session"
    Write-Host "  * re-run from an Administrator PowerShell for full auto-start/auto-update"
  }
  Write-Host "  * run: epnd status"
  # LAST LINE, and deliberately last: it is the only thing left for a person to
  # do, and burying it above the summary is how it gets missed. The node is
  # genuinely installed and running either way -- it just cannot host its own
  # cluster until Windows comes back up.
  if ($wslNeedsRestart) {
    Write-Host ""
    Write-Host "RESTART THIS COMPUTER to finish enabling WSL2." -ForegroundColor Yellow
    Write-Host "  until then your node runs without a local cluster (the network still works)"
    Write-Host "  nothing else is needed after the restart - it provisions itself"
  }
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
