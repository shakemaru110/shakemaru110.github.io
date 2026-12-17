param([switch]$Public, [int]$Port = 8787)
$ErrorActionPreference = 'Stop'
$siteRoot = Split-Path $PSScriptRoot -Parent
$privateDir = Join-Path $siteRoot '.playlist-data'
$serviceLog = Join-Path $privateDir 'service.log'
Set-Location -LiteralPath $siteRoot
while ($true) {
    try {
        $running = $true
        foreach ($name in $(if ($Public) { @('server','tunnel') } else { @('server') })) {
            $record = Join-Path $privateDir ($name+'.pid')
            if (-not (Test-Path -LiteralPath $record)) { $running = $false; break }
            $ownedId = [int](Get-Content -LiteralPath $record -Raw)
            if (-not (Get-Process -Id $ownedId -ErrorAction SilentlyContinue)) { $running = $false; break }
        }
        if (-not $running) {
            & (Join-Path $PSScriptRoot 'Start-Playlist.ps1') -Public:$Public -Port $Port | Out-File -LiteralPath (Join-Path $privateDir 'service-start.json') -Encoding utf8
            ((Get-Date).ToString('o')+' Started playlist server.') | Add-Content -LiteralPath $serviceLog -Encoding utf8
        }
    } catch {
        ((Get-Date).ToString('o')+' '+$_.Exception.Message+' '+$_.InvocationInfo.PositionMessage) | Add-Content -LiteralPath $serviceLog -Encoding utf8
    }
    Start-Sleep -Seconds 15
}
