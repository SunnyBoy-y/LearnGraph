param([Parameter(Mandatory=$true)][string]$OutputDirectory)
$ErrorActionPreference='Stop'
$adb="$env:LOCALAPPDATA/Android/Sdk/platform-tools/adb.exe"
$package='com.learngraph.mobile.v016repair'
function Adb([string[]]$Arguments) {
    $result = & $adb -s VGLBQCON9LXWVONF @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) { throw ($result -join ' ') }
    return ($result -join "`n")
}
function Ui {
    $null=Adb @('shell','uiautomator','dump','/sdcard/lg-download-ui.xml')
    [xml](Adb @('shell','cat','/sdcard/lg-download-ui.xml'))
}
function Tap([string]$Text) {
    $xml=Ui
    $node=@($xml.SelectNodes('//*') | Where-Object { $_.text -eq $Text -or $_.'content-desc' -eq $Text }) | Select-Object -First 1
    if (-not $node -or $node.enabled -eq 'false') { throw "Missing control: $Text" }
    if ($node.package -ne $package -and $node.package -notmatch 'permissioncontroller$') { throw 'Unexpected foreground app; no input sent' }
    $b=@([regex]::Matches($node.bounds,'\d+') | ForEach-Object { [int]$_.Value })
    $null=Adb @('shell','input','tap',"$([int](($b[0]+$b[2])/2))","$([int](($b[1]+$b[3])/2))")
}
$null=New-Item -ItemType Directory -Force $OutputDirectory
$state="/sdcard/Android/data/$package/files/stability-tests/system-download.json"
$null=Adb @('reverse','tcp:19228','tcp:19228')
$null=Adb @('shell','rm','-f',$state)
$null=Adb @('shell','pm','revoke',$package,'android.permission.POST_NOTIFICATIONS')
$null=Adb @('shell','pm','clear-permission-flags',$package,'android.permission.POST_NOTIFICATIONS','user-set','user-fixed')
$null=Adb @('shell','am','start','-W','-n',"$package/com.learngraph.mobile.DownloadHarnessActivity")
Tap '测试系统下载'
$xml=Ui
if (-not $xml.SelectSingleNode("//*[contains(@package,'permissioncontroller')]")) { throw 'Notification permission dialog did not appear' }
$null=Adb @('shell','screencap','-p','/sdcard/lg-download-permission.png')
$null=Adb @('pull','/sdcard/lg-download-permission.png',(Join-Path $OutputDirectory 'notification-permission.png'))
Tap '不允许'
Tap '测试系统下载'
$xml=Ui
if (-not $xml.SelectSingleNode("//*[contains(@package,'permissioncontroller')]")) { throw 'Denied permission was not requested again' }
Tap '允许'
$result=$null
foreach ($attempt in 1..60) {
    try { $result=(Adb @('shell','cat',$state)) | ConvertFrom-Json } catch { }
    if ($null -ne $result) { break }
    Start-Sleep -Milliseconds 500
}
if ($null -eq $result -or $result.passed -ne $true -or $result.bytes -ne 131072) { throw "System download failed: $($result | ConvertTo-Json -Compress)" }
$result | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $OutputDirectory 'system-download.json')
$bytes=New-Object byte[] 131072
for ($i=0;$i -lt $bytes.Length;$i++) { $bytes[$i]=$i % 256 }
$hash=[Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
if ($result.sha256 -ne $hash) { throw 'System downloader bytes do not match the fixture' }
(Adb @('shell','dumpsys','notification')) -split "`n" | Where-Object { $_ -match 'NotificationRecord.*pkg=com.android.providers.downloads' } |
    Set-Content -Encoding utf8 (Join-Path $OutputDirectory 'system-download-notification.txt')
Tap '清理测试下载'
'PASS: denied notification permission is requested again; system DownloadManager completes with exact bytes'
