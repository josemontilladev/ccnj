@echo off
title Empaquetar Membresia CFNJ (programa de Windows)
echo ============================================================
echo   Genera el programa de escritorio (Electron) con la version
echo   actual de la app: instalador y version portable (.exe).
echo   Requiere Node.js e internet la primera vez.
echo ============================================================
echo.
cd /d "%~dp0electron"

where npm >nul 2>nul
if errorlevel 1 (
  echo No se encontro Node.js. Instalalo desde https://nodejs.org y vuelve a ejecutar.
  pause
  exit /b 1
)

echo [1/2] Instalando herramientas (solo la primera vez)...
call npm install
if errorlevel 1 ( echo Fallo npm install & pause & exit /b 1 )

echo [2/2] Preparando la app y generando los ejecutables...
call npm run dist
if errorlevel 1 ( echo Fallo la generacion & pause & exit /b 1 )

echo.
echo LISTO. En la carpeta electron\dist estan:
echo   - Membresia-CFNJ-instalador.exe  (instala y crea acceso directo)
echo   - Membresia-CFNJ-portable.exe    (se abre sin instalar)
start "" "%~dp0electron\dist"
pause
