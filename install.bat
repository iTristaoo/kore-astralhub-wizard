@echo off
REM ============================================================
REM AstralHub Bridge - instalador 1-clique
REM Mescla os providers "astralhub" (modelos individuais) e
REM "astralhub-combos" (combos em /combos/v1) no opencode.json com
REM tudo o que o AstralHub (http://127.0.0.1:4319) expoe.
REM
REM Companion do plugin https://github.com/iTristaoo/kore-astralhub-wizard
REM ============================================================

title AstralHub Bridge - Instalador

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"

echo.
pause
