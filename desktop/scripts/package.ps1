param(
  [string]$OutputDirectory = '',
  [switch]$SkipBuild
)
$ErrorActionPreference = 'Stop'
$desktopRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$repositoryRoot = (Resolve-Path (Join-Path $desktopRoot '..')).Path
if (Test-Path -LiteralPath (Join-Path $desktopRoot 'LICENSE')) { $repositoryRoot = $desktopRoot }
if (!$OutputDirectory) { $OutputDirectory = Join-Path $desktopRoot 'build\packages' }
$OutputDirectory = [System.IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
if (!$SkipBuild) {
  Push-Location $desktopRoot
  try {
    flutter pub get
    if ($LASTEXITCODE -ne 0) { throw 'flutter pub get failed' }
    flutter analyze --no-pub
    if ($LASTEXITCODE -ne 0) { throw 'flutter analyze failed' }
    flutter test --no-pub
    if ($LASTEXITCODE -ne 0) { throw 'flutter test failed' }
    flutter build windows --release --no-pub
    if ($LASTEXITCODE -ne 0) { throw 'flutter build failed' }
  } finally { Pop-Location }
}
$releaseDirectory = Join-Path $desktopRoot 'build\windows\x64\runner\Release'
foreach ($required in @('learngraph.exe','flutter_windows.dll','data')) {
  if (!(Test-Path -LiteralPath (Join-Path $releaseDirectory $required))) { throw "Release missing: $required" }
}
$stage = Join-Path $desktopRoot ('build\package-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
try {
  $binaryStage = Join-Path $stage 'windows'
  New-Item -ItemType Directory -Path $binaryStage | Out-Null
  if (Get-ChildItem -LiteralPath $releaseDirectory -Recurse -File | Where-Object { $_.Name -match 'WebView2|WebViewLoader' }) { throw 'Release contains stale WebView artifacts; clean and rebuild first' }
  Get-ChildItem -LiteralPath $releaseDirectory | Where-Object { $_.Name -ne 'LearnGraphData' } | Copy-Item -Destination $binaryStage -Recurse
  foreach ($doc in @('README.md','MIGRATION.md','VERIFICATION.md')) { Copy-Item -LiteralPath (Join-Path $desktopRoot $doc) -Destination $binaryStage }
  Copy-Item -LiteralPath (Join-Path $repositoryRoot 'LICENSE') -Destination $binaryStage
  Copy-Item -LiteralPath (Join-Path $repositoryRoot 'THIRD_PARTY_NOTICES.md') -Destination $binaryStage
  $binaryZip = Join-Path $OutputDirectory 'LearnGraph-Windows-x64.zip'
  Compress-Archive -Path (Join-Path $binaryStage '*') -DestinationPath $binaryZip -Force -CompressionLevel Optimal

  # 独立可构建的 Flutter 源码，包含 Windows runner；排除构建产物、个人数据和缓存。
  $sourceStage = Join-Path $stage 'source\LearnGraph-Flutter'
  New-Item -ItemType Directory -Path $sourceStage -Force | Out-Null
  foreach ($entry in @('lib','windows','test','scripts','pubspec.yaml','pubspec.lock','README.md','MIGRATION.md','VERIFICATION.md','.gitignore')) {
    Copy-Item -LiteralPath (Join-Path $desktopRoot $entry) -Destination $sourceStage -Recurse
  }
  $ephemeral = Join-Path $sourceStage 'windows\flutter\ephemeral'
  if (Test-Path -LiteralPath $ephemeral) {
    $resolved = (Resolve-Path -LiteralPath $ephemeral).Path
    if (!$resolved.StartsWith($stage + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected ephemeral path' }
    Remove-Item -LiteralPath $resolved -Force -Recurse
  }
  Copy-Item -LiteralPath (Join-Path $repositoryRoot 'LICENSE') -Destination $sourceStage
  Copy-Item -LiteralPath (Join-Path $repositoryRoot 'THIRD_PARTY_NOTICES.md') -Destination $sourceStage
  # 源码独立发行时，父级不存在 LICENSE；在源码根已有许可，脚本自动识别此布局。
  $sourceZip = Join-Path $OutputDirectory 'LearnGraph-Flutter-Source.zip'
  Compress-Archive -Path (Join-Path $stage 'source\*') -DestinationPath $sourceZip -Force -CompressionLevel Optimal
  $hashLines = @($binaryZip,$sourceZip) | ForEach-Object { $hash=Get-FileHash -LiteralPath $_ -Algorithm SHA256; "$($hash.Hash.ToLower())  $([System.IO.Path]::GetFileName($_))" }
  $hashLines | Set-Content -LiteralPath (Join-Path $OutputDirectory 'SHA256SUMS.txt') -Encoding utf8
  Get-Item -LiteralPath $binaryZip,$sourceZip | Select-Object Name,Length
  $hashLines
} finally {
  $resolvedStage = (Resolve-Path -LiteralPath $stage).Path
  $expectedBuild = (Resolve-Path -LiteralPath (Join-Path $desktopRoot 'build')).Path
  if (!$resolvedStage.StartsWith($expectedBuild + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected package staging path' }
  Remove-Item -LiteralPath $resolvedStage -Recurse -Force
}
