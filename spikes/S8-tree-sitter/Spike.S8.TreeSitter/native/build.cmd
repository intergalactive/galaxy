@echo off
setlocal
set "arch=x64"
set "component=Microsoft.VisualStudio.Component.VC.Tools.x86.x64"
if "%~2"=="win-arm64" (
    set "arch=arm64"
    set "component=Microsoft.VisualStudio.Component.VC.Tools.ARM64"
)
set "vs="
for /f "usebackq tokens=*" %%v in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -prerelease -products * -requires %component% -property installationPath`) do set "vs=%%v"
if not defined vs (
    echo No Visual Studio installation provides %component%. 1>&2
    exit /b 1
)
call "%vs%\VC\Auxiliary\Build\vcvarsall.bat" %arch% || exit /b 1
set "flags=/nologo /std:c11 /utf-8 /O2 /DNDEBUG /D_CRT_SECURE_NO_WARNINGS /c"
if "%~x1"==".lib" (
    set "flags=%flags% /MT /DTREE_SITTER_HIDE_SYMBOLS"
) else (
    set "flags=%flags% /MD"
)
cl %flags% "%~dp0allocations.c" /Foallocations.obj || exit /b 1
cl %flags% /FI"%~dp0allocations.h" /Icore\lib\include /Icore\lib\src core\lib\src\lib.c /Focore.obj || exit /b 1
for %%l in (bash powershell) do (
    for %%f in (parser scanner) do (
        cl %flags% /FI"%~dp0allocations.h" /I%%l\src %%l\src\%%f.c /Fo%%l-%%f.obj || exit /b 1
    )
)
set "objects=allocations.obj core.obj bash-parser.obj bash-scanner.obj powershell-parser.obj powershell-scanner.obj"
if "%~x1"==".lib" (
    lib /nologo /out:%1 %objects%
) else (
    link /nologo /dll /def:core\lib\src\tree_sitter.def /export:s8_live_blocks /out:%1 %objects%
)
exit /b %errorlevel%
