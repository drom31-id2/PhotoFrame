[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)] [string]$ArchivePath,
    [Parameter(Mandatory = $true)] [string]$ExpectedZipSha256,
    [switch]$VerifyZipOnly
)

$ErrorActionPreference = 'Stop'

function Confirm-MediumIntegrity([string]$Path) {
    # Только чтение метки целостности: ACL и политики не меняются.
    if (-not ('PfsDesktopIntegrity' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class PfsDesktopIntegrity {
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern uint GetNamedSecurityInfo(string path, int objectType, uint info,
        out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool ConvertSecurityDescriptorToStringSecurityDescriptor(IntPtr descriptor,
        uint revision, uint info, out IntPtr text, out uint length);
    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr pointer);
    public static string ReadLabel(string path) {
        const uint LabelSecurityInformation = 0x10;
        IntPtr owner, group, dacl, sacl, descriptor, text = IntPtr.Zero;
        uint status = GetNamedSecurityInfo(path, 1, LabelSecurityInformation,
            out owner, out group, out dacl, out sacl, out descriptor);
        if (status != 0) throw new Win32Exception((int)status);
        try {
            uint length;
            if (!ConvertSecurityDescriptorToStringSecurityDescriptor(descriptor, 1,
                LabelSecurityInformation, out text, out length))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return Marshal.PtrToStringUni(text);
        } finally {
            if (text != IntPtr.Zero) LocalFree(text);
            LocalFree(descriptor);
        }
    }
}
'@
    }
    $label = [PfsDesktopIntegrity]::ReadLabel($Path)
    if ($label -eq '' -or $label -match '^S:[^(]*\(ML;[^;]*;[^;]*;;;(?:ME|S-1-16-8192)\)$') {
        return
    }
    throw "Нет требуемого среднего уровня целостности (Medium): $Path; метка: $label."
}

function Get-AllowedZipEntries($Zip) {
    $entries = [System.Collections.Generic.Dictionary[string, System.IO.Compression.ZipArchiveEntry]]::new(
        [StringComparer]::OrdinalIgnoreCase
    )
    $rootFiles = @('photoframe-sync.exe', 'startup-manifest.json', 'Verify-Desktop-Launch.ps1', 'README.md',
        'ОТЧЁТ.md', 'ИЗМЕНЁННЫЕ-ФАЙЛЫ.md', 'ИТОГОВЫЙ-ОТВЕТ.md', 'THIRD_PARTY_NOTICES.md')
    if ($Zip.Entries.Count -gt 4096) { throw 'В ZIP больше 4096 файлов.' }
    [long]$totalLength = 0
    foreach ($entry in $Zip.Entries) {
        if ($entry.Length -lt 0 -or $entry.Length -gt (512MB - $totalLength)) {
            throw 'Распакованный размер ZIP превышает 512 МиБ.'
        }
        $totalLength += $entry.Length
        $name = $entry.FullName
        $validLicense = $name -cmatch '\Alicenses/[A-Za-z0-9_][A-Za-z0-9._+-]{0,119}/[A-Za-z0-9_][A-Za-z0-9._+-]{0,119}\z'
        if ($validLicense) {
            $parts = $name -split '/'
            $validLicense = $parts[2] -match '\A(?:LICENSE|COPYING|NOTICE|PATENTS)(?:[._-]|\z)'
            foreach ($part in $parts) {
                if ($part.EndsWith('.') -or $part -match '\A(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|\z)') {
                    $validLicense = $false
                }
            }
        }
        $unixType = ($entry.ExternalAttributes -shr 16) -band 0xF000
        if (($rootFiles -cnotcontains $name -and -not $validLicense) -or
            (($entry.ExternalAttributes -band 0x410) -ne 0) -or ($unixType -notin 0, 0x8000)) {
            throw 'ZIP содержит недопустимое имя или запись, не являющуюся обычным файлом.'
        }
        if ($entries.ContainsKey($name)) { throw 'ZIP содержит повторяющиеся имена файлов.' }
        $entries.Add($name, $entry)
    }
    if (-not ($entries.ContainsKey('startup-manifest.json') -and $entries.ContainsKey('photoframe-sync.exe'))) {
        throw 'В корне ZIP должны находиться startup-manifest.json и photoframe-sync.exe.'
    }
    return ,$entries
}

function Read-OriginMark([string]$Path) {
    $mark = @(Get-Item -LiteralPath $Path -Stream * | Where-Object Stream -eq 'Zone.Identifier')
    if ($mark.Count -eq 0) { return }
    if ($mark.Count -ne 1 -or $mark[0].Length -gt 65536) {
        throw 'Не удалось проверить метку происхождения файла.'
    }
    $mode = if ($PSVersionTable.PSVersion.Major -le 5) { @{ Encoding = 'Byte' } } else { @{ AsByteStream = $true } }
    $raw = Get-Content -LiteralPath $Path -Stream Zone.Identifier -ReadCount 0 @mode
    $bytes = if ($null -eq $raw) { ,([byte[]]::new(0)) } else { ,([byte[]]$raw) }
    if ($bytes.Length -ne $mark[0].Length) { throw 'Не удалось полностью прочитать метку происхождения файла.' }
    return [pscustomobject]@{ Bytes = $bytes }
}

function Copy-OriginMark([string]$Path, [byte[]]$Bytes) {
    $mode = if ($PSVersionTable.PSVersion.Major -le 5) { @{ Encoding = 'Byte' } } else { @{ AsByteStream = $true } }
    Set-Content -LiteralPath $Path -Stream Zone.Identifier -Value $Bytes @mode
    $written = Read-OriginMark $Path
    if ($null -eq $written -or [Convert]::ToBase64String($written.Bytes) -cne [Convert]::ToBase64String($Bytes)) {
        throw 'Не удалось сохранить метку происхождения файла без изменений.'
    }
}

function Show-Stderr([string]$Path) {
    Write-Host "Путь к stderr: $Path"
    try {
        if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
            Write-Host 'Файл stderr не создан.'
            return
        }
        # PhotoFrame пишет UTF-8; открываем только для чтения, не мешая записи процесса.
        $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        try {
            $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8, $true)
            try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally { $stream.Dispose() }
        if ($text.Length -eq 0) { Write-Host 'Стандартный поток ошибок пуст.' }
        else { Write-Host 'Стандартный поток ошибок (без изменений):'; Write-Host $text }
    } catch {
        Write-Warning ('Не удалось прочитать stderr; код ошибки: 0x{0:X8}.' -f $_.Exception.HResult)
    }
}

