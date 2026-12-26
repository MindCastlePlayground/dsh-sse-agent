@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "runner="
if defined DSH_SSE_NODE goto override
set "candidate=%~dp0scripts\node-win-x64\node.exe"
if exist "%candidate%" goto bundled
set "candidate=%DSH_NODE_EXECUTABLE%"
call :probe
if defined runner goto run
set "candidate=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
call :probe
if defined runner goto run
set "candidate=%ProgramFiles%\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
call :probe
if defined runner goto run
set "homeDir=%DSH_HOME%"
if not defined homeDir set "homeDir=%USERPROFILE%\.dsh"
set "candidate=%homeDir%\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
call :probe
if defined runner goto run
for %%I in (node.exe) do set "candidate=%%~$PATH:I"
call :probe
if defined runner goto run
echo No compatible runtime found. Extract dsh-sse-connect-win-x64.zip for offline use. 1>&2
goto failed

:override
set "candidate=%DSH_SSE_NODE%"
call :probe
if defined runner goto run
echo Invalid DSH_SSE_NODE. Set it to the absolute path to node.exe version 22 or later. 1>&2
goto failed

:bundled
call :probe
if defined runner goto run
echo Unable to run the bundled node.exe. Extract the complete Windows x64 ZIP again. 1>&2
goto failed

:probe
if not defined candidate exit /b 0
if not "%candidate:~1,2%"==":\" if not "%candidate:~0,2%"=="\\" exit /b 0
if /i not "%candidate:~-8%"=="node.exe" exit /b 0
if not exist "%candidate%" exit /b 0
"%candidate%" -e "process.exit(parseInt(process.versions.node, 10) >= 22 ? 0 : 1)" >nul 2>&1
if not errorlevel 1 set "runner=%candidate%"
exit /b 0

:failed
if not defined CI if not defined DSH_SSE_NO_PAUSE if "%~1"=="" pause
exit /b 2

:run
"%runner%" "%~dp0scripts\start.mjs" %*
set "code=%errorlevel%"
if not defined CI if not defined DSH_SSE_NO_PAUSE if not "%code%"=="0" if "%~1"=="" pause
exit /b %code%
