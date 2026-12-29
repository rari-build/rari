#!/usr/bin/env bash
set -euo pipefail

version=1.7.4
sha256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88

models="$(cd "$(dirname "$0")" && pwd)"
tools="$models/../../.build/tla"
jar="$tools/tla2tools-$version.jar"

verify_jar() {
  echo "$sha256  $1" | shasum -a 256 -c - >/dev/null
}

if [[ ! -f "$jar" ]]; then
  mkdir -p "$tools"
  curl -sSfL --retry 3 -o "$jar.part" \
    "https://github.com/tlaplus/tlaplus/releases/download/v$version/tla2tools.jar"
  verify_jar "$jar.part"
  mv "$jar.part" "$jar"
fi
verify_jar "$jar"

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

check() {
  local config="$1" module="$2" status=0
  local log="$scratch/$config.log"
  java -XX:+UseParallelGC "-Xmx${TLC_HEAP:-2g}" -cp "$jar" tlc2.TLC \
    -workers "${TLC_WORKERS:-auto}" -metadir "$scratch/$config" \
    -config "$config.cfg" "$module.tla" >"$log" 2>&1 || status=$?
  rm -rf "${scratch:?}/$config"

  if [[ "$status" != 0 ]]; then
    cat "$log"
    echo "FAIL $config: TLC exited $status"
    return 1
  fi
  echo "ok   $config: $(grep 'distinct states found' "$log" | tail -1)"
}

cd "$models/use-cache"
failed=0
for config in in-memory-*.cfg; do
  check "${config%.cfg}" UseCacheInMemory || failed=1
done
for config in remote-*.cfg; do
  check "${config%.cfg}" UseCacheRemote || failed=1
done
exit "$failed"
