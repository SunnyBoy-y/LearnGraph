param(
    [string]$Adb = "$env:LOCALAPPDATA/Android/Sdk/platform-tools/adb.exe",
    [string]$Package = 'com.learngraph.mobile.v016repair',
    [Parameter(Mandatory = $true)][string]$OutputDirectory,
    [switch]$PreviewOnly,
    [switch]$ZoomOnly,
    [switch]$ContinueCamera,
    [string]$PreviewName = 'camera-preview.png'
)
$ErrorActionPreference = 'Stop'
if ($Package -ne 'com.learngraph.mobile.v016repair') { throw 'Only the isolated validation package is supported.' }
$null = New-Item -ItemType Directory -Force $OutputDirectory
$statePath = "/sdcard/Android/data/$Package/files/stability-tests/state.json"

function Invoke-Adb([string[]]$Arguments) {
    $result = & $Adb @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) { throw "adb $($Arguments -join ' ') failed ($LASTEXITCODE): $($result -join ' ')" }
    return ($result -join "`n")
}

function Get-Ui {
    $path = '/data/local/tmp/lg-v016-validation-ui.xml'
    $document = $null
    foreach ($attempt in 1..3) {
        try {
            $null = Invoke-Adb @('shell', 'uiautomator', 'dump', $path)
            [xml]$document = Invoke-Adb @('shell', 'cat', $path)
            break
        } catch {
            if ($attempt -eq 3) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
    if (-not $document.SelectSingleNode("//*[@package='$Package']")) {
        throw 'The validation app is not in the foreground. No input was sent.'
    }
    return $document
}

function Find-Label($Document, [string]$Label) {
    return @($Document.SelectNodes('//*') | Where-Object { $_.text -eq $Label -or $_.'content-desc' -eq $Label }) | Select-Object -First 1
}

function Tap-Label([string]$Label) {
    $node = Find-Label (Get-Ui) $Label
    if (-not $node -or $node.enabled -eq 'false') { throw "Missing or disabled control: $Label" }
    $coordinates = @([regex]::Matches($node.bounds, '\d+') | ForEach-Object { [int]$_.Value })
    $x = [int](($coordinates[0] + $coordinates[2]) / 2)
    $y = [int](($coordinates[1] + $coordinates[3]) / 2)
    $null = Invoke-Adb @('shell', 'input', 'tap', "$x", "$y")
}

function Wait-Label([string]$Label) {
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
        if (Find-Label (Get-Ui) $Label) { return }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Timed out waiting for $Label"
}

function Wait-State([scriptblock]$Predicate, [int]$Seconds = 20) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        try {
            $state = (Invoke-Adb @('shell', 'cat', $statePath)) | ConvertFrom-Json
        } catch {
            Start-Sleep -Milliseconds 200
            continue
        }
        if (& $Predicate $state) { return $state }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "Timed out waiting for fixture state: $($state | ConvertTo-Json -Compress)"
}

function Start-Harness {
    $null = Invoke-Adb @('shell', 'rm', '-f', $statePath)
    $null = Invoke-Adb @('shell', 'am', 'start', '-W', '-f', '0x10008000', '-n', "$Package/com.learngraph.mobile.StabilityHarnessActivity")
    $null = Wait-State { param($s) $s.received -eq 0 -and $s.cancelled -eq 0 }
    Wait-Label '批量拍照'
}

function Open-Camera {
    Tap-Label '批量拍照'
    Wait-Label '已拍 0 / 10'
}

function Shoot([int]$Expected) {
    Tap-Label '拍照'
    Wait-Label "已拍 $Expected / 10"
}

function Save-Screenshot([string]$Name) {
    $null = Invoke-Adb @('shell', 'screencap', '-p', '/data/local/tmp/lg-v016-validation.png')
    $null = Invoke-Adb @('pull', '/data/local/tmp/lg-v016-validation.png', (Join-Path $OutputDirectory $Name))
}

$null = Invoke-Adb @('shell', 'pm', 'grant', $Package, 'android.permission.CAMERA')
$null = Invoke-Adb @('shell', 'pm', 'grant', $Package, 'android.permission.RECORD_AUDIO')
if (-not $ContinueCamera) { $null = Invoke-Adb @('shell', 'am', 'force-stop', $Package) }
if ($ZoomOnly) {
    $zoomPath = "/sdcard/Android/data/$Package/files/stability-tests/zoom-state.json"
    $null = Invoke-Adb @('shell', 'rm', '-f', $zoomPath)
    $null = Invoke-Adb @('shell', 'am', 'start', '-W', '-f', '0x10008000', '-n', "$Package/com.learngraph.mobile.StabilityHarnessActivity", '--ez', 'open_camera', 'true', '--ez', 'probe_zoom', 'true')
    $deadline = [DateTime]::UtcNow.AddSeconds(120)
    $zoom = $null
    do {
        try { $zoom = (Invoke-Adb @('shell', 'cat', $zoomPath)) | ConvertFrom-Json } catch { }
        if ($null -ne $zoom) { break }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($null -eq $zoom) { throw 'Timed out waiting for the native zoom probe.' }
    $zoom | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 (Join-Path $OutputDirectory 'zoom-state.json')
    if ($zoom.passed -ne $true) { throw "Zoom regression failed: $($zoom.error)" }
    Wait-Label '已拍 2 / 10'
    $zoomUi = Get-Ui
    $zoomUi.Save((Join-Path $OutputDirectory 'after-ui.xml'))
    function Bounds($Node) {
        if ($null -eq $Node) { throw 'Missing zoom layout element.' }
        return @([regex]::Matches($Node.bounds, '\d+') | ForEach-Object { [int]$_.Value })
    }
    $slider = Bounds (Find-Label $zoomUi '相机变焦')
    $reset = Bounds (Find-Label $zoomUi '恢复 1 倍')
    $preview = Bounds (Find-Label $zoomUi '相机取景')
    $ratioNode = @($zoomUi.SelectNodes('//*') | Where-Object { $_.'content-desc' -like '变焦 * 倍' }) | Select-Object -First 1
    $ratio = Bounds $ratioNode
    if ($ratio[0] -lt $preview[0] -or $ratio[2] -gt $preview[2] -or $reset[2] -gt $preview[2] -or
        $slider[1] -lt $preview[1] -or $slider[3] -gt $preview[3]) {
        throw 'Zoom controls overlap or extend outside the viewfinder.'
    }
    Save-Screenshot 'after.png'
    $zoom | ConvertTo-Json -Compress
    'ALL ZOOM REGRESSIONS PASSED: pinch, dial, focus, torch, reset, bounds, lens switch, two photos'
    return
}
if ($ContinueCamera) {
    Wait-Label '已拍 0 / 10'
} else {
    Start-Harness
    Open-Camera
}
if ($PreviewOnly) {
    Shoot 1
    Shoot 2
    Save-Screenshot $PreviewName
    'PREVIEW CAPTURED: two photos; camera remains open'
    return
}
foreach ($count in 1..3) { Shoot $count }
Save-Screenshot 'batch-three.png'
Tap-Label '删除照片 2'
Wait-Label '已拍 2 / 10'
Save-Screenshot 'batch-two.png'
$null = Invoke-Adb @('shell', 'am', 'send-trim-memory', $Package, 'RUNNING_CRITICAL')
Wait-Label '已拍 2 / 10'
Tap-Label '完成 (2)'
$state = Wait-State { param($s) $s.received -eq 2 }
if ($state.maxInFlight -ne 1 -or $state.invalidImages -ne 0 -or $state.maxDataLength -gt 1333360) { throw 'Invalid or concurrent image delivery.' }
'PASS: continuous capture, delete, memory trim, bounded serial delivery'

Open-Camera
Tap-Label '取消拍照'
$null = Wait-State { param($s) $s.cancelled -eq 1 }
'PASS: cancellation completes the original page callback'

Tap-Label '文件输入拍照'
Wait-Label '已拍 0 / 10'
Shoot 1
Shoot 2
Tap-Label '完成 (2)'
$null = Wait-State { param($s) $s.selectedFiles -eq 2 }
'PASS: native file-selection callback receives both photo URIs'

Open-Camera
foreach ($count in 1..10) { Shoot $count }
$shutter = Find-Label (Get-Ui) '拍照'
if ($shutter.enabled -ne 'false') { throw 'Batch limit did not disable the shutter.' }
Save-Screenshot 'batch-limit.png'
Tap-Label '完成 (10)'
$null = Wait-State { param($s) $s.received -eq 12 -and $s.maxInFlight -eq 1 }
'PASS: ten-photo limit and sequential bridge delivery'

Tap-Label '麦克风测试'
$state = Wait-State { param($s) if ($s.microphoneError) { throw $s.microphoneError }; $s.microphones -eq 20 } 40
if ($state.liveTracks -ne 0) { throw 'Microphone tracks were not released.' }
'PASS: microphone opens and releases twenty times'

Tap-Label '双向音频测试'
$state = Wait-State { param($s) if ($s.duplexError) { throw $s.duplexError }; $s.duplexDone -eq $true } 40
if (@($state.duplexBytes).Count -ne 2 -or @($state.duplexBytes | Where-Object { $_ -le 0 }).Count -gt 0) { throw 'Missing local bidirectional RTP audio.' }
'PASS: local full-duplex WebRTC carries audio in both directions for five seconds'
$state | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $OutputDirectory 'voice-state.json')

$null = Get-Ui
$null = Invoke-Adb @('shell', 'input', 'keyevent', '4')
Start-Harness
Open-Camera
Shoot 1
Tap-Label '完成 (1)'
$null = Wait-State { param($s) $s.received -eq 1 }
'PASS: camera registration survives replacing the owning activity'
Save-Screenshot 'fixture-final.png'
$null = Get-Ui
$null = Invoke-Adb @('shell', 'input', 'keyevent', '4')
'ALL DEVICE REGRESSIONS PASSED'
