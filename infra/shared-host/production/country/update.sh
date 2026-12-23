#!/usr/bin/env bash
# Gets this month's country map for nginx and puts it in place. The old one stays when anything about the new one looks wrong.
#
#   sudo country/update.sh                       fetches the file from db-ip.com
#   sudo country/update.sh --from <file.csv.gz>  takes one that was fetched elsewhere
#
# The host is shared, so: the file is fetched and read in a sandbox without rights; every line is checked again here, before nginx
# sees it; a private nginx must load it within 100 MB and know some addresses (try.sh); then "nginx -t", and only then a reload.
# closari-country.timer runs it every month. It writes to /etc/nginx/closari/country and /etc/nginx/conf.d/closari-country.conf only.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=infra/shared-host/production/lib.sh
. "$HERE/../lib.sh"
from=
case ${1:-} in
  "") ;;
  --from)
    from=$(realpath "${2:?which file?}")
    [ -r "$from" ] || die "$from cannot be read"
    ;;
  *) die "usage: $(basename "$0") [--from <file.csv.gz>]" ;;
esac
need_root
CONF=/etc/nginx/conf.d/closari-country.conf
DIR=$NGX/country
new=
done_well=0
ended() {
  [ "$done_well" = 0 ] || return 0
  # Never the one that nginx is told to read.
  if [ -n "$new" ] && [ "$(readlink "$DIR/current" || true)" != "$(basename "$new")" ]; then
    case $new in "$DIR"/20*) rm -rf "$new" ;; esac
  fi
  say "STOP: the country map was not changed" >&2
  # The timer's failure would otherwise be seen by nobody. The address goes to curl on stdin, never as an argument.
  local url text="Closari: countryMapFailed. The monthly country map was not updated, and the old one is still used."
  url=$(env_value backup BACKUP_ALERT_WEBHOOK_URL 2>/dev/null) || url=
  if [ -n "$url" ] && [ -n "${CLOSARI_BY_TIMER:-}" ]; then
    printf 'url = "%s"\n' "$url" | curl -sS -o /dev/null -m 15 -K - -H 'content-type: application/json' \
      -d "{\"text\":\"$text\",\"content\":\"$text\"}" || true
  fi
}
trap ended EXIT

# The timer comes twice a month. The second time is for a month in which the earlier one failed; otherwise nothing is fetched again.
if [ -n "${CLOSARI_BY_TIMER:-}" ]; then
  case $(readlink "$DIR/current" || true) in
    "$(date -u +%Y%m)"*)
      done_well=1
      say "this month's map is in place: nothing to do"
      exit 0
      ;;
  esac
fi

step "Fetch and convert, without any rights"
install -d -m 755 "$DIR"
new=$DIR/$(date -u +%Y%m%dT%H%M%S)
mkdir -m 755 "$new"
box=(--quiet --wait --pipe --collect -p DynamicUser=yes -p MemoryMax=700M -p MemorySwapMax=0 -p RuntimeMaxSec=900 -p ProtectHome=yes
  -p PrivateDevices=yes -p CapabilityBoundingSet= -p "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX" -p ProtectProc=invisible
  -p "InaccessiblePaths=-$ENVS -/opt/closari -$MAIN/pgdata -/run/docker.sock" -p WorkingDirectory="$REPO"
  -E BUN_RUNTIME_TRANSPILER_CACHE_PATH=0)
if [ -n "$from" ]; then
  systemd-run "${box[@]}" "$BUN" --smol "$HERE/convert.ts" --stdin <"$from" >"$new/lines" || die "the file was not converted"
else
  systemd-run "${box[@]}" "$BUN" --smol "$HERE/convert.ts" </dev/null >"$new/lines" || die "the file was not fetched or not converted"
fi

step "Every line is an address range and two letters, and there are about as many as before"
[ -s "$new/lines" ] || die "there are no lines"
bad=$(LC_ALL=C grep -cvE '^([47] [0-9.]{7,15}-[0-9.]{7,15} [A-Z]{2}|6 [0-9.]{7,15}-[0-9.]{7,15} ([A-Z]{2}|[0-9a-f]{4}))$' "$new/lines") || true
[ "$bad" = 0 ] || die "${bad:-all} lines are something else"
sed -n 's/^4 \(.*\)$/\1;/p' "$new/lines" >"$new/v4.map"
sed -n 's/^6 \(.*\)$/\1;/p' "$new/lines" >"$new/v6.map"
sed -n 's/^7 \(.*\)$/\1;/p' "$new/lines" >"$new/v6part.map"
rm "$new/lines"
for f in v4 v6 v6part; do
  n=$(wc -l <"$new/$f.map")
  was=0
  if [ -s "$DIR/current/$f.map" ]; then was=$(wc -l <"$DIR/current/$f.map"); fi
  if [ "$n" = 0 ] || [ $((n * 10)) -lt $((was * 7)) ]; then die "$f has $n lines, and the map in use has $was"; fi
  say "  $f: $n lines (in use: $was)"
done
chmod 644 "$new"/*.map

step "A private nginx with as many workers as the host's loads it and ends, within 100 MB, and knows some addresses"
systemd-run --quiet --wait --pipe --collect -p MemoryMax=100M -p MemorySwapMax=0 -p PrivateNetwork=yes -p PrivateTmp=yes \
  -p RuntimeMaxSec=180 -E CLOSARI_MEASURE=1 "$HERE/try.sh" "$new" || die "the new map is not right"

step "In place"
was=$(readlink "$DIR/current" || true)
had_conf=0
if [ -e "$CONF" ]; then
  had_conf=1
  cp -p "$CONF" "$new/conf.before"
fi
take_back() {
  if [ "$had_conf" = 1 ]; then cp -p "$new/conf.before" "$CONF"; else rm -f "$CONF"; fi
  if [ -n "$was" ]; then ln -sfn "$was" "$DIR/current"; else rm -f "$DIR/current"; fi
  # nginx may have read the new files already.
  if nginx -t; then systemctl reload nginx || true; fi
}
if ! { ln -sfn "$(basename "$new")" "$DIR/current.new" && mv -T "$DIR/current.new" "$DIR/current" &&
  install -m 644 "$HERE/nginx-country.conf" "$CONF" && nginx -t && reload_nginx; }; then
  take_back
  die "nginx does not take the new map: the old state is back"
fi
done_well=1
rm -f "$new/conf.before"
say "  $DIR/current -> $(basename "$new")"
# The one before stays, for a way back by hand.
for d in "$DIR"/20*; do
  case $(basename "$d") in "$(basename "$new")" | "$was" | *[!0-9T]*) ;; *) rm -rf "$d" ;; esac
done
