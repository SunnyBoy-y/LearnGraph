param([Parameter(Mandatory)][ValidateSet('Install', 'Uninstall', 'Purge', 'Shortcut', 'RemoveShortcut', 'Runtime')][string]$Action)
$ErrorActionPreference = 'Stop'
[AppContext]::SetSwitch('Switch.System.IO.UseLegacyPathHandling', $false)
[AppContext]::SetSwitch('Switch.System.IO.BlockLongPaths', $false)
if ($env:LG_INSTALL_KEY -notmatch '^LearnGraphDesktop(-[a-zA-Z0-9]+)?$') { throw 'Invalid product key' }
$data = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) $env:LG_INSTALL_KEY
$target = $env:LG_INSTALL_TARGET
$current = $env:LG_INSTALL_CURRENT

if ($Action -eq 'Runtime') {
    $work = Join-Path ([IO.Path]::GetTempPath()) ('LearnGraph-WebView2-' + [guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($work) | Out-Null
    try {
        $bootstrapper = Join-Path $work 'MicrosoftEdgeWebview2Setup.exe'
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -UseBasicParsing -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $bootstrapper -TimeoutSec 120
        $signature = Get-AuthenticodeSignature -LiteralPath $bootstrapper
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation(?:,|$)') {
            throw 'Invalid Microsoft WebView2 bootstrapper signature'
        }
        $installer = Start-Process -FilePath $bootstrapper -ArgumentList '/silent', '/install' -WindowStyle Hidden -Wait -PassThru
        if ($installer.ExitCode -notin @(0, 3010)) { throw "WebView2 installation failed ($($installer.ExitCode))" }
    } finally {
        # This newly created absolute path is the only recursive cleanup target.
        if (([IO.Path]::GetFullPath($work)).StartsWith([IO.Path]::GetTempPath(), [StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $work -Recurse -Force
        }
    }
    exit 0
}

function Is-Within([string]$Path, [string]$Parent) {
    return ($Path + '\').StartsWith($Parent + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Check-Directory([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:\\.+' -or [IO.Path]::GetFullPath($Path) -ne $Path -or
        (Is-Within $Path $data) -or (Is-Within $data $Path)) { throw 'Invalid installation path' }
    for ($dir = [IO.DirectoryInfo]::new($Path); $dir; $dir = $dir.Parent) {
        if ($dir.Exists -and ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Choose a physical folder'
        }
    }
}

function Update-Shortcut([string]$InstallDir, [bool]$Create) {
    $path = $env:LG_INSTALL_LINK
    $exe = "$InstallDir\program\learngraph.exe"
    $exists = [IO.File]::Exists($path)
    if (!$Create -and !$exists) { return }
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($path)
    if ($exists -and ($link.TargetPath -ne $exe -or $link.Arguments)) {
        if ($Create) { throw 'Desktop shortcut name in use' }
        return
    }
    if ($Create) {
        $link.TargetPath = $exe
        $link.WorkingDirectory = "$InstallDir\program"
        $link.Save()
    } else {
        [IO.File]::Delete($path)
    }
}

if ($Action -eq 'Shortcut') {
    Update-Shortcut $target $true
    exit 0
}
if ($Action -eq 'RemoveShortcut') {
    Update-Shortcut $current $false
    exit 0
}

if ($Action -eq 'Purge') {
    if ([IO.Directory]::Exists($data)) {
        if ([IO.File]::GetAttributes($data) -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked profile' }
        # Check for another running host before removing any part of this profile.
        $lock = Join-Path $data 'desktop.lock'
        if ([IO.File]::Exists($lock)) { [IO.File]::Open($lock, 'Open', 'ReadWrite', 'None').Dispose() }
        # Directory.Delete removes nested junctions themselves, never their targets.
        [IO.Directory]::Delete($data, $true)
    }
    exit 0
}

Check-Directory $target
if ($target -ne $current) {
    if ($Action -ne 'Install' -or [IO.File]::Exists($target) -or
        ([IO.Directory]::Exists($target) -and [IO.Directory]::GetFileSystemEntries($target).Length)) {
        throw 'Choose an empty folder'
    }
    if ($current -and ((Is-Within $target $current) -or (Is-Within $current $target))) {
        throw 'Overlapping installations'
    }
}
if (!$current) { exit 0 }

Check-Directory $current
$legacy = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "Programs\$env:LG_INSTALL_KEY"
$legacyPackage = $current -eq $legacy -and (
    [IO.File]::Exists("$current\program\desktop-host\desktop_host.py") -or
    [IO.File]::Exists("$current\previous\desktop-host\desktop_host.py"))
$marked = [IO.File]::Exists("$current\.$env:LG_INSTALL_KEY")
if (![IO.File]::Exists("$current\Uninstall.exe") -or !($marked -or $legacyPackage)) {
    throw 'Unrecognized installation'
}
$managed = 'program', 'staged', 'previous'
foreach ($name in $managed) {
    $folder = "$current\$name"
    if ([IO.Directory]::Exists($folder) -and
        (([IO.File]::GetAttributes($folder) -band [IO.FileAttributes]::ReparsePoint) -or
         [IO.File]::Exists("$folder\learngraph.portable") -or [IO.Directory]::Exists("$folder\LearnGraphData"))) {
        throw 'Unexpected program layout'
    }
}

# Only close processes belonging to the registered installation.
$program = "$current\program\"
function Get-AppProcesses {
    Get-CimInstance Win32_Process | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath.StartsWith($program, [StringComparison]::OrdinalIgnoreCase)
    }
}
$processes = @(Get-AppProcesses)
if ($processes.Count) {
    foreach ($process in $processes) {
        $running = Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue
        if ($running) { $null = $running.CloseMainWindow() }
    }
    for ($i = 0; $i -lt 35 -and @(Get-AppProcesses).Count; $i++) { Start-Sleep -Milliseconds 150 }
    Get-AppProcesses | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    for ($i = 0; $i -lt 25 -and @(Get-AppProcesses).Count; $i++) { Start-Sleep -Milliseconds 150 }
    if (@(Get-AppProcesses).Count) { throw 'Application still running' }
}

if ($Action -eq 'Install') {
    $database = Join-Path $data 'learngraph.db'
    $interpreter = Join-Path $current 'program\desktop-host\python\python.exe'
    if ([IO.File]::Exists($database)) {
        if ([IO.File]::GetAttributes($data) -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked profile' }
        $backupCode = @'
from contextlib import closing
from pathlib import Path
import sqlite3,sys,time
p=Path(sys.argv[1]); d=p/'update-backups'; d.mkdir(exist_ok=True)
with closing(sqlite3.connect((p/'learngraph.db').as_uri()+'?mode=ro',uri=True)) as src, closing(sqlite3.connect(d/(time.strftime('%Y%m%d-%H%M%S')+'.db'))) as dst:
    src.backup(dst)
    assert dst.execute('PRAGMA quick_check').fetchone()==('ok',)
'@
        & $interpreter -I -B -c $backupCode $data
        if ($LASTEXITCODE -ne 0) { throw 'Workspace backup failed' }
    }
}

if ($Action -eq 'Uninstall') {
    Update-Shortcut $current $false
    foreach ($name in $managed) {
        $folder = Join-Path $current $name
        if ([IO.Directory]::Exists($folder)) { [IO.Directory]::Delete($folder, $true) }
    }
}
