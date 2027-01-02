# pillow-heif ships no CPython win32 wheel. Build only the HEVC decoder
# needed by chat attachments, with two replaceable, app-local DLLs.
function New-HeifX86Prefix {
    $work = New-Item -ItemType Directory -Path (Join-Path $PSScriptRoot "..\build\heif-$([guid]::NewGuid().ToString('N'))")
    $prefix = Join-Path $work.FullName 'prefix'
    function Build-Codec($name, $version, $sha256, $options) {
        $archive = "$name-$version.tar.gz"
        $url = "https://github.com/strukturag/$name/releases/download/v$version/$archive"
        $file = Join-Path $work.FullName $archive
        Invoke-WebRequest $url -OutFile $file -MaximumRetryCount 2 -TimeoutSec 120
        if ((Get-FileHash $file -Algorithm SHA256).Hash -ne $sha256) { throw "Checksum mismatch: $archive" }
        & tar.exe -xf $file -C $work.FullName
        if ($LASTEXITCODE) { throw "Cannot extract $archive" }
        $source = Join-Path $work.FullName "$name-$version"
        $build = Join-Path $work.FullName "build-$name"
        # The embedded python.exe runs in its own directory, away from the shell's CRT.
        & cmake -S $source -B $build -A Win32 '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded' `
            "-DCMAKE_INSTALL_PREFIX=$prefix" "-DCMAKE_PREFIX_PATH=$prefix" @options | Out-Host
        if ($LASTEXITCODE) { throw "Cannot configure $name for Win32" }
        & cmake --build $build --config Release --target INSTALL --parallel 4 | Out-Host
        if ($LASTEXITCODE) { throw "Cannot build $name for Win32" }
        $notice = Join-Path $prefix "$name-LICENSE.txt"
        Copy-Item -LiteralPath (Join-Path $source 'COPYING') -Destination $notice
        Add-Content -LiteralPath $notice -Value "`nSource: $url`nSHA256: $sha256"
    }
    # ENABLE_DECODER controls the dec265 command-line program, not the library.
    Build-Codec libde265 '1.1.3' '554228bd17788c99a7e63b37ab5634722190e6e2bf60c1dcb01cef328e133905' @(
        '-DENABLE_SIMD=OFF', '-DENABLE_DECODER=OFF', '-DENABLE_SDL=OFF')
    Build-Codec libheif '1.23.7' 'f7483e818503ea6224c8863e4a56ac02c7089021a98472c811c12aa19faf2475' @(
        '-DENABLE_PLUGIN_LOADING=OFF', '-DWITH_EXAMPLES=OFF', '-DWITH_GDK_PIXBUF=OFF', '-DBUILD_TESTING=OFF',
        '-DBUILD_DOCUMENTATION=OFF', '-DWITH_X265=OFF', '-DWITH_X264=OFF', '-DWITH_OpenH264_DECODER=OFF',
        '-DWITH_AOM_DECODER=OFF', '-DWITH_AOM_ENCODER=OFF', '-DWITH_LIBSHARPYUV=OFF', '-DCMAKE_REQUIRE_FIND_PACKAGE_LIBDE265=ON')
    # The Windows extension build looks for libheif.lib under MSYS2_PREFIX.
    Copy-Item -LiteralPath "$prefix\lib\heif.lib" -Destination "$prefix\lib\libheif.lib"
    return $prefix
}

function Install-X86Requirements([string]$Python, [string]$Requirements, [string]$Prefix, [string]$Target) {
    $previous = $env:MSYS2_PREFIX
    try {
        $env:MSYS2_PREFIX = $Prefix
        $options = @()
        if ($Target) { $options = @('--target', $Target) }
        & uv pip install --python $Python @options --require-hashes -r $Requirements | Out-Host
        if ($LASTEXITCODE) { throw 'Installing Windows x86 dependencies failed' }
    } finally {
        $env:MSYS2_PREFIX = $previous
    }
    if (!$Target) {
        $Target = & $Python -I -B -c 'import sysconfig; print(sysconfig.get_path("purelib"))'
        if ($LASTEXITCODE -or !$Target) { throw 'Cannot locate x86 site-packages' }
    }
    Copy-Item -LiteralPath "$Prefix\bin\heif.dll", "$Prefix\bin\libde265.dll", `
        "$Prefix\libde265-LICENSE.txt", "$Prefix\libheif-LICENSE.txt" -Destination $Target
    & $Python -I -B -c 'import struct, pillow_heif; assert struct.calcsize("P") == 4 and "libde265" in pillow_heif.libheif_info()["decoders"]'
    if ($LASTEXITCODE) { throw 'Windows x86 HEIC decoder unavailable' }
}
