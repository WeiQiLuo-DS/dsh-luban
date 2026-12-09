# Silent restart helper for dsh-workbench-v2.
# Spawned detached by parts/host-reloader after a double-idle verdict.
# It validates the launch plan, resolves the real root pid for the desktop GUI, stops the whole
# process tree, relaunches per mode (desktop GUI / CLI-inside-Electron / plain web) without
# stealing focus, then waits for the right endpoint and flips the handoff to "ready".
#
# Deliberately ASCII-only: Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
# Data files are always read/written as UTF-8 without BOM.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$PlanPath,
  [Parameter(Mandatory = $true)][string]$HandoffPath,
  [int]$OwnerPid = 0,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Read-JsonFile([string]$Path) {
  $text = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
  $text = $text.TrimStart([char]0xFEFF)
  return ($text | ConvertFrom-Json)
}

function Write-JsonFile([string]$Path, $Value) {
  $json = $Value | ConvertTo-Json -Depth 12
  [System.IO.File]::WriteAllText($Path, $json + "`n", $script:Utf8NoBom)
}

function Fail-Handoff([string]$Reason) {
  try {
    if (Test-Path -LiteralPath $HandoffPath) {
      $data = Read-JsonFile $HandoffPath
      $data | Add-Member -NotePropertyName phase -NotePropertyValue "failed" -Force
      $data | Add-Member -NotePropertyName failedAt -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
      $data | Add-Member -NotePropertyName error -NotePropertyValue $Reason -Force
      Write-JsonFile $HandoffPath $data
    }
  } catch { }
}

