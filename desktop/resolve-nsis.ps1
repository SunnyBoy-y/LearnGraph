param([string]$Makensis = 'makensis')
if ($Makensis -eq 'makensis' -and $env:NSIS_HOME) {
    $Makensis = Join-Path $env:NSIS_HOME 'makensis.exe'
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
(Get-Command $Makensis -ErrorAction Stop).Source
