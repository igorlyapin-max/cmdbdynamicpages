#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

docker run --rm \
  --network none \
  -e CMDP_NGINX_PUBLIC_HOST="${CMDP_NGINX_PUBLIC_HOST:-localhost:8088}" \
  -e CMDP_NGINX_PUBLIC_PROTO="${CMDP_NGINX_PUBLIC_PROTO:-http}" \
  -e CMDP_NGINX_CUSTOM_API_READ_TIMEOUT="${CMDP_NGINX_CUSTOM_API_READ_TIMEOUT:-70s}" \
  -e CMDP_NGINX_ASSISTANT_READ_TIMEOUT="${CMDP_NGINX_ASSISTANT_READ_TIMEOUT:-660s}" \
  -v "${ROOT_DIR}/nginx/cmdbdynamicpages.conf:/etc/nginx/templates/default.conf.template:ro" \
  nginx:1.27-alpine nginx -t
