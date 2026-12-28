@echo off
setlocal
cd /d "%~dp0.."
set "NODE_EXE=%CD%\runtime\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"
"%NODE_EXE%" scripts\service.mjs %*
if errorlevel 1 pause
