@echo off
cd /d "%~dp0"
if not exist "dist\main\main\index.js" (
  call pnpm run build
  if errorlevel 1 exit /b 1
)
if not exist "dist\renderer\index.html" (
  call pnpm run build
  if errorlevel 1 exit /b 1
)
wscript "%~dp0launch-silent.vbs"
