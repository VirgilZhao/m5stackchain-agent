#!/bin/bash
# 编译并打包成 macapp/build/StackChan Agent.app（本机自用：ad-hoc 签名，不公证、不分发）。
# 用法：./build.sh [debug|release]   默认 release
# 环境变量 STACKCHAN_APP_OUT 可以把 .app 放到别的目录（build/ 里那份正在运行、不想动它时用）。
set -euo pipefail

cd "$(dirname "$0")"
CONFIG="${1:-release}"
OUT="${STACKCHAN_APP_OUT:-build}"
APP="$OUT/StackChan Agent.app"

swift build -c "$CONFIG"
BIN="$(swift build -c "$CONFIG" --show-bin-path)/StackChanAgent"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/StackChanAgent"
cp Resources/Info.plist "$APP/Contents/Info.plist"
printf 'APPL????' > "$APP/Contents/PkgInfo"

# 应用图标：由程序自己画出各尺寸的 PNG，再用 iconutil 打成 .icns。
ICONSET="$OUT/AppIcon.iconset"
rm -rf "$ICONSET"
"$BIN" --make-iconset "$ICONSET"
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"
rm -rf "$ICONSET"

# ad-hoc 签名：没有开发者证书也能在本机运行，SMAppService 也要求包有签名。
codesign --force --sign - "$APP"
codesign --verify --strict "$APP"

case "$APP" in /*) FULL="$APP" ;; *) FULL="$(pwd)/$APP" ;; esac
echo "已生成：$FULL"
echo "运行：open \"$FULL\"    安装：cp -R \"$FULL\" ~/Applications/"
