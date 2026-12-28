@echo off
chcp 65001 >nul
setlocal
pushd "%~dp0"
title 闲鱼监测助手
set "NODE_EXE=%CD%\runtime\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"
"%NODE_EXE%" -e "let [a,b]=process.versions.node.split('.').map(Number);process.exit(a<22||(a===22&&b<16)?1:0)" >nul 2>nul
if errorlevel 1 (
  echo [错误] 需要 Node.js 22.16 或更新版本；正式 portable 包已自带运行环境。
  pause
  popd
  exit /b 1
)
if not exist "%CD%\node_modules\express\package.json" (
  echo [错误] 缺少依赖。开发环境请先运行 npm ci；正式版本请重新完整解压 portable 包。
  pause
  popd
  exit /b 1
)
"%NODE_EXE%" "%CD%\scripts\service.mjs" start --open
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" pause
popd
exit /b %EXIT_CODE%
