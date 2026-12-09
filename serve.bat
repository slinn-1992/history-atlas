@echo off
setlocal enabledelayedexpansion
REM History Atlas dev server. Double-click to launch.
REM Prefers Node + serve.js (which adds Met/Smithsonian API proxies).
REM Falls back to Python http.server with a warning (proxies WILL NOT WORK).

cd /d "%~dp0"
echo ============================================================
echo  History Atlas - local dev server
echo ============================================================
echo  Folder: %CD%
echo.

if not defined PORT set "PORT=8765"
set "URL=http://localhost:%PORT%/history-atlas.html"

REM ----- Prefer Node + serve.js (proxies for Met / Smithsonian work) -----
REM Node is often installed without being on PATH: fall back to the usual folder.
set "NODEBIN=node"
where node >nul 2>nul
if not %errorlevel%==0 if exist "%ProgramFiles%\nodejs\node.exe" set "NODEBIN=%ProgramFiles%\nodejs\node.exe"
"!NODEBIN!" --version >nul 2>nul
if %errorlevel%==0 (
    if exist "%~dp0serve.js" (
        echo Using: node serve.js  ^(with API proxies^)
        echo URL:   %URL%
        echo.
        echo Press Ctrl+C in this window to stop the server.
        echo ============================================================
        echo.
        "!NODEBIN!" serve.js
        goto :end
    )
)

REM ----- Python fallback: NO PROXIES, Met / Smithsonian fetches will fail -----
echo  WARNING: node + serve.js not available.
echo  Falling back to Python http.server.
echo  Met and Smithsonian fetches will fail because the API proxies
echo  only run inside serve.js. Install Node from https://nodejs.org/
echo  to get full functionality.
echo.

call :tryPython python3
if defined PYBIN goto :launchPy
call :tryPython py
if defined PYBIN goto :launchPy
call :tryPython python
if defined PYBIN goto :launchPy

echo.
echo  ERROR: Could not find Node OR Python.
echo.
echo  Fix one of these:
echo    1. Install Node.js from https://nodejs.org/   ^(recommended^)
echo    2. Install Python from https://www.python.org/downloads/
echo       ^(during install, check "Add python.exe to PATH"^)
echo.
goto :end

:launchPy
echo Using: %PYBIN% -m http.server  ^(NO API PROXIES^)
echo URL:   %URL%
echo.
echo Press Ctrl+C in this window to stop the server.
echo ============================================================
echo.
%PYBIN% -m http.server %PORT%
goto :end

:tryPython
set "_test="
for /f "tokens=*" %%v in ('%1 --version 2^>nul') do set "_test=%%v"
if not defined _test goto :eof
echo %_test% | findstr /b /c:"Python " >nul
if %errorlevel%==0 set "PYBIN=%1"
goto :eof

:end
echo.
echo ============================================================
echo  Server stopped.
echo ============================================================
pause
