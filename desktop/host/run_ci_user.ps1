param(
    [Parameter(Mandatory)][string]$Python,
    [Parameter(Mandatory)][string]$ArgumentsJson
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'The disposable GUI account is restricted to a GitHub-hosted runner.'
}
$credential = Import-Clixml -LiteralPath $env:LEARNGRAPH_GUI_CREDENTIAL_FILE
$identity = Get-LocalUser -Name $credential.UserName
if ($identity.SID.Value -ne $env:LEARNGRAPH_GUI_SID) { throw 'GUI account identity changed.' }
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = $Python
foreach ($argument in @($ArgumentsJson | ConvertFrom-Json)) {
    $start.ArgumentList.Add([string]$argument)
}
$start.UserName = $credential.UserName
$start.Domain = $env:COMPUTERNAME
$start.Password = $credential.Password
$start.LoadUserProfile = $true
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.WorkingDirectory = $env:GITHUB_WORKSPACE
$profileRoot = Join-Path "$env:SystemDrive\Users" $credential.UserName
$start.Environment['USERPROFILE'] = $profileRoot
$start.Environment['LOCALAPPDATA'] = Join-Path $profileRoot 'AppData\Local'
$start.Environment['APPDATA'] = Join-Path $profileRoot 'AppData\Roaming'
$start.Environment['TEMP'] = $env:LEARNGRAPH_GUI_TEMP
$start.Environment['TMP'] = $env:LEARNGRAPH_GUI_TEMP
$child = [Diagnostics.Process]::new()
try {
    $child.StartInfo = $start
    if (!$child.Start()) { throw 'The standard-user GUI process did not start.' }
    $output = $child.StandardOutput.ReadToEndAsync()
    $errors = $child.StandardError.ReadToEndAsync()
    $child.WaitForExit()
    [Console]::Out.Write($output.GetAwaiter().GetResult())
    [Console]::Error.Write($errors.GetAwaiter().GetResult())
    exit $child.ExitCode
} finally {
    $child.Dispose()
}
