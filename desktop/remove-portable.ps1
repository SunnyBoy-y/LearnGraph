param([ValidateSet('0', '1')][string]$RemoveData)
$ErrorActionPreference = 'Stop'
$root = $env:LG_PORTABLE_ROOT
$profile = Join-Path $root 'LearnGraphData'
$marker = Join-Path $root 'learngraph.portable'
if (![IO.File]::Exists($marker) -or [IO.File]::ReadAllText($marker).Trim() -ne 'LearnGraph portable profile') {
    throw 'Missing portable marker'
}

# The file list is embedded in this build's uninstaller. Validate every parent
# before removing the first file, including junctions inserted since extraction.
$folders = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$paths = foreach ($name in [IO.File]::ReadAllLines("$PSScriptRoot\files.txt")) {
    $path = [IO.Path]::Combine($root, $name)
    $parent = [IO.Path]::GetDirectoryName($path)
    while ($parent -ne $root -and $folders.Add($parent)) {
        $parent = [IO.Path]::GetDirectoryName($parent)
    }
    $path
}
foreach ($folder in @($folders) + @($root, $profile)) {
    if ([IO.Directory]::Exists($folder) -and ([IO.File]::GetAttributes($folder) -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Linked directory'
    }
}
foreach ($file in @("$root\learngraph.exe", "$root\desktop-host\python\python.exe", "$profile\desktop.lock")) {
    if ([IO.File]::Exists($file)) { [IO.File]::Open($file, 'Open', 'ReadWrite', 'None').Dispose() }
}
foreach ($file in $paths) { [IO.File]::Delete($file) }
foreach ($folder in ($folders | Sort-Object Length -Descending)) {
    if ([IO.Directory]::Exists($folder) -and ![IO.Directory]::GetFileSystemEntries($folder).Length) {
        [IO.Directory]::Delete($folder)
    }
}
if ($RemoveData -eq '1' -and [IO.Directory]::Exists($profile)) {
    [IO.Directory]::Delete($profile, $true)
}
