@echo off
REM ============================================================
REM AstralHub Bridge - instalador 1-clique
REM Mescla "astralhub" como provider no opencode.json com todos
REM os modelos que o AstralHub (http://127.0.0.1:4319) expõe.
REM
REM Companion do plugin https://github.com/iTristaoo/kore-astralhub-wizard
REM ============================================================

title AstralHub Bridge - Instalador

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"

echo.
pause
