#!/bin/sh
# The factory's Linux container on macOS. Usage: run.sh build | create | seed | up | down | shell | logs
# FF_NAME: the container (default fix-factory). FF_PREFIX: its volumes' prefix (default ff, so ff-build…).
# FF_FIREFOX: the Firefox checkout mounted read-only, to copy from (default ~/firefox).
set -eu

NAME=${FF_NAME:-fix-factory}
PREFIX=${FF_PREFIX:-ff}
IMAGE=fix-factory:local
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/.." && pwd)
FIREFOX=${FF_FIREFOX:-$HOME/firefox}

# A throwaway container with the factory's volumes writes the file unless it exists; the factory isn't started.
seed_file() {
  docker run --rm -i -v "$PREFIX-build:/build" -v "$PREFIX-home:/home/ubuntu" "$IMAGE" \
    sh -c 'mkdir -p "$(dirname "$1")" && { test -e "$1" || cat > "$1"; }' sh "$2" < "$1"
}

case "${1:-}" in
  build)
    docker build -t "$IMAGE" "$HERE"
    ;;
  create)
    [ -d "$FIREFOX" ] || { echo "no Firefox checkout at $FIREFOX (set FF_FIREFOX)" >&2; exit 1; }
    for volume in build home node-modules; do
      docker volume create "$PREFIX-$volume" >/dev/null
    done
    docker create --name "$NAME" --init --shm-size=2g \
      --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined \
      --cap-add SYS_PTRACE \
      -e MOZSB_EXTRA_RO_DIRS=/factory -e MOZSB_EXTRA_BIN_DIR=/home/ubuntu/.mozbuild/bin \
      -p 127.0.0.1:4300:4300 -p 127.0.0.1:4301:4301 \
      -v "$PREFIX-build:/build" \
      -v "$PREFIX-home:/home/ubuntu" \
      -v "$REPO:/factory" \
      -v "$PREFIX-node-modules:/factory/node_modules" \
      -v "$FIREFOX:/host-firefox:ro" \
      "$IMAGE" >/dev/null
    echo "created $NAME; seed it with: $0 seed; then start it with: $0 up"
    ;;
  seed)
    seed_file "$HERE/factory.config.template.json" /build/factory.config.json
    seed_file "$HERE/mozsb-config" /home/ubuntu/.config/mozsb/config
    echo "seeded; files that already exist are left as they are"
    ;;
  up)
    docker start "$NAME" >/dev/null
    docker exec "$NAME" bin/up
    ;;
  down)
    docker stop "$NAME" >/dev/null
    ;;
  shell)
    docker exec -it "$NAME" bash -l
    ;;
  logs)
    docker exec "$NAME" tail -n 50 artifacts/orchestrator.log artifacts/server.log
    ;;
  *)
    echo "usage: $0 build | create | seed | up | down | shell | logs" >&2
    exit 2
    ;;
esac
