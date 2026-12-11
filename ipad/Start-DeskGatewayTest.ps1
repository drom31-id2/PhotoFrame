# PF19: launch only the isolated synthetic iPad desk. No installation,
# firewall changes, certificate trust changes, production DB or autostart.
param(
    [Parameter(Mandatory=$true)][string]$PhotoFrameExe,
    [Parameter(Mandatory=$true)][string]$CaddyExe,
    [Parameter(Mandatory=$true)][string]$LanIP
)
$ErrorActionPreference = 'Stop'
$ip = [System.Net.IPAddress]::Parse($LanIP)
if ($ip.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork -or $ip.ToString() -ne $LanIP) {
    throw 'Укажите канонический локальный IPv4 компьютера.'
}
$b = $ip.GetAddressBytes()
if (-not ($b[0] -eq 10 -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or ($b[0] -eq 192 -and $b[1] -eq 168))) {
    throw 'Разрешён только частный IPv4 RFC1918.'
}
if (-not (Get-NetIPAddress -AddressFamily IPv4 | Where-Object IPAddress -eq $LanIP)) {
    throw 'Этот IP не принадлежит компьютеру.'
}
$exe = (Resolve-Path -LiteralPath $PhotoFrameExe).Path
$caddy = (Resolve-Path -LiteralPath $CaddyExe).Path
$config = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'Caddyfile.desk-test')).Path
$base = (Resolve-Path -LiteralPath $env:TEMP).Path
$caData = Join-Path $env:LOCALAPPDATA 'PhotoFrameDeskTestCA'
# Do not reuse another Caddy installation's CA or expose the key.
if (Test-Path -LiteralPath $caData) {
    if ((Get-Item -LiteralPath $caData -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Каталог сертификатов не должен быть ссылкой.'
    }
}
function New-Secret {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes); [BitConverter]::ToString($bytes).Replace('-','').ToLowerInvariant() }
    finally { $rng.Dispose() }
}
$names = @('PFS_PORT','PFS_DESK_GATEWAY_IP','PFS_DESK_GATEWAY_ORIGIN','PFS_DESK_GATEWAY_KEY','PFS_DESK_GATEWAY_TOKEN','PFS_DESK_CADDY_DATA')
$old = @{}
foreach ($name in $names) { $old[$name] = [Environment]::GetEnvironmentVariable($name,'Process') }
$backend = $null
$proxy = $null
try {
    if (Get-NetTCPConnection -State Listen -LocalPort 8766,8443 -ErrorAction SilentlyContinue) {
        throw 'Порт 8766 или 8443 занят. Ничего не останавливаю.'
    }
    $env:PFS_PORT = '8766'
    $env:PFS_DESK_GATEWAY_IP = $LanIP
    $env:PFS_DESK_GATEWAY_ORIGIN = "https://$($LanIP):8443"
    $env:PFS_DESK_GATEWAY_KEY = New-Secret
    $token = New-Secret
    $env:PFS_DESK_GATEWAY_TOKEN = $token
    $env:PFS_DESK_CADDY_DATA = $caData.Replace('\','/')
    $backend = Start-Process -FilePath $exe -ArgumentList @('--ipad-desk-gateway-test', ('"' + $base + '"')) -PassThru -NoNewWindow
    # Verify the dedicated gateway, not merely a listener on the expected port.
    $ready = $false
    for ($i=0; $i -lt 60; $i++) {
        if ($backend.HasExited) { throw 'Тестовый сервер завершился до готовности.' }
        try {
            # Never send either credential through a configured system HTTP proxy.
            $request = [System.Net.HttpWebRequest]::Create('http://127.0.0.1:8766/api/v1/desk/capabilities')
            $request.Proxy = $null
            $request.AllowAutoRedirect = $false
            $request.Timeout = 2000
            $request.ReadWriteTimeout = 2000
            $request.Headers['X-PFS-Gateway-Key'] = $env:PFS_DESK_GATEWAY_KEY
            $request.Headers['Authorization'] = "Bearer $token"
            $response = $request.GetResponse()
            try {
                $reader = New-Object IO.StreamReader($response.GetResponseStream())
                try { $result = $reader.ReadToEnd() | ConvertFrom-Json }
                finally { $reader.Dispose() }
            } finally { $response.Dispose() }
            if ($result.album_write -eq $true -and $result.transport -eq 'https-gateway') { $ready = $true; break }
        } catch {}
        Start-Sleep -Milliseconds 500
    }
    if (-not $ready) { throw 'Изолированный шлюз не подтвердил готовность.' }
    # Caddy receives only its own key, not the browser bearer.
    Remove-Item Env:PFS_DESK_GATEWAY_TOKEN
    $proxy = Start-Process -FilePath $caddy -ArgumentList @('run','--config',('"' + $config + '"'),'--adapter','caddyfile') -PassThru -NoNewWindow
    Start-Sleep -Seconds 2
    if ($proxy.HasExited -or $backend.HasExited) { throw 'Процесс шлюза завершился.' }
    Write-Host "Адрес iPad: $($env:PFS_DESK_GATEWAY_ORIGIN)/ipad/desk/"
    Write-Host "Корневой сертификат (только публичный): $(Join-Path $caData 'pki\authorities\local\root.crt')"
    Write-Host 'Токен показывается только здесь. Не отправляйте его в чат, журнал или скриншот.'
    Write-Host $token
    Write-Host 'Ожидается ручное доверие сертификату. Не обходите предупреждения Safari.'
    Write-Host 'Для завершения нажмите Ctrl+C в этом окне. Через 8 часов доступ истечёт.'
    while (-not $backend.HasExited -and -not $proxy.HasExited) { Start-Sleep -Milliseconds 500 }
} finally {
    if ($proxy -and -not $proxy.HasExited) { Stop-Process -InputObject $proxy -ErrorAction SilentlyContinue }
    if ($backend -and -not $backend.HasExited) { Stop-Process -InputObject $backend -ErrorAction SilentlyContinue }
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name,$old[$name],'Process') }
    Remove-Variable token -ErrorAction SilentlyContinue
}
