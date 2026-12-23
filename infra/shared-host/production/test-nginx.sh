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
# The country map as the host has it, with four entries. The test says who the client is with X-Test-Address.
mkdir "$T/map"
echo '8.8.8.0-8.8.8.255 US;' >"$T/map/v4.map"
echo '2001:620::/32 CH;' >"$T/map/v6.map"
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
        location / {
            return 200 "peer=\$remote_addr client=\$http_x_real_ip forwarded=[\$http_x_forwarded_for] geo=[\$http_x_closari_country\$http_x_closari_region\$http_x_closari_asn] uri=\$request_uri";
        }
    }
}
E
nginx -t -c "$T/nginx.conf" 2>&1 || exit 1
nginx -c "$T/nginx.conf" || exit 1
trap 'nginx -s quit -c "$T/nginx.conf" 2>/dev/null; rm -rf "$T"' EXIT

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
is "an address that nobody knows has none" "$(from 192.0.2.1 /api/v1/geo)" 'peer=127.0.18.10 client=192.0.2.1 forwarded=[] geo=[] uri=/v1/geo status=200'
is "the test network is closed, with an error and not the site's page" "$(get /testnet/rpc POST)" '{"error":"the test network is closed"} status=404'
is "the site still answers" "$(get /terminal/nvda | tr -d '\n')" "site status=200"
exit $failed
