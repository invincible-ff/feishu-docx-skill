@echo off
setlocal
rem feishu.cmd - launcher that finds node.exe bundled with DeepSeek Harness
rem Usage (in this folder):
rem   feishu.cmd auth
rem   feishu.cmd probe
rem   feishu.cmd diag
rem   feishu.cmd status
rem   feishu.cmd list
rem   feishu.cmd index
rem   feishu.cmd export ^<docToken^>

set "NODE_EXE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"

if not exist "%NODE_EXE%" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not exist "%NODE_EXE%" for %%I in (node.exe) do set "NODE_EXE=%%~$PATH:I"

if not exist "%NODE_EXE%" (
    echo.
    echo [ERROR] node.exe not found.
    echo Open DeepSeek Harness once so it prepares its runtime, then retry.
    echo.
    echo Or run it directly:
    echo   "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" "%~dp0src\cli.mjs" auth
    echo.
    exit /b 9009
)

"%NODE_EXE%" "%~dp0src\cli.mjs" %*
exit /b %errorlevel%
