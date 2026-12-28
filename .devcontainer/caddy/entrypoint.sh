#!/bin/sh
# Start Caddy. No secret is needed to boot: until fetch-secrets.sh has stored
# them, the proxy forwards empty credentials and the APIs answer 401.
set -eu
mkdir -p /run/azdo
[ -f /run/azdo/proxy-auth ] || : > /run/azdo/proxy-auth
[ -f /run/azdo/claude-token ] || : > /run/azdo/claude-token
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
