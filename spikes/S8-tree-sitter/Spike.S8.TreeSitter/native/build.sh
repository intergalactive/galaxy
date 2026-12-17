#!/bin/sh
set -eu
src=$(dirname "$0")
compile() {
    cc -std=c11 -O2 -fPIC -DNDEBUG -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE \
        -include "$src/allocations.h" -c "$@"
}

cc -std=c11 -O2 -fPIC -c "$src/allocations.c" -o allocations.o
compile -Icore/lib/include -Icore/lib/src core/lib/src/lib.c -o core.o
for lang in bash powershell; do
    for file in parser scanner; do
        compile -I"$lang/src" "$lang/src/$file.c" -o "$lang-$file.o"
    done
done

output=$1
set -- allocations.o core.o bash-parser.o bash-scanner.o powershell-parser.o powershell-scanner.o
case "$output" in
    *.a) ar rcs "$output" "$@" ;;
    *.dylib) cc -dynamiclib -install_name "@rpath/$output" -o "$output" "$@" ;;
    *.so) cc -shared -o "$output" "$@" ;;
esac
