@echo off
chcp 65001 >nul
title Tiezi Build
cd /d "%~dp0"
echo Starting build script...
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build.ps1"
echo.
echo ============================================================
echo  Build script finished. Any red text above is the error.
echo  Error log: build-error.log (next to this file)
echo ============================================================
pause
