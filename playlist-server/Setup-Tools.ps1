$ErrorActionPreference = 'Stop'
$privateDir = Join-Path (Split-Path $PSScriptRoot -Parent) '.playlist-data'
$toolsDir = Join-Path $privateDir 'tools'
New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null
$ProgressPreference = 'SilentlyContinue'
Invoke-WebRequest -Uri 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' -OutFile (Join-Path $toolsDir 'yt-dlp.exe')
Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile (Join-Path $toolsDir 'cloudflared.exe')
Write-Output '取得ツールと外部接続ツールを用意しました。Node.js 22以降とFFmpeg・FFprobeも必要です。'
