param([Parameter(Mandatory=$true)][string]$PlanPath)
$ErrorActionPreference = 'Stop'
$plan = Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8 | ConvertFrom-Json
$jobDir = [IO.Path]::GetFullPath((Split-Path -Parent $PlanPath))
$installDir = [IO.Path]::GetFullPath($plan.installDir)
$dataDir = [IO.Path]::GetFullPath($plan.dataDir)
$previousDir = $installDir + '.previous-' + $plan.id
$failedDir = $installDir + '.failed-' + $plan.id
$extractDir = $null
$preUpdateState = $null
$preUpdateInstanceId = $null
$movedOld = $false
$startedCandidate = $false
$step = 'validate plan'

function Within([string]$Parent, [string]$Child) {
  $base = [IO.Path]::GetFullPath($Parent).TrimEnd('\')
  $target = [IO.Path]::GetFullPath($Child)
  return $target.Equals($base, [StringComparison]::OrdinalIgnoreCase) -or $target.StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase)
}
function Result([string]$Status, [string]$Message) {
  $value = @{ jobId=$plan.id; status=$Status; version=$plan.version; previousVersion=$plan.oldVersion; message=$Message; at=[DateTime]::UtcNow.ToString('o') }
  $value | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $dataDir 'updates\last-result.json') -Encoding UTF8
  $value | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $jobDir 'result.json') -Encoding UTF8
}
function MoveApplication([string]$Source, [string]$Destination) {
  $resolvedSource = [IO.Path]::GetFullPath($Source)
  $resolvedDestination = [IO.Path]::GetFullPath($Destination)
  $parent = Split-Path -Parent $installDir
  if (-not (Within $parent $resolvedSource) -and -not (Within $jobDir $resolvedSource)) { throw 'Unsafe application move source.' }
  if ((Split-Path -Parent $resolvedDestination) -ne $parent) { throw 'Unsafe application move destination.' }
  if ([IO.Path]::GetPathRoot($resolvedSource) -ne [IO.Path]::GetPathRoot($resolvedDestination)) { throw 'Application directory switch requires the same volume.' }
  for ($attempt=0; $attempt -lt 20; $attempt++) {
    # Directory.Move performs a same-volume directory rename. Move-Item can move
    # children separately and nest a retry inside an existing destination.
    try { [IO.Directory]::Move($resolvedSource, $resolvedDestination); return }
    catch { if ($attempt -eq 19) { throw }; Start-Sleep -Milliseconds 250 }
  }
}
function State {
  $stateFile = Join-Path $dataDir 'service.json'
  if (Test-Path -LiteralPath $stateFile) { return Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json }
  return $null
}
function OwnedCandidateProcess($StateValue) {
  $candidateProcess = Get-Process -Id $StateValue.pid -ErrorAction SilentlyContinue
  if (-not $candidateProcess) { return $null }
  if ([string]::IsNullOrEmpty($candidateProcess.Path)) { throw 'Candidate PID executable path is unavailable.' }
  $expectedExe = Join-Path $installDir 'runtime\node.exe'
  if ([IO.Path]::GetFullPath($candidateProcess.Path) -ne [IO.Path]::GetFullPath($expectedExe)) { throw 'Candidate PID no longer belongs to this installation.' }
  $recordedStart = [DateTime]::Parse($StateValue.startedAt).ToUniversalTime()
  if ([Math]::Abs(($candidateProcess.StartTime.ToUniversalTime() - $recordedStart).TotalSeconds) -gt 60) { throw 'Candidate PID start time changed; refusing to terminate it.' }
  return $candidateProcess
}
function StopCandidate {
  $state = State
  if (-not $state -or $state.app -ne 'XianyuMonitor' -or [IO.Path]::GetFullPath($state.appDir) -ne $installDir) { return }
  if ($preUpdateInstanceId -and $state.instanceId -eq $preUpdateInstanceId) { return }
  $process = OwnedCandidateProcess $state
  if (-not $process) { return }
  $expectedExe = Join-Path $installDir 'runtime\node.exe'
  # A failed health check must never become a blanket port/PID kill.
  if ([IO.Path]::GetFullPath($process.Path) -ne [IO.Path]::GetFullPath($expectedExe)) { throw 'Candidate PID no longer belongs to this installation.' }
  try {
    Invoke-RestMethod -Uri ('http://127.0.0.1:' + $state.port + '/api/service/stop') -Method Post -Headers @{ 'X-Xianyu-Control'=$state.controlToken } -TimeoutSec 5 | Out-Null
  } catch {}
  for ($index=0; $index -lt 20; $index++) {
    if (-not (Get-Process -Id $state.pid -ErrorAction SilentlyContinue)) { return }
    Start-Sleep -Milliseconds 250
  }
  $process = OwnedCandidateProcess $state
  if ($process -and [IO.Path]::GetFullPath($process.Path) -eq [IO.Path]::GetFullPath($expectedExe)) {
    Stop-Process -Id $state.pid -Force
    Wait-Process -Id $state.pid -Timeout 10 -ErrorAction SilentlyContinue
  }
}
function StartInstalled([bool]$Candidate) {
  $env:XIANYU_MONITOR_DATA_DIR = $dataDir
  $env:PORT = [string]$plan.port
  $env:XIANYU_MONITOR_UPDATE_BOOT = if ($Candidate) { '1' } else { '' }
  $node = Join-Path $installDir 'runtime\node.exe'
  $service = Join-Path $installDir 'scripts\service.mjs'
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $node
  $info.Arguments = '"' + $service + '" start'
  $info.WorkingDirectory = $installDir
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $launch = [Diagnostics.Process]::Start($info)
  try {
    $stdoutTask = $launch.StandardOutput.ReadToEndAsync()
    $stderrTask = $launch.StandardError.ReadToEndAsync()
    if (-not $launch.WaitForExit(45000)) {
      try { $launch.Kill() } catch {}
      throw 'Service launcher timed out.'
    }
    [IO.File]::WriteAllText((Join-Path $jobDir 'launch.log'), $stdoutTask.GetAwaiter().GetResult())
    [IO.File]::WriteAllText((Join-Path $jobDir 'launch-error.log'), $stderrTask.GetAwaiter().GetResult())
    if ($launch.ExitCode -ne 0) { throw 'Service launcher failed. Inspect update job launch.log.' }
  } finally { $launch.Dispose() }
  $state = State
  if (-not $state) { throw 'Service did not create an ownership record.' }
  $health = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $state.port + '/api/health') -TimeoutSec 10
  $expectedVersion = if ($Candidate) { $plan.version } else { $plan.oldVersion }
  if (-not $health.ok -or $health.app -ne 'XianyuMonitor' -or $health.instanceId -ne $state.instanceId -or $health.version -ne $expectedVersion -or $health.database -ne 'ok') { throw 'Installed service failed identity/version/database health check.' }
}
try {
  if ($plan.app -ne 'XianyuMonitor' -or $plan.id -notmatch '^[a-f0-9-]{36}$' -or $plan.version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid update plan.' }
  if (-not (Within (Join-Path $dataDir 'updates') $jobDir) -or (Within $installDir $dataDir)) { throw 'Unsafe update/data directory layout.' }
  if (-not (Within $jobDir $plan.archive) -or -not (Within $jobDir $plan.databaseSnapshot) -or -not (Within $dataDir $plan.databaseFile)) { throw 'Unsafe update file path.' }
  if ((Split-Path -Parent $previousDir) -ne (Split-Path -Parent $installDir) -or (Split-Path -Parent $failedDir) -ne (Split-Path -Parent $installDir)) { throw 'Rollback target escaped installation parent.' }
  $installed = Get-Content -LiteralPath (Join-Path $installDir '.portable-install.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($installed.app -ne 'XianyuMonitor' -or $installed.version -ne $plan.oldVersion) { throw 'Installed portable marker changed.' }
  $hasher = [Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::OpenRead($plan.archive)
  try { $digest = [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
  finally { $stream.Dispose(); $hasher.Dispose() }
  if ($digest -ne $plan.sha256) { throw 'Archive SHA256 changed.' }
  Result 'staging' 'Verifying archive and waiting for original service to exit.'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [IO.Compression.ZipFile]::OpenRead($plan.archive)
  try {
    [long]$size = 0
    if ($archive.Entries.Count -gt 50000) { throw 'Archive contains too many entries.' }
    foreach ($entry in $archive.Entries) {
      $name = $entry.FullName.Replace('\','/')
      if ($name.StartsWith('/') -or $name.Contains(':') -or $name.Split('/') -contains '..') { throw 'Archive contains unsafe paths.' }
      $size += $entry.Length
      if ($size -gt 4GB) { throw 'Extracted archive exceeds size limit.' }
    }
  } finally { $archive.Dispose() }
  # A folder rename across drive letters cannot reliably install a Windows application.
  # Put the candidate on the target volume before touching the old application.
  $extractDir = $installDir + '.incoming-' + $plan.id
  if ((Split-Path -Parent $extractDir) -ne (Split-Path -Parent $installDir) -or (Test-Path -LiteralPath $extractDir)) { throw 'Staging directory is not a fresh installation sibling.' }
  [IO.Compression.ZipFile]::ExtractToDirectory($plan.archive, $extractDir)
  $roots = @(Get-ChildItem -LiteralPath $extractDir -Directory)
  if ($roots.Count -ne 1) { throw 'Archive must contain exactly one application directory.' }
  $candidate = $roots[0].FullName
  if (-not (Within $extractDir $candidate)) { throw 'Candidate escaped extraction directory.' }
  $manifest = Get-Content -LiteralPath (Join-Path $candidate '.portable-install.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $package = Get-Content -LiteralPath (Join-Path $candidate 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($manifest.app -ne 'XianyuMonitor' -or $manifest.version -ne $plan.version -or $package.version -ne $plan.version -or $manifest.arch -ne $plan.arch) { throw 'Candidate version or architecture does not match release.' }
  foreach ($required in @('runtime\node.exe','server.mjs','scripts\service.mjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $candidate $required))) { throw ('Candidate is missing ' + $required) }
  }
  Result 'ready' 'Candidate validated; prepared for local application switch.'
  if ($plan.waitForHandoff) {
    $approval = Join-Path $jobDir 'handoff'
    for ($i=0; $i -lt 150 -and -not (Test-Path -LiteralPath $approval); $i++) { Start-Sleep -Milliseconds 100 }
    if (-not (Test-Path -LiteralPath $approval) -or (Get-Content -LiteralPath $approval -Raw -Encoding UTF8) -ne $plan.id) { throw 'Original service did not authorize the version switch.' }
  }
  if ($plan.parentPid -gt 0) {
    $oldProcess = Get-Process -Id $plan.parentPid -ErrorAction SilentlyContinue
    if ($oldProcess) { Wait-Process -Id $plan.parentPid -Timeout 60 -ErrorAction SilentlyContinue }
    if (Get-Process -Id $plan.parentPid -ErrorAction SilentlyContinue) { throw 'Original service did not exit within timeout.' }
  }
  $preUpdateState = State
  if ($preUpdateState -and $preUpdateState.instanceId) { $preUpdateInstanceId = $preUpdateState.instanceId }
  # Every recursive move has an absolute checked target inside the installation parent or update job.
  $step = 'move old application'
  MoveApplication $installDir $previousDir
  $movedOld = $true
  $step = 'move candidate application'
  MoveApplication $candidate $installDir
  if (@(Get-ChildItem -LiteralPath $extractDir -Force).Count -eq 0) { [IO.Directory]::Delete($extractDir, $false) }
  Result 'checking' 'Starting candidate with scheduled work suspended.'
  $startedCandidate = $true
  $step = 'start candidate'
  StartInstalled $true
  Result 'success' 'Update installed; previous application and database snapshot retained for recovery.'
  # Commit before releasing scheduler. Once a new process may send messages, restoring its
  # pre-update contact database could repeat a first inquiry. Activation errors never roll back.
  try {
    $state = State
    Invoke-RestMethod -Uri ('http://127.0.0.1:' + $state.port + '/api/service/activate') -Method Post -Headers @{ 'X-Xianyu-Control'=$state.controlToken } -TimeoutSec 10 | Out-Null
  } catch {
    try { Result 'success' 'Update installed. Scheduler activation could not be confirmed; restart the current version. Do not restore the old contact database.' } catch {}
  }
  exit 0
} catch {
  $failure = $step + ': ' + $_.Exception.Message
  try {
    if ($startedCandidate) { StopCandidate }
    if ($movedOld) {
      if ($extractDir -and (Test-Path -LiteralPath $extractDir) -and (Split-Path -Parent $extractDir) -eq (Split-Path -Parent $installDir)) {
        try { [IO.Directory]::Delete($extractDir, $true) } catch {}
      }
      if (Test-Path -LiteralPath $installDir) { MoveApplication $installDir $failedDir }
      MoveApplication $previousDir $installDir
      foreach ($suffix in @('-wal','-shm')) {
        $sidecar = [IO.Path]::GetFullPath($plan.databaseFile + $suffix)
        if (-not (Within $dataDir $sidecar)) { throw 'Unsafe SQLite sidecar target.' }
        if (Test-Path -LiteralPath $sidecar) { Remove-Item -LiteralPath $sidecar -Force }
      }
      Copy-Item -LiteralPath $plan.databaseSnapshot -Destination $plan.databaseFile -Force
      $config = Join-Path $dataDir 'config.json'
      if ($plan.hadConfig) { Copy-Item -LiteralPath (Join-Path $jobDir 'config.json') -Destination $config -Force }
      elseif (Test-Path -LiteralPath $config) { Remove-Item -LiteralPath $config -Force }
      StartInstalled $false
      Result 'rolled_back' ('Upgrade failed; old version and data restored: ' + $failure)
    } else {
      if ($extractDir -and (Test-Path -LiteralPath $extractDir) -and (Split-Path -Parent $extractDir) -eq (Split-Path -Parent $installDir)) {
        try { [IO.Directory]::Delete($extractDir, $true) } catch {}
      }
      Result 'failed' $failure
      # Original service may already have exited while the archive was being validated.
      if (-not (Get-Process -Id $plan.parentPid -ErrorAction SilentlyContinue)) { StartInstalled $false }
    }
  } catch {
    Result 'recovery_required' ($failure + '; recovery error: ' + $_.Exception.Message + '; retain job database snapshot and previous installation directory.')
  }
  exit 1
}