$stage = 'проверка входных параметров'
$diagnostic = $null
$err = $null
try {
    if ($ExpectedZipSha256 -notmatch '\A[0-9A-Fa-f]{64}\z') {
        $diagnostic = 'Ожидаемый SHA-256 ZIP должен состоять из 64 шестнадцатеричных знаков.'
        throw $diagnostic
    }
    $stage = 'открытие ZIP'
    $archive = (Resolve-Path -LiteralPath $ArchivePath).ProviderPath
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    # Не закрываем входной файл между проверкой и извлечением.
    $archiveStream = [IO.File]::Open($archive, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        $stage = 'сравнение внешнего SHA-256 ZIP'
        $zipHash = (Get-FileHash -InputStream $archiveStream -Algorithm SHA256).Hash
        if ($zipHash -ne $ExpectedZipSha256) {
            $diagnostic = "SHA-256 ZIP не совпал. Ожидался: $ExpectedZipSha256; получен: $zipHash."
            throw $diagnostic
        }
        $archiveStream.Position = 0
        $stage = 'чтение структуры ZIP'
        $zip = [IO.Compression.ZipArchive]::new($archiveStream, [IO.Compression.ZipArchiveMode]::Read, $true)
        try {
            try { $entries = Get-AllowedZipEntries $zip } catch { $diagnostic = $_.Exception.Message; throw }
            $stage = 'чтение startup-manifest.json'
            $manifestEntry = $entries['startup-manifest.json']
            if ($manifestEntry.Length -gt 65536) {
                $diagnostic = 'Размер startup-manifest.json превышает 64 КиБ.'
                throw $diagnostic
            }
            $manifestStream = $manifestEntry.Open()
            try {
                $reader = [IO.StreamReader]::new($manifestStream, [Text.UTF8Encoding]::new($false, $true))
                try { $manifestText = $reader.ReadToEnd() } finally { $reader.Dispose() }
            } finally { $manifestStream.Dispose() }
            if (-not $manifestText.TrimStart().StartsWith('{')) {
                $diagnostic = 'startup-manifest.json должен содержать объект JSON.'
                throw $diagnostic
            }
            $manifest = ConvertFrom-Json -InputObject $manifestText
            if (($manifest.schemaVersion -isnot [int] -and $manifest.schemaVersion -isnot [long]) -or
                $manifest.schemaVersion -ne 1 -or $manifest.exeSha256 -isnot [string] -or
                $manifest.exeSha256 -notmatch '\A[0-9A-Fa-f]{64}\z' -or $manifest.integrityLevel -cne 'Medium') {
                $diagnostic = 'В startup-manifest.json нужны schemaVersion=1, SHA-256 исполняемого файла и integrityLevel=Medium.'
                throw $diagnostic
            }
            $stage = 'проверка SHA-256 исполняемого файла в ZIP'
            $exeStream = $entries['photoframe-sync.exe'].Open()
            try { $exeHash = (Get-FileHash -InputStream $exeStream -Algorithm SHA256).Hash }
            finally { $exeStream.Dispose() }
            if ($exeHash -ne $manifest.exeSha256) {
                $diagnostic = "SHA-256 исполняемого файла в ZIP не совпал. Ожидался: $($manifest.exeSha256); получен: $exeHash."
                throw $diagnostic
            }
            Write-Host "SHA-256 ZIP подтверждён: $zipHash"
            Write-Host "SHA-256 исполняемого файла в ZIP подтверждён: $exeHash"
            if ($VerifyZipOnly) {
                Write-Host 'Проверка ZIP завершена без извлечения и запуска.'
                return
            }

            $stage = 'проверка уровня целостности PowerShell'
            $groups = & "$env:SystemRoot\System32\whoami.exe" /groups /fo csv /nh 2>$null
            if ($LASTEXITCODE -ne 0 -or ($groups -join "`n") -notmatch '"S-1-16-8192"') {
                $diagnostic = 'Запустите проверку в обычном PowerShell на рабочем столе, без повышения прав и вне песочницы: требуется средний уровень целостности (Medium).'
                throw $diagnostic
            }
            if (Get-Process -Name photoframe-sync -ErrorAction SilentlyContinue) {
                $diagnostic = 'Перед проверкой закройте все запущенные экземпляры PhotoFrame.'
                throw $diagnostic
            }
            $stage = 'создание нового каталога под LocalAppData'
            $local = [Environment]::GetFolderPath('LocalApplicationData')
            if (-not $local) {
                $diagnostic = 'Не удалось определить путь к LocalAppData.'
                throw $diagnostic
            }
            $test = Join-Path $local ('PFS-Desktop-' + [guid]::NewGuid().ToString('N'))
            New-Item -ItemType Directory -Path $test | Out-Null
            Write-Host "Каталог проверки: $test"
            $stage = 'проверка уровня целостности каталога'
            Confirm-MediumIntegrity $test
            $stage = 'чтение метки происхождения ZIP'
            $originMark = Read-OriginMark $archive
            foreach ($pair in $entries.GetEnumerator()) {
                $stage = 'извлечение утверждённых файлов в новый каталог LocalAppData'
                $destination = Join-Path $test ($pair.Key.Replace('/', '\'))
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
                [IO.Compression.ZipFileExtensions]::ExtractToFile($pair.Value, $destination, $false)
                if ($null -ne $originMark) {
                    $stage = 'перенос метки происхождения ZIP на извлечённый файл'
                    Copy-OriginMark $destination $originMark.Bytes
                }
            }
        } finally { $zip.Dispose() }
    } finally { $archiveStream.Dispose() }

    $exe = Join-Path $test 'photoframe-sync.exe'
    $stage = 'проверка SHA-256 извлечённого исполняемого файла'
    $extractedHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
    if ($extractedHash -ne $exeHash) {
        $diagnostic = "SHA-256 извлечённого файла не совпал. Ожидался: $exeHash; получен: $extractedHash."
        throw $diagnostic
    }
    $stage = 'назначение штатного Medium извлечённому исполняемому файлу'
    $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
    & $icacls $exe '/setintegritylevel' 'M'
    if ($LASTEXITCODE -ne 0) {
        throw "Не удалось установить ожидаемый Medium Integrity на изолированную копию; icacls завершился с кодом $LASTEXITCODE."
    }
    $stage = 'проверка уровня целостности исполняемого файла после извлечения'
    Confirm-MediumIntegrity $exe
    Write-Host "SHA-256 извлечённого файла подтверждён: $extractedHash"
    Write-Host 'У каталога и исполняемого файла подтверждён средний уровень целостности (Medium).'

    $stage = 'создание свежих каталогов данных, профиля и журналов'
    $data = Join-Path $test 'data'
    $webview = Join-Path $test 'webview'
    $startup = Join-Path $test 'startup'
    foreach ($dir in @($data, $webview, $startup)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    $out = Join-Path $test 'stdout.log'
    $err = Join-Path $test 'stderr.log'
    $startupLog = Join-Path $startup 'startup.log'
    Write-Host "Путь к startup.log: $startupLog"
    Write-Host "Путь к stdout: $out"
    Write-Host "Путь к stderr: $err"

    $stage = 'подготовка окружения дочернего процесса'
    $overrides = @(Get-ChildItem Env: | Where-Object Name -like 'WEBVIEW2_*' | ForEach-Object { $_.Name })
    $values = @{
        PFS_DATA_DIR = $data; WEBVIEW2_USER_DATA_FOLDER = $webview; PFS_STARTUP_LOG_DIR = $startup
        PFS_LAN_ENABLED = '0'; PFS_HEADLESS = $null; PFS_SOURCE_DIR = $null
    }
    $keys = @($overrides + @($values.Keys) + @('PFS_PORT') | Sort-Object -Unique)
    $old = @{}
    foreach ($key in $keys) { $old[$key] = [Environment]::GetEnvironmentVariable($key, 'Process') }
    try {
        foreach ($key in $overrides) { [Environment]::SetEnvironmentVariable($key, $null, 'Process') }
        foreach ($key in $values.Keys) { [Environment]::SetEnvironmentVariable($key, $values[$key], 'Process') }
        $stage = 'выбор свободного порта на 127.0.0.1'
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $listener.ExclusiveAddressUse = $true
        try {
            $listener.Start()
            $port = $listener.LocalEndpoint.Port
        } finally { $listener.Stop() }
        # Порт освобождаем непосредственно перед запуском, чтобы приложение могло привязаться к нему.
        [Environment]::SetEnvironmentVariable('PFS_PORT', [string]$port, 'Process')
        $stage = 'запуск PhotoFrame'
        $p = Start-Process -FilePath $exe -WorkingDirectory $test -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
        try { $null = $p.Handle } catch {
            Write-Warning 'Не удалось сохранить дескриптор процесса; при раннем завершении код может быть недоступен.'
        }
    } finally {
        foreach ($key in $keys) { [Environment]::SetEnvironmentVariable($key, $old[$key], 'Process') }
    }
    try {
        $stage = 'наблюдение за запуском PhotoFrame'
        Write-Host "Процесс PhotoFrame: $($p.Id); порт 127.0.0.1:$port; доступ из локальной сети отключён."
        if (-not $p.WaitForExit(10000)) {
            Write-Host 'Прошло 10 секунд. Убедитесь, что видно содержимое окна (не только рамку), откройте и закройте «Настройки».'
            Show-Stderr $err
            $confirmed = (Read-Host 'Окно отрисовалось, а «Настройки» открылись и закрылись? Введите «да» или «нет»') -eq 'да'
            $p.Refresh()
            if (-not $p.HasExited) {
                if ($confirmed) { Write-Host 'Визуальная проверка подтверждена оператором.'; return }
                Write-Host 'Визуальная проверка не подтверждена.'
                exit 1
            }
        }
        $code = $null
        try { $code = $p.ExitCode } catch { }
        if ($null -eq $code) {
            Write-Host 'PhotoFrame завершился до окончания визуальной проверки, но Windows не предоставила код процесса.'
            Show-Stderr $err
            Write-Host "Путь к startup.log: $startupLog"
            exit 1
        }
        Write-Host ('PhotoFrame завершился до окончания визуальной проверки. Код процесса: {0} (0x{0:X8}).' -f $code)
        Show-Stderr $err
        Write-Host "Путь к startup.log: $startupLog"
        if ($code -ne 0) { exit $code }
        exit 1
    } finally { $p.Dispose() }
} catch {
    if ($diagnostic) { Write-Host $diagnostic }
    else { Write-Host ('Не удалось пройти этап «{0}»; код ошибки: 0x{1:X8}.' -f $stage, $_.Exception.HResult) }
    if ($err) { Show-Stderr $err }
    exit 1
}
