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
is "the test network is closed, with an error and not the site's page" "$(get /testnet/rpc POST)" '{"error":"the test network is closed"} status=404'
is "the site still answers" "$(get /terminal/nvda | tr -d '\n')" "site status=200"
exit $failed
