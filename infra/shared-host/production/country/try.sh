#!/usr/bin/env bash
# Asks a private nginx, which loads nothing but the country map, for the country of some addresses. It listens on a socket in a
# temporary folder and changes nothing. Fails unless every answer is right.
#
#   country/try.sh <folder with v4.map, v6.map and v6part.map>
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
# Google's resolver, AT&T's customers, SWITCH (the Swiss universities), Hetzner, whose network the file divides, so that the second step for
# IPv6 is tried too, and an address for documentation, which has no country.
ASK=(8.8.8.8=US 2600:1700::1=US 130.59.31.80=CH 2001:620::1=CH 2a01:4f8::1=DE 192.0.2.1=)
for f in v4 v6 v6part; do if [ ! -s "$1/$f.map" ]; then echo "there is no country map in $1"; exit 1; fi; done
maps=$(cd "$1" && pwd -P)
T=$(mktemp -d /tmp/closari-country.XXXXXX)
pid=
ended() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$T"
}
trap ended EXIT
chmod 755 "$T"
sed "s#/etc/nginx/closari/country/current/#$maps/#" "$HERE/nginx-country.conf" >"$T/country.conf"
cat >"$T/nginx.conf" <<E
daemon off;
worker_processes auto;
pid $T/pid;
error_log stderr;
events {}
http {
    access_log off;
    client_body_temp_path $T/body;
    proxy_temp_path $T/proxy;
    fastcgi_temp_path $T/fastcgi;
    uwsgi_temp_path $T/uwsgi;
    scgi_temp_path $T/scgi;
    include $T/country.conf;
    server {
        listen unix:$T/socket;
        set_real_ip_from unix:;
        real_ip_header X-Real-IP;
        location / { return 200 "\$remote_addr=\$closari_country"; }
    }
}
E
# The earliest reading of a map writes its binary copy; what runs here and on the host then uses that.
nginx -t -q -c "$T/nginx.conf" || { echo "nginx does not take this map"; exit 1; }
nginx -c "$T/nginx.conf" &
pid=$!
ask() { curl -fsS -m 5 --unix-socket "$T/socket" -H "X-Real-IP: $1" http://localhost/; }
for _ in $(seq 120); do
  kill -0 "$pid" 2>/dev/null || { echo "nginx does not start with this map"; exit 1; }
  if ask 192.0.2.1 >/dev/null 2>&1; then break; fi
  sleep 0.5
done
wrong=0
for want in "${ASK[@]}"; do
  got=$(ask "${want%%=*}") || got="no answer"
  if [ "$got" = "$want" ]; then
    echo "  ok       $want"
  else
    echo "  WRONG    it should be $want, and nginx says: $got"
    wrong=1
  fi
done
# In a cgroup of its own (update.sh) this is what nginx takes with all its workers. When they end they take more for a moment: the
# limit of that cgroup holds for this too, and breaking it is a failure.
stat=/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)/memory.stat
if [ "${CLOSARI_MEASURE:-}" = 1 ] && [ -r "$stat" ]; then
  awk '$1 == "anon" { printf "  memory: %d MB for nginx with all its workers\n", $2 / 1000000 }' "$stat"
fi
[ "$wrong" = 0 ]
