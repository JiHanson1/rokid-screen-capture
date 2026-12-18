@echo off
chcp 936 >nul
title Rokid Screen Capture
cd /d "%~dp0"

rem ---------- 优先用打包好的 exe（不需要 Node.js） ----------
if exist "dist\RokidCapture.exe" (
  echo.
  echo   Rokid 画面采集台启动中...（打包版，浏览器会自动打开）
  echo.
  "dist\RokidCapture.exe"
  chcp 936 >nul
  echo.
  echo   已退出。如果浏览器没自动打开，手动访问 http://127.0.0.1:7788
  pause
  exit /b 0
)

rem ---------- 没有 exe：走源码模式，需要一个能用的 Node.js ----------
rem 系统 PATH 里的 nodejs 路径有时是坏的，所以额外探几个常见安装位置。
set "NODE_EXE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if not defined NODE_EXE if exist "C:\Program Files\nodejs\node.exe" set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not defined NODE_EXE if exist "C:\Program Files (x86)\nodejs\node.exe" set "NODE_EXE=C:\Program Files (x86)\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE (
  echo.
  echo   [!] 既没找到 Node.js，也没有打包好的 exe。
  echo.
  echo       最简单的办法：直接用打包版
  echo       ---------------------------------
  echo       把 dist\RokidCapture.exe 连同 bin 文件夹一起复制出来，
  echo       双击 RokidCapture.exe 就能用，不需要装 Node.js。
  echo.
  echo       或者装一下 Node.js： https://nodejs.org
  echo.
  pause
  exit /b 1
)

echo.
echo   Rokid 画面采集台启动中...（源码模式）
echo   node: %NODE_EXE%
echo.
"%NODE_EXE%" server.js

echo.
echo   服务已停止。
pause
