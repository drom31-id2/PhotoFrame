#requires -Version 5.1
<#
.SYNOPSIS
    Собирает один проверенный ZIP для ручной проверки запуска PhotoFrame.
.EXAMPLE
    .\tools\Package-Desktop-Startup.ps1 -StagePath '.\target\startup-stage' -OutputZipPath '.\target\PhotoFrame-Desktop-Startup-20261210.zip'
.NOTES
    Поместите в staging photoframe-sync.exe, ОТЧЁТ.md, ИЗМЕНЁННЫЕ-ФАЙЛЫ.md,
    ИТОГОВЫЙ-ОТВЕТ.md, THIRD_PARTY_NOTICES.md и дерево licenses/<пакет>/<файл>.
    Скрипт проверки берётся из tools, README.md и startup-manifest.json создаются здесь.
    Передайте получателю SHA-256 ZIP отдельно по доверенному каналу.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$StagePath,
    [Parameter(Mandatory = $true)][string]$OutputZipPath
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$stageFiles = @('photoframe-sync.exe', 'ОТЧЁТ.md', 'ИЗМЕНЁННЫЕ-ФАЙЛЫ.md', 'ИТОГОВЫЙ-ОТВЕТ.md', 'THIRD_PARTY_NOTICES.md')
$allowedRoot = $stageFiles + @('Verify-Desktop-Launch.ps1', 'README.md', 'startup-manifest.json')
$limitBytes = 512MB
$limitEntries = 4096
$utf8 = [Text.UTF8Encoding]::new($false, $true)

