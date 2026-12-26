@echo off
chcp 936 >nul
title Rokid 画面采集台（浏览器版）
cd /d "%~dp0"

rem 浏览器版：只有一个 exe + bin 文件夹，不需要 Node.js、不需要 Electron。
rem 双击后它会自己起一个本地服务，然后打开你的默认浏览器。

echo.
echo   Rokid 画面采集台（浏览器版）
echo   ----------------------------------------
echo   启动中，稍等两秒，浏览器会自动打开...
echo   如果没打开，手动访问 http://127.0.0.1:7788
echo.
echo   关闭这个窗口 = 停止服务。要停止请按 Ctrl+C 或直接关窗。
echo.

if not exist "RokidCapture.exe" (
  echo   [!] 没找到 RokidCapture.exe
  echo       请确认你是在解压后的文件夹里运行这个脚本。
  echo.
  pause
  exit /b 1
)

if not exist "bin\adb.exe" (
  echo   [!] 警告：bin\adb.exe 不见了
  echo       程序仍能启动，但连不上眼镜。请重新解压完整压缩包。
  echo.
)

"RokidCapture.exe"

echo.
echo   服务已停止。
pause
