#!/bin/bash
# Builds GeoVoice.app and puts it into /Applications. The Command Line Tools are enough: no Xcode, no developer account.
set -euo pipefail
cd "$(dirname "$0")"
[ ! -f ../private/settings ] || . ../private/settings
APP=build/GeoVoice.app
if pgrep -xq GeoVoice; then
  echo "GeoVoice 正在运行。先退出它，再运行一次这个脚本" >&2
  exit 1
fi
rm -rf build/GeoVoice.app
mkdir -p "$APP"/Contents/{MacOS,Resources}
swiftc -swift-version 6 -default-isolation MainActor -target "$(uname -m)-apple-macos14.0" -O -o "$APP/Contents/MacOS/GeoVoice" Sources/*.swift
cp AppIcon.icns "$APP/Contents/Resources/"
cp Info.plist "$APP/Contents/"
# The address it begins with. The owner can change it in the app, and without one the app asks for it.
[ -z "${CB_PUBLIC_IP:-}" ] || plutil -insert GeoVoiceServer -string "https://$CB_PUBLIC_IP" "$APP/Contents/Info.plist"
# There is no certificate. macOS then knows a program by its exact contents, and after each build it would ask for the microphone again.
# With this it goes by the name.
codesign --force --sign - --requirements '=designated => identifier "dev.geovoice.mac"' "$APP"

rm -rf /Applications/GeoVoice.app
ditto "$APP" /Applications/GeoVoice.app
echo "已经装到“应用程序”里：/Applications/GeoVoice.app"
