@echo off
chcp 65001 >nul
setlocal
pushd "%~dp0.."
set "NODE_EXE=%CD%\runtime\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"
"%NODE_EXE%" scripts\service.mjs %*
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" pause
popd
exit /b %EXIT_CODE%
