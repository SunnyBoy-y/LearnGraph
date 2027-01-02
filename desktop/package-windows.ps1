param(
  [string]$Flutter = 'flutter',
  [switch]$PayloadOnly,
  [switch]$ReuseFrontend,
  [switch]$Portable,
  [ValidateSet('x64', 'x86')][string]$Architecture = 'x64',
  [string]$HeifX86Prefix = '',
  [string]$FrontendDirectory = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$frontend = Join-Path $root 'frontend'
$backend = Join-Path $root 'backend'
$ui = if ($FrontendDirectory) { [IO.Path]::GetFullPath($FrontendDirectory) } else { Join-Path $frontend 'dist' }

function Run([string]$Executable, [string[]]$Argv) {
    & $Executable @Argv | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "$Executable failed ($LASTEXITCODE)" }
}
function Copy-Tree([string]$Source, [string]$Target, [string[]]$Extra = @()) {
    & robocopy.exe $Source $Target /E /XJ /R:2 /W:1 /NFL /NDL /NP @Extra | Out-Host
    if ($LASTEXITCODE -ge 8) { throw "Cannot copy $Source" }
    $global:LASTEXITCODE = 0
}
$stage = Join-Path $PSScriptRoot ('build\standalone-' + [guid]::NewGuid().ToString('N'))
if (!$ReuseFrontend -and !$FrontendDirectory) { $ui = Join-Path $stage 'frontend-build\dist' }
$hostRoot = Join-Path $stage 'desktop-host'
$pythonRoot = Join-Path $hostRoot 'python'
New-Item -ItemType Directory -Path $hostRoot | Out-Null
# Native extensions and SQLite must use the same compiler target as CPython.
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { throw 'Visual Studio x86/x64 C++ build tools are required.' }
Import-Module (Join-Path $vs 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments "-arch=$Architecture -host_arch=x64" | Out-Host
if (!$ReuseFrontend) {
    $frontendBuild = Join-Path $stage 'frontend-build'
    Copy-Tree $frontend $frontendBuild @('/XD', 'node_modules', 'dist', '.git', '/XF', '.env.local', '.env.desktop.local')
    Push-Location $frontendBuild
    try {
        # Override a local Vite .env so API calls remain same-origin.
        $oldApiBase = $env:VITE_API_BASE_URL
        $env:VITE_API_BASE_URL = '/api/v1'
        Run 'npm.cmd' @('ci', '--no-audit', '--no-fund')
        Run 'npm.cmd' @('run', 'build', '--', '--mode', 'desktop', '--outDir', $ui)
    } finally {
        $env:VITE_API_BASE_URL = $oldApiBase
        Pop-Location
    }
}
if (!(Test-Path (Join-Path $ui 'index.html'))) { throw 'Frontend build missing' }
if (!$PayloadOnly) {
  if ($Architecture -eq 'x86') {
    $nativeBuild = Join-Path $PSScriptRoot 'build\native-x86'
    $version = (Get-Content -LiteralPath (Join-Path $root 'VERSION') -Raw).Trim().TrimStart('v')
    $parts = $version.Split('.')
    if ($parts.Count -eq 2) { $parts += '0' }
    Run 'cmake' @('-S', (Join-Path $PSScriptRoot 'windows\native'), '-B', $nativeBuild, '-A', 'Win32',
      "-DLEARNGRAPH_VERSION=$version", "-DLEARNGRAPH_VERSION_MAJOR=$($parts[0])",
      "-DLEARNGRAPH_VERSION_MINOR=$($parts[1])", "-DLEARNGRAPH_VERSION_PATCH=$($parts[2])")
    Run 'cmake' @('--build', $nativeBuild, '--config', 'Release', '--parallel')
    Run 'cmake' @('--install', $nativeBuild, '--config', 'Release', '--prefix', $stage)
    Set-Content -LiteralPath (Join-Path $hostRoot 'shell.json') -Value '{"shell":"native-webview2","architecture":"x86"}' -Encoding ascii
  } else {
    Push-Location $PSScriptRoot
    try {
        Run $Flutter @('pub', 'get', '--enforce-lockfile')
        Run $Flutter @('analyze', '--no-pub')
        Run $Flutter @('test', '--no-pub')
        Run $Flutter @('build', 'windows', '--release', '--no-pub')
        Copy-Tree (Join-Path $PSScriptRoot 'build\windows\x64\runner\Release') $stage
        if (!(Test-Path (Join-Path $stage 'learngraph.exe'))) { throw 'Flutter executable missing' }
    } finally { Pop-Location }
  }
    # Use the app-local x64 redistributable from the build toolchain, never System32.
    $crt = $env:LEARNGRAPH_VC_REDIST_X64
    if (!$crt) {
        $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
        $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if ($LASTEXITCODE -ne 0 -or !$vs) { throw 'VS C++ tools not found; set LEARNGRAPH_VC_REDIST_X64 to the x64 Microsoft.VC14*.CRT directory.' }
        $crt = Get-ChildItem -Path (Join-Path $vs 'VC\Redist\MSVC\*\x64\Microsoft.VC14*.CRT') -Directory |
            Sort-Object { [version]$_.Parent.Parent.Name } -Descending | Select-Object -First 1 -ExpandProperty FullName
        if ($Architecture -eq 'x86' -and $crt) { $crt = $crt -replace '\\x64\\', '\x86\' }
    }
    if (!$crt) { throw 'Missing Visual C++ redistributable. Set LEARNGRAPH_VC_REDIST_X64.' }
    $crtFiles = @('msvcp140.dll','vcruntime140.dll')
    if ($Architecture -eq 'x64') { $crtFiles += 'vcruntime140_1.dll' }
    foreach ($dll in $crtFiles) {
        Copy-Item -LiteralPath (Join-Path $crt $dll) -Destination $stage -Force
    }
}
$pythonVersion = '3.12.15'
$pythonArch = if ($Architecture -eq 'x86') { 'x86' } else { 'x86_64' }
$pythonRequest = "cpython-$pythonVersion-windows-$pythonArch-none"
Run 'uv' @('python', 'install', $pythonRequest)
$python = (& uv python find --managed-python $pythonRequest | Select-Object -Last 1)
if ($LASTEXITCODE -ne 0 -or !$python) { throw 'Managed CPython not found' }
# The embedded host uses Flutter for its UI and ships prebuilt extensions.
$pythonSource = Split-Path -Parent $python
Copy-Tree $pythonSource $pythonRoot @('/XD', 'site-packages', '__pycache__', 'tcl', 'idlelib', 'tkinter',
    '/XF', '_tkinter.pyd', 'tcl86t.dll', 'tk86t.dll')
$sqliteBuild = Join-Path $root 'docker\sqlite\runtime.py'
# Explorer launches the build outside the Visual Studio developer shell.
if (!(Get-Command cl.exe -ErrorAction SilentlyContinue) -or !$env:INCLUDE -or !$env:LIB -or
    ($env:VSCMD_ARG_TGT_ARCH -and $env:VSCMD_ARG_TGT_ARCH -ne $Architecture)) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$vs) { throw 'SQLite requires the Visual Studio x64 C++ build tools.' }
    Import-Module (Join-Path $vs 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
    Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments "-arch=$Architecture -host_arch=x64" | Out-Host
}
Run (Join-Path $pythonRoot 'python.exe') @('-I', '-B', $sqliteBuild, 'build')
Push-Location $backend
try {
    $req = Join-Path $PSScriptRoot ('build\requirements-' + [guid]::NewGuid().ToString('N') + '.txt')
    Run 'uv' @('export', '--quiet', '--frozen', '--no-dev', '--extra', 'feishu', '--extra', 'desktop-skills', '--no-emit-project', '--no-editable', '--output-file', $req)
    if ($Architecture -eq 'x86') {
        . (Join-Path $PSScriptRoot 'windows\heif-x86.ps1')
        if (!$HeifX86Prefix) { $HeifX86Prefix = New-HeifX86Prefix }
        Install-X86Requirements -Python "$pythonRoot\python.exe" -Requirements $req -Prefix $HeifX86Prefix -Target "$pythonRoot\Lib\site-packages"
    } else {
        Run 'uv' @('pip', 'install', '--python', (Join-Path $pythonRoot 'python.exe'),
                   '--target', (Join-Path $pythonRoot 'Lib\site-packages'), '--require-hashes', '-r', $req)
    }
} finally {
    Pop-Location
    if (Test-Path -LiteralPath $req) { Remove-Item -LiteralPath $req }
}
Copy-Tree (Join-Path $backend 'app') (Join-Path $hostRoot 'app') @('/XD', '__pycache__')
# Reuse the bounded MCP protocol without copying container scripts or images.
$protocolRoot = Join-Path $hostRoot 'sandbox'
New-Item -ItemType Directory -Path $protocolRoot | Out-Null
Copy-Item -LiteralPath (Join-Path $backend 'sandbox\mcp_session.py') -Destination $protocolRoot
# These directories are replaced as a unit on release updates. Precompile hot imports
# so a clean install does not have to build their caches while the workspace opens.
$libs = Join-Path $pythonRoot 'Lib\site-packages'
Copy-Tree (Join-Path $backend 'sandbox\tasks\learngraph_tasks') (Join-Path $libs 'learngraph_tasks') @('/XD', '__pycache__')
$hot = @((Join-Path $hostRoot 'app')) + (@('sqlalchemy','fastapi','uvicorn','starlette','pydantic','anyio','alembic','httpx','httpcore','pydantic_core','pydantic_settings','websockets','cryptography','typing_extensions.py','annotated_types') | ForEach-Object { Join-Path $libs $_ } | Where-Object { Test-Path -LiteralPath $_ })
Run (Join-Path $pythonRoot 'python.exe') (@('-I','-m','compileall','-q','-j','4','--invalidation-mode','unchecked-hash','-s',$hostRoot) + $hot)
Copy-Tree $ui (Join-Path $hostRoot 'ui')
Copy-Tree (Join-Path $root 'runtime-libs') (Join-Path $hostRoot 'runtime-libs') @('/XD', 'node_modules', '.git')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'host\desktop_host.py'), (Join-Path $root 'VERSION') -Destination $hostRoot
Run 'node' @((Join-Path $PSScriptRoot 'compact_runtime.mjs'), $hostRoot)
if (!$ReuseFrontend) {
    $cleanup = (Resolve-Path -LiteralPath $frontendBuild).Path
    $stagePrefix = (Resolve-Path -LiteralPath $stage).Path.TrimEnd('\') + '\'
    if (!$cleanup.StartsWith($stagePrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Frontend cleanup path is outside the generated package stage.'
    }
    Remove-Item -LiteralPath $cleanup -Recurse -Force
}
$cliWork = Join-Path $stage '.build-tools'
New-Item -ItemType Directory -Path $cliWork | Out-Null
Push-Location $cliWork
try {
    Run 'cl.exe' @('/nologo', '/O2', '/MT', '/EHsc', '/std:c++17', '/utf-8',
      (Join-Path $PSScriptRoot 'windows\native\python_cli.cpp'), '/Fe:python-cli.exe', '/link',
      '/MANIFEST:EMBED', "/MANIFESTUAC:level='asInvoker' uiAccess='false'", 'shell32.lib')
    Run 'cl.exe' @('/nologo', '/O2', '/MT', '/EHsc', '/std:c++17', '/utf-8',
      (Join-Path $PSScriptRoot 'windows\native\update_progress.cpp'),
      "/Fe:$(Join-Path $hostRoot 'update-progress.exe')", '/link', '/SUBSYSTEM:WINDOWS',
      '/MANIFEST:EMBED', "/MANIFESTUAC:level='asInvoker' uiAccess='false'", 'shell32.lib', 'ole32.lib', 'uuid.lib', 'user32.lib')
    Run (Join-Path $pythonRoot 'python.exe') @('-I', '-B', (Join-Path $PSScriptRoot 'prepare_windows_runtime.py'), $hostRoot, (Join-Path $cliWork 'python-cli.exe'))
} finally {
    Pop-Location
    if (!([IO.Path]::GetFullPath($cliWork)).StartsWith(([IO.Path]::GetFullPath($stage) + '\'), [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Build-tool cleanup is outside the generated package stage.'
    }
    Remove-Item -LiteralPath $cliWork -Recurse -Force
}
Run (Join-Path $pythonRoot 'python.exe') @('-I', '-B', (Join-Path $PSScriptRoot 'compact_payload.py'), $hostRoot)
Run (Join-Path $pythonRoot 'python.exe') @('-I', '-B', '-c', 'from lark_oapi.ws import Client')
Run (Join-Path $pythonRoot 'python.exe') @('-I', '-B', $sqliteBuild, 'verify')
Run (Join-Path $pythonRoot 'python.exe') @('-I', '-B', (Join-Path $PSScriptRoot 'host\smoke_heif.py'))
Run (Join-Path $pythonRoot 'python.exe') @('-I', '-B', (Join-Path $PSScriptRoot 'host\smoke_payload.py'), $(if ($Architecture -eq 'x86') { '32' } else { '64' }))
Run (Join-Path $pythonRoot 'python.exe') @('-I', '-B', (Join-Path $PSScriptRoot 'host\smoke_skills.py'), $hostRoot)
if (!$PayloadOnly) { Run (Join-Path $pythonRoot 'python.exe') @('-I', '-B', (Join-Path $PSScriptRoot 'verify_payload.py'), $stage, $Architecture) }
Copy-Item -LiteralPath (Join-Path $root 'LICENSE'), (Join-Path $root 'THIRD_PARTY_NOTICES.md') -Destination $stage
if ($Portable) {
    $compiler = & (Join-Path $PSScriptRoot 'resolve-nsis.ps1')
    Run (Join-Path $pythonRoot 'python.exe') @('-I', '-B', (Join-Path $PSScriptRoot 'package_portable.py'), $stage, $compiler)
}
Write-Output $stage
