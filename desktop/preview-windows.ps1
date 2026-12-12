param([string]$Package, [string]$ProfileDirectory)
$ErrorActionPreference = 'Stop'
if (!$Package) {
    $candidate = Get-ChildItem (Join-Path $PSScriptRoot 'build') -Directory -Filter 'standalone-*' |
        Where-Object { Test-Path (Join-Path $_.FullName 'learngraph.exe') } |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (!$candidate) { throw 'Build a Windows package before opening the preview.' }
    $Package = $candidate.FullName
}
$Package = (Resolve-Path -LiteralPath $Package).Path
if (Test-Path -LiteralPath (Join-Path $Package 'learngraph.portable')) {
    throw 'Portable data is tied to its executable directory. Copy the complete package to a disposable directory and launch that copy for preview.'
}
$exe = Join-Path $Package 'learngraph.exe'
if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Packaged executable not found.' }
$profile = if ($ProfileDirectory) { [IO.Path]::GetFullPath($ProfileDirectory) } else {
    Join-Path $PSScriptRoot ('build\ui-preview-' + (Split-Path -Leaf $Package))
}
New-Item -ItemType Directory -Path $profile -Force | Out-Null
$oldData = $env:LOCALAPPDATA
$oldWebView = $env:WEBVIEW2_USER_DATA_FOLDER
try {
    $env:LOCALAPPDATA = $profile
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $profile 'WebView2'
    $process = Start-Process -FilePath $exe -WorkingDirectory $Package -WindowStyle Normal -PassThru
    [PSCustomObject]@{ ProcessId = $process.Id; Package = $Package; Profile = $profile }
} finally {
    $env:LOCALAPPDATA = $oldData
    $env:WEBVIEW2_USER_DATA_FOLDER = $oldWebView
}
