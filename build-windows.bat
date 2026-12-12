@echo off
setlocal
where pwsh.exe >nul 2>nul
if errorlevel 1 (
    echo PowerShell 7 ^(pwsh^) is required.
    pause
    exit /b 1
)
pwsh.exe -NoProfile -File "%~dp0desktop\build-installer.ps1" -Interactive
set "BUILD_EXIT=%ERRORLEVEL%"
pause
exit /b %BUILD_EXIT%
