@echo off
rem Chrome / Edge 在 Windows 上通过这个批处理拉起本机服务（Native Messaging）
rem 清单 lan_transfer.json 的 path 指向本文件；stdout 必须只输出帧数据，不能有多余内容
setlocal
set "HERE=%~dp0"

where node >nul 2>nul
if not errorlevel 1 (
  set "NODE=node"
) else if exist "%ProgramFiles%\nodejs\node.exe" (
  set "NODE=%ProgramFiles%\nodejs\node.exe"
) else if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" (
  set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
) else (
  exit /b 1
)

"%NODE%" "%HERE%host.js" %*
