#!/bin/sh
# Builds rf2hook as a proxy of steam_api64.dll (mingw-w64). Usage: sh headless/build.sh [output_folder]
set -eu
cd "$(dirname "$0")"
OUT="${1:-build}"
mkdir -p "$OUT"
{
  echo "LIBRARY steam_api64.dll"
  echo "EXPORTS"
  while IFS= read -r n; do [ -n "$n" ] && echo "  $n=steam_api64_rf2o.$n"; done < steam_api64.exports
} > "$OUT/steam_api64.def"
x86_64-w64-mingw32-gcc -O2 -Wall -Wextra -shared -s -static-libgcc \
  -o "$OUT/steam_api64.dll" rf2hook.c alloc_prof.c ctl.c "$OUT/steam_api64.def" -lws2_32
ls -la "$OUT/steam_api64.dll"
