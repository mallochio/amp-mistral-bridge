#!/bin/sh
# Trust the Worker's egress intercept, install the Vibe version the Worker asked for, then serve.
set -eu
cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/
update-ca-certificates >/dev/null 2>&1
export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt UV_NATIVE_TLS=1
V=${VIBE_VERSION:-$(cat /opt/vibe/baked)}
if [ ! -x "/opt/vibe/$V/bin/python" ]; then
  uv venv -q --python /usr/local/bin/python3.12 "/opt/vibe/$V"
  uv pip install -q --no-cache --python "/opt/vibe/$V/bin/python" "mistral-vibe==$V"
fi
export VIBE_HOME=/data/vibe HOME=/data/vibe VIBE_TOKEN_STORE=file
export VIBE_PYTHON="/opt/vibe/$V/bin/python" VIBE_APPROVED_VERSION="$V" BRIDGE_MODELS_FILE=/data/models.json
mkdir -p -m 700 "$VIBE_HOME"
cp /app/vibe-config.toml "$VIBE_HOME/config.toml"
exec node /app/server.mjs
