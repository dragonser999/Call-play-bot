#!/usr/bin/env bash
# One-time setup for hosts without root (bot panels, containers).
# Installs a static ffmpeg/ffprobe into ./bin, installs npm packages and applies the patches.
set -e
cd "$(dirname "$0")"

CPU=$(uname -m)
case "$CPU" in
  x86_64|amd64)  FF=amd64; WR=x64 ;;
  aarch64|arm64) FF=arm64; WR=arm64 ;;
  *) echo "Unsupported CPU: $CPU"; exit 1 ;;
esac

if ldd --version 2>&1 | grep -qi musl; then
  echo "WARNING: musl libc (Alpine) detected. The call engine needs a Debian/Ubuntu based image."
fi

echo "Node: $(node -v)  CPU: $CPU"

mkdir -p bin
if [ ! -x bin/ffmpeg ] || [ ! -x bin/ffprobe ]; then
  echo "Downloading static ffmpeg ($FF)..."
  TMP=$(mktemp -d)
  curl -L -o "$TMP/ff.tar.xz" "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-$FF-static.tar.xz"
  tar -xJf "$TMP/ff.tar.xz" -C "$TMP"
  cp "$TMP"/ffmpeg-*-static/ffmpeg "$TMP"/ffmpeg-*-static/ffprobe bin/
  chmod +x bin/ffmpeg bin/ffprobe
  rm -rf "$TMP"
fi
./bin/ffmpeg -version | head -1

git config --global url."https://github.com/".insteadOf ssh://git@github.com/ 2>/dev/null || true
npm install

if ! ls node_modules/@roamhq 2>/dev/null | grep -q "wrtc-linux"; then
  echo "Installing wrtc binary for linux-$WR..."
  npm install --no-save "@roamhq/wrtc-linux-$WR@$(node -p "require('@roamhq/wrtc/package.json').version")"
fi

node fix-caller.mjs
echo "Setup finished. Start the bot with:  node index.js"
