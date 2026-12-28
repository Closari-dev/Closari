#!/bin/sh
# Tests nginx-locations.conf in a real nginx: what the API and the MCP server see of a client that forges headers, and what
# is left of the test network. nginx runs from a temporary folder, without root; the ports 18620, 18640 and 18680 must be free.
#
#   infra/shared-host/production/test-nginx.sh
#   docker run --rm --network none -v "$PWD:/src:ro" nginx:alpine sh /src/infra/shared-host/production/test-nginx.sh
set -u
SRC=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
failed=0

mkdir "$T/site"
chmod 755 "$T"
echo site >"$T/site/index.html"
# The country map as the host has it, with a few entries. The test says who the client is with X-Test-Address.
mkdir "$T/map"
echo '8.8.8.0-8.8.8.255 US;' >"$T/map/v4.map"
# 2001:620::/32 is one country's; 2a01:4f8::/32 is divided and has the number 00a3; 2a01::/32 is another one's.
printf '32.1.6.32-32.1.6.32 CH;\n42.1.0.0-42.1.0.0 FR;\n42.1.4.248-42.1.4.248 00a3;\n' >"$T/map/v6.map"
printf '0.163.0.0-0.163.0.4 DE;\n0.163.0.6-0.163.255.255 FI;\n' >"$T/map/v6part.map"
sed "s#/etc/nginx/closari/country/current/#$T/map/#" "$SRC/country/nginx-country.conf" >"$T/country.conf"
# The site's vhost, and stand-ins for the API and the MCP server that answer with what they were told.
cat >"$T/nginx.conf" <<E
pid $T/pid;
error_log $T/error.log;
events {}
http {
    access_log off;
    client_body_temp_path $T/body;
    proxy_temp_path $T/proxy;
    fastcgi_temp_path $T/fastcgi;
    uwsgi_temp_path $T/uwsgi;
    scgi_temp_path $T/scgi;
    map \$http_upgrade \$closari_connection_upgrade { default upgrade; '' close; }
    include $T/country.conf;
    include $SRC/nginx-limits.conf;
    set_real_ip_from 127.0.0.1;
    real_ip_header X-Test-Address;
    server {
        listen 127.0.0.1:18680;
        root $T/site;
        include $SRC/nginx-locations.conf;
        location / { try_files \$uri /index.html; }
    }
    server {
        listen 127.0.0.1:18620;
        listen 127.0.0.1:18640;
        # What the API itself refuses, and an answer that takes its time.
        location = /v1/own { default_type application/json; return 429 '{"error":{"code":"RATE_LIMITED","message":"the own one"}}'; }
        location = /v1/slow { proxy_pass http://127.0.0.1:18690; }
        location = /v1/stream/slow { proxy_pass http://127.0.0.1:18690; }
        location / {
            return 200 "peer=\$remote_addr client=\$http_x_real_ip forwarded=[\$http_x_forwarded_for] geo=[\$http_x_closari_country\$http_x_closari_region\$http_x_closari_asn] uri=\$request_uri";
        }
    }
}
E
nginx -t -c "$T/nginx.conf" 2>&1 || exit 1
nginx -c "$T/nginx.conf" || exit 1
trap 'nginx -s stop -c "$T/nginx.conf" 2>/dev/null; rm -rf "$T"' EXIT

get() {
  curl -s -m 5 -w ' status=%{http_code}' -H 'X-Real-IP: 6.6.6.6' -H 'X-Forwarded-For: 6.6.6.6' -H 'X-Closari-Country: US' \
    -H 'X-Closari-Region: CA' -H 'X-Closari-ASN: 1' -X "${2:-GET}" "http://127.0.0.1:18680$1"
}
is() {
  if [ "$2" = "$3" ]; then echo "ok    $1"; else echo "FAIL  $1"; echo "      got  $2"; echo "      want $3"; failed=1; fi
}
SEEN='peer=127.0.18.10 client=127.0.0.1 forwarded=[] geo=[]'
is "/api/ reaches the API from nginx's own address, with the real client" "$(get '/api/v1/status?x=1')" "$SEEN uri=/v1/status?x=1 status=200"
is "the stream too" "$(get /api/v1/stream)" "$SEEN uri=/v1/stream status=200"
is "/mcp too" "$(get /mcp POST)" "$SEEN uri=/mcp status=200"
US='peer=127.0.18.10 client=8.8.8.8 forwarded=[] geo=[US]'
from() { curl -s -m 5 -w ' status=%{http_code}' -H "X-Test-Address: $1" -H 'X-Closari-Country: JP' -X "${3:-GET}" "http://127.0.0.1:18680$2"; }
is "the API gets the country of the address, not the one the client claims" "$(from 8.8.8.8 /api/v1/geo)" "$US uri=/v1/geo status=200"
is "the stream too" "$(from 8.8.8.8 /api/v1/stream)" "$US uri=/v1/stream status=200"
is "the MCP server too" "$(from 8.8.8.8 /mcp POST)" "$US uri=/mcp status=200"
is "an IPv6 address has one as well" "$(from 2001:620::1 /api/v1/geo)" 'peer=127.0.18.10 client=2001:620::1 forwarded=[] geo=[CH] uri=/v1/geo status=200'
country() { from "$1" /api/v1/geo | sed 's/.*geo=\[\([^]]*\)\].*/\1/'; }
is "a divided network: the third group zero, written short" "$(country 2a01:4f8::1)" DE
is "the third group zero, written out" "$(country 2a01:4f8:0:1:2:3:4:5)" DE
is "the third group at the end of a part" "$(country 2a01:4f8:4::)" DE
is "one that no part has" "$(country 2a01:4f8:5::1)" ""
is "the next part" "$(country 2a01:4f8:ffff::1)" FI
is "the second group zero, written short" "$(country 2a01::1)" FR
is "and written out" "$(country 2a01:0:5::1)" FR
is "a network that nobody knows" "$(country 2a01:4f9::1)" ""
is "an address that is no public one" "$(country ::1)" ""
is "an address that nobody knows has none" "$(from 192.0.2.1 /api/v1/geo)" 'peer=127.0.18.10 client=192.0.2.1 forwarded=[] geo=[] uri=/v1/geo status=200'
# ---- the limits. A burst is nginx's own count, so a few more may pass while the requests run: 20 a second come back.
flood() { # <address> <path> <how many> [method]: how many were let through, and how many refused; every answer whole in $T/all
  : >"$T/urls"
  i=0
  while [ $i -lt "$3" ]; do echo "url = \"http://127.0.0.1:18680$2\"" >>"$T/urls"; i=$((i + 1)); done
  curl -s -i -m 60 -K "$T/urls" -H "X-Test-Address: $1" -X "${4:-GET}" -w '\ncode=%{http_code}\n' | tr -d '\r' >"$T/all"
  let_in=$(grep -c '^code=200$' "$T/all")
  refused=$(grep -c '^code=429$' "$T/all")
}
within() { # <what> <count> <least> <most>
  if [ "$2" -ge "$3" ] && [ "$2" -le "$4" ]; then echo "ok    $1 ($2)"; else echo "FAIL  $1: $2, and not $3 to $4"; failed=1; fi
}
flood 198.51.100.1 /api/v1/status 250
is "fifty people who open the terminal behind one address in the same second: nobody is refused" "$let_in $refused" "250 0"
flood 198.51.100.2 /api/v1/status 900
within "a flood of 900 is cut off after the burst" "$let_in" 300 420
is "and everything else gets 429" "$((let_in + refused))" 900
is "in the API's own form" "$(grep -cF '{"error":{"code":"RATE_LIMITED","message":"Too many requests. Wait and try again.","details":{"limit":"requests from one address"}}}' "$T/all")" "$refused"
for h in 'HTTP/1.1 429 Too Many Requests' 'Content-Type: application/json' 'Retry-After: 5' 'Access-Control-Allow-Origin: *'; do
  is "with: $h" "$(grep -cxF "$h" "$T/all")" "$refused"
done
is "another address is not touched by it" "$(from 198.51.100.3 /api/v1/geo | sed 's/.*status=//')" 200
flood 198.51.100.2 /api/v1/stream 60
within "new streams count with it" "$refused" 20 60
is "the MCP server does not" "$(from 198.51.100.2 /mcp POST | sed 's/.*status=//')" 200
flood 198.51.100.4 /mcp 300 POST
within "a flood of the MCP server is cut off after 100" "$let_in" 100 170
flood 2001:db8:1:2::1 /api/v1/status 900
flood 2001:db8:1:2:ffff:1:0:a00 /api/v1/status 60
within "IPv6 counts by its /64: a neighbour in it is refused too" "$refused" 20 60
flood 2001:db8:1:3::1 /api/v1/status 60
is "the next /64 is not" "$refused" 0
is "what the API refuses itself comes through as it is" "$(from 198.51.100.5 /api/v1/own)" '{"error":{"code":"RATE_LIMITED","message":"the own one"}} status=429'
# At once: the stand-in takes four seconds for an answer.
at_once() { # <address> <path> <how many> [method]
  : >"$T/codes"
  i=0
  while [ $i -lt "$3" ]; do curl -s -m 20 -o /dev/null -w '%{http_code}\n' -H "X-Test-Address: $1" -X "${4:-GET}" "http://127.0.0.1:18680$2" >>"$T/codes" & i=$((i + 1)); done
  sleep 2
  other=$(from 198.51.100.99 /api/v1/geo | sed 's/.*status=//')
  wait_for "$3"
  refused=$(grep -c '^429$' "$T/codes")
}
wait_for() { j=0; while [ "$(wc -l <"$T/codes")" -lt "$1" ] && [ $j -lt 40 ]; do sleep 0.5; j=$((j + 1)); done; }
if command -v node >/dev/null; then
  node -e 'require("http").createServer((q, r) => setTimeout(() => r.end("late"), 4000)).listen(18690, "127.0.0.1", () => console.log("up"))' >"$T/slow" &
  SLOW=$!
  # On a busy computer node takes some seconds to start. Without it nginx answers 502 at once, and nothing is ever at once.
  j=0; while [ ! -s "$T/slow" ] && [ $j -lt 60 ]; do sleep 0.5; j=$((j + 1)); done
  is "the slow stand-in is up" "$(cat "$T/slow")" up
  at_once 198.51.100.10 /api/v1/slow 70
  is "60 requests at once from one address, and no more" "$refused" 10
  is "while others are answered" "$other" 200
  at_once 198.51.100.11 /api/v1/stream/slow 60
  is "50 streams, which is above the API's own 40" "$refused" 10
  kill $SLOW
else
  echo "skip  how many at once: no node here"
fi
printf '%070000d' 0 >"$T/big"
is "a body above 64 KB is refused" "$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H 'X-Test-Address: 198.51.100.12' --data-binary @"$T/big" http://127.0.0.1:18680/api/v1/quote)" 413
is "what was refused is not written down with address and path" "$(grep -cE 'limiting|198\.51\.100' "$T/error.log")" 1
is "the test network is closed, with an error and not the site's page" "$(get /testnet/rpc POST)" '{"error":"the test network is closed"} status=404'
is "the site still answers" "$(get /terminal/nvda | tr -d '\n')" "site status=200"
exit $failed
