@echo off
chcp 65001 >nul
setlocal
pushd "%~dp0.."
set "TEST_MODE=true"
set "PRODUCTION_MODE=false"
set "TEST_FIXTURE_PATH="
set "XIANYU_MONITOR_DATA_DIR=%LOCALAPPDATA%\XianyuMonitor-Test"
set "PORT=3100"
if exist "runtime\node.exe" (
    "runtime\node.exe" "scripts\service.mjs" start --open
) else (
    node "scripts\service.mjs" start --open
)
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" pause
popd
exit /b %EXIT_CODE%
