param(
    [string]$Flutter = 'flutter',
    [string]$Makensis = 'makensis',
    [string]$Package,
    [string]$Output,
    [string]$BuildVersion,
    [switch]$SmokeIdentity, [switch]$Interactive, [switch]$Portable
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$current = (Get-Content (Join-Path $root 'VERSION') -Raw).Trim()
if ($Interactive) {
    Write-Host "Current repository version: $current"
    $BuildVersion = (Read-Host 'Enter a version for this build, or press Enter to keep the current version').Trim()
}
if (!$BuildVersion) { $BuildVersion = $current }
$BuildVersion = $BuildVersion -replace '^[vV]', ''
if ($Flutter -eq 'flutter' -and $env:FLUTTER_ROOT) {
    $Flutter = Join-Path $env:FLUTTER_ROOT 'bin\flutter.bat'
}
if ($Makensis -eq 'makensis' -and $env:NSIS_HOME) {
    $Makensis = Join-Path $env:NSIS_HOME 'makensis.exe'
}
if ($Flutter -eq 'flutter' -and !(Get-Command $Flutter -ErrorAction SilentlyContinue)) {
    $config = Join-Path $PSScriptRoot 'windows\flutter\ephemeral\generated_config.cmake'
    if (Test-Path -LiteralPath $config) {
        $match = [regex]::Match((Get-Content -LiteralPath $config -Raw), '"([^"]+)" FLUTTER_ROOT')
        if ($match.Success) {
            $candidate = Join-Path ($match.Groups[1].Value.Replace('\\', '\')) 'bin\flutter.bat'
            if (Test-Path -LiteralPath $candidate) { $Flutter = $candidate }
        }
    }
}
if ($Makensis -eq 'makensis' -and !(Get-Command $Makensis -ErrorAction SilentlyContinue)) {
    $candidates = @(
        (Join-Path ${env:ProgramFiles(x86)} 'NSIS\makensis.exe'),
        (Join-Path $env:ProgramFiles 'NSIS\makensis.exe')
    )
    $candidates += @(Get-ChildItem -Path (Join-Path $env:TEMP 'lg-nsis-*\nsis-*\makensis.exe') -ErrorAction SilentlyContinue | ForEach-Object FullName)
    $candidate = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if ($candidate) { $Makensis = $candidate }
}
if (!$Portable) { Get-Command $Makensis -ErrorAction Stop | Out-Null }
# Keep the embedded VERSION compatible with backend/app/core/version.py.
if ($BuildVersion -notmatch '^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){1,2}$') { throw 'Expected a stable version like 0.8 or 0.8.1. Use -Output for custom filenames.' }

if (!$Package) {
    Get-Command $Flutter -ErrorAction Stop | Out-Null
    $Package = (& (Join-Path $PSScriptRoot 'package-windows.ps1') -Flutter $Flutter | Select-Object -Last 1)
}
$Package = (Resolve-Path -LiteralPath $Package).Path
if ((Test-Path -LiteralPath (Join-Path $Package 'learngraph.portable')) -or
    (Test-Path -LiteralPath (Join-Path $Package 'LearnGraphData'))) {
    throw 'Portable payloads or user data must not enter an installer. Build a clean unmarked package.'
}
foreach ($file in @('learngraph.exe','flutter_windows.dll','msvcp140.dll','vcruntime140.dll','vcruntime140_1.dll',
        'data\app.so','data\icudtl.dat','data\flutter_assets\AssetManifest.bin','desktop-host\desktop_host.py','desktop-host\python\python312.dll',
        'desktop-host\python\python.exe','desktop-host\ui\index.html')) {
    if (!(Test-Path -LiteralPath (Join-Path $Package $file) -PathType Leaf)) { throw "Missing release file: $file" }
}
$index = Get-Content -LiteralPath (Join-Path $Package 'desktop-host\ui\index.html') -Encoding UTF8 -Raw
$assets = [regex]::Matches($index, '(?:src|href)="/(assets/[a-zA-Z0-9_./~-]+\.(?:js|css))"')
if ($index -notmatch '<script\b[^>]*\bsrc="/assets/[a-zA-Z0-9_.~-]+\.js"') { throw 'Missing Vite entry script' }
foreach ($asset in $assets) {
    $relative = $asset.Groups[1].Value
    $assetPath = Join-Path $Package "desktop-host\ui\$relative"
    if (!(Test-Path -LiteralPath $assetPath -PathType Leaf) -or (Get-Item -LiteralPath $assetPath).Length -eq 0) { throw "Missing or empty UI asset: $relative" }
}
if (!$Output) {
    $name = if ($Portable) { "LearnGraph-Portable-$BuildVersion-x64.zip" } else { "LearnGraph-Setup-$BuildVersion-x64.exe" }
    $Output = Join-Path $PSScriptRoot "build\$name"
    if (Test-Path -LiteralPath $Output) {
        try {
            $existing = [IO.File]::Open($Output, 'Open', 'ReadWrite', 'None')
            $existing.Dispose()
        } catch [IO.IOException] {
            $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
            $Output = Join-Path $PSScriptRoot "build\$stamp-$name"
            Write-Host "The earlier release is in use. Building $Output"
        }
    }
}
$Output = [IO.Path]::GetFullPath($Output)
$inside = $Package.TrimEnd('\') + '\'
if ($Output.StartsWith($inside, [StringComparison]::OrdinalIgnoreCase)) { throw 'Put the installer outside the payload directory.' }
New-Item -ItemType Directory -Path (Split-Path -Parent $Output) -Force | Out-Null
Set-Content -LiteralPath (Join-Path $Package 'desktop-host\VERSION') -Value "v$BuildVersion" -Encoding ascii
if ($Portable) {
    if ([IO.Path]::GetExtension($Output) -ne '.zip') { throw 'Portable output must be a ZIP file.' }
    $launcher = Join-Path $PSScriptRoot 'Start-LearnGraph.bat'
    & (Join-Path $Package 'desktop-host\python\python.exe') -I (Join-Path $PSScriptRoot 'package_portable.py') $Package $launcher $Output
    if ($LASTEXITCODE -ne 0) { throw 'Portable ZIP build failed.' }
    Write-Output $Output
    return
}
$defines = @("/DPAYLOAD_DIR=$Package", "/DOUTPUT_EXE=$Output", "/DPRODUCT_VERSION=$BuildVersion")
if ($SmokeIdentity) {
    $defines += '/DINSTALL_KEY=LearnGraphDesktop-InstallerQA', '/DPRODUCT_NAME=LearnGraph Installer QA'
}
& $Makensis /INPUTCHARSET UTF8 @defines (Join-Path $PSScriptRoot 'installer.nsi') | Out-Host
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $Output -PathType Leaf)) { throw "Installer build failed ($LASTEXITCODE)" }
$Output
