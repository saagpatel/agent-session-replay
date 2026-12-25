#!/bin/zsh
# Reproducible command line build. Usage: scripts/build.sh WORKDIR
# Everything it creates goes under WORKDIR. Heavy: run it through machine-room.
#   1. swift test (package tests, pictures go to WORKDIR/pics)
#   2. swift build -c release (the session-strip command line tool)
#   3. xcodebuild of SessionStrip.app with the Quick Look extension, signed ad hoc
set -u
W=${1:?usage: build.sh WORKDIR}
HERE=${0:A:h}/..
mkdir -p "$W/pics"
cd "$HERE" || exit 1
python3 scripts/make_xcodeproj.py > "$W/xcodeproj.log" 2>&1
echo "== swift test"
SESSION_STRIP_PICTURES="$W/pics" swift test --scratch-path "$W/pkgbuild" > "$W/test.log" 2>&1; echo "test exit $?"
echo "== swift build release"
swift build -c release --scratch-path "$W/pkgbuild" > "$W/release.log" 2>&1; echo "release exit $?"
echo "== xcodebuild"
xcodebuild -project SessionStrip.xcodeproj -target SessionStrip -configuration Release \
  SYMROOT="$W/xcbuild" OBJROOT="$W/xcobj" CODE_SIGN_IDENTITY=- build > "$W/xcodebuild.log" 2>&1; echo "xcodebuild exit $?"
