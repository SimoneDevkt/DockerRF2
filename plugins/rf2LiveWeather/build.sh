#!/bin/sh
# Builds rf2LiveWeather.dll and the test harness with mingw-w64, after running the unit tests of the
# platform-independent code with the host compiler. Usage: sh build.sh [output_folder]
#   CC     host C compiler for the unit tests (default cc)
#   WINCC  Windows x64 C compiler (default x86_64-w64-mingw32-gcc)
set -eu
cd "$(dirname "$0")"
OUT="${1:-build}"
CC="${CC:-cc}"
WINCC="${WINCC:-x86_64-w64-mingw32-gcc}"
mkdir -p "$OUT"

"$CC" -std=c11 -O2 -Wall -Wextra -Werror -Isrc -o "$OUT/test_core" tests/test_core.c src/lw_core.c -lm
"$OUT/test_core"

# A truncated path only makes a file open fail: no need for a check after every snprintf.
FLAGS="-std=gnu11 -O2 -Wall -Wextra -Werror -Wno-format-truncation -static-libgcc"
"$WINCC" $FLAGS -shared -s -o "$OUT/rf2LiveWeather.dll" src/plugin.c src/lw_core.c -lwinhttp
"$WINCC" $FLAGS -o "$OUT/harness.exe" tests/harness.c
cp rf2LiveWeather.ini rF2GeoData.xml "$OUT/"
ls -la "$OUT/rf2LiveWeather.dll"
