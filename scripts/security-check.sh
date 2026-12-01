#!/bin/sh
# Offline security test suite: compiles the pure validators in src/lib with a
# temporary tsconfig workaround (relative ".ts" imports are rewritten for the
# standalone compile) and runs scripts/security-check.mjs with node:assert.
set -e
cd "$(dirname "$0")/.."

SRC=.security-tmp
OUT="$SRC/out"
rm -rf "$SRC"
mkdir -p "$OUT"

for f in net ratelimit paths crawlValidation admin images themeScript db auth; do
  sed 's/\.ts";/";/g' "src/lib/$f.ts" > "$SRC/$f.ts"
done

npx tsc "$SRC/net.ts" "$SRC/ratelimit.ts" "$SRC/paths.ts" "$SRC/crawlValidation.ts" \
  "$SRC/admin.ts" "$SRC/images.ts" "$SRC/themeScript.ts" \
  --outDir "$OUT" --module commonjs --target es2022 --skipLibCheck \
  --esModuleInterop --moduleResolution node

node scripts/security-check.mjs "$PWD/$OUT"
rm -rf "$SRC"
