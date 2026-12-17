param([switch]$Public, [int]$Port = 8787)
$ErrorActionPreference = 'Stop'
$siteRoot = Split-Path $PSScriptRoot -Parent
$privateDir = Join-Path $siteRoot '.playlist-data'
$toolsDir = Join-Path $privateDir 'tools'
New-Item -ItemType Directory -Force -Path $privateDir | Out-Null
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
$nodePath = if ($nodeCommand) { $nodeCommand.Source } else {
    Get-Process node -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -Unique | Where-Object { $_ -like '*cua_node*' } | Select-Object -First 1
}
if (-not $nodePath) {
    $runtimeRecord = Join-Path $privateDir 'runtime-path.txt'
    if (Test-Path -LiteralPath $runtimeRecord) {
        $candidatePath = (Get-Content -LiteralPath $runtimeRecord -Raw).Trim()
        if (Test-Path -LiteralPath $candidatePath) { $nodePath = $candidatePath }
    }
}
if (-not $nodePath) { throw 'Node.js 22以降をインストールしてください。https://nodejs.org/' }
$nodePath | Set-Content -LiteralPath (Join-Path $privateDir 'runtime-path.txt')
$env:FFMPEG = (Get-Command ffmpeg -ErrorAction Stop).Source
$env:FFPROBE = (Get-Command ffprobe -ErrorAction Stop).Source
$env:YTDLP = Join-Path $toolsDir 'yt-dlp.exe'
if (-not $env:CORS_ORIGINS) { $env:CORS_ORIGINS = 'https://shakemaru110.github.io' }
if (-not (Test-Path -LiteralPath $env:YTDLP)) { throw '先にSetup-Tools.ps1を実行してください。' }
$serverFile = Join-Path $PSScriptRoot 'server.mjs'
$serverProcess = $null
$serverPidFile = Join-Path $privateDir 'server.pid'
if (Test-Path -LiteralPath $serverPidFile) {
    $oldServerId = [int](Get-Content -LiteralPath $serverPidFile -Raw)
    $oldServer = Get-CimInstance Win32_Process -Filter ('ProcessId = '+$oldServerId)
    if ($oldServer -and $oldServer.CommandLine.Contains($serverFile)) {
        if ($oldServer.CommandLine -notmatch ('--port\s+'+$Port+'\b')) { throw '別のポートでサーバーが稼働中です。Stop-Playlist.ps1で停止してから起動してください。' }
        $serverProcess = Get-Process -Id $oldServerId
    }
}
if (-not $serverProcess) {
    $serverProcess = Start-Process -FilePath $nodePath -ArgumentList @(('"'+$serverFile+'"'),'--port',$Port) -WorkingDirectory $siteRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $privateDir 'server.log') -RedirectStandardError (Join-Path $privateDir 'server-error.log')
}
$serverProcess.Id | Set-Content -LiteralPath (Join-Path $privateDir 'server.pid')
$keyPath = Join-Path $privateDir 'access-key.txt'
$deadline = (Get-Date).AddSeconds(20)
do {
    if ($serverProcess.HasExited) { throw ('サーバーが起動できませんでした。'+(Get-Content (Join-Path $privateDir 'server-error.log') -Raw)) }
    if (Test-Path -LiteralPath $keyPath) { break }
    Start-Sleep -Milliseconds 100
} while ((Get-Date) -lt $deadline)
if (-not (Test-Path -LiteralPath $keyPath)) { throw '接続キーが作成されませんでした。' }
$accessKey = (Get-Content -LiteralPath $keyPath -Raw).Trim()
$address = 'http://127.0.0.1:'+$Port+'/playlist/'
if ($Public) {
    $cloudflared = Join-Path $toolsDir 'cloudflared.exe'
    if (-not (Test-Path -LiteralPath $cloudflared)) { throw '先にSetup-Tools.ps1を実行してください。' }
    $tunnelLog = Join-Path $privateDir 'tunnel-error.log'
    $tunnelProcess = $null
    $tunnelPidFile = Join-Path $privateDir 'tunnel.pid'
    if (Test-Path -LiteralPath $tunnelPidFile) {
        $oldTunnelId = [int](Get-Content -LiteralPath $tunnelPidFile -Raw)
        $oldTunnel = Get-CimInstance Win32_Process -Filter ('ProcessId = '+$oldTunnelId)
        if ($oldTunnel -and $oldTunnel.ExecutablePath -eq $cloudflared) { $tunnelProcess = Get-Process -Id $oldTunnelId }
    }
    if (-not $tunnelProcess) {
        $tunnelProcess = Start-Process -FilePath $cloudflared -ArgumentList @('tunnel','--url',('http://127.0.0.1:'+$Port),'--no-autoupdate') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $privateDir 'tunnel.log') -RedirectStandardError $tunnelLog
    }
    $tunnelProcess.Id | Set-Content -LiteralPath (Join-Path $privateDir 'tunnel.pid')
    $deadline = (Get-Date).AddSeconds(45)
    do {
        Start-Sleep -Milliseconds 250
        if ($tunnelProcess.HasExited) { throw 'HTTPS接続を開始できませんでした。tunnel-error.logを確認してください。' }
        $log = Get-Content -LiteralPath $tunnelLog -Raw -ErrorAction SilentlyContinue
        $addressMatch = [regex]::Match([string]$log, 'https://[a-z0-9-]+\.trycloudflare\.com')
        if ($addressMatch.Success) { $address = $addressMatch.Value+'/playlist/'; break }
    } while ((Get-Date) -lt $deadline)
    if ($address -notlike 'https://*') { throw '外部接続URLを取得できませんでした。' }
}
$safeUrl = [Net.WebUtility]::HtmlEncode($address)
$safeKey = [Net.WebUtility]::HtmlEncode($accessKey)
$guide = @"
<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Playlist 接続案内</title><style>body{font:18px sans-serif;max-width:760px;margin:50px auto;padding:20px;line-height:1.8}input{font:inherit;width:100%;box-sizing:border-box;padding:12px}a{overflow-wrap:anywhere}</style><h1>Playlist 接続案内</h1><p>iPhoneで次のURLを開き、接続キーを入力してください。</p><p><a href="$safeUrl">$safeUrl</a></p><label>接続キー<input readonly value="$safeKey" onclick="this.select()"></label><p>PCとサーバーを起動したまま使います。公開URLは試験用で、トンネルを再起動すると変わります。このファイルと接続キーは他の人に公開しないでください。</p><p>初回接続後、「再生データを作成」を押してください。画面オフで聴くときは音声モードを選んでください。</p></html>
"@
$guide | Set-Content -LiteralPath (Join-Path $privateDir '接続案内.html') -Encoding utf8
[pscustomobject]@{URL=$address;Guide=(Join-Path $privateDir '接続案内.html');ServerPID=$serverProcess.Id;Public=$Public.IsPresent} | ConvertTo-Json
