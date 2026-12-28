@echo off
setlocal
cd /d "%~dp0.."
if exist "runtime\node.exe" (
    "runtime\node.exe" "scripts\manual-login.mjs"
) else (
    node "scripts\manual-login.mjs"
)
if errorlevel 1 pause
