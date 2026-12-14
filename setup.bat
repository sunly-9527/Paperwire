@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 局域网传输 · 安装并启动

where node >nul 2>nul
if errorlevel 1 (
  if exist "%ProgramFiles%\nodejs\node.exe" (
    set "PATH=%ProgramFiles%\nodejs;%PATH%"
  ) else if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" (
    set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"
  ) else (
    echo 没找到 Node.js，先装一个再回来双击：https://nodejs.org
    echo.
    pause
    exit /b 1
  )
)

node "%~dp0setup.js" %*
echo.
pause
