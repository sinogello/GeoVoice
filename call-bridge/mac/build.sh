#!/bin/bash
# bash mac/build.sh       Builds GeoVoice.app and puts it into /Applications. The Command Line Tools are enough: no Xcode, no developer account.
# bash mac/build.sh zip   Builds the one to give away: for both kinds of chip and without the address of a server. It installs nothing.
set -euo pipefail
cd "$(dirname "$0")"
VERSION=$(plutil -extract CFBundleShortVersionString raw Info.plist)
case "${1:-}" in
  "")
    [ ! -f ../private/settings ] || . ../private/settings
    ZIP= APP=build/GeoVoice.app ADDRESS=${CB_PUBLIC_IP:+https://$CB_PUBLIC_IP}
    if pgrep -xq GeoVoice; then
      echo "GeoVoice 正在运行。先退出它，再运行一次这个脚本" >&2
      exit 1
    fi ;;
  zip) ZIP=build/GeoVoice-Mac-$VERSION.zip APP=build/zip/GeoVoice.app ADDRESS= ;;
  *) echo "用法：bash mac/build.sh 编译并安装，bash mac/build.sh zip 只做成可以发给别人的 zip" >&2; exit 2 ;;
esac

program() { swiftc -swift-version 6 -default-isolation MainActor -target "$1-apple-macos14.0" -O -o "$2" Sources/*.swift; }
rm -rf "$APP"
mkdir -p "$APP"/Contents/{MacOS,Resources}
if [ -z "$ZIP" ]; then
  program "$(uname -m)" "$APP/Contents/MacOS/GeoVoice"
else
  program arm64 build/arm64
  program x86_64 build/x86_64
  lipo -create build/arm64 build/x86_64 -output "$APP/Contents/MacOS/GeoVoice"
fi
cp AppIcon.icns "$APP/Contents/Resources/"
cp ../../LICENSE "$APP/Contents/Resources/LICENSE.txt"
cp Info.plist "$APP/Contents/"
# The address it begins with. The owner can change it in the app, and without one the app asks for it.
[ -z "$ADDRESS" ] || plutil -insert GeoVoiceServer -string "$ADDRESS" "$APP/Contents/Info.plist"
# There is no certificate. macOS then knows a program by its exact contents, and after each build it would ask for the microphone again.
# With this it goes by the name.
codesign --force --sign - --requirements '=designated => identifier "dev.geovoice.mac"' "$APP"

if [ -n "$ZIP" ]; then
  rm -f "$ZIP"
  ditto -c -k --norsrc --noextattr --noacl --keepParent "$APP" "$ZIP"
  echo "做好了，里面没有服务器地址：call-bridge/mac/$ZIP"
  exit
fi
rm -rf /Applications/GeoVoice.app
ditto "$APP" /Applications/GeoVoice.app
echo "已经装到“应用程序”里：/Applications/GeoVoice.app"
