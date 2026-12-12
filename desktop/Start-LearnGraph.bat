@echo off
setlocal
if not exist "%~dp0learngraph.portable" goto incomplete
if exist "%~dp0learngraph.portable\" goto incomplete
if not exist "%~dp0learngraph.exe" goto incomplete
start "" /D "%~dp0." "%~dp0learngraph.exe"
exit /b %errorlevel%
:incomplete
echo Extract the entire LearnGraph portable ZIP before starting.
pause
exit /b 1
