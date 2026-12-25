#!/bin/zsh
# Command line build. Usage: scripts/build.sh WORKDIR
# It writes the Xcode project again (the same bytes each time); all other output goes under WORKDIR.
#   1. swift test (pictures go to WORKDIR/pics)
#   2. swift build -c release (the session-strip command line tool)
#   3. xcodebuild of SessionStrip.app with the Quick Look extension, signed ad hoc, with no permission
#      beyond the entitlement files (Xcode would add one that lets a debugger attach)
# It stops at the first step that fails and names its log.
set -eu
HERE=${0:A:h}/..
W=${${1:?usage: build.sh WORKDIR}:A}
mkdir -p "$W/pics"
cd "$HERE"

step() {
  local name=$1
  shift
  echo "== $name"
  "$@" > "$W/$name.log" 2>&1 || { echo "$name failed, see $W/$name.log" >&2; exit 1 }
}

export SESSION_STRIP_PICTURES="$W/pics"
step project python3 scripts/make_xcodeproj.py
step test swift test --scratch-path "$W/pkgbuild"
step release swift build -c release --scratch-path "$W/pkgbuild"
step app xcodebuild -project SessionStrip.xcodeproj -target SessionStrip -configuration Release \
  SYMROOT="$W/xcbuild" OBJROOT="$W/xcobj" CODE_SIGN_IDENTITY=- \
  CODE_SIGN_INJECT_BASE_ENTITLEMENTS=NO build
echo "built $W/xcbuild/Release/SessionStrip.app"
