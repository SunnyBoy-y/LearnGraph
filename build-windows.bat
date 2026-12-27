@echo off
setlocal
set "PS_EXE="
where pwsh.exe >nul 2>nul
if not errorlevel 1 set "PS_EXE=pwsh.exe"
if not defined PS_EXE (
    where powershell.exe >nul 2>nul
    if not errorlevel 1 set "PS_EXE=powershell.exe"
)
if not defined PS_EXE (
    echo PowerShell ^(pwsh.exe or powershell.exe^) is required.
    pause
    exit /b 1
)
"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0desktop\build-installer.ps1" -Interactive %*
set "BUILD_EXIT=%ERRORLEVEL%"
pause
exit /b %BUILD_EXIT%
