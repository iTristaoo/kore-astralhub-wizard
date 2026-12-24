@echo off
REM ============================================================
REM  AstralHub Bridge - instalador do watcher
REM  Copia o watcher pra AppData, cria atalho no Startup do Windows,
REM  e inicia agora mesmo em background (janela invisivel).
REM
REM  A partir desse momento, qualquer mudanca no AstralHub
REM  (nova conta, novos modelos ou combos) atualiza o opencode.json
REM  automaticamente a cada 20 segundos, sem voce fazer nada.
REM ============================================================

setlocal
title AstralHub Bridge - Instalador do Watcher

set "TARGET_DIR=%LOCALAPPDATA%\AstralHubWatcher"
set "WATCHER_PS1=%TARGET_DIR%\astral-watcher.ps1"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "STARTUP_LINK=%STARTUP_DIR%\AstralHubWatcher.lnk"

echo.
echo ===============================================
echo   AstralHub Bridge - Watcher Install
echo ===============================================
echo.
echo [1/4] Criando pasta em %TARGET_DIR%
if not exist "%TARGET_DIR%" mkdir "%TARGET_DIR%"
if not exist "%TARGET_DIR%" (
    echo       ERRO: nao consegui criar a pasta.
    pause
    exit /b 1
)
echo       OK.

echo.
echo [2/4] Copiando astral-watcher.ps1
copy /Y "%~dp0astral-watcher.ps1" "%WATCHER_PS1%" >nul
if not exist "%WATCHER_PS1%" (
    echo       ERRO: nao achei astral-watcher.ps1 do lado do install-watcher.bat.
    echo       Baixe os dois juntos do GitHub.
    pause
    exit /b 1
)
echo       OK.

echo.
echo [3/4] Criando atalho no Startup do Windows
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s = New-Object -ComObject WScript.Shell; $l = $s.CreateShortcut('%STARTUP_LINK%'); $l.TargetPath = 'powershell.exe'; $l.Arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \"%WATCHER_PS1%\"'; $l.WorkingDirectory = '%TARGET_DIR%'; $l.IconLocation = 'powershell.exe,0'; $l.WindowStyle = 7; $l.Description = 'AstralHub Watcher - sincroniza modelos do AstralHub com o opencode.json'; $l.Save()"
if not exist "%STARTUP_LINK%" (
    echo       ERRO: nao consegui criar o atalho no Startup.
    pause
    exit /b 1
)
echo       OK - vai rodar a cada boot do Windows.

echo.
echo [4/4] Iniciando o watcher agora mesmo (em background)
REM Verifica se ja tem um rodando; se tiver, mata ele antes.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter 'Name = ''powershell.exe''' | Where-Object { $_.CommandLine -like '*astral-watcher.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
start "" /B powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "%WATCHER_PS1%"
echo       OK - watcher rodando em background.

echo.
echo ===============================================
echo   Instalado!
echo ===============================================
echo.
echo Agora e automatico:
echo   - Toda vez que voce adicionar/remover conta no AstralHub,
echo     o opencode.json e atualizado em ate 20 segundos.
echo   - Nao precisa rodar nenhum script de novo.
echo   - Log em: %USERPROFILE%\.config\opencode\astral-watcher.log
echo.
echo Pra desinstalar: rode uninstall-watcher.bat
echo.
pause
endlocal
