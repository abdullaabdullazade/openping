#!/usr/bin/env bash
# Makes release/openping.iso: a disc with everything a server without internet
# needs, and send-to-server.bat to install it from Windows.
#   deploy/package.sh [--no-build]
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${1:-}" != --no-build ]; then
  docker build -t openping-server:latest server
  docker build --network host -t openping-web:latest -f deploy/web.Dockerfile .
fi
others=(postgres:17-alpine livekit/livekit-server:latest caddy:2-alpine)
for i in "${others[@]}"; do docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i"; done
mkdir -p release
work=$(mktemp -d -p release)
trap 'rm -rf "$work"' EXIT
mkdir "$work/disc" "$work/files"
echo "Packing, this takes about a minute."
docker save -o "$work/files/images.tar" openping-server:latest openping-web:latest "${others[@]}"
cp deploy/{compose.yaml,Caddyfile,backup.sh,manage.sh} LICENSE "$work/files/"
cp docs/OPERATIONS.md "$work/files/"
tar -C "$work/files" --owner=0 --group=0 --mode=u=rwX,go=rX -cf - . | gzip -1 > "$work/disc/openping.tar.gz"
# Windows wants its own line ends
for f in send-to-server.bat OXU.txt; do sed 's/\r*$/\r/' "deploy/$f" > "$work/disc/$f"; done
chmod 644 "$work"/disc/*
xorriso -as mkisofs -quiet -J -r -V OPENPING -o "$work/openping.iso" "$work/disc"
mv "$work/openping.iso" release/openping.iso
echo "Ready: $PWD/release/openping.iso ($(du -h release/openping.iso | cut -f1))"
