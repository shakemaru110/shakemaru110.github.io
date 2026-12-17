$ErrorActionPreference = 'Stop'
$siteRoot = Split-Path $PSScriptRoot -Parent
$privateDir = Join-Path $siteRoot '.playlist-data'
$serviceTask = Get-ScheduledTask -TaskName 'ShakemaruPlaylistServer' -ErrorAction SilentlyContinue
if ($serviceTask -and $serviceTask.Actions.Arguments -like ('*'+(Join-Path $PSScriptRoot 'Run-PlaylistService.ps1')+'*')) {
    Stop-ScheduledTask -TaskName 'ShakemaruPlaylistServer'
}
foreach ($name in @('tunnel','server')) {
    $pidFile = Join-Path $privateDir ($name+'.pid')
    if (-not (Test-Path -LiteralPath $pidFile)) { continue }
    $ownedId = [int](Get-Content -LiteralPath $pidFile -Raw)
    $ownedProcess = Get-CimInstance Win32_Process -Filter ('ProcessId = '+$ownedId)
    if (-not $ownedProcess) { continue }
    $expected = if ($name -eq 'server') { Join-Path $PSScriptRoot 'server.mjs' } else { Join-Path $privateDir 'tools/cloudflared.exe' }
    $expected = [IO.Path]::GetFullPath($expected)
    $matches = if ($name -eq 'server') { $ownedProcess.CommandLine.Contains($expected) } else { $ownedProcess.ExecutablePath -eq $expected }
    if (-not $matches) { throw ('記録されたPIDが別のプロセスになっています。停止しません: '+$ownedId) }
    if ($name -eq 'server') { & taskkill /PID $ownedId /T /F | Out-Null } else { Stop-Process -Id $ownedId }
}
Write-Output '再生サーバーと外部接続を停止しました。'
