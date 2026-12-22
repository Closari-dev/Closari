#!/bin/sh
# Tests nginx-locations.conf in a real nginx: what the API and the MCP server see of a client that forges headers, and what
# is left of the test network. Only for a disposable container.
#
#   docker run --rm --network none -v "$PWD:/src:ro" nginx:alpine sh /src/infra/shared-host/production/test-nginx.sh
set -u
[ -f /.dockerenv ] || { echo "only in a disposable container"; exit 1; }
SRC=$(cd "$(dirname "$0")" && pwd)
failed=0

mkdir -p /etc/nginx/closari/mainnet /srv/site
cp "$SRC/nginx-locations.conf" /etc/nginx/closari/mainnet/locations.conf
ln -s mainnet /etc/nginx/closari/active
echo site >/srv/site/index.html
# The site's vhost, and stand-ins for the API and the MCP server that answer with what they were told.
cat >/etc/nginx/conf.d/default.conf <<'E'
map $http_upgrade $closari_connection_upgrade { default upgrade; '' close; }
server {
    listen 127.0.0.1:80;
    root /srv/site;
    include /etc/nginx/closari/active/locations.conf;
    location / { try_files $uri /index.html; }
}
server {
    listen 127.0.0.1:18620;
    listen 127.0.0.1:18640;
    location / {
        return 200 "peer=$remote_addr client=$http_x_real_ip forwarded=[$http_x_forwarded_for] geo=[$http_x_closari_country$http_x_closari_region$http_x_closari_asn] uri=$request_uri";
    }
}
E
nginx -t 2>&1 || exit 1
nginx

get() {
  curl -s -m 5 -w ' status=%{http_code}' -H 'X-Real-IP: 6.6.6.6' -H 'X-Forwarded-For: 6.6.6.6' -H 'X-Closari-Country: US' \
    -H 'X-Closari-Region: CA' -H 'X-Closari-ASN: 1' -X "${2:-GET}" "http://127.0.0.1$1"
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
