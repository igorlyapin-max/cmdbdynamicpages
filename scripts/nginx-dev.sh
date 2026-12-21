#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
NAME="cmdbdynamicpages-nginx"

cd "${ROOT_DIR}"
export COMPOSE_REMOVE_ORPHANS=false

# The template requires all CMDP_NGINX_* values. Compose supplies their stable
# local defaults without changing the host-network port contract.
docker compose -f docker-compose.nginx.yml config --quiet
PROJECT="$(docker compose -f docker-compose.nginx.yml config --format json | node -e '
  const { name } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (typeof name === "string") process.stdout.write(name);
')"
if [[ ! "${PROJECT}" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
  printf 'Cannot determine nginx Compose project.\n' >&2
  exit 1
fi
export COMPOSE_PROJECT_NAME="${PROJECT}"

# Compose selects containers by project/service, even if they were renamed.
# Require the same single container (or none) by both selectors, including stopped containers.
NAMED_ID="$(docker container ls --all --no-trunc --filter "name=^/${NAME}$" --format '{{.ID}}')"
SERVICE_IDS="$(docker container ls --all --no-trunc --filter "label=com.docker.compose.project=${PROJECT}" \
  --filter "label=com.docker.compose.service=nginx" --format '{{.ID}}')"
if [[ "${NAMED_ID}" != "${SERVICE_IDS}" ]]; then
  printf 'Container %s conflicts with Compose project %s, service nginx. Resolve the conflict with its owner.\n' "${NAME}" "${PROJECT}" >&2
  exit 1
fi

if [[ -n "${NAMED_ID}" ]]; then
  OWNER="$(docker container inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}|{{ index .Config.Labels "com.docker.compose.service" }}|{{ index .Config.Labels "com.docker.compose.project.config_files" }}' "${NAMED_ID}")"
  if [[ "${OWNER}" != "${PROJECT}|nginx|${ROOT_DIR}/docker-compose.nginx.yml" ]]; then
    printf 'Container %s does not belong to this nginx Compose file, project and service.\n' "${NAME}" >&2
    exit 1
  fi
fi

docker compose -f docker-compose.nginx.yml up -d --force-recreate --no-deps nginx
