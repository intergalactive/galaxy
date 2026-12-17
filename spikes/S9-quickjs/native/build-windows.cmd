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

rem Reuse /MT objects for both outputs so the static archive matches NativeAOT's CRT.
set "src=%~2"
cl /nologo /std:c11 /experimental:c11atomics /utf-8 /O2 /MT /DNDEBUG /D_GNU_SOURCE /DWIN32_LEAN_AND_MEAN /D_WIN32_WINNT=0x0601 /I"%src%" /c "%src%\quickjs.c" "%src%\dtoa.c" "%src%\libregexp.c" "%src%\libunicode.c" "%~dp0s9_quickjs_shim.c" || exit /b 1
set "objects=quickjs.obj dtoa.obj libregexp.obj libunicode.obj s9_quickjs_shim.obj"
lib /nologo /out:s9_quickjs.lib %objects% || exit /b 1
link /nologo /dll /out:s9_quickjs.dll /implib:s9_quickjs_import.lib %objects% kernel32.lib
exit /b %errorlevel%
