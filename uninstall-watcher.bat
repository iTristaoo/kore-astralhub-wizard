@echo off
REM ============================================================
REM  AstralHub Bridge - desinstalador do watcher + proxy local
REM  Para o watcher e o proxy da aba Contas, remove os atalhos do
REM  Startup e apaga a pasta. (O opencode.json que o watcher gravou
REM  NAO e removido.)
REM ============================================================

setlocal
title AstralHub Bridge - Uninstall Watcher

set "TARGET_DIR=%LOCALAPPDATA%\AstralHubWatcher"
set "WATCHER_LINK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\AstralHubWatcher.lnk"
set "PROXY_LINK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\AstralHubAdminProxy.lnk"

echo.
echo ===============================================
echo   AstralHub Bridge - Watcher Uninstall
echo ===============================================
echo.
echo [1/4] Parando o watcher e o proxy local da aba Contas...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter 'Name = ''powershell.exe''' | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*%TARGET_DIR%*astral-watcher.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter 'Name = ''powershell.exe''' | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*%TARGET_DIR%*astral-admin-proxy.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo       OK.

echo.
echo [2/4] Removendo atalhos do Startup
if exist "%WATCHER_LINK%" (
    del /F /Q "%WATCHER_LINK%"
    echo       OK - AstralHubWatcher.lnk removido.
) else (
    echo       AstralHubWatcher.lnk ja nao existia.
)
if exist "%PROXY_LINK%" (
    del /F /Q "%PROXY_LINK%"
    echo       OK - AstralHubAdminProxy.lnk removido.
) else (
    echo       AstralHubAdminProxy.lnk ja nao existia.
)

echo.
echo [3/4] Apagando pasta %TARGET_DIR%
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
echo ou editar manualmente. A aba Contas do plugin (proxy local
echo 127.0.0.1:41991) tambem para de responder ate voce rodar o
echo install.bat ou o install-watcher.bat outra vez.
echo.
pause
endlocal
