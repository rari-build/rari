#!/usr/bin/env bash
set -euo pipefail

version=0.2.0-alpha.19

if [[ "$(uname -sm)" != "Linux x86_64" ]]; then
  echo "Anneal only runs on x86-64 Linux. CI checks the proofs." >&2
  exit 1
fi

proofs="$(cd "$(dirname "$0")" && pwd)"
tools="$proofs/../.build/anneal"

cargo +stable install --locked --root "$tools" "cargo-anneal@$version"
"$tools/bin/cargo-anneal" anneal setup </dev/null

for request in "$proofs"/*/request.json; do
  "$tools/bin/cargo-anneal" anneal verify --request "$request"
done
