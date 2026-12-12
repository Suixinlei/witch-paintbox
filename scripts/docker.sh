#!/usr/bin/env bash
# docker compose for the paintbox service, from WSL2 (Docker Desktop) or a native Linux Docker.
#   scripts/docker.sh build
#   scripts/docker.sh up -d
#   scripts/docker.sh ps / logs -f / down
set -euo pipefail
cd "$(dirname "$0")/.."
profile="${XDG_CONFIG_HOME:-$HOME/.config}/risu-paintbox/docker.env"
if command -v docker.exe >/dev/null; then
  export PAINTBOX_DOCKER_ENV="$(wslpath -w "$profile")"
  export WSLENV="PAINTBOX_DOCKER_ENV:PAINTBOX_IMAGE_TAG:PAINTBOX_DATA_VOLUME${WSLENV:+:$WSLENV}"
  exec docker.exe compose "$@"
fi
export PAINTBOX_DOCKER_ENV="$profile"
exec docker compose "$@"
