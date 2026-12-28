@echo off
chcp 65001 >nul
setlocal
pushd "%~dp0.."
if exist "runtime\node.exe" (
    "runtime\node.exe" "scripts\manual-login.mjs"
) else (
    node "scripts\manual-login.mjs"
)
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" pause
popd
exit /b %EXIT_CODE%
