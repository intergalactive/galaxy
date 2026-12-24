@echo off
setlocal
set "arch=x64"
set "component=Microsoft.VisualStudio.Component.VC.Tools.x86.x64"
if "%~1"=="win-arm64" (
    set "arch=arm64"
    set "component=Microsoft.VisualStudio.Component.VC.Tools.ARM64"
)
set "vswhere=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%vswhere%" set "vswhere=%ProgramFiles%\Microsoft Visual Studio\Installer\vswhere.exe"
set "vs="
for /f "usebackq delims=" %%v in (`"%vswhere%" -latest -prerelease -products * -requires %component% -property installationPath`) do set "vs=%%v"
if not defined vs exit /b 1

set "host_arch=x64"
if "%arch%"=="arm64" (
    for /d %%v in ("%vs%\VC\Tools\MSVC\*") do if exist "%%~fv\bin\Hostarm64\arm64\cl.exe" set "host_arch=arm64"
)
set "VSCMD_START_DIR=%CD%"
call "%vs%\Common7\Tools\VsDevCmd.bat" -no_logo -host_arch=%host_arch% -arch=%arch% || exit /b 1

set "src=%~2"
cl /nologo /std:c11 /utf-8 /O2 /MT /DNDEBUG /I"%src%" /c "%src%\libregexp.c" "%src%\libunicode.c" "%~dp0regex.c" || exit /b 1
if "%~x3"==".lib" (
    lib /nologo /out:%~3 libregexp.obj libunicode.obj regex.obj
) else (
    link /nologo /dll /out:%~3 /implib:galaxy_ecma_regex_import.lib libregexp.obj libunicode.obj regex.obj
)
exit /b %errorlevel%
