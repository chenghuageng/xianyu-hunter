param([switch]$Remove, [switch]$Preview, [switch]$Shortcuts, [switch]$AtBoot)
$ErrorActionPreference = 'Stop'
$appDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$node = Join-Path $appDir 'runtime\node.exe'
if (-not (Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -ErrorAction Stop).Source }
$service = Join-Path $appDir 'scripts\service.mjs'
$taskName = 'XianyuMonitor-' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($Preview) {
  [pscustomobject]@{ TaskName=$taskName; Program=$node; Arguments=('"' + $service + '" start'); AtLogOn=(-not $AtBoot); AtBoot=[bool]$AtBoot; RequiresPassword=[bool]$AtBoot; WakeAt='06:50'; Remove=[bool]$Remove; Shortcuts=[bool]$Shortcuts } | ConvertTo-Json
  exit 0
}
if ($Remove) {
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Output 'Startup task removed. User data retained.'
  exit 0
}
$action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $service + '" start') -WorkingDirectory $appDir
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$morning = New-ScheduledTaskTrigger -Daily -At '06:50'
$settings = New-ScheduledTaskSettingsSet -WakeToRun -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
if ($AtBoot) {
  # Only the explicitly requested boot mode asks for a password. Task Scheduler
  # stores the credential; it never enters a command line, file or log.
  $boot = New-ScheduledTaskTrigger -AtStartup
  $credential = Get-Credential -UserName $user -Message 'Enter the password for this Windows user to run Xianyu Monitor before sign-in.'
  if (-not $credential) { throw 'Startup registration cancelled.' }
  try {
    $account = New-Object System.Security.Principal.NTAccount($credential.UserName)
    if ($account.Translate([System.Security.Principal.SecurityIdentifier]).Value -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'Use the same Windows account as the data directory and DPAPI key.' }
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($boot,$morning) -Settings $settings -User $credential.UserName -Password ($credential.GetNetworkCredential().Password) -RunLevel Limited -Description 'Xianyu Monitor: start at system boot and 06:50.' -Force | Out-Null
  } finally { $credential.Password.Dispose(); Remove-Variable credential -ErrorAction SilentlyContinue }
} else {
  $logon = New-ScheduledTaskTrigger -AtLogOn -User $user
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($logon,$morning) -Settings $settings -Principal $principal -Description 'Xianyu Monitor: start local background service at login and 06:50.' -Force | Out-Null
}
if ($Shortcuts) {
  $shell = New-Object -ComObject WScript.Shell
  foreach ($folder in @([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('Programs'))) {
    $link = $shell.CreateShortcut((Join-Path $folder '闲鱼监测助手.lnk'))
    $link.TargetPath = Join-Path $appDir 'start.bat'
    $link.WorkingDirectory = $appDir
    $link.Save()
  }
}
Write-Output 'Task installed. Shut-down computers cannot run tasks. Keep the PC online and awake 06:50-08:10.'
