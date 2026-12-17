#!/usr/bin/env bash
# Exercise the shipped image with disposable state and a loopback-only port.
set -euo pipefail
image=${1:-codemap:local-check}
fixture=$(mktemp -d)
chmod 755 "$fixture"
printf 'export const greeting = "hello";\n' > "$fixture/main.ts"
chmod 644 "$fixture/main.ts"
container=
original=
restored=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
  for volume in "$original" "$restored"; do
    if [[ -n "$volume" ]]; then docker volume rm "$volume" >/dev/null; fi
  done
  rm -f "$fixture/main.ts"
  rmdir "$fixture"
}
trap cleanup EXIT
original=$(docker volume create)
restored=$(docker volume create)
export PROBE_TOKEN
PROBE_TOKEN=$(openssl rand -hex 32)
export CODEMAP_WORKSPACES="[{\"id\":\"check\",\"root\":\"/project\",\"token\":\"$PROBE_TOKEN\"}]"
start() {
  container=$(docker run -d -p 127.0.0.1::8080 --env CODEMAP_WORKSPACES \
    --mount "type=bind,source=$fixture,target=/project,readonly" \
    --mount "type=volume,source=$1,target=/var/lib/codemap" "$image")
  export PROBE_URL="http://$(docker port "$container" 8080/tcp)"
  curl --retry 10 --retry-delay 1 --retry-all-errors -fsS --max-time 3 "$PROBE_URL/readyz" | grep -q '"ready"' || {
    docker logs "$container"
    exit 1
  }
}
start "$original"
export SAVED_MEMORY
SAVED_MEMORY=$(node tests/container.mjs)
docker stop "$container" >/dev/null
docker rm "$container" >/dev/null
container=
# Restore the offline archive into a separate volume. Never overwrite the original.
docker run --rm -v "$original:/var/lib/codemap:ro" "$image" tar -C /var/lib/codemap -cf - . |
  docker run --rm -i -v "$restored:/var/lib/codemap" "$image" tar -C /var/lib/codemap -xf -
start "$restored"
node tests/container.mjs
