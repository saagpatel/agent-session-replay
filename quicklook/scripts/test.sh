#!/bin/bash
# Runs the Swift tests and fails when a test file did not take part.
# `swift test` alone is green when it ran no test at all. Usage: quicklook/scripts/test.sh [BUILD FOLDER]
set -euo pipefail
scratch=${1:-}
if [[ -n $scratch ]]; then
  mkdir -p "$scratch"
  scratch=$(cd "$scratch" && pwd)
fi
cd "$(dirname "$0")/.."
log=$(mktemp)
trap 'rm -f "$log"' EXIT

swift test ${scratch:+--scratch-path "$scratch"} 2>&1 | tee "$log"

shopt -s nullglob
files=(Tests/*/*Tests.swift)
if [[ ${#files[@]} -eq 0 ]]; then
  echo "No Swift test file was found, so nothing was checked." >&2
  exit 1
fi
for file in "${files[@]}"; do
  suite=$(basename "$file" .swift)
  # The line after a suite's own "passed" line says how many of its tests ran.
  if ! grep -A1 "Test Suite '$suite' passed" "$log" | grep -Eq 'Executed [1-9][0-9]* tests?'; then
    echo "No test of $file ran, so it checked nothing." >&2
    exit 1
  fi
done
echo "All ${#files[@]} Swift test files ran."
