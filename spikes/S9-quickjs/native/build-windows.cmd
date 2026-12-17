@echo off
setlocal
set "arch=x64"
if "%~1"=="win-arm64" set "arch=arm64"
if /i "%VSCMD_ARG_TGT_ARCH%"=="%arch%" goto compile
for /f "usebackq delims=" %%v in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -property installationPath`) do set "vs=%%v"
if not defined vs exit /b 1
call "%vs%\Common7\Tools\VsDevCmd.bat" -no_logo -arch=%arch% || exit /b 1

:compile
set "src=%~2"
cl /nologo /std:c11 /experimental:c11atomics /utf-8 /O2 /MT /DNDEBUG /D_GNU_SOURCE /DWIN32_LEAN_AND_MEAN /D_WIN32_WINNT=0x0601 /I"%src%" /c "%src%\quickjs.c" "%src%\dtoa.c" "%src%\libregexp.c" "%src%\libunicode.c" "%~dp0s9_quickjs_shim.c" || exit /b 1
set "objects=quickjs.obj dtoa.obj libregexp.obj libunicode.obj s9_quickjs_shim.obj"
lib /nologo /out:s9_quickjs.lib %objects% || exit /b 1
link /nologo /dll /out:s9_quickjs.dll /implib:s9_quickjs_import.lib %objects% kernel32.lib
exit /b %errorlevel%