function Confirm-MediumIntegrity([string]$Path) {
    if (-not ('PfsPackageIntegrity' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class PfsPackageIntegrity {
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern uint GetNamedSecurityInfo(string path, int objectType, uint info,
        out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool ConvertSecurityDescriptorToStringSecurityDescriptor(IntPtr descriptor,
        uint revision, uint info, out IntPtr text, out uint length);
    [DllImport("kernel32.dll")]
    static extern IntPtr LocalFree(IntPtr pointer);
    public static string ReadLabel(string path) {
        IntPtr owner, group, dacl, sacl, descriptor, text = IntPtr.Zero;
        uint status = GetNamedSecurityInfo(path, 1, 0x10, out owner, out group, out dacl, out sacl, out descriptor);
        if (status != 0) throw new Win32Exception((int)status);
        try { uint length; if (!ConvertSecurityDescriptorToStringSecurityDescriptor(descriptor, 1, 0x10, out text, out length)) throw new Win32Exception(Marshal.GetLastWin32Error()); return Marshal.PtrToStringUni(text); }
        finally { if (text != IntPtr.Zero) LocalFree(text); LocalFree(descriptor); }
    }
}
'@
    }
    $label = [PfsPackageIntegrity]::ReadLabel($Path)
    if ($label -eq '' -or $label -match '^S:[^(]*\(ML;[^;]*;[^;]*;;;(?:ME|S-1-16-8192)\)$') { return }
    throw "Средняя метка целостности не подтверждена: $Path; $label"
}

function Set-MediumIntegrity([string]$Path) {
    $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
    & $icacls $Path '/setintegritylevel' 'M' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls не назначил Medium Integrity staged EXE: $Path" }
    Confirm-MediumIntegrity $Path
}

function Get-NormalItem([string]$Path, [bool]$Directory) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSProvider.Name -ne 'FileSystem' -or $item.PSIsContainer -ne $Directory) {
        throw "Ожидался обычный объект файловой системы нужного типа: $Path"
    }
    for ($node = $item; $null -ne $node; ) {
        if (($node.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Точка повторной обработки запрещена: $($node.FullName)"
        }
        if ($node -is [IO.DirectoryInfo]) { $node = $node.Parent } else { $node = $node.Directory }
    }
    return $item
}

function Test-LicenseSegment([string]$Value) {
    return ($Value.Length -le 120 -and $Value -cmatch '\A[A-Za-z0-9_][A-Za-z0-9._+-]*\z' -and
        -not $Value.EndsWith('.') -and $Value -notmatch '\A(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|\z)')
}

function Assert-EntryName([string]$Name, [string]$ExtractionRoot) {
    if ($allowedRoot -cnotcontains $Name) {
        $parts = $Name.Split('/')
        if ($parts.Length -ne 3 -or $parts[0] -cne 'licenses' -or
            -not (Test-LicenseSegment $parts[1]) -or -not (Test-LicenseSegment $parts[2]) -or
            $parts[2] -notmatch '\A(?:LICENSE|COPYING|NOTICE|PATENTS)(?:[._-]|\z)') {
            throw "Путь не входит в список разрешённых записей ZIP: $Name"
        }
    }
    $target = [IO.Path]::GetFullPath([IO.Path]::Combine($ExtractionRoot, $Name.Replace('/', [IO.Path]::DirectorySeparatorChar)))
    if (-not $target.StartsWith($ExtractionRoot, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Запись выходит за пределы каталога распаковки: $Name"
    }
}

function Add-Source([string]$EntryName, [string]$SourcePath) {
    Assert-EntryName $EntryName $extractRoot
    $item = Get-NormalItem $SourcePath $false
    if ($item.Length -le 0 -or $item.Length -gt $limitBytes) { throw "Недопустимый размер файла: $SourcePath" }
    $sources.Add($EntryName, $item.FullName)
}

$stage = 'проверка путей и списка файлов'
$tempPath = $null
try {
    $inputDir = Get-NormalItem $StagePath $true
    $output = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputZipPath))
    if ([IO.Path]::GetExtension($output) -ine '.zip' -or [IO.Path]::GetFileName($output) -notmatch '\A[A-Za-z0-9][A-Za-z0-9._-]*\.zip\z' -or
        -not (Test-LicenseSegment ([IO.Path]::GetFileName($output)))) { throw 'Укажите новое имя .zip из латинских букв, цифр, точек, дефисов или подчёркиваний.' }
    $outDir = Get-NormalItem ([IO.Path]::GetDirectoryName($output)) $true
    if (Test-Path -LiteralPath $output) { throw "Готовый пакет не перезаписывается: $output" }
    $extractRoot = [IO.Path]::Combine($outDir.FullName, '.pfs-extract-check') + [IO.Path]::DirectorySeparatorChar
    $sources = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
    $stageExe = Get-NormalItem (Join-Path $inputDir.FullName 'photoframe-sync.exe') $false
    $stage = 'исправление и проверка Medium Integrity staged EXE'
    Set-MediumIntegrity $stageExe.FullName
    foreach ($name in $stageFiles) { Add-Source $name (Join-Path $inputDir.FullName $name) }
    Add-Source 'Verify-Desktop-Launch.ps1' (Join-Path $PSScriptRoot 'Verify-Desktop-Launch.ps1')
    $licenses = Get-NormalItem (Join-Path $inputDir.FullName 'licenses') $true
    $licenseCount = 0
    foreach ($package in @(Get-ChildItem -LiteralPath $licenses.FullName -Force | Sort-Object Name)) {
        if (-not (Test-LicenseSegment $package.Name)) { throw "Недопустимое имя каталога лицензий: $($package.Name)" }
        $package = Get-NormalItem $package.FullName $true
        $files = @(Get-ChildItem -LiteralPath $package.FullName -Force | Sort-Object Name)
        # Генератор уведомлений оставляет пустой каталог, если у пакета нет отдельного файла лицензии.
        foreach ($file in $files) {
            if ($sources.Count + 2 -ge $limitEntries) { throw 'Слишком много записей в поставке.' }
            Add-Source ('licenses/' + $package.Name + '/' + $file.Name) $file.FullName
            $licenseCount++
        }
    }
    if ($licenseCount -eq 0) { throw 'Дерево licenses не содержит файлов.' }

    $readmeFile = Get-NormalItem (Join-Path $PSScriptRoot 'Desktop-Startup-README.md') $false
    $readme = [IO.File]::ReadAllText($readmeFile.FullName, $utf8).TrimEnd()

    $stage = 'сборка временного ZIP'
    Add-Type -AssemblyName System.IO.Compression
    $candidate = [IO.Path]::Combine($outDir.FullName, '.pfs-package-' + [guid]::NewGuid().ToString('N') + '.tmp')
    $written = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::OrdinalIgnoreCase)
    [long]$total = 0
    $fileStream = [IO.File]::Open($candidate, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $tempPath = $candidate
    try {
        $archive = [IO.Compression.ZipArchive]::new($fileStream, [IO.Compression.ZipArchiveMode]::Create, $true, $utf8)
        try {
            foreach ($name in @('photoframe-sync.exe') + @($sources.Keys | Where-Object { $_ -cne 'photoframe-sync.exe' } | Sort-Object)) {
                $source = [IO.File]::Open($sources[$name], [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
                try {
                    $length = $source.Length
                    $total += $length
                    if ($length -le 0 -or $total -gt $limitBytes) { throw "Недопустимый размер поставки: $name" }
                    if ($name -ceq 'photoframe-sync.exe') {
                        if ($source.ReadByte() -ne 0x4D -or $source.ReadByte() -ne 0x5A) { throw 'В photoframe-sync.exe отсутствует ожидаемая сигнатура MZ.' }
                        $source.Position = 0
                    }
                    $hash = (Get-FileHash -InputStream $source -Algorithm SHA256).Hash
                    $source.Position = 0
                    $entry = $archive.CreateEntry($name, [IO.Compression.CompressionLevel]::Optimal)
                    $entry.ExternalAttributes = 32 # Обычный файл; не переносим NTFS-атрибуты источника.
                    $entryStream = $entry.Open()
                    try { $source.CopyTo($entryStream) } finally { $entryStream.Dispose() }
                    $written.Add($name, @{ Length = $length; Hash = $hash })
                } finally { $source.Dispose() }
            }
            $manifest = ([ordered]@{ schemaVersion = 1; exeSha256 = $written['photoframe-sync.exe'].Hash; integrityLevel = 'Medium' } | ConvertTo-Json -Compress)
            foreach ($name in @('README.md', 'startup-manifest.json')) {
                $text = if ($name -ceq 'README.md') { $readme } else { $manifest }
                $bytes = $utf8.GetBytes($text + "`r`n")
                $total += $bytes.Length
                if ($total -gt $limitBytes) { throw 'Недопустимый суммарный размер поставки.' }
                $entry = $archive.CreateEntry($name, [IO.Compression.CompressionLevel]::Optimal)
                $entry.ExternalAttributes = 32
                $entryStream = $entry.Open()
                try { $entryStream.Write($bytes, 0, $bytes.Length) } finally { $entryStream.Dispose() }
                $memory = [IO.MemoryStream]::new($bytes)
                try { $hash = (Get-FileHash -InputStream $memory -Algorithm SHA256).Hash } finally { $memory.Dispose() }
                $written.Add($name, @{ Length = $bytes.Length; Hash = $hash })
            }
        } finally { $archive.Dispose() }
    } finally { $fileStream.Dispose() }

    $stage = 'обратная проверка ZIP: безопасные пути, состав, размеры, SHA-256'
    $fileStream = [IO.File]::Open($tempPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        $archive = [IO.Compression.ZipArchive]::new($fileStream, [IO.Compression.ZipArchiveMode]::Read, $true, $utf8)
        try {
            if ($archive.Entries.Count -ne $written.Count) { throw 'Число записей ZIP не совпадает с ожидаемым.' }
            $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
            foreach ($entry in $archive.Entries) {
                $name = $entry.FullName
                Assert-EntryName $name $extractRoot
                if (-not $seen.Add($name) -or -not $written.ContainsKey($name) -or $entry.ExternalAttributes -ne 32) {
                    throw "Недопустимая или повторная запись ZIP: $name"
                }
                if ($entry.Length -ne $written[$name].Length) { throw "Неверный размер записи ZIP: $name" }
                $entryStream = $entry.Open()
                try { $hash = (Get-FileHash -InputStream $entryStream -Algorithm SHA256).Hash } finally { $entryStream.Dispose() }
                if ($hash -cne $written[$name].Hash) { throw "Неверный SHA-256 записи ZIP: $name" }
            }
            foreach ($name in $allowedRoot) {
                if (-not $seen.Contains($name)) { throw "Отсутствует обязательная запись ZIP: $name" }
            }
        } finally { $archive.Dispose() }
        $fileStream.Position = 0
        $zipHash = (Get-FileHash -InputStream $fileStream -Algorithm SHA256).Hash
    } finally { $fileStream.Dispose() }

    $stage = 'публикация ZIP без перезаписи'
    [IO.File]::Move($tempPath, $output)
    $tempPath = $null
    Write-Host "Пакет проверен: $output"
    Write-Host "SHA-256 ZIP (передайте отдельно): $zipHash"
    Write-Host "SHA-256 EXE: $($written['photoframe-sync.exe'].Hash)"
} catch {
    throw "Упаковка остановлена. Стадия: $stage. $($_.Exception.Message)"
} finally {
    if ($null -ne $tempPath -and [IO.Path]::IsPathRooted($tempPath) -and
        [IO.Path]::GetDirectoryName($tempPath) -eq $outDir.FullName -and
        [IO.Path]::GetFileName($tempPath) -cmatch '\A\.pfs-package-[0-9a-f]{32}\.tmp\z') {
        try { [IO.File]::Delete($tempPath) } catch { Write-Warning "Не удалось удалить временный файл: $tempPath. $($_.Exception.Message)" }
    }
}
