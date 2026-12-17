#!/bin/sh
# Writes Studio's runtime settings from the environment at container start, so one image serves
# every site: STUDIO_CANVAS_URL, STUDIO_THEME (JSON) and STUDIO_DEMO. None is secret; the file is served at
# /studio-config.json with no caching.
set -eu

json_string() {
  # Control characters dropped, backslashes and quotes escaped.
  printf '%s' "$1" | tr -d '\000-\037' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

# STUDIO_CONNECT_SRC goes into the Content-Security-Policy header: origins only, space separated.
case "${STUDIO_CONNECT_SRC:-}" in
  *[!A-Za-z0-9:/.*_\ -]*)
    echo "STUDIO_CONNECT_SRC may hold origins only (letters, digits, : / . * _ - and spaces)." >&2
    exit 1
    ;;
esac

dir=/tmp/overtcms-studio
mkdir -p "$dir"
printf '{"canvasUrl":"%s","theme":"%s","demo":"%s"}\n' \
  "$(json_string "${STUDIO_CANVAS_URL:-}")" \
  "$(json_string "${STUDIO_THEME:-}")" \
  "$(json_string "${STUDIO_DEMO:-}")" > "$dir/studio-config.json"
chmod 0644 "$dir/studio-config.json"
