param(
    [string]$Flutter = 'flutter',
    [string]$Makensis = 'makensis',
    [string]$Package,
    [string]$Output,
    [string]$BuildVersion,
    [switch]$SmokeIdentity, [switch]$Interactive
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
if ($BuildVersion -notmatch '^\d+\.\d+(\.\d+){0,2}([+-][a-zA-Z0-9.-]+)?$') { throw 'Invalid product version' }

if (!$Package) {
    $Package = (& (Join-Path $PSScriptRoot 'package-windows.ps1') -Flutter $Flutter | Select-Object -Last 1)
}
$Package = (Resolve-Path -LiteralPath $Package).Path
foreach ($file in @('learngraph.exe','flutter_windows.dll','data\flutter_assets\AssetManifest.bin','desktop-host\desktop_host.py',
        'desktop-host\python\python.exe','desktop-host\ui\index.html')) {
    if (!(Test-Path -LiteralPath (Join-Path $Package $file) -PathType Leaf)) { throw "Missing release file: $file" }
}
if (!$Output) {
    $Output = Join-Path $PSScriptRoot "build\LearnGraph-Setup-$BuildVersion-x64.exe"
}
$Output = [IO.Path]::GetFullPath($Output)
$inside = $Package.TrimEnd('\') + '\'
if ($Output.StartsWith($inside, [StringComparison]::OrdinalIgnoreCase)) { throw 'Put the installer outside the payload directory.' }
New-Item -ItemType Directory -Path (Split-Path -Parent $Output) -Force | Out-Null
Set-Content -LiteralPath (Join-Path $Package 'desktop-host\VERSION') -Value "v$BuildVersion" -Encoding ascii
$defines = @("/DPAYLOAD_DIR=$Package", "/DOUTPUT_EXE=$Output", "/DPRODUCT_VERSION=$BuildVersion")
if ($SmokeIdentity) {
    $defines += '/DINSTALL_KEY=LearnGraphDesktop-InstallerQA', '/DPRODUCT_NAME=LearnGraph Installer QA'
}
& $Makensis /INPUTCHARSET UTF8 @defines (Join-Path $PSScriptRoot 'installer.nsi') | Out-Host
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $Output -PathType Leaf)) { throw "Installer build failed ($LASTEXITCODE)" }
$Output
