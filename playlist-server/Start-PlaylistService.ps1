param([switch]$Public, [int]$Port = 8787)
$ErrorActionPreference = 'Stop'
$siteRoot = Split-Path $PSScriptRoot -Parent
$privateDir = Join-Path $siteRoot '.playlist-data'
$taskName = 'ShakemaruPlaylistServer'
$worker = Join-Path $PSScriptRoot 'Run-PlaylistService.ps1'
New-Item -ItemType Directory -Force -Path $privateDir | Out-Null
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing -and -not ($existing.Actions.Arguments -like ('*'+$worker+'*'))) { throw '同名の別タスクが存在するため変更しません。' }
if ($existing -and $existing.State -eq 'Running') { Write-Output 'Playlist service is already running.'; exit }
$arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$worker+'" -Port '+$Port
if ($Public) { $arguments += ' -Public' }
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory $siteRoot
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
# This task is started on demand. It does not add a Windows logon/startup trigger.
$task = New-ScheduledTask -Action $action -Principal $principal -Settings $settings -Description '認証付きPlaylistサーバーと試験用HTTPS接続を維持します。Stop-Playlist.ps1で停止できます。'
Register-ScheduledTask -TaskName $taskName -InputObject $task -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Output 'Started ShakemaruPlaylistServer. Connection details: .playlist-data/接続案内.html'
