#!/bin/sh
# Refuses to start without a token: `serve` on 0.0.0.0 without one would expose the repository.
set -eu
if [ -z "${SNAPSHOT_TOKEN:-}" ]; then
  echo "SNAPSHOT_TOKEN is required: it is the bearer token clients must send." >&2
  exit 1
fi
# The token stays in the environment: argv is visible in ps and /proc/<pid>/cmdline.
# --cwd is the repository this server may read and write. It defaults to the image's /app; a
# mounted snapshot volume (docs/deploy.md uses /data) is only reachable when SNAPSHOT_CWD names it.
exec node dist/bin.js serve --host 0.0.0.0 --port "${PORT:-4788}" --cwd "${SNAPSHOT_CWD:-/app}" "$@"
