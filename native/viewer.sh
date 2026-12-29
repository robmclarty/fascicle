#!/bin/bash
set -euo pipefail

if [[ $# -gt 1 || ${1:-} == --help ]]; then
  echo 'Usage: pnpm viewer:native [path | --build | --test]'
  [[ $# -le 1 ]]
  exit
fi

root=$(cd "$(dirname "$0")" && pwd)
if [[ ${1:-} == --test ]]; then
  # The standalone command line tools can build the app but may lack Swift Testing.
  if [[ -z ${DEVELOPER_DIR:-} && $(xcode-select -p) == /Library/Developer/CommandLineTools && -d /Applications/Xcode.app ]]; then
    export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
  fi
  exec swift test --package-path "$root"
fi

app="$root/.build/Fascicle Viewer.app"
swift build --package-path "$root" -c release
bin=$(swift build --package-path "$root" -c release --show-bin-path)
mkdir -p "$app/Contents/MacOS"
cp "$root/Info.plist" "$app/Contents/"
version=$(plutil -extract version raw "$root/../package.json")
plutil -insert CFBundleShortVersionString -string "$version" "$app/Contents/Info.plist"
install -m 755 "$bin/FascicleViewer" "$app/Contents/MacOS/"
codesign --force --sign - "$app"

case "${1:-}" in
  --build) echo "$app" ;;
  '') open -n "$app" ;;
  /*) open -n "$app" --args "$1" ;;
  *) open -n "$app" --args "$PWD/$1" ;;
esac
