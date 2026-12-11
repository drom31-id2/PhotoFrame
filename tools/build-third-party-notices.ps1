$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$env:CARGO_HOME = Join-Path $projectRoot '.cargo-home'
$outputRoot = Join-Path $projectRoot 'Delivery\PhotoFrame_Sync_2.0_V3'
$licenseRoot = Join-Path $outputRoot 'licenses'
New-Item -ItemType Directory -Path $licenseRoot -Force | Out-Null
$metadataText = & cargo metadata --locked --offline --format-version 1 --manifest-path (Join-Path $projectRoot 'Cargo.toml')
if ($LASTEXITCODE -ne 0) { throw 'cargo metadata --locked --offline failed; no network fetch is attempted.' }
$metadata = ($metadataText -join "`n") | ConvertFrom-Json
$packages = @($metadata.packages | Where-Object { $_.name -ne 'photoframe-sync' } | Sort-Object name, version)
$lines = [System.Collections.Generic.List[string]]::new()
$lines.Add('# Third-party notices')
$lines.Add('')
$lines.Add('This distribution includes Rust packages resolved by the included Cargo.lock. License identifiers are Cargo metadata declarations. License files are copied from the local Cargo source cache; this script performs locked offline metadata only and does not download dependencies.')
$lines.Add('')
$lines.Add('| Package | Version | Declared license | Included notice files |')
$lines.Add('|---|---:|---|---|')
foreach ($package in $packages) {
    $manifest = [string]$package.manifest_path
    $sourceDirectory = Split-Path -Parent $manifest
    $destination = Join-Path $licenseRoot ("{0}-{1}" -f $package.name, $package.version)
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    $licenseFiles = @()
    if ($package.license_file) {
        $candidate = Join-Path $sourceDirectory ([string]$package.license_file)
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $licenseFiles += Get-Item -LiteralPath $candidate }
    }
    if ($licenseFiles.Count -eq 0 -and (Test-Path -LiteralPath $sourceDirectory -PathType Container)) {
        $licenseFiles = @(Get-ChildItem -LiteralPath $sourceDirectory -File | Where-Object { $_.Name -match '^(LICENSE|COPYING|NOTICE|PATENTS)(\.|-|$)' })
    }
    $copiedNames = [System.Collections.Generic.List[string]]::new()
    foreach ($file in $licenseFiles) {
        $target = Join-Path $destination $file.Name
        Copy-Item -LiteralPath $file.FullName -Destination $target -Force
        $copiedNames.Add($file.Name)
    }
    $license = if ($package.license) { [string]$package.license } else { 'NOASSERTION (see package metadata)' }
    $license = $license -replace '\|', '\|'
    $notice = if ($copiedNames.Count -gt 0) { (@($copiedNames | ForEach-Object { "licenses/{0}-{1}/{2}" -f $package.name, $package.version, $_ }) -join ', ') } else { 'No local text file found; identifier retained from Cargo metadata' }
    $lines.Add(("| `{0}` | `{1}` | {2} | {3} |" -f $package.name, $package.version, $license, $notice))
}
$noticePath = Join-Path $outputRoot 'THIRD_PARTY_NOTICES.md'
[System.IO.File]::WriteAllText($noticePath, ($lines -join "`n") + "`n", [System.Text.UTF8Encoding]::new($false))
Write-Output ("Wrote {0} package notices and copied available license texts to {1}" -f $packages.Count, $licenseRoot)
