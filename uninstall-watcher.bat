@echo off
REM ============================================================
REM  AstralHub Bridge - desinstalador do watcher
REM  Para o processo, remove o atalho do Startup e apaga a pasta.
REM  (O opencode.json que o watcher gravou NAO e removido.)
REM ============================================================

setlocal
title AstralHub Bridge - Uninstall Watcher

set "TARGET_DIR=%LOCALAPPDATA%\AstralHubWatcher"
set "STARTUP_LINK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\AstralHubWatcher.lnk"

echo.
echo ===============================================
echo   AstralHub Bridge - Watcher Uninstall
echo ===============================================
echo.
echo [1/3] Parando o watcher...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter 'Name = ''powershell.exe''' | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*astral-watcher.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo       OK.

echo.
echo [2/3] Removendo atalho do Startup
if exist "%STARTUP_LINK%" (
    del /F /Q "%STARTUP_LINK%"
    echo       OK.
) else (
    echo       ja nao existia.
)

echo.
echo [3/3] Apagando pasta %TARGET_DIR%
if exist "%TARGET_DIR%" (
    rmdir /S /Q "%TARGET_DIR%"
    echo       OK.
) else (
    echo       ja nao existia.
)

echo.
echo ===============================================
echo   Desinstalado.
echo ===============================================
echo.
echo O opencode.json nao foi modificado - os modelos que ja estao
echo la continuam funcionando ate voce rodar o install.bat de novo
echo ou editar manualmente.
echo.
pause
endlocal
