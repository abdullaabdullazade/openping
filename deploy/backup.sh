#!/bin/sh
# Every night: the database into /backups/openping-<date>.dump (the newest KEEP
# stay) and new uploaded files into /backups/files. "now" makes one right away.
set -u
umask 077
: "${HOUR:=2}" "${KEEP:=14}"
cd /backups || exit 1

run() { # name of the dump
  # reading the contents proves that the file is complete before it gets its name
  if ! pg_dump -Fc -f "$1.part" || ! pg_restore -l "$1.part" >/dev/null; then
    rm -f "$1.part"
    echo "The backup failed." >&2
    return 1
  fi
  mv "$1.part" "$1"
  # uploaded files never change, so each is copied once
  mkdir -p files
  for f in /uploads/*; do
    to="files/${f##*/}"
    [ -f "$f" ] && [ ! -e "$to" ] || continue
    cp -p "$f" files/.part && mv files/.part "$to" || return 1
  done
  echo "backups/$1"
}

if [ "${1:-}" = now ]; then
  run "by-hand-$(date +%Y%m%d-%H%M%S).dump"
  exit
fi
trap 'exit 0' TERM INT
while :; do
  file="openping-$(date +%Y%m%d).dump"
  if [ "$(date +%-H)" -ge "$HOUR" ] && [ ! -e "$file" ]; then
    if run "$file"; then
      ls -1 openping-*.dump | sort -r | tail -n +$((KEEP + 1)) | while read -r old; do rm -f -- "$old"; done
    else
      sleep 1500 & wait $!
    fi
  fi
  sleep 300 & wait $!
done