# ---- Win32: foreground / minimized / deactivate-show ----
if (-not ("WbWin32" -as [type])) {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class WbWin32 {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
"@
}

$SW_SHOWNOACTIVATE = 4
$SW_SHOWMINNOACTIVE = 7

function Quote-Arg([string]$Value) {
  if ($null -eq $Value) { return '""' }
  if ($Value -match '[\s"]') {
    return '"' + ($Value -replace '"', '\"') + '"'
  }
  return $Value
}

function Get-ProcInfo([int]$ProcessId) {
  if ($ProcessId -le 0) { return $null }
  try { return Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop } catch { return $null }
}

function Stop-PidBestEffort([int]$TargetPid, [switch]$Tree) {
  if ($TargetPid -le 0 -or $TargetPid -eq $PID) { return }
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    if ($Tree) {
      $null = & taskkill.exe /PID $TargetPid /T /F 2>&1
    } else {
      $null = & taskkill.exe /PID $TargetPid /F 2>&1
    }
  } catch {
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

# All live descendants of a pid, breadth-first. This script is one of them: never kill $PID.
function Get-DescendantPids([int]$RootPid) {
  $all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
  $children = @{}
  foreach ($proc in $all) {
    $parent = [int]$proc.ParentProcessId
    if (-not $children.ContainsKey($parent)) { $children[$parent] = New-Object System.Collections.Generic.List[int] }
    $children[$parent].Add([int]$proc.ProcessId)
  }
  $result = New-Object System.Collections.Generic.List[int]
  $queue = New-Object System.Collections.Queue
  $queue.Enqueue($RootPid)
  $seen = @{}
  $seen[$RootPid] = $true
  while ($queue.Count -gt 0) {
    $current = [int]$queue.Dequeue()
    if (-not $children.ContainsKey($current)) { continue }
    foreach ($child in $children[$current]) {
      if ($seen.ContainsKey($child)) { continue }
      $seen[$child] = $true
      $result.Add($child)
      $queue.Enqueue($child)
    }
  }
  return ,$result
}

try {
  if (-not (Test-Path -LiteralPath $PlanPath)) { throw "plan file missing: $PlanPath" }
  $plan = Read-JsonFile $PlanPath
} catch {
  Fail-Handoff "plan-unreadable"
  exit 2
}

# ---- Validate before anything can be killed ----
$errors = New-Object System.Collections.Generic.List[string]
if (-not $plan.execPath -or -not [System.IO.Path]::IsPathRooted([string]$plan.execPath)) { $errors.Add("execPath must be absolute") }
elseif (-not (Test-Path -LiteralPath ([string]$plan.execPath))) { $errors.Add("execPath missing") }
if (-not $plan.cwd -or -not (Test-Path -LiteralPath ([string]$plan.cwd) -PathType Container)) { $errors.Add("cwd missing") }
if ($plan.kind -ne "electron" -and $plan.kind -ne "web") { $errors.Add("unsupported kind") }
if (-not ($plan.pid -as [int]) -or [int]$plan.pid -le 0) { $errors.Add("pid invalid") }
if ($OwnerPid -gt 0 -and [int]$plan.pid -gt 0 -and $OwnerPid -ne [int]$plan.pid) { $errors.Add("owner pid does not match the launch plan") }
if ($plan.kind -eq "web" -and (-not $plan.port -or [int]$plan.port -le 0 -or [int]$plan.port -gt 65535)) { $errors.Add("web port invalid") }
if ($plan.kind -eq "electron" -and @($plan.args).Count -gt 0) { $errors.Add("electron GUI plan must not carry worker args") }

$planArgs = @($plan.args)
for ($i = 0; $i -lt $planArgs.Count; $i++) {
  $arg = [string]$planArgs[$i]
  if ($arg -match "[`r`n`0]") { $errors.Add("argument contains control characters") }

  $portValue = $null
  $profileValue = $null
  if ($arg -eq "--port") {
    if ($i + 1 -lt $planArgs.Count -and -not ([string]$planArgs[$i + 1]).StartsWith("--")) {
      $portValue = [string]$planArgs[$i + 1]
      $i += 1
    } else {
      $errors.Add("--port missing value")
    }
  } elseif ($arg.StartsWith("--port=")) {
    $portValue = $arg.Substring(7)
  } elseif ($arg -eq "--profile") {
    if ($i + 1 -lt $planArgs.Count -and -not ([string]$planArgs[$i + 1]).StartsWith("--")) {
      $profileValue = [string]$planArgs[$i + 1]
      $i += 1
    } else {
      $errors.Add("--profile missing value")
    }
  } elseif ($arg.StartsWith("--profile=")) {
    $profileValue = $arg.Substring(10)
  }

  if ($null -ne $portValue) {
    $portNumber = 0
    if (-not [int]::TryParse($portValue, [ref]$portNumber) -or $portNumber -lt 1 -or $portNumber -gt 65535) {
      $errors.Add("--port must be a numeric port 1..65535, got '$portValue'")
    }
  }
  if ($null -ne $profileValue) {
    if ($profileValue.Trim() -eq "" -or $profileValue -match '[\\/:]') {
      $errors.Add("--profile must not contain path separators (/ \ :), got '$profileValue'")
    }
  }
}

$fgHandle = [WbWin32]::GetForegroundWindow()
$oldWasForeground = $false
$oldWasMinimized = $false
$restoreFocus = $true
$oldProc = $null
$windowProc = $null
$targetKillPid = $OwnerPid
$killTreePids = New-Object System.Collections.Generic.List[int]

if ($OwnerPid -gt 0) {
  $oldProc = Get-Process -Id $OwnerPid -ErrorAction SilentlyContinue
  if ($oldProc) {
    try {
      $oldPath = $oldProc.Path
      if ($oldPath -and ([System.IO.Path]::GetFullPath($oldPath) -ne [System.IO.Path]::GetFullPath([string]$plan.execPath))) {
        $errors.Add("owner pid is not the planned executable")
      }
    } catch { }
    $killTreePids.Add($OwnerPid)
    if ($oldProc.MainWindowHandle -ne [IntPtr]::Zero) { $windowProc = $oldProc }

    # A desktop GUI runs the utility host in a child process; the pid holding the single-instance
    # lock and the main window is the topmost ancestor with the same executable.
    if ($plan.kind -eq "electron") {
      $node = Get-ProcInfo $OwnerPid
      $hop = 0
      while ($null -ne $node -and $hop -lt 12) {
        $parentId = [int]$node.ParentProcessId
        if ($parentId -le 0) { break }
        $parent = Get-ProcInfo $parentId
        if ($null -eq $parent) { break }
        if ([string]$parent.ExecutablePath -ne [string]$plan.execPath) { break }
        $targetKillPid = $parentId
        $killTreePids.Add($parentId)
        $parentProcess = Get-Process -Id $parentId -ErrorAction SilentlyContinue
        if ($null -ne $parentProcess -and $parentProcess.MainWindowHandle -ne [IntPtr]::Zero) {
          if ($null -eq $windowProc) { $windowProc = $parentProcess }
          # The GUI root owns the window; never climb into its launcher/shell above.
          break
        }
        $node = $parent
        $hop += 1
      }
    }
  }
}

if ($null -ne $windowProc -and $windowProc.MainWindowHandle -ne [IntPtr]::Zero) {
  $oldWasMinimized = [WbWin32]::IsIconic($windowProc.MainWindowHandle)
  $oldWasForeground = ($windowProc.MainWindowHandle -eq $fgHandle)
}
$restoreFocus = -not $oldWasForeground

if ($errors.Count -gt 0) {
  $message = ($errors -join "; ")
  if ($DryRun) {
    Write-Output (ConvertTo-Json -Compress @{ ok = $false; dryRun = $true; wouldKillPid = $OwnerPid; wouldKillRootPid = $targetKillPid; errors = $errors.ToArray() })
    exit 2
  }
  Fail-Handoff $message
  exit 2
}

# ---- Dry run: prove the plan parses and the environment is coherent, touch nothing ----
if ($DryRun) {
  $previewPath = "$HandoffPath.preview.json"
  $previewDir = Split-Path -Parent $previewPath
  if ($previewDir -and -not (Test-Path -LiteralPath $previewDir)) {
    New-Item -ItemType Directory -Force -Path $previewDir | Out-Null
  }
  $preview = [ordered]@{
    ok = $true
    dryRun = $true
    plannedAt = (Get-Date).ToUniversalTime().ToString("o")
    wouldKillPid = $OwnerPid
    wouldKillRootPid = $targetKillPid
    killTreePids = @($killTreePids)
    kind = [string]$plan.kind
    cliInsideElectron = ($plan.cliInsideElectron -eq $true)
    env = $plan.env
    oldWasForeground = $oldWasForeground
    oldWasMinimized = $oldWasMinimized
    execPath = [string]$plan.execPath
    cwd = [string]$plan.cwd
    args = @($plan.args)
    port = $plan.port
    origin = [string]$plan.origin
    scriptPath = [string]$plan.scriptPath
  }
  Write-JsonFile $previewPath $preview
  Write-Output (ConvertTo-Json -Compress $preview)
  exit 0
}

# ---- Stop the whole tree (desktop GUI: root pid holds the single-instance lock) ----
if ($targetKillPid -gt 0) {
  if ($targetKillPid -eq $PID -or $OwnerPid -eq $PID) {
    Fail-Handoff "refuse-to-kill-self"
    exit 3
  }
  $selfSet = @{}
  foreach ($s in (Get-DescendantPids $PID)) { $selfSet[[int]$s] = $true }
  $selfSet[[int]$PID] = $true
  $rawTreePids = Get-DescendantPids $targetKillPid
  $treePids = New-Object System.Collections.Generic.List[int]
  foreach ($tp in $rawTreePids) {
    if (-not $selfSet.ContainsKey([int]$tp)) { $treePids.Add([int]$tp) }
  }

  # Desktop GUI: terminate the outer Electron root shell first (without -Tree so $PID is untouched)
  # before killing $OwnerPid, preventing Electron from popping up a spurious utility-process crash dialog.
  if ($targetKillPid -gt 0 -and $targetKillPid -ne $OwnerPid -and -not $selfSet.ContainsKey($targetKillPid)) {
    Stop-PidBestEffort -TargetPid $targetKillPid
    for ($i = 0; $i -lt 15; $i++) {
      if ($null -eq (Get-Process -Id $targetKillPid -ErrorAction SilentlyContinue)) { break }
      Start-Sleep -Milliseconds 100
    }
  }

  # This script (and its conhost child) is a descendant of the old host. End its own parent
  # without /T so the later tree kill cannot reach back or kill our conhost mid-restart.
  if ($OwnerPid -gt 0 -and $OwnerPid -ne $PID -and -not $selfSet.ContainsKey($OwnerPid)) {
    if ($null -ne (Get-Process -Id $OwnerPid -ErrorAction SilentlyContinue)) {
      Stop-PidBestEffort -TargetPid $OwnerPid
    }
    for ($i = 0; $i -lt 50; $i++) {
      if ($null -eq (Get-Process -Id $OwnerPid -ErrorAction SilentlyContinue)) { break }
      Start-Sleep -Milliseconds 100
    }
  }

  # Now sweep remaining descendants excluding $selfSet, $targetKillPid, and $OwnerPid.
  foreach ($treePid in $treePids) {
    if ($selfSet.ContainsKey([int]$treePid) -or $treePid -eq $targetKillPid -or $treePid -eq $OwnerPid) { continue }
    if ($null -ne (Get-Process -Id $treePid -ErrorAction SilentlyContinue)) {
      Stop-PidBestEffort -TargetPid $treePid
    }
  }

  $stubborn = $true
  for ($i = 0; $i -lt 100; $i++) {
    $targetAlive = $null -ne (Get-Process -Id $targetKillPid -ErrorAction SilentlyContinue)
    $ownerAlive = if ($OwnerPid -gt 0) { $null -ne (Get-Process -Id $OwnerPid -ErrorAction SilentlyContinue) } else { $false }
    if (-not $targetAlive -and -not $ownerAlive) { $stubborn = $false; break }
    Start-Sleep -Milliseconds 200
  }
  if ($stubborn) {
    Fail-Handoff "old-process-tree-still-alive"
    exit 3
  }
}

# ---- Relaunch per mode without stealing focus ----
# CLI-inside-Electron must keep ELECTRON_RUN_AS_NODE=1; the desktop GUI must not inherit it.
$homeDir = Split-Path -Parent $HandoffPath
$endpointFile = Join-Path $homeDir "runtime-endpoint.json"
$baselineUpdatedAt = ""
try {
  if (Test-Path -LiteralPath $endpointFile) {
    $baselineEndpoint = Read-JsonFile $endpointFile
    $baselineUpdatedAt = [string]$baselineEndpoint.updatedAt
  }
} catch { }

if ($null -ne $plan.env) {
  foreach ($prop in $plan.env.PSObject.Properties) {
    if ($prop.Name -eq "ELECTRON_RUN_AS_NODE") { continue }
    if ($null -eq $prop.Value) {
      Remove-Item -LiteralPath "Env:\$($prop.Name)" -ErrorAction SilentlyContinue
    } else {
      Set-Item -LiteralPath "Env:\$($prop.Name)" -Value ([string]$prop.Value)
    }
  }
}

$isCliInsideElectron = ($plan.kind -eq "web") -and (($plan.cliInsideElectron -eq $true) -or ([string]$plan.env.ELECTRON_RUN_AS_NODE -eq "1"))
$env:ELECTRON_NO_ATTACH_CONSOLE = $null
if ($isCliInsideElectron) {
  $env:ELECTRON_RUN_AS_NODE = "1"
} else {
  $env:ELECTRON_RUN_AS_NODE = $null
}

$argLine = (@($plan.args) | ForEach-Object { Quote-Arg ([string]$_) }) -join ' '
$startArgs = @{
  FilePath = [string]$plan.execPath
  PassThru = $true
  WorkingDirectory = [string]$plan.cwd
}
if ($argLine) { $startArgs.ArgumentList = $argLine }
if ($isCliInsideElectron) {
  # CLI-inside-Electron runs as a background service: no console window may appear at all.
  $startArgs.WindowStyle = "Hidden"
} elseif ($plan.kind -eq "web" -and $restoreFocus) {
  $startArgs.WindowStyle = "Minimized"
}

try {
  $newProc = Start-Process @startArgs
} catch {
  Fail-Handoff "launch-failed"
  exit 4
}

if ($plan.kind -eq "electron" -and $restoreFocus) {
  Start-Sleep -Milliseconds 400
  try {
    $newProc.Refresh()
    $newHwnd = $newProc.MainWindowHandle
    if ($newHwnd -ne [IntPtr]::Zero) {
      $mode = if ($oldWasMinimized) { $SW_SHOWMINNOACTIVE } else { $SW_SHOWNOACTIVATE }
      [void][WbWin32]::ShowWindow($newHwnd, $mode)
    }
  } catch { }
}

if ($restoreFocus -and $fgHandle -ne [IntPtr]::Zero) {
  for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 200
    $current = [WbWin32]::GetForegroundWindow()
    if ($current -ne $fgHandle -and [WbWin32]::IsWindow($fgHandle)) {
      [void][WbWin32]::SetForegroundWindow($fgHandle)
    }
  }
}

# ---- Wait for the right endpoint to answer, then mark the handoff ready ----
$deadline = (Get-Date).AddSeconds(120)
$ready = $false
$apiBase = ""
$directPort = 0
if ($plan.kind -eq "web" -and [int]$plan.port -gt 0) { $directPort = [int]$plan.port }

while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 500
  if ($null -ne $newProc -and $newProc.HasExited -and $directPort -eq 0 -and $plan.kind -ne "electron") {
    Fail-Handoff "relaunched-process-exited-$($newProc.ExitCode)"
    Write-Output (ConvertTo-Json -Compress @{ ok = $false; phase = "failed"; error = "relaunched-process-exited"; exitCode = $newProc.ExitCode })
    exit 5
  }
  if ($directPort -gt 0) {
    $apiBase = "http://127.0.0.1:$directPort/api/workbench-v2"
  } else {
    try {
      if (Test-Path -LiteralPath $endpointFile) {
        $endpoint = Read-JsonFile $endpointFile
        $stamp = [string]$endpoint.updatedAt
        $endpointPid = [int]$endpoint.pid
        if ($stamp -ne $baselineUpdatedAt -and $endpointPid -ne $OwnerPid -and $endpoint.apiBase) {
          $apiBase = ([string]$endpoint.apiBase).TrimEnd("/")
        }
      }
    } catch { }
    if (-not $apiBase -and $plan.origin) { $apiBase = (([string]$plan.origin).TrimEnd("/")) + "/api/workbench-v2" }
  }
  if ($apiBase) {
    try {
      $response = Invoke-WebRequest -UseBasicParsing -Uri "$apiBase/config" -TimeoutSec 3
      if ($response.StatusCode -eq 200) { $ready = $true; break }
    } catch { }
  }
}

if ($ready) {
  try {
    $handoff = Read-JsonFile $HandoffPath
    # Recovery may already have completed the handoff; never downgrade it back to "ready".
    if ([string]$handoff.phase -ne "completed") {
      $handoff | Add-Member -NotePropertyName phase -NotePropertyValue "ready" -Force
      $handoff | Add-Member -NotePropertyName readyAt -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
      $handoff | Add-Member -NotePropertyName newPid -NotePropertyValue $newProc.Id -Force
      $handoff | Add-Member -NotePropertyName focusRestored -NotePropertyValue $restoreFocus -Force
      Write-JsonFile $HandoffPath $handoff
    }
  } catch {
    exit 5
  }
  Write-Output (ConvertTo-Json -Compress @{ ok = $true; phase = "ready"; newPid = $newProc.Id; apiBase = $apiBase })
  exit 0
}

Fail-Handoff "endpoint-timeout"
Write-Output (ConvertTo-Json -Compress @{ ok = $false; phase = "failed"; error = "endpoint-timeout"; apiBase = $apiBase })
exit 5
