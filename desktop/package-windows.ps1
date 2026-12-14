param(
  [string]$Flutter = 'flutter',
  [switch]$PayloadOnly,
  [switch]$ReuseFrontend,
  [switch]$Portable,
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
    Push-Location $PSScriptRoot
    try {
        Run $Flutter @('pub', 'get', '--enforce-lockfile')
        Run $Flutter @('analyze', '--no-pub')
        Run $Flutter @('test', '--no-pub')
        Run $Flutter @('build', 'windows', '--release', '--no-pub')
        Copy-Tree (Join-Path $PSScriptRoot 'build\windows\x64\runner\Release') $stage
        if (!(Test-Path (Join-Path $stage 'learngraph.exe'))) { throw 'Flutter executable missing' }
    } finally { Pop-Location }
    # Use the app-local x64 redistributable from the build toolchain, never System32.
    $crt = $env:LEARNGRAPH_VC_REDIST_X64
    if (!$crt) {
        $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
        $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        if ($LASTEXITCODE -ne 0 -or !$vs) { throw 'VS C++ tools not found; set LEARNGRAPH_VC_REDIST_X64 to the x64 Microsoft.VC14*.CRT directory.' }
        $crt = Get-ChildItem -Path (Join-Path $vs 'VC\Redist\MSVC\*\x64\Microsoft.VC14*.CRT') -Directory |
            Sort-Object { [version]$_.Parent.Parent.Name } -Descending | Select-Object -First 1 -ExpandProperty FullName
    }
    if (!$crt) { throw 'Missing Visual C++ redistributable. Set LEARNGRAPH_VC_REDIST_X64.' }
    foreach ($dll in @('msvcp140.dll','vcruntime140.dll','vcruntime140_1.dll')) {
        Copy-Item -LiteralPath (Join-Path $crt $dll) -Destination $stage -Force
    }
}
$pythonVersion = '3.12.11'
Run 'uv' @('python', 'install', $pythonVersion)
$python = (& uv python find --managed-python $pythonVersion | Select-Object -Last 1)
if ($LASTEXITCODE -ne 0 -or !$python) { throw 'Managed CPython not found' }
Copy-Tree (Split-Path -Parent $python) $pythonRoot @('/XD', 'site-packages', '__pycache__')
Push-Location $backend
try {
    $req = Join-Path $PSScriptRoot ('build\requirements-' + [guid]::NewGuid().ToString('N') + '.txt')
    Run 'uv' @('export', '--frozen', '--no-dev', '--no-emit-project', '--no-editable', '--output-file', $req)
    Run 'uv' @('pip', 'install', '--python', (Join-Path $pythonRoot 'python.exe'),
               '--target', (Join-Path $pythonRoot 'Lib\site-packages'), '--require-hashes', '-r', $req)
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
$hot = @((Join-Path $hostRoot 'app')) + (@('sqlalchemy','fastapi','uvicorn','starlette','pydantic','anyio','alembic','httpx','httpcore','pydantic_core','pydantic_settings','websockets','cryptography','typing_extensions.py','annotated_types') | ForEach-Object { Join-Path $libs $_ } | Where-Object { Test-Path -LiteralPath $_ })
Run (Join-Path $pythonRoot 'python.exe') (@('-I','-m','compileall','-q','-j','4','--invalidation-mode','unchecked-hash','-s',$hostRoot) + $hot)
Copy-Tree $ui (Join-Path $hostRoot 'ui')
Copy-Tree (Join-Path $root 'runtime-libs') (Join-Path $hostRoot 'runtime-libs') @('/XD', 'node_modules', '.git')
if (!$ReuseFrontend) {
    $cleanup = (Resolve-Path -LiteralPath $frontendBuild).Path
    $stagePrefix = (Resolve-Path -LiteralPath $stage).Path.TrimEnd('\') + '\'
    if (!$cleanup.StartsWith($stagePrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Frontend cleanup path is outside the generated package stage.'
    }
    Remove-Item -LiteralPath $cleanup -Recurse -Force
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'host\desktop_host.py'), (Join-Path $root 'VERSION') -Destination $hostRoot
Copy-Item -LiteralPath (Join-Path $root 'LICENSE'), (Join-Path $root 'THIRD_PARTY_NOTICES.md') -Destination $stage
if ($Portable) {
    Set-Content -LiteralPath (Join-Path $stage 'learngraph.portable') -Value 'LearnGraph portable profile' -Encoding ascii
}
Write-Output $stage
