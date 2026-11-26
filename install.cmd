@echo off
setlocal
chcp 65001 >nul
title Kupa CN Toolkit Installer
echo Installing Kupa CN Toolkit from https://raw.githubusercontent.com/kupakupar/kupa-cn-toolkit/main/ ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/kupakupar/kupa-cn-toolkit/main/install.ps1 | iex"
set EXIT_CODE=%ERRORLEVEL%
echo.
if %EXIT_CODE% EQU 0 (
  echo Installation finished.
) else (
  echo Installation failed with code %EXIT_CODE%.
)
pause
exit /b %EXIT_CODE%
